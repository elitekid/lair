// Folder packages support sender scans and writing plus receiver assessment, extraction and undo.
// Keep this module independent of notes, boards, package.ts and requests.ts for reuse by skills and MCP.
// Use asynchronous file I/O (fs/promises and streams) for packages up to 2 GiB. Never follow links. Use only lstat and lexical resolution.
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, readlink, rename, rm, symlink, utimes } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TransferBlob, TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolder, TransferFolderEntry, TransferManifest } from '../../shared/requests/transfer-package';
import { folderBatchNative, piecePlanNative, restoreLocationNative } from '../checkpoint-native';
import { hasLinkPiece, withinPath } from '../path-compare';
import { copyTitle } from './i18n';

/** Default exclusions omit directories with these names at any depth. */
export const FOLDER_DEFAULT_EXCLUDED: readonly string[] = ['node_modules', '.lair-worktrees', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', '__pycache__', '.venv', 'target', '.gradle', 'DerivedData'];
const PLACEHOLDER_SHA = '0'.repeat(64);
const CHUNK = 1024 * 1024;
const WINDOWS_PATH_LIMIT = 260;
const apiOf = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);
const fold = (name: string): string => name.normalize('NFC').toLowerCase();

/** Size limit exceeded. Return per-subfolder sizes in scan so the UI can offer subfolder selection. */
export class FolderTooLargeError extends Error {
  readonly code = 'too-large';
  constructor(readonly scan: TransferFolderScan) { super('transfer-too-large'); }
}

/* Sender */

/** Check lexically that the link points inside dir relative to the source folder. Reject absolute paths, escaping '..' and empty targets. */
export function linkInside(dir: string, target: string, windows: boolean): boolean {
  if (!target || target.includes('\0') || target.startsWith('/') || (windows && (/^[A-Za-z]:/.test(target) || target.startsWith('\\')))) return false;
  const stack = dir ? dir.split('/') : [];
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (!stack.length) return false; stack.pop(); } else stack.push(part);
  }
  return true;
}

export interface FolderScanOptions { git: boolean; include?: string[]; limitBytes: number; platform?: NodeJS.Platform; signal?: AbortSignal }
const cancelled = (signal?: AbortSignal): void => { if (signal?.aborted) throw new Error('cancelled'); };
export interface FolderScanResult {
  folder: TransferFolder; scan: TransferFolderScan;
  /** File to include. writeFolderBlobs replaces the blob's sha256 placeholder during writing. */
  files: { abs: string; blob: TransferBlob }[];
}

async function treeBytes(path: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(path).catch(() => [] as string[])) {
    const info = await lstat(`${path}/${name}`).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) total += await treeBytes(`${path}/${name}`);
    else if (info.isFile()) total += info.size;
  }
  return total;
}

