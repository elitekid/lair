// Cache folder status (missing or branch) without invoking Git.
// Only for subfolders below a repository root, asynchronously check once whether the parent repository ignores them. Cache for five minutes. Ignored paths have empty status.
// Watch the directory containing HEAD and immediately reread and notify on HEAD changes. Use one OS watcher per repository, up to 32.
// Refresh unwatched folders only after ten seconds.
import { execFile } from 'node:child_process';
import { type FSWatcher, type Stats, readFileSync, realpathSync, statSync, watch } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FolderStatus } from '../shared/contracts';
import { isBroadRoot, isNeutralFolder } from './broad-scope';
import { findGit, ignoredByTop, ignoredByTopResult, ignoredPathsByTop } from './git-changes';
import { withinPath } from './path-compare';

const FRESH_MS = 10_000;
const MAX_WATCHERS = 32;
const MAX_DEPTH = 64;
const NOTIFY_MS = 200;
const IGNORE_MS = 5 * 60_000;

interface Entry { at: number; value: FolderStatus; gitDir?: string; sub?: true }

function statDotGit(path: string, candidates?: Map<string, Stats | null>): Stats | null | undefined {
  const known = candidates?.get(path);
  if (known !== undefined) return known;
  try {
    const info = statSync(path);
    candidates?.set(path, info);
    return info;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      candidates?.set(path, null);
      return null;
    }
    return undefined;
  }
}

