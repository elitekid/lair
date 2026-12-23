// Update work directory and record files, independent of Electron.
import { requireAssets } from '../assets-native';
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { UpdateResult } from '../../shared/contracts';
import type { FailMark, HealthMark, JobStage, LockRecord, UpdateJob } from './types';
import { claimStateAsync, helperState, helperStateOf, ownStartMs, pidAlive, startOf } from './owner';
import { t } from '../../shared/i18n/desktop-system';

export function updateRoot(): string {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Lair Updates');
  if (process.platform === 'linux') {
    const state = process.env.XDG_STATE_HOME;
    return join(state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'), 'Lair Updates');
  }
  return join(homedir(), 'Library', 'Application Support', 'Lair Updates');
}

/** Resolved installation path. Use the .app three levels above the macOS executable or the containing directory on Windows. */
export function installPathOf(execPath: string, platform: NodeJS.Platform): string {
  const real = realpathSync(execPath);
  return platform === 'darwin' ? dirname(dirname(dirname(real))) : dirname(real);
}

export function workDirFor(installPath: string): string {
  // Hash lowercase Windows paths for case insensitivity. Legacy hash directories stay in place, requiring manual installation of the first corrected build without resuming old jobs.
  const key = process.platform === 'win32' ? installPath.toLowerCase() : installPath;
  const dir = join(updateRoot(), requireAssets().digestBytes(Buffer.from(key)).slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writable(path: string): boolean {
  try { accessSync(path, constants.W_OK); return true; } catch { return false; }
}

/** For unsupported install locations return a kind and text function that uses the current UI language on each call. Otherwise return null. */
export function installProblem(installPath: string, platform: NodeJS.Platform): { kind: 'translocated' | 'in-disk-image' | 'not-writable'; text: () => string } | null {
  const normalized = installPath.replace(/\\/g, '/');
  const parent = dirname(installPath);
  const place = requireAssets().installPlace(normalized, platform === 'darwin');
  if (place === 1) return { kind: 'translocated', text: () => t('desktopSystem.update.translocated') };
  if (writable(parent)) return null;
  if (place === 2) {
    return { kind: 'in-disk-image', text: () => t('desktopSystem.update.inDiskImage') };
  }
  return { kind: 'not-writable', text: () => t('desktopSystem.update.notWritable', { path: parent }) };
}

function lockPid(path: string): number {
  try { return Number((JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid); } catch { return 0; }
}

// Track lock paths held by this instance to verify ownership even when the PID matches.
const heldLocks = new Set<string>();

/** Transfer or create the lock for the installing helper. Use its claim to identify it without a start time. */
export function handOverLock(workDir: string, pid: number): void {
  heldLocks.delete(join(workDir, 'lock'));
  writeJson(join(workDir, 'lock'), { pid, startedAt: new Date().toISOString() });
}

/** Check whether the recorded owner still holds the PID. Skip start time lookup when probe is false. */
async function lockAlive(workDir: string, path: string, record: LockRecord, probe: boolean, api: ReturnType<typeof requireAssets>): Promise<boolean> {
  const pid = Number(record.pid);
  const alive = pidAlive(pid);
  const own = pid === process.pid;
  const held = own && heldLocks.has(path);
  const clock = Number.isFinite(record.start);
  const action = api.lockProbe(alive, own, held, clock, probe);
  if (action < 2) return action === 1;
  if (action === 2 && typeof record.start === 'number') {
    const saved = record.start;
    const found = await startOf(pid);
    return api.lockClock(found.kind, found.kind === 'start' ? found.ms : 0, saved, process.platform === 'linux');
  }
  // For locks without start times, check the claim for helper handoffs or only the PID for legacy app locks.
  const job = readJob(workDir);
  if (job && job.helperPid === pid) return helperStateOf(await claimStateAsync(workDir), job) !== 'gone';
  return true;
}

/**
 * Create lock exclusively. Return null for a held helper claim or live owner. Remove dead owners' locks and retry.
 * With probe enabled, compare recorded and OS start times to detect PID reuse.
 * Probe claims asynchronously to keep the main process responsive.
 */
export async function acquireLock(workDir: string, options: { probe?: boolean } = {}): Promise<{ release(): void } | null> {
  const path = join(workDir, 'lock');
  const probe = options.probe ?? false;
  const api = requireAssets();
  for (let attempt = 0; attempt < 2; attempt++) {
    // A running helper blocks acquisition even if the lock file is missing.
    if (await claimStateAsync(workDir) === 'held') return null;
    try {
      const fd = openSync(path, 'wx', 0o600);
      const start = ownStartMs();
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...(start !== null ? { start } : {}) })); } finally { closeSync(fd); }
      heldLocks.add(path);
      // Delete only locks still owned by this instance, preserving helper handoffs.
      return { release: () => { heldLocks.delete(path); if (lockPid(path) === process.pid) rmSync(path, { force: true }); } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let record: LockRecord = { pid: 0, startedAt: '' };
      let raw: string;
      try { raw = readFileSync(path, 'utf8'); } catch (readError) {
        // Retry creation if the lock disappeared. Preserve unreadable locks because ownership is unknown.
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return null;
      }
      try {
        const parsed = JSON.parse(raw) as LockRecord | null;
        if (parsed && typeof parsed === 'object') record = parsed;
      } catch { /* Treat corrupt locks as stale. */ }
      if (await lockAlive(workDir, path, record, probe, api)) return null;
      // Preserve the lock if a helper restarted or another instance acquired it during start time lookup.
      const claim = await claimStateAsync(workDir);
      if (claim === 'held') return null;
      let again: string | null = null;
      try { again = readFileSync(path, 'utf8'); } catch { /* Return null on read failure. */ }
      if (!api.releaseStale(claim, again === raw)) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

async function readJsonAsync<T>(path: string): Promise<T | null> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; } catch { return null; }
}

export function readJob(workDir: string): UpdateJob | null {
  return readJson<UpdateJob>(join(workDir, 'job.json'));
}

/** Asynchronous readJob keeps the main process responsive. */
export function readJobAsync(workDir: string): Promise<UpdateJob | null> {
  return readJsonAsync<UpdateJob>(join(workDir, 'job.json'));
}

/** Helper application stages shared with startup recovery in resume.ts. */
export const ACTIVE_STAGES: readonly JobStage[] = ['helper-started', 'waiting-exit', 'swapped', 'launched'];

/**
 * Attempt cleanup of another job's stale apply record. Return a blocking reason or null to allow a new job.
 * Block if the helper holds a claim or may still be alive (starting or legacy PID). Otherwise inspect installed and previous build paths.
 * If only the previous build remains, block without changes because swapping was interrupted. Otherwise finalize the job as failed and proceed.
 */
export function settleStaleJob(workDir: string, nextJobId?: string): string | null {
  const current = readJob(workDir);
  if (!current) return null;
  const same = current.jobId === nextJobId;
  const api = requireAssets();
  const decide = (helper: string, installed: boolean, previous: boolean) =>
    api.staleJob(current.stage, same, ACTIVE_STAGES, helper, installed, previous);
  if (decide('', false, false) === 0) return null;
  const state = helperState(workDir, current);
  const installed = state === 'gone' && existsSync(current.installPath);
  const previous = state === 'gone' && !installed && !!current.previousPath && existsSync(current.previousPath);
  const action = decide(state, installed, previous);
  if (action === 2) return t('desktopSystem.update.otherJobActive', { id: current.jobId });
  if (action === 3) return t('desktopSystem.update.swapStopped', { path: current.previousPath! });
  writeJson(join(workDir, 'job.json'), { ...current, stage: 'failed', stamps: { ...current.stamps, failed: new Date().toISOString() } });
  return null;
}

/** Preserve another applying job only for a live helper or interrupted swap. Mark stopped helper jobs failed before overwriting. */
export function writeJob(workDir: string, job: UpdateJob): void {
  const why = settleStaleJob(workDir, job.jobId);
  if (why) throw new Error(why);
  writeJson(join(workDir, 'job.json'), job);
}

export function readResult(workDir: string): (UpdateResult & { shown?: boolean }) | null {
  return readJson<UpdateResult & { shown?: boolean }>(join(workDir, 'result.json'));
}

/** Use result.json modification time to detect new results at runtime. Return 0 if absent. */
export function resultMtime(workDir: string): number {
  try { return statSync(join(workDir, 'result.json')).mtimeMs; } catch { return 0; }
}

/** Asynchronous readResult. */
export function readResultAsync(workDir: string): Promise<(UpdateResult & { shown?: boolean }) | null> {
  return readJsonAsync<UpdateResult & { shown?: boolean }>(join(workDir, 'result.json'));
}

/** Asynchronous resultMtime. */
export async function resultMtimeAsync(workDir: string): Promise<number> {
  try { return (await stat(join(workDir, 'result.json'))).mtimeMs; } catch { return 0; }
}

export function writeResult(workDir: string, result: UpdateResult): void {
  writeJson(join(workDir, 'result.json'), result);
}

export function markResultShown(workDir: string): void {
  const result = readResult(workDir);
  if (result) writeJson(join(workDir, 'result.json'), { ...result, shown: true });
}

export function writeHealth(workDir: string, mark: HealthMark): void {
  writeJson(join(workDir, `health-${mark.jobId}.json`), mark);
}

export function writeFail(workDir: string, mark: FailMark): void {
  writeJson(join(workDir, `fail-${mark.jobId}.json`), mark);
}

/** Read this job's stage names from the helper's move-log.json. Return an empty set if missing or for a different job. */
export function readMoveSteps(workDir: string, jobId: string): ReadonlySet<string> {
  const log = readJson<{ jobId?: unknown; steps?: unknown }>(join(workDir, 'move-log.json'));
  if (!log || log.jobId !== jobId || typeof log.steps !== 'object' || log.steps === null) return new Set();
  return new Set(Object.keys(log.steps));
}

/** Count handoffs for the same job in resume-<job ID>.json to prevent loops. */
export interface ResumeMark { jobId: string; count: number; at: string }

export function readResume(workDir: string, jobId: string): ResumeMark | null {
  const mark = readJson<ResumeMark>(join(workDir, `resume-${jobId}.json`));
  if (!mark) return null;
  const valid = requireAssets().validMark(mark.jobId === jobId, Number.isFinite(mark.count));
  return valid ? mark : null;
}

export function writeResume(workDir: string, mark: ResumeMark): void {
  writeJson(join(workDir, `resume-${mark.jobId}.json`), mark);
}

/** Compare the installed inode with the staged inode recorded before swap in swap-<job ID>.ino. Return false for missing or unreadable markers. */
export function swapMarkMatches(workDir: string, job: Pick<UpdateJob, 'jobId' | 'installPath'>): boolean {
  const api = requireAssets();
  try {
    const marked = readFileSync(join(workDir, `swap-${job.jobId}.ino`), 'utf8').trim();
    if (!marked) return false;
    const inode = String(statSync(job.installPath).ino);
    return api.sameIdentity(marked, inode);
  } catch { return false; }
}

/** Clear the previous process's health marker to prevent false success on this launch. */
export function clearHealth(workDir: string, jobId: string): void {
  rmSync(join(workDir, `health-${jobId}.json`), { force: true });
}

/** Staging, previous build and failed new build paths under one parent. */
/** Track staging directories for this installation with empty staged/<job ID> files. Create on download and refresh timestamps on verification.
 * Startup cleanup uses these markers after job records change. Leave jobs with helper scripts to their helpers. */
export function stagedMarkDir(workDir: string): string {
  return join(workDir, 'staged');
}

/** Job helper script filename (helper-<job ID>.ps1, .cjs or .zsh). apply.ts writes it and startup cleanup checks it for handoff. */
export function helperScriptName(jobId: string, ext: 'ps1' | 'cjs' | 'zsh'): string {
  return `helper-${jobId}.${ext}`;
}

export function stagingPaths(installPath: string, jobId: string, platform: NodeJS.Platform): { stagingDir: string; previousPath: string; failedPath: string } {
  void platform;
  const parent = dirname(installPath);
  const name = basename(installPath);
  return {
    stagingDir: join(parent, `.lair-update-${jobId}`),
    previousPath: join(parent, '.lair-previous', name),
    failedPath: join(parent, `.lair-failed-${jobId}`, name),
  };
}
