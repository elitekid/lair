// Storage side of the trash: marks, packs and the one disk sync that must precede every deletion of an original.
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { Session } from '../shared/contracts';
import type { SessionDb } from './store-native';
import { TemporaryWriteError } from './store-native-settings-calls';
import * as pack from './store-native-pack';

interface TrashState {
  trash: Map<string, Session>;
  removed: Set<string>;
  isTemporary(id: string): boolean;
  forget(id: string): void;
}

export type TrashRow = pack.PackedRow;

export function createTrashStore(db: SessionDb, state: TrashState, directory: string, load: (id: string) => Session | undefined) {
  const file = join(directory, 'lair.sqlite');
  return {
    /** Conversations in the trash. A packed one has its head and guard only and must never be saved. */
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
    },
    /** Take back a conversation whose rows are still in the database. */
    unmark(id: string): Session | undefined {
      const session = state.trash.get(id);
      if (!session || !pack.unmarkTrashed(db, id)) return undefined;
      state.trash.delete(id);
      state.removed.delete(id);
      return session;
    },
    writePack: (id: string, part: string, level: number, signal: AbortSignal) => pack.writePack(file, id, part, level, [signal]),
    verifyPack: (path: string, id: string, signal: AbortSignal) => pack.verifyPack(path, id, file, 'live', [signal]),
    /** Record the pack and delete the rows in one transaction. False when the conversation changed meanwhile. */
    commitPack(input: pack.PackCommit, guard: Session['delegations']): boolean {
      if (!pack.commitPack(db, input)) return false;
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
      pack.startRestore(db, id);
      for (let seq = 1; pack.restoreBlock(db, id, path, seq); seq++) await setImmediate();
      const checked = await pack.verifyPack(path, id, file, 'restored', []);
      if (!checked.ok) throw new Error(`restored rows differ: ${checked.reason}`);
      pack.finishRestore(db, id);
      state.trash.delete(id);
      state.removed.delete(id);
      state.forget(id);
      const session = load(id);
      if (!session) throw new Error(`restored conversation is missing: ${id}`);
      return session;
    },
    /** Forget a conversation that was deleted for good. Late writes stay refused. */
    drop(id: string): void { state.trash.delete(id); },
    /** The originals are gone. Also deletes rows left by an interrupted restore. */
    packCleaned: (id: string) => pack.packCleaned(db, id),
    setDeleteAt: (days: number | null) => pack.setDeleteAt(db, days),
    delayDeletion: (until: number) => pack.delayDeletion(db, until),
    filesUsedElsewhere: (id: string, shas: string[]) => pack.filesUsedElsewhere(db, id, shas),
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
  };
}

export type TrashStore = ReturnType<typeof createTrashStore>;
