// While a connector task is active, run one long-lived command and forward stdout JSON lines {id,data} as events.
// Restart after 5 seconds, doubling up to 5 minutes. On disable or deletion, stop only owned process groups, never by name.
// Keep commands and output out of logs. Ignore stderr.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { attachWindowsJob, killWindowsTree, stopWindowsJob } from '../win-job';
import { KILL_GRACE_MS, shellInvocation } from './local-command';

/** Discard lines exceeding this size. */
const LINE_MAX = 64 * 1024;
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;
/** Reset backoff after runs longer than this threshold. */
const HEALTHY_MS = 60_000;

export interface ConnectorSpec { id: string; command: string; cwd: string; enabled: boolean }

interface Entry {
  spec: ConnectorSpec;
  child?: ChildProcessByStdio<null, Readable, null>;
  startedAt: number;
  delay: number;
  timer?: NodeJS.Timeout;
  stopped: boolean;
  /** Gap after exit or launch failure until restart. */
  down?: { id: string; from: number };
}

export interface ConnectorDeps {
  /** Current saved active connector task, or undefined. */
  spec(id: string): ConnectorSpec | undefined;
  specs(): ConnectorSpec[];
  env(): NodeJS.ProcessEnv;
  /** One validated input line. Never throws. */
  line(id: string, item: { id: string; data: unknown }): void;
  /**
   * Report gaps through the scheduled restart time on exit or launch failure. Update the same run.id with the actual restart or stop time.
   * action-setup.ts supplies ingest.connectorDown. Never throws.
   */
  down?(id: string, run: { id: string; from: number; to: number }): void;
  /**
   * Before launch at startup, save or resume, truncate any previous outage extending into the future to now.
   * Setup supplies ingest.connectorStarted. Never throws.
   */
  started?(id: string, at: number): void;
  reportError(error: unknown): void;
}

export function createConnectors(deps: ConnectorDeps) {
  const entries = new Map<string, Entry>();
  let closed = false;
  /** Saves before start must not launch commands. */
  let started = false;
  const win = process.platform === 'win32';

  /** Stop only the process group launched by this entry. */
  function kill(child: ChildProcessByStdio<null, Readable, null>): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (win) {
      void stopWindowsJob(pid).then(result => { if (!result.handled && child.exitCode === null && child.signalCode === null) return killWindowsTree(pid); }, () => killWindowsTree(pid)).catch(() => undefined);
      return;
    }
    try { process.kill(-pid, 'SIGTERM'); } catch { /* Already gone */ }
    const timer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* Already gone */ } }, KILL_GRACE_MS);
    timer.unref();
  }

  /** Report downtime through the specified end time and finalize the interval on close. */
  function markDown(entry: Entry, to: number, close: boolean): void {
    if (!entry.down) return;
    const run = { id: entry.down.id, from: entry.down.from, to };
    if (close) entry.down = undefined;
    try { deps.down?.(entry.spec.id, run); } catch (error) { deps.reportError(error); }
  }

  function stop(id: string): void {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    markDown(entry, Date.now(), true);
    entry.stopped = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.child) kill(entry.child);
    entry.child = undefined;
  }

  function launch(entry: Entry): void {
    if (closed || entry.stopped) return;
    const { shell, args } = shellInvocation(entry.spec.command);
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn(shell, args, { cwd: entry.spec.cwd, env: deps.env(), stdio: ['ignore', 'pipe', 'ignore'], detached: !win, windowsHide: true, ...(win ? { windowsVerbatimArguments: true } : {}) });
    } catch (error) {
      deps.reportError(error);
      later(entry);
      return;
    }
    if (win) attachWindowsJob(child);
    entry.child = child;
    entry.startedAt = Date.now();
    markDown(entry, entry.startedAt, true);
    let buffer = '';
    let skipping = false;
    const take = (line: string): void => {
      if (!line.trim() || Buffer.byteLength(line) > LINE_MAX) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const { id, data } = parsed as { id?: unknown; data?: unknown };
      if (typeof id !== 'string' || !id || id.length > 200) return;
      try { deps.line(entry.spec.id, { id, data: data ?? null }); } catch (error) { deps.reportError(error); }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (entry.child !== child) return;
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        // End of a discarded oversized line.
        if (skipping) skipping = false;
        else take(line);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > LINE_MAX) { buffer = ''; skipping = true; }
    });
    child.once('error', () => { if (child.pid === undefined && entry.child === child) { entry.child = undefined; later(entry); } });
    child.once('close', () => {
      if (entry.child !== child) return;
      entry.child = undefined;
      // Reap remaining descendants in this entry's shell group only.
      if (!win && child.pid !== undefined) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone */ } }
      if (Date.now() - entry.startedAt >= HEALTHY_MS) entry.delay = RESTART_MIN_MS;
      later(entry);
    });
  }

  /**
   * Double restart delays from 5 seconds to 5 minutes. Record the observation gap through the planned restart.
   * If the app exits during backoff, the gap ends as scheduled and startup time determines subsequent coverage.
   */
  function later(entry: Entry): void {
    if (closed || entry.stopped || entries.get(entry.spec.id) !== entry) return;
    const wait = entry.delay;
    const now = Date.now();
    entry.down ??= { id: randomUUID(), from: now };
    markDown(entry, now + wait, false);
    entry.delay = Math.min(entry.delay * 2, RESTART_MAX_MS);
    entry.timer = setTimeout(() => { entry.timer = undefined; launch(entry); }, wait);
    entry.timer.unref();
  }

  return {
    /** On save, pause, resume or deletion, run active connectors, restarting on command or directory changes. Stop all others. */
    sync(id: string): void {
      if (closed || !started) return;
      const spec = deps.spec(id);
      const entry = entries.get(id);
      if (!spec?.enabled) { stop(id); return; }
      if (entry && entry.spec.command === spec.command && entry.spec.cwd === spec.cwd) { entry.spec = spec; return; }
      stop(id);
      const fresh: Entry = { spec, startedAt: 0, delay: RESTART_MIN_MS, stopped: false };
      entries.set(id, fresh);
      try { deps.started?.(id, Date.now()); } catch (error) { deps.reportError(error); }
      launch(fresh);
    },
    /** Once at startup. */
    start(): void {
      if (started || closed) return;
      started = true;
      for (const spec of deps.specs()) this.sync(spec.id);
    },
    /** On shutdown, stop all owned processes and clear timers. */
    close(): void {
      if (closed) return;
      for (const id of [...entries.keys()]) stop(id);
      closed = true;
    },
  };
}

export type Connectors = ReturnType<typeof createConnectors>;
