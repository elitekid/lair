// File and process observations for a single synchronous recovery settlement.
import { commandData, outputData, redactedWire, restoredAnswer } from './delegation/settlement';
import { type ChangeDelivery, settlementInput, type RecoveryFacts } from './store-settlement';
import { recordConflicts } from './delegation-state';
import { isWireText, wire, wireKo } from '../shared/i18n/wire';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import type { Delegation, Session, DelegationApplyPreview } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { commandResultFile, OUTPUT_TAIL_CHARS, redactedCommandTail } from './command-run';
import { redactProviderKeys } from './provider-accounts';
import { readAnswer } from './delegation/answer-file';
import { captureStartId } from './process-tree';
import { writeTargetKey } from './folder-status';
import type { WriteHold } from './folder-wait';
import { UNKNOWN_RESULT_WATCH_MS } from './delegation/limits';
import { delegationOf, delegationsOf } from './live-copies';

export type { WriteRecovery } from './store-settlement';

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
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

// Decode with JS number/date semantics. Only pass sanitized strings and primitive type observations.
// Matching the record, accepting a result and choosing which optional fields to keep belong to Pruv.
function commandFile(item: Delegation) {
  if (!item.outputFile) return;
  try {
    const raw = JSON.parse(readFileSync(commandResultFile(item.outputFile), 'utf8')) as Record<string, unknown>;
    const tail = typeof raw.tail === 'string' ? raw.tail : readOutputTail(item.outputFile, OUTPUT_TAIL_CHARS);
    const cut = typeof raw.tail === 'string' && typeof raw.tailCut === 'boolean' ? raw.tailCut : tail.length >= OUTPUT_TAIL_CHARS;
    const file = typeof raw.fileError === 'string' ? raw.fileError : '';
    const clean = redactProviderKeys(file).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
    return {
      delegationId: typeof raw.delegationId === 'string' ? raw.delegationId : undefined,
      attempt: typeof raw.attempt === 'number' ? raw.attempt : undefined,
      integer: Number.isInteger(raw.code), nullCode: raw.code === null,
      reaped: typeof raw.reaped === 'boolean' ? raw.reaped : undefined,
      stopReason: typeof raw.stopReason === 'string' ? raw.stopReason : undefined,
      truncated: raw.truncated === true, tail: redactedCommandTail(tail, cut),
      finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : undefined,
      dated: typeof raw.finishedAt === 'string' && Number.isFinite(Date.parse(raw.finishedAt)),
      ...commandData({ code: typeof raw.code === 'number' ? raw.code : null, signal: typeof raw.signal === 'string' ? raw.signal : null,
        reaped: raw.reaped === true, folderHeld: false }),
      ...outputData(clean, isWireText(raw.fileErrorI18n) ? redactedWire(raw.fileErrorI18n) : undefined),
      originalLength: file.length,
    };
  } catch { return; }
}

const reasons: Record<string, unknown> = {};
for (const suffix of ['fileMissingAlive', 'fileMissingGone', 'fileMissingUnchecked', 'worker', 'workerAlive', 'workerGone', 'workerUnchecked', 'notReaped'] as const) {
  const text = wire(`wireWork.unknown.${suffix}` as const);
  reasons[suffix] = wireKo(text);
  reasons[suffix + 'Wire'] = text;
}

export const restoredHold = { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '앱이 꺼진 사이 끝난 위임 결과를 복원해 멈춰 뒀어. 이어서 실행하면 메인이 알아.', i18n: wire('wireWork.held.restoredDelegation') };
export const correctionHold = {
  text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '결과 불명으로 알렸던 위임의 결과가 뒤늦게 확인돼 정정 알림을 멈춰 뒀어. 이어서 실행하면 메인이 알아.',
  i18n: wire('wireWork.held.correctedDelegation'),
};

function bootFacts(item: Delegation): RecoveryFacts {
  const pid = (item.mode === 'command' ? item.supervisor : item.worker)?.pid;
  return { result: item.mode === 'command' ? commandFile(item) : undefined, exists: pid !== undefined && processExists(pid) };
}

export function orphanResult(changeDelivery: ChangeDelivery, session: Session, item: Delegation, at: string): void {
  changeDelivery(session, settlementInput(session, { kind: 'orphan', id: item.id, at, data: reasons, observations: new Map([[item.id, bootFacts(item)]]) }));
}

