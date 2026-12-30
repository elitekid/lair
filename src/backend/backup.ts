// Back up a consistent copy of app data in a fresh folder and record verification results in the manifest.
// Exclude original workspace files, engine credentials, window layout and caches.
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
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
import { cutName } from './path-compare';
import { writeIoError } from './checkpoint-native';

/** project-sources contains project material copies. Exclude the rebuildable documents store. */
/** boards holds capture board card images. The native walk skips missing folders. */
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

type BackupNative = ReturnType<typeof backupNative>;
type FileReply = Awaited<ReturnType<BackupNative['bkWalk']>>;

function fileResult(result: FileReply, job?: BackupJob): FileReply {
  const { code, why: { call, at } } = result;
  switch (code) {
    case 0: return result;
    case -1:
      job?.checkpoint();
      throw new WireError(wire('wireRecords.backup.aborted'));
    case -2: throw new WireError(wire('wireRecords.backup.notRegular', { source: at }));
    case -3: throw new WireError(wire('wireRecords.backup.writeStalled'));
    case -4: throw new WireError(wire('wireRecords.backup.sizeChanged', { source: at }));
    case -5: throw new WireError(wire('wireRecords.backup.notFolder', { path: at }));
    case -6: throw new WireError(wire('wireRecords.backup.tooManyFolders'));
    case -7: throw writeIoError({ os: 0, errorName: 'ELOOP' }, call, at);
  }
  const error = writeIoError(code, call, at);
  if (call === 'rename') {
    error.message += ` -> '${result.message}'`;
    Object.assign(error, { dest: result.message });
  }
  throw error;
}

async function fileCall(job: BackupJob | undefined, run: (flag: InstanceType<BackupNative['PruvCancel']>) => Promise<FileReply>): Promise<FileReply> {
  return fileResult(await cancellable([job?.signal], run) as FileReply, job);
}

/** Native code reads and bounds the same file it checked. JSON parsing stays on the host. */
export async function readManifestObject(file: string): Promise<Record<string, unknown> | null> {
  const result = fileResult(await backupNative().bkReadManifest(file, MANIFEST_LIMIT));
  if (result.missing) return null;
  const manifest: unknown = JSON.parse(result.message);
  return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest) ? manifest as Record<string, unknown> : null;
}

/** size and sha256 are those of the file in the backup, even where the records differ. unchecked is only read from backups of earlier 0.45.0 builds, which listed the recorded hash without reading the file. */
export type CopiedFile = { path: string; size: number; sha256: string; unchecked?: true };
/** A file the records refer to that this backup does not hold with that content. */
export interface AbsentFile { path: string; sha256: string }
/** A pack or packed attachment in a folder the user chose outside the data folder. The backup names it but does not hold or check it. */
export interface ExternalFile { path: string; sha256: string; bytes: number }
/** Conversations can be packed from this storage format on. */
const PACKED_FORMAT = 69;
/** Files handled at once before an update, when nothing else uses the disk. Backups beside the running app copy one file at a time. */
const UPGRADE_LANES = 8;

/** What a backup before an update leaves for finishUpgradeBackup: result files whose answers the database copy holds, and the verdict so far. */
export interface Unfinished { outcomes: string[]; ok: boolean }

interface CopyRun {
  root: string; files: CopiedFile[]; folders: string[]; job?: BackupJob;
  upgrade: boolean; later: string[]; recovered: string[];
}

export const AUTO_NAME = /^lair-backup-\d{8}-\d{6}-auto(?:-\d+)?$/;

