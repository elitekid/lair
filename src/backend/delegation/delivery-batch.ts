import { applySettlement, changeDelivery, order, settlementInput, type Settlement, type SettlementCommand, type SettlementInput } from '../store-settlement';
import { recordDeliveryAttempt } from '../delegation-state';
import { randomUUID } from 'node:crypto';
import type { Delegation, QueuedRequest, SentFrom, Session, Steer, Turn } from '../../shared/contracts';
import type { DeliveryAttempt } from '../../shared/delegation-types';
import { wire, type WireText } from '../../shared/i18n/wire';
import { logLine } from '../app-log';
import { correctionHold, restoredHold } from '../delegation-restore';
import { clearsOnSteer, composeDelivery, type DeliveryDeps } from '../delivery-queue';
import { applySteerQueue, dropUnsetQueue, publishQueueClone } from '../queue-state';
import { message } from '../requests/common';
import { attemptExtra } from '../run-record';
import { queueHoldAfter } from '../run-end';
import { attemptFacts, dropSteers, publishRestored, queueFacts, restartFact, returnFacts, steerOf, type SteerChain } from '../steer-steps';
import { markSteerCut } from '../send-cancel';
import { applySteerFields, pickedTarget, runningTarget, steerInput, steerItem, steerNative,
  type SteerBatch, type SteerCommit, type SteerMessage, type SteerPlan } from '../store-steer';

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
  commit: SteerCommit;
  reportError: (message: string) => void;
  changed: () => void;
  deliverSteer: (session: Session, turn: Turn, id: string, text: string, active: Active, delivery?: string[], item?: QueuedRequest) => void;
}

/** Both schedule joins and follow-up acceptance use the same native predicates as queue selection. */
export function sameTarget(turn: Turn, pick: NonNullable<QueuedRequest['execution']>): boolean {
  return steerNative().wsSameTarget(runningTarget(turn), pickedTarget(pick));
}

export function steerable(item: QueuedRequest, turn: Turn, files: boolean): boolean {
  return steerNative().wsSteerable(steerItem(item), runningTarget(turn), files);
}

type ManualSend = { id: string; sender?: SentFrom };

function composeGroups(deps: DeliveryDeps, session: Session, groups: SteerPlan['groups'], cutLong: boolean) {
  const messages: (SteerMessage & { text: string })[] = [];
  groups.forEach((group, index) => {
    for (let ids = group.ids; ids.length;) {
      const composed = composeDelivery(deps, session, ids, { cutLong });
      if (!composed.included.length) break;
      messages.push({ group: index, id: randomUUID(), included: composed.included,
        sources: JSON.stringify(composed.sources), text: composed.steerText });
      ids = composed.deferred;
    }
  });
  return messages;
}

export function steerQueued<Active extends { controller: AbortController; canReadMore?: boolean }>(
  deps: SteerBatchDeps<Active>, live: Session, only?: ManualSend): number {
  const session = deps.session(live.id) ?? live;
  const queue = session.queue ?? [];
  if (!only && !queue.length) return 0;
  const target = deps.steerTarget(session);
  const turn = target?.turn;
  const active = target?.active;
  const snapshot = (current: typeof target): SteerBatch => {
    const refused = active && deps.refused(active);
    return {
      manual: !!only, wanted: only?.id ?? '',
      available: !!current && current.active === active && current.turn === turn && !deps.preparing(session.id),
      blocked: deps.closing() || !!deps.storageError() || !!active?.controller.signal.aborted || deps.session(live.id) !== session,
      files: !!turn && deps.steerFiles(turn), run: runningTarget(turn),
      items: (session.queue ?? []).map(item => steerItem(item, refused)),
      via: only?.sender?.via ?? '', sender: JSON.stringify(only?.sender) ?? '', cut: active?.canReadMore === true,
    };
  };
  const batch = snapshot(target);
  const input = steerInput('batch', session, turn);
  // Judge first without save rows: composition, budgets and the save all depend on what gets picked.
  const plan = steerNative().wsPlan(batch);
  if (!plan.selected.length) return plan.refusal;
  if (!turn || !active) return 0;
  const messages = composeGroups(deps.delivery, session, plan.groups, batch.cut);
  for (const index of plan.selected) deps.raise(turn, queue[index], session);
  input.batch = [snapshot(deps.steerTarget(session))];
  input.expected = [plan];
  input.messages = messages;
  const current = session.queue ?? [];
  input.users = Array<string>(current.length).fill('');
  for (const index of plan.selected) {
    if (current[index]) input.users[index] = JSON.stringify(steerOf(current[index], input.now));
  }
  const { changes, error } = deps.commit(session, input, 'full');
  if (error !== undefined) {
    deps.reportError(`대기 중인 글을 이 요청에 넣는 기록을 저장하지 못해 보내지 않았습니다. ${message(error)}`);
    return 0;
  }
  if (!changes.changed) return changes.refusal;
  const prior = session.queue!;
  applySteerQueue(session, changes.queue);
  session.updatedAt = changes.updated;
  const writes = changes.writes.map(write => {
    const steer: Steer = JSON.parse(write.record);
    const item = write.item >= 0 ? { ...prior[write.item] } : undefined;
    if (item) applySteerFields(item, changes.own);
    return { steer, item, text: item?.text ?? messages[write.message].text };
  });
  if (writes.length) turn.steers = [...(turn.steers ?? []), ...writes.map(write => write.steer)];
  if (changes.notify) deps.changed();
  for (const { steer, text, item } of writes) deps.deliverSteer(session, turn, steer.id, text, active, steer.delivery, item);
  return 0;
}

