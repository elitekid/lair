// File search for the workspace view in the file library.
import { constants, type Dirent } from 'node:fs';
import { access, lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isBroadRoot } from './broad-scope';
import { withinPath } from './path-compare';
import { comparable, rebuildWorkspaceIndexes, WorkspaceIndex, workspaceIndexFor } from './workspace-index';
import { DIRECTORY_LIMIT, directoryNative, rankAdd, rankBegin, rankEnd, watchOpen, type PruvWatch } from './checkpoint-native';
import { MAX_DEPTH, MAX_ENTRIES, SCAN_TIME_MS, scanFiles, SKIPPED_DIRECTORIES, STAT_BATCH, STAT_TIME_MS, type IndexedFile, type ScannedFile } from './workspace-scan';
import type { FolderEntry, FolderListing, WorkspaceFile, WorkspaceListing } from '../shared/contracts';

const MAX_MATCHES = 200;
const RECENT_FILES = 100;

/** Name nested files with / as project file requests do. Scan rows use the platform separator. */
const listedName = (relative: string): string => sep === '/' ? relative : relative.replaceAll(sep, '/');

/**
 * Search regular files within the workspace by filename or directory path. Without a query return recently modified files.
 * Skip hidden entries and dependency directories. Never follow symlinks. Flag truncated on depth, entry count or time limits.
 */
export async function listWorkspace(root: string, query: string): Promise<WorkspaceListing> {
  // Never enumerate broad-scope directories or collect recent files there.
  if (isBroadRoot(root)) return { root, items: [], truncated: false, skipped: 'broad' };
  const terms = comparable(query.replace(/\\/g, '/')).split(/\s+/).filter(Boolean);
  // Use the index for watched directories. Fall back to scanning below if missing or truncated.
  const index = workspaceIndexFor(root);
  if (index) {
    await index.idle();
    if (index.usable()) return answerFromIndex(root, terms, index.list());
  }
  const scan = await scanFiles(root);
  let truncated = scan.truncated;

  // For queries prefer filename matches, then shorter paths, before checking only size and time.
  const picked = pickCandidates(scan.files, terms);
  const candidates = picked.candidates;
  let cut = picked.cut;
  if (cut) truncated = true;
  const statDeadline = Date.now() + STAT_TIME_MS;
  const found: Array<{ file: ScannedFile; relative: string; size: number; modifiedMs: number }> = [];
  for (let start = 0; start < candidates.length; start += STAT_BATCH) {
    if (Date.now() > statDeadline) { truncated = true; break; }
    const batch = candidates.slice(start, start + STAT_BATCH);
    const stats = await Promise.all(batch.map(file => lstat(file.path).catch(() => null)));
    stats.forEach((info, index) => {
      // Exclude entries replaced by links or directories after scanning.
      if (!info || !info.isFile() || info.isSymbolicLink()) return;
      const file = batch[index];
      found.push({ file, relative: file.relative, size: info.size, modifiedMs: info.mtimeMs });
    });
  }
  // Format dates only for returned entries, rounding like Stats.mtime and the workspace-scan index.
  const item = ({ file, size, modifiedMs }: typeof found[number]): WorkspaceFile => ({ path: file.path, relative: listedName(file.relative), name: file.name,
    size, modifiedAt: new Date(Math.round(modifiedMs)).toISOString() });
  // Rank recent files by modification time before constructing only the entries to return.
  if (!terms.length) return listingOf(root, truncated, rankRecent(found).map(i => item(found[i])), found.length > RECENT_FILES ? 'recent' : cut);
  return listingOf(root, truncated, found.map(item), cut);
}

/** Reuse indexed search strings for matching and rank paths in one pass. */
function pickCandidates<T extends ScannedFile & { searchPath?: string; searchName?: string }>(files: T[], terms: string[]) {
  if (!terms.length) return { candidates: files, cut: undefined };
  rankBegin(MAX_MATCHES);
  addPicked(files, terms);
  const { order, matched } = rankEnd(i => files[i].relative);
  return { candidates: order.map(i => files[i]), cut: matched > MAX_MATCHES ? 'matches' as const : undefined };
}

