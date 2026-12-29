// Delegation run history helpers accept only the values they need.
import { appendRun, recordRunEnd, recordWorkerFacts } from '../delegation-state';
import { settlementNative } from '../store-settlement';
import type { EngineId } from '../../shared/core-types';
import type { DelegationRun, DelegationRunContract, DelegationStatus } from '../../shared/delegation-types';
import type { WorkerPartial } from '../engine-contract';
import { newRunId } from './contract';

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

/** wrap captures the first activity callback time in ISO format. stamp adds it as firstToolAt to results and partials. */
export function firstToolTracker(): { wrap<T>(onActivity: (item: T) => void): (item: T) => void; stamp<T extends object>(value: T): T; stampError(error: unknown, run?: DelegationRun | (() => DelegationRun | undefined)): void } {
  let firstAt: string | undefined;
  return {
    wrap: onActivity => item => { firstAt ??= new Date().toISOString(); onActivity(item); },
    stamp: value => (firstAt ? Object.assign(value, { firstToolAt: firstAt }) : value),
    // On the first tool event, add its time to the error's partial, creating partial if necessary. Otherwise leave it untouched.
    // Record partial worker facts immediately on the supplied run because settlement only sees the latest run after reassignment. Repeating the write is harmless.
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
 * Reuse the last run before its first worker invocation. Otherwise append a reassign run with the same contract.
 * For writes, require existing runs for attemptId, inspect only that candidate's latest run and preserve attemptId on reassignment.
 */
export function runForLaunch(runs: DelegationRun[], next: RunTarget, now: string, attemptId?: string): DelegationRun {
  const last = attemptId === undefined ? runs[runs.length - 1] : lastAttemptRun(runs, attemptId)!;
  if (!last.times.launchedAt) return last;
  // Reassignment follows quota or overload without a result. Close unfinished prior runs as failed with no report to evaluate.
  if (!last.end) recordRunEnd(last, 'failed', now);
  const run = openRun({ ...next, kind: 'reassign', ...(attemptId !== undefined ? { attemptId } : {}), turnId: last.turnId, contract: last.contract, assignedAt: now });
  appendRun(runs, run);
  return run;
}

/** For shutdown recovery without result text, record only final status and time. Skip reportState and contractMet. */
export function endRunOnly(run: DelegationRun, status: DelegationStatus, endedAt: string): void {
  recordRunEnd(run, settlementNative().wdRunEnd(status), endedAt);
}

/** Latest write candidate run by attemptId, or undefined. */
export function lastAttemptRun(runs: DelegationRun[] | undefined, attemptId: string): DelegationRun | undefined {
  for (let index = (runs?.length ?? 0) - 1; index >= 0; index--) if (runs![index].attemptId === attemptId) return runs![index];
  return undefined;
}

/** Close write runs with worker facts, final status and time. Writes require no report block, so omit reportState, report and contractMet. */
export function closeAttemptRun(run: DelegationRun, input: { status: DelegationStatus; endedAt: string; worker?: WorkerPartial | undefined }): void {
  if (input.worker) recordWorkerFacts(run, input.worker);
  endRunOnly(run, input.status, input.endedAt);
}
