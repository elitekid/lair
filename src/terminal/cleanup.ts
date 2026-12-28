import { processes } from '../backend/process-native';
import type { CleanupResult, CleanupTarget } from '../shared/terminal-protocol';

export type { CleanupResult, CleanupTarget };

// IPC, lock records and UI notices use the runtime's terminal cleanup result unchanged.

export function emptyCleanupResult(): CleanupResult {
  return { confirmed: true, descendants: 'complete', targets: [], reasons: [], at: new Date().toISOString(), elapsedMs: 0 };
}

/** Combine shutdown results. Any unconfirmed result makes the entire shutdown unconfirmed. */
export function mergeCleanupResults(results: CleanupResult[], extraReasons: string[] = []): CleanupResult {
  const targets = results.flatMap(item => item.targets);
  const reasons = [...results.flatMap(item => item.reasons), ...extraReasons];
  const states = ['complete', 'not-queried', 'incomplete'] as const;
  const rows = new Float64Array(3 + 3 * results.length);
  let at = 3;
  for (const item of results) {
    rows[at++] = Number(item.confirmed);
    rows[at++] = states.indexOf(item.descendants);
    rows[at++] = item.elapsedMs;
  }
  processes().cleanupSummary(rows, extraReasons.length !== 0);
  return {
    confirmed: !!rows[0], descendants: states[rows[1]], targets, reasons,
    at: results[0]?.at ?? new Date().toISOString(),
    elapsedMs: rows[2],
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
