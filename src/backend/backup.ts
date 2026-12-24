// Back up a consistent copy of app data in a fresh folder and record verification results in the manifest.
// Exclude original workspace files, engine credentials, window layout and caches.
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { RecordsBackup } from '../shared/contracts';
import { WireError, wire, wireKo, wireOf, type WireText } from '../shared/i18n/wire';
import { archivePaths } from './migrate/archive-db';
import { wireReason } from './wire-reason';
import { copyIntegrity, inspectCopy, type CopyCheck } from './record-digest';
import { backupNative, cancellable, checked, decoded } from './store-native-backup';
import type { SessionStore } from './store';
import type { TrashRow } from './store-trash';
import { fileLocation } from './trash-files';
import { within } from './workspace';

const CHUNK = 256 * 1024;
/**
 * On macOS Node syncs with F_FULLFSYNC, which empties the drive cache and costs about 4 ms per file. Write each copy through to the drive instead.
 * The folder sync after the files, and the manifest sync before it is published, then empty that cache once for all of them.
 */
const WRITE_THROUGH = process.platform === 'darwin' ? constants.O_SYNC : 0;
/** project-sources contains project material copies. Exclude the rebuildable documents store. */
/** boards holds capture board card images. copyTree skips missing folders. */
export const COPIED_FOLDERS = ['attachments', 'packs', 'outcomes', 'project-sources', 'boards'];
const EXCLUDED_ITEMS = [
  { ko: '작업 폴더 원본 파일', text: wire('wireRecords.backup.excluded.workspaceFiles') },
  { ko: '엔진 로그인 정보', text: wire('wireRecords.backup.excluded.engineCredentials') },
  { ko: '화면 배치(칸 배치·파일함 설정)', text: wire('wireRecords.backup.excluded.screenLayout') },
  { ko: '캐시', text: wire('wireRecords.backup.excluded.cache') },
  { ko: '문서 읽기 보관(복원 뒤 다시 읽음)', text: wire('wireRecords.backup.excluded.documentReadCache') },
  { ko: '프로젝트 자료 중 프로젝트 폴더 안 원본(참조)', text: wire('wireRecords.backup.excluded.projectSourceReferences') },
  { ko: '원격 등록부', text: wire('wireRecords.backup.excluded.registry') },
];
/** Write EXCLUDED in Korean to manifest.json. The results window localizes EXCLUDED_I18N keys in matching order. */
const EXCLUDED = EXCLUDED_ITEMS.map(item => item.ko);
const EXCLUDED_I18N = EXCLUDED_ITEMS.map(item => item.text);
/** Manifest size limit shared by inspection and selection. */
export const MANIFEST_LIMIT = 50 * 1024 * 1024;
/**
 * Open the manifest without following links and read via the same handle. Return null for nonregular files, oversized content or non-object JSON.
 * Use lstat before opening to reject links and FIFOs even on Windows without O_NOFOLLOW. Open with O_NONBLOCK to avoid waiting,
 * then recheck file identity using dev and ino.
 */
export async function readManifestObject(file: string): Promise<Record<string, unknown> | null> {
  const before = await lstat(file);
  // Apply the same text length limit as inspect. UTF-8 uses at most three bytes per code unit, so skip only files beyond that byte bound before reading.
  if (!before.isFile() || before.size > MANIFEST_LIMIT * 3) return null;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size > MANIFEST_LIMIT * 3) return null;
    const raw = await handle.readFile('utf8');
    if (raw.length > MANIFEST_LIMIT) return null;
    const manifest: unknown = JSON.parse(raw);
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest) ? manifest as Record<string, unknown> : null;
  } finally { await handle.close(); }
}

/** unchecked: the size and hash come from the records, and the content has not been read yet. finishUpgradeBackup reads it. */
export type CopiedFile = { path: string; size: number; sha256: string; unchecked?: true };
/** A file the records refer to that this backup does not hold with that content. */
export interface AbsentFile { path: string; sha256: string }
/** A pack or packed attachment in a folder the user chose outside the data folder. The backup names it but does not hold or check it. */
export interface ExternalFile { path: string; sha256: string; bytes: number }
/** Conversations can be packed from this storage format on. */
const PACKED_FORMAT = 69;
/** Files handled at once before an update, when nothing else uses the disk. Backups beside the running app copy one file at a time. */
const UPGRADE_LANES = 8;
/** On macOS a file from this size on is cloned when the backup made before an update is finished: APFS shares its blocks instead of writing them again. */
const CLONE_BYTES = 1024 * 1024;

