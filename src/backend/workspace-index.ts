// File index for one watched workspace. Share scan rules and constants defined in workspace-scan.ts.
// WorkspaceWatch creates the index and disposes it on stop. Named watch events only signal paths to recheck.
import { lstat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isPlainPath } from './path-compare';
import { listable, MAX_DEPTH, MAX_ENTRIES, nameParts, scanIndexed, SKIPPED_DIRECTORIES, type IndexedFile } from './workspace-scan';

export function comparable(value: string): string {
  // Lowercasing ASCII capital I depends on locale.
  const lower = /[^\x00-\x7f]/.test(value) ? value.normalize('NFC').toLocaleLowerCase()
    : value.includes('I') ? value.toLocaleLowerCase() : value.toLowerCase();
  return sep === '/' ? lower : lower.replaceAll(sep, '/');
}

type SearchableFile = IndexedFile & { searchPath: string; searchName: string };

/** Rebuild the entire index when a window collects more than this many names. */
const MAX_EVENT_NAMES = 500;

/** Folder to live indexes. Always unregister on dispose. */
const live = new Map<string, Set<WorkspaceIndex>>();

/** Return a usable index within limits, or null for the caller to scan disk. */
export function workspaceIndexFor(root: string): WorkspaceIndex | null {
  for (const index of live.get(root) ?? []) if (index.usable()) return index;
  return null;
}

/** Rebuild all live indexes for the folder so manual refresh corrects any subscriber's response. */
export function rebuildWorkspaceIndexes(root: string): void {
  for (const index of live.get(root) ?? []) void index.update(null);
}

/** Stop using the index above this fraction of the scan visit limit. */
const VISITED_USABLE_RATIO = 0.9;

/** One pending change. Merge names until a rebuild request supersedes them. hidden counts discarded names. */
type Pending = { names: Set<string>; hidden: number; rebuild: boolean; done: Promise<void> };

export class WorkspaceIndex {
  private files = new Map<string, SearchableFile>();
  /** Relative paths of all ancestor directories containing files. Detect directories replaced by files without scanning all keys per new file event. */
  private dirs = new Set<string>();
  /** Estimate visited entries using the scan limit criteria. Add later file insertions and directory rescan visits to the initial build count. */
  private visited = 0;
  /** Limit reached. Skip queries and event updates on this index. Queries fall back to scans. */
  private truncated = false;
  /** Actual visits still exceeded 90% immediately after a rebuild. Permanently disable this index and avoid repeated rebuilds. */
  private settledOver = false;
  private disposed = false;
  /** Active task, initially build. Never run two concurrently. */
  private active: Promise<void>;
  /** Keep only one pending change to run after the active task. */
  private queued: Pending | null = null;

  constructor(private root: string) {
    const set = live.get(root) ?? new Set<WorkspaceIndex>();
    set.add(this);
    live.set(root, set);
    this.active = this.build();
  }

  /** The 90% threshold leaves room for unmeasured growth in hidden entries whose events were dropped. */
  usable(): boolean { return !this.disposed && !this.truncated && !this.settledOver; }

  /** Wait until all changes received so far are applied. */
  idle(): Promise<void> { return this.queued ? this.queued.done : this.active; }

  list(): SearchableFile[] { return [...this.files.values()]; }

  /** Apply changed names. Rebuild for null (unnamed events or manual refresh) or too many names. Never throw. Return the same Promise for a shared pending change. */
  update(names: Set<string> | null, hidden = 0): Promise<void> {
    let pending = this.queued;
    if (!pending) {
      const created: Pending = { names: new Set(), hidden: 0, rebuild: false, done: Promise.resolve() };
      created.done = this.active.then(() => {
        if (this.queued === created) this.queued = null;
        return this.reflect(created.names, created.rebuild, created.hidden);
      });
      this.queued = created;
      this.active = created.done;
      pending = created;
    }
    if (!pending.rebuild) {
      pending.hidden += hidden;
      if (names === null) pending.rebuild = true;
      else for (const name of names) pending.names.add(name);
      if (pending.rebuild || pending.names.size > MAX_EVENT_NAMES) { pending.rebuild = true; pending.names = new Set(); }
    }
    return pending.done;
  }

  dispose(): void {
    this.disposed = true;
    this.files = new Map();
    this.dirs = new Set();
    this.queued = null;
    const set = live.get(this.root);
    set?.delete(this);
    if (set && !set.size) live.delete(this.root);
  }

