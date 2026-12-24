// Finish the backup made before an update once the app is open. Until then it shares files with the data folder by link and leaves out result files
// the database copy already answers for, so an update can be rolled back from it at any time.
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { Snapshot } from '../shared/contracts';
import { logLine } from './app-log';
import { BackupJob, cloneFile, copyFile, publishManifest, readManifestObject, syncDirectory, upgradeBackupFolder, upgradeBackupName, type AbsentFile, type CopiedFile, type Unfinished } from './backup';

/** Leave the first moments after the start to the screen. */
const FINISH_DELAY_MS = 10_000;
const OUTCOME = /^([0-9a-f-]{36})-[0-9a-f-]{36}\.json$/i;
/** Another program on Windows, such as a virus scanner, can hold a new file for a moment. The final undefined stops retries. */
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_MS = [25, 50, 100, 200, undefined];

interface Manifest extends Record<string, unknown> { files: CopiedFile[]; absent: AbsentFile[]; ok: boolean; unfinished?: Unfinished }

/** Finished manifests can be large, and only an unfinished one starts with this field. */
async function startsUnfinished(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try { return /^\{\s*"unfinished"/.test((await handle.read(Buffer.alloc(64), 0, 64, 0)).buffer.toString('utf8')); }
  finally { await handle.close(); }
}

/** Copy under a temporary name and rename once synced, so a file under its final name is always complete. A leftover temporary file is dropped. */
async function copyInto(source: string, target: string, job: BackupJob, checked: (copied: { size: number; sha256: string }) => Promise<void> = async () => {}): Promise<{ size: number; sha256: string }> {
  const temp = join(dirname(target), `.${basename(target)}.copy`);
  await rm(temp, { force: true });
  const copied = (process.platform === 'darwin' ? await cloneFile(source, temp) : undefined) ?? await copyFile(source, temp, job);
  await checked(copied);
  for (const wait of RENAME_RETRY_MS) {
    try { await rename(temp, target); break; } catch (error) {
      if (wait === undefined || !RENAME_BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await pause(wait);
    }
  }
  return copied;
}

type Group = { verified: number; missing: string[]; referencedCopies?: number; referenced?: number };

/** Another program changed the file in place after the backup was made, so the backup no longer holds the content it listed. A file already reported as differing from the records is not counted again. */
function noteChanged(manifest: Manifest, file: CopiedFile, copied: { size: number; sha256: string }): void {
  manifest.ok = manifest.unfinished!.ok = false;
  if (!manifest.absent.some(item => item.path === file.path)) {
    manifest.absent.push({ path: file.path, sha256: file.sha256 });
    const group = manifest[file.path.startsWith('attachments/') ? 'attachments' : file.path.startsWith('packs/') ? 'packs' : 'projectSources'] as Group;
    if (/^(attachments|packs|project-sources)\//.test(file.path)) { group.missing.push(file.path); if (!file.unchecked) group.verified--; }
  }
  Object.assign(file, copied);
}

/** Returns false when the backup was already finished. */
export async function finishUpgradeBackup(dataDirectory: string, folder: string, job: BackupJob): Promise<boolean> {
  const file = join(folder, 'manifest.json');
  if (!await startsUnfinished(file)) return false;
  const manifest = await readManifestObject(file) as Manifest | null;
  if (!manifest || !Array.isArray(manifest.unfinished?.outcomes)) return false;
  await rm(`${file}.tmp`, { force: true });
  const folders = new Set<string>();
  for (const item of manifest.files) {
    job.checkpoint();
    const path = join(folder, ...item.path.split('/'));
    const linked = (await lstat(path)).nlink > 1;
    if (!linked && !item.unchecked) continue;
    const check = async (copied: { size: number; sha256: string }) => {
      if (copied.sha256 !== item.sha256) {
        // Record the new content before it replaces the link. A stop in between then leaves a manifest that matches the file.
        noteChanged(manifest, item, copied);
        delete item.unchecked;
        await publishManifest(folder, manifest);
      }
      delete item.unchecked;
    };
    if (linked) await copyInto(path, path, job, check);
    // The app has removed its own name of the file since, or an earlier run made the copy.
    else await check(await copyFile(path, undefined, job));
    folders.add(dirname(path));
  }
  const outcomes = join(folder, 'outcomes');
  if (manifest.unfinished!.outcomes.length) { await mkdir(outcomes, { recursive: true, mode: 0o700 }); folders.add(folder).add(outcomes); }
  for (const name of manifest.unfinished!.outcomes) {
    job.checkpoint();
    if (!OUTCOME.test(name)) continue;
    const target = join(outcomes, name);
    // A file an earlier run finished stays. One missing from the data folder is no loss, because the database copy holds its answer.
    const copied = await copyFile(target, undefined, job).catch(() => copyInto(join(dataDirectory, 'outcomes', name), target, job))
      .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return; throw error; });
    if (copied) manifest.files.push({ path: `outcomes/${name}`, ...copied });
  }
  for (const path of folders) await syncDirectory(path);
  job.checkpoint();
  for (const name of ['attachments', 'packs', 'projectSources']) {
    const group = manifest[name] as Group;
    group.verified = (group.referencedCopies ?? group.referenced)! - group.missing.length;
  }
  manifest.ok = manifest.unfinished!.ok;
  delete manifest.unfinished;
  await publishManifest(folder, manifest);
  return true;
}

export interface UpgradeBackupsDeps {
  directory: string;
  /** Keep every result file until the returned function is called. */
  hold(): () => void;
  /** Whether the conversation still exists, in the trash included. */
  known(sessionId: string): boolean;
  removeOutcomes(sessionId: string): void;
}

/** The folder of pre-update backups: the latest one for the settings screen, and finishing those that were left open. */
export class UpgradeBackups {
  folder = '';
  latest: Snapshot['about']['upgradeBackup'] = null;
  private names: string[] = [];
  private release: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private job = new BackupJob();
  private running: Promise<void> = Promise.resolve();
  constructor(private readonly deps: UpgradeBackupsDeps) {}

  /** Find the latest pre-update backup by timestamped name in creation order. A missing directory means no backup. */
  async find(): Promise<void> {
    this.folder = upgradeBackupFolder(await realpath(this.deps.directory).catch(() => this.deps.directory));
    try {
      this.names = (await readdir(this.folder, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && upgradeBackupName(entry.name)).map(entry => entry.name).sort();
      const name = this.names.at(-1);
      this.latest = name ? { name, path: join(this.folder, name), ...upgradeBackupName(name)! } : null;
    } catch { this.latest = null; }
    this.start();
  }

  start(): void {
    if (!this.names.length || this.timer) return;
    this.release ??= this.deps.hold();
    this.job = new BackupJob();
    this.timer = setTimeout(() => { this.running = this.finish(this.job); }, FINISH_DELAY_MS);
    this.timer.unref();
  }

  /** Stop after the file at hand. The next start goes on from there. */
  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.job.requestAbort();
    await this.running;
  }

  /** After a failure the result files stay for the rest of this run, and the next start tries again. */
  private async finish(job: BackupJob): Promise<void> {
    let failed = false;
    let finished = false;
    for (const name of this.names) {
      const started = Date.now();
      try {
        if (!await finishUpgradeBackup(this.deps.directory, join(this.folder, name), job)) continue;
        finished = true;
        logLine('backend', `upgrade backup finished in ${Date.now() - started}ms: ${name}`);
      } catch (error) {
        if (job.state === 'aborted') return;
        // A folder without a manifest is a backup that failed before its update. Nothing waits for it.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (error as NodeJS.ErrnoException).path === join(this.folder, name, 'manifest.json')) continue;
        failed = true;
        logLine('backend', `upgrade backup not finished: ${name}: ${error}`);
      }
    }
    if (failed) return;
    this.names = [];
    this.release?.();
    this.release = undefined;
    if (!finished) return;
    // A conversation deleted for good while its files were held, before a restart included.
    const names = await readdir(join(this.deps.directory, 'outcomes')).catch(() => []);
    for (const id of new Set(names.map(name => OUTCOME.exec(name)?.[1]))) if (id && !this.deps.known(id)) this.deps.removeOutcomes(id);
  }
}
