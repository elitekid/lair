// Moves conversations into packs and back. The trash and the archive share one instance, so only one of them works at a time.
// No original is deleted before the commit that replaces it outlasts a power loss.
import { rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Session } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { ownsRoot, packRoot, rootAnswers, type PackRoot } from './pack-root';
import { syncDirectory } from './save-commit';
import type { PackCommit } from './store-native-pack';
import type { TrashRow, TrashStore } from './store-trash';
import * as files from './trash-files';

/** zlib level of packs. On conversation text 6 is a sixth smaller than 1, and 9 saves nothing more. */
export const PACK_LEVEL = 6;
const DAY_MS = 24 * 60 * 60_000;
/** Days nothing expires after a backup was restored: the shortest keep time. */
const RESTORED_DAYS = 7;
/** Pages (64 KiB) given back per pass, in small steps with a pause between them so the app keeps answering. */
const VACUUM_PAGES = 2000;
const VACUUM_STEP = 32;
const VACUUM_PAUSE_MS = 50;

export interface PackingDeps {
  directory: string;
  store: TrashStore;
  /** Another job reads or replaces the whole history, or the app is closing. */
  busy(): boolean;
  /** A good copy of a pack file in an automatic backup. `location` is relative to `packs`. */
  goodCopy(location: string, sha256: string): Promise<string | null>;
  /** Checkpoints that must stay while the rows of this conversation are in a pack. */
  checkpointsOf(session: Session): string[];
}

/** A pack that was written, checked and put in place. Recording it is up to the caller, in the same synchronous turn. */
export type PlacedPack = Omit<PackCommit, 'state'>;
export interface PackJob {
  id: string;
  kind: 'trash' | 'archive';
  /** Chosen folder, or null for the data folder. */
  root: string | null;
  level: number;
  /** Record the pack and delete the rows. False leaves everything as it was. */
  commit(placed: PlacedPack): boolean;
}

export const attachedOf = (row: TrashRow): files.PackedFile[] => row.tables?.files ?? [];

