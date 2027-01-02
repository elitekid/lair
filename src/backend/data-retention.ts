// Clean up completed app data. Sweep copies and checkpoints after startup recovery and every ten minutes, and audit files and engine history daily.
// All I/O is asynchronous and timer-driven. Ignore individual item errors and never throw from the job.
import type { Delegation, DelegationWrite, Session } from '../shared/contracts';
import { expireKeptPlaces, placeSweepSets, sweepPlaces } from './delegation-write';
import { logLine } from './app-log';
import { pruneWorktreeRecords, type PruneDeps } from './worktree-prune';
import { validAccountId } from './accounts';
import { platformCode } from './checkpoint-native';
import { storeNative } from './store-native';
import { delegationsOf, externalOf, threadsOf } from './live-copies';

const DAY_MS = 24 * 60 * 60_000;
const START_DELAY_MS = 3 * 60_000;

interface Stop { cancel(): void }
interface RtJob { readonly __retention: unique symbol }
interface Native {
  PruvCancel: new () => Stop;
  rtNew(directory: string, claude: boolean, platform: number, now: number, bytes: number): RtJob;
  rtAccounts(job: RtJob, flag: Stop): Promise<string[]>;
  rtStep(job: RtJob, flag: Stop, accounts: string[], live: string[]): Promise<{ done: boolean; count: number; bytes: number }>;
}

export interface RetentionReport { claudeFolders: number; codexFiles: number; bytes: number }

export interface RetentionDeps {
  /** Only the app data folder and store queries needed for copy cleanup. */
  store: {
    readonly directory: string;
    /** Delegation IDs marked deleted in the log. Cleared on read. */
    takeDroppedWriteIds(): Iterable<string>;
    /** Check for remaining checkpoints before deleting an unapplied copy. */
    readCheckpoint(id: string): unknown;
    /** Queue leftover result files that SQLite already holds. */
    sweepOutcomes(closing: () => boolean): Promise<void>;
  };
  closing(): boolean;
  writeRunActive(): boolean;
  pruneCheckpoints(): void;
  sessions(): ReadonlyMap<string, Session>;
  /** Conversations in the trash. Whatever they use stays, regardless of age. */
  trashed(): Iterable<Session>;
  /** Pack or delete conversations in the trash. */
  trashTick(): Promise<void>;
  /** Archive conversations without activity for a long time. False when a backup stopped it before the end. */
  archiveRun(): Promise<boolean>;
  /** Start an automatic backup when one is due. Does not wait for it. */
  backupTick(): void;
  writeLocks: Set<string>;
  mutateWrite(sessionId: string, delegationId: string, change: (write: DelegationWrite, item: Delegation) => void): void;
  worktrees: PruneDeps['worktrees'];
  /** Notify the UI of new state when worktree records are deleted. */
  changed(): void;
}

/** Working folders referenced by sessions, including session folders, worktrees, write delegation copies and delegation working folders. */
export function collectLiveFolders(sessions: Iterable<Session>): string[] {
  const out = new Set<string>();
  for (const session of sessions) {
    if (session.projectPath) out.add(session.projectPath);
    for (const item of delegationsOf(session) ?? []) {
      if (item.directory) out.add(item.directory);
      for (const attempt of item.write?.attempts ?? []) if (attempt.place?.dir) out.add(attempt.place.dir);
    }
  }
  return [...out];
}

/** Lowercase engine session IDs referenced by sessions. */
export function collectLiveThreadIds(sessions: Iterable<Session>): Set<string> {
  const out = new Set<string>();
  const add = (id: string | undefined): void => { if (id) out.add(id.toLowerCase()); };
  for (const session of sessions) {
    for (const thread of Object.values(threadsOf(session) ?? {})) add(thread?.threadId);
    add(externalOf(session)?.thread);
    for (const id of externalOf(session)?.forks ?? []) add(id);
  }
  return out;
}

/** Currently live sessions, including those in the trash. */
function liveSessions(deps: RetentionDeps): Session[] {
  return [...deps.sessions().values(), ...deps.trashed()];
}

export interface DataRetention {
  start(): void;
  /** Resolves once the current cleanup finishes. */
  stop(): Promise<void>;
  runOnce(): Promise<RetentionReport>;
  sweepPlaces(): Promise<void>;
}

