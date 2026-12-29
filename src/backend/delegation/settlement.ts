// Convert engine errors, translated messages and redacted values before entering Pruv.
import { answerFolder } from './answer-file';
import type { Delegation } from '../../shared/contracts';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import { wire, wireKo, wireLocal, wireOf, type WireText } from '../../shared/i18n/wire';
import { WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, type WorkerPartial, type WorkerResult } from '../engine-contract';
import type { DelegationActivityTracker } from '../delegation-activity';
import { OUTPUT_TAIL_CHARS, type CommandOutcome } from '../command-run';
import { redactProviderKeys } from '../provider-accounts';
import { message } from '../requests/common';
import { encodedFields, settlementNative, type SettlementCommand } from '../store-settlement';
import { DELEGATION_TEXT } from './texts';

type Activity = ReturnType<DelegationActivityTracker['take']>;
const emptyPrefix = /* i18n-keep: Legacy fallback text. The UI uses errorI18n */ '작업자가 이유를 알리지 않고 끝났습니다. ';

function errorDetails(error: unknown): Record<string, string>[] {
  const result: Record<string, string>[] = [];
  for (let value = error; value != null && result.length < 3;) {
    if (typeof value !== 'object') { result.push({ value: String(value) }); break; }
    const fields = value as Record<string, unknown>;
    const entry: Record<string, string> = {};
    for (const key of ['name', 'stderr', 'message']) if (typeof fields[key] === 'string') entry[key] = fields[key];
    for (const key of ['code', 'exitCode', 'signal']) {
      if (typeof fields[key] === 'string' || typeof fields[key] === 'number') entry[key] = String(fields[key]);
    }
    result.push(entry);
    value = fields.cause;
  }
  return result;
}

export function emptyFailure(error: unknown, worker?: WorkerPartial): { error: string; errorI18n: WireText } {
  const detail: string = JSON.parse(settlementNative().wdEmptyDetail(errorDetails(error).map(entry => ({ fields: encodedFields(entry) })),
    JSON.stringify(worker?.toolFailures?.at(-1)) ?? '', JSON.stringify(worker?.usage) ?? '', error === undefined));
  return { error: emptyPrefix + detail, errorI18n: wire('wireWork.deleg.emptyFailure', { detail }) };
}

function workerData(worker: WorkerPartial | undefined, language: InstructionLanguage) {
  return {
    usage: worker?.usage, subUsage: worker?.subUsage, usageScope: worker?.usageScope, costUsd: worker?.costUsd,
    boundary: worker?.boundary, rulesLoaded: worker?.rulesLoaded, modelCalls: worker?.modelCalls, firstToolAt: worker?.firstToolAt,
    engineModels: worker?.models, toolFailures: worker?.toolFailures, partialReply: worker?.partialReply,
    empty: engineText(DELEGATION_TEXT.report, language).empty, emptyWire: wire('wireWork.result.empty'),
  };
}

export function restoredAnswer(item: Delegation, answer: WorkerPartial & { reply: string; at: string }, language: InstructionLanguage): SettlementCommand {
  return { kind: 'restoreAnswer', id: item.id, at: answer.at, data: { ...workerData(answer, language), reply: answer.reply } };
}

export function workerEnd(id: string, outcome: { result?: WorkerResult; error?: unknown }, activity: Activity,
  directory: string, language: InstructionLanguage): SettlementCommand {
  const { result, error } = outcome;
  const failure = error as { partial?: WorkerPartial; treeReaped?: boolean | null; leftover?: string } | undefined;
  const worker = result ?? failure?.partial;
  const unknown = wire('wireWork.unknown.workerNotReaped');
  return {
    kind: 'worker', id, answerFolder: answerFolder(directory), limit: WORKER_PARTIAL_REPLY_MAX,
    total: activity.summary.total, details: errorDetails(error),
    data: {
      ...workerData(worker, language), ...activity, reply: result?.reply, completed: !!result,
      treeReaped: worker?.treeReaped ?? failure?.treeReaped, timeout: error instanceof WorkerTimeoutError,
      abort: error instanceof Error && error.name === 'AbortError', error: message(error), errorI18n: wireOf(error),
      absent: error === undefined, leftover: result?.leftover, errorLeftover: failure?.leftover, emptyPrefix,
      unknown: wireKo(unknown), unknownWire: unknown,
    },
  };
}

export function redactedWire(i18n: WireText): WireText {
  if (!i18n.args) return i18n;
  const args: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(i18n.args)) args[name] = typeof value === 'string' ? redactProviderKeys(value) : value;
  return { key: i18n.key, args };
}

export function outputData(raw: string, i18n?: WireText) {
  const clean = redactProviderKeys(raw);
  return { fileError: clean, fileLength: raw.length, fileWire: i18n && clean !== raw ? redactedWire(i18n) : i18n };
}

export interface CommandErrorFacts {
  failure?: string; failureI18n?: WireText; code: number | null; signal: string | null; reaped: boolean; folderHeld: boolean;
}

export function commandData(input: CommandErrorFacts) {
  const { failure, failureI18n, code, signal } = input;
  const cleanup = input.folderHeld
    ? '이 명령이 남긴 프로세스를 모두 끝냈는지 확인하지 못했어. 프로세스가 끝난 것을 확인하기 전에는 이 폴더를 다른 대화가 쓰지 못해.'
    : '이 명령이 남긴 프로세스를 모두 끝냈는지 확인하지 못했어.';
  const cleanupWire = input.folderHeld ? wire('wireWork.command.notReapedFolder') : wire('wireWork.command.notReaped');
  const variants: Record<string, string> = {};
  const add = (key: string, raw: string, text?: WireText) => {
    for (const lang of ['raw', 'ko', 'en'] as const) {
      const part = lang === 'raw' || !text ? raw : wireLocal(text, raw, lang);
      const suffix = lang === 'raw' ? cleanup : wireLocal(cleanupWire, cleanup, lang);
      variants[key + lang] = redactProviderKeys(part);
      variants[key + 'Plus' + lang] = redactProviderKeys(part + ' ' + suffix);
    }
  };
  add('cleanup', cleanup, cleanupWire);
  if (failure) {
    add('failure', failure, failureI18n);
    add('supervisor', failure, wire('wireWork.command.supervisorFailed'));
  }
  if (code !== null) add('exit', `종료 코드 ${code}.`, wire('wireWork.command.exitCode', { code }));
  if (signal !== null) add('signal', `셸이 신호(${signal})로 끝났어.`, wire('wireWork.command.exitSignal', { signal }));
  add('unknownSignal', '셸이 신호(알 수 없음)로 끝났어.', wire('wireWork.command.exitSignalUnknown'));
  return { ...variants, failureKey: failureI18n?.key, failure: !!failure, code, signal };
}

export function commandEnd(id: string, reason: string | undefined, outcome: CommandOutcome): SettlementCommand {
  const missing = wire('wireWork.unknown.noReport');
  const unchecked = wire('wireWork.unknown.notReaped');
  return {
    kind: 'command', id, limit: OUTPUT_TAIL_CHARS,
    data: {
      ...commandData({ ...outcome, folderHeld: true }), reason, phase: outcome.phase, reaped: outcome.reaped,
      tail: outcome.tail, truncated: outcome.truncated,
      ...(outcome.fileError ? outputData(outcome.fileError, outcome.fileErrorI18n) : {}),
      resultFileError: outcome.resultFileError ? redactProviderKeys(outcome.resultFileError) : undefined,
      missing: wireKo(missing), missingWire: missing, unknown: wireKo(unchecked), unknownWire: unchecked,
    },
  };
}
