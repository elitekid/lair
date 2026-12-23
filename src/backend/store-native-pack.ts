import { storeNative, type SessionDb, type StoreResult } from './store-native';
import { cancellable, checked, decoded } from './store-native-backup';
import type { Delegation } from '../shared/contracts';
import type { PackedFile } from './trash-files';

type Signals = (AbortSignal | undefined)[];
type Stop = { cancel(): void };
interface Rows extends StoreResult { rows: string[]; decision: number }

interface Native {
  spWriteAsync(flag: Stop, dbPath: string, sessionId: string, partPath: string, level: number): Promise<StoreResult>;
  spVerifyAsync(flag: Stop, packPath: string, sessionId: string, dbPath: string, mode: number): Promise<StoreResult>;
  spCommit(db: SessionDb, args: string[]): Rows;
  spRestoreStart(db: SessionDb, args: string[]): Rows;
  spRestoreBlock(db: SessionDb, args: string[], seq: number): Rows;
  spRestoreFinish(db: SessionDb, args: string[]): Rows;
  spList(db: SessionDb): Rows;
  spMark(db: SessionDb, args: string[]): Rows;
  spUnmark(db: SessionDb, args: string[]): Rows;
  spCleaned(db: SessionDb, args: string[]): Rows;
  spDeleteAt(db: SessionDb, args: string[]): Rows;
  spDelayDeletion(db: SessionDb, args: string[]): Rows;
  spFilesUsed(db: SessionDb, args: string[]): Rows;
  spVacuum(db: SessionDb, pages: number): StoreResult;
  spMarkArchived(db: SessionDb, args: string[]): Rows;
  spUnmarkArchived(db: SessionDb, args: string[]): Rows;
  spArchivedAgain(db: SessionDb, args: string[]): Rows;
  spNoteCheckpoints(db: SessionDb, args: string[]): Rows;
  spScratchOpen(id: string, values: string): SessionDb;
  spPackIndex(path: string, id: string): StoreResult;
  spScratchPut(db: SessionDb, path: string, id: string, seq: number): StoreResult;
  spScratchPosition(db: SessionDb, id: string, turn: string): StoreResult;
}

export type PackTables = Record<'turns' | 'turn_details' | 'delegations' | 'delegation_texts' | 'delegation_tasks' | 'session_compactions',
  { rows: number; sha256: string; columns: string[] }>;
/**
 * What `packed_sessions.tables` holds: the packed rows, the attachments, and what cleanup still needs to know.
 * `archivedAt` marks a conversation that was archived, also while it is in the trash: its delegations and compactions are still in the database.
 * Without `root` the pack is in the data folder.
 */
export type PackContents = PackTables & { files?: PackedFile[]; guard?: Delegation[]; checkpoints?: string[]; archivedAt?: number; root?: string };
export interface PackInfo { saveSeq: number; tables: PackTables }
export type PackVerification = ({ ok: true } & PackInfo) | ({ ok: false; reason: string } & Partial<PackInfo>);
export interface PackCommit {
  saveSeq: number;
  tables: PackContents;
  sessionId: string;
  location: string;
  sha256: string;
  bytes: number;
  files: readonly string[];
  /** The mark this pack was made for. The commit is refused when the conversation has another one by now. */
  state: PackedRow['state'];
}

export interface PackedRow {
  sessionId: string;
  state: 'archived' | 'trashed';
  movedAt: number;
  deleteAt: number | null;
  location: string | null;
  sha256: string | null;
  bytes: number | null;
  tables: PackContents | null;
  cleanupPending: boolean;
}

export async function writePack(dbPath: string, sessionId: string, partPath: string, level: number, signals: Signals): Promise<PackInfo> {
  return decoded(await cancellable(signals, flag => storeNative<Native>().spWriteAsync(flag, dbPath, sessionId, partPath, level)));
}

const VERIFY_MODE = { live: 1, restored: 2, unarchived: 3 } as const;

/** Compare a pack with the rows in the database: as they were packed (`live`), as they came back (`restored`), or without those that never left (`unarchived`). */
export async function verifyPack(packPath: string, sessionId: string, dbPath: string, against: keyof typeof VERIFY_MODE, signals: Signals): Promise<PackVerification> {
  return decoded(await cancellable(signals, flag => storeNative<Native>().spVerifyAsync(flag, packPath, sessionId, dbPath, VERIFY_MODE[against])));
}

