// While a connector task is active, run one long-lived command and forward stdout JSON lines {id,data} as events.
// native/checkpoints/connector.pruv runs the command, reads its lines and sets the restart delay. This module keeps one entry per task.
// Keep commands and output out of logs.
import { randomUUID } from 'node:crypto';
import type { Stop } from '../github-native';
import { connectorNative, shellCall, type ConnectorState } from './command-native';

export interface ConnectorSpec { id: string; command: string; cwd: string; enabled: boolean }

interface Entry {
  spec: ConnectorSpec;
  state: ConnectorState;
  /** Last restart delay, 0 before the first. */
  delay: number;
  /** Ends the running command. */
  flag?: Stop;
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
  /** One validated input line as its event key and event data JSON. Never throws. */
  line(id: string, key: string, data: string): void;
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
    entry.flag?.cancel();
  }

  /** Run the command until it ends, then plan the restart. A stopped entry only waits for its command to end. */
  async function launch(entry: Entry): Promise<void> {
    if (closed || entry.stopped) return;
    const startedAt = Date.now();
    markDown(entry, startedAt, true);
    let ran = 0;
    try {
      const flag = connectorNative.flag();
      entry.flag = flag;
      if (await connectorNative.start(entry.state, flag, shellCall(entry.spec.cwd, deps.env()), entry.spec.command)) {
        for (;;) {
          const { kind, rows } = await connectorNative.next(entry.state, flag);
          for (let i = 0; i + 1 < rows.length && !entry.stopped; i += 2) {
            try { deps.line(entry.spec.id, rows[i], rows[i + 1]); } catch (error) { deps.reportError(error); }
          }
          if (kind) break;
        }
        ran = Date.now() - startedAt;
      }
    } catch (error) {
      deps.reportError(error);
      ran = Date.now() - startedAt;
      // A native call that failed leaves its state unusable.
      entry.state = connectorNative.create();
    }
    later(entry, ran);
  }

  /**
   * Record the observation gap through the planned restart.
   * If the app exits during backoff, the gap ends as scheduled and startup time determines subsequent coverage.
   */
  function later(entry: Entry, ran: number): void {
    if (closed || entry.stopped) return;
    const wait = entry.delay = connectorNative.pause(entry.delay, ran);
    const now = Date.now();
    entry.down ??= { id: randomUUID(), from: now };
    markDown(entry, now + wait, false);
    entry.timer = setTimeout(() => { entry.timer = undefined; void launch(entry); }, wait);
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
      const fresh: Entry = { spec, state: connectorNative.create(), delay: 0, stopped: false };
      entries.set(id, fresh);
      try { deps.started?.(id, Date.now()); } catch (error) { deps.reportError(error); }
      void launch(fresh);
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
