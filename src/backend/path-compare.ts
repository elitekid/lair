// Centralize comparisons of real and supplied paths before opening files.
// Normalize only for comparison. Preserve the path used to open the file. Equal normalized paths cannot rule out links.
// Check each component separately with lstat. Node reports both symlinks and Windows junctions via isSymbolicLink.
import { piecePlanNative, pathStateMemoNative, pathStateNative, pathStatesNative, pathStateSyncNative, writeIoError, type PathMemo } from './checkpoint-native';
import { existsSync } from 'node:fs';
import { join, posix, toNamespacedPath, win32 } from 'node:path';

export type { PathMemo };

export type PathPlatform = NodeJS.Platform;
/** same means equivalent spelling, case means case-only variation, different means distinct paths. */
export type PathComparison = 'same' | 'case' | 'different';
/** ok permits opening, link indicates link traversal or a real path mismatch, case indicates case-only variation. */
export type PathState = 'ok' | 'link' | 'case';

export const CASE_MESSAGE = '경로의 대소문자가 실제 이름과 달라 열지 않았어.';

const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;

/**
 * Windows dropped the trailing dots and spaces of some earlier attachment copies, while their records keep them. This is the path or name
 * without that tail. Try it against a list of what exists only after the name as recorded.
 */
export function cutName(path: string): string {
  return process.platform === 'win32' ? path.replace(/[. ]+$/, '') : path;
}

/** Where an attachment copy is, from its full path. The path as recorded wins when something is there. Only names with such a tail are looked up. */
export function copyOnDisk(path: string): string {
  const cut = cutName(path);
  return cut === path || existsSync(path) ? path : cut;
}

/** The form of a copy path for native file calls. Windows drops such a tail there unless the path is in its \\?\ form. */
export function nativePath(path: string): string {
  return cutName(path) === path ? path : toNamespacedPath(path);
}

/**
 * A file the app keeps in folder below the data folder, at home, from the last parts of a recorded path. A restored backup keeps records with
 * the folder or computer it was made on. Without home, or when the record points elsewhere, the recorded path is used.
 */
export function keptPath(path: string, home: string | undefined, folder: 'attachments' | 'boards', parts: number): string {
  const tail = path.split(/[\\/]/).slice(-parts);
  return home !== undefined && tail[0] === folder ? join(home, ...tail) : path;
}

/**
 * The path to hand out or compare for an attachment or document record. Only stored copies differ from the record.
 * A copy is kept in attachments/<chat>/<attachment>/<name> under the folder that stores the chat's files now.
 */
export function recordPath(record: { mode?: string; path: string }, home: string | undefined): string {
  if (record.mode !== 'copy') return record.path;
  return copyOnDisk(keptPath(record.path, home, 'attachments', 4));
}