/** Scan a folder inside the working root. Reject intermediate links and throw FolderTooLargeError above the limit. */
export async function scanFolder(workRoot: string, path: string, options: FolderScanOptions): Promise<FolderScanResult> {
  const platform = options.platform ?? process.platform;
  const api = apiOf(platform);
  if (!folderBatchNative([workRoot], [path], false, platform)[0] || await hasLinkPiece(path, workRoot, platform)) {
    throw new Error('transfer-invalid-path');
  }
  if (!(await lstat(path)).isDirectory()) throw new Error('transfer-invalid-path');
  const include = options.include ? new Set(options.include.map(item => item.replace(/\/+$/, ''))) : null;
  const entries: TransferFolderEntry[] = [];
  const excluded: TransferFolderExcluded[] = [];
  const files: FolderScanResult['files'] = [];
  const subfolders = new Map<string, { bytes: number; files: number }>();
  // Always include root-level files even for subfolder selections. Count separately for UI totals.
  const rootFiles = { bytes: 0, files: 0 };
  let total = 0, offset = 0, gitBytes: number | null = null;
  const mtimeOf = (info: { mtimeMs: number }) => Math.max(0, Math.floor(info.mtimeMs));
  async function walk(rel: string, abs: string, top: string | null): Promise<void> {
    for (const name of (await readdir(abs)).sort()) {
      cancelled(options.signal);
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = api.join(abs, name);
      const info = await lstat(childAbs).catch(() => null);
      if (!info) continue;
      if (info.isDirectory() && FOLDER_DEFAULT_EXCLUDED.includes(name)) { excluded.push({ path: childRel, reason: 'default' }); continue; }
      if (name === '.git' && !options.git) {
        excluded.push({ path: childRel, reason: 'git' });
        if (!rel) gitBytes = info.isDirectory() ? await treeBytes(childAbs) : info.size;
        continue;
      }
      if (!rel && include && info.isDirectory() && !include.has(name)) { excluded.push({ path: childRel, reason: 'not-chosen' }); continue; }
      const under = top ?? (info.isDirectory() ? name : null);
      if (info.isSymbolicLink()) {
        const raw = await readlink(childAbs).catch(() => '');
        const text = platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
        if (!linkInside(rel, text, platform === 'win32')) excluded.push({ path: childRel, reason: 'outside-link' });
        else entries.push({ path: childRel, type: 'link', bytes: 0, mtime: mtimeOf(info), executable: false, linkTarget: text });
      } else if (info.isDirectory()) {
        entries.push({ path: childRel, type: 'dir', bytes: 0, mtime: mtimeOf(info), executable: false });
        if (!rel) subfolders.set(name, { bytes: 0, files: 0 });
        await walk(childRel, childAbs, under);
      } else if (info.isFile()) {
        const blob: TransferBlob = { name: `f${files.length}`, offset, bytes: info.size, sha256: PLACEHOLDER_SHA };
        offset += info.size;
        total += info.size;
        files.push({ abs: childAbs, blob });
        entries.push({ path: childRel, type: 'file', bytes: info.size, mtime: mtimeOf(info), executable: platform !== 'win32' && (info.mode & 0o111) !== 0, blob: blob.name });
        if (!rel) { rootFiles.bytes += info.size; rootFiles.files++; }
        const sub = under && top !== null ? subfolders.get(under) : undefined;
        if (sub) { sub.bytes += info.size; sub.files++; }
        if (under === '.git' && top !== null) gitBytes = (gitBytes ?? 0) + info.size;
      } else excluded.push({ path: childRel, reason: 'special' });
    }
  }
  await walk('', path, null);
  // Report .git even when empty.
  if (gitBytes === null && entries.some(entry => entry.path === '.git')) gitBytes = 0;
  const rootName = api.basename(path) || 'folder';
  const scan: TransferFolderScan = { rootName, totalBytes: total, fileCount: files.length, limitBytes: options.limitBytes,
    subfolders: [...subfolders].map(([name, size]) => ({ path: name, ...size })), rootFiles, gitBytes };
  if (total > options.limitBytes) throw new FolderTooLargeError(scan);
  return { folder: { rootName, git: options.git, entries, excluded }, scan, files };
}

async function writeAt(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  for (let done = 0; done < buffer.length;) done += (await handle.write(buffer, done, buffer.length - done, position + done)).bytesWritten;
}

/**
 * Write the header bytes from render(), append file contents in order and rewrite the header in place with sha256 values.
 * Fixed 64-character hashes preserve header length and allow a single read. Throw on interruption or error and leave cleanup to the caller.
 */
export async function writeFolderBlobs(destination: string, files: FolderScanResult['files'], render: () => Buffer, signal?: AbortSignal): Promise<void> {
  const output = await open(destination, 'wx', 0o600);
  try {
    const first = render();
    await writeAt(output, first, 0);
    let position = first.length;
    const buffer = Buffer.alloc(CHUNK);
    for (const { abs, blob } of files) {
      cancelled(signal);
      const input = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await input.stat();
        if (!info.isFile() || info.size < blob.bytes) throw new Error('missing-file');
        const hash = createHash('sha256');
        for (let done = 0; done < blob.bytes;) {
          cancelled(signal);
          const { bytesRead } = await input.read(buffer, 0, Math.min(CHUNK, blob.bytes - done), done);
          if (!bytesRead) throw new Error('missing-file');
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          await writeAt(output, chunk, position);
          position += bytesRead;
          done += bytesRead;
        }
        blob.sha256 = hash.digest('hex');
      } finally { await input.close(); }
    }
    const last = render();
    if (last.length !== first.length) throw new Error('transfer-invalid-header');
    await writeAt(output, last, 0);
  } finally { await output.close(); }
}

/* Receiver package validation */