/** Runs up to `limit` jobs at once. After a failure no new job starts. drain waits for every started job before it reports the first failure. */
class Lanes {
  private readonly running = new Set<Promise<void>>();
  private failure: { error: unknown } | undefined;
  constructor(private readonly limit: number) {}
  async add(run: () => Promise<void>): Promise<void> {
    while (this.running.size >= this.limit) await Promise.race(this.running);
    if (this.failure) throw this.failure.error;
    const task: Promise<void> = run().catch((error: unknown) => { this.failure ??= { error }; }).finally(() => { this.running.delete(task); });
    this.running.add(task);
  }
  async drain(): Promise<void> {
    await Promise.all(this.running);
    if (this.failure) throw this.failure.error;
  }
}

/** What a backup before an update leaves for finishUpgradeBackup: result files whose answers the database copy holds, and the verdict once every unchecked file matches. */
export interface Unfinished { outcomes: string[]; ok: boolean }

/** A hash and size from the records. The size is missing where the records have none. */
type Recorded = { sha256?: string | null; size?: number | null };
/** A file whose content changed this long after it was created was edited in place, so its recorded hash is not trusted. */
const EDITED_MS = 60_000;

/** Where the copies of one backup go: the copied files, and the folders to sync once those are written. */
interface CopyRun {
  root: string; files: CopiedFile[]; folders: string[]; lanes: Lanes; job?: BackupJob;
  /** Before an update: link files instead of copying them, take the hashes in recorded, and list the result files in settled under later. */
  upgrade?: { settled: Set<string>; recorded: Map<string, Recorded>; later: string[] };
}

type Reuse = { previous: string; expected: Map<string, string>; recovered: string[] };
export const AUTO_NAME = /^lair-backup-\d{8}-\d{6}-auto(?:-\d+)?$/;

