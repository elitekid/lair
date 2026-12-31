// Delegation run history helpers accept only the values they need.
import type { EngineId } from '../../shared/core-types';
import type { DelegationRun } from '../../shared/delegation-types';
import type { WorkerPartial } from '../engine-contract';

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
export function firstToolTracker(): { wrap<T>(onActivity: (item: T) => void): (item: T) => void; stamp<T extends object>(value: T): T; stampError(error: unknown, record?: (partial: WorkerPartial) => void): void } {
  let firstAt: string | undefined;
  return {
    wrap: onActivity => item => { firstAt ??= new Date().toISOString(); onActivity(item); },
    stamp: value => (firstAt ? Object.assign(value, { firstToolAt: firstAt }) : value),
    // On the first tool event, add its time to the error's partial, creating partial if necessary. Otherwise leave it untouched.
    // Record partial worker facts immediately on the failed run because settlement only sees the latest run after reassignment. Repeating the write is harmless.
    stampError: (error, record) => {
      if (firstAt && error instanceof Error) Object.assign(error, { partial: { ...(error as { partial?: WorkerPartial }).partial, firstToolAt: firstAt } });
      const partial = error instanceof Error ? (error as { partial?: WorkerPartial }).partial : undefined;
      // The callback resolves its run at failure time because conversation cloning can invalidate the original object.
      if (partial) record?.(partial);
    },
  };
}

/** Latest write candidate run by attemptId, or undefined. */
export function lastAttemptRun(runs: DelegationRun[] | undefined, attemptId: string): DelegationRun | undefined {
  for (let index = (runs?.length ?? 0) - 1; index >= 0; index--) if (runs![index].attemptId === attemptId) return runs![index];
  return undefined;
}
