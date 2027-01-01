// Finish the backup made before an update once the app is open. Until then it shares files with the data folder by link and leaves out result files
// the database copy already answers for, so an update can be rolled back from it at any time.
import { open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { Snapshot } from '../shared/contracts';
import { logLine } from './app-log';
import { checkpoints } from './checkpoint-native';
import { checked } from './store-native-backup';
import { BackupJob, fileResult, publishManifest, readManifestObject, syncDirectory, upgradeBackupFolder, upgradeBackupName, type CopiedFile } from './backup';

/** Leave the first moments after the start to the screen. */
const FINISH_DELAY_MS = 10_000;
const OUTCOME = /^([0-9a-f-]{36})-[0-9a-f-]{36}\.json$/i;
/** Another program on Windows, such as a virus scanner, can hold a new file for a moment. The final undefined stops retries. */
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_MS = [25, 50, 100, 200, undefined];

/** Finished manifests can be large, and only an unfinished one starts with this field. */
async function startsUnfinished(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try { return /^\{\s*"unfinished"/.test((await handle.read(Buffer.alloc(64), 0, 64, 0)).buffer.toString('utf8')); }
  finally { await handle.close(); }
}

async function finishRename(temp: string, target: string, error?: NodeJS.ErrnoException): Promise<void> {
  for (const wait of RENAME_RETRY_MS) {
    if (!error) {
      try { await rename(temp, target); return; }
      catch (cause) { error = cause as NodeJS.ErrnoException; }
    }
    if (wait === undefined || !RENAME_BUSY.has(error.code ?? '')) throw error;
    await pause(wait);
    error = undefined;
  }
}

/** Returns false when the backup was already finished. */
export async function finishUpgradeBackup(dataDirectory: string, folder: string, job: BackupJob): Promise<boolean> {
  const file = join(folder, 'manifest.json');
  if (!await startsUnfinished(file)) return false;
  const manifest = await readManifestObject(file);
  if (!Array.isArray((manifest?.unfinished as { outcomes?: unknown } | undefined)?.outcomes)) return false;
  await rm(`${file}.tmp`, { force: true });
  const api = checkpoints();
  const flag = new api.PruvCancel();
  const cancel = () => flag.cancel();
  const folders = new Set<string>();
  const outcomes: CopiedFile[] = [];
  let raw = JSON.stringify(manifest);
  let next = 0;
  job.signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      job.checkpoint();
      const step = await api.bkFinishUpgrade(flag, dataDirectory, folder, raw, next, process.platform === 'darwin');
      const { io, revision, temp, target } = step;
      let retry: NodeJS.ErrnoException | undefined;
      try { fileResult(io, job); }
      catch (error) {
        if (io.why.call !== 'rename') throw error;
        retry = error as NodeJS.ErrnoException;
      }
      for (const dir of io.folders) folders.add(dir);
      if (checked(revision).message) raw = revision.message;
      // Publish a changed digest before replacing the link, even if stopping.
      if (!step.done && revision.message) await publishManifest(folder, JSON.parse(raw));
      if (temp) await finishRename(temp, target, retry).catch((error: NodeJS.ErrnoException) => {
        if (!step.outcome || error.code !== 'ENOENT') throw error;
        io.files.pop();
      });
      for (const item of io.files) outcomes.push(item);
      if (step.done) break;
      next = step.next;
    }
  } finally { job.signal.removeEventListener('abort', cancel); }
  for (const path of folders) await syncDirectory(path);
  job.checkpoint();
  const complete = JSON.parse(raw) as { files: CopiedFile[] };
  for (const item of outcomes) complete.files.push(item);
  await publishManifest(folder, complete);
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