/** A finished automatic backup. Its files are hashed before use, so one with missing files still serves. */
async function finishedAutoFolder(folder: string): Promise<boolean> {
  try {
    if (!AUTO_NAME.test(basename(folder)) || !(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) return false;
    const manifest = await readManifestObject(join(folder, 'manifest.json'));
    return manifest?.format === 'lair-next-records-backup' && manifest.version === 1;
  } catch { return false; }
}

export async function matchingBackupFile(root: string, path: string, sha256: string, job?: BackupJob) {
  const parts = path.split('/');
  if (!/^(attachments|packs|project-sources)\//.test(path) || parts.some(part => !part || part.startsWith('.') || part.includes('\0') || (process.platform === 'win32' && /[\\:]/.test(part)))) return null;
  let file = root;
  for (const part of parts.slice(0, -1)) {
    file = join(file, part);
    if (!(await lstat(file)).isDirectory()) return null;
  }
  file = join(file, parts[parts.length - 1]!);
  const info = await lstat(file);
  if (!info.isFile() || await realpath(file) !== file) return null;
  const digest = await copyFile(file, undefined, job);
  // Project sources that were never read have no recorded hash. Any copy may be the only one.
  return digest.sha256 === sha256 || (!sha256 && path.startsWith('project-sources/')) ? { file, info, digest } : null;
}

async function reuseFile(reuse: Reuse, path: string, source: string, target: string, job?: BackupJob) {
  const live = await copyFile(source, undefined, job);
  const expected = reuse.expected.get(path) ?? live.sha256;
  const recover = expected !== live.sha256;
  const prior = await matchingBackupFile(reuse.previous, path, expected, job).catch(() => null);
  job?.checkpoint();
  if (!prior || (!recover && prior.digest.size !== live.size)) return;
  const current = await lstat(source);
  if (current.dev === prior.info.dev && current.ino === prior.info.ino) return;
  if (recover) {
    const result = await copyFile(prior.file, target, job);
    if (result.sha256 === expected) reuse.recovered.push(path);
    return result;
  }
  try { await link(prior.file, target); }
  catch { return; }
  const linked = await lstat(target);
  if (linked.isFile() && linked.dev === prior.info.dev && linked.ino === prior.info.ino) return prior.digest;
  await rm(target);
}

/** failed indicates a copy or finalization error distinct from cancellation. unknown covers deadlines and sync errors after publication. */
export type BackupState = 'copying' | 'finalizing' | 'done' | 'aborted' | 'failed' | 'unknown';
export type BackupCleanup = 'none' | 'deleting' | 'deleted' | 'kept';

/**
 * Manage one backup's state here.
 * Copying progresses through finalization to completion, with aborted and unknown outcomes possible.
 * Each of requestAbort and enterFinalize checks and changes state in one step so only one transition can leave copying.
 */
export class BackupJob {
  state: BackupState = 'copying';
  cleanup: BackupCleanup = 'none';
  folder = '';
  detail = '';
  /** Notify the host immediately after folder creation so it knows the exact path for this request. */
  onFolder?: (folder: string) => void;
  private readonly controller = new AbortController();
  private retiredFlag = false;
  /** The manifest has been published under its final name. Subsequent errors leave completion uncertain. */
  published = false;
  get retired(): boolean { return this.retiredFlag; }
  /** Read-only signal for copy verification, triggered by cancellation or retirement. */
  get signal(): AbortSignal { return this.controller.signal; }
  /** Return accepted on cancellation or the current state if finalizing or finished. */
  requestAbort(): 'accepted' | 'already-finalizing' | 'already-ended' {
    if (this.state === 'copying') { this.state = 'aborted'; this.controller.abort(); return 'accepted'; }
    if (this.state === 'aborted') return 'accepted';
    return this.state === 'finalizing' ? 'already-finalizing' : 'already-ended';
  }
  /** Enter finalization after copying unless cancellation already succeeded. */
  enterFinalize(): boolean {
    if (this.state !== 'copying') return false;
    this.state = 'finalizing';
    return true;
  }
  /** Retire at the 15-second shutdown deadline. No further store access, publication or state updates. */
  retire(): void {
    if (this.retiredFlag) return;
    this.retiredFlag = true;
    if (this.state === 'copying' || this.state === 'finalizing') this.state = 'unknown';
    if (this.cleanup === 'deleting') this.detail = wireKo(wire('wireRecords.backup.cleanupUnconfirmed'));
    this.controller.abort();
  }
  /** Check between files and chunks. Throw on accepted cancellation or retirement. */
  checkpoint(): void {
    if (this.state === 'aborted') throw new WireError(wire('wireRecords.backup.aborted'));
    if (this.retiredFlag) throw new WireError(wire('wireRecords.backup.retiredStop'));
  }
  finish(state: 'done' | 'aborted'): void {
    if (this.retiredFlag) return;
    this.state = state;
  }
  /** Errors before publication mean failure. Later errors leave completion uncertain. Save the cause in detail. */
  fail(reason: string): void {
    if (this.retiredFlag) return;
    this.state = this.published ? 'unknown' : 'failed';
    this.detail = this.published
      ? `백업 확인표는 게시됐지만 그 뒤 동기화 등에서 오류가 나 완료를 확인하지 못했습니다: ${reason}`
      : `백업이 실패했습니다: ${reason}`;
  }
}

/** Classify backup errors so the parent host can distinguish outcomes during shutdown. */
export type BackupOutcome = { kind: 'aborted' | 'failed' | 'unknown'; folder?: string; deleted?: boolean; detail: string; detailI18n?: WireText };

/** Attach an outcome to the error before throwing unless already present. */
function tagOutcome<T>(error: T, outcome: BackupOutcome): T {
  if (error && typeof error === 'object' && !('backupOutcome' in error)) (error as { backupOutcome?: BackupOutcome }).backupOutcome = outcome;
  return error;
}

export function backupOutcomeOf(error: unknown): BackupOutcome | undefined {
  const value = (error as { backupOutcome?: unknown } | null)?.backupOutcome as BackupOutcome | undefined;
  return value && typeof value.kind === 'string' ? value : undefined;
}

/** Report actual folder deletion and any remaining path after cancellation. Pair Korean fallback text with i18n for the display language. */
export class BackupAbortedError extends WireError {
  constructor(text: WireText, readonly folder: string, readonly deleted: boolean) { super(text); }
}

/** Include both Korean fallback and localized result details. */
function describe(error: unknown): Pick<BackupOutcome, 'detail' | 'detailI18n'> {
  const i18n = wireOf(error);
  return { detail: error instanceof Error ? error.message : String(error), ...(i18n ? { detailI18n: i18n } : {}) };
}

function stamp(date: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Create a backup directory exclusively. Append a number on name collisions to avoid overwriting. */
async function createFolder(parent: string, base: string): Promise<string> {
  for (let attempt = 1; attempt <= 50; attempt++) {
    const path = join(parent, attempt === 1 ? base : `${base}-${attempt}`);
    try { await mkdir(path, { mode: 0o700 }); return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  throw new WireError(wire('wireRecords.backup.tooManyFolders'));
}

/** Hash a regular file, optionally copying it to a new file. */
export async function copyFile(source: string, target: string | undefined, job?: BackupJob): Promise<{ size: number; sha256: string }> {
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await input.stat();
    if (!info.isFile()) throw new WireError(wire('wireRecords.backup.notRegular', { source }));
    const output = target ? await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0) | WRITE_THROUGH, 0o600) : undefined;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    let position = 0;
    try {
      while (true) {
        job?.checkpoint();
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        const bytes = buffer.subarray(0, bytesRead);
        hash.update(bytes);
        let offset = 0;
        while (output && offset < bytes.length) {
          const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset, position + offset);
          if (!bytesWritten) throw new WireError(wire('wireRecords.backup.writeStalled'));
          offset += bytesWritten;
        }
        position += bytesRead;
      }
      if (!WRITE_THROUGH) await output?.sync();
    } finally { await output?.close(); }
    if (position !== info.size) throw new WireError(wire('wireRecords.backup.sizeChanged', { source }));
    return { size: position, sha256: hash.digest('hex') };
  } finally { await input.close(); }
}

/** Clone a large file and hash the clone. On a disk that cannot clone, the native call copies the bytes. Returns undefined when the file has to be copied the usual way. */
export async function cloneFile(source: string, target: string): Promise<{ size: number; sha256: string } | undefined> {
  const info = await lstat(source);
  if (!info.isFile() || info.size < CLONE_BYTES) return;
  if (!await backupNative().sbCloneAsync(source, target)) {
    const clone = await open(target, constants.O_RDONLY);
    try { await clone.chmod(0o600); await clone.sync(); } finally { await clone.close(); }
    const copied = await copyFile(target, undefined);
    if (copied.size === info.size) return copied;
  }
  await rm(target, { force: true });
}

/**
 * Give the file a second name in the backup. The app only ever replaces or removes these files, so the backup keeps this content.
 * A file that still has its recorded size is listed with its recorded hash and read later. Any other file is hashed now.
 * Returns undefined where the disk cannot link, and the file has to be copied.
 */
async function linkFile(source: string, target: string, job?: BackupJob, recorded?: Recorded): Promise<Omit<CopiedFile, 'path'> | undefined> {
  const info = await lstat(source);
  if (!info.isFile()) return;
  try { await link(source, target); } catch { return; }
  if (recorded?.size === info.size && /^[a-f\d]{64}$/.test(recorded.sha256 ?? '') && info.mtimeMs - info.birthtimeMs < EDITED_MS) {
    return { size: info.size, sha256: recorded.sha256!, unchecked: true };
  }
  return copyFile(target, undefined, job);
}

/** Copy a directory tree, skipping dot-prefixed temporary files and links. */
async function copyTree(sourceRoot: string, targetRoot: string, run: CopyRun, reuse?: Reuse): Promise<void> {
  const { root, files, job } = run;
  const info = await lstat(sourceRoot).catch(() => null);
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new WireError(wire('wireRecords.backup.notFolder', { path: sourceRoot }));
  await mkdir(targetRoot, { mode: 0o700 });
  run.folders.push(targetRoot);
  for (const entry of await readdir(sourceRoot, { withFileTypes: true })) {
    job?.checkpoint();
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const source = join(sourceRoot, entry.name);
    const target = join(targetRoot, entry.name);
    const outcomes = relative(root, targetRoot) === 'outcomes';
    if (outcomes && entry.isFile() && run.upgrade?.settled.has(entry.name)) { run.upgrade.later.push(entry.name); continue; }
    if (entry.isDirectory()) await copyTree(source, target, run, reuse);
    else if (entry.isFile()) await run.lanes.add(async () => {
      const path = relative(root, target).split(sep).join('/');
      const reused = reuse && await reuseFile(reuse, path, source, target, job);
      const copy = async () => (run.upgrade && !outcomes && await linkFile(source, target, job, run.upgrade.recorded.get(path))) || copyFile(source, target, job);
      const copied = reused ?? await copy().catch(error => {
        // One removal already under way when the backup started can finish now. SQLite held that result before it was copied.
        if (error?.code === 'ENOENT' && error.path === source && outcomes) return;
        throw error;
      });
      if (copied) files.push({ path, ...copied });
    });
  }
}

export async function startCopyCheck(path: string, job?: BackupJob, stop?: AbortSignal): Promise<CopyCheck> {
  const checkpoint = () => {
    job?.checkpoint();
    if (stop?.aborted) throw new Error('backup copy check stopped');
  };
  checkpoint();
  try { return await inspectCopy(path, job?.signal, stop); }
  finally { checkpoint(); }
}

export async function checkArchiveFile(path: string, readOnly: boolean): Promise<{ integrity: string; userVersion: number; valid: boolean; newer: boolean }> {
  return decoded(await backupNative().sbCheckArchiveAsync(path, readOnly));
}

/** Stream large files to measure size and SHA-256 without blocking the event loop for long. */
async function hashStream(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: CHUNK })) { hash.update(chunk as Buffer); size += (chunk as Buffer).length; }
  return { size, sha256: hash.digest('hex') };
}