  private async build(): Promise<void> {
    try {
      const scan = await scanIndexed(this.root);
      if (scan.truncated) {
        this.truncated = true;
        this.files.clear();
        this.dirs.clear();
        return;
      }
      if (this.disposed) return;
      this.files = new Map();
      this.dirs = new Set();
      for (const file of scan.files) this.put(file);
      this.visited = scan.visited;
      this.truncated = scan.statTruncated;
      this.settledOver = this.overLimit();
    } catch { this.truncated = true; }
  }

  private overLimit(): boolean { return this.visited > MAX_ENTRIES * VISITED_USABLE_RATIO; }

  private async reflect(names: Set<string>, rebuild: boolean, hidden: number): Promise<void> {
    if (this.disposed || this.truncated || this.settledOver) return;
    try {
      if (rebuild) return await this.build();
      // Count discarded names too because they may represent visits. Err on the side of overcounting.
      this.visited += hidden;
      // If the estimate exceeds the limit, rebuild once for an actual count before disabling. If still over, build sets settledOver.
      if (this.overLimit()) return await this.build();
      for (const raw of names) {
        if (this.disposed) return;
        if (!listable(raw)) continue;
        const parts = nameParts(raw).filter(Boolean);
        if (!parts.length) continue;
        const relative = parts.join(sep);
        const path = join(this.root, relative);
        const info = await lstat(path).catch(() => null);
        if (this.disposed) return;
        if (info?.isDirectory() && !info.isSymbolicLink() && SKIPPED_DIRECTORIES.has(parts[parts.length - 1])) {
          // Scans skip directories with this name. Remove the matching file and any indexed descendants (only if present in dirs).
          if (this.files.delete(relative)) this.visited = Math.max(0, this.visited - 1);
          if (this.dirs.has(relative)) this.removeTree(relative);
          continue;
        }
        if (info?.isFile() && parts.length <= MAX_DEPTH + 1 && await isPlainPath(path, this.root)) {
          // Remove old descendants when a directory becomes a file.
          if (this.dirs.has(relative)) this.removeTree(relative);
          if (!this.files.has(relative)) this.visited++;
          this.files.delete(relative);
          this.put({ path, relative, name: parts[parts.length - 1], size: info.size, modifiedAt: info.mtime.toISOString(), modifiedMs: info.mtimeMs });
        } else if (info?.isDirectory() && !info.isSymbolicLink()) {
          if (parts.length <= MAX_DEPTH) {
            // Rescan only this subtree. The scanner checks links immediately before reading.
            const scan = await scanIndexed(this.root, path, parts.length);
            if (this.disposed) return;
            this.removeTree(relative);
            for (const file of scan.files) this.put(file);
            this.visited += 1 + scan.visited;
            if (scan.truncated || scan.statTruncated) this.truncated = true;
          } else {
            // Scans also skip directories beyond the depth limit and mark them truncated.
            this.removeTree(relative);
            if (await isPlainPath(path, this.root)) this.truncated = true;
          }
        } else this.removeGone(relative);
        if (this.truncated) return;
        if (this.overLimit()) return await this.build();
      }
    } catch { this.truncated = true; }
  }

  /** Insert the file and record every ancestor directory in dirs. */
  private put(file: IndexedFile): void {
    const searchPath = comparable(file.relative);
    const searchName = searchPath.slice(searchPath.lastIndexOf('/') + 1);
    this.files.set(file.relative, Object.assign(file, { searchPath, searchName }));
    for (let at = file.relative.lastIndexOf(sep); at > 0; at = file.relative.lastIndexOf(sep, at - 1)) {
      const dir = file.relative.slice(0, at);
      if (this.dirs.has(dir)) break;
      this.dirs.add(dir);
    }
  }

  /** Remove the path and its descendants. This scans all keys, so use only for directories or entries in dirs. */
  private removeTree(relative: string): void {
    const below = relative + sep;
    for (const key of this.files.keys()) if (key === relative || key.startsWith(below)) this.files.delete(key);
    for (const key of this.dirs) if (key === relative || key.startsWith(below)) this.dirs.delete(key);
  }

  /** Remove a vanished file by key alone. Otherwise remove descendants only for former directories in dirs. Do nothing if neither matches. */
  private removeGone(relative: string): void {
    if (this.files.delete(relative)) { this.visited = Math.max(0, this.visited - 1); return; }
    if (this.dirs.has(relative)) this.removeTree(relative);
  }
}
