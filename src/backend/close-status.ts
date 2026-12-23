import type { Session } from '../shared/contracts';

export interface BackendStatus { active: number; ending: number; storageError: string; temporary: number; delegations: number }

/**
 * Runtime state used for shutdown, restart and remote restrictions.
 * active includes finalizing requests until persistence finishes. ending counts those already marked with completedAt.
 */
export function backendStatus(
  active: ReadonlyMap<string, { turnId: string; compactionId?: string }>,
  preparing: number,
  exporting: boolean,
  storageError: string,
  delegationRuns: number,
  sessions: ReadonlyMap<string, Session>,
): BackendStatus {
  // delegations counts research, generation, verification, write candidates and commands interrupted by shutdown or restart for confirmation and remote restart warnings.
  let ending = 0;
  for (const [sessionId, run] of active) {
    if (run.compactionId) continue;
    const turns = sessions.get(sessionId)?.turns;
    if (!turns) continue;
    // Search backwards because finalizing requests usually come last. Skip missing entries.
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (turns[index].id !== run.turnId) continue;
      if (turns[index].completedAt) ending += 1;
      break;
    }
  }
  return { active: active.size + preparing + Number(exporting), ending, storageError, delegations: delegationRuns,
    temporary: [...sessions.values()].filter(session => session.temporary).length };
}
