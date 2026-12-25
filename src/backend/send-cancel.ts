// Sent message cancellation handlers take only the required functions and values from the service.
import type { Attachment, EngineId, EngineThread, QueuedRequest, Session, Steer, Turn } from '../shared/contracts';
import type { SteerCut } from '../shared/session-run';
import { WireError, wire, type WireText } from '../shared/i18n/wire';
import type { LastCanceled } from '../shared/send-cancel-types';
import { copiedTurn, threadSlot } from '../logic/records';
import { personSent, sameSendCancelTarget, sendCancelTarget, type SendCancelTarget } from '../logic/send-cancel';
import { logLine } from './app-log';
import { addUsageRow, usageRowOf } from './delegation/usage';
import { RUNNING, message } from './requests/common';
import { stoppedHold } from './run-end';
import { mergeIntoDraft, planWithdraw } from './run-stop';
import { wireReason } from './wire-reason';
import { copySession } from './turn-detail';

/** Minimal dependencies for withdrawing a request stopped before dispatch. */
export interface WithdrawDeps {
  session(id: string): Session | undefined;
  closing(): boolean;
  storageFailed(): boolean;
  hasPendingResult(sessionId: string, turnId: string): boolean;
  receiptRefs(sessionId: string, turnId: string): Array<{ hostId: string; requestId: string }>;
  receiptState(hostId: string, requestId: string): string | undefined;
  readDraft(sessionId: string): { text: string; revision: number };
  withdrawTurn(next: Session, turnId: string, draftText: string, revision: number, refs: Array<{ hostId: string; requestId: string }>, discarded?: { hostId: string; requestIds: string[] }): boolean;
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
    const plan = planWithdraw(live, turn, draft.text);
    if (!plan) {
      deps.reportError('엔진에 보내기 전에 취소했지만 글이나 첨부가 너무 많아 요청을 남겨 뒀어.', wire('wireWork.stop.withdrawTooLong'));
      return;
    }
    const { next, text, cleared } = plan;
    // Record request IDs without receipt rows as discarded in the same transaction.
    const host = deps.trustedHost();
    const saved = deps.withdrawTurn(next, turn.id, text, draft.revision, refs, host && !live.temporary ? { hostId: host.hostId, requestIds: [turn.id] } : undefined);
    if (!saved) return;
    // Also block IDs without ledger access (no host or temporary chat) and malformed IDs for this app lifetime. Clear on chat deletion.
    const gone = deps.withdrawnRequests.get(live.id) ?? new Set<string>();
    gone.add(turn.id);
    deps.withdrawnRequests.set(live.id, gone);
    live.turns = next.turns;
    if (turn.attachments?.length) live.pendingAttachments = next.pendingAttachments;
    if (cleared?.length) live.relocations = next.relocations;
    // Under lock delete only this request's checkpoint records and Git refs. Keep the withdrawal on failure and defer leftovers to the next cleanup.
    void deps.dropCheckpoint(live.id, turn.id).catch(() => undefined);
    deps.changed(live.id);
    deps.reportError('엔진에 보내기 전에 취소했어. 글을 입력칸에 돌려놓았어.', wire('wireWork.stop.withdrawn'));
  } catch (error) {
    logLine('backend', `보내기 전 취소한 요청을 거두지 못했어. ${message(error)}`);
  }
}

// ---- Cancel messages already sent to the engine ----

/** Engine adapter rewind support (capabilities.rewind). Absence means rewind is unavailable. */
export type RewindCapability = (engine: EngineId) => 'message' | 'turn' | undefined;

export interface EngineRewindPlan {
  /** All engine chat bindings after cancellation. Preserve current values if unchanged. */
  threads: Session['engineThreads'];
  /** Clear the binding to start a fresh engine chat with prior history handed over on the next request. */
  freshThread: boolean;
  /** Claude's cut point when trimming only a follow-up instruction. Replace the turn endpoint (engineEndId) with this value. */
  engineEndId?: string;
}

/**
 * Pure calculation of binding changes for cancellation. Modify only this turn's slot. K is the last earlier turn sent to the engine in that slot (dispatch sent).
 * No cut cancels the entire turn. 'unconfirmed' means written without a delivery marker. SteerCut locates a delivered instruction.
 * Do nothing for unbound or unsent turns. If trimming only an instruction while rewind is pending, clear the binding because the position is unreliable.
 */
