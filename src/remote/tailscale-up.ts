/**
 * Start Tailscale and sign in locally by running tailscale up without arguments and reading the login.tailscale.com URL.
 * Stop our child when the URL appears and confirm exit before returning. The daemon continues login.
 * On Windows, tailscaled cancels login when no active LocalAPI requests remain. Start the tray app (tailscale-ipn.exe)
 * if needed, return the URL immediately and leave the child running in the background
 * until it exits, reaches 10 minutes, a new call arrives or the app quits.
 * A newly started tray app can cancel login. Limit the first up to 15 s in that case and retry once if no URL appears.
 * Use Start-Process via launchWindowsUnattached so the tray app does not inherit Lair's listening socket handles.
 * Avoid tailscale login because it switches to a blank profile. Use only tailscaleBinary's fixed absolute path.
 * Include the URL only in the result. Keep it out of logs and exceptions. Use Node without Electron.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launchWindowsUnattached } from '../backend/windows-system';
import { t } from '../shared/i18n/desktop-remote';
import type { RemoteHostResult } from './shared';
import { readTailscaleJson, tailscaleBinary } from './tailscale-cli';
import { isApprovalUrl } from './tailscale-serve';

export type TailscaleUpResult = NonNullable<RemoteHostResult['tailscaleUp']>;

const UP_LIMIT_MS = 60_000;
/** A newly launched tray app can cancel the first login when connecting to the daemon. The URL usually appears within 2 s. */
const TRAY_FIRST_LIMIT_MS = 15_000;
/** Windows background child lifetime after returning the URL matches the UI's 10-minute login timeout. */
const WIN_BACKGROUND_LIMIT_MS = 10 * 60_000;
const TASKLIST_LIMIT_MS = 5000;
const KILL_GRACE_MS = 3000;
const OUTPUT_LIMIT = 256 * 1024;

interface Running { child: ChildProcess; exited: Promise<void> }

let inflight: Promise<TailscaleUpResult> | null = null;
let running: Running | null = null;
let closing = false;

function hasExited(child: ChildProcess): boolean { return child.exitCode !== null || child.signalCode !== null; }

/** Send kill, then SIGKILL after 3 s if needed. Wait up to another 3 s for close and clear all timers. */
async function stopChild(entry: Running): Promise<void> {
  const { child, exited } = entry;
  if (hasExited(child)) return;
  try { child.kill(); } catch { /* Already exited */ }
  let first: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise<void>(resolve => { first = setTimeout(resolve, KILL_GRACE_MS); })]);
  if (first) clearTimeout(first);
  if (hasExited(child)) return;
  try { child.kill('SIGKILL'); } catch { /* Already exited */ }
  let last: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise<void>(resolve => { last = setTimeout(resolve, KILL_GRACE_MS); })]);
  if (last) clearTimeout(last);
}

/** Stop remaining tailscale up children on app exit. */
export async function closeTailscaleUp(): Promise<void> {
  closing = true;
  const entry = running;
  if (entry) await stopChild(entry);
}

/** One user-facing reason with all URLs redacted, including login URLs. */
function reason(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, '[url]').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
}

function deniedHint(): string | null { return process.platform === 'win32' ? null : 'sudo tailscale up'; }

async function backendState(file: string): Promise<string | null> {
  try {
    const status = await readTailscaleJson(file, ['status', '--json']);
    return typeof status.BackendState === 'string' ? status.BackendState : null;
  } catch { return null; }
}

interface UpRun { out: string; err: string; code: number | null; loginUrl: string | null; timedOut: boolean }

function runUp(file: string, limitMs: number): { done: Promise<UpRun>; entry: Running } {
  const socket = process.env.LAIR_TAILSCALE_SOCKET;
  const child = spawn(file, [...(socket ? [`--socket=${socket}`] : []), 'up'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TAILSCALE_BE_CLI: '1' } });
  let out = '';
  let err = '';
  let loginUrl: string | null = null;
  let timedOut = false;
  let closed!: () => void;
  const exited = new Promise<void>(resolve => { closed = resolve; });
  const entry: Running = { child, exited };
  const done = new Promise<UpRun>(resolve => {
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let backgroundTimer: NodeJS.Timeout | null = null;
    const finish = (code: number | null) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (backgroundTimer) clearTimeout(backgroundTimer);
      if (running === entry) running = null;
      closed();
      resolve({ out, err, code, loginUrl, timedOut });
    };
    timer = setTimeout(() => { timedOut = true; void stopChild(entry); }, limitMs);
    const take = (target: 'out' | 'err') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (target === 'out') { if (out.length < OUTPUT_LIMIT) out += text; } else if (err.length < OUTPUT_LIMIT) err += text;
      if (loginUrl) return;
      const found = (out + '\n' + err).match(/https:\/\/[^\s"'<>]+/g)?.map(url => url.replace(/[.,;)]+$/, '')).find(isApprovalUrl);
      if (found) {
        loginUrl = found;
        if (process.platform === 'win32') {
          // Stopping the child would cancel daemon login. Return the URL immediately and keep the child running.
          if (timer) clearTimeout(timer);
          timer = null;
          backgroundTimer = setTimeout(() => { void stopChild(entry); }, WIN_BACKGROUND_LIMIT_MS);
          resolve({ out, err, code: null, loginUrl, timedOut: false });
          return;
        }
        // The daemon continues login. Stop only the child and wait for close, sending SIGKILL after 3 s.
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* Already exited */ } }, KILL_GRACE_MS);
        try { child.kill(); } catch { /* Already exited */ }
      }
    };
    child.stdout?.on('data', take('out'));
    child.stderr?.on('data', take('err'));
    child.on('error', error => { err += error.message; finish(null); });
    child.on('close', code => finish(code));
  });
  return { done, entry };
}

