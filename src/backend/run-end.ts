// Service-independent request completion helpers for progress, failure cleanup, notifications, queue hold reasons and messages, batching and start content.
import type { AttentionEvent, QueuedRequest, RecoveryEnd, Session, Turn } from '../shared/contracts';
import { WireError, wire, wireOf, type WireText } from '../shared/i18n/wire';
import { splitReply } from '../logic/reply-blocks';
import { personSent } from '../logic/send-cancel';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { displayText, turnDisplay } from '../logic/narration';
import { firstLine, message } from './requests/common';
import { EngineFailure, ExecutionUnknownError } from './engine-contract';
import { redactProviderKeys } from './provider-accounts';
import { deliveryOnly, sameSentFrom } from './app-actions';
import { sameBudgetRef } from './budget-ref';
import { wireReason } from './wire-reason';
import { holdForOrigin, setHeldReason } from './queue-state';

/** Update progress text and key together. Clear the old key when switching to unkeyed engine text. */
export function setProgress(turn: Turn, text: string, i18n?: WireText): void { turn.progress = text; if (i18n) turn.progressI18n = i18n; else delete turn.progressI18n; }

export const RECOVERY_HOLD_REASON = '자동으로 이어 가기를 기다리고 있어.';
export const RECOVERY_FAILED_HOLD_REASON = '앞 요청이 실패해 멈춰 뒀어.';

/**
 * If the final reply lacks report, suggestion and memory blocks, use blocks from the latest intermediate text for this request.
 * This covers blocks written before a handoff tool followed by only a closing line. Preserve the final reply body.
 * Run once at request end and read only descriptions containing delimiters.
 */
export function withNoteBlocks(parsed: ReturnType<typeof splitReply>, activity: Turn['activity']): ReturnType<typeof splitReply> {
  if (parsed.report || parsed.suggestions.length || parsed.memory.length || !activity) return parsed;
  for (let at = activity.length - 1; at >= 0; at--) {
    const item = activity[at];
    const source = item.kind === 'note' ? item.detail ?? item.title : '';
    if (!source.includes('LAIR_')) continue;
    const note = splitReply(redactProviderKeys(source));
    if (note.report || note.suggestions.length || note.memory.length) return { ...parsed, suggestions: note.suggestions, report: note.report, memory: note.memory };
  }
  return parsed;
}

/** Detect local input context overflow. Recheck the message because context-window also covers output limits and server errors. */
const LOCAL_INPUT_OVERFLOW = /prompt is too long|exceeds the (available )?context|too many tokens|context (length|window) exceeded/i;
/** Check repeated Claude auto-compaction stops separately so "tool output" does not trigger the output limit exclusion. */
const LOCAL_COMPACT_THRASH = /autocompact is thrashing/i;
const isLocalInputOverflow = (failure: unknown, text: string | undefined): boolean => failure === 'context-window' && !!text
  && (LOCAL_COMPACT_THRASH.test(text) || LOCAL_INPUT_OVERFLOW.test(text) && !/output/i.test(text));

/** Clean up request state, progress, error and remaining reply when runTurn throws. */
export function settleTurnFailure(turn: Turn, error: unknown, local = false): void {
  turn.status = error instanceof ExecutionUnknownError ? 'unknown'
    : error instanceof Error && error.name === 'AbortError' ? 'interrupted' : 'failed';
  setProgress(turn, turn.status === 'unknown' ? '실행 결과 확인 필요' : turn.status === 'interrupted' ? '중단됨' : '실행 실패',
    wire(turn.status === 'unknown' ? 'wireWork.progress.unknown' : turn.status === 'interrupted' ? 'wireWork.progress.interrupted' : 'wireWork.progress.failed'));
  // Redact literal keys before storing request failure text.
  turn.error = redactProviderKeys(message(error));
  // Clear absent key/argument pairs in case the request is reused. Redact keys in arguments too because they may contain raw engine text.
  const errorWire = wireOf(error);
  if (errorWire) {
    turn.errorI18n = errorWire.args
      ? { key: errorWire.key, args: Object.fromEntries(Object.entries(errorWire.args).map(([name, value]) => [name, typeof value === 'string' ? redactProviderKeys(value) : value])) }
      : { key: errorWire.key };
  } else delete turn.errorI18n;
  if (error instanceof EngineFailure) { turn.failure = error.failure; if (error.cause) turn.failureCause = error.cause; else if (local && isLocalInputOverflow(error.failure, turn.error)) turn.failureCause = 'local-input'; }
  // Strip leftover blocks only from the unfinished reply body. Ignore suggestions on stopped or failed requests.
  const parsed = splitReply(turn.reply);
  turn.reply = parsed.body;
  if (parsed.report) turn.report = parsed.report;
}

