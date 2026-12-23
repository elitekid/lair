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
}

export type PackTables = Record<'turns' | 'turn_details' | 'delegations' | 'delegation_texts' | 'delegation_tasks' | 'session_compactions',
  { rows: number; sha256: string; columns: string[] }>;
/** What `packed_sessions.tables` holds: the packed rows, the attachments, and what cleanup still needs to know. */
export type PackContents = PackTables & { files?: PackedFile[]; guard?: Delegation[]; checkpoints?: string[] };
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

/** Compare a pack with the rows in the database: as they were packed (`live`) or as they came back (`restored`). */
export async function verifyPack(packPath: string, sessionId: string, dbPath: string, against: 'live' | 'restored', signals: Signals): Promise<PackVerification> {
  return decoded(await cancellable(signals, flag => storeNative<Native>().spVerifyAsync(flag, packPath, sessionId, dbPath, against === 'live' ? 1 : 2)));
}

function decision(result: Rows): boolean {
  checked(result);
  return result.decision === 1;
}

export function commitPack(db: SessionDb, input: PackCommit): boolean {
  return decision(storeNative<Native>().spCommit(db, [
    input.sessionId, String(input.saveSeq), input.location, input.sha256, String(input.bytes),
    JSON.stringify(input.tables), JSON.stringify(input.files),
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

export function filesUsedElsewhere(db: SessionDb, id: string, shas: readonly string[]): string[] {
  const result = storeNative<Native>().spFilesUsed(db, [id, JSON.stringify(shas)]);
  checked(result);
  return result.rows;
}

export function vacuumPages(db: SessionDb, pages: number): number {
  return checked(storeNative<Native>().spVacuum(db, pages)).value;
}
