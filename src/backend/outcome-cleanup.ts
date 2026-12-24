// Remove result files once SQLite holds the same result.
// Every deletion waits for one disk sync that outlasts a power loss, shared by a batch so no answer pays for it.
import { open, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { Turn } from '../shared/contracts';
import { logLine } from './app-log';
import { startupRecord } from './startup-record';

const BATCH_DELAY_MS = 30_000;
const BATCH_MAX = 200;
const SLICE_MS = 8;
const SLICE_PAUSE_MS = 50;
const NAME = /^([0-9a-f-]{36})-([0-9a-f-]{36})\.json$/i;

export interface OutcomeCleanupDeps {
  directory: string;
  /** The write-ahead log of the open database. */
  walPath: string;
  /** The finished turn SQLite holds, or undefined when it is absent or still open. */
  finishedTurn(sessionId: string, turnId: string): Turn | undefined;
  /** Whether the file text holds exactly this turn. */
  matches(raw: string, sessionId: string, turn: Turn): boolean;
}

export interface OutcomeCleanup {
  /** Queue a file whose result was just committed. */
  settled(path: string): void;
  /** Queue leftover files whose content matches SQLite. Open, different and unmatched files stay. */
  sweep(closing: () => boolean): Promise<void>;
  /** Delete nothing until the returned function is called. A backup copies the database first and these files later. */
  hold(): () => void;
  /** Run a deletion now, or once every hold is released. */
  unheld(run: () => void): void;
  stop(): void;
}

export function createOutcomeCleanup(deps: OutcomeCleanupDeps): OutcomeCleanup {
  const queue = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let holds = 0;
  const waiting: Array<() => void> = [];

  const schedule = (): void => {
    if (timer || stopped || holds || !queue.size) return;
    timer = setTimeout(() => { timer = undefined; void flush(); }, BATCH_DELAY_MS);
    timer.unref();
  };
  const removeBatch = async (): Promise<void> => {
    const batch = [...queue].slice(0, BATCH_MAX);
    for (const path of batch) queue.delete(path);
    try {
      // SQLite's own sync leaves commits in the drive cache on macOS. Node syncs with F_FULLFSYNC there, which empties that cache.
      // Open only the log: closing another handle to the database file would drop SQLite's locks.
      const log = await open(deps.walPath, 'r+');
      try { await log.sync(); } finally { await log.close(); }
    } catch (error) {
      // Keep the files. The next startup sweep compares them again.
      logLine('backend', `outcome cleanup skipped ${batch.length} files: ${error}`);
      return;
    }
    for (const path of batch) {
      if (stopped) return;
      if (holds) { queue.add(path); continue; }
      await unlink(path).catch(() => undefined);
    }
  };
  const flush = async (): Promise<void> => {
    if (holds) return;
    running ??= removeBatch().finally(() => { running = undefined; schedule(); });
    await running;
  };

  return {
    settled(path) {
      queue.add(path);
      schedule();
    },
    async sweep(closing) {
      const done = () => stopped || closing();
      let since = performance.now();
      let matched = 0;
      const names = await readdir(deps.directory);
      startupRecord.cleanupStarted(names.length);
      for (const name of names) {
        if (done()) return;
        const match = NAME.exec(name);
        const path = join(deps.directory, name);
        if (!match || queue.has(path)) continue;
        try {
          const turn = deps.finishedTurn(match[1], match[2]);
          if (turn && deps.matches(await readFile(path, 'utf8'), match[1], turn)) { queue.add(path); matched++; }
        } catch { /* Keep unreadable files as evidence. */ }
        if (queue.size >= BATCH_MAX) await flush();
        if (performance.now() - since < SLICE_MS) continue;
        await pause(SLICE_PAUSE_MS, undefined, { ref: false });
        since = performance.now();
      }
      startupRecord.cleanupEnded(matched);
      schedule();
    },
    hold() {
      holds++;
      return () => {
        holds--;
        if (!holds && !stopped) for (const run of waiting.splice(0)) run();
        schedule();
      };
    },
    unheld(run) {
      if (holds) waiting.push(run);
      else run();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      queue.clear();
    },
  };
}