/**
 * Return the origin for completed non-human turns (AI instruction, result delivery only or schedule), otherwise undefined.
 * Follow recovery.origin and autoContinue.of through this conversation's turns to classify automation by the chain head.
 * Stop at missing IDs and check them only with isRunTurn. Track visited IDs in a Set to prevent cycles.
 * Human follow-ups on the completed turn or head (no delivery, not sending, via other than ai) rule out automation.
 * The caller supplies isRunTurn to identify scheduled run requests by ID. Call it only after ruling out the other two origins.
 */
export function autoOrigin(turn: Turn, turns: Turn[], isRunTurn: (turnId: string) => boolean): 'ai' | 'delivery' | 'schedule' | undefined {
  let head = turn;
  let headId = turn.id;
  const seen = new Set<string>([turn.id]);
  for (;;) {
    const nextId = head.recovery?.origin ?? head.autoContinue?.of;
    if (!nextId || seen.has(nextId)) break;
    seen.add(nextId);
    headId = nextId;
    // Search backward because preceding linked turns are usually near the end. Unique IDs preserve the result.
    let found: (typeof turns)[number] | undefined;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (turns[index].id === nextId) {
        found = turns[index];
        break;
      }
    }
    if (!found) break;
    head = found;
  }
  const humanSteer = [turn, head].some((item) => (item.steers ?? []).some((steer) => !steer.delivery?.length && steer.status !== 'sending' && personSent(steer.sentFrom)));
  if (turn.status !== 'completed' || humanSteer) return undefined;
  if (head.sentFrom?.via === 'ai') return 'ai';
  if (deliveryOnly(head)) return 'delivery';
  return isRunTurn(headId) ? 'schedule' : undefined;
}

/**
 * Notify on request completion. Skip user-initiated stops.
 * Include auto for non-human turns as determined by autoOrigin.
 */
export function turnEndNotice(turn: Turn, turns: Turn[], isRunTurn: (turnId: string) => boolean): Omit<AttentionEvent, 'sessionId' | 'title'> | undefined {
  if (turn.status === 'interrupted') return undefined;
  const line = turn.status === 'completed' ? firstLine(displayText(turnDisplay(turn, false)), 80) : '';
  const auto = autoOrigin(turn, turns, isRunTurn) !== undefined;
  return turn.status === 'completed' ? { kind: 'result', turnId: turn.id, ...(auto ? { auto: true as const } : {}), body: `끝났어 · ${line || '답 없이 끝났어.'}`,
    bodyI18n: line ? wire('wireWork.attention.finishedNotice', { line }) : wire('wireWork.attention.noReply') }
    : turn.status === 'unknown' ? { kind: 'unknown', turnId: turn.id, body: '실행 결과를 확인하지 못했어.', bodyI18n: wire('wireWork.progress.unknown') }
      : { kind: 'failed', turnId: turn.id, body: `실패했어 · ${firstLine(turn.error, 80) || '실행에 실패했어.'}`, ...failedNoticeI18n(turn) };
}

/** Failure notification key. Omit entirely for raw errors without keys to avoid mixed fragments. Render both languages here once at request end. */
function failedNoticeI18n(turn: Turn): { bodyI18n: WireText } | Record<string, never> {
  if (!firstLine(turn.error, 80)) return { bodyI18n: wire('wireWork.progress.failed') };
  if (!turn.error || !turn.errorI18n) return {};
  const { reason, reasonEn } = wireReason(Object.assign(new Error(turn.error), { i18n: turn.errorI18n }));
  const reasons = { reason: firstLine(reason, 80), reasonEn: firstLine(reasonEn, 80) };
  return { bodyI18n: wire('wireWork.attention.failedNotice', reasons) };
}

/** Create a fresh queue hold reason for each stop. */
export function stoppedHold(): { text: string; i18n: WireText } { return { text: '중지해서 멈춰 뒀어.', i18n: wire('wireWork.held.stopped') }; }

