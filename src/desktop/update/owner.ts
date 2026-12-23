// Distinguish live update lock owners and helpers from reused PIDs without Electron.
import { execFile, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requireAssets } from '../assets-native';
import { procStatOf, type StatRead } from '../linux-relaunch';
import type { UpdateJob } from './types';
import { systemPowerShellPath } from '../../backend/windows-system';

export type LinuxStart = { kind: 'start'; ms: number } | { kind: 'gone' } | { kind: 'unknown' };

/**
 * Linux start time in integer milliseconds combines /proc/stat btime in seconds with /proc/<pid>/stat starttime in 10 ms ticks (USER_HZ 100).
 * Return gone for absent processes or zombies and unknown for other read or parse failures. Share procStatOf from linux-relaunch via an argument.
 * Keep this function self-contained because helper-linux.ts embeds its source for exact start time comparisons.
 */
export function linuxStartOf(read: (path: string) => string, pid: number, statOf: (read: (path: string) => string, pid: number) => StatRead,
  clock: (startTicks: number, bootTimeSecs: number) => number): LinuxStart {
  const stat = statOf(read, pid);
  if (stat.result === 'gone') return { kind: 'gone' };
  if (stat.result !== 'alive' || !/^[0-9]+$/.test(stat.start)) return { kind: 'unknown' };
  let boot: RegExpExecArray | null;
  try { boot = /^btime\s+([0-9]+)\s*$/m.exec(read('/proc/stat')); } catch { return { kind: 'unknown' }; }
  if (!boot) return { kind: 'unknown' };
  const ticks = Number(stat.start);
  const seconds = Number(boot[1]);
  const ms = clock?.(ticks, seconds) ?? seconds * 1000 + ticks * 10;
  return ms >= 0 && Number.isSafeInteger(ms) ? { kind: 'start', ms: ms } : { kind: 'unknown' };
}

// Only standalone scripts omit clock. The app requires the native clock.
const processStart = (ticks: number, boot: number) => requireAssets().processStart(ticks, boot);

function readUtf8(path: string): string {
  return readFileSync(path, 'utf8');
}

/** Asynchronous linuxStartOf reads both files with fs/promises before using the same parser. */
async function linuxStartAsync(pid: number): Promise<LinuxStart> {
  const files = new Map<string, { text: string } | { error: unknown }>();
  for (const path of [`/proc/${pid}/stat`, '/proc/stat']) {
    try { files.set(path, { text: await readFile(path, 'utf8') }); } catch (error) { files.set(path, { error }); }
    // Skip /proc/stat for missing processes.
    const got = files.get(path);
    if (got && 'error' in got) break;
  }
  return linuxStartOf(path => {
    const got = files.get(path);
    if (got && 'text' in got) return got.text;
    throw got ? got.error : new Error(path);
  }, pid, procStatOf, processStart);
}

/** Determine claim state from helper.claim ({pid,start}) and the PID's current start time. */
function linuxClaimOf(text: string, lookup: (pid: number) => LinuxStart | Promise<LinuxStart>): ClaimState | Promise<ClaimState> {
  let claim: { pid?: unknown; start?: unknown };
  try { claim = JSON.parse(text) as typeof claim; } catch { return 'unknown'; }
  const pid = claim?.pid;
  const start = claim?.start;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || typeof start !== 'number') return 'unknown';
  const decide = (found: LinuxStart): ClaimState => observedClaim('linux', found.kind, found.kind === 'start' ? found.ms : 0, start);
  const found = lookup(pid);
  return found instanceof Promise ? found.then(decide) : decide(found);
}

const CLAIMS = ['unknown', 'held', 'free', 'absent'] as const;
function observedClaim(probe: 'mac' | 'win' | 'linux', status: string, actual = 0, saved = 0): ClaimState {
  const result = requireAssets().claimResult(probe, status, actual, saved);
  return CLAIMS[result];
}

function readErrorState(error: unknown): ClaimState {
  return observedClaim('linux', (error as NodeJS.ErrnoException).code ?? '');
}

/** Check PID existence, counting EPERM as evidence that the process exists. */
export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

let ownStart: number | null | undefined;

/** Return this process's OS start time in milliseconds or null when unknown. Avoid estimates. */
export function ownStartMs(): number | null {
  if (ownStart !== undefined) return ownStart;
  // Read /proc once using the same function as the Linux helper and cache the value.
  if (process.platform === 'linux') {
    const found = linuxStartOf(readUtf8, process.pid, procStatOf, processStart);
    ownStart = found.kind === 'start' ? found.ms : null;
    return ownStart;
  }
  const read = (process as { getCreationTime?: () => number | null }).getCreationTime;
  let value: number | null = null;
  if (typeof read === 'function') {
    try {
      const got = read.call(process);
      if (typeof got === 'number' && Number.isFinite(got)) value = got;
    } catch { /* Leave unreadable values unknown. */ }
  }
  ownStart = value;
  return ownStart;
}

/** Compare process starts allowing for macOS ps truncation to seconds. Linux integer values from the same function must match exactly. */
export function sameStart(a: number, b: number): boolean {
  const exact = process.platform === 'linux';
  return requireAssets().sameStart(a, b, exact);
}

