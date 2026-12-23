import { randomUUID } from 'node:crypto';
import type { Delegation, Session, Turn } from '../../shared/contracts';
import type { DeliveryAttempt } from '../../shared/delegation-types';
import { wire, type WireText } from '../../shared/i18n/wire';
import { logLine } from '../app-log';
import { delegationBudgetRef, sameBudgetRef } from '../budget-ref';
import { clearUnconfirmedCorrection, holdRestored } from '../delegation-restore';
import { childResultOf, composeDelivery, queueDelivery, undelivered, type DeliveryDeps } from '../delivery-queue';
import { RUNNING, message } from '../requests/common';
import { attemptExtra, deliveryPending, markDelivered, recordDeliveryAttempt } from '../run-record';
import { queueHoldAfter } from '../run-end';
import { releaseClaim, restoreSteer, type SteerChain } from '../steer-steps';
import { copySession } from '../turn-detail';

/** Check adapter limits before sending because rejection closes the channel (claude-cli.ts MAX_SENT_MESSAGES and codex-app-server.ts MAX_LINE / 2). */
export const CLAUDE_SENT_LIMIT = 32;
const CODEX_STEER_BYTES = 2 * 1024 * 1024;

/** Service dependencies for steering with batched delegation results. Active identifies a running request. */
export interface SteerBatchDeps<Active extends { controller: AbortController; canReadMore?: boolean }> {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  /** Persistence blockage message, empty when unblocked. */
  storageError: () => string;
  preparing: (id: string) => boolean;
  steerTarget: (session: Session) => { active: Active; turn: Turn } | undefined;
  delivery: DeliveryDeps;
  save: (session: Session) => void;
  reportError: (message: string) => void;
  changed: () => void;
  deliverSteer: (session: Session, turn: Turn, id: string, text: string, active: Active, delivery?: string[]) => void;
  /** Leave results queued if the active budget is paused or this turn reached one batch (turn-segment.ts). User steering bypasses this check. */
  budgetHalted?: (turn: Turn) => boolean;
}

/**
 * Send queued delegation results as one steering message. Keep them queued when steering is unsupported or over limit.
 * Append new batches immediately to the deliverSteer write chain even during delivery. Write to the engine only after persisting the move from queue to steering history.
 */
export function steerDeliveries<Active extends { controller: AbortController; canReadMore?: boolean }>(deps: SteerBatchDeps<Active>, live: Session): void {
  const session = deps.session(live.id);
  if (!session || deps.closing() || deps.storageError() || deps.preparing(session.id)) return;
  const target = deps.steerTarget(session);
  if (!target || target.active.controller.signal.aborted) return;
  const { active, turn } = target;
  if (deps.budgetHalted?.(turn)) return;
  // Reserve entries containing child results for the next request.
  // Keep late results from expired or replaced budgets queued when their budget differs from the active one.
  const sameBudget = (ids: string[]): boolean => ids.every(id => {
    const found = session.delegations?.find(entry => entry.id === id);
    return !found || sameBudgetRef(delegationBudgetRef(session, found), turn.budget);
  });
  const items = (session.queue ?? []).filter(item => item.state === 'pending' && item.delivery && !item.text && !item.attachments?.length && !item.delivery.some(id => childResultOf(session, id)) && sameBudget(item.delivery));
  if (!items.length) return;
  // Check Claude's 32-message limit including the original request before adapter rejection can close the channel (MAX_SENT_MESSAGES).
  const engine = turn.execution?.engine ?? 'codex';
  if (engine === 'claude' && (turn.steers?.length ?? 0) + 1 >= CLAUDE_SENT_LIMIT) return;
  // Use tools captured at request start to decide truncation. Without tools, include full results.
  const cutLong = active.canReadMore === true;
  const composed = composeDelivery(deps.delivery, session, items.flatMap(item => item.delivery!), { cutLong });
  if (!composed.included.length) return;
  const text = composed.steerText;
  if (engine === 'codex' && Buffer.byteLength(text) > CODEX_STEER_BYTES) return;
  const included = new Set(composed.included);
  const id = randomUUID();
  const now = new Date().toISOString();
  const itemIds = new Set(items.map(item => item.id));
  // Copy only the queue and target request's steering list. Share other references because persistence leaves inputs unchanged.
  const queue = (session.queue ?? []).flatMap(item => {
    if (!itemIds.has(item.id)) return [item];
    const rest = item.delivery!.filter(delegationId => !included.has(delegationId) && undelivered(session, delegationId));
    return rest.length ? [{ ...item, delivery: rest }] : [];
  });
  const steers: NonNullable<Turn['steers']> = [...(turn.steers ?? []), { id, text: '', createdAt: now, status: 'sending', delivery: composed.included, deliveryCut: cutLong, requestSource: { result: composed.sources } }];
  const next: Session = { ...session, turns: session.turns.map(entry => entry.id === turn.id ? { ...entry, steers } : entry), updatedAt: now };
  if (queue.length) next.queue = queue; else delete next.queue;
  try { deps.save(next); }
  catch (error) { deps.reportError(`위임 결과를 이 요청에 넣는 기록을 저장하지 못해 보내지 않았어. ${message(error)}`); return; }
  // Assign the same saved arrays to the active objects so completion writes preserve these changes.
  if (queue.length) session.queue = queue; else delete session.queue;
  session.updatedAt = now;
  turn.steers = steers;
  deps.changed();
  void deps.deliverSteer(session, turn, id, text, active, composed.included);
}