/** Queue hold reason after failure, unknown outcome, interruption or pending recovery. */
export function queueHoldAfter(turn: Turn, waiting: boolean): { text: string; i18n: WireText } {
  return waiting ? { text: RECOVERY_HOLD_REASON, i18n: wire('wireWork.held.recoveryWaiting') }
    : turn.status === 'interrupted' ? stoppedHold()
      : turn.status === 'unknown' ? { text: '앞 요청의 결과를 확인하지 못해 멈춰 뒀어.', i18n: wire('wireWork.held.previousUnknown') }
        : { text: RECOVERY_FAILED_HOLD_REASON, i18n: wire('wireWork.held.previousFailed') };
}

/** Whether a message came after the request was stopped or lost, so that end was not about it. After a stop, results stay paused with the work they belong to. */
export function arrivedAfterStop(turn: Turn, item: QueuedRequest, session: Pick<Session, 'delegations' | 'childResults'>): boolean {
  const stoppedAt = turn.stopRequestedAt ?? turn.completedAt;
  if (stoppedAt === undefined || (turn.status !== 'interrupted' && turn.status !== 'unknown')) return false;
  if (!item.delivery) return item.createdAt > stoppedAt;
  // Queue entries for results can be newer than the results in them.
  return turn.status === 'unknown' && item.delivery.every(id => (session.delegations?.find(entry => entry.id === id)?.completedAt
    ?? session.childResults?.find(entry => entry.id === id)?.createdAt ?? '') > stoppedAt);
}

/** Replace chain-specific queue holds with generic failure text once the schedule is gone. */
export function releaseHoldText(session: Session, origin: string): void {
  for (const item of session.queue ?? []) if (item.state === 'held' && item.heldFor === origin && (item.heldReasonI18n ? item.heldReasonI18n.key === 'wireWork.held.recoveryWaiting' : item.heldReason === RECOVERY_HOLD_REASON)) setHeldReason(item, RECOVERY_FAILED_HOLD_REASON, wire('wireWork.held.previousFailed'));
}

/**
 * Call when saving a schedule. Delegation results may have entered the queue while awaiting a decision, held for previous request failure without heldFor.
 * Match afterRunRest by setting heldFor to the scheduled origin and the reason to pending recovery so releaseHoldText can release them on success. Return true on change.
 */
export function holdForRecovery(session: Session, origin: string): boolean {
  let changed = false;
  for (const item of session.queue ?? []) {
    if (!item.delivery || item.state !== 'held' || item.heldFor || (item.heldReasonI18n ? item.heldReasonI18n.key !== 'wireWork.held.previousFailed' : item.heldReason !== RECOVERY_FAILED_HOLD_REASON)) continue;
    holdForOrigin(item, origin, RECOVERY_HOLD_REASON, wire('wireWork.held.recoveryWaiting'));
    changed = true;
  }
  return changed;
}

/** Remove the schedule from the pre-save copy and record cancellation on the stopped request. Return true if removed. */
export function cancelRecoveryIn(next: Session, end: RecoveryEnd = 'cancelled'): boolean {
  if (!next.recovery) return false;
  const stale = next.turns.find(item => item.id === next.recovery!.turnId);
  if (stale) stale.recoveryEnd = end;
  releaseHoldText(next, next.recovery.next.origin);
  delete next.recovery;
  return true;
}

/**
 * Refusal for immediate sending of waiting entries. Never wake folder waits this way or bypass occupancy.
 * Match the mobile app's waitKindOf order (prep, engineUpdate, admin, child concurrency limit, folder).
 */
export function waitingSendRefusal(wait: QueuedRequest['waitingFor']): Error {
  if (wait?.prep) return new WireError(wire('wireRequests.runEnd.sendPrepWaiting'), '작업트리 준비가 끝나야 시작해. 지금 보낼 수 없어.');
  if (wait?.engineUpdate) return new WireError(wire('wireRequests.runEnd.sendEngineUpdateWaiting'), '엔진 업데이트가 끝나야 시작해. 지금 보낼 수 없어.');
  if (wait?.admin) return new WireError(wire('wireRequests.runEnd.sendAdminWaiting', { name: wait.admin }), `진행 중인 작업(${wait.admin})이 끝나야 시작해. 지금 보낼 수 없어.`);
  if (wait?.children) return new WireError(wire('wireWork.request.sendChildrenWaiting'), '같은 부모의 하위 대화가 동시 상한만큼 돌고 있어 자리가 나야 시작해. 지금 보낼 수 없어.');
  return new WireError(wire('wireRequests.runEnd.sendFolderWaiting'), '같은 폴더를 쓰는 다른 대화가 끝나야 시작해. 지금 보낼 수 없어.');
}

