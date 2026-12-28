// Restore history from backup. Validate backups and write a restore plan for the restarted process to apply before launching the backend.
// Roll back on failure. The main process uses this Node-only code without Electron dependencies.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { RestoreLeftover } from '../shared/contracts';
import { WireError, isWireText, wire, wireKo, type WireText } from '../shared/i18n/wire';
import { logLine } from './app-log';
import { wireReason } from './wire-reason';
import { readStoredText, StoredFileUnreadableError } from './stored-file';
import { digestRecords } from './record-digest';
import { STORE_VERSION } from './store';
import { MANIFEST_LIMIT, readManifestObject, UPDATE_JOB_ID, checkArchiveFile, upgradeBackupFolder, upgradeBackupName } from './backup';
import { backupNative } from './store-native-backup';
import { RESTORED_MARK } from './trash-files';

const PLAN = 'restore-plan.json';
const CHUNK = 256 * 1024;
export { MANIFEST_LIMIT } from './backup';
/** Data directory entries to replace. Move database journals with the old database. */
/** project-sources contains project material copies. Exclude the rebuildable documents read cache from backup and restore. */
/** Move the search index away with the old records. The app builds a new one. */
/** Restore boards card images together with the boards table to keep them consistent. */
const REPLACED = ['lair.sqlite', 'lair.sqlite-wal', 'lair.sqlite-shm', 'lair.sqlite-journal', 'attachments', 'packs', 'outcomes', 'project-sources', 'boards',
  'index.sqlite', 'index.sqlite-wal', 'index.sqlite-shm'];
/** Replace the archive directory (database, -wal, -shm and files) only if the backup contains an archive field. */
const ARCHIVE_FOLDER = 'archive';
/** Old history directory names left in the data directory by applyRestorePlan (oldFolder and stagingFolder). */
const LEFTOVER = /^\.restore-(old|staging)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/;

export interface BackupSummary {
  path: string;
  createdAt: string;
  userVersion: number;
  sessions: number;
  drafts: number;
  folders: number;
  files: number;
  bytes: number;
  /** Archived attachments already missing from source data at backup time. Restore cannot recover them. */
  missingAttachments: number;
  /** Whether the manifest includes archive. The confirmation dialog uses this to disclose archive replacement. */
  hasArchive: boolean;
}

/** Backup contents were read and found invalid. Distinguish by code from read errors that prevent a verdict. */
export const BACKUP_CONTENT_ERROR = 'LAIR_BACKUP_CONTENT';
class BackupContentError extends WireError {
  constructor(text: WireText) { super(text, undefined, BACKUP_CONTENT_ERROR); }
}

interface ManifestFile { path: string; size: number; sha256: string }
/** Set archive only for archive replacement. 'none' means no prior archive, so rollback removes the newly installed archive directory. */
interface Plan { version: 1; id: string; backup: string; backupFingerprint?: string; preRestore: string; createdAt: string; phase: 'planned' | 'swapping'; oldFolder?: string; stagingFolder?: string; archive?: 'had' | 'none'; noPriorPacks?: boolean }
interface ManifestArchive { file: string; userVersion: number; integrity: string; size: number; sha256: string; files: number }

async function hashFile(path: string): Promise<{ size: number; sha256: string }> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new BackupContentError(wire('wireRecords.restore.notRegular', { path }));
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    return { size, sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}

/** Check that manifest file paths fall under attachment or result directories inside the backup. */
function safeEntry(path: unknown, archive: boolean): path is string {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || (process.platform === 'win32' && path.includes('\\')) || isAbsolute(path)) return false;
  const parts = path.split('/');
  // Under archive/ require a manifest archive field and accept only archive.sqlite and files/<first two SHA characters>/<64-character SHA>.
  if (parts[0] === ARCHIVE_FOLDER) {
    return archive && (path === 'archive/archive.sqlite'
      || (parts.length === 4 && parts[1] === 'files' && /^[0-9a-f]{2}$/.test(parts[2]!) && /^[0-9a-f]{64}$/.test(parts[3]!) && parts[3]!.startsWith(parts[2]!)));
  }
  return (parts[0] === 'attachments' || parts[0] === 'packs' || parts[0] === 'outcomes' || parts[0] === 'project-sources' || parts[0] === 'boards') && parts.length >= 2
    && parts.every(part => part && part !== '.' && part !== '..' && !part.startsWith('.'));
}

