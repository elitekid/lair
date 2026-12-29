import { changeDelivery, settlementInput, type Settlement, type SettlementCommand, type SettlementInput } from '../store-settlement';
import { markDelivered, recordDeliveryAttempt } from '../delegation-state';
import { randomUUID } from 'node:crypto';
import type { Delegation, QueuedRequest, Session, Steer, Turn } from '../../shared/contracts';
import type { DeliveryAttempt } from '../../shared/delegation-types';
import { wire, type WireText } from '../../shared/i18n/wire';
import { logLine } from '../app-log';
import { clearUnconfirmedCorrection, restoredHold } from '../delegation-restore';
import { childResultOf, composeDelivery, queueDelivery, type DeliveryDeps } from '../delivery-queue';
import { dropEmptyQueue, dropUnsetQueue, publishQueueClone, removeDeliveries, replaceOrDeleteQueue } from '../queue-state';
import { message } from '../requests/common';
import { attemptExtra, deliveryPending, markChildDelivered } from '../run-record';
import { queueHoldAfter } from '../run-end';
import { releaseClaim, restoreSteer, steerOf, type SteerChain } from '../steer-steps';
import { copySession } from '../turn-detail';

/** Service dependencies for steering queued items. Active identifies a running request. */
export interface SteerBatchDeps<Active extends { controller: AbortController; canReadMore?: boolean }> {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  /** Persistence blockage message, empty when unblocked. */
  storageError: () => string;
  preparing: (id: string) => boolean;
  steerTarget: (session: Session) => { active: Active; turn: Turn } | undefined;
  /** Whether the engine running this turn takes attachments mid-run. */
  steerFiles: (turn: Turn) => boolean;
  /** Queue items this run's channel can never take. */
  refused: (active: Active) => ReadonlySet<string> | undefined;
  delivery: DeliveryDeps;
  /** Raise the turn's budget to the size the user picked for the item. */
  raise: (turn: Turn, item: QueuedRequest, session: Session) => void;
  save: (session: Session) => void;
  reportError: (message: string) => void;
  changed: () => void;
  deliverSteer: (session: Session, turn: Turn, id: string, text: string, active: Active, delivery?: string[], item?: QueuedRequest) => void;
}

/** Whether the turn runs on this engine, model and account. */
export function sameTarget(turn: Turn, pick: NonNullable<QueuedRequest['execution']>): boolean {
  const run = turn.execution;
  return pick.engine === run?.engine && pick.model === run.model && pick.account === run.account?.id;
}

/** Whether the running engine can take this item now. Held, waiting and AI follow-up items keep waiting, as do schedule runs with another engine, model or account. */
export function steerable(item: QueuedRequest, turn: Turn, files: boolean): boolean {
  if (item.state !== 'pending' || item.continuation) return false;
  if (item.execution && !sameTarget(turn, item.execution)) return false;
  return item.attachments?.length ? files : Boolean(item.text.trim() || item.delivery?.length);
}

/**
 * Hand queued items to the running engine in arrival order. Items it cannot take stay queued without stopping later ones. Adjacent results share one message,
 * split only at the delivery size limit. Write to the engine only after persisting the move from queue to steering history. only restricts the call to one item.
 */
