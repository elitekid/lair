// Restore delegation outcomes from result files, mark unknown outcomes and clear correction flags.
import { queueDelivery } from './delivery-queue';
import { isWireText, wire, wireKo, wireLocal, type WireText } from '../shared/i18n/wire';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import type { Delegation, DelegationStatus, Session, DelegationApplyPreview } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { FIRST_ATTEMPT } from '../shared/delegation-types';
import { commandResultFile, OUTPUT_TAIL_CHARS, redactedCommandTail } from './command-run';
import { redactProviderKeys } from './provider-accounts';
import { endRunOnly, lastAttemptRun, settleRun } from './delegation/runs';
import { readAnswer, takesAnswer } from './delegation/answer-file';
import { applicableCandidate, attemptLive } from './delegation-write';
import { captureStartId } from './process-tree';

/** Clear the correction flag if initial delivery is unconfirmed (no deliveredTurnId). The next delivery carries the restored final result for the first time. Return true if cleared. */
export function clearUnconfirmedCorrection(item: Delegation): boolean {
  if (item.deliveredTurnId || (item.correctedAt === undefined && item.correctionDeliveredTurnId === undefined)) return false;
  delete item.correctedAt; delete item.correctionDeliveredTurnId;
  return true;
}

export type UnknownReasonKey = 'wireWork.unknown.fileMissingAlive' | 'wireWork.unknown.fileMissingGone' | 'wireWork.unknown.fileMissingUnchecked' | 'wireWork.unknown.worker' | 'wireWork.unknown.notReaped'
  | 'wireWork.unknown.noReport' | 'wireWork.unknown.workerNotReaped' | 'wireWork.unknown.workerAlive' | 'wireWork.unknown.workerGone' | 'wireWork.unknown.workerUnchecked';

/** Clear unknown fields when an unknown outcome becomes final. */
function clearUnknown(item: Delegation): void {
  delete item.unknownReason; delete item.unknownReasonI18n; delete item.unknownProcess; delete item.unknownReleasedAt;
}

/** Mark the outcome unknown with a one-line Korean reason and wire key. processState records the command process check. */
export function markUnknown(item: Delegation, key: UnknownReasonKey, processState?: NonNullable<Delegation['unknownProcess']>): void {
  const text = wire(key);
  item.status = 'unknown';
  item.unknownReason = wireKo(text);
  item.unknownReasonI18n = text;
  if (processState) item.unknownProcess = processState; else delete item.unknownProcess;
}

export function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * For unknown outcomes check the supervisor-reported shell or onPid worker. A matching start marker means alive. A mismatch or absent process means gone.
 * Missing process details or incomparable markers mean unchecked. Gone does not prove termination. Leave processes untouched.
 */
export async function commandProcessState(item: Delegation): Promise<NonNullable<Delegation['unknownProcess']>> {
  const supervisor = item.mode === 'command' ? item.supervisor : item.worker;
  if (!supervisor) return 'unchecked';
  const now = await captureStartId(supervisor.pid, supervisor.startedAt);
  const exists = processExists(supervisor.pid);
  if (!exists && now === null) return 'gone';
  if (now !== null && supervisor.startedAt) return now === supervisor.startedAt ? 'alive' : 'gone';
  return 'unchecked';
}

/** Read only the last chars characters without loading up to 64 MB. Return empty text on failure. */
function readOutputTail(path: string, chars: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, chars * 4);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8').slice(-chars).replace(/^�+/, '');
  } catch { return ''; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* Already closed. */ } } }
}

/** Only newer supervisor results include tail (up to 20,000 final characters) and fileError. Accept fileErrorI18n only with original fileError text and a valid wire message. */
export interface CommandResultFile { code: number | null; signal: string | null; reaped: boolean; truncated: boolean; finishedAt?: string; stopReason: 'stop' | 'disconnect' | null; tail?: string; fileError?: string; fileErrorI18n?: WireText }