type ArchiveBackup = { valid?: boolean; entry?: { file: string; userVersion: number; integrity: string; size: number; sha256: string; files: number; missing: number }; excluded?: { ko: string; text: WireText } };

/**
 * Copy <data>/archive into archive/ in the backup. Omit the manifest archive field if the archive DB is absent.
 * Run asynchronous backup on a read-only connection for committed transactions only. Copy attachments only when content hashes match filenames.
 * Skip archives with user_version above ARCHIVE_VERSION and return the reason.
 */
async function backupArchive(dataDirectory: string, run: CopyRun): Promise<ArchiveBackup> {
  const { root: folder, files, job } = run;
  const paths = archivePaths(dataDirectory);
  // Only ENOENT means no archive. Propagate other access errors to fail the backup.
  const info = await lstat(paths.db).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info?.isFile()) return {};
  job?.checkpoint();
  const target = join(folder, 'archive', 'archive.sqlite');
  const version = checked(backupNative().storeFormat(paths.db)).value;
  if (backupNative().sbArchiveNewer(version)) return { excluded: { ko: /* i18n-keep: Korean manifest text paired with a UI wire key */ '보관함(이 앱보다 새 버전이 만든 것)', text: wire('wireRecords.backup.excluded.archiveNewer') } };
  await mkdir(join(folder, 'archive'), { mode: 0o700 });
  run.folders.push(join(folder, 'archive'));
  checked(await backupNative().sbBackupArchiveAsync(paths.db, target));
  job?.checkpoint();
  const verification = await checkArchiveFile(target, false);
  const { size, sha256 } = await hashStream(target);
  await run.lanes.drain();
  const start = files.length;
  const missing = await copyArchiveFiles(paths.files, join(folder, 'archive', 'files'), run);
  return { valid: verification.valid, entry: { file: 'archive/archive.sqlite', userVersion: verification.userVersion, integrity: verification.integrity, size, sha256, files: files.length - start, missing } };
}