export type StartLookup = { kind: 'start'; ms: number } | { kind: 'gone' } | { kind: 'foreign' } | { kind: 'unknown' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function macStart(pid: number): Promise<StartLookup> {
  return new Promise(resolve => {
    try {
      execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: 2000, encoding: 'utf8' }, (error, stdout) => {
        const text = String(stdout ?? '').trim();
        // ps exits 1 with empty output for missing PIDs. Treat timeouts, launch failures and failures with output as unknown.
        if (error) {
          const gone = (error as { code?: unknown }).code === 1 && !error.killed && !error.signal && !text;
          resolve(gone ? { kind: 'gone' } : { kind: 'unknown' });
          return;
        }
        // Successful ps returns the start time for a live PID.
        if (!text) { resolve({ kind: 'unknown' }); return; }
        const match = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text);
        const month = match ? MONTHS.indexOf(match[1]!) : -1;
        if (!match || month < 0) { resolve({ kind: 'unknown' }); return; }
        resolve({ kind: 'start', ms: Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) });
      });
    } catch { resolve({ kind: 'unknown' }); }
  });
}

function windowsStart(pid: number): Promise<StartLookup> {
  const script = `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}) } catch [System.ArgumentException] { 'gone'; exit 0 } catch { 'error'; exit 0 }; try { 'start ' + [System.DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch { $e = $_.Exception; while ($null -ne $e.InnerException -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }; if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) { 'denied' } elseif ($e -is [System.InvalidOperationException]) { 'gone' } else { 'error' } }`;
  return new Promise(resolve => {
    try {
      execFile(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        if (error) { resolve({ kind: 'unknown' }); return; }
        const text = String(stdout ?? '').trim();
        const match = /^start (\d+)$/.exec(text);
        if (match) { resolve({ kind: 'start', ms: Number(match[1]) }); return; }
        // Access denied indicates another user or system process because same-user app instances are readable.
        resolve(text === 'gone' ? { kind: 'gone' } : text === 'denied' ? { kind: 'foreign' } : { kind: 'unknown' });
      });
    } catch { resolve({ kind: 'unknown' }); }
  });
}

/** Read the process start time from the OS for this PID. */
export function startOf(pid: number): Promise<StartLookup> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ kind: 'unknown' });
  if (process.platform === 'darwin') return macStart(pid);
  if (process.platform === 'win32') return windowsStart(pid);
  if (process.platform === 'linux') return linuxStartAsync(pid);
  return Promise.resolve({ kind: 'unknown' });
}

export type ClaimState = 'held' | 'free' | 'absent' | 'unknown';

// Shared sync and async macOS claim probe. Shared locks allow concurrent app probes and conflict only with the helper's exclusive lock.
const MAC_CLAIM_TEST = 'zmodload zsh/system || exit 5; zsystem flock -r -t 0.1 -f fd -- "$1" 2>/dev/null';

/** A Windows sharing violation indicates an exclusive helper claim. This synchronous check is fast. */
function windowsClaim(path: string): ClaimState {
  try {
    closeSync(openSync(path, 'r'));
    return 'free';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return observedClaim('win', code ?? '');
  }
}

/** Inspect helper.claim. Return held for an active claim and free for an existing unheld file. This rare path blocks the macOS main process. */
export function claimState(workDir: string): ClaimState {
  const path = join(workDir, 'helper.claim');
  // On Linux compare the exclusively created claim's {pid,start} with the PID's current start time.
  if (process.platform === 'linux') {
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch (error) { return readErrorState(error); }
    return linuxClaimOf(text, pid => linuxStartOf(readUtf8, pid, procStatOf, processStart)) as ClaimState;
  }
  if (!existsSync(path)) return 'absent';
  if (process.platform === 'win32') return windowsClaim(path);
  if (process.platform === 'darwin') {
    const run = spawnSync('/bin/zsh', ['-fc', MAC_CLAIM_TEST, 'lair-claim', path], { timeout: 3000, stdio: 'ignore' });
    // zsh releases the probe's shared lock on exit. Code 2 indicates a wait timeout due to the helper's exclusive lock.
    return observedClaim('mac', String(run.status));
  }
  return 'unknown';
}

/** Asynchronous claimState keeps macOS zsh execution off the main thread. */
export function claimStateAsync(workDir: string): Promise<ClaimState> {
  const path = join(workDir, 'helper.claim');
  if (process.platform === 'linux') {
    return readFile(path, 'utf8').then(text => linuxClaimOf(text, linuxStartAsync), readErrorState);
  }
  if (!existsSync(path)) return Promise.resolve('absent');
  if (process.platform === 'win32') return Promise.resolve(windowsClaim(path));
  if (process.platform !== 'darwin') return Promise.resolve('unknown');
  return new Promise<string | null>(resolve => {
    try {
      execFile('/bin/zsh', ['-fc', MAC_CLAIM_TEST, 'lair-claim', path], { timeout: 3000 }, error => {
        if (!error) { resolve('0'); return; }
        // Code 2 means the helper's exclusive lock outlasted the wait. Treat a killed probe timeout as unknown.
        resolve(!error.killed && typeof error.code === 'number' ? String(error.code) : '');
      });
    } catch { resolve(null); }
  }).then(status => status === null ? 'unknown' : observedClaim('mac', status));
}

export type HelperState = 'running' | 'starting' | 'unverified' | 'gone';

/** A held claim means running. For missing or unreadable claims, assume a legacy helper and check only its PID. */
export function helperState(workDir: string, job: UpdateJob): HelperState {
  return helperStateOf(claimState(workDir), job);
}

/** Determine helper status from the claim and job record. */
export function helperStateOf(claim: ClaimState, job: Pick<UpdateJob, 'stage' | 'helperPid'>): HelperState {
  const action = requireAssets().helperProbe(claim, job.stage);
  if (action === 1) return 'running';
  if (action === 0 || !pidAlive(job.helperPid)) return 'gone';
  return action === 2 ? 'starting' : 'unverified';
}
