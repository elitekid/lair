// Delegation run history helpers accept only the values they need.
import type { EngineId } from '../../shared/core-types';
import type { Delegation, DelegationOutcome, DelegationRun, DelegationRunContract, DelegationStatus } from '../../shared/delegation-types';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import type { PolicyLayer } from '../../shared/role-policy';
import { wire, type WireText } from '../../shared/i18n/wire';
import { WORKER_PARTIAL_REPLY_MAX, type WorkerPartial } from '../engine-contract';
import { judgeRun, newRunId, parseReport, runEndOf } from './contract';
import { DELEGATION_TEXT } from './texts';

interface RunTarget { engine: EngineId; model: string; effort?: string | undefined; speed?: string | undefined; account?: { id: string; name: string } | undefined }

/** Open a run before invoking workers with launches still empty. */
export function openRun(input: RunTarget & { turnId: string; contract: DelegationRunContract; assignedAt: string; kind: 'initial' | 'reassign' | 'followup' | 'attempt'; attemptId?: string }): DelegationRun {
  return { id: newRunId(), kind: input.kind, ...(input.attemptId ? { attemptId: input.attemptId } : {}), turnId: input.turnId, contract: input.contract, engine: input.engine, model: input.model,
    ...(input.effort ? { effort: input.effort } : {}), ...(input.speed ? { speed: input.speed } : {}), ...(input.account ? { account: input.account } : {}),
    times: { assignedAt: input.assignedAt }, launches: [] };
}

/**
 * Automatic tool targets follow the calling request's engine, model, effort and account captured at dispatch. Direct requests or missing runs use conversation selections.
 * Selection changes for future requests leave ongoing delegation targets unchanged.
 */
export function autoMain(chosen: { engine: EngineId; model: string; effort?: string | null | undefined; speed?: string | null | undefined; account?: string | undefined },
  executed?: { engine: EngineId; model: string; effort?: string | null | undefined; speed?: string | null | undefined; account?: { id: string } | undefined }): { engine: EngineId; model: string; effort?: string; speed?: string; account?: string } {
  const from = executed ? { ...executed, account: executed.account?.id } : chosen;
  return { engine: from.engine, model: from.model, ...(from.effort ? { effort: from.effort } : {}), ...(from.speed ? { speed: from.speed } : {}), ...(from.account ? { account: from.account } : {}) };
}

/** On quota or overload reassignment, replace engine, model, policy layer, effort, speed and account. Write candidates reassign independently. */
export function retargetDelegation(item: Delegation, target: { engine: EngineId; model: string; policySource: PolicyLayer; effort?: string; speed?: string }, account: { id: string; name: string } | undefined): void {
  item.engine = target.engine; item.model = target.model; item.policySource = target.policySource;
  if (target.effort) item.effort = target.effort; else delete item.effort;
  if (target.speed) item.speed = target.speed; else delete item.speed;
  if (account) item.account = account; else delete item.account;
}

/** Record only the first worker invocation time. recordLaunch corrects it to process start. */
export function markLaunched(run: DelegationRun, at: string): void {
  if (!run.times.launchedAt) run.times.launchedAt = at;
  run.launches.push({ at, reason: 'start' });
}

/** Record process start and pid from adapter onPid. Correct launchedAt and attach pid to the last attempt. */
export function recordLaunch(run: DelegationRun, input: { pid: number; at: string }): void {
  run.times.launchedAt = input.at;
  const last = run.launches[run.launches.length - 1];
  if (last) last.pid = input.pid;
}

/** wrap captures the first activity callback time in ISO format. stamp adds it as firstToolAt to results and partials. */
export function firstToolTracker(): { wrap<T>(onActivity: (item: T) => void): (item: T) => void; stamp<T extends object>(value: T): T; stampError(error: unknown, run?: DelegationRun | (() => DelegationRun | undefined)): void } {
  let firstAt: string | undefined;
  return {
    wrap: onActivity => item => { firstAt ??= new Date().toISOString(); onActivity(item); },
    stamp: value => (firstAt ? Object.assign(value, { firstToolAt: firstAt }) : value),
    // On the first tool event, add its time to the error's partial, creating partial if necessary. Otherwise leave it untouched.
    // Record partial worker facts immediately on the supplied run because settleRun only sees the latest run after reassignment. Repeating the write is harmless.
    stampError: (error, run) => {
      if (firstAt && error instanceof Error) Object.assign(error, { partial: { ...(error as { partial?: WorkerPartial }).partial, firstToolAt: firstAt } });
      const partial = error instanceof Error ? (error as { partial?: WorkerPartial }).partial : undefined;
      // When run is a function, resolve it at failure time because conversation cloning can invalidate the original object.
      const target = typeof run === 'function' ? run() : run;
      if (target && partial) recordWorkerFacts(target, partial);
    },
  };
}

