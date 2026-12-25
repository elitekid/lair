import type { EngineId, Session, Turn } from '../shared/contracts';
import { RUNNING } from './requests/common';

/** One turn at the end of a conversation. `at` is the completion time, or the creation time while there is none. */
export interface TurnPoint { id: string; status: Turn['status']; at: string }
export interface EngineTotals { requests: number; known: number; input: number; cached: number; output: number; costMicros: number; costKnown: number }

/** What the stored totals (session_stats) say about the turns of one conversation. */
export interface TurnFacts {
  count: number;
  /** Turns that are running, waiting for approval or stopping, or that hold an instruction still being sent. */
  open: number;
  /** Turns with an unknown result that nobody has settled yet. */
  unknown: number;
  /** Completed turns that were not imported. */
  replies: number;
  /** Turns started by a schedule on this computer. */
  scheduled: number;
  last?: TurnPoint;
  ended?: TurnPoint;
  /** Values carried by the last turn. */
  asks: number;
  waits: number;
  from?: Turn['sentFrom'];
  children?: string[];
  usage: Partial<Record<EngineId, EngineTotals>>;
}

/** Copies of one conversation share this, so they also share the turn array once it is read. */
interface Unread { facts: TurnFacts; read(): Turn[] | undefined; forget(): void; readLast?: LastTurnReader; turns?: Turn[] }
/** The last turn alone. Undefined when it has to be read with the others. */
type LastTurnReader = () => { turn: Turn | undefined } | undefined;
const unread = new WeakMap<Session, Unread>();

// Share one accessor pair across conversations. Per-conversation accessors force V8 into slow dictionary mode.
const TURNS_ACCESSOR: PropertyDescriptor & ThisType<Session> = {
  enumerable: true, configurable: true,
  get() {
    const entry = unread.get(this);
    if (!entry) throw new Error('turns: no reader'); // Internal invariant. The accessor exists only with an entry.
    const turns = entry.turns ??= entry.read();
    if (!turns) return []; // The pack of an archived conversation cannot be read now. Stay unread, so it works again once it can.
    keepTurns(this, turns);
    return turns;
  },
  set(turns: Turn[]) { keepTurns(this, turns); },
};

function keepTurns(session: Session, turns: Turn[]): void {
  unread.delete(session);
  Object.defineProperty(session, 'turns', { value: turns, enumerable: true, configurable: true, writable: true });
}

/** Leave the turns in the database or in a pack until something touches `session.turns`. A failed read stays unread and can be retried. `read` returns undefined when the pack cannot be reached. `forget` drops what storage notes about turns that were read but not kept. */
export function leaveTurnsUnread(session: Session, facts: TurnFacts, read: () => Turn[] | undefined, forget: () => void, readLast?: LastTurnReader): void {
  unread.set(session, { facts, read, forget, readLast });
  Object.defineProperty(session, 'turns', TURNS_ACCESSOR);
}

/** Stored totals while the turns are unread. Undefined once they are in memory, where the turns themselves are the source. */
export function unreadFacts(session: Session): TurnFacts | undefined {
  const entry = unread.get(session);
  return entry?.turns ? undefined : entry?.facts;
}

/** The turns for a pass over many conversations. Unread ones stay unread, so the pass does not fill memory and the index still covers them. Read only. */
export function turnsOnce(session: Session): readonly Turn[] {
  const entry = unread.get(session);
  if (!entry || entry.turns) return session.turns;
  try { return entry.read() ?? []; }
  finally { entry.forget(); }
}

/** Turn ids of unread conversations. Stored totals are replaced whenever the turns are read or saved, so an entry never outlives its turns. */
const unreadIds = new WeakMap<TurnFacts, Set<string>>();

/** Whether the conversation holds this turn. Unread ones stay unread. */
export function hasTurn(session: Session, id: string): boolean {
  const facts = unreadFacts(session);
  if (!facts) return session.turns.some(turn => turn.id === id);
  let ids = unreadIds.get(facts);
  if (!ids) {
    ids = new Set(turnsOnce(session).map(turn => turn.id));
    // Empty when the pack could not be read, which may work next time.
    if (ids.size) unreadIds.set(facts, ids);
  }
  return ids.has(id);
}

/** Whether the conversation has turns that cannot be read now, because its pack is missing or damaged. */
export function turnsMissing(session: Session): boolean {
  return session.turns.length === 0 && (unreadFacts(session)?.count ?? 0) > 0;
}

/** The last turn. Of an archived conversation it is read without the others, and is undefined when the pack cannot be read. */
export function lastTurn(session: Session): Turn | undefined {
  const entry = unread.get(session);
  const last = entry?.turns ? undefined : entry?.readLast?.();
  return last ? last.turn : session.turns.at(-1);
}

export function turnCount(session: Session): number {
  return unreadFacts(session)?.count ?? session.turns.length;
}

/** Whether any turn is still running, waiting for approval or stopping. */
export function hasOpenTurn(session: Session): boolean {
  const facts = unreadFacts(session);
  return facts ? facts.open > 0 : session.turns.some(turn => RUNNING.has(turn.status));
}

/** Whether the last turn has an unknown result that nobody settled. */
export function endsUnknown(session: Session): boolean {
  const facts = unreadFacts(session);
  if (facts && !(facts.unknown > 0 && facts.last?.status === 'unknown')) return false;
  // The totals do not say which of the unknown turns was settled.
  const last = lastTurn(session);
  return last?.status === 'unknown' && !last.unknownResolvedAt;
}

/** The conversation without its turns, never reading them. */
export function sessionHead(session: Session): Omit<Session, 'turns'> {
  const head: Record<string, unknown> = {};
  for (const key of Object.keys(session)) if (key !== 'turns') head[key] = session[key as keyof Session];
  return head as unknown as Omit<Session, 'turns'>;
}

/** A shallow copy. Unread turns stay unread in both. */
export function copySession(session: Session, changes?: Partial<Omit<Session, 'turns'>>): Session {
  const entry = unread.get(session);
  if (!entry) return { ...session, ...changes };
  const copy = { ...sessionHead(session), ...changes } as Session;
  unread.set(copy, entry);
  Object.defineProperty(copy, 'turns', TURNS_ACCESSOR);
  return copy;
}