export function createDataRetention(deps: RetentionDeps): DataRetention {
  let first: NodeJS.Timeout | undefined;
  let every: NodeJS.Timeout | undefined;
  let current: Promise<unknown> | undefined;
  let historyStop: Stop | undefined;
  let stopped = false;
  let periodic: NodeJS.Timeout | undefined;
  let sweeping: Promise<void> | undefined;
  /** Today's archive pass has not reached its end. A backup that starts with it holds it up, so later sweeps go on with it. */
  let archiveDue = false;
  let archiving = false;
  // Keep protecting delegation IDs the loader could not read even after the first sweep.
  const dropped = new Set<string>();
  const sweepNow = async (): Promise<void> => {
    if (deps.closing()) return;
    await expireKeptPlaces(deps.store.directory, deps.sessions(), deps.writeLocks, deps.mutateWrite, id => Boolean(deps.store.readCheckpoint(id)));
    if (deps.closing()) return;
    for (const id of deps.store.takeDroppedWriteIds()) dropped.add(id);
    const startedAt = Date.now();
    const sets = placeSweepSets(liveSessions(deps), dropped, deps.store.directory, startedAt);
    await sweepPlaces(deps.store.directory, sets.live, sets.roots, sets.known, sets.released,
      { startedAt, busy: deps.closing, writeRunActive: deps.writeRunActive });
  };
  const archive = async (): Promise<void> => {
    if (!archiveDue || archiving) return;
    archiving = true;
    try { if (await deps.archiveRun()) archiveDue = false; } finally { archiving = false; }
  };
  const sweep = (): Promise<void> => {
    if (sweeping) return sweeping;
    sweeping = sweepNow().catch(error => logLine('backend', `place sweep failed: ${error}`)).finally(() => {
      sweeping = undefined;
      if (deps.closing()) return;
      deps.pruneCheckpoints();
      // Startup recovery waits for this sweep, so packing a large conversation must not hold it up.
      void deps.trashTick().then(() => {
        if (deps.closing()) return;
        deps.backupTick();
        return archive();
      }).catch(error => logLine('backend', `archive pass failed: ${error}`));
    });
    return sweeping;
  };
  // The first snapshot protects the whole pass. Each subsequent one authorizes a pending batch.
  const history = async (engine: 'claude' | 'codex', report: RetentionReport): Promise<void> => {
    if (stopped) return;
    const native = storeNative<Native>();
    const flag = historyStop ??= new native.PruvCancel();
    const claude = engine === 'claude';
    const job = native.rtNew(deps.store.directory, claude, platformCode(process.platform), Date.now(), report.bytes);
    let accounts = (await native.rtAccounts(job, flag)).filter(validAccountId);
    if (!accounts.length) return;
    while (!stopped && !deps.closing()) {
      const sessions = liveSessions(deps);
      const live = claude ? collectLiveFolders(sessions) : [...collectLiveThreadIds(sessions)];
      const step = await native.rtStep(job, flag, accounts, live);
      report[claude ? 'claudeFolders' : 'codexFiles'] = step.count;
      report.bytes = step.bytes;
      if (step.done) return;
      accounts = [];
    }
  };
  const runOnce = (): Promise<RetentionReport> => {
    const report: RetentionReport = { claudeFolders: 0, codexFiles: 0, bytes: 0 };
    if (current || deps.closing()) return Promise.resolve(report);
    archiveDue = true;
    stopped = false;
    const run = (async (): Promise<RetentionReport> => {
      const steps: Array<() => void | Promise<void>> = [
        sweep,
        async () => {
          const count = await pruneWorktreeRecords({ directory: () => deps.store.directory, closing: deps.closing, worktrees: deps.worktrees, sessions: () => liveSessions(deps) });
          if (!count) return;
          logLine('backend', /* i18n-keep: app log */ `앱 데이터 정리: 끝난 작업트리 기록 ${count}개`);
          deps.changed();
        },
        () => deps.store.sweepOutcomes(deps.closing),
        () => history('claude', report),
        () => history('codex', report),
      ];
      for (const step of steps) {
        if (deps.closing()) break;
        try { await step(); } catch { /* A failed step must not block the next one. */ }
      }
      if (report.claudeFolders || report.codexFiles) logLine('backend', /* i18n-keep: app log */ `앱 데이터 정리: Claude 기록 ${report.claudeFolders}개 · Codex 기록 ${report.codexFiles}개 · ${Math.round(report.bytes / 1048576)}MB`);
      return report;
    })();
    current = run;
    void run.finally(() => {
      if (current === run) { current = undefined; historyStop = undefined; }
    });
    return run;
  };
  const clear = (): void => {
    if (first) clearTimeout(first);
    if (every) clearInterval(every);
    first = undefined;
    every = undefined;
    if (periodic) clearInterval(periodic);
    periodic = undefined;
  };
  return {
    start() {
      clear();
      first = setTimeout(() => {
        first = undefined;
        void runOnce();
        periodic = setInterval(() => void sweep(), 10 * 60_000);
        periodic.unref();
        every = setInterval(() => void runOnce(), DAY_MS);
        every.unref();
      }, START_DELAY_MS);
      first.unref();
    },
    async stop() {
      clear();
      stopped = true;
      historyStop?.cancel();
      await Promise.all([current, sweeping]).catch(() => undefined);
    },
    runOnce,
    sweepPlaces: sweep,
  };
}
