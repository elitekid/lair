// Device code login and logout for the app's Grok directory.
// Run grok login --device-auth with the app directory as GROK_HOME to obtain the URL and code. Login ends when grok exits after waiting for confirmation.
// Never run against the host ~/.grok.
// Run the same command in each additional account's directory. All three commands use the app-selected leader socket.
import { spawn, type ChildProcess } from 'node:child_process';
import { spawnEngine } from './engine-children';
import type { AccountRef, EngineLoginSession } from './engine-contract';
import { wire, WireError } from '../shared/i18n/wire';
import { prepareGrokHome } from './grok-home';
import { processes } from './process-native';
import { systemTaskkillPath } from './windows-system';

/** Login URL. The main process opens only full matches of the same pattern (src/desktop/main.ts). */
// Require a newline after the URL to avoid accepting partial codes when output splits mid-code.
const LOGIN_URL = /https:\/\/accounts\.x\.ai\/oauth2\/device\?user_code=([A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10})?)(?=\s)/;
/** Time allowed to confirm the code before the app ends login. */
const LOGIN_WINDOW = 10 * 60_000;
const ANNOUNCE_TIMEOUT = 30_000;
const KILL_AFTER = 5_000;
const LOGOUT_TIMEOUT = 20_000;
const MAX_OUTPUT = 64 * 1024;
// Strip color sequences (ESC [ … m) before parsing.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

function abortError(text: string): Error { return Object.assign(new Error(text), { name: 'AbortError' }); }

/** Final line for wire arguments, prefixed by a space or empty if absent. */
function tailArg(output: string): string {
  const text = tail(output);
  return text ? ` ${text}` : '';
}

function tail(output: string): string {
  return output.replace(ANSI, '').split('\n').map(line => line.trim()).filter(Boolean).slice(-3).join(' ').slice(0, 400).replace(/[\uD800-\uDBFF]$/, '');
}

interface TrackedLoginChild {
  kill(): void;
  closed: boolean;
  exited?: Promise<void>;
  settle?: () => void;
}
const grokLoginChildren = new Map<ChildProcess, TrackedLoginChild>();
const resolved = Promise.resolve();

// Individual cancellation does not separately await close. Create a promise only for shutdown waiters.
function waitForClose(entry: TrackedLoginChild): Promise<void> {
  // If close fires synchronously during kill, later waiters must also complete immediately.
  if (entry.closed) return resolved;
  return entry.exited ??= new Promise<void>(resolve => { entry.settle = resolve; });
}

function stopGrokLoginChild(child: ChildProcess): void {
  grokLoginChildren.get(child)?.kill();
}

function killDirectly(child: ChildProcess): void {
  try { child.kill('SIGKILL'); } catch { /* Verify on close. */ }
}

interface TaskkillState {
  path: string;
  args: string[];
  active?: ChildProcess;
  retry?: 'requested' | 'expired';
  succeeded: boolean;
}

// Keep per-attempt state and exit callbacks only on Windows.
function runTaskkill(task: TaskkillState, entry: TrackedLoginChild, child: ChildProcess, force: boolean): void {
  // A stalled termination tool must not block retry when the grace period expires.
  const run = spawn(task.path, task.args, { windowsHide: true, stdio: 'ignore', timeout: KILL_AFTER });
  task.active = run;
  const finish = (code: number | null) => {
    // Ignore late close after spawn failure to avoid ending the next attempt.
    if (task.active !== run) return;
    task.active = undefined;
    task.succeeded = code === 0;
    const retry = task.retry;
    task.retry = undefined;
    if (force && !task.succeeded && !entry.closed) killDirectly(child);
    if (retry === 'expired' || (retry === 'requested' && !task.succeeded)) entry.kill();
  };
  run.once('error', () => finish(null));
  run.once('close', finish);
}

