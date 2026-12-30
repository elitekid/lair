/**
 * Manage ssh and cloudflared child tunnels, including startup, readiness, retries with backoff, shutdown and orphan cleanup.
 * Keep only the last 4 KB of stderr in memory and expose only classification codes.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import type { RemoteCloudflareCode } from '../../remote/shared';
import type { SshFailureCode } from '../../remote/ssh-route';
import { processes } from '../../backend/process-native';

export type TunnelStateName = 'starting' | 'ready' | 'retrying' | 'failed' | 'closed';
/** SSH failure or cloudflared spec.classify code, or manager reason 'spawn' for launch failure, 'not-ready' for readiness timeout or 'exited' for unexplained exit. */
export type TunnelCode = SshFailureCode | RemoteCloudflareCode | 'spawn' | 'not-ready' | 'exited';

export interface TunnelState {
  state: TunnelStateName;
  code: TunnelCode | null;
  localPort: number;
  /** Restart count, initially 0. */
  retries: number;
}

export interface TunnelSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** When true, use env as the complete child environment (cloudflared clears inherited values). Otherwise merge with this process's environment (ssh). */
  replaceEnv?: boolean;
  /** Optional local listener check. If absent, report port 0 and skip waiting. With readyGraceMs, cloudflared checks its metrics port directly. */
  localPort?: number;
  /** Check after the local port accepts connections, for example via /lair/hello. Require true for readiness. Repeat during readyGraceMs if set. */
  ready: () => Promise<boolean>;
  /** If set, poll ready() every second for this many ms without waiting on a port. On timeout stop the child and retry as not-ready. Otherwise check once (ssh). */
  readyGraceMs?: number;
  /** Map the stderr tail to a failure code. 'other' uses the manager reason. Defaults to SSH classification. */
  classify?: (stderrTail: string) => TunnelCode | 'other';
  /** Stop with failed for this nonretryable code. SSH separately stops on auth, hostkey and forward. */
  permanent?: (code: TunnelCode) => boolean;
}

export interface TunnelManager {
  /** Close any matching ID first. Resolve on closed or the first ready, failed or retrying state. Retries continue in the background. */
  open(id: string, spec: TunnelSpec, signal?: AbortSignal): Promise<TunnelState>;
  close(id: string): Promise<void>;
  /** Close all tunnels and mark the manager closed. Future open calls return closed immediately. Pending and future calls cannot spawn children. */
  closeAll(): Promise<void>;
  state(id: string): TunnelState | null;
  onState(callback: (id: string, state: TunnelState) => void): () => void;
}

export interface TunnelManagerOptions {
  dataDirectory: string;
  /** Log only ID, state and code. Exclude arguments, environment and stderr. */
  log: (message: string) => void;
}

const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];
const PORT_POLL_MS = 250;
const PORT_WAIT_MS = 15_000;
/** Readiness polling interval for children with readyGraceMs. */
const READY_POLL_MS = 1000;
const KILL_GRACE_MS = 3000;
const STDERR_TAIL = 4096;
/** Brief delay for remaining stderr after a false readiness check. */
const STDERR_SETTLE_MS = 300;
/**
 * When -L targets a port outside permitopen, the local listener accepts connections but ssh emits this message for each one.
 * Exclude 'open failed: connect failed: Connection refused' because the host Lair listener may be temporarily down. Retry that failure.
 */
const FORWARD_DENIED = /administratively prohibited/i;
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|PASSPHRASE/i;

/**
 * Obtain a free local port by listening and closing. Another process may claim it before use.
 * Try preferred first so the SSH tunnel's http://localhost:<port> matches the host web origin on its external listening port.
 */
export async function pickFreeLocalPort(preferred?: number): Promise<number> {
  if (preferred) { try { return await listenOnce(preferred); } catch { /* Fall back to any free port if occupied. */ } }
  return listenOnce(0);
}

function listenOnce(wanted: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(wanted, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no-port'))));
    });
  });
}

