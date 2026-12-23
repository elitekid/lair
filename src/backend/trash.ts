// The trash: a deleted conversation is only marked first, packed later, and deleted for good by the user or when its time is up.
// No original is deleted before the commit that replaces it outlasts a power loss.
import { rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Delegation, Session } from '../shared/contracts';
import type { TrashItem } from '../shared/requests/trash';
import { wire, WireError } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { syncDirectory } from './save-commit';
import type { TrashRow, TrashStore } from './store-trash';
import { guardOf } from './trash-guard';
import * as files from './trash-files';

/** Undoing right after a deletion must not have to read a pack back. */
const PACK_AFTER_MS = 10 * 60_000;
/** zlib level of packs. On conversation text 6 is a sixth smaller than 1, and 9 saves nothing more. */
const PACK_LEVEL = 6;
const DAY_MS = 24 * 60 * 60_000;
/** Days nothing expires after a backup was restored: the shortest keep time. */
const RESTORED_DAYS = 7;
/** Pages (64 KiB) given back per pass, in small steps with a pause between them so the app keeps answering. */
const VACUUM_PAGES = 2000;
const VACUUM_STEP = 32;
const VACUUM_PAUSE_MS = 50;

export interface TrashDeps {
  directory: string;
  store: TrashStore;
  /** Days before a conversation is deleted for good, or null to keep it. */
  keepDays(): number | null;
  /** Another job reads or replaces the whole history, or the app is closing. */
  busy(): boolean;
  /** Delete every remaining row of the conversation in one transaction. */
  removeRows(session: Session): void;
  /** Clean up what else belonged to the conversation. Runs after the deletion outlasts a power loss. */
  purged(session: Session): Promise<void>;
  /** A good copy of a pack file in an automatic backup. `location` is relative to `packs`. */
  goodCopy(location: string, sha256: string): Promise<string | null>;
  /** Checkpoints that must stay while the rows of this conversation are in a pack. */
  checkpointsOf(session: Session): string[];
  changed(): void;
}

const attachedOf = (row: TrashRow): files.PackedFile[] => row.tables?.files ?? [];