export function bootInput(session: Session, at: string, directory: string, language: InstructionLanguage) {
  const observations = new Map<string, RecoveryFacts>();
  for (const item of delegationsOf(session) ?? []) {
    const facts: RecoveryFacts = item.status === 'running' && item.mode !== 'write' ? bootFacts(item) : {};
    if (item.mode === 'write' && item.status === 'running') {
      facts.answers = new Map();
      for (const candidate of item.write?.attempts ?? []) {
        const answer = readAnswer(directory, item.id, candidate.id);
        if (answer) facts.answers.set(candidate.id, { reply: answer.reply, usage: answer.usage, engineModels: answer.models, costUsd: answer.costUsd });
      }
    } else if (item.mode !== 'command' && item.mode !== 'write' && (item.status === 'running' || item.restartNotice)) {
      const key = item.runs?.at(-1)?.id;
      const answer = key && readAnswer(directory, item.id, key);
      if (answer) facts.answer = restoredAnswer(answer, language);
    }
    observations.set(item.id, facts);
  }
  return settlementInput(session, {
    kind: 'recover', at, data: reasons, observations, restored: restoredHold, hold: correctionHold,
    interrupted: { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '앱 종료로 중단된 위임이 있어 멈춰 뒀어. 이어서 실행하면 메인이 알아.', i18n: wire('wireWork.held.exitDelegation') },
    missing: { text: /* i18n-keep: Legacy held reason. The UI uses i18n */ '결과 불명인 위임이 있어 멈춰 뒀어. 이어서 실행하면 메인이 알고, 위임 카드에서 다시 맡길 수 있어.', i18n: wire('wireWork.held.unknownDelegation') },
  });
}

function identity(session: Session, item: Delegation) {
  const owner = item.mode === 'command' ? item.supervisor : item.worker;
  const folder = item.mode === 'check' ? item.directory : session.projectPath;
  return JSON.stringify([item.mode, item.attempt, item.outputFile, owner?.pid, owner?.startedAt, folder]);
}

// The service refetches the session after the last await. Discard stale observations even if an ID was reused.
export async function observeUnknown(current: () => Session | undefined, holds: ReadonlyMap<string, WriteHold>, boot: boolean) {
  const samples = new Map<string, RecoveryFacts & { identity: string }>();
  const first = current();
  for (const id of ((first && delegationsOf(first)) ?? []).map(item => item.id)) {
    const session = current();
    const item = delegationOf(session, id);
    if (!session || !item || item.mode === 'write' || item.status !== 'unknown') continue;
    const sample: RecoveryFacts & { identity: string } = { checked: true, identity: identity(session, item) };
    const gone = item.unknownProcess === 'gone';
    if (item.mode === 'command') {
      sample.watched = boot || (!gone && !item.unknownReleasedAt) || Date.now() - Date.parse(item.completedAt ?? '') < UNKNOWN_RESULT_WATCH_MS;
      if (sample.watched) sample.result = commandFile(item);
    }
    if (!gone) {
      const owner = item.mode === 'command' ? item.supervisor : item.worker;
      if (owner) {
        sample.marker = await captureStartId(owner.pid, owner.startedAt);
        sample.exists = processExists(owner.pid);
      }
      if (!holds.has(id) && !item.unknownReleasedAt && (item.mode === 'command' || item.mode === 'check')) {
        sample.target = await writeTargetKey(item.mode === 'check' ? item.directory : session.projectPath).catch(() => undefined);
      }
    }
    samples.set(id, sample);
  }
  return (session: Session, steering: boolean) => {
    const observations = new Map<string, RecoveryFacts>();
    for (const item of delegationsOf(session) ?? []) {
      const sample = samples.get(item.id);
      if (!sample || sample.identity !== identity(session, item)) continue;
      observations.set(item.id, { ...sample, held: holds.has(item.id), unconfirmed: holds.get(item.id)?.unconfirmed });
    }
    return settlementInput(session, { kind: 'recheck', data: reasons, observations, steering, hold: correctionHold });
  };
}

/** Compare older conflict-only results lacking apply records with current files before delivery. */
export async function resumeWriteReviews(sessionIds: string[], current: (id: string) => Session | undefined,
  preview: (sessionId: string, delegationId: string, attemptId: string) => Promise<DelegationApplyPreview>,
  drain: (session: Session) => void): Promise<void> {
  for (const sessionId of sessionIds) {
    const first = current(sessionId);
    if (!first) continue;
    for (const { id } of delegationsOf(first) ?? []) {
      const item = delegationOf(current(sessionId), id);
      if (!item) continue;
      const plan = item.mainApply;
      if (item.applyReview !== 'main' || item.deliveredTurnId || item.deliveryCanceled || plan?.state !== 'conflict' || plan.conflicts) continue;
      const attempt = item.write?.attempts.find(candidate => candidate.index === plan.attempt);
      if (!attempt?.place && attempt?.placeRemoved?.reason !== 'expired') continue;
      try {
        const before = JSON.stringify(plan);
        const result = await preview(sessionId, id, attempt.id);
        const session = current(sessionId);
        if (session && result.conflicts > 0 && JSON.stringify(delegationOf(session, id)?.mainApply) === before)
          recordConflicts(session, id, result.conflicts);
      } catch { /* Continue delivering other results even if the copy was removed or the conversation disappeared. */ }
    }
    const session = current(sessionId);
    if (session) drain(session);
  }
}