/**
 * Before restore check manifest format, version and backup-time verification, each listed file's size and SHA-256, database integrity and per-table row fingerprints,
 * and the storage format version. Throw with the reason on any mismatch.
 */
export async function inspectRecordsBackup(folder: string, dataDirectory?: string): Promise<BackupSummary & { archive?: ManifestArchive; manifestFiles: ManifestFile[]; schema: string; tables:Record<string, { rows: number; sha256: string }> }> {
  if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0')) throw new WireError(wire('wireRecords.restore.pickBackup'));
  const root = await realpath(folder);
  if (dataDirectory !== undefined) {
    const data = await realpath(dataDirectory);
    const prefix = data.endsWith(sep) ? data : data + sep;
    if (root === data || root.startsWith(prefix)) throw new RestorePrepareError('rejected', wire('wireRecords.restore.insideData'));
  }
  if (!(await lstat(root)).isDirectory()) throw new WireError(wire('wireRecords.restore.notFolder'));
  const notManifest = wire('wireRecords.restore.notManifest');
  let raw: string;
  try { raw = await readFile(join(root, 'manifest.json'), 'utf8'); }
  catch (error) { throw Object.assign(new WireError(notManifest), { cause: error }); }
  let manifest: Record<string, unknown>;
  try {
    if (raw.length > MANIFEST_LIMIT) throw new WireError(wire('wireRecords.restore.manifestTooBig'));
    manifest = JSON.parse(raw) as Record<string, unknown>;
  } catch { throw new BackupContentError(notManifest); }
  const database = manifest.database as { file?: unknown; userVersion?: unknown; integrity?: unknown; matchesSource?: unknown;
    tables?: Record<string, { rows: number; sha256: string }> } | undefined;
  if (manifest.format !== 'lair-next-records-backup' || manifest.version !== 1 || !database || database.file !== 'lair.sqlite'
    || typeof database.userVersion !== 'number' || !database.tables || !Array.isArray(manifest.files) || typeof manifest.createdAt !== 'string') {
    throw new BackupContentError(wire('wireRecords.restore.notOurManifest'));
  }
  // Require successful backup-time database checks. Accept discrepancies limited to already missing archived attachments and disclose them in the confirmation dialog.
  if (!backupNative().sbVerified(typeof database.integrity === 'string' ? database.integrity : '', database.matchesSource === true)) throw new BackupContentError(wire('wireRecords.restore.backupUnverified'));
  // One damaged pack must not block the rest of the history. Disclose it with the missing attachments.
  const missingPacks = (manifest.packs as { missing?: unknown } | undefined)?.missing ?? [];
  if (!Array.isArray(missingPacks)) throw new BackupContentError(wire('wireRecords.restore.attachmentsShape'));
  const missing = (manifest.attachments as { missing?: unknown } | undefined)?.missing;
  if (!Array.isArray(missing)) throw new BackupContentError(wire('wireRecords.restore.attachmentsShape'));
  if (database.userVersion > STORE_VERSION) throw new BackupContentError(wire('wireRecords.restore.newerBackup'));
  // For optional archive check shape, verification results and version. Below, also compare file sizes, hashes and results from opening the archive.
  const archive = manifest.archive as Partial<ManifestArchive> | undefined;
  if (archive !== undefined) {
    if (typeof archive !== 'object' || archive === null || archive.file !== 'archive/archive.sqlite' || !Number.isSafeInteger(archive.userVersion) || archive.userVersion! < 0
      || typeof archive.integrity !== 'string' || !Number.isSafeInteger(archive.size) || typeof archive.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(archive.sha256)
      || !Number.isSafeInteger(archive.files)) throw new BackupContentError(wire('wireRecords.restore.archiveShape'));
    if (!backupNative().sbVerified(archive.integrity, true)) throw new BackupContentError(wire('wireRecords.restore.backupUnverified'));
    if (backupNative().sbArchiveNewer(archive.userVersion!)) throw new BackupContentError(wire('wireRecords.restore.archiveNewer'));
  }
  const files: ManifestFile[] = [];
  let bytes = 0;
  for (const item of manifest.files as unknown[]) {
    const file = item as Partial<ManifestFile>;
    if (!safeEntry(file.path, archive !== undefined) || file.path === archive?.file ||!Number.isSafeInteger(file.size) || typeof file.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(file.sha256)) {
      throw new BackupContentError(wire('wireRecords.restore.fileListShape'));
    }
    const actual = await hashFile(join(root, ...file.path.split('/'))).catch((error: NodeJS.ErrnoException) => {
      // Classify contents as invalid only for confirmed absence of a regular file (missing, link, nondirectory component or nonregular file).
      // Other errors with or without codes prevent judgment. Propagate them with the cause.
      if (error?.code === 'ENOENT' || error?.code === 'ELOOP' || error?.code === 'ENOTDIR' || error?.code === BACKUP_CONTENT_ERROR) return null;
      throw Object.assign(new WireError(wire('wireRecords.restore.fileReadFailed', { path: file.path! })), { cause: error });
    });
    if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) throw new BackupContentError(wire('wireRecords.restore.fileDiffers', { path: file.path }));
    files.push({ path: file.path, size: file.size!, sha256: file.sha256 });
    bytes += file.size!;
  }
  const { digest, integrity, valid, matches } = await digestRecords(join(root, 'lair.sqlite'), { userVersion: database.userVersion, tables: database.tables });
  if (!valid) throw new BackupContentError(wire('wireRecords.restore.integrityFailed', { integrity }));
  if (!matches) {
    throw new BackupContentError(wire('wireRecords.restore.dbDiffers'));
  }
  if (archive) {
    const archiveFile = join(root, 'archive', 'archive.sqlite');
    const actual = await hashFile(archiveFile).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT' || error?.code === 'ELOOP' || error?.code === 'ENOTDIR' || error?.code === BACKUP_CONTENT_ERROR) return null;
      throw Object.assign(new WireError(wire('wireRecords.restore.fileReadFailed', { path: archive.file! })), { cause: error });
    });
    if (!actual || actual.size !== archive.size || actual.sha256 !== archive.sha256) throw new BackupContentError(wire('wireRecords.restore.fileDiffers', { path: archive.file! }));
    // Open read-only for a quick check on a separate thread so large files cannot block the event loop.
    const opened = await checkArchiveFile(archiveFile, true).catch(error => { throw Object.assign(new WireError(wire('wireRecords.restore.fileReadFailed', { path: archive.file! })), { cause: error }); });
    if (!opened.valid) throw new BackupContentError(wire('wireRecords.restore.archiveIntegrityFailed', { integrity: opened.integrity }));
    if (opened.newer) throw new BackupContentError(wire('wireRecords.restore.archiveNewer'));
    if (opened.userVersion !== archive.userVersion) throw new BackupContentError(wire('wireRecords.restore.fileDiffers', { path: archive.file! }));
  }
  const rows = (name: string) => digest.tables[name]?.rows ?? 0;
  return { path: root, createdAt: manifest.createdAt as string, userVersion: digest.userVersion, sessions: rows('sessions'), drafts: rows('drafts'),
    folders: rows('session_folders'), files: files.length, bytes, missingAttachments: missing.length + missingPacks.length, hasArchive: archive !== undefined,
    ...(archive ? { archive: archive as ManifestArchive } : {}), manifestFiles: files, schema: digest.schema, tables: digest.tables };
}