export function planEngineRewind(session: Session, turn: Turn, cut: SteerCut | 'unconfirmed' | undefined, capabilityOf: RewindCapability): EngineRewindPlan {
  const unchanged: EngineRewindPlan = { threads: session.engineThreads, freshThread: false };
  if (session.temporary || turn.dispatch !== 'sent') return unchanged;
  const engine = (turn.execution?.engine ?? session.engine ?? 'codex') as EngineId;
  const slot = threadSlot(engine, turn.execution?.account?.id);
  const binding = session.engineThreads?.[slot];
  if (!binding?.threadId) return unchanged;
  const index = session.turns.findIndex(item => item.id === turn.id);
  const earlier = index < 0 ? session.turns : session.turns.slice(0, index);
  const previous = [...earlier].reverse().find(item => !copiedTurn(item) && item.dispatch === 'sent'
    && threadSlot((item.execution?.engine ?? session.engine ?? 'codex') as EngineId, item.execution?.account?.id) === slot);
  const clear = (): EngineRewindPlan => {
    const { [slot]: _gone, ...rest } = session.engineThreads ?? {};
    return { threads: Object.keys(rest).length ? rest : undefined, freshThread: earlier.length > 0 };
  };
  // Rewind may remove a request carrying the app block, so also clear the sentContext fingerprint.
  const { sentContext: _sent, ...kept } = binding;
  const set = (patch: Partial<EngineThread>): EngineRewindPlan => ({ threads: { ...session.engineThreads, [slot]: { ...kept, ...patch } }, freshThread: false });
  const capability = capabilityOf(engine);
  if (cut === undefined) {
    if (!previous) return clear();
    if (capability === 'message') return previous.engineEndId ? set({ rewind: { messageId: previous.engineEndId }, lastTurnId: previous.id }) : clear();
    if (capability === 'turn') return turn.engineTurnId ? set({ rewind: { beforeTurnId: turn.engineTurnId }, lastTurnId: previous.id }) : clear();
    return clear();
  }
  if (binding.rewind) return clear();
  // For Codex engines rewind to before this turn. Keep it in the app for incremental handoff to the model on the next request.
  const beforeTurn = (): EngineRewindPlan => (turn.engineTurnId && previous ? set({ rewind: { beforeTurnId: turn.engineTurnId }, lastTurnId: previous.id }) : clear());
  if (cut === 'unconfirmed') {
    if (capability === 'message') return turn.engineEndId ? set({ rewind: { messageId: turn.engineEndId } }) : clear();
    return capability === 'turn' ? beforeTurn() : clear();
  }
  if (capability === 'message') return cut.messageId ? { ...set({ rewind: { messageId: cut.messageId } }), engineEndId: cut.messageId } : clear();
  return capability === 'turn' ? beforeTurn() : clear();
}

/**
 * Record steer.cut when a follow-up enters the conversation. Claude records only replay messages with IDs. The result path without IDs has no known position.
 * Omit reply snapshots over 20,000 characters and treat the position as unknown. rewind is this turn's engine capabilities.rewind value.
 */
export function markSteerCut(steer: Steer, turn: Turn, messageId: string | undefined, rewind: 'message' | 'turn' | undefined): void {
  if (messageId !== undefined || (turn.execution && rewind !== 'message')) {
    steer.cut = { at: new Date().toISOString(), ...(turn.reply.length <= 20000 ? { reply: turn.reply } : {}), ...(messageId ? { messageId } : {}) };
  }
}

/** Mark follow-ups the engine reported canceled on interruption. agy also requeues delegation results undelivered to the model. */
export function markSteerCancelled(turn: Turn, id: string): boolean {
  const steer = turn.steers?.find(item => item.id === id);
  if (!steer || (steer.delivery && turn.execution?.engine !== 'agy') || steer.status === 'delivered' || steer.cancelled) return false;
  steer.cancelled = true;
  return true;
}

/** turn cancels the entire turn, queued returns unwritten instructions only to the composer, cut locates delivered instructions and unconfirmed covers writes without delivery markers. */
export type SendCancelWay =
  | { way: 'turn' }
  | { way: 'queued'; text: string; attachments: Attachment[]; fromTurn: boolean }
  | { way: 'cut'; steer: Steer; cut: SteerCut }
  | { way: 'unconfirmed'; steer: Steer };