/** Redact registered keys in translation string arguments too, preserving metadata so English views never fall back to Korean. */
function redactedWire(i18n: WireText): WireText {
  if (!i18n.args) return i18n;
  const args: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(i18n.args)) args[name] = typeof value === 'string' ? redactProviderKeys(value) : value;
  return { key: i18n.key, args };
}

/** Store the first 1,000 characters of the output file error with optional translation metadata. Clear stale metadata when absent. */
export function recordOutputFileError(item: Delegation, raw: string, i18n?: WireText): void {
  const clean = redactProviderKeys(raw);
  item.outputFileError = clean.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
  if (i18n && raw.length <= 1000) item.outputFileErrorI18n = clean === raw ? i18n : redactedWire(i18n); else delete item.outputFileErrorI18n;
}

/** Post-command error inputs. failed controls the exit sentence. folderHeld selects the longer live cleanup warning with folder restrictions or the short recovery version. */
export interface CommandEndErrorInput { failure?: string; failureI18n?: WireText; failed: boolean; code: number | null; signal: string | null; reaped: boolean; folderHeld: boolean }

/**
 * Record exit and cleanup errors in item.error (original) and item.errorI18n (complete bilingual messages). Change nothing if there is no message.
 * Keep the existing Korean item.error and preserve external failure text in both languages if failureI18n is absent.
 */
export function recordCommandEndError(item: Delegation, input: CommandEndErrorInput): void {
  const parts: Array<{ raw: string; ko: string; en: string }> = [];
  const add = (raw: string, text: WireText) => parts.push({ raw, ko: wireLocal(text, raw, 'ko'), en: wireLocal(text, raw, 'en') });
  const failureKey = input.failureI18n?.key;
  if (input.failure) {
    // Distinguish supervisor and shell startup errors by runner key. Keep internal diagnostics in the original and show only execution status in both languages.
    if (failureKey?.startsWith('wireWork.command.supervisor')) add(input.failure, wire('wireWork.command.supervisorFailed'));
    else if (input.failureI18n) add(input.failure, input.failureI18n);
    else parts.push({ raw: input.failure, ko: input.failure, en: input.failure });
  } else if (input.failed) {
    if (input.code !== null) add(`종료 코드 ${input.code}.`, wire('wireWork.command.exitCode', { code: input.code }));
    else if (input.signal !== null) add(`셸이 신호(${input.signal})로 끝났어.`, wire('wireWork.command.exitSignal', { signal: input.signal }));
    else add('셸이 신호(알 수 없음)로 끝났어.', wire('wireWork.command.exitSignalUnknown'));
  }
  if (!input.reaped) {
    if (input.folderHeld) add('이 명령이 남긴 프로세스를 모두 끝냈는지 확인하지 못했어. 프로세스가 끝난 것을 확인하기 전에는 이 폴더를 다른 대화가 쓰지 못해.', wire('wireWork.command.notReapedFolder'));
    else add('이 명령이 남긴 프로세스를 모두 끝냈는지 확인하지 못했어.', wire('wireWork.command.notReaped'));
  }
  if (!parts.length) return;
  item.error = redactProviderKeys(parts.map(part => part.raw).join(' ')).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '');
  const args = { reason: redactProviderKeys(parts.map(part => part.ko).join(' ')).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), reasonEn: redactProviderKeys(parts.map(part => part.en).join(' ')).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') };
  item.errorI18n = wire('wireWork.command.errorCombined', args);
  if (failureKey && item.errorI18n.args) item.errorI18n.args.failureKey = failureKey;
}