/** Bind verified database row fingerprints and backup file hashes to the restore target. */
export function recordsBackupFingerprint(backup: Awaited<ReturnType<typeof inspectRecordsBackup>>): string {
  return createHash('sha256').update(JSON.stringify(backup)).digest('hex');
}

export function requireSameRecordsBackup(backup: Awaited<ReturnType<typeof inspectRecordsBackup>>, path: string, fingerprint: string): void {
  if (backup.path !== path || recordsBackupFingerprint(backup) !== fingerprint) {
    throw new WireError(wire('wireRecords.restore.backupChanged'));
  }
}

/**
 * Select the pre-update backup for a rolled-back update. Consider only manifests with the same updateJob,
 * returning the path with the latest manifest createdAt. Return undefined for malformed job UUIDs or no match.
 * Return undefined if a later pre-update backup for the same target format has a different or absent job ID. Current records came from that later migration.
 * Skip individual candidates on error without throwing.
 */
export async function findJobUpgradeBackup(dataDirectory: string, jobId: string, format: number): Promise<string | undefined> {
  if (!UPDATE_JOB_ID.test(jobId)) return undefined;
  const folder = upgradeBackupFolder(await realpath(dataDirectory).catch(() => dataDirectory));
  let entries;
  try { entries = await readdir(folder, { withFileTypes: true }); } catch { return undefined; }
  let best: { path: string; at: number } | undefined;
  let newestOther = -Infinity;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = upgradeBackupName(entry.name);
    if (!name || name.to !== format) continue;
    try {
      const manifest = await readManifestObject(join(folder, entry.name, 'manifest.json'));
      if (!manifest) continue;
      const { format: kind, updateJob, createdAt } = manifest;
      if (kind !== 'lair-next-records-backup' || typeof createdAt !== 'string') continue;
      const at = Date.parse(createdAt);
      if (Number.isNaN(at)) continue;
      if (updateJob !== jobId) { newestOther = Math.max(newestOther, at); continue; }
      // This version cannot restore backups upgraded from a newer format. Still count them in the time comparison above.
      if (name.from > STORE_VERSION) continue;
      if (!best || at > best.at) best = { path: join(folder, entry.name), at };
    } catch { /* Skip unreadable candidates. */ }
  }
  return best && newestOther <= best.at ? best.path : undefined;
}