/** Cancellation, expiration and shutdown share a child termination plan. Follow close even on retries and grace expiry, regardless of exitCode. */
function trackGrokLoginChild(child: ChildProcess): void {
  const pid = child.pid ?? 0;
  const api = processes();
  const hasPid = api.validLoginPid(pid, process.pid);
  const plan = api.loginStopPlan('grok', process.platform === 'win32', hasPid);
  // Successful taskkill only suppresses retries during grace. Still await the login child's close.
  let taskkill: TaskkillState | undefined;
  let termSent = false;
  let forceSent = false;
  let killTimer: NodeJS.Timeout | undefined;
  const kill = () => {
    if (entry.closed) return;
    const force = termSent;
    termSent = true;
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    try {
      if (plan === 2) {
        const task: TaskkillState = taskkill ??= {
          path: systemTaskkillPath(), args: ['/PID', String(pid), '/T', '/F'], succeeded: false,
        };
        if (task.succeeded && killTimer) return;
        if (task.active) {
          task.retry ??= 'requested';
          return;
        }
        runTaskkill(task, entry, child, force);
      } else {
        const sent = plan === 1 ? process.kill(-pid, signal) : child.kill(signal);
        if (force && sent) forceSent = true;
      }
    } catch {
      if (force && !entry.closed) killDirectly(child);
    }
    if (force || entry.closed) return;
    if (plan === 2) {
      // Check grace immediately even on repeated taskkill requests.
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (taskkill?.active) taskkill.retry = 'expired';
        else kill();
      }, KILL_AFTER);
      killTimer.unref();
      return;
    }
    // Skip the grace timer if shutdown already sent SIGKILL immediately after cancellation. Retain retries if sending failed.
    const deadline = performance.now() + KILL_AFTER;
    queueMicrotask(() => {
      if (entry.closed || forceSent) return;
      killTimer = setTimeout(kill, Math.max(1, Math.ceil(deadline - performance.now())));
      killTimer.unref();
    });
  };
  const entry: TrackedLoginChild = { kill, closed: false };
  grokLoginChildren.set(child, entry);
  const done = () => {
    if (entry.closed) return;
    entry.closed = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    grokLoginChildren.delete(child);
    entry.settle?.();
  };
  child.on('close', done);
  child.on('error', () => { if (child.pid === undefined) done(); });
}

/** Await close for registered Grok login children, including any that register while waiting. */
export async function grokLoginChildrenClosed(): Promise<void> {
  while (grokLoginChildren.size) {
    if (grokLoginChildren.size === 1) {
      await waitForClose(grokLoginChildren.values().next().value!);
      // Wait through the Promise.all completion turn to catch registrations scheduled on close.
      await resolved;
    } else {
      await Promise.all(Array.from(grokLoginChildren.values(), waitForClose));
    }
  }
}

async function killTrackedGrokLoginChildren(): Promise<void> {
  if (grokLoginChildren.size <= 1) {
    if (grokLoginChildren.size) {
      const child = grokLoginChildren.values().next().value!;
      child.kill();
      await waitForClose(child);
    }
    // Wait through the original Promise.all continuation microtask to avoid checking for registration too soon.
    await resolved;
    return;
  }
  const pending = [...grokLoginChildren.values()];
  await Promise.all(pending.map(child => {
    child.kill();
    return waitForClose(child);
  }));
}

/** Force overdue Grok login children to exit and verify until close arrives. */
export async function stopGrokLoginChildren(): Promise<void> {
  await killTrackedGrokLoginChildren();
  await resolved;
  if (grokLoginChildren.size) await killTrackedGrokLoginChildren();
}