/** Normalize only equivalent Windows spellings. Return null for incomparable paths such as drive-relative paths or other device namespaces. */
export function windowsForm(path: string): string | null {
  let value = path.replace(/\//g, '\\');
  if (value.startsWith('\\\\?\\')) {
    const rest = value.slice(4);
    if (/^UNC\\/i.test(rest)) value = `\\\\${rest.slice(4)}`;
    else if (/^[A-Za-z]:\\/.test(rest)) value = rest;
    else return null;
  } else if (value.startsWith('\\\\.\\')) return null;
  if (DRIVE_RELATIVE.test(value)) return null;
  if (/^[A-Za-z]:\\/.test(value)) value = value[0].toUpperCase() + value.slice(1);
  return value;
}

/** Compare real and supplied paths allowing only equivalent spellings. Do not collapse .. */
export function comparePaths(actual: string, given: string, platform: PathPlatform = process.platform): PathComparison {
  let left: string, right: string;
  if (platform === 'win32') {
    const a = windowsForm(actual), b = windowsForm(given);
    if (a === null || b === null) return 'different';
    left = a; right = b;
  } else if (platform === 'darwin') {
    left = actual.normalize('NFC'); right = given.normalize('NFC');
  } else { left = actual; right = given; }
  if (left === right) return 'same';
  return left.toLowerCase() === right.toLowerCase() ? 'case' : 'different';
}

export function favoritePathKey(path: string, platform: PathPlatform = process.platform): string {
  const form = comparableForm(path, platform) ?? path;
  return platform === 'darwin' || platform === 'win32' ? form.toLowerCase() : form;
}

export function samePath(actual: string, given: string, platform: PathPlatform = process.platform): boolean {
  return comparePaths(actual, given, platform) === 'same';
}

const LONG_UNC_ROOT = /^[\\/]{2}\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+[\\/]?/i;

/** Path root. Extended UNC paths (\\?\UNC\server\share) include the server and share in the root. */
function rootOf(path: string, platform: PathPlatform): string {
  if (platform !== 'win32') return posix.parse(path).root;
  return LONG_UNC_ROOT.exec(path)?.[0] ?? win32.parse(path).root;
}

/** Successive paths through each component after the root. Concatenate without collapsing. Backslash separates components only on Windows. */
export function pathPieces(path: string, below?: string, platform: PathPlatform = process.platform): string[] {
  const windows = platform === 'win32';
  const root = rootOf(path, platform);
  const separator = windows ? '\\' : '/';
  const parts = path.slice(root.length).split(windows ? /[\\/]+/ : '/').filter(Boolean);
  const list: string[] = [];
  let current = root;
  for (const part of parts) {
    current = current === '' || (windows ? /[\\/]$/ : /\/$/).test(current) ? current + part : current + separator + part;
    list.push(current);
  }
  if (!below) return list;
  // Check only components after below if it prefixes this path. Otherwise check all components.
  const index = list.findIndex(item => samePath(item, below, platform));
  return index < 0 ? list : list.slice(index + 1);
}

/** Comparison form for scope checks (windowsForm and NFC). Return null for incomparable Windows paths. Never open files with this form. */
function comparableForm(path: string, platform: PathPlatform): string | null {
  if (platform === 'win32') return windowsForm(path);
  return platform === 'darwin' ? path.normalize('NFC') : path;
}

/**
 * Containment key from the platform's resolve(comparableForm(path)), also lowercased on win32. Return null for incomparable paths.
 * Build once per path and reuse across withinKey calls.
 */
export function insideKey(path: string, platform: PathPlatform = process.platform): string | null {
  const form = comparableForm(path, platform);
  if (form === null) return null;
  return platform === 'win32' ? win32.resolve(form).toLowerCase() : posix.resolve(form);
}

/**
 * Check whether pathKey lies inside rootKey, allowing equality with allowSame. Equivalent to the previous path.relative test.
 * Both use resolved paths lowercased on win32. Across drives or shares, relative returns an absolute path indicating an outside location,
 * while keys differ in prefix. Inside paths have a relative result without leading .., equivalent to a rootKey plus separator prefix.
 * For roots ending in a separator such as / or C:\, use rootKey itself without appending another separator.
 */
export function withinKey(rootKey: string, pathKey: string, allowSame: boolean, platform: PathPlatform = process.platform): boolean {
  if (rootKey === pathKey) return allowSame;
  const separator = platform === 'win32' ? '\\' : '/';
  return pathKey.startsWith(rootKey.endsWith(separator) ? rootKey : rootKey + separator);
}

/** Is path inside root, including root itself with allowSame? Accept equivalent spellings only. Treat .. and different drives or shares as outside. */
export function withinPath(root: string, path: string, allowSame = true, platform: PathPlatform = process.platform): boolean {
  const a = insideKey(root, platform), b = insideKey(path, platform);
  return a !== null && b !== null && withinKey(a, b, allowSame, platform);
}

// Same PIECE value as native/checkpoints/index.pruv.
const PIECE = 1048576;

// Match legacy fs error codes and messages. Native value = kind (3–6 named, 1000 plus OS error number, 7 no code) + PIECE times failed component index (0 for realpath).
function failure(code: number, path: string, below: string | undefined, platform: PathPlatform): Error {
  const kind = code % PIECE, at = Math.floor(code / PIECE);
  const syscall = at > 0 ? 'lstat' : 'realpath';
  const target = at > 0 ? piecePlanNative(path, below ?? '', platform, false, at).pieces[0] ?? path : path;
  return writeIoError(kind, syscall, target, true);
}

function checked(code: number, path: string, below: string | undefined, platform: PathPlatform = process.platform): PathState {
  if (code === 0) return 'ok';
  if (code === 1) return 'link';
  if (code === 2) return 'case';
  throw failure(code, path, below, platform);
}

export async function hasLinkPiece(path: string, below?: string, platform: PathPlatform = process.platform): Promise<boolean> {
  return checked(await pathStateNative(path, below, true, platform), path, below, platform) === 'link';
}

// Synchronous snapshot directory checks share per-component link results via PathMemo. Async batches use one plainPaths call.
export function hasLinkPieceSync(path: string, below?: string, memo?: PathMemo): boolean {
  return checked(memo ? pathStateMemoNative(memo, path, below, true) : pathStateSyncNative(path, below, true), path, below) === 'link';
}

export async function pathState(path: string, below?: string): Promise<PathState> {
  return checked(await pathStateNative(path, below, false), path, below);
}

export function pathStateSync(path: string, below?: string): PathState {
  return checked(pathStateSyncNative(path, below, false), path, below);
}

/** Apply the same check as isPlainPath to each path in one async call. */
export async function plainPaths(paths: string[]): Promise<boolean[]> {
  if (!paths.length) return [];
  return Array.from(await pathStatesNative(paths, false), code => code === 0);
}

/** Is this a plain path safe to open? Return false if unverifiable due to absence or permissions. */
export async function isPlainPath(path: string, below?: string): Promise<boolean> {
  return Promise.resolve().then(() => pathStateNative(path, below, false)).then((code) => code === 0, () => false);
}
