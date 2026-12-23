// Centralize workspace scan rules and constants so workspace-files.ts and workspace-index.ts need no mutual imports.
import { realpath } from 'node:fs/promises';
import { normalize, parse, relative, sep } from 'node:path';
import { scanNative } from './checkpoint-native';
import { comparePaths, isPlainPath } from './path-compare';

export const SKIPPED_DIRECTORIES = new Set(['node_modules', '__pycache__', 'venv']);
export const MAX_DEPTH = 12;
export const MAX_ENTRIES = 20000;
export const SCAN_TIME_MS = 1500;
export const STAT_TIME_MS = 1500;
export const STAT_BATCH = 64;

export type ScannedFile = { path: string; relative: string; name: string };

export type IndexedFile = ScannedFile & { size: number; modifiedAt: string; modifiedMs: number };

/** Split relative paths on both slashes and backslashes only on Windows. Elsewhere split only on slashes because POSIX names can contain backslashes. */
export function nameParts(name: string): string[] {
  return name.split(process.platform === 'win32' ? /[\\/]/ : '/');
}

/**
 * Match scan visibility by excluding changes with dot names or dependency directories among ancestor components.
 * Exclude only dot names in the final component. Allow dependency names there until the caller distinguishes files from directories with lstat.
 * Watchers supply names relative to the watched directory.
 */
export function listable(name: string): boolean {
  const parts = nameParts(name).filter(Boolean);
  const last = parts.length - 1;
  return !parts.some((part, at) => at < last ? part.startsWith('.') || SKIPPED_DIRECTORIES.has(part) : part.startsWith('.'));
}

/**
 * Collect regular files under root starting at from with depth fromDepth. Skip dot names, links and dependency directories. Mark truncated on depth, count or time limits.
 * Native checkpoints scanning (scan_files in native/checkpoints/index.pruv) uses lstat just before reading each directory to reject links and non-directories.
 * Check root components once with isPlainPath. Check from when distinct from root. Otherwise require the real root path to match its spelling before descending.
 * Shared by workspace-files.ts scanning and workspace-index.ts indexing.
 */
async function walk(root: string, from: string, fromDepth: number, stats: boolean) {
  const base = normalize(from);
  const none = { rows: [] as string[], values: new Float64Array(0), truncated: false, statTruncated: false, visited: 0, base, rel: '' };
  let descend = true;
  if (base !== root) {
    if (!await isPlainPath(base, root)) return none;
  } else {
    // Earlier TypeScript checked real path equality in every subdirectory. Check common ancestor components just once at the root.
    // Native code checks the final component for links with lstat immediately before reading. Never descend when root spelling differs, including beneath links.
    const bare = base.length > parse(base).root.length && base.endsWith(sep) ? base.slice(0, -1) : base;
    descend = await realpath(base).then(actual => comparePaths(actual, bare) === 'same', () => false);
  }
  const rel = relative(root, from);
  const reply = await scanNative({
    from: base, rel, depth: fromDepth, descend, stats, maxDepth: MAX_DEPTH, maxEntries: MAX_ENTRIES,
    scanMs: SCAN_TIME_MS, statMs: STAT_TIME_MS, batch: STAT_BATCH, skip: [...SKIPPED_DIRECTORIES],
  });
  if (reply.code !== 0) throw new Error(`Workspace scan failed (${reply.code})`);
  const text = reply.names.toString('utf8');
  const rows = text ? text.slice(0, -1).split('\0') : [];
  return { rows, values: reply.values, truncated: reply.truncated, statTruncated: reply.late, visited: reply.visited, base, rel };
}

function file(row: string, prefix: string, cut: number): ScannedFile {
  return { path: prefix + row.slice(cut), relative: row, name: row.slice(row.lastIndexOf(sep) + 1) };
}

export async function scanFiles(root: string, from: string = root, fromDepth = 0): Promise<{ files: ScannedFile[]; truncated: boolean; visited: number }> {
  const { rows, truncated, visited, base, rel } = await walk(root, from, fromDepth, false);
  const prefix = base.endsWith(sep) ? base : base + sep;
  const cut = rel ? rel.length + 1 : 0;
  return { files: rows.map(row => file(row, prefix, cut)), truncated, visited };
}

/** Add sizes and modification times to scanFiles, excluding new links and directories. A truncated scan skips size checks and returns empty files. Size lookup timeout sets statTruncated. */
export async function scanIndexed(root: string, from: string = root, fromDepth = 0): Promise<{ files: IndexedFile[]; truncated: boolean; statTruncated: boolean; visited: number }> {
  const { rows, values, truncated, statTruncated, visited, base, rel } = await walk(root, from, fromDepth, true);
  const prefix = base.endsWith(sep) ? base : base + sep;
  const cut = rel ? rel.length + 1 : 0;
  const files: IndexedFile[] = [];
  const count = Math.min(rows.length, values.length / 2);
  for (let at = 0; at < count; at++) {
    const size = values[2 * at];
    if (size < 0) continue;
    const modifiedMs = values[2 * at + 1];
    // Construct Date from milliseconds rounded like Node Stats.mtime.
    files.push({ ...file(rows[at], prefix, cut), size, modifiedAt: new Date(Math.round(modifiedMs)).toISOString(), modifiedMs });
  }
  return { files, truncated, statTruncated, visited };
}