/**
 * In finishDelegation, store partials separately only on failure, timeout, stop, shutdown interruption or unknown outcome. Preserve status independently of delivery.
 * Record tool diagnostics, usage, actual model, cost and retained engine history notices from the worker result or error partial.
 */
export function keepWorkerOutput(item: Delegation, worker: WorkerPartial | undefined, input: { completed: boolean; error?: unknown }): void {
  if (!input.completed && (item.status === 'failed' || item.status === 'timeout' || item.status === 'stopped' || item.status === 'interrupted' || item.status === 'unknown') && worker?.partialReply?.trim()) {
    item.partialResult = worker.partialReply.slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '');
  }
  if (worker?.toolFailures?.length) item.toolFailures = worker.toolFailures.slice(0, 20);
  if (worker?.usage !== undefined) item.usage = worker.usage;
  if (worker?.models?.length) item.engineModels = worker.models;
  if (worker?.costUsd !== undefined) item.costUsd = worker.costUsd;
  const leftover = input.completed ? worker?.leftover : (input.error as { leftover?: string } | undefined)?.leftover;
  if (leftover) item.leftover = leftover.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
  // For failures or timeouts without text, record kind, code, exit code, signal, stderr tail, cause and last tool failure when available.
  if (!input.completed && (item.status === 'failed' || item.status === 'timeout') && !item.error?.trim()) Object.assign(item, emptyFailure(input.error, worker));
}

/** Shared fallback error text and key for ordinary delegations and write candidates. */
export function emptyFailure(error: unknown, worker: WorkerPartial | undefined): { error: string; errorI18n: WireText } {
  const detail = emptyFailureDetail(error, worker);
  return { error: /* i18n-keep: Legacy fallback text. The UI uses errorI18n */ `작업자가 까닭을 알리지 않고 끝났습니다. ${detail}`, errorI18n: wire('wireWork.deleg.emptyFailure', { detail }) };
}