// Isolate the fill loop to prevent repeated mid-loop optimization and subsequent deoptimization on every caller invocation.
function addPicked(files: ReadonlyArray<ScannedFile & { searchPath?: string; searchName?: string }>, terms: string[]): void {
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const path = file.searchPath ?? comparable(file.relative);
    if (!terms.every(term => path.includes(term))) continue;
    const name = file.searchName ?? comparable(file.name);
    rankAdd(i, Number(terms.every(term => name.includes(term))), file.relative.length);
  }
}

function addRecent(items: ReadonlyArray<{ modifiedMs: number }>): void {
  for (let i = 0; i < items.length; i++) rankAdd(i, items[i].modifiedMs, 0);
}

/** Indices of the top RECENT_FILES by descending modification time, breaking ties by path name. */
function rankRecent(files: ReadonlyArray<{ relative: string; modifiedMs: number }>): number[] {
  rankBegin(RECENT_FILES);
  addRecent(files);
  return rankEnd(i => files[i].relative).order;
}

function listingOf(root: string, truncated: boolean, items: WorkspaceFile[], cut: WorkspaceListing['cut']): WorkspaceListing {
  const listing: WorkspaceListing = { root, truncated, items };
  if (cut) { listing.cut = cut; listing.limit = cut === 'recent' ? RECENT_FILES : MAX_MATCHES; }
  return listing;
}

/** Produce the same response from a complete index without scanning disk. Rank recent files directly in the index and build only returned entries. */
function answerFromIndex(root: string, terms: string[], files: IndexedFile[]): WorkspaceListing {
  const file = ({ path, relative, name, size, modifiedAt }: IndexedFile): WorkspaceFile => ({ path, relative: listedName(relative), name, size, modifiedAt });
  if (!terms.length) return listingOf(root, false, rankRecent(files).map(i => file(files[i])), files.length > RECENT_FILES ? 'recent' : undefined);
  const picked = pickCandidates(files, terms);
  return listingOf(root, picked.cut !== undefined, picked.candidates.map(file), picked.cut);
}

const FOLDER_TIME_MS = 3000;

/**
 * In the file library's other folders view, list one directory within root or search names below it.
 * Resolve root and path and throw outside root. Report missing, inaccessible, sensitive or non-directory locations via problem.
 * Skip dot names and links. Never descend into sensitive directories. Pass real paths to sensitive.
 */