/** Write the restore plan in the data directory for the restarted process. */
/** id lets the requester distinguish this result from previous restores after a remote device reconnects. */
export async function writeRestorePlan(dataDirectory: string, backup: string, preRestore: string, id: string = randomUUID(), backupFingerprint?: string): Promise<void> {
  const plan: Plan = { version: 1, id, backup, backupFingerprint, preRestore, createdAt: new Date().toISOString(), phase: 'planned' };
  const handle = await open(join(dataDirectory, PLAN), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { await handle.writeFile(JSON.stringify(plan)); await handle.sync(); }
  catch (error) {
    // This call created the file. A cut-off plan would otherwise stay and block every later restore.
    await handle.close().catch(() => undefined);
    await unlink(join(dataDirectory, PLAN)).catch(() => undefined);
    throw error;
  }
  await handle.close();
}

/** Remove the plan after restart failure to prevent unintended restore on the next launch. */
export async function removeRestorePlan(dataDirectory: string): Promise<void> {
  await unlink(join(dataDirectory, PLAN)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
}

/** Remove only unapplied (planned) restores. Leave absent, unreadable or swapping plans alone so the next launch can handle rollback. */
export async function removePlannedRestorePlan(dataDirectory: string): Promise<void> {
  let plan: Plan;
  try { plan = JSON.parse(await readFile(join(dataDirectory, PLAN), 'utf8')) as Plan; }
  catch { return; }
  if (isPlan(plan) && plan.phase === 'planned') await removeRestorePlan(dataDirectory);
}

/** Only a plan this version understands may be applied or deleted. */
function isPlan(value: unknown): value is Plan {
  const plan = value as Partial<Plan> | null;
  return typeof plan === 'object' && plan !== null && plan.version === 1
    && (plan.phase === 'planned' || (plan.phase === 'swapping' && typeof plan.oldFolder === 'string'));
}

/**
 * A swap moves records into .restore-old-<id> while .restore-staging-<id> exists and removes staging when done.
 * Old folders from finished restores stay behind, so only a matching pair can be a half-done swap.
 */
async function mayBeMidSwap(dataDirectory: string): Promise<boolean> {
  try {
    const names = new Set(await readdir(dataDirectory));
    return [...names].some(name => LEFTOVER.exec(name)?.[1] === 'old' && names.has(name.replace('.restore-old-', '.restore-staging-')));
  } catch { return true; }
}

async function savePlan(dataDirectory: string, plan: Plan): Promise<void> {
  const temporary = join(dataDirectory, `.${PLAN}.${randomUUID()}`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { await handle.writeFile(JSON.stringify(plan)); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, join(dataDirectory, PLAN));
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; });
}

/** Copy one file to a new file and verify expected size and SHA-256. */
async function copyVerified(source: string, target: string, expected?: { size: number; sha256: string }): Promise<void> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    let position = 0;
    try {
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
        await output.write(buffer, 0, bytesRead, position);
        position += bytesRead;
      }
      await output.sync();
    } finally { await output.close(); }
    const sha256 = hash.digest('hex');
    if (expected && (position !== expected.size || sha256 !== expected.sha256)) throw new WireError(wire('wireRecords.restore.copyDiffers', { path: source }));
  } finally { await input.close(); }
}