export function steerQueued<Active extends { controller: AbortController; canReadMore?: boolean }>(deps: SteerBatchDeps<Active>, live: Session, only?: QueuedRequest): void {
  const session = deps.session(live.id);
  if (!session?.queue?.length || deps.closing() || deps.storageError() || deps.preparing(session.id)) return;
  const target = deps.steerTarget(session);
  if (!target || target.active.controller.signal.aborted) return;
  const { active, turn } = target;
  const files = deps.steerFiles(turn);
  const refused = deps.refused(active);
  const items = only ? [only] : session.queue.filter(item => !refused?.has(item.id) && steerable(item, turn, files));
  if (!items.length) return;
  // Use tools captured at request start to decide truncation. Without tools, include full results.
  const cutLong = active.canReadMore === true;
  const now = new Date().toISOString();
  const steps: Array<{ steer: Steer; text: string; item?: QueuedRequest }> = [];
  const included = new Set<string>();
  let results: string[] = [];
  const flush = (): void => {
    for (let ids = results; ids.length;) {
      const composed = composeDelivery(deps.delivery, session, ids, { cutLong });
      if (!composed.included.length) break;
      for (const id of composed.included) included.add(id);
      steps.push({ steer: { id: randomUUID(), text: '', createdAt: now, status: 'sending', delivery: composed.included, deliveryCut: cutLong, requestSource: { result: composed.sources } }, text: composed.steerText });
      ids = composed.deferred;
    }
    results = [];
  };
  for (const item of items) {
    if (item.delivery) results.push(...item.delivery);
    if (!item.text && !item.attachments?.length) continue;
    flush();
    const { delivery: _results, ...own } = item;
    steps.push({ steer: steerOf(own, now), text: item.text, item: own });
  }
  flush();
  const taken = new Set(items.map(item => item.id));
  for (const item of items) deps.raise(turn, item, session);
  // Copy only the queue and target request's steering list. Share other references because persistence leaves inputs unchanged.
  // Results no longer awaiting delivery leave the queue with the item.
  const queue = session.queue.filter(item => !taken.has(item.id));
  const steers = [...(turn.steers ?? []), ...steps.map(step => step.steer)];
  const next: Session = { ...session, turns: session.turns.map(entry => entry.id === turn.id ? { ...entry, steers } : entry), updatedAt: now };
  replaceOrDeleteQueue(next, queue);
  try { deps.save(next); }
  catch (error) { deps.reportError(`대기 중인 글을 이 요청에 넣는 기록을 저장하지 못해 보내지 않았습니다. ${message(error)}`); return; }
  // Assign the same saved arrays to the active objects so completion writes preserve these changes.
  replaceOrDeleteQueue(session, queue);
  session.updatedAt = now;
  if (steers.length) turn.steers = steers;
  deps.changed();
  for (const step of steps) deps.deliverSteer(session, turn, step.steer.id, step.text, active, step.steer.delivery, step.item);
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
 * On steered, mark child results delivered and record accepted attempts for every delegation, including duplicates for visibility.
 * Mark only undelivered delegations as delivered to this request and remove matching held entries. If an unknown outcome recovered during initial delivery
 * and only a correction marker exists, schedule one correction upon confirmation. Return true if queued for steering.
 */
export function acceptSteeredDelivery(deps: SteeredDeps, session: Session, turn: Turn, steer: { id: string; delivery: string[] }): boolean {
  const at = deps.startedAt(session.id, steer.id) ?? new Date().toISOString();
  const corrections: Delegation[] = [];
  for (const id of steer.delivery) { const child = childResultOf(session, id); if (child) markChildDelivered(child, turn.id, at); }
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
    removeDeliveries(session, new Set(steer.delivery));
    dropEmptyQueue(session);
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
    publishQueueClone(target, next);
    dropUnsetQueue(target);
  }
  if (live !== session) {
    try { deps.save(live); }
    catch (error) { deps.storageFailed(error); deps.reportError(`되돌린 추가 지시를 저장하지 못했습니다. ${message(error)}`); }
  }
}

/** Batch window in ms after the later of request completion and earliest marked delegation completion for the same request. */
export const BATCH_WAIT_MS = 90_000;

/** Service dependencies for batch checks. */
export interface BatchDeps {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  commit: (session: Session, input: SettlementInput) => { changes: Settlement; error?: unknown };
  saveFailed: (error: unknown, result: boolean) => void;
  changed: () => void;
  /** Hand queued items to the running engine, or start a request when idle. */
  drain: (session: Session) => void;
  /** Whether a request is running on an engine that takes input mid-run. */
  steering: (session: Session) => boolean;
  /** Reason for holding results while the request budget is paused, otherwise undefined. */
  budgetHold?: (session: Session, item: Delegation, applied?: boolean) => { text: string; i18n: WireText } | undefined;
  /** Delegations whose queued entry only carries an apply result. */
  applyOnly?: ReadonlySet<string>;
  /** Called once after saving a newly held entry. The service connects review notifications and child reports to parents. */
  held?: (session: Session, queueItemId: string, reason: string, reasonI18n: WireText | undefined) => void;
}

type QueuedState = 'pending' | 'held';

