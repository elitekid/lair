// Reads archived conversations from their packs. An opened one gets tables in memory with the same columns as the records database, filled
// block by block, so the usual reads work on them. Handles are only valid until the caller returns: they can be closed between two events.
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { ArchiveProblem } from '../shared/requests/archive';
import { PANES_MAX } from '../shared/session-run';
import { wire, WireError } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { packRoot, rootAnswers, rootAvailable } from './pack-root';
import type { SessionDb } from './store-native';
import * as pack from './store-native-pack';

/** Work done at a time while a conversation is prepared for a view. */
const SLICE_MS = 10;
/** A damaged pack is not unpacked again on every access. */
const RETRY_MS = 5_000;

export interface PackPlace { path: string; location: string; root: string | undefined; at: number; bytes: number }

interface Opened {
  db: SessionDb;
  blocks: pack.PackBlock[];
  loaded: Set<number>;
  turns: number;
  details: number;
  /** All turns and the details of the last one are loaded. */
  ready: boolean;
}

/** The pack of an archived conversation cannot be read now. */
export class PackUnreadable extends WireError {
  constructor(readonly problem: ArchiveProblem, place: PackPlace) {
    super(problem === 'folder-missing' ? wire('wireWork.archive.folderMissing', { folder: place.root ?? '' }) : wire('wireWork.archive.damaged', { file: place.location }),
      undefined, problem === 'folder-missing' ? 'archive-folder-missing' : 'archive-damaged');
  }
}