export function createPacking(deps: PackingDeps) {
  const { store, directory } = deps;
  let queue: Promise<unknown> = Promise.resolve();
  let current: { id: string; kind: PackJob['kind']; abort: AbortController } | undefined;
  let holds = 0;
  let stopped = false;
  let recovered = false;
  /** Packing or cleaning that failed. Try again after a restart, not on every pass. */
  const skipped = new Set<string>();
  const sweptRoots = new Set<string>();

  const idle = (): boolean => !stopped && !holds && !deps.busy();
  const rootOf = (row: TrashRow): PackRoot => packRoot(directory, row.tables?.root);
  const rowOf = (id: string): TrashRow | undefined => store.packed().find(row => row.sessionId === id);
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  }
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

  /** Pack one conversation. Every step before the commit leaves the originals untouched. Returns whether the pack was recorded. */
  async function pack(job: PackJob): Promise<boolean> {
    const abort = new AbortController();
    const { signal } = abort;
    const { id } = job;
    current = { id, kind: job.kind, abort };
    try {
      const root = packRoot(directory, job.root);
      const chats = files.chatPacks(root);
      const part = join(chats, `${id}.part`);
      await files.preparePacks(root);
      await rm(part, { force: true });
      let target: string | undefined;
      let recorded = false;
      try {
        const written = await store.writePack(id, part, job.level, signal);
        await files.syncFile(part);
        // Hash before the check and again in place: damage at any point in between shows up as a difference.
        const sha256 = await files.hashOf(part);
        const checked = await store.verifyPack(part, id, signal);
        if (!checked.ok || checked.saveSeq !== written.saveSeq) throw new Error(`pack check failed: ${checked.ok ? 'changed' : checked.reason}`);
        const attached = await files.packAttachments(directory, root, id, signal);
        const { size } = await stat(part);
        const name = `${id}.${written.saveSeq}.pack`;
        signal.throwIfAborted();
        target = join(chats, name);
        await rename(part, target);
        await syncDirectory(chats);
        if (await files.hashOf(target) !== sha256) throw new Error(`pack differs: ${name}`);
        if (signal.aborted) return false;
        recorded = job.commit({
          sessionId: id, saveSeq: written.saveSeq, location: `chats/${name}`, sha256, bytes: size,
          tables: { ...written.tables, files: attached, ...(job.root === null ? {} : { root: job.root }) },
          files: [...new Set(attached.map(file => file.sha256))],
        });
      } finally {
        await rm(part, { force: true });
        if (target && !recorded) await rm(target, { force: true });
      }
      if (recorded) await clean(id);
      return recorded;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally { current = undefined; }
  }

  /** Delete the originals of a packed conversation. Its pack and files are read again first. */
  async function clean(id: string): Promise<void> {
    await store.syncLog();
    const row = rowOf(id);
    if (!row?.location || !row.cleanupPending) return;
    const root = rootOf(row);
    const attached = attachedOf(row);
    if (await files.hashOf(join(root.path, row.location)) !== row.sha256) throw new Error(`pack differs: ${row.location}`);
    for (const file of attached) if (!await intactFile(root, id, file)) throw new Error(`packed file differs: ${file.sha256}`);
    await files.removeOriginals(directory, id, attached);
    store.packCleaned(id);
  }

  /** Make sure this file is intact, taking a good copy from the original or an automatic backup when it is not. */
  async function intact(root: PackRoot, location: string, sha256: string, original?: () => Promise<string | undefined>): Promise<boolean> {
    if (await files.hashOf(join(root.path, location)).catch(() => '') === sha256) return true;
    const source = await original?.() ?? await deps.goodCopy(location, sha256);
    if (!source) return false;
    await files.repair(root, location, source, sha256);
    logLine('backend', `trash: replaced a damaged file with a good copy: ${location}`);
    return true;
  }
  const intactFile = (root: PackRoot, id: string, file: files.PackedFile): Promise<boolean> =>
    intact(root, files.fileLocation(file.sha256), file.sha256, () => files.originalOf(directory, id, file));

  /** The first damaged file of a pack that no good copy could replace. */
  async function damagedFile(row: TrashRow): Promise<string | undefined> {
    const root = rootOf(row);
    if (!row.location || !row.sha256) return '';
    if (!await intact(root, row.location, row.sha256)) return row.location;
    for (const file of attachedOf(row)) if (!await intactFile(root, row.sessionId, file)) return files.fileLocation(file.sha256);
    return undefined;
  }

  /** Delete a pack nobody refers to any more, and the attachments no other pack of that root uses. */
  async function dropPack(row: TrashRow): Promise<void> {
    const root = rootOf(row);
    if (row.tables?.root === undefined) return dropFiles(root, row);
    // The rows are gone already. A drive that is not there must not turn that into a failure.
    if (await rootAnswers(root.path) && await ownsRoot(directory, root)) await dropFiles(root, row).catch(error => logLine('backend', `archive: pack kept: ${error}`));
    else logLine('backend', `archive: files left in a folder that is missing or belongs to another data folder: ${join(root.path, row.location ?? '')}`);
  }

  async function dropFiles(root: PackRoot, row: TrashRow): Promise<void> {
    const shas = [...new Set(attachedOf(row).map(file => file.sha256))];
    const shared = new Set(store.filesUsedElsewhere(row.sessionId, shas, row.tables?.root));
    if (row.location) await rm(join(root.path, row.location), { force: true });
    await files.removeStored(root, shas.filter(sha => !shared.has(sha)));
  }

  /** Delete what interrupted work left in one root. */
  async function sweepRoot(chosen: string | undefined): Promise<void> {
    const root = packRoot(directory, chosen);
    const all = store.packed();
    const rows = new Map(all.map(row => [row.sessionId.toLowerCase(), row]));
    const used = new Set(all.flatMap(row => row.location && row.tables?.root === chosen ? attachedOf(row).map(file => file.sha256) : []));
    // A conversation that is still unpacked keeps its unrecorded pack. The next packing checks and replaces it.
    await files.sweepPacks(root, (id, name) => {
      const row = rows.get(id);
      return !!row && (!row.location || (row.tables?.root === chosen && row.location === `chats/${name}`));
    }, sha => used.has(sha));
  }

  /** The same for a chosen folder, once per start. A folder that is missing or belongs to another data folder is left alone. */
  async function sweepChosen(root: string): Promise<void> {
    if (sweptRoots.has(root) || !await rootAnswers(root) || !await ownsRoot(directory, packRoot(directory, root))) return;
    sweptRoots.add(root);
    await sweepRoot(root);
  }

  /** Once per start: finish interrupted work and delete leftovers. */
  async function recover(): Promise<void> {
    if (recovered) return;
    const restored = await files.wasRestored(directory);
    if (restored) store.delayDeletion(Date.now() + RESTORED_DAYS * DAY_MS);
    // Archiving that did not reach its commit changed nothing. The conversation is a normal one.
    for (const row of store.packed()) if (row.state === 'archived' && !row.location) store.unmarkArchived(row.sessionId);
    await store.syncLog();
    if (restored) await files.clearRestored(directory);
    await store.checkRoots();
    await sweepRoot(undefined);
    const rows = store.packed();
    for (const root of new Set(rows.flatMap(row => row.tables?.root ?? []))) {
      await sweepChosen(root).catch(error => logLine('backend', `archive: leftovers kept: ${error}`));
    }
    for (const row of rows) {
      if (!row.location || !row.cleanupPending) continue;
      await clean(row.sessionId).catch(error => { skipped.add(row.sessionId); logLine('backend', `trash: originals kept: ${error}`); });
    }
    recovered = true;
  }

  return {
    directory, store, skipped, idle, exclusive, refuseBusy, giveBackPages, rowOf, rootOf, pack, clean, damagedFile, dropPack, recover, sweepChosen,
    checkpointsOf: deps.checkpointsOf,
    /** Stop packing this conversation, or whatever this side is packing when no id is given. */
    abort(kind: PackJob['kind'], id?: string): void {
      if (current?.kind === kind && (id === undefined || current.id === id)) current.abort.abort();
    },
    /** Stop packing and wait for the current step. Nothing starts until the returned function is called. */
    async pause(): Promise<() => void> {
      holds++;
      current?.abort.abort();
      await settled();
      let released = false;
      return () => { if (!released) { released = true; holds--; } };
    },
    async stop(): Promise<void> {
      stopped = true;
      current?.abort.abort();
      await settled();
    },
    /** Closing was refused, so work goes on. */
    resume(): void { stopped = false; },
  };
}

export type Packing = ReturnType<typeof createPacking>;