/** Copy files/<first two characters>/<sha>. Skip malformed names and content hash mismatches, counting only the latter. */
async function copyArchiveFiles(sourceRoot: string, targetRoot: string, run: CopyRun): Promise<number> {
  const { root, files, job } = run;
  const info = await lstat(sourceRoot).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new WireError(wire('wireRecords.backup.notFolder', { path: sourceRoot }));
  await mkdir(targetRoot, { mode: 0o700 });
  run.folders.push(targetRoot);
  let missing = 0;
  for (const shard of await readdir(sourceRoot, { withFileTypes: true })) {
    job?.checkpoint();
    if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
    const targetShard = join(targetRoot, shard.name);
    await mkdir(targetShard, { mode: 0o700 });
    run.folders.push(targetShard);
    for (const entry of await readdir(join(sourceRoot, shard.name), { withFileTypes: true })) {
      job?.checkpoint();
      if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name) || !entry.name.startsWith(shard.name)) continue;
      const target = join(targetShard, entry.name);
      await run.lanes.add(async () => {
        // Skip files removed by concurrent archive deletion. Readers tolerate broken references.
        const source = join(sourceRoot, shard.name, entry.name);
        const copy = async () => (run.upgrade && await linkFile(source, target, job)) || copyFile(source, target, job);
        const copied = await copy().catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
        if (!copied) return;
        if (copied.sha256 !== entry.name) { await rm(target, { force: true }); missing++; return; }
        files.push({ path: relative(root, target).split(sep).join('/'), ...copied });
      });
    }
  }
  await run.lanes.drain();
  return missing;
}

/** Files of packs outside the data folder. Attachments are kept once per folder. */
function externalFiles(rows: readonly TrashRow[]): ExternalFile[] {
  const files = new Map<string, ExternalFile>();
  for (const row of rows) {
    const root = row.tables?.root;
    if (root === undefined) continue;
    const add = (location: string, sha256: string, bytes: number) => { const path = join(root, ...location.split('/')); files.set(path, { path, sha256, bytes }); };
    add(row.location!, row.sha256 ?? '', row.bytes ?? 0);
    for (const file of row.tables?.files ?? []) add(fileLocation(file.sha256), file.sha256, file.bytes);
  }
  return [...files.values()];
}

/**
 * Create a backup folder under destination with the database copy, stored attachments, saved results and manifest.
 * Report ok as false on any failed check and leave the folder available for inspection.
 */
