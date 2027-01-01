import type { Session } from '../shared/contracts';
import { PANES_MAX } from '../shared/session-run';
import { hasOpenTurn, turnCount, unreadFacts } from './turn-facts';
import { delegationsOf, queueOf, recoveryOf } from './live-copies';

interface TurnReleaseDeps {
  sessions(): Iterable<Session>;
  /** Running, preparing or otherwise working on this conversation. */
  busy(id: string): boolean;
  /** Storage errors and shutdown: memory may hold the only copy, or the database is closing. */
  paused(): boolean;
  /** Returns false when memory differs from the stored rows. */
  release(session: Session): boolean;
}

/** Turns kept in memory across all conversations before idle ones are left to the database again. */
const TURNS_IN_MEMORY = 5_000;
const CHECK_MS = 30_000;
/** One check releases conversations for this long, then continues after a pause. */
const RELEASE_MS = 50;
const MORE_MS = 1_000;

/** Leave the turns of idle conversations to the database, oldest first, once memory holds more than the limit. */
export function createTurnRelease(deps: TurnReleaseDeps) {
  // The panes only ask when something changed, so the latest views stand in for "open on a screen".
  const viewed = new Set<string>();
  /** Conversations that could not be released, with the change time they had. */
  const refused = new Map<string, string>();
  const idle = (session: Session) => !viewed.has(session.id) && !deps.busy(session.id) && !session.temporary && !recoveryOf(session)
    && !queueOf(session)?.length && !session.compactions?.some(item => item.status === 'running')
    && !delegationsOf(session)?.some(item => !item.completedAt) && refused.get(session.id) !== session.updatedAt && !hasOpenTurn(session);
  /** Returns whether more conversations are waiting to be released. */
  const check = (): boolean => {
    if (deps.paused()) return false;
    let turns = 0;
    const candidates: Session[] = [];
    for (const session of deps.sessions()) {
      if (unreadFacts(session)) continue;
      const count = turnCount(session);
      turns += count;
      if (count) candidates.push(session);
    }
    if (turns <= TURNS_IN_MEMORY) return false;
    const until = performance.now() + RELEASE_MS;
    for (const session of candidates.sort((a, b) => a.updatedAt < b.updatedAt ? -1 : 1)) {
      if (!idle(session)) continue;
      const count = turnCount(session);
      if (!deps.release(session)) { refused.set(session.id, session.updatedAt); continue; }
      refused.delete(session.id);
      turns -= count;
      if (turns <= TURNS_IN_MEMORY) return false;
      if (performance.now() >= until) return true;
    }
    return false;
  };
  let timer: NodeJS.Timeout;
  const next = (delay: number) => { timer = setTimeout(() => next(check() ? MORE_MS : CHECK_MS), delay).unref(); };
  next(CHECK_MS);
  return {
    viewed(id: string): void {
      viewed.delete(id);
      viewed.add(id);
      if (viewed.size > PANES_MAX * 2) viewed.delete(viewed.values().next().value!);
    },
    stop(): void { clearTimeout(timer); },
  };
}