/** Select the target's cancellation mode. Return undefined if the instruction cannot be found. */
export function sendCancelWay(session: Session, turn: Turn, steerId: string | undefined, capabilityOf: RewindCapability): SendCancelWay | undefined {
  if (steerId === undefined) return { way: 'turn' };
  const steer = turn.steers?.find(item => item.id === steerId);
  if (!steer) {
    // If releaseSteers requeued unwritten instructions at completion, look for the matching ID in the queue.
    const item = session.queue?.find(entry => entry.id === steerId && !entry.delivery);
    return item ? { way: 'queued', text: item.text, attachments: item.attachments ?? [], fromTurn: false } : undefined;
  }
  if (steer.delivery) return undefined;
  if (steer.status === 'sending') return { way: 'queued', text: steer.text, attachments: steer.attachments ?? [], fromTurn: true };
  // Cancel the whole turn if a delivered instruction lacks a known cut point or cut.reply snapshot because it cannot be trimmed alone.
  if (steer.status === 'delivered') return steer.cut?.reply !== undefined ? { way: 'cut', steer, cut: steer.cut } : { way: 'turn' };
  const engine = (turn.execution?.engine ?? session.engine ?? 'codex') as EngineId;
  if (capabilityOf(engine) === 'message' && !turn.engineEndId) return { way: 'turn' };
  return { way: 'unconfirmed', steer };
}

/** First 80 characters of the first line for cancellation notices and file rollback titles. */
function titleOf(text: string): string {
  const line = text.split('\n').map(item => item.trim()).find(Boolean) ?? '';
  return line.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
}

type CanceledRows = NonNullable<Session['canceledUsage']>;

interface SendCancelPlan {
  next: Session;
  text: string;
  /** Turn removed from the chat on whole-turn cancellation. Absent for instruction or composer-only cancellations. */
  removedTurnId?: string;
  /** Request IDs to mark discarded in the receipt ledger, creating tombstones for missing rows. */
  receiptIds: string[];
  /** Delegation IDs whose results must be marked for withholding from the model. */
  canceledDelegations: string[];
  /** Request IDs for checkpoint record and Git ref cleanup on success (previous lastCanceled and pre-dispatch turns). */
  dropTurns: string[];
}

