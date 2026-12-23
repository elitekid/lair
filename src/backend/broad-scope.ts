// Centralize broad directory scope checks using paths alone.
import { realpathSync, type Dirent } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { WireError, wire } from '../shared/i18n/wire';
import type { BroadKind } from '../shared/requests/project-folders';
import { windowsForm, withinPath } from './path-compare';
import { sensitiveFolderCheck, sensitivePath } from './sensitive-paths';

/** Normalize long path prefixes, drive letters and NFC before testing containment. Include equality. */
function within(root: string, candidate: string): boolean {
  return withinPath(root, candidate);
}

/**
 * Prefer native realpath on Windows to recover actual filename case and distinguish case-only differences.
 * Fall back to JS only on failure because JS can raise EISDIR for extended UNC paths. Use JS on macOS and Linux.
 */
export function canonicalPath(path: string): string {
  if (process.platform !== 'win32') return realpathSync(path);
  try { return realpathSync.native(path); } catch (error) {
    try { return realpathSync(path); } catch { throw error; }
  }
}

// Most macOS and Windows filesystems ignore case. Compare blocked paths case-insensitively to prevent bypasses.
export const folded = (path: string) => process.platform === 'darwin' || process.platform === 'win32' ? path.toLowerCase() : path;
export const inside = (root: string, path: string) => within(folded(root), folded(path));
export function resolved(path: string): string {
  try { return canonicalPath(path); } catch { return path; }
}

/** Never trust projects inside operating system directories. */
function systemFolders(): string[] {
  const folders = process.platform === 'win32'
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
    : ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/private', '/etc', '/var', '/tmp', '/dev', '/opt', '/cores'];
  return folders.filter((folder): folder is string => Boolean(folder) && isAbsolute(folder!)).map(resolved);
}

/** Shared by tooWideFolder and broadKind. Return 'drive' for drive roots, macOS /Volumes and its direct children, 'home' for home and its ancestors, otherwise null. */
function wideKind(canonical: string, home: string): 'drive' | 'home' | null {
  const volume = process.platform === 'darwin' && /^\/volumes(\/[^/]+)?\/?$/.test(folded(canonical));
  if (isDriveRoot(canonical) || volume) return 'drive';
  return inside(canonical, home) ? 'home' : null;
}

/** Check drive roots, macOS /Volumes and its direct children, home and its ancestors. */
export function tooWideFolder(canonical: string, home = canonicalPath(homedir())): boolean {
  return wideKind(canonical, home) !== null;
}

/** Check drive or share roots. Normalize Windows extended and UNC paths with path-compare. Keep native checks on macOS and Linux. */
function isDriveRoot(canonical: string): boolean {
  const form = process.platform === 'win32' ? windowsForm(canonical) : canonical;
  return form !== null && form === parse(form).root;
}

/** Return the containing system directory or undefined. Scans can supply their cached systems list. */
export function systemFolderOf(canonical: string, systems = systemFolders()): string | undefined {
  return systems.find(folder => inside(folder, canonical));
}

/** Reject additional directories inside OS pseudo-filesystems by real path. These are virtual files. */
const PSEUDO_FILESYSTEMS: Partial<Record<NodeJS.Platform, string[]>> = {
  linux: ['/proc', '/sys', '/dev', '/run'],
  darwin: ['/dev'],
};

export function pseudoFilesystemOf(canonical: string): boolean {
  const platform = process.platform;
  return (PSEUDO_FILESYSTEMS[platform] ?? []).some(root => withinPath(folded(root), folded(canonical), true, platform));
}

/**
 * Classify drives, home and its ancestors, system directories, secret directories and their ancestors. Otherwise return null.
 * Exclude app-data-derived targets from secret checks so consent alone cannot admit app data ancestors. Reuse secret across batched paths.
 */
export function broadKind(canonical: string, _dataDirectory: string, secret: (real: string) => boolean = sensitiveFolderCheck()): BroadKind | null {
  const wide = wideKind(canonical, canonicalPath(homedir()));
  if (wide) return wide;
  if (systemFolderOf(canonical) !== undefined) return 'system';
  return secret(canonical) ? 'secret' : null;
}

/** Does this directory contain or equal the app data directory? */
export function holdsData(canonical: string, dataDirectory: string): boolean {
  return inside(canonical, resolved(dataDirectory));
}

export interface BroadCheckOptions {
  dataDirectory: string;
  /** 'human' carries broad access consent on this request, including AI actions following chat approval settings. 'inherited' covers paths inside previously approved saved directories. */
  consent?: 'human' | 'inherited';
  /** Reuse one secret directory predicate per batch of paths. */
  secret?: (real: string) => boolean;
}

/**
 * Validate primary and additional directories. Throw on rejection or return the broad scope kind or null.
 * Always reject pseudo-filesystems and the app data directory or descendants. Also reject its ancestors unless classified as broad.
 */
export function checkBroad(canonical: string, options: BroadCheckOptions): BroadKind | null {
  if (pseudoFilesystemOf(canonical)) throw new WireError(wire('wireWork.folder.project.pseudo', { path: canonical }));
  const data = resolved(options.dataDirectory);
  const dataError = () => new WireError(wire('wireWork.folder.project.dataFolder', { path: data }), `앱이 기록을 두는 데이터 폴더(${data})와 겹치는 폴더는 프로젝트로 등록할 수 없어.`);
  if (inside(data, canonical)) throw dataError();
  const kind = broadKind(canonical, options.dataDirectory, options.secret);
  if (!kind) {
    if (inside(canonical, data)) throw dataError();
    return null;
  }
  if (!options.consent) throw new WireError(wire('wireWork.folder.broadConsent'), undefined, 'broad-scope-consent');
  return kind;
}