/** Restore old entries after interrupted or failed swaps. Move new entries aside into a temporary directory. */
async function rollBack(dataDirectory: string, plan: Plan): Promise<void> {
  const old = plan.oldFolder ? join(dataDirectory, plan.oldFolder) : undefined;
  const staging = plan.stagingFolder ? join(dataDirectory, plan.stagingFolder) : undefined;
  if (!old || !(await exists(old))) return;
  // Restore the archive only if present in the old directory. Leave it untouched if the restore never moved it.
  for (const name of [...REPLACED, ARCHIVE_FOLDER]) {
    const saved = await exists(join(old, name));
    if (!saved && !(name === 'packs' && plan.noPriorPacks)) continue;
    const current = join(dataDirectory, name);
    if (await exists(current)) {
      if (!staging) throw new WireError(wire('wireRecords.restore.rollbackSlot', { name }));
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await rename(current, join(staging, `${name}.new-${randomUUID().slice(0, 8)}`));
    }
    if (saved) await rename(join(old, name), current);
  }
  // Without a prior archive the current one was installed by restore. Remove it during rollback before app startup.
  if (plan.archive === 'none') await rm(join(dataDirectory, ARCHIVE_FOLDER), { recursive: true, force: true });
  await rmdir(old).catch(() => undefined);
}

function stamp(date: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}


/**
 * Run after restart before launching the backend. Return nothing without a plan. Recheck the backup, copy into staging under app data and verify,
 * then move current entries aside and new ones into place. Roll back failures or interruptions. Delete the finished plan unless rollback failed (stuck), allowing retry on next launch.
 */
