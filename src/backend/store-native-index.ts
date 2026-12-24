import { rmSync } from 'node:fs';
import type { Turn } from '../shared/contracts';
import type { PackPlace, PackReader } from './pack-reader';
import { sqliteError, storeNative, type SessionDb, type StoreResult } from './store-native';
import { readDelegationTasks } from './store-native-load';

interface Rows { code: number; value: number; message: string; cells: string[] }
interface IndexNative {
  sxOpen(path: string): SessionDb;
  sxIndexed(db: SessionDb): Rows;
  sxPrints(db: SessionDb, session: string): Rows;
  sxPut(db: SessionDb, args: string): StoreResult;
  sxFinish(db: SessionDb, args: string): StoreResult;
  sxRemove(db: SessionDb, session: string): StoreResult;
  sxStamp(db: SessionDb): Rows;
  sxStale(db: SessionDb, path: string): Rows;
  sxMatch(db: SessionDb, expression: string, range: string): Rows & { bits: Buffer };
  sxBatch(db: SessionDb, ids: string, bits: Buffer): Rows;
  sxPositions(db: SessionDb, session: string, ids: string): Rows;
  sxRecords(db: SessionDb, session: string, positions: string): { code: number; value: number; message: string; data: Buffer; ends: number[] };
  sxOrigins(db: SessionDb): Rows;
  sxFileCount(db: SessionDb, args: string): Rows;
  sxFiles(db: SessionDb, args: string): Rows;
  sxFileSessions(db: SessionDb, skip: string): Rows;
  sxCopies(db: SessionDb, skip: string): Rows;
  sxSeqs(db: SessionDb): Rows;
  sxTurns(db: SessionDb, session: string, range: string): Rows;
  sxDelegations(db: SessionDb, session: string): Rows;
}

/** One file of a turn. `item` is the file list entry without the conversation title. */
export interface IndexFile {
  at: string; kind: string; changed: 0 | 1; fileKind: string; needle: string;
  /** "conversation/turn" this turn was copied from. */
  origin: string;
  /** Attachment id when the file is a copy in the app folder. */
  copy: string;
  item: string;
}
export interface IndexDoc { key: string; turn: string; print: string; text: string; files: IndexFile[] }
/** `skip` conversations and copies of `hidden` turns are left out. An empty source, kind or words matches everything. */
export interface FileQuery { skip: string[]; hidden: string[]; source: string; kind: string; words: string }

const SCHEMA_CODE = 4;

function checked<T extends { code: number; value: number; message: string }>(result: T): T {
  if (result.code !== 0) throw sqliteError(result);
  return result;
}

function rowsOf(cells: string[], width: number): string[][] {
  const rows: string[][] = [];
  for (let at = 0; at < cells.length; at += width) rows.push(cells.slice(at, at + width));
  return rows;
}

/** Archived conversations whose found turns stay in memory. More than the 50 a search lists, so searching again does not open their packs again. */
const FOUND_MAX = 64;

/**
 * Reads of the records database that fill the index (native/checkpoints/store_index.pruv). The turns of an archived conversation come from its
 * pack, one block at a time, and a pack that cannot be read throws PackUnreadable.
 */
