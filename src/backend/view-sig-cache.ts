/**
 * Element fingerprint cache for conversation state queries (session-state).
 *
 * In-memory requests, delegations and compactions mutate in place, so object identity would miss changes.
 * Stamp entries with a revision incremented on each change notification.
 * The service notifies after every mutation. Fingerprints computed during an asynchronous gap before notification
 * are recomputed when the next notification advances the revision.
 * During finalization service.ts mutates a request then awaits before notifying at the end. Reads in that gap could reuse stale fingerprints.
 * Always recompute running turns and the last turn in a query without reading or populating the cache.
 * Streaming events in engine-contract.ts TURN_ONLY_ENGINE_EVENTS affect only that turn in the view. Advance only its revision and retain other fingerprints.
 */

export type SigFn = (kind: 'turn' | 'delegation' | 'compaction', id: string, item: unknown, compute: (item: unknown) => string, last?: boolean) => string;

type Entry = { stamp: string; sig: string };
export interface ViewSigScope {
  sig: SigFn;
  knownTurn(turn: { id: string; status: string }, last: boolean, known: string): boolean;
  finish(): void;
}
type Record_ = { rev: number; turnRevs: Map<string, number>; scopes: Map<string, Map<string, Entry>> };

const SESSIONS_MAX = 32;
const SCOPES_MAX = 4;

export function createViewSigCache() {
  let all = 0;
  const sessions = new Map<string, Record_>();

  /** Get or create a conversation record and move it to the LRU tail. Called only for deltas. */
  const touch = (sessionId: string): Record_ => {
    const found = sessions.get(sessionId) ?? { rev: 0, turnRevs: new Map(), scopes: new Map() };
    sessions.delete(sessionId);
    sessions.set(sessionId, found);
    while (sessions.size > SESSIONS_MAX) sessions.delete(sessions.keys().next().value as string);
    return found;
  };

  return {
    changed(sessionId?: string, turnId?: string): void {
      if (!sessionId) { all += 1; for (const each of sessions.values()) each.turnRevs.clear(); return; }
      const record = sessions.get(sessionId);
      if (!record) return;
      if (turnId) record.turnRevs.set(turnId, (record.turnRevs.get(turnId) ?? 0) + 1);
      else { record.rev += 1; record.turnRevs.clear(); } // Including rev in stamps prevents old matches after clearing turnRevs.
    },
    scope(sessionId: string, scopeKey: string): ViewSigScope {
      const record = touch(sessionId);
      const previous = record.scopes.get(scopeKey) ?? new Map<string, Entry>();
      record.scopes.delete(scopeKey);
      record.scopes.set(scopeKey, previous);
      while (record.scopes.size > SCOPES_MAX) record.scopes.delete(record.scopes.keys().next().value as string);
      const used = new Map<string, Entry>();
      const turnStamp = (id: string) => `${all}.${record.rev}.${record.turnRevs.get(id) ?? 0}`;
      const keyOf = (kind: string, id: string) => `${kind}\u0000${id}`;
      const canReuse = (item: unknown, last?: boolean) =>
        !last && (item as { status?: unknown } | null)?.status !== 'running';
      const sig: SigFn = (kind, id, item, compute, last) => {
        if (kind === 'turn' && !canReuse(item, last)) return compute(item);
        if (kind === 'delegation') {
          const live = item as { status?: unknown; progress?: unknown; pendingApproval?: unknown } | null;
          if (live && (live.status === 'running' || 'progress' in live || 'pendingApproval' in live)) return compute(item);
        }
        const stamp = kind === 'turn' ? turnStamp(id) : `${all}.${record.rev}`;
        const key = keyOf(kind, id);
        const saved = previous.get(key);
        const entry = saved && saved.stamp === stamp ? saved : { stamp, sig: compute(item) };
        used.set(key, entry);
        return entry.sig;
      };
      return {
        sig,
        knownTurn(turn, last, known) {
          if (!canReuse(turn, last)) return false;
          const key = keyOf('turn', turn.id);
          const saved = previous.get(key);
          if (!saved || saved.sig !== known || saved.stamp !== turnStamp(turn.id)) return false;
          used.set(key, saved);
          return true;
        },
        finish: () => {
          if (record.scopes.get(scopeKey) !== previous) return;
          if (used.size > 0) { record.scopes.set(scopeKey, used); return; }
          record.scopes.delete(scopeKey);
          if (record.scopes.size === 0 && sessions.get(sessionId) === record) sessions.delete(sessionId);
        },
      };
    },
  };
}