/** A finished automatic backup. Its files are hashed before use, so one with missing files still serves. */
async function finishedAutoFolder(folder: string): Promise<boolean> {
  try {
    if (!AUTO_NAME.test(basename(folder)) || !(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) return false;
    const manifest = await readManifestObject(join(folder, 'manifest.json'));
    return manifest?.format === 'lair-next-records-backup' && manifest.version === 1;
  } catch { return false; }
}

/** The copy this backup already holds under a listed name, when its content is the listed one. */
export async function matchingBackupFile(root: string, path: string, sha256: string, job?: BackupJob) {
  const [match] = (await fileCall(job, flag => backupNative().bkMatchingFile(flag, root, path, sha256))).files;
  return match ? { file: match.path, digest: { size: match.size, sha256: match.sha256 } } : null;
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
      ? `백업 파일 목록은 저장됐지만 그 뒤 동기화 등에서 오류가 나 완료를 확인하지 못했습니다: ${reason}`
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
  fileResult(await backupNative().bkSyncDirectory(path));
}

async function createFolder(parent: string, base: string): Promise<string> {
  return fileResult(await backupNative().bkCreateFolder(parent, base)).message;
}

async function digestFile(source: string, target: string | undefined, job: BackupJob | undefined, stream: boolean) {
  const result = await fileCall(job, flag => backupNative().bkCopyFile(flag, source, target ?? '', stream));
  const { size, sha256 } = result.files[0]!;
  return { size, sha256 };
}

/** Hash a regular file, optionally copying it to a new file. */
export async function copyFile(source: string, target: string | undefined, job?: BackupJob): Promise<{ size: number; sha256: string }> {
  return digestFile(source, target, job, false);
}

export async function cloneFile(source: string, target: string): Promise<{ size: number; sha256: string } | undefined> {
  const [file] = (await fileCall(undefined, flag => backupNative().bkCloneFile(flag, source, target))).files;
  if (file) return { size: file.size, sha256: file.sha256 };
}

/** The shared failure flag stops new files in other batches without cancelling a file in progress. */
async function batches(run: CopyRun, tasks: FileReply['tasks'], dirs: string[]): Promise<number> {
  const count = tasks.length || dirs.length;
  if (!count) return 0;
  const native = backupNative();
  const limit = run.upgrade ? UPGRADE_LANES : 1;
  const width = Math.max(1, Math.min(32, Math.floor(count / limit)));
  const failed = new native.PruvCancel();
  let failure: { error: unknown } | undefined;
  let next = 0;
  let missing = 0;
  const lane = async () => {
    try {
      const state = await native.bkLane(failed);
      while (!failure && next < count) {
        const start = next;
        next += width;
        const group = tasks.slice(start, next);
        const folders = dirs.slice(start, next);
        const result = await fileCall(run.job, flag => native.bkBatch(state, flag, group, folders));
        if (result.missing) return;
        run.files.push(...result.files);
        run.recovered.push(...result.recovered);
        missing += result.value;
      }
    } catch (error) {
      failure ??= { error };
      failed.cancel();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, count) }, lane));
  if (failure) throw failure.error;
  return missing;
}