export type RestoreOutcome = 'restored' | 'rolled-back' | 'stuck';
/** outcome distinguishes successful restore, safe rollback after failure and incomplete rollback requiring manual attention. Preserve ok, message and id. */
/** Always populate outcome but keep it optional for compatibility with callers such as desktop that lack the field. */
/** messageI18n carries equivalent wire text for localized UI and remote rendering. message remains a Korean fallback for legacy paths. */
export interface RestoreApplyResult { ok: boolean; message: string; messageI18n?: WireText; id?: string; outcome?: RestoreOutcome }
function applied(ok: boolean, outcome: RestoreOutcome, text: WireText, id?: string): RestoreApplyResult {
  return { ok, outcome, message: wireKo(text), messageI18n: text, ...(id ? { id } : {}) };
}
export async function applyRestorePlan(dataDirectory: string): Promise<RestoreApplyResult | null> {
  let plan: Plan;
  let cutOff = false;
  try {
    const path = join(dataDirectory, PLAN);
    const text = readStoredText(path);
    if (text === undefined) return null;
    let value: unknown;
    try { value = JSON.parse(text) as unknown; }
    catch {
      cutOff = true;
      throw new StoredFileUnreadableError(path);
    }
    if (!isPlan(value)) throw new StoredFileUnreadableError(path);
    plan = value;
  } catch (error) {
    // Keep the plan. savePlan replaces a swapping plan atomically, so cut-off text is never a swap in progress.
    // 'stuck' stops the server from starting, so report it only when records may be half moved.
    if (!cutOff && await mayBeMidSwap(dataDirectory)) {
      return applied(false, 'stuck', wire('wireRecords.restore.result.interruptedStuck', { folder: '.restore-old-*', ...wireReason(error) }));
    }
    return applied(false, 'rolled-back', wire('wireRecords.restore.result.planUnreadable'));
  }
  const finish = (result: RestoreApplyResult): RestoreApplyResult => {
    if (plan.backupFingerprint !== undefined) {
      logLine('main', /* i18n-keep: App log entry. */ `복원 예약 ${result.outcome} · ${plan.id} · ${result.message}`);
    }
    return result;
  };
  if (plan.phase === 'swapping') {
    // The previous process exited mid-swap. Restore the old records.
    try { await rollBack(dataDirectory, plan); }
    catch (rollbackError) {
      // Retain the plan for another rollback attempt at next startup. Failure leaves it stuck again.
      return finish(applied(false, 'stuck', wire('wireRecords.restore.result.interruptedStuck', { folder: plan.oldFolder ?? '.restore-old-*', ...wireReason(rollbackError) }), plan.id));
    }
    await removeRestorePlan(dataDirectory);
    return finish(applied(false, 'rolled-back', wire('wireRecords.restore.result.interruptedRolledBack'), plan.id));
  }
  const id = stamp(new Date());
  plan.stagingFolder = `.restore-staging-${id}`;
  plan.oldFolder = `.restore-old-${id}`;
  const staging = join(dataDirectory, plan.stagingFolder);
  const old = join(dataDirectory, plan.oldFolder);
  let swapping = false;
  try {
    if (typeof plan.backup !== 'string' || !isAbsolute(plan.backup) || normalize(plan.backup) !== plan.backup) throw new WireError(wire('wireRecords.restore.planPathBad'));
    const backup = await inspectRecordsBackup(plan.backup, dataDirectory);
    if (plan.backupFingerprint !== undefined) requireSameRecordsBackup(backup, plan.backup, plan.backupFingerprint);
    await mkdir(staging, { mode: 0o700 });
    await copyVerified(join(backup.path, 'lair.sqlite'), join(staging, 'lair.sqlite'));
    // Import the archive only with a manifest archive field. The file list below includes attachments under archive/files/.
    if (backup.archive) {
      await copyVerified(join(backup.path, 'archive', 'archive.sqlite'), join(staging, 'archive', 'archive.sqlite'), backup.archive);
      await mkdir(join(staging, 'archive', 'files'), { recursive: true, mode: 0o700 });
    }
    for (const file of backup.manifestFiles) await copyVerified(join(backup.path, ...file.path.split('/')), join(staging, ...file.path.split('/')), file);
    // Recheck per-table row fingerprints to verify the copied database matches the backup.
    const copied = await digestRecords(join(staging, 'lair.sqlite'), { userVersion: backup.userVersion, schema: backup.schema, tables: backup.tables });
    if (!copied.valid || !copied.matches) throw new WireError(wire('wireRecords.restore.copiedDbDiffers'));
    // Time went on while the backup lay there. Tell the trash not to delete what just came back.
    await mkdir(join(staging, 'packs'), { recursive: true, mode: 0o700 });
    await writeFile(join(staging, 'packs', RESTORED_MARK), '', { mode: 0o600 });
    plan.phase = 'swapping';
    // Replace the archive only if the backup includes archive. Preserve the current archive for older backups without it. Record prior existence in the plan for rollback.
    const swapArchive = backup.archive !== undefined;
    if (swapArchive) plan.archive = (await exists(join(dataDirectory, ARCHIVE_FOLDER))) ? 'had' : 'none';
    plan.noPriorPacks = !(await exists(join(dataDirectory, 'packs')));
    await savePlan(dataDirectory, plan);
    swapping = true;
    await mkdir(old, { mode: 0o700 });
    for (const name of swapArchive ? [...REPLACED, ARCHIVE_FOLDER] : REPLACED) if (await exists(join(dataDirectory, name))) await rename(join(dataDirectory, name), join(old, name));
    for (const name of swapArchive ? ['lair.sqlite', 'attachments', 'packs', 'outcomes', 'project-sources', 'boards', ARCHIVE_FOLDER] : ['lair.sqlite', 'attachments', 'packs', 'outcomes', 'project-sources', 'boards']) {
      if (await exists(join(staging, name))) await rename(join(staging, name), join(dataDirectory, name));
    }
    await rmdir(staging).catch(() => undefined);
    await removeRestorePlan(dataDirectory);
    const made = new Date(backup.createdAt);
    const madeText = Number.isNaN(made.getTime()) ? backup.createdAt : `${stamp(made).slice(0, 4)}-${stamp(made).slice(4, 6)}-${stamp(made).slice(6, 8)} ${stamp(made).slice(9, 11)}:${stamp(made).slice(11, 13)}`;
    return finish(applied(true, 'restored', wire('wireRecords.restore.result.restored', { sessions: backup.sessions, madeAt: madeText, preRestore: String(plan.preRestore), folder: plan.oldFolder ?? '' }), plan.id));
  } catch (error) {
    // Obtain Korean and English reasons separately to match the notification language.
    const reason = wireReason(error);
    // Before a swap, clean up only this attempt's temporary copy on failure. Stored data is untouched.
    if (!swapping) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    try { if (swapping) await rollBack(dataDirectory, plan); }
    catch (rollbackError) {
      // Leave the plan with phase swapping saved so the next launch retries rollback.
      const rollback = wireReason(rollbackError);
      // Use an argument variable instead of a fresh object literal to retain reasonEn in en as in agy-engine.ts.
      const args = { folder: plan.oldFolder ?? '', reason: `${reason.reason} / ${rollback.reason}`, reasonEn: `${reason.reasonEn} / ${rollback.reasonEn}` };
      return finish(applied(false, 'stuck', wire('wireRecords.restore.result.failedStuck', args), plan.id));
    }
    await removeRestorePlan(dataDirectory).catch(() => undefined);
    return finish(applied(false, 'rolled-back', wire('wireRecords.restore.result.failedRolledBack', reason), plan.id));
  }
}

