// The archive: conversations without activity for a long time keep their place in the list, but their turns move into a pack.
// They are read from it until the next message brings them back.
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Session } from '../shared/contracts';
import type { ArchivedState, ArchiveProblem } from '../shared/requests/archive';
import { wire, WireError } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { openRoot, rootAnswers } from './pack-root';
import { attachedOf, PACK_LEVEL, type Packing } from './packing';
import * as files from './trash-files';

/** zlib level that stores blocks as they are. */
const STORED = 0;

export interface ArchiveDeps {
  /** `trash.packing`: one queue for both. */
  packing: Packing;
  session(id: string): Session | undefined;
  /** Whether nothing uses or changes this conversation now. Asked before packing and once more right before the commit. */
  eligible(id: string): boolean;
  /** A conversation was archived or came back, or its problem changed. */
  changed(id: string): void;
}

export function createArchive(deps: ArchiveDeps) {
  const { packing } = deps;
  const { store, directory, skipped } = packing;
  const restoring = new Map<string, Promise<void>>();

  /** Mark, pack, commit. Returns whether the conversation is archived. */
  async function archiveOne(id: string, options: { root: string | null; compress: boolean }): Promise<boolean> {
    if (!packing.idle() || !store.canArchive(id) || !deps.eligible(id)) return false;
    const at = Date.now();
    if (!store.markArchived(id, at)) return false;
    try {
      await packing.pack({ id, kind: 'archive', root: options.root, level: options.compress ? PACK_LEVEL : STORED, commit(placed) {
        const session = deps.session(id);
        if (!session || !packing.idle() || !deps.eligible(id)) return false;
        const checkpoints = packing.checkpointsOf(session);
        return store.commitArchive({ ...placed, tables: { ...placed.tables, archivedAt: at, ...(checkpoints.length ? { checkpoints } : {}) } }, session);
      } });
    } catch (error) {
      // A failure after the commit only leaves originals behind. The next start deletes them.
      if (options.root === null || await rootAnswers(options.root)) skipped.add(id);
      logLine('backend', `archive: ${store.archived(id) ? 'originals kept' : 'conversation left in the database'}: ${error}`);
    } finally { store.unmarkArchived(id); }
    if (!store.archived(id)) return false;
    deps.changed(id);
    return true;
  }

  async function restoreNow(id: string): Promise<void> {
    if (!store.archived(id)) return;
    packing.refuseBusy();
    const row = packing.rowOf(id);
    if (!row?.location) return;
    const root = packing.rootOf(row);
    if (row.tables?.root !== undefined && !await rootAnswers(root.path)) {
      throw new WireError(wire('wireWork.archive.folderMissing', { folder: root.path }), undefined, 'archive-folder-missing');
    }
    const damaged = (file: string) => new WireError(wire('wireWork.archive.damaged', { file }), undefined, 'archive-damaged');
    const broken = await packing.damagedFile(row);
    if (broken !== undefined) throw damaged(broken);
    await files.restoreAttachments(directory, root, id, attachedOf(row));
    try { await store.restoreArchived(id, join(root.path, row.location)); }
    catch (error) {
      logLine('backend', `archive: conversation stays archived: ${error}`);
      await packing.clean(id).catch(reason => logLine('backend', `archive: cleanup left for the next start: ${reason}`));
      throw damaged(row.location);
    }
    deps.changed(id);
    // Keep the pack when the sync is not certain. The next start removes packs nobody refers to.
    void packing.exclusive(async () => { await store.syncLog(); await packing.dropPack(row); })
      .catch(error => logLine('backend', `archive: restored pack kept: ${error}`));
  }

  return {
    has: (id: string): boolean => store.archived(id) !== undefined,
    state(id: string): ArchivedState | undefined {
      const place = store.archived(id);
      const problem: ArchiveProblem | undefined = place && store.problem(id);
      return place && { at: place.at, ...(problem ? { problem } : {}) };
    },
    packed(id: string): { bytes: number; at: number } | undefined {
      const place = store.archived(id);
      return place && { bytes: place.bytes, at: place.at };
    },
    /** Load the turns before a view asks for them. Never throws: `state` has the problem afterwards. */
    async prepare(id: string): Promise<void> {
      if (!store.archived(id)) return;
      const before = store.problem(id);
      await store.prepare(id);
      if (store.problem(id) !== before) deps.changed(id);
    },
    /** Archive the candidates one at a time, asking for them again after each one. Returns false when a backup, closing the app or a missing folder stopped it before the end. */
    async run(candidates: () => string[], options: { root: string | null; compress: boolean }): Promise<boolean> {
      const { root } = options;
      const tried = new Set<string>();
      let count = 0;
      let finished = false;
      await packing.exclusive(async () => { if (packing.idle()) await packing.recover(); });
      while (packing.idle()) {
        const id = candidates().find(item => !tried.has(item) && !skipped.has(item));
        if (id === undefined) { finished = true; break; }
        tried.add(id);
        // The folder is never created here. Without it nothing is archived until it is back.
        if (root !== null) {
          if (!await rootAnswers(root)) { store.rootAvailable(root); break; }
          await packing.exclusive(() => packing.sweepChosen(root)).catch(error => logLine('backend', `archive: leftovers kept: ${error}`));
        }
        if (await packing.exclusive(() => archiveOne(id, options))) count++;
        await setImmediate();
      }
      if (count) await packing.exclusive(packing.giveBackPages);
      return finished;
    },
    /** Bring the conversation back into the database. The Session object stays the same. Does nothing when it is not archived. */
    restore(id: string): Promise<void> {
      const going = restoring.get(id);
      if (going) return going;
      // Someone is waiting. Whatever is being archived can be packed later.
      packing.abort('archive');
      const run = packing.exclusive(() => restoreNow(id)).finally(() => { restoring.delete(id); });
      restoring.set(id, run);
      return run;
    },
    /** Finish interrupted moves of the archive and the trash, once per start. */
    recover: (): Promise<void> => packing.exclusive(packing.recover).catch(error => logLine('backend', `archive: recovery failed: ${error}`)),
    openRoot: (folder: string): Promise<string> => openRoot(directory, folder),
    /** Whether the chosen folder can be reached. Also updates the problems of the conversations in it. */
    rootAvailable: (root: string): boolean => store.rootAvailable(root),
  };
}

export type Archive = ReturnType<typeof createArchive>;
