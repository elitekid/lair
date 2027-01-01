// Sent message cancellation handlers take only the required functions and values from the service.
import { cancelDelivery } from './delegation-state';
import { setSteerCancelled, setSteerCut } from './turn-state';
import type { EngineId, Session, Steer, Turn } from '../shared/contracts';
import { WireError, wire, type WireText } from '../shared/i18n/wire';
import { sameSendCancelTarget, sendCancelTarget, type SendCancelTarget } from '../logic/send-cancel';
import { logLine } from './app-log';
import { stoppedHold } from './run-end';
import { addUsageRow, usageRowOf } from './delegation/usage';
import { RUNNING, message } from './requests/common';
import { wireReason } from './wire-reason';
import { delegationOf } from './live-copies';
import type { SendCancelCommand, SendCancelOutcome } from './store-cancel';

/** Minimal dependencies for withdrawing a request stopped before dispatch. */
export interface WithdrawDeps {
  session(id: string): Session | undefined;
  closing(): boolean;
  storageFailed(): boolean;
  hasPendingResult(sessionId: string, turnId: string): boolean;
  receiptRefs(sessionId: string, turnId: string): Array<{ hostId: string; requestId: string }>;
  receiptState(hostId: string, requestId: string): string | undefined;
  readDraft(sessionId: string): { text: string; revision: number };
  /** Judge, change and save in one call, updating the live chat only on success. */
  sendCancel(session: Session, command: SendCancelCommand): SendCancelOutcome;
  trustedHost(): { hostId: string } | null;
  /** Request IDs blocked for this app lifetime even when the receipt ledger is unavailable. */
  withdrawnRequests: Map<string, Set<string>>;
  dropCheckpoint(sessionId: string, turnId: string): Promise<unknown>;
  changed(sessionId: string): void;
  reportError(text: string, i18n?: WireText): void;
}

/**
 * Withdraw a request stopped by the user before it reached the engine and return its text and attachments to the composer.
 * On transaction failure delete nothing and leave it interrupted. Report drafts over 50,000 characters or 16 attachments without withdrawing them.
 */
export function withdrawStopped(deps: WithdrawDeps, session: Session, turn: Turn): void {
  const live = deps.session(session.id);
  // Withdraw temporary chat requests too. Storage uses only an in-memory ledger for them.
  if (!live || deps.closing() || deps.storageFailed() || turn.status !== 'interrupted' || turn.dispatch === 'sent'
    || live.turns.at(-1)?.id !== turn.id || deps.hasPendingResult(session.id, turn.id)) return;
  const refs = deps.receiptRefs(session.id, turn.id);
  try {
    // Never withdraw once the receipt reaches dispatching or later.
    for (const ref of refs) {
      const state = deps.receiptState(ref.hostId, ref.requestId);
      if (state === 'dispatching' || state === 'running' || state === 'completed') return;
    }
    const draft = deps.readDraft(live.id);
    // Record request IDs without receipt rows as discarded in the same transaction.
    const host = deps.trustedHost();
    const result = deps.sendCancel(live, { withdraw: true, judgeOnly: false, current: true, draft, at: new Date().toISOString(),
      hostId: host && !live.temporary ? host.hostId : '', refs });
    if (result.refused === 'too-long') {
      deps.reportError('엔진에 보내기 전에 취소했지만 글이나 첨부가 너무 많아 요청을 남겨 뒀어.', wire('wireWork.stop.withdrawTooLong'));
      return;
    }
    if (result.refused) return;
    // Also block IDs without ledger access (no host or temporary chat) and malformed IDs for this app lifetime. Clear on chat deletion.
    const gone = deps.withdrawnRequests.get(live.id) ?? new Set<string>();
    gone.add(turn.id);
    deps.withdrawnRequests.set(live.id, gone);
    // Under lock delete only this request's checkpoint records and Git refs. Keep the withdrawal on failure and defer leftovers to the next cleanup.
    for (const id of result.dropTurns) void deps.dropCheckpoint(live.id, id).catch(() => undefined);
    deps.changed(live.id);
    deps.reportError('엔진에 보내기 전에 취소했어. 글을 입력창에 돌려놓았어.', wire('wireWork.stop.withdrawn'));
  } catch (error) {
    logLine('backend', `보내기 전 취소한 요청을 거두지 못했어. ${message(error)}`);
  }
}

// ---- Cancel messages already sent to the engine ----

/** Engine adapter rewind support (capabilities.rewind). Absence means rewind is unavailable. */
export type RewindCapability = (engine: EngineId) => 'message' | 'turn' | undefined;