async function walk(run: CopyRun, data: string, archive: string, previous = '', expected: AbsentFile[] = [], settled: string[] = []): Promise<number> {
  const request = { root: run.root, data, archive, names: COPIED_FOLDERS, upgrade: run.upgrade, previous, expected, settled };
  const result = await fileCall(run.job, flag => backupNative().bkWalk(flag, request));
  for (const path of result.folders) run.folders.push(path);
  for (const name of result.later) run.later.push(name);
  for (const path of result.recovered) run.recovered.push(path);
  for (const file of result.files) run.files.push(file);
  return result.value + await batches(run, result.tasks, []);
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
  const { size, sha256 } = await digestFile(target, undefined, job, true);
  const start = files.length;
  const missing = await walk(run, dataDirectory, paths.files);
  return { valid: verification.valid, entry: { file: 'archive/archive.sqlite', userVersion: verification.userVersion, integrity: verification.integrity, size, sha256, files: files.length - start, missing } };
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
  let identity: FileReply['id'] | undefined;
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
    identity = fileResult(await backupNative().bkIdentity(folder)).id;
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

async function removeAborted(job: BackupJob, folder: string, parent: string, identity: FileReply['id']): Promise<never> {
  job.cleanup = 'deleting';
  let outcome: BackupAbortedError;
  try {
    const removed = fileResult(await backupNative().bkRemoveAborted(folder, parent, identity));
    if (!removed.missing) {
      outcome = new BackupAbortedError(wire('wireRecords.backup.keptChanged', { folder }), folder, false);
    } else {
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
  fileResult(await backupNative().bkStageManifest(folder, `${JSON.stringify(manifest, null, 2)}\n`));
  if (job?.retired) throw new WireError(wire('wireRecords.backup.retiredNotPublished'));
  fileResult(await backupNative().bkPublishManifest(folder));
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
  const packedFiles = new Set(packed.flatMap(row => row.tables?.files?.map(file => file.sha256) ?? []));
  const expected: AbsentFile[] = [
    ...packed.map(row => ({ path: `packs/${row.location}`, sha256: row.sha256 ?? '' })),
    ...Array.from(packedFiles, sha256 => ({ path: `packs/${fileLocation(sha256)}`, sha256 })),
  ];
  const attachmentPath = (item: CopyCheck['copies'][number]) => `attachments/${item.sessionId}/${item.id}/${item.name}`;
  const sourcePath = (item: CopyCheck['projectCopies'][number]) => `project-sources/${item.projectId}/${item.id}/${item.name}`;
  const recovered: string[] = [];
  const reuse = previous && dirname(previous) === parent && !within(previous, dataDirectory)
    && await finishedAutoFolder(previous)
    ? previous : '';
  // Verify the database copy concurrently with file copying. Attach a rejection handler immediately to prevent unhandled rejections.
  const stopCheck = new AbortController();
  const check: Promise<CopyCheck> = source
    ? copyIntegrity(database, stopCheck.signal).then(integrity => ({ ...source, integrity, valid: integrity === 'ok' }))
    : startCopyCheck(database, job, stopCheck.signal);
  check.catch(() => undefined);
  const files: CopiedFile[] = [];
  const later: string[] = [];
  const run: CopyRun = { root: folder, files, folders: [], job, upgrade, later, recovered };
  let archive: ArchiveBackup;
  try {
    await walk(run, dataDirectory, '', reuse, reuse ? expected : [], Array.from(source?.settled ?? []));
    archive = await backupArchive(dataDirectory, run);
    await batches(run, [], run.folders);
  } catch (error) {
    // The copy lanes have drained. Wait for the verification connection before cleanup.
    stopCheck.abort();
    await check.catch(() => undefined);
    throw error;
  }
  const copy = await check;
  // Compare each recorded copy under the name the walk found. A copy the walk found under neither name keeps the recorded one,
  // so that pruning can still look it up both ways in older backups.
  const walked = new Set(files.map(file => file.path));
  copy.copies = copy.copies.map(item => {
    const cut = { ...item, name: cutName(item.name) };
    return !walked.has(attachmentPath(item)) && walked.has(attachmentPath(cut)) ? cut : item;
  });
  const hashes = new Map(files.map(file => [file.path, file.sha256]));
  const absent = expected.filter(file => !file.sha256 || hashes.get(file.path) !== file.sha256);
  const packs = { referenced: expected.length, verified: expected.length - absent.length, missing: absent.map(file => file.path), recovered };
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
    format: 'lair-next-records-backup', version: 1, createdAt: new Date().toISOString(), sourceDataDirectory: dataDirectory, ok,
    ...(updateJob ? { updateJob } : {}),
    database: { file: 'lair.sqlite', userVersion: copy.digest.userVersion, integrity: copy.integrity, matchesSource, tables: copy.digest.tables },
    attachments: { referencedCopies: copy.copies.length, verified: copy.copies.length - missing.length, missing },
    projectSources: { referencedCopies: copy.projectCopies.length, verified: copy.projectCopies.length - missingSources.length, missing: missingSources },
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
 * The database is copied and checked in full here. Other files are linked and hashed, and UpgradeBackups copies them once the app is open.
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