/** Start login and return the URL and code when available. Report failure if grok exits first or 30 seconds elapse. */
export async function startGrokLogin(dataDir: string, binary: string, signal?: AbortSignal, account?: AccountRef): Promise<EngineLoginSession> {
  if (signal?.aborted) throw abortError('Grok 로그인을 시작하기 전에 멈췄어.');
  const { home, env, leader } = await prepareGrokHome(dataDir, account);
  signal?.throwIfAborted();
  return new Promise<EngineLoginSession>((resolve, reject) => {
    const child = spawnEngine('grok', binary, [...leader, 'login', '--device-auth'], {
      cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
    try {
      trackGrokLoginChild(child);
    } catch (error) {
      // If no plan is available, clean up only the spawned child and propagate the original startup error.
      try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
      throw error;
    }
    let output = '';
    let announced = false;
    let cancelled = false;
    let expired = false;
    let startFailure: Error | undefined;
    let finishDone: { resolve(): void; reject(error: Error): void } | undefined;
    const done = new Promise<void>((ok, bad) => { finishDone = { resolve: ok, reject: bad }; });
    // Handle early rejection even before the caller attaches a handler.
    done.catch(() => undefined);
    const announceTimer = setTimeout(() => {
      if (announced) return;
      startFailure = new WireError(wire('wireEngine.login.grokNoUrl', { tail: tailArg(output) }), `grok이 30초 안에 로그인 주소를 알리지 않았어. ${tail(output)}`.trim());
      stopGrokLoginChild(child);
    }, ANNOUNCE_TIMEOUT);
    let expiryTimer: NodeJS.Timeout | undefined;
    // Cancellation and timeout only terminate the child. Settle the startup promise on close.
    const cancel = () => { if (!cancelled) { cancelled = true; stopGrokLoginChild(child); } };
    signal?.addEventListener('abort', cancel, { once: true });
    const read = (chunk: Buffer | string) => {
      output = (output + String(chunk)).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, '');
      if (announced) return;
      const match = LOGIN_URL.exec(output.replace(ANSI, ''));
      if (!match) return;
      announced = true;
      clearTimeout(announceTimer);
      const expiresAt = new Date(Date.now() + LOGIN_WINDOW).toISOString();
      expiryTimer = setTimeout(() => { expired = true; stopGrokLoginChild(child); }, LOGIN_WINDOW);
      resolve({ url: match[0], code: match[1], expiresAt, done, cancel });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', error => {
      clearTimeout(announceTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      signal?.removeEventListener('abort', cancel);
      const failure = new WireError(wire('wireEngine.login.grokRunFailed', { reason: error.message }), `grok 로그인을 실행하지 못했어. ${error.message}`);
      if (announced) finishDone?.reject(failure); else reject(failure);
    });
    child.on('close', code => {
      clearTimeout(announceTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      signal?.removeEventListener('abort', cancel);
      if (!announced) {
        reject(startFailure ?? (cancelled ? abortError('Grok 로그인을 멈췄어.')
          : code === 0 ? new WireError(wire('wireEngine.login.grokEndedNoUrl'), '로그인 주소 없이 grok 로그인이 끝났어. 상태를 다시 확인해 줘.')
            : new WireError(wire('wireEngine.login.grokNotStarted', { code: String(code), tail: tailArg(output) }), `grok 로그인이 시작되지 않았어(${code}). ${tail(output)}`.trim())));
        return;
      }
      if (cancelled && !expired) finishDone?.reject(abortError('Grok 로그인을 취소했어.'));
      else if (expired) finishDone?.reject(new WireError(wire('wireEngine.login.codeExpired'), '코드를 확인하는 시간(10분)이 지났어. 다시 로그인해 줘.'));
      else if (code === 0) finishDone?.resolve();
      else finishDone?.reject(new WireError(wire('wireEngine.login.grokNotFinished', { code: String(code), tail: tailArg(output) }), `Grok 로그인이 끝나지 않았어(${code}). ${tail(output)}`.trim()));
    });
  });
}

/** Run grok logout to clear credentials in the app or specified account directory. Leave the host ~/.grok untouched. */
export async function logoutGrok(dataDir: string, binary: string, account?: AccountRef): Promise<void> {
  const { home, env, leader } = await prepareGrokHome(dataDir, account);
  await new Promise<void>((resolve, reject) => {
    const child = spawnEngine('grok', binary, [...leader, 'logout'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new WireError(wire('wireEngine.login.grokLogoutTimeout'), 'grok 로그아웃이 20초 안에 끝나지 않았어.')); }, LOGOUT_TIMEOUT);
    child.stdout.on('data', chunk => { output = (output + String(chunk)).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.stderr.on('data', chunk => { output = (output + String(chunk)).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', error => { clearTimeout(timer); reject(new WireError(wire('wireEngine.login.grokLogoutRunFailed', { reason: error.message }), `grok 로그아웃을 실행하지 못했어. ${error.message}`)); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new WireError(wire('wireEngine.login.grokLogoutFailed', { code: String(code), tail: tailArg(output) }), `grok 로그아웃이 실패했어(${code}). ${tail(output)}`.trim()));
    });
  });
}