/** Record attempts at finalization for writes still awaiting an engine answer. */
export function recordSteerAttempts(sessions: readonly Session[], ids: readonly string[], turnId: string, at: string, state: DeliveryAttempt['state'], applyOnly?: ReadonlySet<string>): void {
  for (const session of sessions) for (const item of session.delegations ?? []) {
    if (!ids.includes(item.id)) continue;
    const extra = attemptExtra(item, applyOnly);
    recordDeliveryAttempt(item, { via: 'steer', turnId, at, state, ...(extra ? { extra } : {}) });
  }
}

export interface SteeredDeps {
  commit: SteerCommit;
  applyOnly: ReadonlySet<string>;
  startedAt: (sessionId: string, steerId: string) => string | undefined;
  acknowledge: (session: Session) => SettlementInput;
  reset: (ids: string[]) => void;
}

/** The native ack consumes the same settlement facts as DeliveryBatches. Publish
 * even on error so the request end sees every confirmed delivery. */
export function acceptSteeredDelivery(deps: SteeredDeps, session: Session, turn: Turn, id: string,
  messageId: string | undefined, rewind: 'message' | 'turn' | undefined, full: boolean) {
  const input = steerInput('event', session, turn, id);
  const steer = turn.steers?.[input.index];
  if (!steer) return;
  // Avoid opening a deferred reply or projecting the head on a repeat event.
  const mode = input.status === 'delivered' ? 'none' : full ? 'full' : 'single';
  if (mode !== 'none') {
    const marked = { ...steer };
    markSteerCut(marked, turn, messageId, rewind);
    if (marked.cut !== steer.cut) input.cut = JSON.stringify(marked.cut);
    input.clears = clearsOnSteer(session, steer.sentFrom);
    input.restart = restartFact(turn, steer);
    if (input.delivery) {
      input.at = deps.startedAt(session.id, id) ?? new Date().toISOString();
      attemptFacts(session, input, deps.applyOnly);
      input.queue = queueFacts(session);
      input.childOrders = (session.childResults ?? []).map(child => ({ keys: order(child) }));
      input.ack = [deps.acknowledge(session)];
    }
  }
  const { changes, error } = deps.commit(session, input, mode, result => {
    applySteerFields(steer, result.steer);
    applySteerFields(turn, result.turn);
    for (const edit of result.children) applySteerFields(session.childResults![edit.index], edit.fields);
    if (result.replaceQueue) applySteerQueue(session, result.queue);
    if (input.ack.length) {
      applySettlement(session, result.ack, input.ack[0]);
      deps.reset(result.ack.reset);
    }
  });
  if (error !== undefined) throw error;
  return { notify: changes.notify, corrected: changes.ack.steer.length > 0 };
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
    changeDelivery(session, settlementInput(session, {
      kind: 'unconfirmed', ids: steer.delivery,
      hold: { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '엔진이 받았는지 확인하지 못했어. 다시 보내면 두 번 받을 수 있어.', i18n: wire('wireWork.held.deliveryUnconfirmed') },
    }));
  }
}