/**
 * Record steering delivery attempts in delegation history. at marks the start of the engine write.
 * Pass all instances of a conversation, including saved copies and retained objects, to record each attempt once per instance.
 * Include correction and apply distinctions in every state as for accepted attempts.
 */
export function recordSteerAttempts(sessions: readonly Session[], ids: readonly string[], turnId: string, at: string, state: DeliveryAttempt['state'], applyOnly?: ReadonlySet<string>): void {
  for (const session of sessions) for (const item of session.delegations ?? []) {
    if (!ids.includes(item.id)) continue;
    const extra = attemptExtra(item, applyOnly);
    recordDeliveryAttempt(item, { via: 'steer', turnId, at, state, ...(extra ? { extra } : {}) });
  }
}

/** Service dependencies for handling engine acceptance of delegation steering. */
export interface SteeredDeps {
  /** Queue a correction via enqueueCorrection. Return true when pending and eligible for steering. */
  enqueueCorrection: (session: Session, item: Delegation) => boolean;
  /** Delegation IDs resending only application outcomes. */
  applyOnly: ReadonlySet<string>;
  /** Engine write start time from the in-memory chain, or undefined if unknown. */
  startedAt: (sessionId: string, steerId: string) => string | undefined;
}

/**
 * On steered, record accepted attempts for every delegation, including duplicates for visibility.
 * Mark only undelivered delegations as delivered to this request and remove matching held entries. If an unknown outcome recovered during initial delivery
 * and only a correction marker exists, schedule one correction upon confirmation. Return true if queued for steering.
 */
export function acceptSteeredDelivery(deps: SteeredDeps, session: Session, turn: Turn, steer: { id: string; delivery: string[] }): boolean {
  const at = deps.startedAt(session.id, steer.id) ?? new Date().toISOString();
  const corrections: Delegation[] = [];
  for (const item of session.delegations ?? []) {
    if (!steer.delivery.includes(item.id)) continue;
    const extra = attemptExtra(item, deps.applyOnly);
    recordDeliveryAttempt(item, { via: 'steer', turnId: turn.id, at, state: 'accepted', ...(extra ? { extra } : {}) });
    if (!deliveryPending(item)) continue;
    const first = !item.deliveredTurnId;
    markDelivered(item, turn.id);
    if (first && item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined) corrections.push(item);
  }
  if (session.queue) {
    session.queue = session.queue.flatMap(item => {
      const left = item.delivery?.filter(id => !steer.delivery.includes(id));
      return !item.delivery || left!.length ? [item.delivery ? { ...item, delivery: left } : item] : [];
    });
    if (!session.queue.length) delete session.queue;
  }
  let attach = false;
  for (const item of corrections) attach = deps.enqueueCorrection(session, item) || attach;
  return attach;
}