/** Total regular file size under a directory without following symlinks. */
async function folderBytes(path: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += await folderBytes(child);
    else if (entry.isFile()) total += (await lstat(child)).size;
  }
  return total;
}

/** Contents of old history directories. Entries from rolled-back attempts have .new- appended to their names. */
async function leftoverContents(path: string): Promise<Pick<RestoreLeftover, 'contains' | 'containsI18n'>> {
  const names = await readdir(path).catch(() => [] as string[]);
  const has = (prefix: string) => names.some(name => name === prefix || name.startsWith(`${prefix}.new-`) || name.startsWith(`${prefix}-`));
  const parts: Array<{ prefix: string; ko: string; text: WireText }> = [
    { prefix: 'lair.sqlite', ko: '대화 기록', text: wire('wireRecords.leftover.records') }, { prefix: 'attachments', ko: '첨부', text: wire('wireRecords.leftover.attachments') },
    { prefix: 'packs', ko: wireKo(wire('wireRecords.leftover.packs')), text: wire('wireRecords.leftover.packs') },
    { prefix: 'outcomes', ko: '결과 보관', text: wire('wireRecords.leftover.outcomes') }, { prefix: 'project-sources', ko: '프로젝트 자료 사본', text: wire('wireRecords.leftover.projectSources') },
    { prefix: 'boards', ko: '캡처 보드 그림', text: wire('wireRecords.leftover.boards') }, { prefix: ARCHIVE_FOLDER, ko: /* i18n-keep: Korean counterpart for legacy connections. The UI uses the wire key. */ '보관함', text: wire('wireRecords.leftover.archive') }];
  const found = parts.filter(part => has(part.prefix));
  return { contains: found.map(part => part.ko), containsI18n: found.map(part => part.text) };
}

/**
 * Old history directories left under app data after restore. Include only real directories matching the naming pattern.
 * Read creation time from the local timestamp in the name.
 */
export async function listRestoreLeftovers(dataDirectory: string): Promise<RestoreLeftover[]> {
  const root = await realpath(dataDirectory);
  const found: RestoreLeftover[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = LEFTOVER.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const path = join(root, entry.name);
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    const [, kind, year, month, day, hour, minute, second] = match;
    const createdAt = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)).toISOString();
    found.push({ name: entry.name, kind: kind as RestoreLeftover['kind'], createdAt, bytes: await folderBytes(path), ...(await leftoverContents(path)) });
  }
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Delete one old history directory. Allow only real directories directly under app data.
 * Remove nested symlinks without following them. Skip deletion if a restore is scheduled for next startup.
 */
export async function removeRestoreLeftover(dataDirectory: string, name: unknown): Promise<{ bytes: number }> {
  if (typeof name !== 'string' || !LEFTOVER.test(name)) throw new WireError(wire('wireRecords.leftover.pick'));
  const root = await realpath(dataDirectory);
  if (await exists(join(root, PLAN))) throw new WireError(wire('wireRecords.leftover.planned'));
  const path = join(root, name);
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WireError(wire('wireRecords.leftover.gone'));
    throw error;
  });
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new WireError(wire('wireRecords.leftover.notLeftover'));
  const bytes = await folderBytes(path);
  try { await rm(path, { recursive: true }); }
  catch (error) {
    // After interrupted deletion remeasure remaining size to report partial progress. Preserve the original error if nothing was deleted.
    if (!existsSync(path)) return { bytes };
    const remaining = await folderBytes(path).catch(() => bytes);
    if (remaining >= bytes) throw error;
    throw new LeftoverPartialError(error, bytes - remaining, remaining);
  }
  return { bytes };
}

