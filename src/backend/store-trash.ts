// Storage side of the trash and the archive: marks, packs and the one disk sync that must precede every deletion of an original.
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Session } from '../shared/contracts';
import { touchLive } from './live-copies';
import type { PackPlace, PackReader } from './pack-reader';
import type { SessionDb } from './store-native';
import { TemporaryWriteError } from './store-native-settings-calls';
import * as pack from './store-native-pack';

interface TrashState {
  trash: Map<string, Session>;
  removed: Set<string>;
  packs: PackReader;
  isTemporary(id: string): boolean;
  forget(id: string): void;
}

interface TrashReads {
  /** Read one conversation again after its rows came back. */
  load(id: string): Session | undefined;
  /** Whether startup can load the conversation without its turns. */
  loadsWithoutTurns(id: string): boolean;
  /** Drop the turns from memory. False when memory holds more than the stored rows. */
  release(session: Session): boolean;
}

export type TrashRow = pack.PackedRow;

export function createTrashStore(db: SessionDb, state: TrashState, directory: string, reads: TrashReads) {
  const file = join(directory, 'lair.sqlite');
  const { packs } = state;
  const takeBack = (id: string): Session | undefined => {
    const session = state.trash.get(id);
    state.trash.delete(id);
    state.removed.delete(id);
    return session;
  };

  async function putBlocks(id: string, path: string, against: 'restored' | 'unarchived'): Promise<void> {
    pack.startRestore(db, id);
    for (let seq = 1; pack.restoreBlock(db, id, path, seq); seq++) await setImmediate();
    const checked = await pack.verifyPack(path, id, file, against, []);
    if (!checked.ok) throw new Error(`restored rows differ: ${checked.reason}`);
    if (against === 'unarchived' && state.trash.has(id)) throw new Error(`deleted meanwhile: ${id}`); // The last step would drop the mark of the trash.
    pack.finishRestore(db, id);
    touchLive(id);
  }

  return {
    /** Conversations in the trash. A packed one has its head and guard only, or reads its turns from the pack, and must never be saved. */
    sessions: state.trash as ReadonlyMap<string, Session>,
    /** Every packed or marked conversation, whatever its state. */
    packed: (): TrashRow[] => pack.listPacked(db),
    rows: (): TrashRow[] => pack.listPacked(db).filter(row => row.state === 'trashed'),
    /** Commit the mark first. Nothing of the conversation is deleted here. */
    mark(session: Session, movedAt: number, deleteAt: number | null): void {
      if (state.isTemporary(session.id)) throw new TemporaryWriteError();
      if (!pack.markTrashed(db, session.id, movedAt, deleteAt)) throw new Error(`trash mark refused: ${session.id}`);
      state.trash.set(session.id, session);
      state.removed.add(session.id);
      touchLive(session.id);
    },
    /** Take back a conversation whose rows are still in the database, or one that was archived and is again. */
    unmark(id: string): Session | undefined {
      if (!state.trash.has(id) || !(pack.unmarkTrashed(db, id) || pack.archivedAgain(db, id))) return undefined;
      return takeBack(id);
    },
    writePack: (id: string, part: string, level: number, signal: AbortSignal) => pack.writePack(file, id, part, level, [signal]),
    verifyPack: (path: string, id: string, signal: AbortSignal) => pack.verifyPack(path, id, file, 'live', [signal]),
    /** Record the pack and delete the rows in one transaction. False when the conversation changed meanwhile. */
    commitPack(input: Omit<pack.PackCommit, 'state'>, guard: Session['delegations']): boolean {
      if (!pack.commitPack(db, { ...input, state: 'trashed' })) return false;
      const session = state.trash.get(input.sessionId);
      if (session) {
        const { turns: _turns, delegations: _delegations, ...head } = session;
        state.trash.set(session.id, { ...head, turns: [], ...(guard?.length ? { delegations: guard } : {}) } as Session);
      }
      state.forget(input.sessionId);
      return true;
    },
    /**
     * Put the rows of a pack back block by block and compare them with the pack. Only then drop the mark and read the conversation.
     * After a failure `packCleaned` deletes the rows that came back.
     */
    async restorePack(id: string, path: string): Promise<Session> {
      await putBlocks(id, path, 'restored');
      takeBack(id);
      state.forget(id);
      const session = reads.load(id);
      if (!session) throw new Error(`restored conversation is missing: ${id}`);
      return session;
    },
    /** Forget a conversation that was deleted for good. Late writes stay refused. */
    drop(id: string): void { state.trash.delete(id); },
    /** The originals are gone. Also deletes rows left by an interrupted restore. */
    packCleaned: (id: string) => pack.packCleaned(db, id),
    setDeleteAt: (days: number | null) => pack.setDeleteAt(db, days),
    delayDeletion: (until: number) => pack.delayDeletion(db, until),
    filesUsedElsewhere: (id: string, shas: string[], root: string | undefined) => pack.filesUsedElsewhere(db, id, shas, root),
    /** Give free pages back to the disk. Returns how many are left. */
    vacuumPages: (pages: number) => pack.vacuumPages(db, pages),
    /**
     * Resolve once every commit so far outlasts a power loss. Throws when that is not certain.
     * SQLite's own sync leaves commits in the drive cache on macOS. Node syncs with F_FULLFSYNC there, which empties that cache.
     * Open only the log: closing another handle to the database file would drop SQLite's locks.
     */
    async syncLog(): Promise<void> {
      const log = await open(join(directory, 'lair.sqlite-wal'), 'r+');
      try { await log.sync(); } finally { await log.close(); }
    },

    // ── Archive ──

    /** The pack of an archived conversation. Undefined for one in the trash. */
    archived: (id: string): PackPlace | undefined => state.trash.has(id) ? undefined : packs.place(id),
    /** Whether the turns are read from a pack, also while the conversation is in the trash. */
    readsPack: (id: string): boolean => packs.has(id),
    problem: (id: string) => packs.problem(id),
    prepare: (id: string): Promise<void> => packs.prepare(id),
    rootAvailable: (root: string): boolean => packs.rootAvailable(root),
    checkRoots: (): Promise<void> => packs.checkRoots(),
    canArchive: (id: string): boolean => !state.isTemporary(id) && !state.removed.has(id) && !packs.has(id) && reads.loadsWithoutTurns(id),
    markArchived: (id: string, at: number): boolean => pack.markArchived(db, id, at),
    unmarkArchived: (id: string): void => pack.unmarkArchived(db, id),
    /**
     * Record the pack and delete the large rows in one transaction, then read the turns from the pack.
     * False when the conversation changed meanwhile or memory holds something that is not stored. Nothing was deleted then.
     */
    commitArchive(input: Omit<pack.PackCommit, 'state'>, session: Session): boolean {
      if (state.removed.has(session.id) || !reads.loadsWithoutTurns(session.id) || !reads.release(session)) return false;
      if (!pack.commitPack(db, { ...input, state: 'archived' })) return false;
      packs.put({ sessionId: input.sessionId, state: 'archived', movedAt: input.tables.archivedAt ?? 0, deleteAt: null, location: input.location,
        sha256: input.sha256, bytes: input.bytes, tables: input.tables, cleanupPending: true });
      return true;
    },
    /** Put the large rows back. What stayed in the database wins. Until the last step every read still goes to the pack. */
    async restoreArchived(id: string, path: string): Promise<void> {
      await putBlocks(id, path, 'unarchived');
      packs.drop(id);
    },
    noteCheckpoints: (id: string, ids: readonly string[]): void => pack.noteCheckpoints(db, id, ids),
  };
}

export type TrashStore = ReturnType<typeof createTrashStore>;