export function createPackReader(directory: string, rules: string) {
  const places = new Map<string, PackPlace>();
  /** Least recently used first. */
  const opened = new Map<string, Opened>();
  const missingRoots = new Set<string>();
  const damaged = new Map<string, number>();
  let indexing: { id: string; entry: Opened } | undefined;
  let trimTimer: NodeJS.Timeout | undefined;

  function noteRoot(root: string, here: boolean): boolean {
    if (here) missingRoots.delete(root);
    else missingRoots.add(root);
    return here;
  }

  function failed(id: string, error: unknown): PackUnreadable {
    if (error instanceof PackUnreadable) return error;
    const place = places.get(id)!;
    if (place.root !== undefined && !noteRoot(place.root, rootAvailable(place.root))) return new PackUnreadable('folder-missing', place);
    if (!damaged.has(id)) logLine('backend', `archive: pack cannot be read: ${place.location}: ${error}`);
    damaged.set(id, performance.now());
    return new PackUnreadable('damaged', place);
  }

  function openPack(id: string, place: PackPlace): Opened {
    if (place.root !== undefined && !noteRoot(place.root, rootAvailable(place.root))) throw new PackUnreadable('folder-missing', place);
    const blocks = pack.packIndex(place.path, id);
    const rows = (table: string) => blocks.reduce((count, [, name, , last]) => name === table ? Math.max(count, last + 1) : count, 0);
    return { db: pack.openScratch(id, rules), blocks, loaded: new Set(), turns: rows('turns'), details: rows('turn_details'), ready: false };
  }

  function release(id: string): void {
    const entry = opened.get(id);
    if (!entry) return;
    opened.delete(id);
    pack.closeScratch(entry.db);
  }

  function trim(): void {
    trimTimer = undefined;
    for (const id of opened.keys()) {
      if (opened.size <= PANES_MAX) return;
      release(id);
    }
  }

  function entryOf(id: string): Opened {
    const entry = opened.get(id) ?? openPack(id, places.get(id)!);
    opened.delete(id);
    opened.set(id, entry);
    // Not now: the caller can still use the handle of another conversation.
    if (opened.size > PANES_MAX) trimTimer ??= setTimeout(trim, 0).unref();
    return entry;
  }

  function put(id: string, entry: Opened, block: pack.PackBlock): void {
    pack.scratchBlock(entry.db, places.get(id)!.path, id, block[0]);
    entry.loaded.add(block[0]);
  }

  function load(id: string, entry: Opened, wanted: (block: pack.PackBlock) => boolean): void {
    for (const block of entry.blocks) if (!entry.loaded.has(block[0]) && wanted(block)) put(id, entry, block);
  }

  /** What a conversation needs before its turns can be shown. */
  const first = (entry: Opened) => ([, table, , last]: pack.PackBlock): boolean => table === 'turns' || (table === 'turn_details' && last === entry.details - 1);

  function readyEntry(id: string): Opened {
    const at = damaged.get(id);
    if (at !== undefined && !opened.get(id)?.ready && performance.now() - at < RETRY_MS) throw new PackUnreadable('damaged', places.get(id)!);
    const entry = entryOf(id);
    if (!entry.ready) {
      load(id, entry, first(entry));
      entry.ready = true;
      damaged.delete(id);
    }
    return entry;
  }

  function reading<T>(id: string, work: () => T): T {
    try { return work(); }
    catch (error) { throw failed(id, error); }
  }

  function closeIndexing(): void {
    if (indexing) pack.closeScratch(indexing.entry.db);
    indexing = undefined;
  }

  function indexEntry(id: string): Opened {
    if (indexing?.id !== id) {
      closeIndexing();
      indexing = { id, entry: openPack(id, places.get(id)!) };
    }
    return indexing!.entry;
  }

  function drop(id: string): void {
    release(id);
    if (indexing?.id === id) closeIndexing();
    places.delete(id);
    damaged.delete(id);
  }

  return {
    /** Whether the turns of this conversation are in a pack and read from it, also while it is in the trash. */
    has: (id: string): boolean => places.has(id),
    place: (id: string): PackPlace | undefined => places.get(id),
    /** Take note of a packed row. Rows of conversations that were never archived are ignored. */
    put(row: pack.PackedRow): void {
      const at = row.tables?.archivedAt;
      if (!row.location || at === undefined) return;
      const root = row.tables?.root;
      const bytes = (row.tables?.files ?? []).reduce((sum, file) => sum + file.bytes, row.bytes ?? 0);
      places.set(row.sessionId, { path: join(packRoot(directory, root).path, row.location), location: row.location, root, at, bytes });
    },
    /** The rows are back in the database, or gone for good. */
    drop,
    /** Close the tables in memory. The next read opens the pack again. */
    release,
    /** All turns. The details of older ones are missing until `details` asks for them. */
    turns: (id: string): SessionDb => reading(id, () => readyEntry(id).db),
    /** All turns with the details at these positions. */
    details: (id: string, positions: readonly number[]): SessionDb => reading(id, () => {
      const entry = readyEntry(id);
      // Turn positions have no gaps, so with one detail row per turn the row number is the position.
      const known = entry.details === entry.turns;
      load(id, entry, ([, table, from, to]) => table === 'turn_details' && (!known || positions.some(at => at >= from && at <= to)));
      return entry.db;
    }),
    table: (id: string, name: 'delegation_texts' | 'delegation_tasks'): SessionDb => reading(id, () => {
      const entry = entryOf(id);
      load(id, entry, ([, table]) => table === name);
      return entry.db;
    }),
    /** For the search index: the turns around this position only, apart from what views have open. */
    slice: (id: string, position: number): SessionDb => reading(id, () => {
      const entry = indexEntry(id);
      const block = entry.blocks.find(([, table, from, to]) => table === 'turns' && position >= from && position <= to);
      if (!block && position !== entry.turns) throw new Error(`no turn at ${position}`);
      if (block && !entry.loaded.has(block[0])) put(id, entry, block);
      return entry.db;
    }),
    sliceTasks: (id: string): SessionDb => reading(id, () => {
      const entry = indexEntry(id);
      load(id, entry, ([, table]) => table === 'delegation_tasks');
      return entry.db;
    }),
    sliceDone: closeIndexing,
    /** Load the turns in small steps before a view needs them. Never throws: a problem is reported through `problem`. */
    async prepare(id: string): Promise<void> {
      const place = places.get(id);
      if (!place) return;
      try {
        // Asynchronous reads first, so a sleeping disk wakes up without holding up the app.
        if (place.root !== undefined && !noteRoot(place.root, await rootAnswers(place.root))) return;
        const file = await open(place.path, 'r');
        try { await file.read(Buffer.alloc(1), 0, 1, 0); } finally { await file.close(); }
        for (let started = performance.now(); places.get(id) === place;) {
          const entry = entryOf(id);
          const wanted = first(entry);
          const block = entry.ready ? undefined : entry.blocks.find(item => !entry.loaded.has(item[0]) && wanted(item));
          if (!block) {
            entry.ready = true;
            damaged.delete(id);
            return;
          }
          put(id, entry, block);
          if (performance.now() - started < SLICE_MS) continue;
          await setImmediate();
          started = performance.now();
        }
      } catch (error) { if (places.get(id) === place) failed(id, error); }
    },
    /** What the last attempt to reach the pack found. */
    problem(id: string): ArchiveProblem | undefined {
      const place = places.get(id);
      if (!place) return undefined;
      if (place.root !== undefined && missingRoots.has(place.root)) return 'folder-missing';
      return damaged.has(id) ? 'damaged' : undefined;
    },
    failed,
    /** Check a chosen folder again and remember the answer for `problem`. */
    rootAvailable: (root: string): boolean => noteRoot(root, rootAvailable(root)),
    async checkRoots(): Promise<void> {
      for (const root of new Set([...places.values()].flatMap(place => place.root ?? []))) noteRoot(root, await rootAnswers(root));
    },
    close(): void {
      clearTimeout(trimTimer);
      trimTimer = undefined;
      closeIndexing();
      for (const id of [...opened.keys()]) release(id);
      places.clear();
    },
  };
}
export type PackReader = ReturnType<typeof createPackReader>;