/** Partial deletion of an old history directory. Include deleted and remaining sizes and preserve the original error message. */
export class LeftoverPartialError extends Error {
  constructor(cause: unknown, readonly removedBytes: number, readonly remainingBytes: number) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Latest restore result file shared by desktop and server. Remote devices and CLI identify it by restoreId. */
export function lastRestoreFile(dataDirectory: string): string { return join(dataDirectory, 'remote', 'last-restore.json'); }

export interface LastRestoreRecord { ok: boolean; message: string; messageI18n?: WireText; at: string; id?: string; outcome?: RestoreOutcome }

export function writeLastRestore(dataDirectory: string, result: { ok: boolean; message: string; messageI18n?: WireText; id?: string; outcome?: RestoreOutcome }): void {
  try {
    mkdirSync(join(dataDirectory, 'remote'), { recursive: true, mode: 0o700 });
    writeFileSync(lastRestoreFile(dataDirectory), JSON.stringify({ ok: result.ok, message: result.message, ...(result.messageI18n ? { messageI18n: result.messageI18n } : {}), at: new Date().toISOString(), ...(result.id ? { id: result.id } : {}), ...(result.outcome ? { outcome: result.outcome } : {}) }), { mode: 0o600 });
  } catch { /* Restore completed even if recording failed. */ }
}

export function readLastRestore(dataDirectory: string): LastRestoreRecord | null {
  try {
    const value = JSON.parse(readFileSync(lastRestoreFile(dataDirectory), 'utf8')) as Partial<LastRestoreRecord>;
    if (typeof value.at !== 'string') return null;
    return { ok: value.ok === true, message: String(value.message ?? ''), ...(isWireText(value.messageI18n) ? { messageI18n: value.messageI18n } : {}), at: value.at, ...(typeof value.id === 'string' ? { id: value.id } : {}),
      ...(value.outcome === 'restored' || value.outcome === 'rolled-back' || value.outcome === 'stuck' ? { outcome: value.outcome } : {}) };
  } catch { return null; }
}

/** Live server restore preparation failed. busy means work is active. rejected means the backup or pre-restore backup failed verification. */
export class RestorePrepareError extends WireError {
  constructor(readonly kind: 'busy' | 'rejected', text: WireText) { super(text); }
}

export const RESTORE_BUSY_TEXT = wireKo(wire('wireRecords.restore.busy'));

/**
 * Remote and admin socket restores share live server preparation. Enter maintenance to block new requests and reject active work.
 * Inspect the backup, create and verify a pre-restore backup against the source, then write the plan. On success leave maintenance active for the caller to clean up and schedule restart.
 * Restart ends the process. On failure release maintenance and delete any plan. Poll and renew the maintenance lease every 15 seconds during preparation.
 */
export async function prepareLiveRestore(options: { dataDirectory: string; path: string; restoreId: string; call: (request: unknown) => Promise<unknown> }): Promise<{ restoreId: string; preRestoreBackup: string; backupPath: string }> {
  const { dataDirectory, call } = options;
  const data = await realpath(dataDirectory);
  if (options.path === data || options.path.startsWith(data + sep)) throw new RestorePrepareError('rejected', wire('wireRecords.restore.insideDataFolder'));
  const started = await call({ kind: 'maintenance-start', reason: '기록 복원', purpose: 'restore', stopRunning: false }) as { id: string };
  const maintenanceId = started.id;
  const keepAlive = setInterval(() => { void call({ kind: 'maintenance-status', maintenanceId }).catch(() => undefined); }, 15_000);
  let planned = false;
  try {
    const status = await call({ kind: 'maintenance-status', maintenanceId }) as { state?: string };
    if (status.state !== 'idle') throw new RestorePrepareError('busy', wire('wireRecords.restore.busy'));
    const backup = await inspectRecordsBackup(options.path);
    const before = await call({ kind: 'backup-records', destination: dirname(backup.path) }) as { integrity?: string; matchesSource?: boolean; path?: string };
    if (!backupNative().sbVerified(before.integrity ?? '', before.matchesSource === true) || !before.path) throw new RestorePrepareError('rejected', wire('wireRecords.restore.preBackupUnverified', { path: before.path ?? '' }));
    await writeRestorePlan(dataDirectory, backup.path, before.path, options.restoreId);
    planned = true;
    return { restoreId: options.restoreId, preRestoreBackup: before.path, backupPath: backup.path };
  } catch (error) {
    if (planned) await removeRestorePlan(dataDirectory).catch(() => undefined);
    await call({ kind: 'maintenance-cancel', maintenanceId }).catch(() => undefined);
    throw error;
  } finally { clearInterval(keepAlive); }
}
