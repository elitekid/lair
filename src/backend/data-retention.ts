// Clean up completed app data. Sweep copies and checkpoints after startup recovery and every ten minutes, and audit files and engine history daily.
// All I/O is asynchronous and timer-driven. Ignore individual item errors and never throw from the job.
import { readdir, realpath, rm, rmdir, lstat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { Delegation, DelegationWrite, Session } from '../shared/contracts';
import { expireKeptPlaces, placeSweepSets, sweepPlaces } from './delegation-write';
import { logLine } from './app-log';
import { pruneWorktreeRecords, type PruneDeps } from './worktree-prune';
import { validAccountId } from './accounts';

const DAY_MS = 24 * 60 * 60_000;
const START_DELAY_MS = 3 * 60_000;
const CLAUDE_KEEP_MS = 14 * DAY_MS;
const CODEX_KEEP_MS = 30 * DAY_MS;
const SLUG_MAX = 200;
const WALK_DEPTH = 4;
const ROLLOUT = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TRANSCRIPT = new RegExp(`^(${UUID})\\.jsonl$`, 'i');
const SIDECAR = new RegExp(`^${UUID}$`, 'i');
/** Windows and macOS treat folder names as case-insensitive. */
const CASE_FOLD = process.platform === 'win32' || process.platform === 'darwin';
const fold = (value: string): string => CASE_FOLD ? value.toLowerCase() : value;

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

/** Claude Code derives project folder names from working paths, truncating after 200 characters and appending a hash. Ignore the hash. */
export function claudeSlug(path: string): string { return path.replace(/[^a-zA-Z0-9]/g, '-'); }

/** Check membership in the sanitized, case-normalized set of protected names. Compare only the first 200 characters for long names. */
export function claudeSlugKept(slug: string, sanitized: ReadonlySet<string>): boolean {
  if (sanitized.has(slug)) return true;
  if (slug.length <= SLUG_MAX) return false;
  for (const s of sanitized) if (s.length > SLUG_MAX && slug.startsWith(s.slice(0, SLUG_MAX))) return true;
  return false;
}

/** Delete a rollout only if it predates the cutoff and its lowercase ID belongs to no live session. */
export function codexRolloutExpired(name: string, mtimeMs: number, live: ReadonlySet<string>, now: number): boolean {
  const id = ROLLOUT.exec(name)?.[1]?.toLowerCase();
  if (!id || now - mtimeMs <= CODEX_KEEP_MS) return false;
  return !live.has(id);
}

/** Working folders referenced by sessions, including session folders, worktrees, write delegation copies and delegation working folders. */
export function collectLiveFolders(sessions: Iterable<Session>): string[] {
  const out = new Set<string>();
  for (const session of sessions) {
    if (session.projectPath) out.add(session.projectPath);
    for (const item of session.delegations ?? []) {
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
    for (const thread of Object.values(session.engineThreads ?? {})) add(thread?.threadId);
    add(session.externalThread?.thread);
    for (const id of session.externalThread?.forks ?? []) add(id);
  }
  return out;
}

/** Is this a real directory (neither link nor junction) whose resolved path lies inside the engine home? */
async function safeDir(path: string, rootReal: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const real = await realpath(path);
    return real === rootReal || real.startsWith(rootReal + sep);
  } catch { return false; }
}

async function subDirs(dir: string, rootReal: string): Promise<string[]> {
  try {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory() && !entry.isSymbolicLink() && await safeDir(join(dir, entry.name), rootReal)) out.push(entry.name);
    return out;
  } catch { return []; }
}

/** List account directories under the engine directory in the engine home. Return an empty list if any component is a link. */
async function accountDirs(dataDir: string, engine: string): Promise<{ rootReal: string; homes: string; accounts: string[] } | undefined> {
  const engineHomes = join(dataDir, 'engine-homes');
  const homes = join(engineHomes, engine);
  const rootReal = await realpath(engineHomes).catch(() => undefined);
  if (!rootReal || !await safeDir(engineHomes, rootReal) || !await safeDir(homes, rootReal)) return undefined;
  return { rootReal, homes, accounts: (await subDirs(homes, rootReal)).filter(name => validAccountId(name)) };
}

/** Latest modification time and total file size without following links. Use the current time if any folder exceeds the depth limit. */
async function newestAndSize(dir: string, depth = 0): Promise<{ newest: number; bytes: number } | undefined> {
  try {
    const own = await lstat(dir);
    if (own.isSymbolicLink() || !own.isDirectory()) return undefined;
    let newest = own.mtimeMs;
    let bytes = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (!info) continue;
      newest = Math.max(newest, info.mtimeMs);
      if (info.isFile()) bytes += info.size;
      else if (info.isDirectory()) {
        if (depth + 1 >= WALK_DEPTH) return { newest: Date.now(), bytes };
        const inner = await newestAndSize(path, depth + 1);
        if (!inner) return { newest: Date.now(), bytes };
        newest = Math.max(newest, inner.newest);
        bytes += inner.bytes;
      }
    }
    return { newest, bytes };
  } catch { return undefined; }
}

/** Currently live sessions, including those in the trash. */
function liveSessions(deps: RetentionDeps): Session[] {
  return [...deps.sessions().values(), ...deps.trashed()];
}

/** Protect Claude project names for both supplied and resolved paths. Resolve each path only once per sweep. */
async function liveSlugs(deps: RetentionDeps, reals: Map<string, string | undefined>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const folder of collectLiveFolders(liveSessions(deps))) {
    out.add(fold(claudeSlug(folder)));
    if (!reals.has(folder)) reals.set(folder, await realpath(folder).catch(() => undefined));
    const real = reals.get(folder);
    if (real) out.add(fold(claudeSlug(real)));
  }
  return out;
}