export async function createRecordsBackup(store: SessionStore, destination: string, suffix?: string, job?: BackupJob, updateJob?: string, previousAutoBackup?: string, upgrade = false): Promise<RecordsBackup> {
  // Record the folder immediately so the job can report its path even if subsequent queries fail.
  let folder = '';
  let parent = '';
  let identity: { dev: number; ino: number } | undefined;
  try {
    const dataDirectory = await realpath(store.directory);
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.includes('\0')) throw new WireError(wire('wireRecords.backup.pickDestination'));
    parent = await realpath(destination);
    if (parent !== destination || !(await lstat(parent)).isDirectory()) throw new WireError(wire('wireRecords.backup.destinationReal'));
    if (within(dataDirectory, parent)) throw new WireError(wire('wireRecords.backup.insideData'));
    job?.checkpoint();

    folder = await createFolder(parent, `lair-backup-${stamp(new Date())}${suffix ? `-${suffix}` : ''}`);
    if (job) { job.folder = folder; try { job.onFolder?.(folder); } catch { /* Notification failure must not interrupt backup. */ } }
    // Capture the real path, dev and ino to verify folder identity immediately before deletion.
    const made = await lstat(folder);
    identity = { dev: made.dev, ino: made.ino };
    // The database copy can hold a running turn whose answer is only in its result file.
    const release = store.holdOutcomes();
    const result = await fillBackup(store, dataDirectory, parent, folder, upgrade, job, updateJob, previousAutoBackup).finally(release);
    // Never report success after the 15-second deadline. Retirement already reported an unknown outcome.
    if (job?.retired) throw new WireError(wire('wireRecords.backup.retiredFinished'));
    job?.finish('done');
    return result;
  } catch (error) {
    if (!job || job.state === 'done') throw error;
    // Cancellation succeeded or the deadline passed. fillBackup has finished pending I/O and closed its file handles.
    if (job.retired) {
      if (!folder) throw tagOutcome(error, { kind: 'unknown', ...describe(error) });
      const late = new BackupAbortedError(job.published ? wire('wireRecords.backup.lateUnknownPublished', { folder }) : wire('wireRecords.backup.lateUnknownNotPublished', { folder }), folder, false);
      throw tagOutcome(late, { kind: 'unknown', folder, deleted: false, ...describe(late) });
    }
    if (job.state === 'aborted') {
      if (!folder) { job.finish('aborted'); throw tagOutcome(error, { kind: 'aborted', deleted: false, ...describe(error) }); }
      if (!identity) {
        const kept = new BackupAbortedError(wire('wireRecords.backup.keptUnverified', { folder }), folder, false);
        job.cleanup = 'kept';
        job.detail = kept.message;
        job.finish('aborted');
        throw tagOutcome(kept, { kind: 'aborted', folder, deleted: false, ...describe(kept) });
      }
      return await removeAborted(job, folder, parent, identity);
    }
    // Record failure or uncertainty and its cause for preparation, copy, sync or publication errors. Propagate the error and retain the folder for inspection.
    job.fail(error instanceof Error ? error.message : String(error));
    throw tagOutcome(error, { kind: job.state === 'unknown' ? 'unknown' : 'failed', ...(folder ? { folder } : {}), ...describe(error) });
  }
}

async function removeAborted(job: BackupJob, folder: string, parent: string, identity: { dev: number; ino: number }): Promise<never> {
  job.cleanup = 'deleting';
  let outcome: BackupAbortedError;
  try {
    const now = await lstat(folder);
    const real = await realpath(folder);
    if (!now.isDirectory() || now.isSymbolicLink() || now.dev !== identity.dev || now.ino !== identity.ino || real !== folder || dirname(real) !== parent) {
      outcome = new BackupAbortedError(wire('wireRecords.backup.keptChanged', { folder }), folder, false);
    } else {
      await rm(folder, { recursive: true, force: true });
      outcome = new BackupAbortedError(wire('wireRecords.backup.abortedDeleted'), folder, true);
    }
  } catch (error) {
    outcome = new BackupAbortedError(wire('wireRecords.backup.deleteFailed', { folder, reason: error instanceof Error ? error.message : String(error) }), folder, false);
  }
  if (job.retired) throw tagOutcome(outcome, { kind: 'unknown', folder, deleted: outcome.deleted, ...describe(outcome) });
  job.cleanup = outcome.deleted ? 'deleted' : 'kept';
  job.detail = outcome.message;
  job.finish('aborted');
  throw tagOutcome(outcome, { kind: 'aborted', folder, deleted: outcome.deleted, ...describe(outcome) });
}

/** Finish and sync a temporary manifest before renaming it into place. Restore checks only the final manifest's format and verification results for completion. */
export async function publishManifest(folder: string, manifest: object, job?: BackupJob): Promise<void> {
  const temp = join(folder, 'manifest.json.tmp');
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(folder);
  if (job?.retired) throw new WireError(wire('wireRecords.backup.retiredNotPublished'));
  await rename(temp, join(folder, 'manifest.json'));
  if (job) job.published = true;
  await syncDirectory(folder);
}

