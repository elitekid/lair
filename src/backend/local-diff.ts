import type { ChangeStamped } from '../shared/change-stamp';
import { isDeepStrictEqual } from 'node:util';
import type { SessionSummary, SessionState, Snapshot, Turn } from '../shared/contracts';
import { PANES_MAX } from '../shared/session-run';
import { SNAPSHOT_KNOWN_SESSIONS_MAX, TURN_DIFF_KNOWN_MAX, type LocalBase, type LocalDelta, type LocalKnown } from '../shared/turn-diff';

type Saved<T> = LocalBase & { rows: T[]; limit: unknown };

function cleanTurn(prior: TurnBase, index: number, row: Turn | SessionSummary) {
  const old = prior.rows[index];
  return prior.dirty !== null && prior.dirty !== row.id && index !== prior.rows.length - 1
    && old.status !== 'running' && old.status === row.status;
}

// Send rows at changed positions on list reorder. Fall back to a full update if turn order or content is replaced.
function compare<T extends Turn | SessionSummary>(old: T[], rows: T[], prior?: TurnBase) {
  if (old.length !== rows.length) return;
  const edits: [number, T | string][] = [];
  for (let i = 0; i < rows.length; i++) {
    const a = old[i], b = rows[i];
    if (a.id !== b.id) {
      if (prior) return;
      edits.push([i, b]);
      continue;
    }
    if (prior && cleanTurn(prior, i, b)) continue;
    let tail: string | undefined;
    if (prior && 'reply' in a && 'reply' in b && a.reply !== b.reply) {
      if (typeof b.reply !== 'string' || typeof a.reply !== 'string' || !b.reply.startsWith(a.reply)) return;
      tail = b.reply.slice(a.reply.length);
    }
    const keys = Object.keys(b) as (keyof T)[];
    if (keys.length !== Object.keys(a).length || keys.some(k =>
      !(tail !== undefined && k === 'reply') && (!Object.hasOwn(a, k) || (a[k] !== b[k] && !isDeepStrictEqual(a[k], b[k]))))) {
      edits.push([i, b]);
    } else if (tail !== undefined && 'reply' in b) {
      edits.push([i, tail]);
    }
  }
  return edits;
}

// undefined means unchanged, a string identifies one turn and null indicates multiple turns or unknown scope.
type TurnBase = Saved<Turn> & { sessionId: string; dirty?: string | null };

export function createLocalDiff() {
  let revision = 0;
  const turns = new Map<string, TurnBase>();
  const lists = new Map<string, Saved<SessionSummary>>();
  function remember<T>(map: Map<string, T>, key: string, item: T, max: number) {
    map.delete(key);
    map.set(key, item);
    if (map.size > max) map.delete(map.keys().next().value!);
  }
  // Use the existing changed notification's turn scope. Keep one ID per baseline and compare all turns if several changed.
  function changed(sessionId?: string, turnId?: string) {
    for (const base of turns.values()) {
      if (sessionId && base.sessionId !== sessionId) continue;
      base.dirty = sessionId && turnId && (base.dirty === undefined || base.dirty === turnId) ? turnId : null;
    }
  }
  function matches(base: LocalBase | undefined, old: LocalBase | undefined, epoch: string, seq: number) {
    return base && old && base.changeEpoch === epoch && old.changeEpoch === epoch
      && base.changeSeq === old.changeSeq && old.changeSeq <= seq && base.revision === old.revision;
  }
  // Reuse transmitted copies for skipped rows to avoid rereading the DB for each response chunk when a large window exceeds the detail cache.
  function reuse(sessionId: string, known: LocalKnown, limit: unknown, epoch: string, seq: number) {
    const prior = turns.get(known.windowId + ':' + sessionId);
    if (!prior || prior.sessionId !== sessionId || prior.limit !== limit || prior.dirty === null
        || !matches(known.turns, prior, epoch, seq)) return;
    return (shown: Turn[]) => {
      if (shown.length !== prior.rows.length || shown.some((row, i) => row.id !== prior.rows[i].id)) return shown;
      return shown.map((row, i) => cleanTurn(prior, i, row) ? prior.rows[i] : row);
    };
  }
  const encode = (value: SessionState & Partial<Snapshot> & ChangeStamped, known: LocalKnown, limit: unknown) => {
    const { changeEpoch, changeSeq, session, sessions } = value;
    const win = known.windowId;
    if (!changeEpoch || changeSeq === undefined || typeof win !== 'string' || !win || win.length > 64
        || (session && (session.temporary || session.turns.length > TURN_DIFF_KNOWN_MAX))
        || (sessions && sessions.length > SNAPSHOT_KNOWN_SESSIONS_MAX)) return value;
    const stamp = { changeEpoch, changeSeq, revision: ++revision };
    const key = win + ':' + session?.id;
    const prior = turns.get(key), list = lists.get(win);
    const hit = (!session || (prior?.limit === limit && matches(known.turns, prior, changeEpoch, changeSeq)))
      && (!sessions || matches(known.sessions, list, changeEpoch, changeSeq));
    // Retain the arrays already cloned by sessionState and snapshot.
    const changedTurns = hit && session && prior ? compare(prior.rows, session.turns, prior) : undefined;
    const rows = hit && sessions && list ? compare(list.rows, sessions) : undefined;
    if (session) {
      // Replace only transmitted positions so a query just before notification cannot promote unsent rows to the next baseline.
      let saved = session.turns;
      if (prior && changedTurns && (!sessions || rows)) {
        saved = changedTurns.length ? prior.rows.slice() : prior.rows;
        for (const [i] of changedTurns) saved[i] = session.turns[i];
      }
      remember(turns, key, { ...stamp, limit, rows: saved, sessionId: session.id }, PANES_MAX * 2);
    }
    if (sessions) remember(lists, win, { ...stamp, limit, rows: sessions }, 4);
    const localDelta: LocalDelta<Turn, SessionSummary> = { revision };
    if ((session && !changedTurns) || (sessions && !rows)) return { ...value, localDelta };
    const out = { ...value, localDelta };
    if (changedTurns && session) {
      localDelta.turns = changedTurns;
      out.session = { ...session, turns: [] };
    }
    if (rows) {
      localDelta.sessions = rows as [number, SessionSummary][];
      out.sessions = [];
    }
    return out;
  };
  return { changed, encode, reuse };
}