/**
 * At request end, return unconfirmed steering results to held status without automatic resend.
 * Record unknown attempts for started writes unless already recorded by the writer. For unconfirmed initial notices, clear recovery correction markers
 * so the next delivery carries the restored final result first. startedAt maps step numbers to engine write start times.
 */
export function holdUnconfirmedSteers(session: Session, turn: Turn, startedAt: ReadonlyMap<string, string> | undefined, applyOnly?: ReadonlySet<string>): void {
  for (const steer of turn.steers ?? []) {
    if (!steer.delivery || steer.status === 'delivered') continue;
    if (steer.status !== 'unknown') recordSteerAttempts([session], steer.delivery, turn.id, startedAt?.get(steer.id) ?? steer.createdAt, 'unknown', applyOnly);
    for (const item of session.delegations ?? []) if (steer.delivery.includes(item.id)) clearUnconfirmedCorrection(item);
    queueDelivery(session, steer.delivery, 'held', '엔진이 받았는지 확인하지 못했어. 다시 보내면 두 번 받을 수 있어.', wire('wireWork.held.deliveryUnconfirmed'));
  }
}

/** Service dependencies for returning steering steps to the queue at request end. */
export interface ReleaseSteerDeps {
  session: (id: string) => Session | undefined;
  save: (session: Session) => void;
  /** Report persistence failure as a write blockage. */
  storageFailed: (error: unknown) => void;
  reportError: (message: string) => void;
}

/**
 * At request end, synchronously requeue all unstarted writes on the current conversation before the next run.
 * Unsent results remain pending. Handle started writes against the current conversation when their responses arrive.
 */
export function releaseSteers(deps: ReleaseSteerDeps, session: Session, turn: Turn, chain: SteerChain | undefined): void {
  if (!chain) return;
  // Also return steps accepted by agy but cancelled before model invocation.
  const cancelled = new Set(turn.steers?.filter(item => item.cancelled && item.status !== 'delivered').map(item => item.id));
  const steps = (chain.agySteps ?? []).filter(step => cancelled.has(step.id));
  delete chain.agySteps;
  steps.push(...chain.steps.splice(0));
  if (!steps.length) return;
  const live = deps.session(session.id) ?? session;
  const next = copySession(live);
  const nextTurn = next.turns.find(item => item.id === turn.id);
  for (const step of steps) {
    const steer = turn.steers?.find(item => item.id === step.id);
    if (!steer || (steer.status !== 'sending' && !cancelled.has(step.id))) continue;
    if (nextTurn?.steers) nextTurn.steers = nextTurn.steers.filter(item => item.id !== step.id);
    restoreSteer(next, chain, step, steer.createdAt);
    releaseClaim(chain, step);
  }
  if (nextTurn?.steers && !nextTurn.steers.length) delete nextTurn.steers;
  // Update both active and current objects because store.finish subsequently saves the same object.
  for (const target of new Set([live, session])) {
    const targetTurn = target.turns.find(item => item.id === turn.id);
    if (targetTurn?.steers) {
      targetTurn.steers = targetTurn.steers.filter(item => !steps.some(step => step.id === item.id));
      if (!targetTurn.steers.length) delete targetTurn.steers;
    }
    target.queue = structuredClone(next.queue);
    if (!target.queue) delete target.queue;
  }
  if (live !== session) {
    try { deps.save(live); }
    catch (error) { deps.storageFailed(error); deps.reportError(`되돌린 추가 지시를 저장하지 못했어. ${message(error)}`); }
  }
}

/** Batch window in ms after the later of request completion and earliest marked delegation completion for the same request. */
export const BATCH_WAIT_MS = 90_000;