/** Build a pure cancellation plan returning a clone next without mutating the chat. Return 'too-long' for excess text or attachments and 'gone' for missing targets. */
function planSentCancel(live: Session, turn: Turn, target: SendCancelTarget, draftText: string, capabilityOf: RewindCapability, at: string): SendCancelPlan | 'too-long' | 'gone' {
  const way = sendCancelWay(live, turn, target.steerId, capabilityOf);
  if (!way) return 'gone';
  const pending = live.pendingAttachments ?? [];
  const previousId = live.lastCanceled?.id;
  const dropTurns = previousId ? [previousId] : [];
  const withPending = (next: Session, list: Attachment[]): void => { if (list.length !== pending.length) next.pendingAttachments = list; };
  const setLast = (next: Session, last: LastCanceled): void => { next.lastCanceled = last; };
  const delegationsSince = (from: string | undefined): string[] => (live.delegations ?? [])
    .filter(item => item.turnId === turn.id && (from === undefined || item.createdAt >= from)).map(item => item.id);

  if (way.way === 'queued') {
    const merged = mergeIntoDraft([way.text], way.attachments, pending, draftText);
    if (!merged) return 'too-long';
    const next = copySession(live);
    if (way.fromTurn) {
      const copy = next.turns.find(item => item.id === turn.id);
      if (copy?.steers) { copy.steers = copy.steers.filter(item => item.id !== target.steerId); if (!copy.steers.length) delete copy.steers; }
    }
    if (next.queue) { next.queue = next.queue.filter(item => item.id !== target.steerId); if (!next.queue.length) delete next.queue; }
    withPending(next, merged.pending);
    setLast(next, { id: target.steerId!, at, title: titleOf(way.text), files: 0, steer: true });
    return { next, text: merged.text, receiptIds: [target.steerId!], canceledDelegations: [], dropTurns };
  }

  if (way.way === 'turn') {
    const texts = (turn.steers ?? []).filter(item => !item.delivery);
    const userSteers = texts.filter(item => personSent(item.sentFrom));
    const plan = planWithdraw(live, turn, draftText, { prompts: userSteers.map(item => item.text), attachments: userSteers.flatMap(item => item.attachments ?? []) });
    if (!plan) return 'too-long';
    const { next, text } = plan;
    const rewind = planEngineRewind(live, turn, undefined, capabilityOf);
    if (rewind.threads !== live.engineThreads) { if (rewind.threads) next.engineThreads = rewind.threads; else delete next.engineThreads; }
    // Schedules and other chats did not cancel anything, so what they sent stays in the queue, paused like the rest of it.
    const hold = stoppedHold();
    const others = texts.filter(item => !personSent(item.sentFrom)).map(({ id, text, createdAt, attachments, sentFrom, requestSource, parentReport, execution }): QueuedRequest => ({ id, text, createdAt, state: 'held', heldReason: hold.text, heldReasonI18n: hold.i18n,
      ...(attachments ? { attachments } : {}), ...(sentFrom ? { sentFrom } : {}), ...(sentFrom?.via === 'ai' ? { aiWritten: true as const } : {}), ...(requestSource ? { requestSource } : {}), ...(parentReport ? { parentReport } : {}), ...(execution ? { execution } : {}) }));
    if (others.length) next.queue = [...structuredClone(others), ...(next.queue ?? [])];
    if (next.settingsProposals) {
      next.settingsProposals = next.settingsProposals.filter(item => item.turnId !== turn.id || item.items.some(entry => entry.state === 'applied'));
      if (!next.settingsProposals.length) delete next.settingsProposals;
    }
    // Add removed turn usage to canceledUsage to preserve totals unless the turn was already excluded from totals.
    const row = usageRowOf(turn);
    if (row) {
      const rows = new Map<EngineId, CanceledRows[number]>();
      for (const saved of next.canceledUsage ?? []) rows.set(saved.engine, { ...saved });
      addUsageRow(rows, row);
      next.canceledUsage = [...rows.values()];
    }
    const sent = turn.dispatch === 'sent';
    // Drop pre-dispatch checkpoints immediately via dropTurn and record zero files. Move sent turns to lastCanceled for rollback.
    if (!sent) dropTurns.push(turn.id);
    const files = sent ? Math.max(turn.checkpoint?.changed !== 'no' ? turn.checkpoint?.files?.length ?? 0 : 0, turn.changes?.length ?? 0) : 0;
    setLast(next, { id: turn.id, at, title: titleOf([turn.prompt, ...userSteers.map(item => item.text)].find(item => item.trim()) ?? ''), files,
      ...(sent && turn.checkpoint ? { checkpoint: structuredClone(turn.checkpoint) } : {}), ...(rewind.freshThread ? { freshThread: true as const } : {}) });
    const canceledDelegations = delegationsSince(undefined);
    pruneDeliveryQueue(next, canceledDelegations);
    markDeliveryCanceled(next, canceledDelegations);
    return { next, text, removedTurnId: turn.id, receiptIds: [turn.id, ...userSteers.map(item => item.id)], canceledDelegations, dropTurns };
  }

  // Trim one instruction and retain the turn.
  const { steer } = way;
  const merged = mergeIntoDraft([steer.text], steer.attachments ?? [], pending, draftText);
  if (!merged) return 'too-long';
  const next = copySession(live);
  const copy = next.turns.find(item => item.id === turn.id)!;
  const steers = copy.steers ?? [];
  const position = steers.findIndex(item => item.id === steer.id);
  const rewind = planEngineRewind(live, turn, way.way === 'cut' ? way.cut : 'unconfirmed', capabilityOf);
  if (rewind.threads !== live.engineThreads) { if (rewind.threads) next.engineThreads = rewind.threads; else delete next.engineThreads; }
  if (rewind.engineEndId) copy.engineEndId = rewind.engineEndId;
  let files = 0;
  let canceledDelegations: string[] = [];
  if (way.way === 'cut') {
    const { cut } = way;
    // Remove subsequent instructions including delegation results because they lie beyond the model's retained context.
    copy.steers = steers.slice(0, Math.max(0, position));
    if (!copy.steers.length) delete copy.steers;
    copy.reply = cut.reply ?? copy.reply;
    if (copy.activity) { files = copy.activity.filter(item => item.kind === 'file-change' && item.startedAt >= cut.at).length; copy.activity = copy.activity.filter(item => item.startedAt < cut.at); if (!copy.activity.length) delete copy.activity; }
    delete copy.report; delete copy.suggestions; delete copy.memoryCandidates; delete copy.evidence; delete copy.memoryAuto;
    // Remove approvals and questions after the cut to prevent their reappearance in handoff question lines.
    if (copy.approvals) { copy.approvals = copy.approvals.filter(item => item.createdAt < cut.at); if (!copy.approvals.length) delete copy.approvals; }
    if (copy.asyncQuestions) { copy.asyncQuestions = copy.asyncQuestions.filter(item => item.at < cut.at); if (!copy.asyncQuestions.length) delete copy.asyncQuestions; }
    canceledDelegations = delegationsSince(cut.at);
    pruneDeliveryQueue(next, canceledDelegations);
    markDeliveryCanceled(next, canceledDelegations);
  } else {
    copy.steers = steers.filter(item => item.id !== steer.id);
    if (!copy.steers.length) delete copy.steers;
  }
  withPending(next, merged.pending);
  setLast(next, { id: steer.id, at, title: titleOf(steer.text), files, steer: true, ...(rewind.freshThread ? { freshThread: true as const } : {}) });
  return { next, text: merged.text, receiptIds: [steer.id], canceledDelegations, dropTurns };
}