/** Return the supervisor result only if its structure, delegation ID and attempt match the record. Otherwise return undefined. */
export function readCommandResult(item: Delegation): CommandResultFile | undefined {
  if (!item.outputFile) return undefined;
  try {
    const raw = JSON.parse(readFileSync(commandResultFile(item.outputFile), 'utf8')) as Record<string, unknown>;
    if (!raw || raw.delegationId !== item.id || raw.attempt !== (item.attempt ?? FIRST_ATTEMPT)) return undefined;
    if (!(raw.code === null || (typeof raw.code === 'number' && Number.isInteger(raw.code))) || typeof raw.reaped !== 'boolean') return undefined;
    const stopReason = raw.stopReason === 'stop' || raw.stopReason === 'disconnect' ? raw.stopReason : null;
    return { code: raw.code as number | null, signal: typeof raw.signal === 'string' ? raw.signal : null, reaped: raw.reaped, truncated: raw.truncated === true,
      ...(typeof raw.tail === 'string' ? { tail: redactedCommandTail(raw.tail, typeof raw.tailCut === 'boolean' ? raw.tailCut : raw.tail.length >= OUTPUT_TAIL_CHARS) } : {}), ...(typeof raw.fileError === 'string' && raw.fileError ? { fileError: redactProviderKeys(raw.fileError).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') } : {}),
      ...(typeof raw.fileError === 'string' && raw.fileError && raw.fileError.length <= 1000 && isWireText(raw.fileErrorI18n) ? { fileErrorI18n: redactedWire(raw.fileErrorI18n) } : {}),
      ...(typeof raw.finishedAt === 'string' && !Number.isNaN(Date.parse(raw.finishedAt)) ? { finishedAt: raw.finishedAt } : {}), stopReason };
  } catch { return undefined; }
}

/**
 * On restart, resolve command delegations still marked running from supervisor results. Without exit evidence the outcome is unknown.
 * Disconnect with confirmed cleanup means interrupted (app-exit), unconfirmed cleanup means unknown, stop means stopped, exit code zero means complete and all else means failure.
 * Missing files or mismatched IDs mean unknown. Check the saved shell PID synchronously once (gone if absent, unchecked if present or uncertain). Compare start times later.
 * Leave processes untouched and never rerun commands.
 */
export function restoreCommandEnd(item: Delegation, now: string): DelegationStatus {
  const result = readCommandResult(item);
  if (!result) {
    const pid = item.supervisor?.pid;
    const gone = pid !== undefined && !processExists(pid);
    markUnknown(item, gone ? 'wireWork.unknown.fileMissingGone' : 'wireWork.unknown.fileMissingUnchecked', gone ? 'gone' : 'unchecked');
    item.completedAt ??= now;
    return item.status;
  }
  clearUnknown(item);
  item.completedAt = result.finishedAt ?? now;
  item.exitCode = result.code;
  if (result.truncated) item.outputTruncated = true;
  // New results contain the actual tail. Read the output file end only for older results missing this field. Output beyond 64 MB is truncated there.
  const fileTail = result.tail === undefined && item.outputFile ? readOutputTail(item.outputFile, OUTPUT_TAIL_CHARS) : '';
  const tail = result.tail !== undefined ? result.tail : redactedCommandTail(fileTail, fileTail.length >= OUTPUT_TAIL_CHARS);
  if (tail) item.result = tail;
  if (result.fileError) recordOutputFileError(item, result.fileError, result.fileErrorI18n);
  if (result.stopReason === 'disconnect') {
    if (result.reaped) { item.status = 'interrupted'; item.interruption = 'app-exit'; return item.status; }
    markUnknown(item, 'wireWork.unknown.notReaped', 'unchecked');
    return item.status;
  }
  // The result's stop flag lacks a reason. Use stopReason recorded before sending stop, defaulting to stopped.
  // As in finishCommand, a shutdown stop means interrupted with confirmed cleanup and unknown otherwise.
  if (result.stopReason === 'stop' && item.stopReason === 'closing') {
    if (result.reaped) { item.status = 'interrupted'; item.interruption = 'app-exit'; return item.status; }
    markUnknown(item, 'wireWork.unknown.notReaped', 'unchecked');
    return item.status;
  }
  item.status = result.stopReason === 'stop' ? (item.stopReason === 'timeout' ? 'timeout' : 'stopped') : result.code === 0 ? 'completed' : 'failed';
  recordCommandEndError(item, { failed: item.status === 'failed', code: result.code, signal: result.signal, reaped: result.reaped, folderHeld: false });
  return item.status;
}
/**
 * On restart, workers still marked running without a matching final answer have unknown outcomes.
 * Check the saved worker PID synchronously once (gone if absent, unchecked if present or unrecorded). checkUnknownCommands compares start times later.
 * Leave processes untouched and never rerun the task.
 */
export function markWorkerUnknown(item: Delegation, now: string): void {
  const pid = item.worker?.pid;
  if (pid === undefined) markUnknown(item, 'wireWork.unknown.worker', 'unchecked');
  else if (!processExists(pid)) markUnknown(item, 'wireWork.unknown.workerGone', 'gone');
  else markUnknown(item, 'wireWork.unknown.workerUnchecked', 'unchecked');
  item.completedAt ??= now;
}

/** Restore and hold results completed while offline. Use the same message for pending batches held on restart by delivery-batch.ts holdWaitingAtBoot. */
export function holdRestored(ids: string[], holdDelivery: (ids: string[], text: string, i18n: WireText) => void): void {
  holdDelivery(ids, '앱이 꺼진 사이 끝난 위임 결과를 복원해 멈춰 뒀어. 이어서 실행하면 메인이 알아.', wire('wireWork.held.restoredDelegation'));
}

function restoreWorkerAnswer(item: Delegation, directory: string, language: InstructionLanguage): boolean {
  if (item.mode === 'command' || item.mode === 'write') return false;
  const key = item.runs?.at(-1)?.id;
  if (!key || !takesAnswer(item)) return false;
  const answer = readAnswer(directory, item.id, key);
  if (!answer) return false;
  clearUnknown(item);
  delete item.interruption;
  delete item.restartNotice;
  delete item.partialResult;
  delete item.error;
  delete item.errorI18n;
  item.status = 'completed';
  item.completedAt = answer.at;
  item.usage = answer.usage;
  item.engineModels = answer.models;
  item.costUsd = answer.costUsd;
  settleRun(item, { reply: answer.reply, endedAt: answer.at, language, worker: answer });
  return true;
}

export interface WriteRecovery {
  delegationId: string;
  attemptIds: string[];
  answered: string[];
  ops: Array<{ id: string; wasWriting: boolean }>;
}

/** Recover final worker answers before classifying stale runs. Never rerun or deliver automatically. */
export function recoverDelegationsAtBoot(session: Session, now: string, directory: string, language: InstructionLanguage,
  holdDelivery: (ids: string[], text: string, i18n: WireText) => void): { touched: boolean; review: boolean; writes: WriteRecovery[] } {
  const writes: WriteRecovery[] = [];
  const restored = (session.delegations ?? []).filter(item => restoreWorkerAnswer(item, directory, language));
  const stale = (session.delegations ?? []).filter(item => item.status === 'running' && item.mode !== 'write');
  for (const item of stale) {
    if (item.mode === 'command') restoreCommandEnd(item, now);
    else markWorkerUnknown(item, now);
    // Close any open last run with the same unknown or interrupted state and recovery time. Without result text, record only the end and skip report evaluation.
    const lastRun = item.runs?.[item.runs.length - 1];
    if (lastRun && !lastRun.end && (item.status === 'unknown' || item.status === 'interrupted')) endRunOnly(lastRun, item.status, now);
  }
  // Mark interrupted writes during apply as interrupted without retrying. Mark running candidates interrupted too.
  // recoverWriteDelegations then terminates remaining workers, snapshots results and handles delivery.
  let touched = restored.length > 0 || stale.length > 0;
  // Clear correction flags left by in-flight recovery before initial acknowledgement. The next delivery carries the final result first, so avoid queuing it again as a correction.
  for (const item of session.delegations ?? []) if (item.status !== 'running' && clearUnconfirmedCorrection(item)) touched = true;
  // Research, generation, live checks and commands interrupted by shutdown have no result. Flag one held notification for the main conversation on user resume. Never rerun automatically.
  // Include records already marked interrupted at clean shutdown if still unqueued. Queue only once (restartQueued).
  // Likewise hold one notification for restored complete, failed, stopped or unknown outcomes. Suggest delegating again for unknown outcomes.
  const notices = (session.delegations ?? []).filter(item => item.mode !== 'write' && item.status !== 'running' && !item.deliveredTurnId && !item.restartQueued
    && (restored.includes(item) || stale.includes(item) || (item.restartNotice === true && (item.status === 'interrupted' ? item.interruption === 'app-exit' : item.status === 'unknown'))));
  for (const item of notices) { if (item.status === 'interrupted' || item.status === 'unknown') item.restartNotice = true; item.restartQueued = true; }
  const noticeIds = (pick: (item: Delegation) => boolean) => notices.filter(pick).map(item => item.id);
  const interruptedIds = noticeIds(item => item.status === 'interrupted');
  const unknownIds = noticeIds(item => item.status === 'unknown');
  const restoredIds = noticeIds(item => item.status !== 'interrupted' && item.status !== 'unknown');
  if (interruptedIds.length) holdDelivery(interruptedIds, '앱 종료로 중단된 위임이 있어 멈춰 뒀어. 이어서 실행하면 메인이 알아.', wire('wireWork.held.exitDelegation'));
  if (restoredIds.length) holdRestored(restoredIds, holdDelivery);
  if (unknownIds.length) holdDelivery(unknownIds, '결과 불명인 위임이 있어 멈춰 뒀어. 이어서 실행하면 메인이 알고, 위임 카드에서 다시 맡길 수 있어.', wire('wireWork.held.unknownDelegation'));
  if (notices.length) touched = true;
  // If shutdown followed saving a correction as a follow-up or preceded delivery, requeue it even with deliveredTurnId. queueDelivery skips duplicates.
  const correctionIds = (session.delegations ?? []).filter(item => item.mode !== 'write' && item.status !== 'running' && item.deliveredTurnId
    && item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined && !notices.includes(item)).map(item => item.id);
  if (correctionIds.length) {
    for (const item of session.delegations ?? []) if (correctionIds.includes(item.id) && item.status === 'interrupted') item.restartNotice = true;
    const queued = session.queue?.length ?? 0;
    const queuedIds = (session.queue ?? []).reduce((sum, entry) => sum + (entry.delivery?.length ?? 0), 0);
    holdDelivery(correctionIds, '결과 불명으로 알렸던 위임의 결과가 뒤늦게 확인돼 정정 알림을 멈춰 뒀어. 이어서 실행하면 메인이 알아.', wire('wireWork.held.correctedDelegation'));
    if ((session.queue?.length ?? 0) !== queued || (session.queue ?? []).reduce((sum, entry) => sum + (entry.delivery?.length ?? 0), 0) !== queuedIds) touched = true;
  }
  const reviews = new Map<string, string[]>();
  for (const item of session.delegations ?? []) {
    if (item.mode !== 'write' || !item.write) continue;
    // Mark active apply and undo operations interrupted. Lock delegation operations until recoverWriteDelegations compares pending files with actual files.
    const ops: Array<{ id: string; wasWriting: boolean }> = [];
    for (const op of item.write.ops ?? []) if (op.stage === 'preparing' || op.stage === 'writing') {
      ops.push({ id: op.id, wasWriting: op.stage === 'writing' });
      op.stage = 'interrupted'; op.completedAt ??= now; touched = true;
    }
    const write = item.write;
    const plan = item.mainApply;
    const stopped = item.deliveryCanceled || item.applyReview === 'canceled' || write.ops?.some(op => op.kind === 'undo');
    // Never reuse a reservation even if shutdown occurred after saving the operation but before confirming its result.
    const last = write.ops?.at(-1);
    const started = plan?.state === 'scheduled' && last?.kind === 'apply' && last.startedAt >= plan.at
      && write.attempts.some(candidate => candidate.index === plan.attempt && candidate.id === last.attemptId);
    if (plan?.state === 'scheduled') {
      if (ops.length || started || stopped || write.outcome) {
        delete item.mainApply;
        if (!stopped && write.outcome?.kind === 'applied' && last?.id === write.outcome.opId && last.files.some(file => file.skip === 'conflict')) {
          item.mainApply = { ...plan, state: 'partial' };
        }
        touched = true;
      } else if (plan.by === 'user') {
        plan.by = 'auto';
        touched = true;
      }
    }
    // After reconciliation, forward only applies interrupted by shutdown or reservations already started to the main conversation.
    const pending = item.mainApply;
    if ((ops.length || started) && !stopped && item.status === 'completed' &&
        pending?.state !== 'scheduled' && pending?.state !== 'done' &&
        (!write.outcome || (write.outcome.kind === 'applied' && pending?.state === 'partial')) &&
        write.attempts.some(candidate => (candidate.place || candidate.placeRemoved?.reason === 'expired') && applicableCandidate(candidate))) {
      if ((pending?.state === 'partial' || pending?.state === 'conflict') && !pending.conflicts && last?.kind === 'apply'
          && write.attempts.some(candidate => candidate.index === pending.attempt && candidate.id === last.attemptId)) {
        const count = last.files.filter(file => file.skip === 'conflict').length;
        if (count) pending.conflicts = count;
      }
      item.applyReview = 'main';
      delete item.deliveredTurnId;
      const key = item.budgetId ?? '';
      const group = reviews.get(key) ?? [];
      group.push(item.id);
      reviews.set(key, group);
      touched = true;
    }
    // Include candidates an earlier startup marked interrupted but never collected: their worker exit and changed files are still unchecked.
    const live = item.status === 'running' ? item.write.attempts.filter(attempt => attemptLive(attempt)
      || (attempt.status === 'interrupted' && !attempt.files && !attempt.filesError && (attempt.place !== undefined || attempt.pid !== undefined))) : [];
    const answered: string[] = [];
    for (const attempt of live) {
      const openRun = lastAttemptRun(item.runs, attempt.id);
      // A run already closed as stopped, timed out or failed stays that way even if an answer arrived first.
      const answer = !openRun?.end || openRun.end === 'ok' ? readAnswer(directory, item.id, attempt.id) : undefined;
      touched = true;
      if (answer) {
        attempt.reply = answer.reply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
        attempt.usage = answer.usage;
        attempt.engineModels = answer.models;
        attempt.costUsd = answer.costUsd;
        answered.push(attempt.id);
        // Leave it open: captureAttempt settles it after checking worker exit, and another shutdown before that finds it again.
        continue;
      }
      attempt.status = 'interrupted'; attempt.completedAt ??= now;
      // Close the candidate's open last run in the same save without overwriting closed runs.
      if (openRun && !openRun.end) endRunOnly(openRun, 'interrupted', now);
    }
    // A record still running with every candidate settled also needs finishWrite: the app died before it was finalized.
    if (!ops.length && !live.length && item.status !== 'running') continue;
    writes.push({ delegationId: item.id, attemptIds: live.map(attempt => attempt.id), answered, ops });
  }
  for (const ids of reviews.values()) queueDelivery(session, ids, 'pending');
  return { touched, writes, review: reviews.size > 0 };
}

/** Compare older conflict-only results lacking apply records with current files before delivery. */
export async function resumeWriteReviews(sessions: Session[],
  preview: (sessionId: string, delegationId: string, attemptId: string) => Promise<DelegationApplyPreview>,
  drain: (session: Session) => void): Promise<void> {
  for (const session of sessions) {
    for (const item of session.delegations ?? []) {
      const plan = item.mainApply;
      if (item.applyReview !== 'main' || item.deliveredTurnId || item.deliveryCanceled || plan?.state !== 'conflict' || plan.conflicts) continue;
      const attempt = item.write?.attempts.find(candidate => candidate.index === plan.attempt);
      if (!attempt?.place && attempt?.placeRemoved?.reason !== 'expired') continue;
      try {
        const result = await preview(session.id, item.id, attempt.id);
        if (item.mainApply === plan && result.conflicts > 0) plan.conflicts = result.conflicts;
      } catch { /* Continue delivering other results even if the copy was removed or the conversation disappeared. */ }
    }
    drain(session);
  }
}
