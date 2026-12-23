import { AsyncLocalStorage } from 'node:async_hooks';
import type { Session } from '../../shared/contracts';
import { SESSION_EDIT_KINDS, type ChangeScope, type SessionEditResult } from '../../shared/change-stamp';
import { wire, wireOf, WireError } from '../../shared/i18n/wire';

interface Edits {
  notify?: () => void;
  moved?: Set<string>;
  destination?: string | null;
  deletion?: {
    targets: Set<string>;
    removed: Map<string, string[]>;
    release?: () => void;
    finish?: () => void;
  };
  children?: Map<string, Session[]>;
}

// Prevent cleanup continuing after save from inheriting deferred indexing or notifications.
const edits = new AsyncLocalStorage<{ current?: Edits }>();

export const currentEdits = () => edits.getStore()?.current;

/** Batch only global list changes. Notify individual sessions and other scopes immediately. */
export function batchSessionChanges(notify: (id?: string, scope?: ChangeScope) => void): typeof notify {
  return (id, scope) => {
    const batch = !id && !scope && edits.getStore()?.current;
    if (batch) batch.notify = notify;
    else notify(id, scope);
  };
}

export function childrenByParent(sessions: Iterable<Session>): Map<string, Session[]> {
  const batch = edits.getStore()?.current;
  if (batch?.children) return batch.children;
  const index = new Map<string, Session[]>();
  for (const session of sessions) {
    if (!session.parent || session.temporary) continue;
    const id = session.parent.sessionId;
    const children = index.get(id);
    if (children) children.push(session);
    else index.set(id, [session]);
  }
  if (batch) batch.children = index;
  return index;
}

/** Serialize UI requests of the same kind. Apply the usual input, ownership and save checks to each item. */
export async function runSessionEdits(items: unknown, apply: (item: unknown) => Promise<unknown>): Promise<SessionEditResult> {
  if (!Array.isArray(items) || !items.length || !SESSION_EDIT_KINDS.includes(items[0]?.kind)
    || items.some(item => item?.kind !== items[0].kind)) throw new WireError(wire('wireWork.request.invalid'));
  const batch: Edits = {};
  if (items[0].kind === 'delete-session') {
    batch.deletion = { targets: new Set(items.map(item => item.sessionId)), removed: new Map() };
  } else if (items[0].kind === 'move-session-folder' || items[0].kind === 'set-session-project') {
    batch.moved = new Set();
  }
  const scope: { current?: Edits } = { current: batch };
  const ids: string[] = [];
  try {
    return await edits.run(scope, async () => {
      for (const item of items) {
        try { await apply(item); }
        catch (error) {
          if (!ids.length) throw error;
          return { ids, failure: { message: error instanceof Error ? error.message : String(error), i18n: wireOf(error) } };
        }
        ids.push(item.sessionId);
      }
      return { ids };
    });
  } finally {
    delete scope.current;
    try { batch.deletion?.finish?.(); }
    finally {
      batch.deletion?.release?.();
      batch.notify?.();
    }
  }
}