export function createTrash(deps: TrashDeps) {
  const { store, directory } = deps;
  const chats = files.chatPacks(directory);
  /** Packing or cleaning that failed. Try again after a restart, not every ten minutes. */
  const skipped = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  let packing: { id: string; abort: AbortController } | undefined;
  let holds = 0;
  let stopped = false;
  let swept = false;

  const idle = (): boolean => !stopped && !holds && !deps.busy();
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  }
  const rowOf = (id: string): TrashRow | undefined => store.rows().find(row => row.sessionId === id);
  /** Wait until nothing is queued, including work queued meanwhile. */
  async function settled(): Promise<void> {
    for (let last: Promise<unknown> | undefined; last !== queue;) { last = queue; await last; }
  }
  async function giveBackPages(): Promise<void> {
    let before = Infinity;
    for (let given = 0; given < VACUUM_PAGES && idle(); given += VACUUM_STEP) {
      const free = store.vacuumPages(VACUUM_STEP);
      if (!free || free >= before) return;
      before = free;
      await sleep(VACUUM_PAUSE_MS);
    }
  }
  const refuseBusy = (): void => { if (!idle()) throw new WireError(wire('wireWork.trash.busy')); };

  /** Pack one conversation. Every step before the commit leaves the originals untouched. */
  async function pack(id: string, signal: AbortSignal): Promise<void> {
    const part = join(chats, `${id}.part`);
    await files.preparePacks(directory);
    await rm(part, { force: true });
    let target: string | undefined;
    let recorded = false;
    try {
      const written = await store.writePack(id, part, PACK_LEVEL, signal);
      await files.syncFile(part);
      const checked = await store.verifyPack(part, id, signal);
      if (!checked.ok || checked.saveSeq !== written.saveSeq) throw new Error(`pack check failed: ${checked.ok ? 'changed' : checked.reason}`);
      const attached = await files.packAttachments(directory, id, signal);
      const sha256 = await files.hashOf(part);
      const { size } = await stat(part);
      const name = `${id}.${written.saveSeq}.pack`;
      signal.throwIfAborted();
      target = join(chats, name);
      await rename(part, target);
      await syncDirectory(chats);
      const session = store.sessions.get(id);
      if (!session || signal.aborted) return;
      const guard = guardOf(session);
      const checkpoints = deps.checkpointsOf(session);
      recorded = store.commitPack({
        sessionId: id, saveSeq: written.saveSeq, location: `chats/${name}`, sha256, bytes: size,
        tables: { ...written.tables, files: attached, ...(guard.length ? { guard } : {}), ...(checkpoints.length ? { checkpoints } : {}) },
        files: [...new Set(attached.map(file => file.sha256))],
      }, guard as Delegation[]);
    } finally {
      await rm(part, { force: true });
      if (target && !recorded) await rm(target, { force: true });
    }
    if (recorded) await clean(id);
  }

  /** Delete the originals of a packed conversation. Its pack and files are read again first. */
  async function clean(id: string): Promise<void> {
    await store.syncLog();
    const row = rowOf(id);
    if (!row?.location || !row.cleanupPending) return;
    const attached = attachedOf(row);
    if (await files.hashOf(join(files.packsFolder(directory), row.location)) !== row.sha256) throw new Error(`pack differs: ${row.location}`);
    for (const file of attached) if (!await intactFile(id, file)) throw new Error(`packed file differs: ${file.sha256}`);
    await files.removeOriginals(directory, id, attached);
    store.packCleaned(id);
  }

  /** Make sure this file is intact, taking a good copy from the original or an automatic backup when it is not. */
  async function intact(location: string, sha256: string, original?: () => Promise<string | undefined>): Promise<boolean> {
    const path = join(files.packsFolder(directory), location);
    if (await files.hashOf(path).catch(() => '') === sha256) return true;
    const source = await original?.() ?? await deps.goodCopy(location, sha256);
    if (!source) return false;
    await files.repair(directory, location, source, sha256);
    logLine('backend', `trash: replaced a damaged file with a good copy: ${location}`);
    return true;
  }
  const intactFile = (id: string, file: files.PackedFile): Promise<boolean> =>
    intact(files.fileLocation(file.sha256), file.sha256, () => files.originalOf(directory, id, file));

  async function dropPack(row: TrashRow): Promise<void> {
    const shas = [...new Set(attachedOf(row).map(file => file.sha256))];
    const shared = new Set(store.filesUsedElsewhere(row.sessionId, shas));
    if (row.location) await rm(join(files.packsFolder(directory), row.location), { force: true });
    await files.removeStored(directory, shas.filter(sha => !shared.has(sha)));
  }

  async function restorePacked(id: string): Promise<Session> {
    refuseBusy();
    const row = rowOf(id);
    if (!row) throw new WireError(wire('wireWork.undo.expired'));
    if (!row.location || !row.sha256) {
      const session = store.unmark(id);
      if (!session) throw new WireError(wire('wireWork.undo.expired'));
      return session;
    }
    const attached = attachedOf(row);
    if (!await intact(row.location, row.sha256)) throw new WireError(wire('wireWork.trash.damaged', { file: row.location }));
    for (const file of attached) if (!await intactFile(id, file)) throw new WireError(wire('wireWork.trash.damaged', { file: files.fileLocation(file.sha256) }));
    await files.restoreAttachments(directory, id, attached);
    let session: Session;
    try { session = await store.restorePack(id, join(files.packsFolder(directory), row.location)); }
    catch (error) {
      logLine('backend', `trash: conversation stays packed: ${error}`);
      await clean(id).catch(reason => logLine('backend', `trash: cleanup left for the next start: ${reason}`));
      throw new WireError(wire('wireWork.trash.damaged', { file: row.location }));
    }
    // Keep the pack when the sync is not certain. The next start removes packs nobody refers to.
    void exclusive(async () => { await store.syncLog(); await dropPack(row); })
      .catch(error => logLine('backend', `trash: restored pack kept: ${error}`));
    return session;
  }

  /** Delete for good. The files go only after the deletion of the rows outlasts a power loss. */
  async function purgeNow(ids: readonly string[]): Promise<void> {
    const removed: Array<{ row: TrashRow; session: Session }> = [];
    for (const row of store.rows()) {
      const session = ids.includes(row.sessionId) ? store.sessions.get(row.sessionId) : undefined;
      if (!session) continue;
      deps.removeRows(session);
      store.drop(session.id);
      removed.push({ row, session });
    }
    if (!removed.length) return;
    deps.changed();
    try { await store.syncLog(); }
    catch (error) { logLine('backend', `trash: files of ${removed.length} deleted conversations kept: ${error}`); return; }
    for (const { row, session } of removed) {
      await dropPack(row);
      await files.removeAttachments(directory, session.id);
      await deps.purged(session);
    }
  }

  /** Once per start: finish interrupted work and delete leftovers. */
  async function recover(): Promise<void> {
    const restored = await files.wasRestored(directory);
    if (restored) store.delayDeletion(Date.now() + RESTORED_DAYS * DAY_MS);
    await store.syncLog();
    if (restored) await files.clearRestored(directory);
    const rows = new Map(store.packed().map(row => [row.sessionId.toLowerCase(), row]));
    const used = new Set([...rows.values()].flatMap(row => row.location ? attachedOf(row).map(file => file.sha256) : []));
    // A conversation that is still unpacked keeps its unrecorded pack. The next packing checks and replaces it.
    await files.sweepPacks(directory, (id, name) => { const row = rows.get(id); return !!row && (!row.location || row.location === `chats/${name}`); }, sha => used.has(sha));
    for (const row of rows.values()) {
      if (!row.location || !row.cleanupPending) continue;
      await clean(row.sessionId).catch(error => { skipped.add(row.sessionId); logLine('backend', `trash: originals kept: ${error}`); });
    }
  }

  async function tick(): Promise<void> {
    if (!idle()) return;
    if (!swept) { await recover(); swept = true; }
    const now = Date.now();
    const expired = store.rows().filter(row => row.deleteAt !== null && row.deleteAt <= now).map(row => row.sessionId);
    if (expired.length && idle()) await purgeNow(expired);
    const next = store.rows().find(row => !row.location && now - row.movedAt >= PACK_AFTER_MS && !skipped.has(row.sessionId));
    if (next && idle()) {
      const abort = new AbortController();
      packing = { id: next.sessionId, abort };
      try { await pack(next.sessionId, abort.signal); }
      catch (error) {
        if (!abort.signal.aborted) { skipped.add(next.sessionId); logLine('backend', `trash: conversation left unpacked: ${error}`); }
      } finally { packing = undefined; }
    }
    await giveBackPages();
  }

  return {
    /** Conversations in the trash. Every cleanup must treat them like live ones. */
    sessions: store.sessions,
    move(session: Session): void {
      const days = deps.keepDays();
      const now = Date.now();
      store.mark(session, now, days === null ? null : now + days * DAY_MS);
    },
    /** Take the conversation back. One that was not packed yet returns at once, even while it is being packed. */
    async restore(id: string): Promise<Session> {
      if (packing?.id === id) packing.abort.abort();
      return store.unmark(id) ?? exclusive(() => restorePacked(id));
    },
    purge(ids: readonly string[]): Promise<void> {
      if (packing && ids.includes(packing.id)) packing.abort.abort();
      const done = exclusive(async () => { refuseBusy(); await purgeNow(ids); });
      // The chats are gone by then, so the answer does not wait for the file to shrink.
      void exclusive(giveBackPages).catch(error => logLine('backend', `trash: free pages kept: ${error}`));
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
    /** Stop packing and wait for the current step. Nothing starts until the returned function is called. */
    async pause(): Promise<() => void> {
      holds++;
      packing?.abort.abort();
      await settled();
      let released = false;
      return () => { if (!released) { released = true; holds--; } };
    },
    async stop(): Promise<void> {
      stopped = true;
      packing?.abort.abort();
      await settled();
    },
    /** Closing was refused, so work goes on. */
    resume(): void { stopped = false; },
  };
}

export type Trash = ReturnType<typeof createTrash>;
