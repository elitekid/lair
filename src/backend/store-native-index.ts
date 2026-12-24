import { rmSync } from 'node:fs';
import type { Turn } from '../shared/contracts';
import type { PackReader } from './pack-reader';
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

/** Bytes of found turns that stay in memory, so searching again does not read and parse them again. */
const FOUND_BYTES = 16 * 1024 * 1024;

/**
 * Reads of the records database that fill the index (native/checkpoints/store_index.pruv). The turns of an archived conversation come from its
 * pack, one block at a time, and a pack that cannot be read throws PackUnreadable.
 */
export function contentRows(db: SessionDb, packs: PackReader) {
  const native = storeNative<IndexNative>();
  let compared: { edition: number; stamp: string; stale: Set<string> } | undefined;
  /** Turns that searches found, by position. Least recently used first. They only change with the save number of the conversation. */
  const found = new Map<string, { seq: number; bytes: number; turns: Map<number, Turn> }>();
  let foundBytes = 0;

  function forget(session: string): void {
    foundBytes -= found.get(session)?.bytes ?? 0;
    found.delete(session);
  }

  /** Reads turns into the entry. False when one of them needs the full recovery reader. */
  function read(session: string, positions: number[], entry: { bytes: number; turns: Map<number, Turn> }): boolean {
    const packed = packs.has(session);
    try {
      let source = db;
      if (packed) for (const position of positions) source = packs.slice(session, position);
      const { data, ends } = checked(native.sxRecords(source, session, JSON.stringify(positions)));
      if (ends.length !== positions.length) return false;
      ends.forEach((end, i) => entry.turns.set(positions[i], JSON.parse(data.toString('utf8', i ? ends[i - 1] : 0, end)) as Turn));
      entry.bytes += data.length;
      return true;
    } finally { if (packed) packs.sliceDone(); }
  }

  return {
    /** Conversations whose rows in the index are missing or old. `edition` changes with every write to the index. Read only. */
    stale(path: string, edition: number): ReadonlySet<string> {
      const stamp = checked(native.sxStamp(db)).cells[0];
      if (compared?.edition !== edition || compared.stamp !== stamp) compared = { edition, stamp, stale: new Set(checked(native.sxStale(db, path)).cells) };
      return compared.stale;
    },
    /** The turns at these positions in turn order, of a conversation stored with this save number. Read only. Empty when one of them needs the full recovery reader. */
    records(session: string, seq: number, positions: number[]): Turn[] {
      const kept = found.get(session);
      const entry = kept?.seq === seq ? kept : { seq, bytes: 0, turns: new Map<number, Turn>() };
      forget(session);
      const sorted = [...positions].sort((a, b) => a - b);
      const missing = sorted.filter(position => !entry.turns.has(position));
      if (missing.length && !read(session, missing, entry)) return [];
      found.set(session, entry);
      foundBytes += entry.bytes;
      for (const oldest of found.keys()) {
        if (foundBytes <= FOUND_BYTES) break;
        forget(oldest);
      }
      return sorted.map(position => entry.turns.get(position)!);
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