/** On Windows, start tailscale-ipn.exe if absent to maintain an active LocalAPI request. Ignore failures. */
async function launchTrayApp(file: string): Promise<boolean> {
  try {
    const tray = join(dirname(file), 'tailscale-ipn.exe');
    if (!existsSync(tray)) return false;
    const alreadyUp = await new Promise<boolean>(resolve => {
      try {
        execFile('tasklist', ['/FI', 'IMAGENAME eq tailscale-ipn.exe', '/FO', 'CSV', '/NH'],
          { windowsHide: true, timeout: TASKLIST_LIMIT_MS }, (error, stdout) => {
            resolve(!error && /tailscale-ipn\.exe/i.test(String(stdout)));
          });
      } catch { resolve(false); }
    });
    if (alreadyUp) return false;
    await launchWindowsUnattached(tray);
    return true;
  } catch { return false; /* Ignore launch failure */ }
}

async function work(): Promise<TailscaleUpResult> {
  const file = tailscaleBinary();
  if (!file) return { result: 'missing', detail: t('desktopRemote.tsUp.missing') };
  const isWindows = process.platform === 'win32';
  const state0 = await backendState(file);
  // Skip if already running.
  if (state0 === 'Running') return { result: 'running' };
  const launched = isWindows ? await launchTrayApp(file) : false;
  // Stop any previous background child before starting up again.
  if (running) await stopChild(running);
  // Avoid orphaning a new child if shutdown began during the wait.
  if (closing) return { result: 'error', detail: t('desktopRemote.tsUp.failed', { reason: 'closing' }) };
  const attempt = async (limitMs: number): Promise<UpRun> => {
    const { done, entry } = runUp(file, limitMs);
    running = entry;
    try { return await done; } finally { if (running === entry && hasExited(entry.child)) running = null; }
  };
  let ran = await attempt(launched ? TRAY_FIRST_LIMIT_MS : UP_LIMIT_MS);
  if (launched && !ran.loginUrl && ran.timedOut && !closing) {
    // The new tray app cancelled the first login. Stop if already connected, otherwise retry exactly once.
    if (running) await stopChild(running);
    if ((await backendState(file)) === 'Running') return { result: 'running' };
    if (closing) return { result: 'error', detail: t('desktopRemote.tsUp.failed', { reason: 'closing' }) };
    ran = await attempt(UP_LIMIT_MS);
  }
  if (ran.loginUrl) return { result: 'login', loginUrl: ran.loginUrl };
  const text = `${ran.err}\n${ran.out}`;
  if (/requires\s+mentioning\s+all\s+non-default\s+flags/i.test(text)) return { result: 'needs-app', detail: t('desktopRemote.tsUp.needsApp') };
  if (/Access denied|permission denied|profiles access denied|checkprefs access denied/i.test(text)) {
    return { result: 'denied', hint: deniedHint(), detail: t('desktopRemote.tsUp.denied') };
  }
  const state = await backendState(file);
  if (state === 'Running') return { result: 'running' };
  if (state === 'NeedsMachineAuth') return { result: 'machine-auth', detail: t('desktopRemote.tsUp.machineAuth') };
  if (ran.timedOut) return { result: 'error', detail: t('desktopRemote.tsUp.timeout') };
  return { result: 'error', detail: t('desktopRemote.tsUp.failed', { reason: reason(ran.err || ran.out) || `exit ${ran.code}` }) };
}

/** Enable and start login. Concurrent calls share one in-flight promise. */
export function tailscaleUp(): Promise<TailscaleUpResult> {
  inflight ??= work().finally(() => { inflight = null; });
  return inflight;
}