async function pruneClaudeTranscripts(deps: RetentionDeps, report: RetentionReport, now: number): Promise<void> {
  const chain = await accountDirs(deps.store.directory, 'claude');
  if (!chain) return;
  const reals = new Map<string, string | undefined>();
  const sanitized = await liveSlugs(deps, reals);
  for (const account of chain.accounts) {
    const projects = join(chain.homes, account, 'projects');
    if (!await safeDir(projects, chain.rootReal)) continue;
    for (const slug of await subDirs(projects, chain.rootReal)) {
      if (deps.closing()) return;
      if (claudeSlugKept(fold(slug), sanitized)) continue;
      const dir = join(projects, slug);
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      // Measure matching side directories (subtask history) first. Keep the main file if its side directory is recent. Preserve memory/ and unknown entries.
      const sidecars = new Map<string, { path: string; newest: number; bytes: number }>();
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !SIDECAR.test(entry.name)) continue;
        const path = join(dir, entry.name);
        const stat = await newestAndSize(path);
        sidecars.set(entry.name.toLowerCase(), { path, newest: stat?.newest ?? now, bytes: stat?.bytes ?? 0 });
      }
      const recent = (id: string): boolean => { const side = sidecars.get(id); return side !== undefined && now - side.newest <= CLAUDE_KEEP_MS; };
      const files: Array<{ id: string; path: string; size: number }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !TRANSCRIPT.test(entry.name)) continue;
        const id = entry.name.slice(0, -6).toLowerCase();
        const info = await lstat(join(dir, entry.name)).catch(() => undefined);
        if (info?.isFile() && now - info.mtimeMs > CLAUDE_KEEP_MS && !recent(id)) files.push({ id, path: join(dir, entry.name), size: info.size });
      }
      const present = new Set(entries.flatMap(entry => entry.isFile() && TRANSCRIPT.test(entry.name) ? [entry.name.slice(0, -6).toLowerCase()] : []));
      const doomed = new Set(files.map(file => file.id));
      const sides = [...sidecars].filter(([id, side]) => (!present.has(id) || doomed.has(id)) && now - side.newest > CLAUDE_KEEP_MS);
      if (!files.length && !sides.length) { await rmdir(dir).catch(() => undefined); continue; }
      // Recompute protected names once per folder immediately before deletion to include new sessions.
      if (deps.closing() || claudeSlugKept(fold(slug), await liveSlugs(deps, reals))) continue;
      let removed = false;
      for (const file of files) {
        try { await rm(file.path, { force: true }); report.bytes += file.size; removed = true; } catch { /* Retry next cycle. */ }
      }
      for (const [, side] of sides) {
        try { await rm(side.path, { recursive: true, force: true }); report.bytes += side.bytes; removed = true; } catch { /* Retry next cycle. */ }
      }
      if (removed) report.claudeFolders += 1;
      await rmdir(dir).catch(() => undefined); // Only removes empty directories.
    }
  }
}

async function pruneCodexRollouts(deps: RetentionDeps, report: RetentionReport, now: number): Promise<void> {
  const chain = await accountDirs(deps.store.directory, 'codex');
  if (!chain) return;
  const { rootReal } = chain;
  const live = collectLiveThreadIds(liveSessions(deps));
  for (const account of chain.accounts) {
    const root = join(chain.homes, account, 'sessions');
    if (!await safeDir(root, rootReal)) continue;
    for (const year of (await subDirs(root, rootReal)).filter(name => /^\d{4}$/.test(name))) {
      for (const month of (await subDirs(join(root, year), rootReal)).filter(name => /^\d{2}$/.test(name))) {
        for (const day of (await subDirs(join(root, year, month), rootReal)).filter(name => /^\d{2}$/.test(name))) {
          const dayDir = join(root, year, month, day);
          let entries;
          try { entries = await readdir(dayDir, { withFileTypes: true }); } catch { continue; }
          // Recompute once per date directory to catch new references.
          const fresh = collectLiveThreadIds(liveSessions(deps));
          for (const entry of entries) {
            if (deps.closing()) return;
            if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
            const file = join(dayDir, entry.name);
            try {
              const info = await lstat(file);
              if (!info.isFile() || !codexRolloutExpired(entry.name, info.mtimeMs, live, now) || !codexRolloutExpired(entry.name, info.mtimeMs, fresh, now)) continue;
              await rm(file, { force: true });
              report.codexFiles += 1;
              report.bytes += info.size;
            } catch { /* Skip this entry. */ }
          }
          for (const dir of [dayDir, join(root, year, month), join(root, year)]) await rmdir(dir).catch(() => undefined);
        }
      }
    }
  }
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
  const runOnce = (): Promise<RetentionReport> => {
    const report: RetentionReport = { claudeFolders: 0, codexFiles: 0, bytes: 0 };
    if (current || deps.closing()) return Promise.resolve(report);
    archiveDue = true;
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
        () => pruneClaudeTranscripts(deps, report, Date.now()),
        () => pruneCodexRollouts(deps, report, Date.now()),
      ];
      for (const step of steps) {
        if (deps.closing()) break;
        try { await step(); } catch { /* A failed step must not block the next one. */ }
      }
      if (report.claudeFolders || report.codexFiles) logLine('backend', /* i18n-keep: app log */ `앱 데이터 정리: Claude 기록 ${report.claudeFolders}개 · Codex 기록 ${report.codexFiles}개 · ${Math.round(report.bytes / 1048576)}MB`);
      return report;
    })();
    current = run;
    void run.finally(() => { if (current === run) current = undefined; });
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
      await Promise.all([current, sweeping]).catch(() => undefined);
    },
    runOnce,
    sweepPlaces: sweep,
  };
}
