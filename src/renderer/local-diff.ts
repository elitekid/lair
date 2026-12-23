import type { ChangeStamped } from '../shared/change-stamp';
import type { Session, SessionState, SessionSummary, Snapshot, Turn } from '../shared/contracts';
import type { LocalBase, LocalDelta, LocalKnown } from '../shared/turn-diff';

let windowId: string | undefined;
// Only the applied array serves as the next read's baseline. Do not retain discarded responses or replaced arrays.
const bases = new WeakMap<object, LocalBase>();

export function localRead(session?: Session | null, sessions?: SessionSummary[]) {
  windowId ??= crypto.randomUUID();
  const turns = session?.turns;
  const known: LocalKnown = { packOlderIds: true, windowId, turns: turns && bases.get(turns), sessions: sessions && bases.get(sessions) };
  return {
    known,
    restore<T extends SessionState & Partial<Snapshot> & ChangeStamped>(input: T & { localDelta?: LocalDelta<Turn, SessionSummary> }): T {
      const delta = input.localDelta;
      if (!delta || !input.changeEpoch || input.changeSeq === undefined) return input;
      const value = { ...input };
      delete value.localDelta;
      const base = { changeEpoch: input.changeEpoch, changeSeq: input.changeSeq, revision: delta.revision };
      if (value.session) {
        if (delta.turns && turns) {
          const copy = turns.slice();
          for (const [i, edit] of delta.turns) {
            copy[i] = typeof edit === 'string' ? { ...turns[i], reply: turns[i].reply + edit } : edit;
          }
          value.session = { ...value.session, turns: copy };
        }
        bases.set(value.session.turns, base);
      }
      if (value.sessions && !value.snapshotDiff) {
        if (delta.sessions && sessions) {
          const copy = sessions.slice();
          for (const [i, row] of delta.sessions) copy[i] = row;
          value.sessions = copy;
        }
        bases.set(value.sessions, base);
      }
      return value;
    },
  };
}