/** True if 127.0.0.1:port accepts connections. */
export function canConnectLocal(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** Strip quotes and backslashes and collapse whitespace to normalize command fingerprints across ps and Windows CommandLine. */
export function commandLineHash(command: string, args: string[]): string {
  return hashNormalized([command, ...args].join(' '));
}

function hashNormalized(text: string): string {
  return createHash('sha256').update(text.replace(/["\\]/g, '').replace(/\s+/g, ' ').trim()).digest('hex');
}

function systemExe(...parts: string[]): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...parts);
}

function execText(file: string, args: string[], timeout: number): Promise<{ ok: boolean; out: string }> {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout, encoding: 'utf8' }, (error, out) => resolve({ ok: !error, out: String(out ?? '') }));
  });
}

function forceKillTree(pid: number): Promise<void> {
  if (process.platform === 'win32') return execText(systemExe('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], 10_000).then(() => undefined);
  try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
  return Promise.resolve();
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function readCommandLine(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    const result = await execText(systemExe('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], 15_000);
    return result.ok && result.out.trim() ? result.out.trim() : null;
  }
  const result = await execText('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], 10_000);
  return result.ok && result.out.trim() ? result.out.trim() : null;
}

interface OrphanRecord { pid: number; startedAt: number; argsHash: string }

function portOf(spec: TunnelSpec): number { return spec.localPort ?? 0; }

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms).unref(); });
}

interface Entry {
  id: string;
  spec: TunnelSpec;
  state: TunnelState;
  child: ChildProcess | null;
  closing: boolean;
  wakeWait: (() => void) | null;
  loop: Promise<void>;
  waiters: Array<(state: TunnelState) => void>;
}

export function createTunnelManager(options: TunnelManagerOptions): TunnelManager {
  const { dataDirectory, log } = options;
  const recordFile = join(dataDirectory, 'remote', 'tunnels.json');
  const entries = new Map<string, Entry>();
  const listeners = new Set<(id: string, state: TunnelState) => void>();
  const records = new Map<number, OrphanRecord>();
  let writing: Promise<void> = Promise.resolve();
  /** True after closeAll. Prevent further child creation. */
  let shutdown = false;

  const persist = (): void => {
    const body = JSON.stringify({ version: 1, entries: [...records.values()] });
    writing = writing.then(async () => {
      await mkdir(join(dataDirectory, 'remote'), { recursive: true, mode: 0o700 });
      const temp = `${recordFile}.tmp`;
      await writeFile(temp, body, { mode: 0o600 });
      await rename(temp, recordFile);
    }).catch(() => undefined);
  };

  // Stop orphans from previous runs only when both a live PID and matching command fingerprint identify the child.
  const reaped: Promise<void> = (async () => {
    let saved: OrphanRecord[] = [];
    try {
      const parsed = JSON.parse(await readFile(recordFile, 'utf8')) as { entries?: unknown };
      if (Array.isArray(parsed.entries)) {
        saved = parsed.entries.filter((item): item is OrphanRecord => !!item && typeof item === 'object'
          && Number.isInteger((item as OrphanRecord).pid) && typeof (item as OrphanRecord).argsHash === 'string');
      }
    } catch { return; }
    for (const record of saved) {
      if (!pidAlive(record.pid)) continue;
      const line = await readCommandLine(record.pid);
      if (!line || hashNormalized(line) !== record.argsHash) continue;
      try { process.kill(record.pid, 'SIGTERM'); } catch { /* Already gone. */ }
      for (let i = 0; i < 12 && pidAlive(record.pid); i += 1) await sleep(250);
      if (pidAlive(record.pid)) await forceKillTree(record.pid);
      log(`tunnel orphan stopped pid=${record.pid}`);
    }
    persist();
  })().catch(() => undefined);

  const publish = (entry: Entry, state: TunnelState): void => {
    entry.state = state;
    log(`tunnel ${entry.id} ${state.state}${state.code ? ` ${state.code}` : ''}`);
    for (const callback of [...listeners]) {
      try { callback(entry.id, state); } catch { /* Listener failures must not stop the manager. */ }
    }
    if (state.state === 'ready' || state.state === 'failed' || state.state === 'retrying' || state.state === 'closed') {
      const waiting = entry.waiters.splice(0);
      for (const resolve of waiting) resolve(state);
    }
  };

  const alive = (entry: Entry): boolean => !entry.closing && entries.get(entry.id) === entry;

  /** Cancellable wait that returns false immediately on close. */
  const wait = (entry: Entry, ms: number): Promise<boolean> => new Promise(resolve => {
    const timer = setTimeout(() => { entry.wakeWait = null; resolve(true); }, ms);
    entry.wakeWait = () => { clearTimeout(timer); entry.wakeWait = null; resolve(false); };
  });

  const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

  /** Request termination, force after 3 seconds (POSIX SIGKILL or Windows taskkill /T /F), then wait for exit. */
  const stopChild = async (child: ChildProcess, exited: Promise<void>): Promise<void> => {
    if (hasExited(child)) return;
    try { child.kill(); } catch { /* Already exited. */ }
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>(resolve => { timer = setTimeout(resolve, KILL_GRACE_MS); });
    await Promise.race([exited, grace]);
    if (timer) clearTimeout(timer);
    if (hasExited(child)) return;
    if (child.pid) await forceKillTree(child.pid);
    let last: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { last = setTimeout(resolve, KILL_GRACE_MS); });
    await Promise.race([exited, limit]);
    if (last) clearTimeout(last);
  };

  /** Run one child until exit and return the reason. A terminal result prevents restart, for example when SSH refuses forwarding during readiness checks. */
  const runOnce = async (entry: Entry, onReady: () => void): Promise<{ code: TunnelCode; stderr: string; terminal?: boolean }> => {
    const { spec } = entry;
    const classify: (stderrTail: string) => TunnelCode | 'other' = spec.classify ?? (text => processes().shClassify(text) as SshFailureCode);
    let tail = '';
    const secrets = Object.entries(spec.env ?? {}).filter(([key, value]) => SECRET_KEY.test(key) && value.length >= 6).map(([, value]) => value);
    const append = (chunk: Buffer | string): void => {
      let text = String(chunk);
      for (const secret of secrets) text = text.split(secret).join('***');
      tail = (tail + text).slice(-STDERR_TAIL).replace(/^[\uDC00-\uDFFF]/, '');
    };
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: spec.replaceEnv === true ? { ...(spec.env ?? {}) } : { ...process.env, ...(spec.env ?? {}) } });
    } catch {
      return { code: 'spawn', stderr: '' };
    }
    entry.child = child;
    let spawnFailed = false;
    /** Local listener accepted connections but ready() returned false. */
    let notReady = false;
    const exited = new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      child.once('error', () => { spawnFailed = true; resolve(); });
    });
    child.stderr?.on('data', append);
    const pid = child.pid;
    if (pid) {
      records.set(pid, { pid, startedAt: Date.now(), argsHash: commandLineHash(spec.command, spec.args) });
      persist();
    }
    try {
      if (spec.readyGraceMs !== undefined) {
        // Poll cloudflared ready() every second during the grace period without waiting for a port. Stop immediately on exit or close.
        const graceEnd = Date.now() + spec.readyGraceMs;
        let readyNow = false;
        while (alive(entry) && !hasExited(child) && !spawnFailed && Date.now() < graceEnd) {
          try { readyNow = await spec.ready(); } catch { readyNow = false; }
          if (readyNow) break;
          if (!(await wait(entry, READY_POLL_MS))) break;
        }
        if (readyNow && alive(entry) && !hasExited(child)) {
          onReady();
        } else if (alive(entry) && !hasExited(child) && !spawnFailed) {
          notReady = true;
          await wait(entry, STDERR_SETTLE_MS);
          await stopChild(child, exited);
        }
      } else {
        // Poll the local listener every 0.25 seconds for up to 15 seconds.
        const deadline = Date.now() + PORT_WAIT_MS;
        let portUp = false;
        while (alive(entry) && !hasExited(child) && !spawnFailed && Date.now() < deadline) {
          if (await canConnectLocal(portOf(spec), PORT_POLL_MS)) { portUp = true; break; }
          if (!(await wait(entry, PORT_POLL_MS))) break;
        }
        if (portUp && alive(entry) && !hasExited(child)) {
          let ok = false;
          try { ok = await spec.ready(); } catch { ok = false; }
          if (ok && alive(entry) && !hasExited(child)) {
            onReady();
          } else if (alive(entry) && !hasExited(child)) {
            notReady = true;
            await wait(entry, STDERR_SETTLE_MS); // Briefly await the refusal on stderr. Wake immediately on close.
            await stopChild(child, exited);
          }
        } else if (alive(entry) && !hasExited(child) && !spawnFailed) {
          await stopChild(child, exited); // Port failed to open within 15 seconds.
          const fromText = classify(tail);
          return { code: fromText === 'other' ? 'not-ready' : fromText, stderr: tail };
        }
      }
      await exited;
    } finally {
      if (!hasExited(child)) await stopChild(child, exited);
      child.stderr?.removeListener('data', append);
      child.removeAllListeners();
      child.on('error', () => undefined);
      entry.child = null;
      if (pid) { records.delete(pid); persist(); }
    }
    if (spawnFailed) return { code: 'spawn', stderr: '' };
    if (notReady) {
      // SSH forwarding refusals such as ports outside permitopen persist across restarts. Retry other readiness failures below.
      if (spec.classify === undefined && FORWARD_DENIED.test(tail)) return { code: 'forward', stderr: tail, terminal: true };
      const fromText = spec.classify ? spec.classify(tail) : 'other';
      return { code: fromText === 'other' ? 'not-ready' : fromText, stderr: tail };
    }
    const code = classify(tail);
    return { code: code === 'other' ? 'exited' : code, stderr: tail };
  };

  const loop = async (entry: Entry): Promise<void> => {
    await reaped;
    let retries = 0;
    while (alive(entry)) {
      if (retries === 0) publish(entry, { state: 'starting', code: null, localPort: portOf(entry.spec), retries });
      const result = await runOnce(entry, () => {
        retries = 0;
        publish(entry, { state: 'ready', code: null, localPort: portOf(entry.spec), retries: 0 });
      });
      if (!alive(entry)) return;
      // Report and stop on persistent authentication or host key failures.
      if (result.code === 'auth' || result.code === 'hostkey' || result.code === 'negotiate' || result.terminal === true || entry.spec.permanent?.(result.code) === true) {
        publish(entry, { state: 'failed', code: result.code, localPort: portOf(entry.spec), retries });
        return;
      }
      const delay = BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)] ?? 30000;
      retries += 1;
      publish(entry, { state: 'retrying', code: result.code, localPort: portOf(entry.spec), retries });
      if (!(await wait(entry, delay))) return;
    }
  };

  const close = async (id: string): Promise<void> => {
    const entry = entries.get(id);
    if (!entry) return;
    // Cancel timers before killing and waiting for exit.
    entry.closing = true;
    entry.wakeWait?.();
    entries.delete(id);
    const child = entry.child;
    if (child && !hasExited(child)) {
      const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
      await stopChild(child, exited);
    }
    await entry.loop.catch(() => undefined);
    publish(entry, { state: 'closed', code: null, localPort: portOf(entry.spec), retries: entry.state.retries });
  };

  return {
    async open(id, spec, signal) {
      const closedState: TunnelState = { state: 'closed', code: null, localPort: portOf(spec), retries: 0 };
      if (shutdown || signal?.aborted) return closedState;
      await close(id);
      await reaped;
      // Skip spawning if closeAll ran while waiting.
      if (shutdown || signal?.aborted) return closedState;
      const entry: Entry = {
        id, spec, child: null, closing: false, wakeWait: null, waiters: [], loop: Promise.resolve(),
        state: { state: 'starting', code: null, localPort: portOf(spec), retries: 0 },
      };
      entries.set(id, entry);
      const settled = new Promise<TunnelState>(resolve => { entry.waiters.push(resolve); });
      entry.loop = loop(entry).catch(() => {
        if (alive(entry)) publish(entry, { state: 'failed', code: 'exited', localPort: portOf(spec), retries: entry.state.retries });
      });
      return settled;
    },
    close,
    async closeAll() {
      shutdown = true;
      await Promise.all([...entries.keys()].map(id => close(id)));
      await reaped;
      await writing;
    },
    state: id => entries.get(id)?.state ?? null,
    onState(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
  };
}