/** Mark delegations whose results must be withheld on the plan clone so the transaction saves the delegation table too. */
function markDeliveryCanceled(next: Session, canceled: readonly string[]): void {
  for (const item of next.delegations ?? []) if (canceled.includes(item.id)) item.deliveryCanceled = true;
}

/** Remove queued delivery of withheld delegation results. For partial matches remove only matching IDs. */
function pruneDeliveryQueue(next: Session, canceled: readonly string[]): void {
  if (!next.queue || !canceled.length) return;
  const gone = new Set(canceled);
  next.queue = next.queue.flatMap(item => {
    if (!item.delivery) return [item];
    const left = item.delivery.filter(id => !gone.has(id));
    return left.length ? [left.length === item.delivery.length ? item : { ...item, delivery: left }] : [];
  });
  if (!next.queue.length) delete next.queue;
}

/** Minimal service interface for sent message cancellation. */
export interface SendCancelDeps extends Pick<WithdrawDeps, 'session' | 'closing' | 'storageFailed' | 'hasPendingResult' | 'readDraft' | 'trustedHost' | 'withdrawnRequests' | 'dropCheckpoint' | 'changed' | 'reportError'> {
  /** Active run or undefined. Record cancellation intent on the run as cancelSent. */
  active(sessionId: string): { turnId: string; compactionId?: string; cancelSent?: SendCancelTarget } | undefined;
  /** User stop via existing stop(sessionId, true). */
  stop(sessionId: string): void;
  /** Receipt row keys for requested IDs, omitting missing IDs. */
  refsOf(sessionId: string, requestIds: string[]): Array<{ hostId: string; requestId: string }>;
  /** Populate raw activity and approval data for skeletal turns before partial edits. */
  fillDetails(session: Session, turns: Turn[]): void;
  cancelSentTurn(next: Session, removedTurnId: string | undefined, draftText: string, revision: number, refs: Array<{ hostId: string; requestId: string }>,
    tombstones?: { hostId: string; requestIds: string[] }): boolean;
  capabilityOf: RewindCapability;
  /** Stop one delegation. Ignore missing or finished delegations. */
  stopDelegation(sessionId: string, delegationId: string): void;
}

/** Check whether the requested target remains eligible. A matching requeued instruction still qualifies after leaving turn.steers. */
function stillTarget(live: Session, target: SendCancelTarget): boolean {
  if (sameSendCancelTarget(sendCancelTarget(live), target)) return true;
  const last = live.turns.at(-1);
  return target.steerId !== undefined && last?.id === target.turnId && !last?.steers?.some(item => item.id === target.steerId)
    && Boolean(live.queue?.some(item => item.id === target.steerId && !item.delivery && personSent(item.sentFrom)));
}

/**
 * Validate target, storage errors, pendingResults and text/attachment limits. Reject with a coded WireError without changes on validation failure.
 * For active runs set active.cancelSent and invoke existing stop handling. Completion calls completeSendCancel after saving results. Otherwise finish immediately.
 * Return true on completion or handoff to the run. Return false if completion failed and completeSendCancel already reported why.
 */