/** Service dependencies for batch checks. */
export interface BatchDeps {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  save: (session: Session) => void;
  changed: () => void;
  steer: (session: Session) => void;
  drain: (session: Session) => void;
  /** Reason for holding results while the request budget is paused, otherwise undefined. */
  budgetHold?: (session: Session, item: Delegation) => { text: string; i18n: WireText } | undefined;
  /** Called once after saving a newly held entry. The service connects review notifications and child reports to parents. */
  held?: (session: Session, queueItemId: string, reason: string, reasonI18n: WireText | undefined) => void;
}

type QueuedState = 'pending' | 'held';

/** Finished delegations marked for batching, optionally restricted to turnId. */
function waitingOf(session: Session, turnId?: string): Delegation[] {
  return (session.delegations ?? []).filter(item => item.deliveryWait === true && !item.deliveryCanceled && item.status !== 'running' && (turnId === undefined || item.turnId === turnId));
}

/**
 * Group results by originating main request (turnId) into one queue entry.
 * Registration closes when the request leaves RUNNING or the ID denotes direct delegation. A closed batch is ready when no sibling is running.
 * For closed, unready batches with marked results, own one deadline timer per conversation and turnId. The service only requests cancellation.
 */
export class DeliveryBatches {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: BatchDeps) {}

  /** Mark a finished delegation and check its batch. The calling finish function handles persistence, notification, steering and new requests after queueing. */
  settle(session: Session, id: string): void {
    const item = session.delegations?.find(entry => entry.id === id);
    if (!item) return;
    item.deliveryWait = true;
    this.queueReady(session, item.turnId);
  }

  /** Before afterRunRest, on failure, unknown outcome or stop, clear batch timers and queue marked results as pending for afterRunRest to hold. */
  runEnded(session: Session, turn: Turn): void {
    let queued: QueuedState | undefined;
    if (turn.status !== 'completed') {
      this.releaseSession(session.id);
      const items = waitingOf(session);
      if (items.length) queued = this.queue(session, items, 'pending');
    } else queued = this.queueReady(session, turn.id);
    if (queued) this.afterQueued(session, queued, false);
  }

  /** After startup recovery, group marked results into one held entry and clear markers without restoring timers. Return true if added. */
  holdWaitingAtBoot(session: Session): boolean {
    const items = waitingOf(session);
    if (!items.length) return false;
    for (const item of items) delete item.deliveryWait;
    holdRestored(items.map(item => item.id), (ids, text, i18n) => queueDelivery(session, ids, 'held', text, i18n));
    return true;
  }

  /** Clear conversation batch timers on deletion, stop or failure. */
  releaseSession(sessionId: string): void {
    for (const key of [...this.timers.keys()]) if (key.startsWith(`${sessionId}:`)) this.release(key);
  }

  /** Clear all timers on shutdown. */
  dispose(): void {
    for (const key of [...this.timers.keys()]) this.release(key);
  }

  private release(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  /** Queue ready marked results for this turnId together and return their status. Set a timer if closed but unready. */
  private queueReady(session: Session, turnId: string): QueuedState | undefined {
    const key = `${session.id}:${turnId}`;
    const marked = waitingOf(session, turnId);
    if (!marked.length) { this.release(key); return undefined; }
    const turn = session.turns.find(entry => entry.id === turnId);
    // On failed or timeout, immediately queue all finished marked results even while siblings or the main request are running.
    // The calling finish function uses normal steering. stopped does not trigger early delivery.
    const early = marked.some(entry => entry.status === 'failed' || entry.status === 'timeout');
    if (turn && RUNNING.has(turn.status) && !early) return undefined;
    // Exclude cancelled delegations with suppressed delivery even while still stopping.
    if (!early && (session.delegations ?? []).some(item => item.turnId === turnId && item.status === 'running' && !item.deliveryCanceled)) { this.arm(session, turn, key, marked); return undefined; }
    this.release(key);
    return this.queue(session, marked, 'rule');
  }

  /**
   * Clear markers and queue one entry. Under rule, use held with queueHoldAfter only when the latest request ended without completing, otherwise pending.
   * For failure with session.recovery, include the recovery wait message and failure chain origin (heldFor) as in afterRunRest so successful recovery releases it.
   * Under pending, queue as pending for afterRunRest to hold.
   */
  private queue(session: Session, items: Delegation[], how: 'rule' | 'pending'): QueuedState {
    const last = session.turns.at(-1);
    const ended = how !== 'pending' && last && !RUNNING.has(last.status) && last.status !== 'completed' ? last : undefined;
    const waiting = ended?.status === 'failed' && session.recovery?.turnId === ended.id;
    // A paused request budget overrides pending with held to prevent wakeup.
    const budgetHold = items.map(item => this.deps.budgetHold?.(session, item)).find(Boolean);
    const hold = budgetHold ?? (ended ? queueHoldAfter(ended, waiting) : undefined);
    for (const item of items) delete item.deliveryWait;
    const before = session.queue?.length ?? 0;
    queueDelivery(session, items.map(item => item.id), hold ? 'held' : 'pending', hold?.text, hold?.i18n, !budgetHold && waiting ? ended?.recovery?.origin ?? ended?.id : undefined);
    // Notify only for newly created held entries. Already queued IDs add no entry.
    const fresh = hold && (session.queue?.length ?? 0) > before ? session.queue?.at(-1) : undefined;
    if (fresh) this.announceHeld(session, fresh.id);
    return hold ? 'held' : 'pending';
  }

  /**
   * Defer notification to a microtask so settle, runEnded or expire can finish saving synchronously.
   * Skip holdWaitingAtBoot because restart holds are silent and recoverAtBoot handles parent reporting via checkReport.
   */
  private announceHeld(session: Session, queueItemId: string): void {
    const notify = this.deps.held;
    if (!notify) return;
    queueMicrotask(() => {
      try {
        if (this.deps.closing()) return;
        const live = this.deps.session(session.id);
        const item = live?.queue?.find(entry => entry.id === queueItemId && entry.state === 'held');
        if (live && item) notify(live, item.id, item.heldReason ?? '', item.heldReasonI18n);
      } catch (error) { logLine('backend', /* i18n-keep: App log hidden from the UI */ `위임 결과 보류 알림에 실패했어. ${message(error)}`); }
    });
  }

  /** After queueing, save and notify, then steer or start a request for pending results. With send false, stop after notification and let afterRunRest continue. */
  private afterQueued(session: Session, state: QueuedState, send: boolean): void {
    this.deps.save(session);
    this.deps.changed();
    if (send && state === 'pending') { this.deps.steer(session); this.deps.drain(session); }
  }

  private arm(session: Session, turn: Turn | undefined, key: string, marked: Delegation[]): void {
    if (this.timers.has(key)) return;
    const ended = turn?.completedAt ? Date.parse(turn.completedAt) : 0;
    const first = Math.min(...marked.map(item => Date.parse(item.completedAt ?? '') || Date.now()));
    const delay = Math.max(0, Math.max(Number.isNaN(ended) ? 0 : ended, first) + BATCH_WAIT_MS - Date.now());
    const sessionId = session.id;
    const turnId = turn?.id ?? marked[0]!.turnId;
    this.timers.set(key, setTimeout(() => this.expire(sessionId, turnId, key), delay));
  }

  /** At deadline, recheck markers and request status. Group finished marked results only. Running delegations form later batches under the same rules. */
  private expire(sessionId: string, turnId: string, key: string): void {
    this.timers.delete(key);
    try {
      const session = this.deps.session(sessionId);
      if (!session || this.deps.closing()) return;
      const turn = session.turns.find(entry => entry.id === turnId);
      const marked = waitingOf(session, turnId);
      if (!marked.length || (turn && RUNNING.has(turn.status))) return;
      this.afterQueued(session, this.queue(session, marked, 'rule'), true);
    } catch (error) { logLine('backend', /* i18n-keep: App log hidden from the UI */ `위임 결과 묶음 시한 처리에 실패했어. ${message(error)}`); }
  }
}