/**
 * Record steer.cut when a follow-up enters the conversation. Claude records only replay messages with IDs. The result path without IDs has no known position.
 * Omit reply snapshots over 20,000 characters and treat the position as unknown. rewind is this turn's engine capabilities.rewind value.
 */
export function markSteerCut(steer: Steer, turn: Turn, messageId: string | undefined, rewind: 'message' | 'turn' | undefined): void {
  if (messageId !== undefined || (turn.execution && rewind !== 'message')) {
    setSteerCut(steer, { at: new Date().toISOString(), ...(turn.reply.length <= 20000 ? { reply: turn.reply } : {}), ...(messageId ? { messageId } : {}) });
  }
}

/** Mark follow-ups the engine reported canceled on interruption. agy also requeues delegation results undelivered to the model. */
export function markSteerCancelled(turn: Turn, id: string): boolean {
  const steer = turn.steers?.find(item => item.id === id);
  if (!steer || (steer.delivery && turn.execution?.engine !== 'agy') || steer.status === 'delivered' || steer.cancelled) return false;
  setSteerCancelled(steer);
  return true;
}

/** Minimal service interface for sent message cancellation. */
export interface SendCancelDeps extends Pick<WithdrawDeps, 'session' | 'storageFailed' | 'hasPendingResult' | 'readDraft' | 'sendCancel' | 'trustedHost' | 'withdrawnRequests' | 'dropCheckpoint' | 'changed' | 'reportError'> {
  /** Active run or undefined. Record cancellation intent on the run as cancelSent. done settles after the run has applied it. */
  active(sessionId: string): { turnId: string; compactionId?: string; cancelSent?: SendCancelTarget; done: Promise<void> } | undefined;
  /** User stop via existing stop(sessionId, true). */
  stop(sessionId: string): void;
  /** Receipt row keys for requested IDs, omitting missing IDs. */
  refsOf(sessionId: string, requestIds: string[]): Array<{ hostId: string; requestId: string }>;
  /** Populate raw activity and approval data for skeletal turns before partial edits. */
  fillDetails(session: Session, turns: Turn[]): void;
  capabilityOf: RewindCapability;
  /** Stop one delegation. Ignore missing or finished delegations. */
  stopDelegation(sessionId: string, delegationId: string): void;
}

/** Totals that keep the usage of the removed turn, unless it was already excluded from them. */
function canceledUsageWith(live: Session, turn: Turn): Session['canceledUsage'] {
  const row = usageRowOf(turn);
  if (!row) return undefined;
  const rows = new Map<EngineId, NonNullable<Session['canceledUsage']>[number]>();
  for (const saved of live.canceledUsage ?? []) rows.set(saved.engine, { ...saved });
  addUsageRow(rows, row);
  return [...rows.values()];
}

/** The facts of one cancellation. judgeOnly asks only for a refusal. */
function cancelCommand(deps: SendCancelDeps, live: Session, turn: Turn, target: SendCancelTarget, judgeOnly: boolean): SendCancelCommand {
  const host = deps.trustedHost();
  // Rows of every ID the cancellation may discard. The native call keeps those it does.
  const ids = new Set([turn.id, ...(turn.steers ?? []).filter(item => !item.delivery).map(item => item.id), ...(target.steerId !== undefined ? [target.steerId] : [])]);
  return {
    withdraw: false, judgeOnly, ...(target.steerId !== undefined ? { steerId: target.steerId } : {}), hold: stoppedHold(),
    current: sameSendCancelTarget(sendCancelTarget(live), target), capabilityOf: deps.capabilityOf,
    draft: deps.readDraft(live.id), usage: canceledUsageWith(live, turn), at: new Date().toISOString(),
    hostId: host && !live.temporary ? host.hostId : '', refs: judgeOnly ? [] : deps.refsOf(live.id, [...ids]),
  };
}

/**
 * Validate target, storage errors, pendingResults and text/attachment limits. Reject with a coded WireError without changes on validation failure.
 * For active runs set active.cancelSent and invoke existing stop handling. Completion calls completeSendCancel after saving results. Otherwise finish immediately.
 * Return true on completion or handoff to a running turn. Return false if completion failed and completeSendCancel already reported why.
 * A finished turn still in its closing steps returns a promise, so the reply comes after the cancellation instead of before it.
 */