export async function listFolder(root: string, path: string | undefined, query: string | undefined, options: { sensitive: (realPath: string) => boolean }): Promise<FolderListing> {
  let realRoot: string;
  try { realRoot = await realpath(root); } catch (error) {
    // Report missing or unreadable selections as problems without throwing so the UI offers directory selection and retry.
    const code = (error as NodeJS.ErrnoException).code;
    const gone: FolderListing = { root, path: root, parent: null, entries: [], truncated: false, problem: code === 'EACCES' || code === 'EPERM' ? 'denied' : 'missing' };
    if (query?.trim()) gone.query = query.trim();
    return gone;
  }
  const wanted = path ? resolve(path) : realRoot;
  const text = query?.trim() ? query.trim() : undefined;
  const base = (shown: string, extra: Partial<FolderListing> = {}): FolderListing => {
    const listing: FolderListing = { root: realRoot, path: shown, parent: shown === realRoot ? null : dirname(shown), entries: [], truncated: false, ...extra };
    if (text) listing.query = text;
    return listing;
  };
  let real: string;
  try { real = await realpath(wanted); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!withinPath(realRoot, wanted)) return base(realRoot, { problem: 'outside' });
    return base(wanted, { problem: code === 'EACCES' || code === 'EPERM' ? 'denied' : 'missing' });
  }
  // Report locations outside the selected directory, including subdirectories replaced by links, without listing them.
  if (!withinPath(realRoot, real)) return base(realRoot, { problem: 'outside' });
  if (options.sensitive(real)) return base(real, { problem: 'sensitive' });
  try {
    if (!(await stat(real)).isDirectory()) return base(real, { problem: 'not-folder' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return base(real, { problem: code === 'ENOENT' ? 'missing' : 'denied' });
  }
  // Block searches without enumeration on broad paths and read single-level listings in batches.
  // Apply the same policy to subdirectories when the root has broad scope.
  const broad = isBroadRoot(realRoot) || isBroadRoot(real);
  if (broad && text) return base(real, { problem: 'broad' });
  let read: Awaited<ReturnType<typeof directoryNative>>;
  try {
    if (text) {
      await readdir(real, { withFileTypes: true });
      return searchFolder(real, text, base, options.sensitive);
    }
    read = await directoryNative(real, broad, FOLDER_TIME_MS, { statMs: FOLDER_TIME_MS, batch: STAT_BATCH });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return base(real, { problem: code === 'ENOENT' ? 'missing' : code === 'ENOTDIR' ? 'not-folder' : 'denied' });
  }
  const { names, values, limited } = read;
  const prefix = real.endsWith(sep) ? real : real + sep;
  const entries = names.map((name, i): FolderEntry => {
    const path = prefix + name;
    const at = i * 4;
    const entry: FolderEntry = { name, path, kind: values[at + 3] === 2 ? 'dir' : 'file' };
    if (entry.kind === 'file') {
      entry.size = values[at];
      entry.modifiedAt = new Date(Math.round(values[at + 1])).toISOString();
    }
    if (options.sensitive(path)) entry.problem = 'sensitive';
    else if (!values[at + 2]) entry.problem = 'denied';
    return entry;
  });
  return base(real, { entries, truncated: !!limited, ...(limited ? { cut: limited } : {}),
    ...(limited === 'entries' ? { limit: DIRECTORY_LIMIT } : {}) });
}

/** Return size, time and sensitivity or permission problems per entry. Return null for files lost or replaced by links or directories during scanning. */
async function folderEntry(path: string, name: string, kind: 'dir' | 'file', sensitive: (realPath: string) => boolean): Promise<FolderEntry | null> {
  const entry: FolderEntry = { name, path, kind };
  const info = await lstat(path).catch(() => null);
  if (!info || info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : !info.isDirectory())) return null;
  if (kind === 'file') {
    entry.size = info.size;
    entry.modifiedAt = info.mtime.toISOString();
  }
  if (sensitive(path)) entry.problem = 'sensitive';
  else if (!await access(path, constants.R_OK).then(() => true, () => false)) entry.problem = 'denied';
  return entry;
}

type FolderBase = (shown: string, extra?: Partial<FolderListing>) => FolderListing;

async function searchFolder(directory: string, text: string, base: FolderBase, sensitive: (realPath: string) => boolean): Promise<FolderListing> {
  const needle = comparable(text);
  const deadline = Date.now() + SCAN_TIME_MS;
  const hits: Array<{ path: string; name: string }> = [];
  const queue: Array<{ path: string; depth: number }> = [{ path: directory, depth: 0 }];
  let visited = 0;
  let truncated = false;
  let cut: FolderListing['cut'];
  let limit: number | undefined;
  scan: for (let next = 0; next < queue.length; next++) {
    const { path: current, depth } = queue[next];
    if (Date.now() > deadline) { truncated = true; cut = 'time'; break; }
    let dirents: Dirent[];
    // Skip queued subdirectories replaced by links or redirected outside the search root or into sensitive locations.
    if (depth > 0) {
      // Skip only the affected directory if it disappears between checks, including realpath failures.
      const checked = await lstat(current).then(async info => info.isDirectory() && !info.isSymbolicLink() ? await realpath(current) : null).catch(() => null);
      if (checked === null || !withinPath(directory, checked) || sensitive(checked)) continue;
    }
    try { dirents = await readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of dirents) {
      if (++visited > MAX_ENTRIES) { truncated = true; cut = 'entries'; limit = MAX_ENTRIES; break scan; }
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || sensitive(path)) continue;
        if (depth < MAX_DEPTH) queue.push({ path, depth: depth + 1 });
        else truncated = true;
      } else if (entry.isFile() && comparable(entry.name).includes(needle)) {
        if (hits.length >= MAX_MATCHES) { truncated = true; cut = 'matches'; limit = MAX_MATCHES; break scan; }
        hits.push({ path, name: entry.name });
      }
    }
  }
  const entries: FolderEntry[] = [];
  for (let start = 0; start < hits.length; start += STAT_BATCH) {
    const batch = hits.slice(start, start + STAT_BATCH);
    const items = await Promise.all(batch.map(hit => folderEntry(hit.path, hit.name, 'file', sensitive)));
    for (const item of items) if (item) entries.push(item);
  }
  const listing = base(directory, { entries, truncated });
  if (cut) listing.cut = cut;
  if (limit !== undefined) listing.limit = limit;
  return listing;
}