/** Summarize common error fields in one diagnostic line, explicitly noting when none are available. */
function emptyFailureDetail(error: unknown, worker: WorkerPartial | undefined): string {
  const facts: string[] = [];
  const read = (value: unknown, depth: number): void => {
    if (value === undefined || value === null) return;
    if (typeof value !== 'object') { facts.push(`value=${String(value).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`); return; }
    const fields = value as { name?: unknown; code?: unknown; exitCode?: unknown; signal?: unknown; stderr?: unknown; message?: unknown; cause?: unknown };
    if (typeof fields.name === 'string' && fields.name !== 'Error') facts.push(`name=${fields.name}`);
    for (const key of ['code', 'exitCode', 'signal'] as const) if (typeof fields[key] === 'string' || typeof fields[key] === 'number') facts.push(`${key}=${fields[key]}`);
    if (typeof fields.stderr === 'string' && fields.stderr.trim()) facts.push(`stderr=…${fields.stderr.trim().slice(-500).replace(/^[\uDC00-\uDFFF]/, '')}`);
    if (depth > 0 && typeof fields.message === 'string' && fields.message.trim()) facts.push(`message=${fields.message.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
    if (depth < 2) read(fields.cause, depth + 1);
  };
  read(error, 0);
  const lastTool = worker?.toolFailures?.at(-1);
  if (lastTool) facts.push(`lastToolFailure=${JSON.stringify(lastTool).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
  if (worker?.usage !== undefined) facts.push(`usage=${JSON.stringify(worker.usage).slice(0, 200)}`);
  return facts.length ? facts.join(' · ') : (error === undefined ? 'error=undefined' : 'no detail');
}

/** rulesLoaded limits for count and characters per entry. */
const RULES_LOADED_MAX = 100;
const RULES_LOADED_CHARS = 4096;

/** Record available worker values on the last run. */
function recordWorkerFacts(run: DelegationRun, worker: WorkerPartial): void {
  if (worker.usage !== undefined) run.usage = worker.usage;
  if (worker.subUsage !== undefined) run.subUsage = worker.subUsage;
  if (worker.usageScope !== undefined) run.usageScope = worker.usageScope;
  if (worker.costUsd !== undefined) run.costUsd = worker.costUsd;
  if (worker.boundary !== undefined) run.boundary = worker.boundary;
  if (worker.rulesLoaded !== undefined) run.rulesLoaded = worker.rulesLoaded.slice(0, RULES_LOADED_MAX).map(path => path.slice(0, RULES_LOADED_CHARS));
  if (worker.modelCalls !== undefined) run.modelCalls = worker.modelCalls;
  if (worker.firstToolAt !== undefined) run.times.firstToolAt = worker.firstToolAt;
}

/**
 * Reuse the last run before its first worker invocation. Otherwise append a reassign run with the same contract.
 * For writes, require existing runs for attemptId, inspect only that candidate's latest run and preserve attemptId on reassignment.
 */
export function runForLaunch(runs: DelegationRun[], next: RunTarget, now: string, attemptId?: string): DelegationRun {
  const last = attemptId === undefined ? runs[runs.length - 1] : lastAttemptRun(runs, attemptId)!;
  if (!last.times.launchedAt) return last;
  // Reassignment follows quota or overload without a result. Close unfinished prior runs as failed with no report to evaluate.
  if (!last.end) { last.end = 'failed'; last.times.endedAt = now; }
  const run = openRun({ ...next, kind: 'reassign', ...(attemptId !== undefined ? { attemptId } : {}), turnId: last.turnId, contract: last.contract, assignedAt: now });
  runs.push(run);
  return run;
}

/** For shutdown recovery without result text, record only final status and time. Skip reportState and contractMet. */
export function endRunOnly(run: DelegationRun, status: DelegationStatus, endedAt: string): void {
  run.end = runEndOf(status);
  run.times.endedAt = endedAt;
}

/** Latest write candidate run by attemptId, or undefined. */
export function lastAttemptRun(runs: DelegationRun[] | undefined, attemptId: string): DelegationRun | undefined {
  for (let index = (runs?.length ?? 0) - 1; index >= 0; index--) if (runs![index].attemptId === attemptId) return runs![index];
  return undefined;
}

/** Close write runs with worker facts, final status and time. Writes require no report block, so omit reportState, report and contractMet. */
export function closeAttemptRun(run: DelegationRun, input: { status: DelegationStatus; endedAt: string; worker?: WorkerPartial | undefined }): void {
  if (input.worker) recordWorkerFacts(run, input.worker);
  run.end = runEndOf(input.status);
  run.times.endedAt = input.endedAt;
}

/** Evaluate a finished run. body excludes structured report blocks and otherwise retains the original text. */
export function closeRun(run: DelegationRun, input: { status: DelegationStatus; text: string; endedAt: string }): { body: string; outcome?: DelegationOutcome; empty: boolean } {
  const parsed = parseReport(input.text, run.id);
  const end = runEndOf(input.status);
  const judged = judgeRun(end, parsed);
  run.end = end;
  run.reportState = parsed.reportState;
  if (parsed.report) run.report = parsed.report;
  run.contractMet = judged.contractMet;
  run.times.endedAt = input.endedAt;
  return { body: parsed.body, ...(judged.outcome ? { outcome: judged.outcome } : {}), empty: judged.outcome === 'empty' };
}

/**
 * Evaluate the last run for finishDelegation. For completion, use the body without the report block as result. Otherwise evaluate only the partial answer.
 * Treat empty results as failures while preserving the engine's ok outcome in run history.
 * The caller sets item.status first.
 */
export function settleRun(item: Delegation, input: { reply?: string | undefined; partialReply?: string | undefined; endedAt: string; language: InstructionLanguage; worker?: WorkerPartial | undefined }): void {
  const lastRun = item.runs?.[item.runs.length - 1];
  if (lastRun && input.worker) recordWorkerFacts(lastRun, input.worker);
  const closed = lastRun ? closeRun(lastRun, { status: item.status, text: input.reply ?? input.partialReply ?? '', endedAt: input.endedAt }) : undefined;
  if (closed?.outcome) item.outcome = closed.outcome;
  else delete item.outcome;
  if (input.reply !== undefined) {
    const reply = closed?.body ?? input.reply;
    item.result = reply.slice(0, 70_000).replace(/[\uD800-\uDBFF]$/, '');
    if (reply.length > 70_000) item.resultTruncated = true;
    if (closed?.empty) {
      item.status = 'failed';
      delete item.result;
      item.error = engineText(DELEGATION_TEXT.report, input.language).empty;
      item.errorI18n = wire('wireWork.result.empty');
    }
  }
}

/** Stamp first queue time on the last run, preserving it on requeue. For writes, stamp each candidate's last run. Skip missing runs. */
export function stampQueuedRun(item: Delegation, at: string): void {
  if (item.mode === 'write') {
    const lastOf = new Map<string, DelegationRun>();
    for (const run of item.runs ?? []) if (run.attemptId) lastOf.set(run.attemptId, run);
    for (const run of lastOf.values()) run.times.queuedAt ??= at;
    return;
  }
  const lastRun = item.runs?.[item.runs.length - 1];
  if (lastRun) lastRun.times.queuedAt ??= at;
}