/** Reject empty components, '.', '..' and NUL in entry paths. Leading '/' creates an empty component. */
export function entryPathValid(path: string): boolean {
  return path.length > 0 && !path.includes('\0') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/** Validate the manifest and throw to reject the entire package on errors. Reject entries below links and link targets traversing links. */
export function validateFolder(folder: TransferFolder, blobs: TransferBlob[]): void {
  const fail = () => new Error('transfer-invalid-folder');
  const types = new Map<string, TransferFolderEntry['type']>();
  const links = new Set<string>();
  const used = new Set<string>();
  const byName = new Map(blobs.map(blob => [blob.name, blob]));
  for (const entry of folder.entries) {
    if (!entryPathValid(entry.path) || types.has(entry.path)) throw fail();
    types.set(entry.path, entry.type);
    if (entry.type === 'link') links.add(entry.path);
    if (entry.type === 'file') {
      const blob = entry.blob ? byName.get(entry.blob) : undefined;
      if (!blob || blob.bytes !== entry.bytes || used.has(blob.name)) throw fail();
      used.add(blob.name);
    } else if (entry.blob) throw fail();
  }
  if (used.size !== blobs.length) throw fail();
  for (const entry of folder.entries) {
    const parts = entry.path.split('/');
    for (let k = 1; k < parts.length; k++) { const kind = types.get(parts.slice(0, k).join('/')); if (kind && kind !== 'dir') throw fail(); }
    if (entry.type !== 'link') continue;
    const target = entry.linkTarget ?? '';
    const dir = parts.slice(0, -1).join('/');
    if (!linkInside(dir, target, false)) throw fail();
    const stack = dir ? dir.split('/') : [];
    const segments = target.split('/').filter(part => part !== '' && part !== '.');
    segments.forEach((part, index) => {
      if (part === '..') stack.pop(); else stack.push(part);
      if (index < segments.length - 1 && links.has(stack.join('/'))) throw fail();
    });
  }
}

/* Receiver assessment */

export interface FolderPlanInput { workRoot: string; target?: string; computerName: string; language: string; platform?: NodeJS.Platform }
export interface FolderPlanItem { index: number; entry: TransferFolderEntry; dest: string; copyName: string; preview: TransferPreviewItem }
export interface FolderPlan { target: TransferFolderTarget; items: FolderPlanItem[]; /** Empty folder to create during extraction. */ dirs: string[]; base: string | null }

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/** Check Windows filename restrictions. Reject backslashes to avoid splitting names received from POSIX systems. */
function badWindowsName(part: string): boolean {
  return /[<>:"|?*\\\u0000-\u001f]/.test(part) || /[. ]$/.test(part) || RESERVED.test(part.split('.')[0]);
}

function safeRootName(name: string, platform: NodeJS.Platform): string {
  const clean = name.replace(/[/\\\0]/g, '_');
  const fixed = platform === 'win32' ? clean.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') : clean;
  return fixed && fixed !== '.' && fixed !== '..' ? fixed : 'folder';
}

/** Resolve the destination without following links. Report problem for paths outside the working root or existing files or links at any component. */
export async function resolveFolderTarget(workRoot: string, target: string | undefined, rootName: string, platform: NodeJS.Platform = process.platform): Promise<TransferFolderTarget> {
  const api = apiOf(platform);
  const defaultPath = api.join(workRoot, safeRootName(rootName, platform));
  // Normalize '.', '..', repeated and trailing separators so the confirmation card matches the extraction destination.
  const path = target ? api.normalize(target).replace(platform === 'win32' ? /(?<=[^\\/:])[\\/]+$/ : /(?<=[^/])\/+$/, '') : defaultPath;
  const base: TransferFolderTarget = { path, defaultPath, root: workRoot, exists: false };
  const plan = piecePlanNative(path, workRoot, platform, true);
  if (!plan.valid) return { ...base, problem: 'outside-root' };
  for (const piece of plan.pieces) {
    const found = await lstat(piece).catch(() => null);
    if (!found) return base;
    if (found.isSymbolicLink()) return { ...base, exists: true, problem: 'link' };
    if (!found.isDirectory()) return { ...base, exists: true, problem: 'not-folder' };
  }
  return { ...base, exists: true };
}

async function fileSha(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Sanitize the sender computer name as one filename component. Remove separators, controls and Windows-reserved characters, collapse repeated dots and limit to 64 characters. */
export function safeComputerName(name: string): string {
  const clean = name.replace(/[/\\<>:"|?*\u0000-\u001f\u007f]/g, '').replace(/\.{2,}/g, '.').trim();
  const short = [...clean].slice(0, 64).join('').trim();
  return /^\.*$/.test(short) ? 'computer' : short;
}

/** Name copies "name (sender computer).extension" using copyTitle only on the stem and a sanitized computer name. */
export function copyFileName(name: string, computer: string, language: string): string {
  const dot = name.lastIndexOf('.');
  const split = dot > 0 ? dot : name.length;
  return `${copyTitle(name.slice(0, split), safeComputerName(computer), language)}${name.slice(split)}`;
}

/** Check the final copy path for destination containment, OS naming and length limits as for regular entries. ensureDirectory rejects parent links. */
function copyDestinationBad(root: string, dest: string, platform: NodeJS.Platform): boolean {
  if (!withinPath(root, dest, false, platform)) return true;
  return platform === 'win32' && (badWindowsName(win32.basename(dest)) || dest.length >= WINDOWS_PATH_LIMIT);
}

/**
 * Detect case insensitivity by changing the case of a name in the nearest existing folder and comparing lstat dev and ino in that folder.
 * If no suitable entry exists, try a temporary file. Fall back to OS defaults if unknown. Simulated OS checks skip the real filesystem.
 */
async function caseInsensitiveAt(start: string, platform: NodeJS.Platform): Promise<boolean> {
  const fallback = platform === 'darwin' || platform === 'win32';
  if (platform !== process.platform) return fallback;
  const api = apiOf(platform);
  let dir = start;
  let own = await lstat(dir).catch(() => null);
  while (!own) {
    const up = api.dirname(dir);
    if (up === dir) return fallback;
    dir = up;
    own = await lstat(dir).catch(() => null);
  }
  if (!own.isDirectory()) return fallback;
  const swap = (text: string) => text.replace(/\p{L}/gu, ch => { const other = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(); return other.length === ch.length ? other : ch; });
  // Probe inside dir because it may be a volume root with different filesystem behavior from its parent.
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const swapped = swap(name);
    if (swapped === name) continue;
    const first = await lstat(api.join(dir, name)).catch(() => null);
    if (!first) continue;
    const other = await lstat(api.join(dir, swapped)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined));
    if (other === undefined) return fallback;
    return other !== null && other.ino !== 0 && other.dev === first.dev && other.ino === first.ino;
  }
  const stem = randomUUID().slice(0, 8);
  const probe = api.join(dir, `.lair-case-${stem}`);
  try {
    await (await open(probe, 'wx', 0o600)).close();
    try { return (await lstat(api.join(dir, `.LAIR-CASE-${stem.toUpperCase()}`)).catch(() => null)) !== null; }
    finally { await rm(probe, { force: true }).catch(() => undefined); }
  } catch { return fallback; }
}

/**
 * Assess without writing. Include files, links and blocked empty directories in items. Create eligible directories during extraction.
 * For a destination problem show statuses against a valid default location when available. requests blocks extraction.
 */
export async function planFolder(manifest: TransferManifest, input: FolderPlanInput): Promise<FolderPlan> {
  const folder = manifest.folder;
  if (!folder) throw new Error('transfer-invalid-folder');
  const platform = input.platform ?? process.platform;
  const api = apiOf(platform);
  const target = await resolveFolderTarget(input.workRoot, input.target, folder.rootName, platform);
  let base: string | null = target.path;
  if (target.problem) {
    const fallback = await resolveFolderTarget(input.workRoot, undefined, folder.rootName, platform);
    base = fallback.problem ? null : fallback.path;
  }
  if (base === null) return { target, items: [], dirs: [], base };
  const root = base;
  const insensitive = await caseInsensitiveAt(root, platform);
  const blobs = new Map(manifest.blobs.map(blob => [blob.name, blob]));
  const clash = new Set<string>();
  if (insensitive) {
    const seen = new Map<string, string>();
    for (const entry of folder.entries) {
      const key = fold(entry.path);
      const earlier = seen.get(key);
      if (earlier !== undefined && earlier !== entry.path) clash.add(key);
      seen.set(key, entry.path);
    }
  }
  const infos = new Map<string, Stats | null>();
  const listings = new Map<string, string[] | null>();
  const info = async (path: string): Promise<Stats | null> => { if (!infos.has(path)) infos.set(path, await lstat(path).catch(() => null)); return infos.get(path) ?? null; };
  const names = async (path: string) => { if (!listings.has(path)) listings.set(path, await readdir(path).catch(() => null)); return listings.get(path)!; };
  const items: FolderPlanItem[] = [];
  const parents = new Set<string>();
  for (const entry of folder.entries) { const parts = entry.path.split('/'); for (let k = 1; k < parts.length; k++) parents.add(parts.slice(0, k).join('/')); }
  const dirs: string[] = [];
  const destinations = folder.entries.map(entry => api.join(root, ...entry.path.split('/')));
  const inside = folderBatchNative([root], destinations, true, platform);
  for (const [index, entry] of folder.entries.entries()) {
    const parts = entry.path.split('/');
    const dest = destinations[index];
    if (!inside[index]) throw new Error('transfer-invalid-folder');
    if (entry.type === 'dir') {
      if (parents.has(entry.path)) continue;
      // Omit existing empty leaf directories. Report uncreatable ones as blocked rows with the same reasons as files.
      let why: TransferPreviewItem['blocked'];
      if (parts.some((_, k) => clash.has(fold(parts.slice(0, k + 1).join('/'))))) why = 'case-conflict';
      else if (platform === 'win32' && parts.some(badWindowsName)) why = 'bad-name';
      else if (platform === 'win32' && dest.length >= WINDOWS_PATH_LIMIT) why = 'long-path';
      else {
        let current = root, missing = false;
        for (const part of parts) {
          current = api.join(current, part);
          const found = await info(current);
          if (!found) { missing = true; break; }
          if (!found.isDirectory()) { why = 'type-conflict'; break; }
        }
        if (missing) dirs.push(dest);
      }
      if (why) items.push({ index, entry, dest, copyName: parts[parts.length - 1], preview: { key: `dir:${index}`, itemKind: 'dir', title: entry.path, bytes: 0, updatedAt: entry.mtime,
        state: 'blocked', defaultChoice: 'skip', choices: ['skip'], copyTitle: entry.path, blocked: why } });
      continue;
    }
    let blocked: TransferPreviewItem['blocked'];
    if (insensitive && parts.some((_, k) => clash.has(fold(parts.slice(0, k + 1).join('/'))))) blocked = 'case-conflict';
    else if (platform === 'win32' && parts.some(badWindowsName)) blocked = 'bad-name';
    else if (platform === 'win32' && dest.length >= WINDOWS_PATH_LIMIT) blocked = 'long-path';
    let final: Stats | null = null;
    if (!blocked) {
      let current = root;
      for (const [k, part] of parts.entries()) {
        if (insensitive) {
          const listed = await names(current);
          if (listed && !listed.some(name => name.normalize('NFC') === part.normalize('NFC')) && listed.some(name => fold(name) === fold(part))) { blocked = 'case-conflict'; break; }
        }
        current = api.join(current, part);
        const found = await info(current);
        if (!found) break;
        if (k < parts.length - 1) { if (!found.isDirectory()) { blocked = 'type-conflict'; break; } } else final = found;
      }
    }
    let state: TransferPreviewItem['state'] = 'new';
    let existing: TransferPreviewItem['existing'];
    let choices: TransferChoice[] = entry.type === 'link' && platform === 'win32' ? ['skip'] : ['create', 'skip'];
    let defaultChoice: TransferChoice = choices[0];
    if (blocked) { state = 'blocked'; choices = ['skip']; defaultChoice = 'skip'; }
    else if (final) {
      const stamp = Math.floor(final.mtimeMs);
      existing = { id: entry.path, title: entry.path, updatedAt: stamp };
      if (entry.type === 'link') {
        if (final.isSymbolicLink() && await readlink(dest).catch(() => null) === entry.linkTarget) { state = 'identical'; choices = ['skip']; defaultChoice = 'skip'; existing = undefined; }
        else { state = 'blocked'; blocked = 'type-conflict'; choices = ['skip']; defaultChoice = 'skip'; existing = undefined; }
      } else if (!final.isFile()) { state = 'blocked'; blocked = 'type-conflict'; choices = ['skip']; defaultChoice = 'skip'; existing = undefined; }
      else if (final.size === entry.bytes && await fileSha(dest) === blobs.get(entry.blob ?? '')?.sha256) { state = 'identical'; choices = ['skip']; defaultChoice = 'skip'; }
      else if (stamp >= entry.mtime) { state = 'here-newer'; choices = ['skip', 'overwrite', 'copy']; defaultChoice = 'skip'; }
      else { state = 'here-older'; choices = ['overwrite', 'skip', 'copy']; defaultChoice = 'overwrite'; }
    }
    const copyName = copyFileName(parts[parts.length - 1], input.computerName, input.language);
    if (choices.includes('copy') && copyDestinationBad(root, api.join(api.dirname(dest), copyName), platform)) choices = choices.filter(value => value !== 'copy');
    items.push({ index, entry, dest, copyName, preview: { key: `${entry.type === 'link' ? 'link' : 'file'}:${index}`, itemKind: entry.type === 'link' ? 'link' : 'file',
      title: entry.path, bytes: entry.bytes, updatedAt: entry.mtime, state, defaultChoice, choices, copyTitle: [...parts.slice(0, -1), copyName].join('/'),
      ...(existing ? { existing } : {}), ...(blocked ? { blocked } : {}) } });
  }
  return { target, items, dirs, base };
}

/* Extraction and undo */

/** Write package range [start, start+bytes) to destination and verify length and sha256. Throw on failure for caller cleanup. */
export async function extractBlob(packageFile: string, start: number, bytes: number, sha256: string, destination: string): Promise<void> {
  const hash = createHash('sha256');
  let seen = 0;
  if (bytes === 0) await (await open(destination, 'wx', 0o600)).close();
  else {
    const counter = new Transform({ transform(chunk: Buffer, _encoding, done) { hash.update(chunk); seen += chunk.length; done(null, chunk); } });
    await pipeline(createReadStream(packageFile, { start, end: start + bytes - 1 }), counter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  }
  if (seen !== bytes) throw new Error('missing-file');
  if (hash.digest('hex') !== sha256) throw new Error('hash-mismatch');
}

/** Undo record with absolute overwritten path and backup filename relative to the undo directory. */
export interface FolderUndoRecord { path: string; backup: string; mtime: number; mode: number }

export interface FolderApplyInput extends FolderPlanInput {
  /** Received package file and start offset of file contents (12 + header length). */
  packageFile: string; blobStart: number;
  /** Undo directory (<data>/transfer/undo/<undoId>), requested only on first overwrite. */
  undoDirectory(): string;
  /** Save or cancel undo rows. index identifies a row within the same undo ID. */
  backup(index: number, record: FolderUndoRecord): void;
  unbackup(index: number): void;
}
export interface FolderApplyResult {
  counts: Record<TransferChoice, number>;
  items: { key: string; choice: TransferChoice; localId: string | null; errorCode?: 'missing-file' | 'hash-mismatch' | 'limit' | 'write-failed' }[];
  overwritten: boolean;
}

/**
 * Create directories below the root. Existing components must be directories without links.
 * Never remember a result: a directory can be replaced by a link while files are being written.
 */
async function ensureDirectory(root: string, path: string, platform: NodeJS.Platform): Promise<void> {
  const plan = piecePlanNative(path, root, platform);
  if (!plan.valid) throw new Error('write-failed');
  // Trust root and its ancestors. Check and create only descendants.
  // Look at all pieces together so that repeating the check for every file stays cheap.
  const found = await Promise.all(plan.pieces.map(piece => lstat(piece).catch(() => null)));
  if (found.some(stats => stats && !stats.isDirectory())) throw new Error('write-failed');
  for (const [index, piece] of plan.pieces.entries()) {
    if (!found[index]) await mkdir(piece, { mode: 0o755 });
  }
}

/** Apply assessed entries using choices keyed by preview key, defaulting when absent. Continue after individual failures. */
export async function applyFolder(manifest: TransferManifest, plan: FolderPlan, choices: Map<string, TransferChoice>, input: FolderApplyInput): Promise<FolderApplyResult> {
  const platform = input.platform ?? process.platform;
  const api = apiOf(platform);
  if (!plan.base || plan.target.problem) throw new Error('transfer-invalid-target');
  const root = plan.base;
  const blobs = new Map(manifest.blobs.map(blob => [blob.name, blob]));
  const result: FolderApplyResult = { counts: { create: 0, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [], overwritten: false };
  let backups = 0;
  await ensureDirectory(input.workRoot, root, platform);
  // Fail before writing files if empty folder creation fails. Retain the package for retry.
  for (const dir of plan.dirs) { await ensureDirectory(input.workRoot, dir, platform); result.counts.create++; }
  for (const item of plan.items) {
    const { preview, entry } = item;
    const choice = choices.get(preview.key) ?? preview.defaultChoice;
    if (choice === 'skip') { result.counts.skip++; result.items.push({ key: preview.key, choice, localId: null }); continue; }
    let temp: string | undefined;
    let backupIndex: number | undefined;
    let backupPath: string | undefined;
    try {
      let dest = item.dest;
      const directory = api.dirname(dest);
      await ensureDirectory(input.workRoot, directory, platform);
      if (choice === 'copy') {
        const stem = (name: string, n: number) => { const dot = name.lastIndexOf('.'); const at = dot > 0 ? dot : name.length; return `${name.slice(0, at)} ${n}${name.slice(at)}`; };
        dest = api.join(directory, item.copyName);
        if (copyDestinationBad(root, dest, platform)) throw new Error('write-failed');
        for (let n = 2; await lstat(dest).catch(() => null); n++) {
          dest = api.join(directory, stem(item.copyName, n));
          if (copyDestinationBad(root, dest, platform)) throw new Error('write-failed');
        }
      }
      if (entry.type === 'link') {
        if (platform === 'win32' || await lstat(dest).catch(() => null)) throw new Error('write-failed');
        await symlink(entry.linkTarget ?? '', dest);
      } else {
        const blob = blobs.get(entry.blob ?? '');
        if (!blob) throw new Error('missing-file');
        temp = api.join(directory, `.lair-transfer-${randomUUID()}.part`);
        await extractBlob(input.packageFile, input.blobStart + blob.offset, blob.bytes, blob.sha256, temp);
        if (platform !== 'win32') await chmod(temp, entry.executable ? 0o755 : 0o644);
        await utimes(temp, entry.mtime / 1000, entry.mtime / 1000);
        // Extraction takes time, so look at the destination only now. A file saved there meanwhile is kept or backed up.
        const previous = choice === 'overwrite' ? await lstat(dest).catch(() => null) : null;
        if (choice === 'overwrite' && previous && !previous.isFile()) throw new Error('write-failed');
        if (choice !== 'overwrite' && await lstat(dest).catch(() => null)) throw new Error('write-failed');
        if (previous) {
          backupIndex = ++backups;
          const name = `file-${backupIndex}`;
          backupPath = api.join(input.undoDirectory(), name);
          await copyFile(dest, backupPath, constants.COPYFILE_EXCL);
          input.backup(backupIndex, { path: dest, backup: name, mtime: Math.floor(previous.mtimeMs), mode: previous.mode & 0o777 });
        }
        // Writing the file and the backup takes time, so check the directory chain again right before replacing.
        await ensureDirectory(input.workRoot, directory, platform);
        await rename(temp, dest);
        temp = undefined;
        if (previous) result.overwritten = true;
      }
      result.counts[choice]++;
      result.items.push({ key: preview.key, choice, localId: dest });
    } catch (error) {
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
      if (backupIndex !== undefined) { input.unbackup(backupIndex); if (backupPath) await rm(backupPath, { force: true }).catch(() => undefined); }
      const code = error instanceof Error ? error.message : '';
      result.items.push({ key: preview.key, choice, localId: null, errorCode: code === 'hash-mismatch' || code === 'missing-file' ? code : 'write-failed' });
    }
  }
  return result;
}

/** Restore one overwritten file from backup. Reject recorded paths outside the working root or through links. Preserve newly created files. */
export async function restoreFolderFile(workRoot: string, undoDirectory: string, record: FolderUndoRecord, platform: NodeJS.Platform = process.platform): Promise<void> {
  const api = apiOf(platform);
  if (!restoreLocationNative(workRoot, record.path, record.backup, platform)) throw new Error('transfer-invalid-path');
  const source = api.join(undoDirectory, record.backup);
  if (!(await lstat(source).catch(() => null))?.isFile()) throw new Error('missing-file');
  const directory = api.dirname(record.path);
  await ensureDirectory(workRoot, directory, platform);
  const current = await lstat(record.path).catch(() => null);
  if (current && !current.isFile()) throw new Error('transfer-invalid-path');
  const temp = api.join(directory, `.lair-transfer-${randomUUID()}.part`);
  try {
    await copyFile(source, temp, constants.COPYFILE_EXCL);
    if (platform !== 'win32') await chmod(temp, record.mode);
    await utimes(temp, record.mtime / 1000, record.mtime / 1000);
    await ensureDirectory(workRoot, directory, platform);
    await rename(temp, record.path);
  } catch (error) { await rm(temp, { force: true }).catch(() => undefined); throw error; }
  await rm(source, { force: true });
}