/** Time window for batching change notifications. */
const NOTIFY_DELAY_MS = 300;

/**
 * Watch only the selected workspace while its file library view is open.
 * Batch changes that may affect listings into one notice. On watcher error stop and report the interruption.
 */
export class WorkspaceWatch {
  private watcher: PruvWatch | null = null;
  private folder: string | null = null;
  private index: WorkspaceIndex | null = null;
  /** Last index update promise with notify attached. Avoid subscribing twice to the same promise. */
  private notifyFor: Promise<void> | null = null;

  constructor(private notify: (stopped: boolean) => void) {}

  /** Current watched directory or null. Before renaming, stop only watchers inside the affected directory. */
  get current(): string | null { return this.watcher ? this.folder : null; }

  /** Watch a directory. Keep an existing watch on the same directory, stop on null and return false on setup failure. */
  watch(folder: string | null): boolean {
    if (folder && folder === this.folder && this.watcher) {
      // Manual refresh calls again with the same directory. Rebuild the full index to recover missed events.
      rebuildWorkspaceIndexes(folder);
      return true;
    }
    this.stop();
    if (!folder) return false;
    // Never watch broad-scope directories recursively.
    if (isBroadRoot(folder)) return false;
    try {
      const watcher = watchOpen(folder, {
        recursive: true, windowMs: NOTIFY_DELAY_MS, maxNames: 500,
        hide: { dot: true, components: [...SKIPPED_DIRECTORIES] },
      }, batch => {
        if (this.watcher !== watcher) return;
        if (batch.kind === 'stopped') {
          this.stop();
          this.notify(true);
          return;
        }
        const index = this.index;
        if (!index) { this.notify(false); return; }
        const names = batch.kind === 'names' ? new Set(batch.names.toString('utf8').split('\0')) : null;
        const done = index.update(names, batch.hidden);
        if (this.notifyFor === done) return;
        this.notifyFor = done;
        void done.then(() => { if (this.watcher === watcher) this.notify(false); });
      });
      this.watcher = watcher;
      this.folder = folder;
      this.index = new WorkspaceIndex(folder);
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    this.notifyFor = null;
    this.index?.dispose();
    this.index = null;
    const watcher = this.watcher;
    this.watcher = null;
    this.folder = null;
    try { watcher?.close(); } catch { /* Already closed. */ }
  }
}

/** Wait for editors or agents to finish multipart writes to one file before notifying once. */
const FILE_NOTIFY_MS = 200;

/**
 * Watch one project file visible in the file panel by monitoring only its immediate parent directory.
 * Batch changes only for that name, including rename-based replacements. Stop silently on errors and restart when visible again.
 */
export class FileWatch {
  private watcher: PruvWatch | null = null;
  private file: string | null = null;

  constructor(private notify: (file: string) => void) {}

  /** Current watched file or null. Before renaming a directory, stop only file watches inside it. */
  get current(): string | null { return this.watcher ? this.file : null; }

  /** Watch a file. Keep an existing watch on the same file, stop on null and return false on setup failure. */
  watch(file: string | null): boolean {
    if (file && file === this.file && this.watcher) return true;
    this.stop();
    if (!file) return false;
    const name = basename(file);
    try {
      const watcher = watchOpen(dirname(file), {
        names: [name], countOnly: true, windowMs: FILE_NOTIFY_MS, trailing: true,
      }, batch => {
        if (this.watcher !== watcher) return;
        if (batch.kind === 'stopped') this.stop();
        else this.notify(file);
      });
      this.watcher = watcher;
      this.file = file;
      return true;
    } catch {
      return false;
    }
  }

  stop(): void {
    const watcher = this.watcher;
    this.watcher = null;
    this.file = null;
    try { watcher?.close(); } catch { /* Already closed. */ }
  }
}
