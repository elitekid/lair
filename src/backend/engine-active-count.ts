// Count active work per engine for update idle checks. Accept only the required values, independent of the service object.
import type { Delegation, EngineId } from '../shared/contracts';

interface CountSession {
  turns: ReadonlyArray<{ id: string; execution?: { engine?: EngineId } }>;
  delegations?: ReadonlyArray<Pick<Delegation, 'id' | 'engine' | 'write'>>;
}

export interface EngineRunCountDeps<S extends CountSession> {
  /** Accepted runs by session ID, mapped to active request IDs. */
  active: Iterable<[string, { turnId?: string }]>;
  session: (id: string) => S | undefined;
  /** Default engine for the conversation. */
  engineOf: (session: S) => EngineId | undefined;
  /** Active delegation IDs mapped to assigning conversations, including preparation before worker startup. */
  delegations: Iterable<[string, { sessionId: string }]>;
}

/** Sum active requests and delegations using this engine, including preparation before workers count as children.
 * Read the current engine from records updated on quota fallback (per delegation for research and generation, per candidate for writes). Commands have no engine. */
export function engineRunCount<S extends CountSession>(engine: EngineId, deps: EngineRunCountDeps<S>): number {
  let count = 0;
  for (const [sessionId, run] of deps.active) {
    const session = deps.session(sessionId);
    const turn = run.turnId ? session?.turns.find(item => item.id === run.turnId) : undefined;
    if ((turn?.execution?.engine ?? (session ? deps.engineOf(session) : undefined)) === engine) count += 1;
  }
  for (const [id, run] of deps.delegations) {
    const item = deps.session(run.sessionId)?.delegations?.find(entry => entry.id === id);
    if (!item) continue;
    const engines = item.write ? item.write.attempts.filter(attempt => attempt.status === 'preparing' || attempt.status === 'running').map(attempt => attempt.engine) : [item.engine];
    if (engines.includes(engine)) count += 1;
  }
  return count;
}