export function cancelSent(deps: SendCancelDeps, session: Pick<Session, 'id'>, target: SendCancelTarget): boolean {
  const live = deps.session(session.id);
  if (!live) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
  if (deps.storageFailed() || deps.hasPendingResult(live.id, target.turnId)) throw new WireError(wire('wireWork.sendCancel.savePending'), '저장이 끝나지 않아 지금은 취소할 수 없어.');
  const turn = live.turns.find(item => item.id === target.turnId);
  if (!turn || live.turns.at(-1)?.id !== turn.id || !stillTarget(live, target)) throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
  const planned = planSentCancel(live, turn, target, deps.readDraft(live.id).text, deps.capabilityOf, new Date().toISOString());
  if (planned === 'too-long') throw new WireError(wire('wireWork.sendCancel.tooLong'), '글이나 첨부가 입력칸에 돌려놓기에 너무 많아 취소하지 않았어.');
  if (planned === 'gone') throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
  const active = deps.active(live.id);
  if (active) {
    if (active.compactionId || active.turnId !== turn.id) throw new WireError(wire('wireWork.sendCancel.notTarget'), '지금은 이 글을 취소할 수 없어.');
    active.cancelSent = { turnId: target.turnId, ...(target.steerId !== undefined ? { steerId: target.steerId } : {}) };
    deps.stop(live.id);
    return true;
  }
  return completeSendCancel(deps, live, turn, target);
}

/**
 * Complete cancellation after run results are saved or when idle. In one synchronous section immediately before the transaction recheck target, storage errors,
 * pendingResults, draft and text/attachment limits. Use one store.cancelSentTurn transaction and update the live chat only on success.
 * If final status is unknown, report without canceling because the engine may still run. On failure change nothing, notify and return false.
 */
export function completeSendCancel(deps: SendCancelDeps, session: Session, turn: Turn, target: SendCancelTarget): boolean {
  const refuse = (key: 'wireWork.sendCancel.notTarget' | 'wireWork.stop.cancelUnknown' | 'wireWork.sendCancel.savePending' | 'wireWork.sendCancel.tooLong' | 'wireWork.sendCancel.draftChanged'): false => {
    // The UI selects text by key. Keep the key in the first field for logging.
    deps.reportError(key, wire(key));
    return false;
  };
  const live = deps.session(session.id);
  if (!live || deps.closing()) return false;
  const last = live.turns.at(-1);
  if (!last || last.id !== target.turnId || last.id !== turn.id) return refuse('wireWork.sendCancel.notTarget');
  if (last.status === 'unknown') return refuse('wireWork.stop.cancelUnknown');
  if (deps.storageFailed() || deps.hasPendingResult(live.id, last.id)) return refuse('wireWork.sendCancel.savePending');
  if (RUNNING.has(last.status) || !stillTarget(live, target)) return refuse('wireWork.sendCancel.notTarget');
  try {
    deps.fillDetails(live, [last]);
    const draft = deps.readDraft(live.id);
    const plan = planSentCancel(live, last, target, draft.text, deps.capabilityOf, new Date().toISOString());
    if (plan === 'too-long') return refuse('wireWork.sendCancel.tooLong');
    if (plan === 'gone') return refuse('wireWork.sendCancel.notTarget');
    // Mark only specified receipt IDs discarded regardless of status. Tombstone missing rows. For temporary chats or absent hosts, block in memory for the app lifetime.
    const refs = deps.refsOf(live.id, plan.receiptIds);
    const host = deps.trustedHost();
    const saved = deps.cancelSentTurn(plan.next, plan.removedTurnId, plan.text, draft.revision, refs, host && !live.temporary ? { hostId: host.hostId, requestIds: plan.receiptIds } : undefined);
    if (!saved) return refuse('wireWork.sendCancel.draftChanged');
    // Update the live chat only after transaction success.
    const gone = deps.withdrawnRequests.get(live.id) ?? new Set<string>();
    for (const id of plan.receiptIds) gone.add(id);
    deps.withdrawnRequests.set(live.id, gone);
    adoptCancel(live, plan.next);
    for (const id of plan.canceledDelegations) {
      const item = live.delegations?.find(entry => entry.id === id);
      if (!item) continue;
      item.deliveryCanceled = true;
      if (item.status !== 'running') continue;
      try {
        deps.stopDelegation(live.id, id);
      } catch {
        // Finished delegations need no stop.
      }
    }
    for (const id of new Set(plan.dropTurns)) void deps.dropCheckpoint(live.id, id).catch(() => undefined);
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

/** After commit copy changed fields from the plan clone to the live chat. Keep delegation objects held by runs and apply their flags separately. */
function adoptCancel(live: Session, next: Session): void {
  const target = live as unknown as Record<string, unknown>;
  const source = next as unknown as Record<string, unknown>;
  for (const key of ['turns', 'pendingAttachments', 'relocations', 'queue', 'engineThreads', 'canceledUsage', 'lastCanceled', 'settingsProposals']) {
    if (source[key] === undefined) delete target[key]; else target[key] = source[key];
  }
}