export function contentRows(db: SessionDb, packs: PackReader) {
  const native = storeNative<IndexNative>();
  let compared: { edition: number; stamp: string; stale: Set<string> } | undefined;
  /** Turns of archived conversations that searches found, by position. Least recently used first. They only change with the place of the pack. */
  const found = new Map<string, { place: PackPlace; turns: Map<number, Turn> }>();

  function foundIn(session: string, place: PackPlace): Map<number, Turn> {
    let entry = found.get(session);
    if (entry?.place !== place) entry = { place, turns: new Map() };
    found.delete(session);
    found.set(session, entry);
    if (found.size > FOUND_MAX) found.delete(found.keys().next().value!);
    return entry.turns;
  }

  function read(source: SessionDb, session: string, positions: number[]): Turn[] {
    const { data, ends } = checked(native.sxRecords(source, session, JSON.stringify(positions)));
    return ends.map((end, i) => JSON.parse(data.toString('utf8', i ? ends[i - 1] : 0, end)) as Turn);
  }

  return {
    /** Conversations whose rows in the index are missing or old. `edition` changes with every write to the index. Read only. */
    stale(path: string, edition: number): ReadonlySet<string> {
      const stamp = checked(native.sxStamp(db)).cells[0];
      if (compared?.edition !== edition || compared.stamp !== stamp) compared = { edition, stamp, stale: new Set(checked(native.sxStale(db, path)).cells) };
      return compared.stale;
    },
    /** The turns at these positions in turn order. Read only. Fewer when one of them needs the full recovery reader. */
    records(session: string, positions: number[]): Turn[] {
      const place = packs.place(session);
      if (!place) return read(db, session, positions);
      const turns = foundIn(session, place);
      const sorted = [...positions].sort((a, b) => a - b);
      const missing = sorted.filter(position => !turns.has(position));
      if (missing.length) {
        try {
          let source = db;
          for (const position of missing) source = packs.slice(session, position);
          const records = read(source, session, missing);
          if (records.length !== missing.length) return [];
          missing.forEach((position, i) => turns.set(position, records[i]));
        } finally { packs.sliceDone(); }
      }
      return sorted.map(position => turns.get(position)!);
    },
    /** Save number of every stored conversation. It changes with each write to its turns, delegations or summaries, not to its title or read mark. */
    seqs: () => new Map(JSON.parse(checked(native.sxSeqs(db)).cells[0]) as Array<[string, number]>),
    /** Position, id and record of the turns from a position on, up to about this many bytes. */
    turns: (session: string, from: number, bytes: number) => rowsOf(checked(native.sxTurns(packs.has(session) ? packs.slice(session, from) : db, session,
      JSON.stringify([from, bytes]))).cells, 3),
    /** Id and full instruction of the delegations. The last read of a conversation. */
    delegations: (session: string) => {
      const rows = rowsOf(checked(native.sxDelegations(db, session)).cells, 2);
      if (!packs.has(session)) return rows;
      // Of an archived conversation only the long instructions are in the pack. They follow the preview, as in the query.
      const tasks = readDelegationTasks(packs.sliceTasks(session), session);
      packs.sliceDone();
      return rows.map(([id, text]) => [id, text + (tasks.get(id) ?? '')]);
    },
  };
}
export type ContentRows = ReturnType<typeof contentRows>;

function tryOpen(path: string): { db: SessionDb; code: number; message: string } {
  const native = storeNative<IndexNative>();
  const db = native.sxOpen(path);
  const { code, message } = native.storeOpenResult(db);
  if (code !== 0) native.storeClose(db);
  return { db, code, message };
}

/** Open index.sqlite. A damaged file or another format is deleted and started again. */
export function openIndex(path: string) {
  const native = storeNative<IndexNative>();
  let opened = tryOpen(path);
  if (opened.code !== 0) {
    if (opened.code !== SCHEMA_CODE) console.warn('Lair search index rebuilt', opened.message);
    for (const end of ['', '-wal', '-shm']) rmSync(path + end, { force: true });
    opened = tryOpen(path);
    if (opened.code !== 0) throw new Error(opened.message);
  }
  const { db } = opened;
  return {
    indexed: () => new Map(JSON.parse(checked(native.sxIndexed(db)).cells[0]) as Array<[string, number]>),
    prints: (session: string) => new Map(JSON.parse(checked(native.sxPrints(db, session)).cells[0]) as Array<[string, string]>),
    put: (session: string, docs: IndexDoc[]) => { checked(native.sxPut(db, JSON.stringify({ session, docs }))); },
    finish: (session: string, seq: number, keys: string[]) => { checked(native.sxFinish(db, JSON.stringify({ session, seq, keys }))); },
    remove: (session: string) => { checked(native.sxRemove(db, session)); },
    match: (expression: string, range: [string, string]) => checked(native.sxMatch(db, expression, JSON.stringify(range))),
    batch: (ids: string[], bits: Buffer) => checked(native.sxBatch(db, JSON.stringify(ids), bits)).cells,
    positions: (session: string, ids: string[]) => checked(native.sxPositions(db, session, JSON.stringify(ids))).cells,
    origins: () => rowsOf(checked(native.sxOrigins(db)).cells, 2).map(([origin, kept]) => ({ origin, kept: kept === '1' })),
    fileCount: (query: FileQuery) => {
      const [listed, matched] = checked(native.sxFileCount(db, JSON.stringify(query))).cells.map(Number);
      return { listed, matched };
    },
    files: (query: FileQuery, limit: number, offset: number) => rowsOf(checked(native.sxFiles(db, JSON.stringify({ ...query, limit, offset }))).cells, 2)
      .map(([sessionId, item]) => ({ sessionId, item })),
    fileSessions: (skip: string[]) => rowsOf(checked(native.sxFileSessions(db, JSON.stringify(skip))).cells, 3)
      .map(([sessionId, count, lastAt]) => ({ sessionId, count: Number(count), lastAt })),
    copies: (skip: string[]) => rowsOf(checked(native.sxCopies(db, JSON.stringify(skip))).cells, 2),
    close: () => { native.storeClose(db); },
  };
}
export type IndexFileStore = ReturnType<typeof openIndex>;
