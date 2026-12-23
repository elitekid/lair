import { realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm, statfs } from 'node:fs/promises';
import { basename, dirname, join, parse, sep } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';
import type { RecordsBackup } from '../shared/contracts';
import type { SessionStore } from './store';
import { AUTO_NAME, COPIED_FOLDERS, createRecordsBackup, matchingBackupFile, readManifestObject, type AbsentFile, type BackupJob } from './backup';

/** Space to leave on the disk after a backup. */
const SPARE_BYTES = 1024 ** 3;

export function autoBackupFolder(dataDirectory: string): string {
  // Backups are listed by their real path, and a parent of the data folder can be a link.
  const data = realpathSync.native(dataDirectory);
  return join(dirname(data), `${basename(data)} 자동 백업`);
}

/** `lastAt` is the time of the newest finished backup. A failed attempt is repeated after six hours. */
export function autoBackupDue({ everyDays, lastAt, lastTriedAt, now }: { everyDays: number; lastAt?: number; lastTriedAt?: number; now: number }): boolean {
  if (lastTriedAt !== undefined && lastTriedAt <= now && now - lastTriedAt < 6 * 3600_000) return false;
  // A time in the future comes from a wrong clock.
  return lastAt === undefined || lastAt > now || now - lastAt >= everyDays * 86400_000;
}

/** `ok` means every file was confirmed. `restorable` means the database is sound and matches its source. */
export interface AutoBackup { path: string; createdAt: string; ok: boolean; restorable: boolean; bytes: number }
type Candidate = { path: string; dev: number; ino: number; backup?: AutoBackup };

async function realFolder(folder: string): Promise<boolean> {
  let current = parse(folder).root;
  if (!current) return false;
  for (const part of folder.slice(current.length).split(sep)) {
    if (!part || part === '.' || part === '..') return false;
    current = join(current, part);
    if (!(await lstat(current)).isDirectory()) return false;
  }
  return current === folder && await realpath(folder) === folder;
}

async function scan(folder: string): Promise<Candidate[]> {
  const entries: Candidate[] = [];
  if (!await realFolder(folder).catch(() => false)) return entries;
  for (const name of await readdir(folder)) {
    if (!AUTO_NAME.test(name)) continue;
    const path = join(folder, name);
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || await realpath(path) !== path) continue;
      const candidate: Candidate = { path, dev: info.dev, ino: info.ino };
      const file = join(path, 'manifest.json');
      try { await lstat(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') entries.push(candidate);
        continue;
      }
      const manifest = await readManifestObject(file);
      if (manifest?.format !== 'lair-next-records-backup' || manifest.version !== 1 ||
        typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt)) ||
        typeof manifest.ok !== 'boolean' || !Array.isArray(manifest.files) ||
        (manifest.database as { file?: string })?.file !== 'lair.sqlite') continue;
      const database = manifest.database as { integrity?: unknown; matchesSource?: unknown };
      const restorable = database.integrity === 'ok' && database.matchesSource === true;
      const archive = manifest.archive as { size: number } | undefined;
      // The manifest lists the copied files, not the database itself.
      let bytes = (archive?.size ?? 0) + (await lstat(join(path, 'lair.sqlite'))).size;
      for (const item of manifest.files) {
        if (typeof item.path !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
          bytes = NaN;
          break;
        }
        bytes += item.size;
      }
      if (!Number.isSafeInteger(bytes) || bytes < 0) continue;
      candidate.backup = { path, createdAt: manifest.createdAt, ok: manifest.ok, restorable, bytes };
      entries.push(candidate);
    } catch { /* Leave unreadable backups alone. */ }
  }
  const created = (entry: Candidate) => entry.backup ? Date.parse(entry.backup.createdAt) : -Infinity;
  return entries.sort((a, b) => created(b) - created(a)
    || b.path.localeCompare(a.path, 'en', { numeric: true }));
}

export async function listAutoBackups(folder: string): Promise<AutoBackup[]> {
  return (await scan(folder)).flatMap(entry => entry.backup ?? []);
}

export async function goodCopy(folder: string, relPath: string, sha256: string): Promise<string | null> {
  for (const backup of await listAutoBackups(folder)) {
    const match = await matchingBackupFile(backup.path, relPath, sha256).catch(() => null);
    if (match) return match.file;
  }
  return null;
}

async function removeCandidate(folder: string, entry: Candidate): Promise<void> {
  const { path } = entry;
  if (dirname(path) !== folder || !AUTO_NAME.test(basename(path))) return;
  const info = await lstat(path);
  if (!info.isDirectory() || info.dev !== entry.dev || info.ino !== entry.ino || await realpath(path) !== path) return;
  if (!entry.backup) {
    try { await lstat(join(path, 'manifest.json')); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
  }
  await rm(path, { recursive: true });
}

/**
 * Keep the newest `keep` backups that can be restored. An older or broken one goes, unless it is the newest that still holds
 * a good copy of a file missing from the backup just made.
 */
async function prune(folder: string, entries: Candidate[], newest: RecordsBackup, keep: number): Promise<void> {
  const manifest = await readManifestObject(join(newest.path, 'manifest.json'));
  if (!manifest || !Array.isArray(manifest.absent)) return;
  let absent = manifest.absent as AbsentFile[];
  const created = Date.parse(String(manifest.createdAt));
  let kept = newest.integrity === 'ok' && newest.matchesSource ? 1 : 0;
  for (const entry of entries) {
    if (!entry.backup || Date.parse(entry.backup.createdAt) > created) continue;
    const left: AbsentFile[] = [];
    for (const file of absent) {
      // Only a file that is certainly not there or different counts as absent.
      const match = await matchingBackupFile(entry.path, file.path, file.sha256).catch(error => (error as NodeJS.ErrnoException).code !== 'ENOENT');
      if (!match) left.push(file);
    }
    const needed = left.length < absent.length;
    absent = left;
    if (entry.backup.restorable && ++kept <= keep) continue;
    if (!needed) await removeCandidate(folder, entry);
  }
}

/** Bytes a first backup has to copy besides the database. */
async function liveBytes(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (!info || info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.size;
  let sum = 0;
  for (const name of await readdir(path)) sum += await liveBytes(join(path, name));
  return sum;
}

/** Remove what an interrupted backup left. The app runs one backup at a time and holds the lock of the data folder. */
async function removeUnfinished(folder: string): Promise<Candidate[]> {
  const entries = await scan(folder);
  for (const entry of entries) if (!entry.backup) await removeCandidate(folder, entry);
  return entries.filter(entry => entry.backup);
}

export async function runAutoBackup(store: SessionStore, job: BackupJob, keep: number): Promise<RecordsBackup> {
  const data = await realpath(store.directory);
  const folder = autoBackupFolder(data);
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!await realFolder(folder)) throw new WireError(wire('wireRecords.backup.destinationReal'));
  const entries = await removeUnfinished(folder);
  const previous = entries[0]?.path;
  let need = (await lstat(join(data, 'lair.sqlite'))).size + SPARE_BYTES;
  if (!previous) for (const name of [...COPIED_FOLDERS, 'archive']) need += await liveBytes(join(data, name));
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < need) throw new WireError(wire('wireRecords.backup.spaceLow'));
  try {
    const result = await createRecordsBackup(store, folder, 'auto', job, undefined, previous);
    await prune(folder, entries, result, keep);
    return result;
  } catch (error) {
    // A half copy can be large. Retrying must not add one each time.
    await removeUnfinished(folder).catch(() => undefined);
    throw error;
  }
}