async function fillBackup(store: SessionStore, dataDirectory: string, parent: string, folder: string, upgrade: boolean, job?: BackupJob, updateJob?: string, previous?: string): Promise<RecordsBackup> {
  job?.checkpoint();
  const database = join(folder, 'lair.sqlite');
  let matchesSource: boolean;
  let source: Awaited<ReturnType<SessionStore['snapshotChecked']>>['source'];
  try {
    if (upgrade) ({ matchesSource, source } = await store.snapshotChecked(database));
    else matchesSource = await store.snapshotTo(database, job?.signal);
  } finally { job?.checkpoint(); }
  // The trash and the archive are paused during a backup, so the packs are still those of the snapshot.
  const rows = store.formatVersion() >= PACKED_FORMAT ? store.trash.packed().filter(row => row.location) : [];
  const external = externalFiles(rows);
  const packed = rows.filter(row => row.tables?.root === undefined);
  const packedFiles = new Map(packed.flatMap(row => row.tables?.files?.map(file => [file.sha256, file.bytes] as const) ?? []));
  const expected: AbsentFile[] = [
    ...packed.map(row => ({ path: `packs/${row.location}`, sha256: row.sha256 ?? '' })),
    ...Array.from(packedFiles.keys(), sha256 => ({ path: `packs/${fileLocation(sha256)}`, sha256 })),
  ];
  const attachmentPath = (item: CopyCheck['copies'][number]) => `attachments/${item.sessionId}/${item.id}/${item.name}`;
  const sourcePath = (item: CopyCheck['projectCopies'][number]) => `project-sources/${item.projectId}/${item.id}/${item.name}`;
  const recovered: string[] = [];
  const reuse = previous && dirname(previous) === parent && !within(previous, dataDirectory)
    && await finishedAutoFolder(previous)
    ? { previous, expected: new Map(expected.map(file => [file.path, file.sha256])), recovered } : undefined;
  // Verify the database copy concurrently with file copying. Attach a rejection handler immediately to prevent unhandled rejections.
  const stopCheck = new AbortController();
  const check: Promise<CopyCheck> = source
    ? copyIntegrity(database, stopCheck.signal).then(integrity => ({ ...source, integrity, valid: integrity === 'ok' }))
    : startCopyCheck(database, job, stopCheck.signal);
  check.catch(() => undefined);
  const files: CopiedFile[] = [];
  const later: string[] = [];
  const recorded = new Map<string, Recorded>(source ? [
    ...source.copies.map(item => [attachmentPath(item), item] as const),
    ...source.projectCopies.map(item => [sourcePath(item), item] as const),
    ...packed.map(row => [`packs/${row.location}`, { sha256: row.sha256, size: row.bytes }] as const),
    ...Array.from(packedFiles, ([sha256, size]) => [`packs/${fileLocation(sha256)}`, { sha256, size }] as const),
  ] : []);
  const run: CopyRun = { root: folder, files, folders: [], lanes: new Lanes(upgrade ? UPGRADE_LANES : 1), job, ...(upgrade ? { upgrade: { settled: new Set(source?.settled), recorded, later } } : {}) };
  let archive: ArchiveBackup;
  try {
    for (const name of COPIED_FOLDERS) {
      await copyTree(join(dataDirectory, name), join(folder, name), run,
        name === 'attachments' || name === 'packs' ? reuse : undefined);
    }
    archive = await backupArchive(dataDirectory, run);
    await run.lanes.drain();
    // Every file is written, so the folders can be synced in any order.
    for (const path of run.folders) await run.lanes.add(() => syncDirectory(path));
    await run.lanes.drain();
  } catch (error) {
    // Wait for the copies under way and the verification connection to close before cleanup.
    await run.lanes.drain().catch(() => undefined);
    stopCheck.abort();
    await check.catch(() => undefined);
    throw error;
  }
  const copy = await check;
  const hashes = new Map(files.map(file => [file.path, file.sha256]));
  const absent = expected.filter(file => !file.sha256 || hashes.get(file.path) !== file.sha256);
  const unchecked = new Set(files.filter(file => file.unchecked).map(file => file.path));
  const verified = (paths: string[], lost: number) => paths.length - lost - paths.filter(path => unchecked.has(path)).length;
  const packs = { referenced: expected.length, verified: verified(expected.map(file => file.path), absent.length), missing: absent.map(file => file.path), recovered };
  const excluded = archive.excluded ? [...EXCLUDED, archive.excluded.ko] : EXCLUDED;
  const excludedI18n = archive.excluded ? [...EXCLUDED_I18N, archive.excluded.text] : EXCLUDED_I18N;

  job?.checkpoint();
  const { missing, missingSources, ok: matched } = decoded<{ missing: string[]; missingSources: string[]; ok: boolean }>(
    await cancellable([job?.signal], flag => backupNative().sbVerifyFilesAsync(flag, JSON.stringify({
      copies: copy.copies, projectCopies: copy.projectCopies, files, matchesSource, valid: copy.valid, archiveValid: archive.valid ?? true,
    }))),
  );
  job?.checkpoint();
  const ok = matched && !absent.length;
  const lost = new Set(missing);
  for (const item of copy.copies) {
    const path = attachmentPath(item);
    if (lost.has(path)) absent.push({ path, sha256: item.sha256 });
  }
  const lostSources = new Set(missingSources);
  for (const item of copy.projectCopies) {
    const path = sourcePath(item);
    if (lostSources.has(path)) absent.push({ path, sha256: item.sha256 ?? '' });
  }
  const manifest = {
    // Kept first, so the start of the file tells whether the backup still has to be finished. Older versions ignore it and can restore from here.
    ...(upgrade ? { unfinished: { outcomes: later, ok } satisfies Unfinished } : {}),
    packs, absent, ...(external.length ? { external } : {}),
    format: 'lair-next-records-backup', version: 1, createdAt: new Date().toISOString(), sourceDataDirectory: dataDirectory, ok: ok && !unchecked.size,
    ...(updateJob ? { updateJob } : {}),
    database: { file: 'lair.sqlite', userVersion: copy.digest.userVersion, integrity: copy.integrity, matchesSource, tables: copy.digest.tables },
    attachments: { referencedCopies: copy.copies.length, verified: verified(copy.copies.map(attachmentPath), missing.length), missing },
    projectSources: { referencedCopies: copy.projectCopies.length, verified: verified(copy.projectCopies.map(sourcePath), missingSources.length), missing: missingSources },
    ...(archive.entry ? { archive: archive.entry } : {}),
    files, excluded,
    open: '앱을 --data-dir="이 폴더" 인자로 실행하면 이 백업을 기본 데이터와 따로 연다. 열면 이 폴더의 기록이 바뀌니 원본 백업을 보존하려면 복사본을 연다.',
  };
  // Only transition from copying to finalizing here. Stop if cancellation already succeeded.
  if (job && !job.enterFinalize()) job.checkpoint();
  await publishManifest(folder, manifest, job);
  await syncDirectory(parent);
  const tables = copy.digest.tables;
  return {
    path: folder, ok, integrity: copy.integrity, matchesSource,
    sessions: tables.sessions?.rows ?? 0, drafts: tables.drafts?.rows ?? 0, folders: tables.session_folders?.rows ?? 0,
    // Count the archive DB copy as one file. Its separate manifest field excludes it from files.
    files: files.length + (archive.entry ? 1 : 0), bytes: files.reduce((sum, file) => sum + file.size, 0) + (archive.entry?.size ?? 0),
    attachmentCopies: copy.copies.length, attachmentsMissing: missing.length, excluded, excludedI18n,
    ...(external.length ? { external: { count: rows.length - packed.length, bytes: external.reduce((sum, file) => sum + file.bytes, 0) } } : {}),
  };
}

