// The trash: a deleted conversation is only marked first, packed later, and deleted for good by the user or when its time is up.
import { join } from 'node:path';
import type { Delegation, Session } from '../shared/contracts';
import type { TrashItem } from '../shared/requests/trash';
import { wire, WireError } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { attachedOf, createPacking, PACK_LEVEL, type PackingDeps } from './packing';
import type { TrashRow } from './store-trash';
import { guardOf } from './trash-guard';
import { delegationsOf } from './live-copies';
import * as files from './trash-files';

/** Undoing right after a deletion must not have to read a pack back. */
const PACK_AFTER_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface TrashDeps extends PackingDeps {
  /** Days before a conversation is deleted for good, or null to keep it. */
  keepDays(): number | null;
  /** Delete every remaining row of the conversation in one transaction. */
  removeRows(session: Session): void;
  /** Clean up what else belonged to the conversation. Runs after the deletion outlasts a power loss. */
  purged(sessionId: string, delegations: Delegation[]): Promise<void>;
  changed(): void;
}

export function createTrash(deps: TrashDeps) {
  const { store, directory } = deps;
  const packing = createPacking(deps);
  const { exclusive, idle, skipped } = packing;

  async function restorePacked(id: string): Promise<Session> {
    packing.refuseBusy();
    const row = packing.rowOf(id);
    if (row?.state !== 'trashed') throw new WireError(wire('wireWork.undo.expired'));
    if (!row.location || !row.sha256) {
      const session = store.unmark(id);
      if (!session) throw new WireError(wire('wireWork.undo.expired'));
      return session;
    }
    const damaged = await packing.damagedFile(row);
    if (damaged !== undefined) throw new WireError(wire('wireWork.trash.damaged', { file: damaged }));
    const root = packing.rootOf(row);
    await files.restoreAttachments(directory, root, id, attachedOf(row));
    let session: Session;
    try { session = await store.restorePack(id, join(root.path, row.location)); }
    catch (error) {
      logLine('backend', `trash: conversation stays packed: ${error}`);
      await packing.clean(id).catch(reason => logLine('backend', `trash: cleanup left for the next start: ${reason}`));
      throw new WireError(wire('wireWork.trash.damaged', { file: row.location }));
    }
    // Keep the pack when the sync is not certain. The next start removes packs nobody refers to.
    void exclusive(async () => { await store.syncLog(); await packing.dropPack(row); })
      .catch(error => logLine('backend', `trash: restored pack kept: ${error}`));
    return session;
  }

  /** Delete for good. The files go only after the deletion of the rows outlasts a power loss. */
  async function purgeNow(ids: readonly string[]): Promise<void> {
    const removed: Array<{ row: TrashRow; delegations: Delegation[] }> = [];
    for (const row of store.rows()) {
      const session = ids.includes(row.sessionId) ? store.sessions.get(row.sessionId) : undefined;
      if (!session) continue;
      const delegations = structuredClone(delegationsOf(session) ?? []);
      deps.removeRows(session);
      store.drop(session.id);
      removed.push({ row, delegations });
    }
    if (!removed.length) return;
    deps.changed();
    try { await store.syncLog(); }
    catch (error) { logLine('backend', `trash: files of ${removed.length} deleted conversations kept: ${error}`); return; }
    for (const { row, delegations } of removed) {
      await packing.dropPack(row);
      await files.removeAttachments(directory, row.sessionId);
      await deps.purged(row.sessionId, delegations);
    }
  }

  async function packNext(id: string): Promise<void> {
    try {
      await packing.pack({ id, kind: 'trash', root: null, level: PACK_LEVEL, commit(placed) {
        const session = store.sessions.get(id);
        if (!session) return false;
        const guard = guardOf(session);
        const checkpoints = packing.checkpointsOf(session);
        return store.commitPack({ ...placed, tables: { ...placed.tables, ...(guard.length ? { guard } : {}), ...(checkpoints.length ? { checkpoints } : {}) } }, guard);
      } });
    } catch (error) {
      skipped.add(id);
      logLine('backend', `trash: conversation left unpacked: ${error}`);
    }
  }

  async function tick(): Promise<void> {
    if (!idle()) return;
    await packing.recover();
    const now = Date.now();
    const expired = store.rows().filter(row => row.deleteAt !== null && row.deleteAt <= now).map(row => row.sessionId);
    if (expired.length && idle()) await purgeNow(expired);
    const next = store.rows().find(row => !row.location && now - row.movedAt >= PACK_AFTER_MS && !skipped.has(row.sessionId));
    if (next && idle()) await packNext(next.sessionId);
    await packing.giveBackPages();
  }

  return {
    /** Shared with the archive. Pausing or stopping either side holds both. */
    packing,
    /** Conversations in the trash. Every cleanup must treat them like live ones. */
    sessions: store.sessions,
    move(session: Session): void {
      const days = deps.keepDays();
      const now = Date.now();
      packing.abort('archive', session.id);
      store.mark(session, now, days === null ? null : now + days * DAY_MS);
    },
    /** Take the conversation back. One that was not packed yet returns at once, even while it is being packed, and so does an archived one. */
    async restore(id: string): Promise<Session> {
      packing.abort('trash', id);
      const session = store.unmark(id);
      if (session) return session;
      packing.abort('archive'); // Someone is waiting. Archiving goes on later.
      return exclusive(() => restorePacked(id));
    },
    purge(ids: readonly string[]): Promise<void> {
      for (const id of ids) packing.abort('trash', id);
      packing.abort('archive');
      const done = exclusive(async () => { packing.refuseBusy(); await purgeNow(ids); });
      // The chats are gone by then, so the answer does not wait for the file to shrink.
      void exclusive(packing.giveBackPages).catch(error => logLine('backend', `trash: free pages kept: ${error}`));
      return done;
    },
    list(): TrashItem[] {
      return store.rows().flatMap(row => {
        const session = store.sessions.get(row.sessionId);
        if (!session) return [];
        const bytes = row.location ? attachedOf(row).reduce((sum, file) => sum + file.bytes, row.bytes ?? 0) : undefined;
        return [{ id: row.sessionId, title: session.title, movedAt: row.movedAt, deleteAt: row.deleteAt, ...(bytes === undefined ? {} : { bytes }) }];
      }).sort((a, b) => b.movedAt - a.movedAt);
    },
    keepChanged(): void { store.setDeleteAt(deps.keepDays()); },
    tick: (): Promise<void> => exclusive(tick).catch(error => logLine('backend', `trash: pass failed: ${error}`)),
    pause: packing.pause,
    stop: packing.stop,
    resume: packing.resume,
  };
}

export type Trash = ReturnType<typeof createTrash>;