/** Service dependencies for returning steering steps to the queue at request end. */
export interface ReleaseSteerDeps {
  session: (id: string) => Session | undefined;
  commit: SteerCommit;
  /** Report persistence failure as a write blockage. */
  storageFailed: (error: unknown) => void;
  reportError: (message: string) => void;
}

/** Release the retained agy entries and unstarted chain in their original order.
 * A different live conversation needs its own save before request finalization. */
export function releaseSteers(deps: ReleaseSteerDeps, session: Session, turn: Turn, chain: SteerChain | undefined): void {
  if (!chain) return;
  const agy = chain.agySteps ?? [];
  delete chain.agySteps;
  const steps = chain.steps;
  if (!steps.length && !agy.length) return;
  const live = deps.session(session.id) ?? session;
  const current = live.turns.find(entry => entry.id === turn.id);
  const input = steerInput('release', live, current);
  returnFacts(input, live, turn, chain, steps, agy);
  const separate = live !== session && (steps.length > 0 || input.steps.some(step => step.cancelled));
  const { error } = deps.commit(live, input, separate ? 'full' : 'none', changes => {
    chain.steps.length = 0;
    publishRestored(chain, changes);
    if (changes.replaceQueue) applySteerQueue(live, changes.queue, input.steps);
    for (const target of new Set([live, session])) {
      dropSteers(target.turns.find(entry => entry.id === turn.id), changes.dropIds);
      publishQueueClone(target, live);
      dropUnsetQueue(target);
    }
  });
  if (error !== undefined) {
    deps.storageFailed(error);
    deps.reportError(`되돌린 추가 지시를 저장하지 못했습니다. ${message(error)}`);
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
  budgetHold?: (session: Session, item: Delegation, applied?: boolean, turn?: Turn | null) => { text: string; i18n: WireText } | undefined;
  /** Delegations whose queued entry only carries an apply result. */
  applyOnly?: ReadonlySet<string>;
  /** Called once after saving a newly held entry. The service connects review notifications and child reports to parents. */
  held?: (session: Session, queueItemId: string, reason: string, reasonI18n: WireText | undefined) => void;
}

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
    const batch = command.kind !== 'activity' && command.kind !== 'ack'
      && !(command.kind === 'write' && command.recovered);
    const last = batch ? session.turns.at(-1) : undefined;
    const input = settlementInput(session, command, {
      closing: this.deps.closing(), steering: (batch || command.kind === 'ack') && this.deps.steering(session), wait: BATCH_WAIT_MS, resumed: this.resumed,
      hold: batch ? this.deps.budgetHold : undefined, applyOnly: this.deps.applyOnly, restored: restoredHold,
      interrupted: { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '앱 종료로 중단된 쓰기 위임 결과가 있어 멈춰 뒀어. 이어서 실행하면 메인이 알아.', i18n: wire('wireWork.held.exitWriteDelegation') },
      after: last && queueHoldAfter(last, false), recovery: last && queueHoldAfter(last, true),
    });
    const { changes, error } = persist ? this.deps.commit(session, input) : { changes: changeDelivery(session, input), error: undefined };
    this.resetResumed(changes.reset);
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

  acknowledge(session: Session): SettlementInput {
    return settlementInput(session, { kind: 'ack', hold: correctionHold, steering: this.deps.steering(session) });
  }

  resetResumed(ids: string[]): void {
    for (const id of ids) this.resumed.delete(id);
  }

  settle(session: Session, id: string): void {
    this.act(session, { kind: 'settle', id }, false);
  }

  queueApplied(session: Session, id: string): void {
    this.act(session, { kind: 'applied', id }, false);
  }

  steerOpened(session: Session): void {
    // Every request passes here, and a chat without delegations has nothing to judge.
    if (!session.delegations?.length) return;
    if (this.act(session, { kind: 'opened' }, true).changed) this.deps.changed();
  }

  runEnded(session: Session, turn: Turn): void {
    if (!session.delegations?.length) return;
    if (this.act(session, { kind: 'ended', id: turn.id, state: turn.status }, true).changed) this.deps.changed();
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
   * Skip boot recovery because restart holds are silent and recoverAtBoot handles parent reporting via checkReport.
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