export function cancelSent(deps: SendCancelDeps, session: Pick<Session, 'id'>, target: SendCancelTarget): boolean | Promise<boolean> {
  const live = deps.session(session.id);
  if (!live) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
  if (deps.storageFailed() || deps.hasPendingResult(live.id, target.turnId)) throw new WireError(wire('wireWork.sendCancel.savePending'), '저장이 끝나지 않아 지금은 취소할 수 없어.');
  const turn = live.turns.find(item => item.id === target.turnId);
  if (!turn || live.turns.at(-1)?.id !== turn.id) throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
  const judged = deps.sendCancel(live, cancelCommand(deps, live, turn, target, true));
  if (judged.refused === 'too-long') throw new WireError(wire('wireWork.sendCancel.tooLong'), '글이나 첨부가 입력창에 돌려놓기에 너무 많아 취소하지 않았어.');
  if (judged.refused) throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
  const active = deps.active(live.id);
  if (active) {
    if (active.compactionId || active.turnId !== turn.id) throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
    active.cancelSent = { turnId: target.turnId, ...(target.steerId !== undefined ? { steerId: target.steerId } : {}) };
    deps.stop(live.id);
    // A running turn shows that it is stopping. A finished one would look as if nothing happened.
    return RUNNING.has(turn.status) || active.done.then(() => true);
  }
  return completeSendCancel(deps, live, turn, target);
}

/**
 * Complete cancellation after run results are saved or when idle. In one synchronous section recheck storage errors and pendingResults, then let one
 * native call recheck target, draft and text/attachment limits, change and save. The live chat changes only when that call succeeds.
 * If final status is unknown, report without canceling because the engine may still run. On failure change nothing, notify and return false.
 */
export function completeSendCancel(deps: SendCancelDeps, session: Session, turn: Turn, target: SendCancelTarget): boolean {
  const refuse = (key: 'wireWork.sendCancel.notTarget' | 'wireWork.stop.cancelUnknown' | 'wireWork.sendCancel.savePending' | 'wireWork.sendCancel.tooLong' | 'wireWork.sendCancel.draftChanged'): false => {
    // The UI selects text by key. Keep the key in the first field for logging.
    deps.reportError(key, wire(key));
    return false;
  };
  const live = deps.session(session.id);
  if (!live) return false;
  const last = live.turns.at(-1);
  if (!last || last.id !== target.turnId || last.id !== turn.id) return refuse('wireWork.sendCancel.notTarget');
  if (last.status === 'unknown') return refuse('wireWork.stop.cancelUnknown');
  if (deps.storageFailed() || deps.hasPendingResult(live.id, last.id)) return refuse('wireWork.sendCancel.savePending');
  if (RUNNING.has(last.status)) return refuse('wireWork.sendCancel.notTarget');
  try {
    deps.fillDetails(live, [last]);
    // For temporary chats or absent hosts, discarded IDs are blocked in memory for the app lifetime.
    const result = deps.sendCancel(live, cancelCommand(deps, live, last, target, false));
    if (result.refused === 'too-long') return refuse('wireWork.sendCancel.tooLong');
    if (result.refused === 'gone') return refuse('wireWork.sendCancel.notTarget');
    if (result.refused) return refuse('wireWork.sendCancel.draftChanged');
    const gone = deps.withdrawnRequests.get(live.id) ?? new Set<string>();
    for (const id of result.receiptIds) gone.add(id);
    deps.withdrawnRequests.set(live.id, gone);
    // Keep delegation objects held by runs and apply their flags here.
    for (const id of result.canceledDelegations) {
      const item = delegationOf(live, id);
      if (!item) continue;
      cancelDelivery(live, id);
      if (item.status !== 'running') continue;
      try {
        deps.stopDelegation(live.id, id);
      } catch {
        // Finished delegations need no stop.
      }
    }
    for (const id of new Set(result.dropTurns)) void deps.dropCheckpoint(live.id, id).catch(() => undefined);
    deps.changed(live.id);
    return true;
  } catch (error) {
    logLine('backend', /* i18n-keep: Developer log. */ `보낸 글 취소를 마치지 못했어. ${message(error)}`);
    deps.reportError(message(error), wire('wireWork.sendCancel.failed', wireReason(error)));
    return false;
  }
}

/** Minimal post-cancellation dependencies moved from service.ts. */
export interface AfterSendCancelDeps {
  session(id: string): Session | undefined;
  closing(): boolean;
  cancelMainApplies(session: Session): void;
  /** Hold queued items using the same reason as stop. */
  hold(session: Session): void;
  report(sessionId: string): void;
  closeBudget(session: Session): void;
}

/** After successful cancellation, withdraw scheduled application to main and hold queued items. Skip automatic compaction, recovery, restart and drain. */
export function afterSendCancel(deps: AfterSendCancelDeps, session: Session): void {
  const live = deps.session(session.id) ?? session;
  deps.cancelMainApplies(live);
  deps.hold(live);
  if (!deps.closing()) deps.report(live.id);
  deps.closeBudget(live);
}