/** Walk upward to find the repository. top is the worktree root containing .git. For a .git file (worktrees or submodules), follow its gitdir. */
function findGitDir(start: string, candidates?: Map<string, Stats | null>): { gitDir: string; worktree: boolean; top: string } | undefined {
  let dir = start;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const dotGit = join(dir, '.git');
    const info = statDotGit(dotGit, candidates);
    if (info?.isDirectory()) return { gitDir: dotGit, worktree: false, top: dir };
    if (info?.isFile()) {
      if (info.size > 64 * 1024) return undefined;
      try {
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
        if (!match) return undefined;
        const gitDir = isAbsolute(match[1]) ? match[1] : resolve(dir, match[1]);
        return { gitDir, worktree: /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitDir), top: dir };
      } catch { return undefined; }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** Return the HEAD branch name, first seven detached commit digits or an empty value on read failure. */
function readHead(gitDir: string): FolderStatus {
  let text: string;
  try { text = readFileSync(join(gitDir, 'HEAD'), 'utf8').slice(0, 1024).trim(); }
  catch { return {}; }
  const ref = /^ref:\s*(\S{1,255})$/.exec(text);
  if (ref) return { branch: ref[1].replace(/^refs\/heads\//, '') };
  if (/^[\da-f]{40}([\da-f]{24})?$/i.test(text)) return { commit: text.slice(0, 7).toLowerCase() };
  return {};
}

/** Inherited Git variables that could redirect to another repository (same as GIT_ENV_DROP in git-changes.ts). */
const GIT_ENV_DROP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES'];

/**
 * Key write reservations by worktree root inside Git repositories and by the folder's real path elsewhere.
 * Use the folder's own real path when ignored by an ancestor repository, as in delegation-write.ts resolveScope.
 * Resolve real paths on every call to prevent alias or link bypasses. Use the folder itself if Git is absent or takes over five seconds.
 * Throw if the folder's own real path cannot be resolved. Missing folders cannot be reserved.
 */
export async function writeTargetKey(folder: string): Promise<string> {
  const real = await realpath(folder);
  const git = await findGit().catch(() => null);
  if (!git) return real;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const key of GIT_ENV_DROP) delete env[key];
  const top = await new Promise<string>(done => {
    execFile(git, ['--no-pager', 'rev-parse', '--show-toplevel'], { cwd: real, env, timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => done(error ? '' : String(stdout).trim()));
  });
  if (!top) return real;
  const topReal = await realpath(top).catch(() => real);
  if (topReal !== real && await ignoredByTop(topReal, relative(topReal, real).split(sep).join('/'))) return real;
  return topReal;
}

export class FolderStatusCache {
  private readonly entries = new Map<string, Entry>();
  private readonly watchers = new Map<string, FSWatcher>();
  /** After watcher errors use ten-second refreshes without reattaching to prevent repeated failures. */
  private readonly failed = new Set<string>();
  /** Cache ignore checks for non-root subfolders for five minutes. */
  private readonly ignored = new Map<string, { value: boolean; at: number }>();
  /** Pending paths and completion promises awaited by peekSettled. Clear on success, failure or close. */
  private readonly probing = new Map<string, Promise<void>>();
  private readonly ignoreBatches = new Map<string, { paths: Set<string>; result: Promise<Set<string> | null> }>();
  /** Last known status for broad folders (assume present initially) and pending existence checks. read removes unrequested paths. */
  private readonly broadSeen = new Map<string, FolderStatus>();
  private readonly checking = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly onChange: () => void) {}

  /** Preserve first-seen path order to keep watcher selection stable. */
  readSnapshot(root: string | null, projects: Iterable<{ path: string }>, folders: Iterable<{ path?: string | null }>,
    sessions: Iterable<{ projectPath: string; temporary?: boolean }>, hideTemporary: boolean): Record<string, FolderStatus> {
    const paths = new Set<string>();
    if (root) paths.add(root);
    for (const project of projects) paths.add(project.path);
    for (const folder of folders) if (folder.path) paths.add(folder.path);
    for (const session of sessions) if (!hideTemporary || !session.temporary) paths.add(session.projectPath);
    return this.read(paths);
  }

  /** Return per-path status using cached values for watched repositories. Clean up unrequested paths and their repository watchers. */
  read(paths: Iterable<string>): Record<string, FolderStatus> {
    const out: Record<string, FolderStatus> = {};
    const candidates = new Map<string, Stats | null>();
    const now = Date.now();
    for (const path of paths) {
      if (!path || Object.hasOwn(out, path)) continue;
      let entry = this.entries.get(path);
      if (!entry || this.stale(path, entry, now)) {
        entry = this.load(path, now, true, candidates);
        this.entries.set(path, entry);
      }
      out[path] = { ...entry.value };
    }
    for (const path of this.entries.keys()) if (!Object.hasOwn(out, path)) this.entries.delete(path);
    for (const path of this.broadSeen.keys()) if (!Object.hasOwn(out, path) && !this.checking.has(path)) this.broadSeen.delete(path);
    // Keep peek-only paths too. Evict after twice the cache lifetime, preserving pending checks.
    for (const [path, known] of this.ignored) {
      if (!Object.hasOwn(out, path) && !this.probing.has(path) && now - known.at > IGNORE_MS * 2) this.ignored.delete(path);
    }
    const used = new Set([...this.entries.values()].map(entry => entry.gitDir));
    for (const [gitDir, watcher] of this.watchers) if (!used.has(gitDir)) { watcher.close(); this.watchers.delete(gitDir); }
    return out;
  }

  /**
   * Read one path. Use cached values if watched or under ten seconds old, otherwise apply load's checks.
   * Never add watchers, prune entries or watchers, or cache the result. read handles cleanup.
   */
  peek(path: string): FolderStatus {
    const entry = this.entries.get(path);
    const now = Date.now();
    if (entry && !this.stale(path, entry, now)) return { ...entry.value };
    return { ...this.load(path, now, false).value };
  }

  /**
   * Like peek, but wait for the first pending subfolder ignore check when uncached so the initial Git value does not stick.
   * Return peek immediately with any cached decision, even during stale refresh. Each Git call has a timeout to bound the wait.
   * Concurrent requests for the same path share a promise.
   */
  async peekSettled(path: string): Promise<FolderStatus> {
    const entry = this.entries.get(path);
    if (entry && !this.stale(path, entry, Date.now())) return { ...entry.value };
    const remembered = this.ignored.has(path);
    const first = this.peek(path);
    const pending = this.probing.get(path);
    if (!pending || remembered || this.closed) return first;
    await pending;
    return this.peek(path);
  }

  /** Refresh even watched subfolders when ignore data is missing or five minutes old because ignore rules can change. */
  private stale(path: string, entry: Entry, now: number): boolean {
    if (entry.sub) {
      const known = this.ignored.get(path);
      if (!known || now - known.at > IGNORE_MS) return true;
    }
    const watched = entry.gitDir !== undefined && this.watchers.has(entry.gitDir);
    return !watched && now - entry.at > FRESH_MS;
  }

  /** Watched repository count for monitoring overhead. */
  get watching(): number { return this.watchers.size; }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.entries.clear();
    this.ignored.clear();
    this.probing.clear();
    this.broadSeen.clear();
    this.checking.clear();
  }

  private load(path: string, now: number, watch: boolean, candidates?: Map<string, Stats | null>): Entry {
    // For broad folders skip synchronous stat, ancestor .git searches, HEAD reads and watchers. Return last known status immediately (initially present) and check existence asynchronously.
    // The app creates neutral folders on demand for folderless conversations. Compare registered paths without per-conversation stat calls.
    if (isNeutralFolder(path)) return { at: now, value: {} };
    if (isBroadRoot(path)) {
      this.checkBroad(path);
      return { at: now, value: { ...this.broadSeen.get(path) } };
    }
    try { if (!statSync(path).isDirectory()) return { at: now, value: { missing: true } }; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { at: now, value: code === 'ENOENT' || code === 'ENOTDIR' ? { missing: true } : {} };
    }
    const found = findGitDir(path, candidates);
    if (!found) return { at: now, value: {} };
    if (found.top !== path) {
      // For subfolders honor even stale ignore results (empty status and no watcher if ignored). Refresh stale or missing data in the background. Use Git status only without cached data.
      const known = this.ignored.get(path);
      if (!known || now - known.at > IGNORE_MS) this.probe(path, found.top);
      if (known?.value) return { at: now, value: {}, sub: true };
    }
    const value = readHead(found.gitDir);
    if (found.worktree) value.worktree = true;
    if (watch) this.watch(found.gitDir);
    return { at: now, value, gitDir: found.gitDir, ...(found.top !== path ? { sub: true as const } : {}) };
  }

  /** Check broad folder existence asynchronously once. Share pending checks per path. Invalidate and notify on change. */
  private checkBroad(path: string): void {
    if (this.closed || this.checking.has(path)) return;
    let task!: Promise<void>;
    task = stat(path).then<FolderStatus, FolderStatus>(
      info => (info.isDirectory() ? {} : { missing: true }),
      (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? { missing: true } : {}),
    ).then(value => {
      if (this.checking.get(path) === task) this.checking.delete(path);
      if (this.closed) return;
      const before = Boolean(this.broadSeen.get(path)?.missing);
      this.broadSeen.set(path, value);
      if (before !== Boolean(value.missing)) {
        this.entries.delete(path);
        this.notify();
      }
    });
    this.checking.set(path, task);
  }

  /** Cache whether the parent repository ignores the folder. Invalidate and notify on change or an initial true result. */
  private probe(path: string, top: string) {
    if (this.closed || this.probing.has(path)) return;
    let task!: Promise<void>;
    task = (async () => {
      await Promise.resolve(); // Always yield once so probing registration below precedes completion.
      const before = this.ignored.get(path);
      let value = false;
      let at = Date.now();
      let failed = false;
      try {
        const topReal = realpathSync(top);
        const real = realpathSync(path);
        const rel = relative(topReal, real).split(sep).join('/');
        // Batch only paths registered in this turn. Check requests arriving during Git execution in the next batch.
        let batch = this.ignoreBatches.get(topReal);
        if (!batch) {
          const paths = new Set<string>();
          const result = Promise.resolve().then(() => {
            this.ignoreBatches.delete(topReal);
            return ignoredPathsByTop(topReal, paths);
          });
          batch = { paths, result };
          this.ignoreBatches.set(topReal, batch);
        }
        batch.paths.add(rel);
        const result = await ignoredByTopResult(topReal, rel, await batch.result);
        if (result === 'error') failed = true;
        else value = result;
      } catch { failed = true; }
      if (failed) {
        // Never cache failures as false for five minutes. Retain the previous value and retry after 30 seconds.
        value = before?.value ?? false;
        at = Date.now() - IGNORE_MS + 30_000;
      }
      if (this.probing.get(path) === task) this.probing.delete(path);
      if (this.closed) return;
      this.ignored.set(path, { value, at });
      if (before ? before.value !== value : value) {
        this.entries.delete(path);
        this.notify();
      }
    })();
    this.probing.set(path, task);
  }

  private notify() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.closed) this.onChange(); }, NOTIFY_MS);
  }

  private watch(gitDir: string) {
    if (this.closed || this.watchers.has(gitDir) || this.failed.has(gitDir) || this.watchers.size >= MAX_WATCHERS) return;
    try {
      // Git writes HEAD.lock then renames it to HEAD. Listen only for HEAD events in that directory.
      const watcher = watch(gitDir, { persistent: false }, (_event, name) => { if (!name || name === 'HEAD') this.invalidate(gitDir); });
      watcher.on('error', () => {
        watcher.close();
        this.watchers.delete(gitDir);
        this.failed.add(gitDir);
        for (const [path, entry] of this.entries) if (entry.gitDir === gitDir) this.entries.delete(path);
      });
      this.watchers.set(gitDir, watcher);
    } catch { /* Refresh after ten seconds if watcher setup fails. */ }
  }

  /**
   * On moves, clear status and ignore caches for these paths and descendants, plus status for their gitDirs.
   * Leave watchers unchanged. The next read prunes unused watchers. Notify via the existing invalidate flow.
   */
  invalidatePaths(paths: string[]): void {
    if (this.closed || !paths.length) return;
    const gitDirs = new Set<string>();
    for (const [path, entry] of this.entries) {
      if (!paths.some(root => withinPath(root, path))) continue;
      if (entry.gitDir) gitDirs.add(entry.gitDir);
      this.entries.delete(path);
    }
    for (const path of [...this.ignored.keys()]) if (!this.probing.has(path) && paths.some(root => withinPath(root, path))) this.ignored.delete(path);
    for (const path of [...this.broadSeen.keys()]) if (!this.checking.has(path) && paths.some(root => withinPath(root, path))) this.broadSeen.delete(path);
    for (const gitDir of gitDirs) this.invalidate(gitDir);
    if (!gitDirs.size) this.notify();
  }

  /**
   * Before renaming folders close gitDir watchers inside them and clear those gitDir caches because Windows watcher handles block renames.
   * No explicit restart is needed. After invalidate notifies, the next read calls load(watch=true) for gitDirs on surviving paths.
   */
  suspendWithin(paths: string[]): void {
    if (this.closed || !paths.length) return;
    for (const [gitDir, watcher] of [...this.watchers]) {
      if (!paths.some(root => withinPath(root, gitDir))) continue;
      try { watcher.close(); } catch { /* Already closed. */ }
      this.watchers.delete(gitDir);
      this.invalidate(gitDir);
    }
  }

  private invalidate(gitDir: string) {
    for (const [path, entry] of this.entries) if (entry.gitDir === gitDir) this.entries.delete(path);
    this.notify();
  }
}
