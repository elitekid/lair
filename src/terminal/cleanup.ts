// IPC, lock records and UI notices use the runtime's terminal cleanup result unchanged.

/** Track PTY and descendant PIDs separately from PGIDs. Only ESRCH from a group probe confirms the group is gone. */
export interface CleanupTarget {
  kind: 'process' | 'group';
  role: 'pty' | 'descendant' | 'group';
  /** PID for a process or PGID for a group */
  id: number;
  /** gone means the probe returned ESRCH. unconfirmed means the target was alive or the probe was blocked. */
  status: 'gone' | 'unconfirmed';
  reason?: string;
  /** Start marker for an unconfirmed process, if available */
  startId?: string;
}

export interface CleanupResult {
  /** True only when all targets are gone and descendant lookup was complete. Preserve unconfirmed results. */
  confirmed: boolean;
  /** Descendant lookup may be complete, incomplete (failure or limit exceeded) or not-queried (Windows). */
  descendants: 'complete' | 'incomplete' | 'not-queried';
  targets: CleanupTarget[];
  /** Reasons in Korean, empty when confirmed */
  reasons: string[];
  /** Cleanup start time for display */
  at: string;
  /** Total elapsed time on a monotonic clock */
  elapsedMs: number;
}

export function emptyCleanupResult(): CleanupResult {
  return { confirmed: true, descendants: 'complete', targets: [], reasons: [], at: new Date().toISOString(), elapsedMs: 0 };
}

/** Combine shutdown results. Any unconfirmed result makes the entire shutdown unconfirmed. */
export function mergeCleanupResults(results: CleanupResult[], extraReasons: string[] = []): CleanupResult {
  const targets = results.flatMap(item => item.targets);
  const reasons = [...results.flatMap(item => item.reasons), ...extraReasons];
  const descendants = results.some(item => item.descendants === 'incomplete') ? 'incomplete'
    : results.some(item => item.descendants === 'not-queried') ? 'not-queried' : 'complete';
  return {
    confirmed: extraReasons.length === 0 && results.every(item => item.confirmed),
    descendants, targets, reasons,
    at: results[0]?.at ?? new Date().toISOString(),
    elapsedMs: Math.max(0, ...results.map(item => item.elapsedMs)),
  };
}

/** Select only remaining unconfirmed targets. */
export function remainingTargets(result: CleanupResult): CleanupTarget[] {
  return result.targets.filter(item => item.status !== 'gone');
}

export function isCleanupResult(value: unknown): value is CleanupResult {
  const item = value as CleanupResult | null;
  return Boolean(item) && typeof item === 'object' && typeof item!.confirmed === 'boolean' && Array.isArray(item!.targets) && Array.isArray(item!.reasons);
}