/** Validate the update job ID format (randomUUID). */
export const UPDATE_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Store pre-update backups beside the data directory in a folder named after it with a localized pre-update backup suffix. */
export function upgradeBackupFolder(dataDirectory: string): string {
  return join(dirname(dataDirectory), `${basename(dataDirectory)} 갱신 전 백업`);
}

/** Parse the format change from a pre-update backup directory name if it matches. */
export function upgradeBackupName(name: string): { from: number; to: number } | undefined {
  const match = /^lair-backup-\d{8}-\d{6}-format(\d+)-to-(\d+)(?:-\d+)?$/.exec(name);
  return match ? { from: Number(match[1]), to: Number(match[2]) } : undefined;
}

/**
 * Back up records before upgrading their format. Skip new stores (format 0) and unchanged formats.
 * Block upgrades if DB integrity or source equivalence cannot be verified. Missing attachments in the source are tolerated.
 * Publish the job ID with the manifest so it persists before the upgrade.
 * The database is copied and checked in full here. Other files are only linked, and UpgradeBackups copies them once the app is open.
 */
export async function backupBeforeUpgrade(store: SessionStore, target: number, updateJob?: string): Promise<RecordsBackup | null> {
  const from = store.formatVersion();
  if (!backupNative().sbUpgradeNeeded(from, target)) return null;
  const folder = upgradeBackupFolder(await realpath(store.directory));
  let backup: RecordsBackup;
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    backup = await createRecordsBackup(store, await realpath(folder), `format${from}-to-${target}`, undefined, updateJob, undefined, true);
  } catch (error) {
    throw new WireError(wire('wireRecords.backup.upgradeFailed', { from, to: target, folder, ...wireReason(error) }));
  }
  if (!backupNative().sbVerified(backup.integrity, backup.matchesSource)) {
    throw new WireError(wire(backup.matchesSource ? 'wireRecords.backup.upgradeUnverified' : 'wireRecords.backup.upgradeUnverifiedMismatch', { from, to: target, integrity: backup.integrity, path: backup.path }));
  }
  return backup;
}
