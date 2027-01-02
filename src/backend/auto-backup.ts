import { realpathSync } from 'node:fs';
import { lstat, mkdir, realpath, statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';
import type { RecordsBackup } from '../shared/contracts';
import type { SessionStore } from './store';
import { checkpoints } from './checkpoint-native';
import { MANIFEST_LIMIT, COPIED_FOLDERS, createRecordsBackup, fileResult, readManifestObject, type AbsentFile, type BackupJob } from './backup';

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

async function scan(folder: string, clean = false) {
  const api = checkpoints();
  const { entries, status } = await api.bkScanAuto(new api.PruvCancel(), folder, MANIFEST_LIMIT, clean);
  fileResult(status);
  if (clean && status.missing) throw new WireError(wire('wireRecords.backup.destinationReal'));
  return entries.filter(entry => Number.isFinite(Date.parse(entry.backup.createdAt)))
    .sort((a, b) => Date.parse(b.backup.createdAt) - Date.parse(a.backup.createdAt)
      || b.backup.path.localeCompare(a.backup.path, 'en', { numeric: true }));
}

export async function listAutoBackups(folder: string): Promise<AutoBackup[]> {
  return (await scan(folder)).map(entry => entry.backup);
}

export async function goodCopy(folder: string, relPath: string, sha256: string): Promise<string | null> {
  const api = checkpoints();
  return await api.bkGoodCopy(new api.PruvCancel(), await scan(folder), relPath, sha256) || null;
}

export async function runAutoBackup(store: SessionStore, job: BackupJob, keep: number): Promise<RecordsBackup> {
  const data = await realpath(store.directory);
  const folder = autoBackupFolder(data);
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const api = checkpoints();
  const entries = await scan(folder, true);
  const previous = entries[0]?.backup.path;
  let need = (await lstat(join(data, 'lair.sqlite'))).size + SPARE_BYTES;
  if (!previous) need += fileResult(await api.bkLiveBytes(new api.PruvCancel(), data, [...COPIED_FOLDERS, 'archive'])).value;
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < need) throw new WireError(wire('wireRecords.backup.spaceLow'));
  try {
    const result = await createRecordsBackup(store, folder, 'auto', job, undefined, previous);
    const manifest = await readManifestObject(join(result.path, 'manifest.json'));
    if (Array.isArray(manifest?.absent)) {
      const created = Date.parse(String(manifest.createdAt));
      const older = entries.filter(entry => !(Date.parse(entry.backup.createdAt) > created));
      const remaining = keep - (result.integrity === 'ok' && result.matchesSource ? 1 : 0);
      fileResult(await api.bkPrune(new api.PruvCancel(), folder, older, manifest.absent as AbsentFile[], remaining));
    }
    return result;
  } catch (error) {
    // A half copy can be large. Retrying must not add one each time.
    await scan(folder, true).catch(() => undefined);
    throw error;
  }
}