// Retain only desktop timer handles and explicit user resumes between calls.
export class DeliveryBatches {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Delegations whose held result the user resumed, in memory only. A run that ends without taking it must not hold it again,
   * also when a returned steer has put it back as a new queue item. A new registration ends the mark. */
  private readonly resumed = new Set<string>();

  constructor(private readonly deps: BatchDeps) {}

  /** Remember deliveries released by a committed resume. */
  resume(ids: readonly string[]): void {
    for (const id of ids) this.resumed.add(id);
  }

  /** The user ended the request of these results, which is later than any resume of them. Entries the end held
   * are reported like other held ones: a waiting one has no run whose end would report to the parent. */
  ended(session: Session, ids: ReadonlySet<string>, heldItems: string[]): void {
    for (const id of ids) this.resumed.delete(id);
    for (const itemId of heldItems) this.announceHeld(session, itemId);
  }

  private act(session: Session, command: SettlementCommand, persist: boolean): Settlement {
    const batch = command.kind !== 'boot' && command.kind !== 'activity' && command.kind !== 'news'
      && !(command.kind === 'write' && command.recovered);
    const last = batch ? session.turns.at(-1) : undefined;
    const input = settlementInput(session, command, {
      closing: this.deps.closing(), steering: batch && this.deps.steering(session), wait: BATCH_WAIT_MS, resumed: this.resumed,
      hold: batch ? this.deps.budgetHold : undefined, applyOnly: this.deps.applyOnly, restored: restoredHold,
      interrupted: { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '앱 종료로 중단된 쓰기 위임 결과가 있어 멈춰 뒀어. 이어서 실행하면 메인이 알아.', i18n: wire('wireWork.held.exitWriteDelegation') },
      after: last && queueHoldAfter(last, false), recovery: last && queueHoldAfter(last, true),
    });
    const { changes, error } = persist ? this.deps.commit(session, input) : { changes: changeDelivery(session, input), error: undefined };
    for (const id of changes.reset) this.resumed.delete(id);
    if (changes.clearTimers) this.releaseSession(session.id);
    for (const { turn, at } of changes.timers) {
      const key = `${session.id}:${turn}`;
      if (!at) this.release(key);
      else if (!this.timers.has(key)) this.timers.set(key, setTimeout(() => this.expire(session.id, turn, key), Math.max(0, at - Date.now())));
    }
    for (const id of changes.notify) this.announceHeld(session, id);
    if (error !== undefined) this.deps.saveFailed(error, command.kind === 'command' || command.kind === 'worker');
    return changes;
  }

  finish(session: Session, command: SettlementCommand): Settlement {
    return this.act(session, command, true);
  }

  queueNews(session: Session, id: string, state: QueuedState, reason?: string, i18n?: WireText): void {
    this.act(session, { kind: 'news', id, ids: [id], state, hold: reason ? { text: reason, i18n } : undefined }, false);
  }

  settle(session: Session, id: string): void {
    this.act(session, { kind: 'settle', id }, false);
  }

  queueApplied(session: Session, id: string): void {
    this.act(session, { kind: 'applied', id }, false);
  }

  steerOpened(session: Session): void {
    if (this.act(session, { kind: 'opened' }, true).changed) this.deps.changed();
  }

  runEnded(session: Session, turn: Turn): void {
    if (this.act(session, { kind: 'ended', id: turn.id, state: turn.status }, true).changed) this.deps.changed();
  }

  holdWaitingAtBoot(session: Session): boolean {
    return this.act(session, { kind: 'boot' }, false).changed;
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

  /** At deadline, recheck markers and request status. Group finished marked results only. Running delegations form later batches under the same rules. */
  private expire(sessionId: string, turnId: string, key: string): void {
    this.timers.delete(key);
    try {
      const session = this.deps.session(sessionId);
      if (!session || this.deps.closing()) return;
      const changes = this.act(session, { kind: 'expire', id: turnId }, true);
      if (changes.changed) this.deps.changed();
      if (changes.drain) this.deps.drain(session);
    } catch (error) { logLine('backend', /* i18n-keep: App log hidden from the UI */ `위임 결과 묶음 시한 처리에 실패했어. ${message(error)}`); }
  }
}