/** Select entries for one request. Join text with blank lines and stop before exceeding 50,000 characters or 16 attachments. */
export function takeQueueBatch(queue: QueuedRequest[] | undefined, userFirst = false): QueuedRequest[] {
  const batch: QueuedRequest[] = [];
  let length = 0;
  let files = 0;
  // After interruption (userFirst), process user entries before delegation results, preserving order within each type and the limits below.
  const ordered = userFirst ? [...(queue ?? []).filter(item => !item.delivery), ...(queue ?? []).filter(item => item.delivery)] : queue ?? [];
  for (const item of ordered) {
    if (item.state !== 'pending') continue;
    // Never merge an AI next instruction. Take it alone if first, otherwise stop before it.
    // Apply the same rule to entries queued for folder access.
    // Likewise isolate request-specific execution targets to avoid combining different targets.
    // Run settings topic chip entries separately to keep one topic marker per turn.
    // Schedule runs stay separate so each keeps its own request ID.
    if (item.continuation || item.folderWait || item.execution || item.settingsTopic || (item.sentFrom?.via === 'local' && item.sentFrom.scheduled)) { if (!batch.length) batch.push(item); break; }
    // Never merge different sources or aiWritten flags. Ignore source for delegation results since they contain no user message.
    const batchOrigin = batch.find(entry => !entry.delivery);
    if (batchOrigin && !item.delivery && (!sameSentFrom(batchOrigin.sentFrom, item.sentFrom) || Boolean(batchOrigin.aiWritten) !== Boolean(item.aiWritten))) break;
    // Keep entries with different request budgets separate.
    if (batch.length && !sameBudgetRef(batch[0]!.budget, item.budget)) break;
    const added = (batch.length && item.text ? 2 : 0) + item.text.length;
    if (batch.length && (length + added > 50_000 || files + (item.attachments?.length ?? 0) > ATTACHMENTS_PER_REQUEST)) break;
    batch.push(item);
    length += added;
    files += item.attachments?.length ?? 0;
  }
  return batch;
}

/** Build startTurn request content from merged queue entries. head is batch[0]. */
export function queuedTurnSpec(batch: QueuedRequest[], receiptRefs: Array<{ hostId: string; requestId: string }>) {
  const head = batch[0]!;
  // Repeated requests reuse attachment records. Deduplicate by ID within the merged request.
  const attachments = [...new Map(batch.flatMap(item => item.attachments ?? []).map(file => [file.id, file])).values()];
  // Start with a user entry ID if available so senders recognize their requests. For delivery-only batches use the delegation result entry ID.
  const headId = (batch.find(item => !item.delivery) ?? head).id;
  const originItem = batch.find(item => !item.delivery);
  const origin = originItem?.sentFrom;
  // Reuse saved history approval even after a folder wait was held and resumed. Clear it when the source changes.
  const originApproval = origin && originItem?.originApproval;
  // Set the marker only when all user messages were AI-written. Omit for delivery-only batches.
  const humanItems = batch.filter(item => !item.delivery);
  const aiWritten = humanItems.length > 0 && humanItems.every(item => item.aiWritten === true);
  // Retain account changes made before folder waits on resumed request records. Check each entry's own record for receipt confirmation.
  const startChoice = batch.find(item => item.startChoice)?.startChoice;
  return { id: headId, requestSource: originItem?.requestSource, text: batch.map(item => item.text).filter(Boolean).join('\n\n'),
    attachments, fromQueue: batch, ...(receiptRefs.length ? { receiptRefs } : {}), ...(origin ? { sentFrom: origin } : {}), ...(originApproval ? { originApproval } : {}), ...(aiWritten ? { aiWritten: true as const } : {}),
    ...(head.omitMissingFolders ? { omitMissingFolders: true as const } : {}),
    ...(head.execution ? { execution: head.execution } : {}), ...(head.settingsTopic ? { settingsTopic: head.settingsTopic } : {}),
    ...(startChoice ? { startChoice } : {}),
  };
}