function decision(result: Rows): boolean {
  checked(result);
  return result.decision === 1;
}

export function commitPack(db: SessionDb, input: PackCommit): boolean {
  return decision(storeNative<Native>().spCommit(db, [
    input.sessionId, String(input.saveSeq), input.location, input.sha256, String(input.bytes),
    JSON.stringify(input.tables), JSON.stringify(input.files), input.state,
  ]));
}

/** Begin putting rows back. Until `finishRestore`, the pack stays the only valid copy. */
export function startRestore(db: SessionDb, sessionId: string): void {
  checked(storeNative<Native>().spRestoreStart(db, [sessionId]));
}

/** Put block `seq` back in its own transaction. False when there is no such block. */
export function restoreBlock(db: SessionDb, sessionId: string, packPath: string, seq: number): boolean {
  return decision(storeNative<Native>().spRestoreBlock(db, [sessionId, packPath], seq));
}

export function finishRestore(db: SessionDb, sessionId: string): void {
  checked(storeNative<Native>().spRestoreFinish(db, [sessionId]));
}

export function listPacked(db: SessionDb): PackedRow[] {
  const result = storeNative<Native>().spList(db);
  checked(result);
  return result.rows.map(row => JSON.parse(row) as PackedRow);
}

export function markTrashed(db: SessionDb, id: string, movedAt: number, deleteAt: number | null): boolean {
  return decision(storeNative<Native>().spMark(db, [id, String(movedAt), String(deleteAt ?? '')]));
}

export function unmarkTrashed(db: SessionDb, id: string): boolean {
  return decision(storeNative<Native>().spUnmark(db, [id]));
}

export function markArchived(db: SessionDb, id: string, at: number): boolean {
  return decision(storeNative<Native>().spMarkArchived(db, [id, String(at)]));
}

/** Drop the mark of a conversation that was not packed after all. */
export function unmarkArchived(db: SessionDb, id: string): void {
  checked(storeNative<Native>().spUnmarkArchived(db, [id]));
}

/** Out of the trash and back to the archive. False when it was not archived before. */
export function archivedAgain(db: SessionDb, id: string): boolean {
  return decision(storeNative<Native>().spArchivedAgain(db, [id]));
}

export function noteCheckpoints(db: SessionDb, id: string, ids: readonly string[]): void {
  checked(storeNative<Native>().spNoteCheckpoints(db, [id, JSON.stringify(ids)]));
}

/** Block number, table and the range of rows in table order. */
export type PackBlock = [seq: number, table: keyof PackTables, first: number, last: number];

export function packIndex(path: string, id: string): PackBlock[] {
  return decoded(storeNative<Native>().spPackIndex(path, id));
}

/** Tables in memory for reading one archived conversation. `rules` is the text the records database was opened with. */
export function openScratch(id: string, rules: string): SessionDb {
  const native = storeNative<Native>();
  const db = native.spScratchOpen(id, rules);
  try { checked(native.storeOpenResult(db)); }
  catch (error) { native.storeClose(db); throw error; }
  return db;
}

export function closeScratch(db: SessionDb): void { storeNative<Native>().storeClose(db); }

export function scratchBlock(db: SessionDb, path: string, id: string, seq: number): void {
  checked(storeNative<Native>().spScratchPut(db, path, id, seq));
}

export function scratchPosition(db: SessionDb, id: string, turnId: string): number {
  return checked(storeNative<Native>().spScratchPosition(db, id, turnId)).value;
}

export function packCleaned(db: SessionDb, id: string): void {
  checked(storeNative<Native>().spCleaned(db, [id]));
}

export function setDeleteAt(db: SessionDb, days: number | null): void {
  checked(storeNative<Native>().spDeleteAt(db, [String(days ?? '')]));
}

/** Nothing in the trash expires before `until`. */
export function delayDeletion(db: SessionDb, until: number): void {
  checked(storeNative<Native>().spDelayDeletion(db, [String(until)]));
}

/** Files that packs of other conversations in the same root use. */
export function filesUsedElsewhere(db: SessionDb, id: string, shas: readonly string[], root: string | undefined): string[] {
  const result = storeNative<Native>().spFilesUsed(db, [id, JSON.stringify(shas), root ?? '']);
  checked(result);
  return result.rows;
}

export function vacuumPages(db: SessionDb, pages: number): number {
  return checked(storeNative<Native>().spVacuum(db, pages)).value;
}