// ---- Scan checks briefly reuse results to avoid disk access. ----

const BROAD_TTL_MS = 30_000;
const BROAD_CACHE_MAX = 256;
const broadCache = new Map<string, { at: number; broad: boolean }>();
let homeCache: { at: number; home: string; systems: string[] } | undefined;

/** Cache canonical home and system directories for 30 seconds to amortize multiple realpath calls. */
function sharedFolders(): { home: string; systems: string[] } {
  const now = Date.now();
  if (!homeCache || now - homeCache.at >= BROAD_TTL_MS) homeCache = { at: now, home: resolved(homedir()), systems: systemFolders() };
  return homeCache;
}

function computeBroad(canonical: string): boolean {
  const { home, systems } = sharedFolders();
  return tooWideFolder(canonical, home) || systemFolderOf(canonical, systems) !== undefined || sensitiveFolderCheck({ reuse: true })(canonical);
}

/** src/backend/no-folder.ts registers canonical empty neutral directories for folderless chats. Treat them and descendants as broad. */
const neutralFolders: string[] = [];

/** Register each canonical neutral directory for folderless chats once as broad. */
export function registerNeutralFolder(canonical: string): void {
  if (!neutralFolders.some(root => inside(root, canonical) && inside(canonical, root))) neutralFolders.push(canonical);
}

/** Is this path a neutral folder for folderless chats, or inside one? Callers use this to disable all file operations (listing, creation and writing). */
export function isNeutralFolder(path: string): boolean {
  return neutralFolders.some(root => inside(root, path));
}

/**
 * Should the app skip automatic scans of this broad directory? Use the supplied canonical path without disk access to avoid stalled network volumes.
 * Cache home, system and sensitive directories and per-path results for 30 seconds in this module.
 */
export function isBroadRoot(path: string): boolean {
  if (isNeutralFolder(path)) return true;
  const now = Date.now();
  const cached = broadCache.get(path);
  if (cached && now - cached.at < BROAD_TTL_MS) return cached.broad;
  const broad = computeBroad(path);
  if (broadCache.size >= BROAD_CACHE_MAX) broadCache.clear();
  broadCache.set(path, { at: now, broad });
  return broad;
}

export type ChildSkip = 'pseudo' | 'secret' | 'firmlink' | 'data';

/** Explain why a child cannot expand in a one-level broad listing. Compare names and paths without I/O. Allow sensitive ancestors such as ~/Library to expand. */
export function childSkip(parent: string, name: string, dataDirectory: string): ChildSkip | null {
  const path = join(parent, name);
  if (pseudoFilesystemOf(path)) return 'pseudo';
  if (sensitivePath(path, { ...(dataDirectory ? { dataDir: dataDirectory } : {}), reuse: true })) return 'secret';
  if (process.platform === 'darwin' && inside('/System/Volumes/Data', path)) return 'firmlink';
  if (dataDirectory && inside(dataDirectory, path)) return 'data';
  return null;
}

/** Check successive prefixes of root-relative, slash-separated rel with childSkip to block direct access inside excluded directories. */
export function blockedPathIn(root: string, rel: string, dataDirectory: string): boolean {
  let parent = root;
  for (const part of rel.split(/[\\/]/)) {
    if (!part) continue;
    if (childSkip(parent, part, dataDirectory)) return true;
    parent = join(parent, part);
  }
  return false;
}

const TIMED_OUT = Symbol('timed-out');

function raceTime<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => resolvePromise(TIMED_OUT), Math.max(0, ms));
    promise.then(
      value => { clearTimeout(timer); resolvePromise(value); },
      error => { clearTimeout(timer); rejectPromise(error); },
    );
  });
}

/** Read entries individually until maxEntries or timeMs is reached. Report the stopping reason in limited. */
export async function readDirBounded(dir: string, maxEntries: number, timeMs: number): Promise<{ entries: Dirent[]; limited?: 'entries' | 'time' }> {
  const deadline = Date.now() + timeMs;
  const opening = opendir(dir);
  const opened = await raceTime(opening, timeMs);
  if (opened === TIMED_OUT) {
    // Close handles that open late.
    void opening.then(late => late.close().catch(() => undefined), () => undefined);
    return { entries: [], limited: 'time' };
  }
  const entries: Dirent[] = [];
  let limited: 'entries' | 'time' | undefined;
  let stalled = false;
  try {
    for (;;) {
      if (entries.length >= maxEntries) { limited = 'entries'; break; }
      const left = deadline - Date.now();
      if (left <= 0) { limited = 'time'; break; }
      const next = await raceTime(opened.read(), left);
      if (next === TIMED_OUT) { limited = 'time'; stalled = true; break; }
      if (!next) break;
      entries.push(next);
    }
  } finally {
    const closing = opened.close().catch(() => undefined);
    // Do not await close because it queues behind any stalled read.
    if (!stalled) await closing;
  }
  return { entries, ...(limited ? { limited } : {}) };
}
