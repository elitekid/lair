import { closeSync, openSync, statSync, statfsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { WireError, wire } from '../shared/i18n/wire';
import { compactCandidatePath, discardCompactCandidate } from './store-compact';
import { storeNative, sqliteError, type SessionDb, type StoreResult } from './store-native';

interface Stop { cancel(): void }

/** One step of an archive job (archive_job.pruv). */
export interface ArchiveStep { kind: number; error: string; read: number; total: number; count: number; counts: string }
/** Opaque native job states. */
interface ArchiveImport { readonly __archiveImport: unique symbol }
interface ArchiveDelete { readonly __archiveDelete: unique symbol }

interface BkLane { readonly __bkLane: unique symbol }
interface BkIdentity { devHi: number; devLo: number; inoHi: number; inoLo: number }
interface BkTask {
  source: string; target: string; path: string; archive: string; outcomes: boolean;
  previous: string; recorded: boolean; expected: string;
}
interface BkWalk {
  data: string; root: string; names: string[]; archive: string; upgrade: boolean;
  settled: string[]; previous: string; expected: { path: string; sha256: string }[];
}
interface BkReply extends StoreResult {
  why: { call: string; at: string }; id: BkIdentity;
  files: { path: string; size: number; sha256: string }[]; folders: string[]; later: string[]; recovered: string[]; tasks: BkTask[];
}

interface Native {
  PruvCancel: new () => Stop;
  bkCopyFile(flag: Stop, source: string, target: string, stream: boolean): Promise<BkReply>;
  bkCloneFile(flag: Stop, source: string, target: string): Promise<BkReply>;
  bkMatchingFile(flag: Stop, root: string, path: string, expected: string): Promise<BkReply>;
  bkWalk(flag: Stop, request: BkWalk): Promise<BkReply>;
  bkLane(failure: Stop): Promise<BkLane>;
  bkBatch(lane: BkLane, flag: Stop, tasks: BkTask[], dirs: string[]): Promise<BkReply>;
  bkSyncDirectory(path: string): Promise<BkReply>;
  bkCreateFolder(parent: string, base: string): Promise<BkReply>;
  bkIdentity(folder: string): Promise<BkReply>;
  bkRemoveAborted(folder: string, parent: string, original: BkIdentity): Promise<BkReply>;
  bkReadManifest(path: string, limit: number): Promise<BkReply>;
  bkStageManifest(folder: string, text: string): Promise<BkReply>;
  bkPublishManifest(folder: string): Promise<BkReply>;
  sbVerifyFilesAsync(flag: Stop, args: string): Promise<StoreResult>;
  sbVerified(integrity: string, matches: boolean): boolean;
  sbArchiveNewer(version: number): boolean;
  sbUpgradeNeeded(version: number, target: number): boolean;
  sbFlushDue(count: number, bytes: number, elapsed: number): boolean;
  sbArchiveSpace(free: number, need: number): boolean;
  sbInstallLock(path: string): SessionDb;
  sbHealth(db: SessionDb): StoreResult;
  sbCompactNeeded(db: SessionDb, before: number, threshold: number): StoreResult;
  sbCompact(db: SessionDb, path: string): StoreResult;
  sbSnapshotAsync(flag: Stop, src: string, dest: string): Promise<StoreResult>;
  sbBackupArchiveAsync(src: string, dest: string): Promise<StoreResult>;
  sbCheckArchiveAsync(path: string, readOnly: boolean): Promise<StoreResult>;
  sbInspectAsync(flag: Stop, path: string, backup: boolean, expected: string): Promise<StoreResult>;
  sbSourceAsync(flag: Stop, path: string): Promise<StoreResult>;
  sbIntegrityAsync(flag: Stop, path: string): Promise<StoreResult>;
  sbArchiveState(path: string): StoreResult;
  sbSources(path: string, args: string): StoreResult;
  sbConversations(path: string, args: string): StoreResult;
  sbOrigin(path: string, args: string): StoreResult;
  sbRead(path: string, args: string): StoreResult;
  sbStartAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  sbImportAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  sbFinishAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  sbFailedAsync(path: string, args: string): Promise<StoreResult>;
  sbDeleteCountAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  sbDeleteAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  sbUnusedAsync(flag: Stop, path: string, args: string): Promise<StoreResult>;
  arImportNew(dataDir: string, id: string, paths: string[], resume: boolean): ArchiveImport;
  arImportStep(state: ArchiveImport, flag: Stop, free: number): Promise<ArchiveStep>;
  arDeleteNew(dataDir: string, id: string): ArchiveDelete;
  arDeleteStep(state: ArchiveDelete, flag: Stop): Promise<ArchiveStep>;
}

export const backupNative = () => storeNative<Native>();

export async function cancellable(signals: (AbortSignal | undefined)[], run: (flag: Stop) => Promise<StoreResult>): Promise<StoreResult> {
  const native = backupNative();
  const flag = new native.PruvCancel();
  const cancel = () => flag.cancel();
  for (const signal of signals) {
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  }
  try { return await run(flag); }
  finally { for (const signal of signals) signal?.removeEventListener('abort', cancel); }
}

export function checked(result: StoreResult): StoreResult {
  if (result.code === 2) throw sqliteError(result);
  if (result.code !== 0) throw Object.assign(new Error(result.message), { storeCode: result.code });
  return result;
}

export function decoded<T>(result: StoreResult): T {
  return JSON.parse(checked(result).message) as T;
}

export function installLock(path: string): () => void {
  const native = backupNative();
  const db = native.sbInstallLock(path);
  try { checked(native.storeOpenResult(db)); }
  catch (error) { native.storeClose(db); throw error; }
  return () => { native.storeClose(db); };
}

/** Copy the database beside the running app. Resolves to whether the copy equals one moment of the original. */
export async function snapshotTo(directory: string, path: string, signal?: AbortSignal): Promise<boolean> {
  if (!isAbsolute(path) || path.includes('\0')) throw new WireError(wire('wireRecords.store.backupPathInvalid'), '백업할 DB 사본 경로를 확인해 줘.');
  closeSync(openSync(path, 'wx', 0o600));
  return checked(await cancellable([signal], flag => backupNative().sbSnapshotAsync(flag, join(directory, 'lair.sqlite'), path))).value === 1;
}

export function health(db: SessionDb, directory: string) {
  const { value: version, message } = checked(backupNative().sbHealth(db));
  const size = (name: string) => { try { return statSync(join(directory, name)).size; } catch { return 0; } };
  return { version, bytes: size('lair.sqlite'), walBytes: size('lair.sqlite-wal'), check: message };
}

export function close(db: SessionDb): void {
  backupNative().storeClose(db);
}

export function compactAfterBulkMigration(db: SessionDb, directory: string, threshold: number, versionBefore: number, onStart: () => void = () => {}): boolean {
  if (!discardCompactCandidate(directory)) {
    console.warn('Lair store compaction skipped: a leftover compaction candidate could not be removed');
    return false;
  }
  if (!checked(backupNative().sbCompactNeeded(db, versionBefore, threshold)).value) return false;
  const started = Date.now();
  try {
    const file = join(directory, 'lair.sqlite');
    let size = statSync(file).size;
    try { size += statSync(`${file}-wal`).size; } catch { /* Count a missing WAL file as zero bytes. */ }
    const disk = statfsSync(directory);
    if (disk.bavail * disk.bsize < size) {
      console.warn(`Lair store compaction skipped: free disk space is under the database size (${size} bytes)`);
      return false;
    }
    onStart();
    checked(backupNative().sbCompact(db, compactCandidatePath(directory)));
  } catch (error) {
    console.warn(`Lair store compaction failed: ${error instanceof Error ? error.message : String(error)}`);
    discardCompactCandidate(directory);
    return false;
  }
  console.log(`Lair store compaction took ${Date.now() - started}ms`);
  return true;
}
