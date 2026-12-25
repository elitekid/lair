// Folder packages support sender scans and writing plus receiver assessment, extraction and undo.
// Keep this module independent of notes, boards, package.ts and requests.ts for reuse by skills and MCP.
// Worker scans and asynchronous writes use lstat and lexical resolution to avoid following links.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, rename, rm, symlink, utimes } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { TransferBlob, TransferChoice, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolder, TransferFolderEntry, TransferManifest } from '../../shared/requests/transfer-package';
import { piecePlanNative, platformCode, restoreLocationNative } from '../checkpoint-native';
import { copyTemplate, extractNative, folderNative, planNative, resolveNative, scanNative, type FolderPlanItem, type FolderScanOptions } from './native';
export type { FolderPlanItem, FolderScanOptions };

/** Default exclusions omit directories with these names at any depth. */
export const FOLDER_DEFAULT_EXCLUDED: readonly string[] = ['node_modules', '.lair-worktrees', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', '__pycache__', '.venv', 'target', '.gradle', 'DerivedData'];
const PLACEHOLDER_SHA = '0'.repeat(64);
const CHUNK = 1024 * 1024;
const WINDOWS_PATH_LIMIT = 260;
const apiOf = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);
const COMPUTER_NAME_LIMIT = 64;
const UNNAMED_COMPUTER = 'computer';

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

const cancelled = (signal?: AbortSignal): void => { if (signal?.aborted) throw new Error('cancelled'); };
export interface FolderScanResult {
  folder: TransferFolder; scan: TransferFolderScan;
  /** File to include. writeFolderBlobs replaces the blob's sha256 placeholder during writing. */
  files: { abs: string; blob: TransferBlob }[];
}

/** Scan a folder inside the working root. Reject intermediate links and throw FolderTooLargeError above the limit. */
export async function scanFolder(workRoot: string, path: string, options: FolderScanOptions): Promise<FolderScanResult> {
  const result = await scanNative(workRoot, path, options, FOLDER_DEFAULT_EXCLUDED);
  const { rootName, subfolders, excluded, gitBytes } = result;
  const scan: TransferFolderScan = {
    rootName, totalBytes: result.total, fileCount: result.count, limitBytes: options.limitBytes, subfolders,
    rootFiles: { bytes: result.rootBytes, files: result.rootFiles }, gitBytes: gitBytes < 0 ? null : gitBytes,
  };
  if (result.over) throw new FolderTooLargeError(scan);
  const files: FolderScanResult['files'] = [];
  const entries = result.entries.map(({ path, kind, bytes, mtime, executable, target, blob, abs, offset }): TransferFolderEntry => {
    const entry: TransferFolderEntry = { path, type: kind, bytes, mtime, executable };
    if (kind === 'link') entry.linkTarget = target;
    if (kind === 'file') {
      entry.blob = blob;
      files.push({ abs, blob: { name: blob, offset, bytes, sha256: PLACEHOLDER_SHA } });
    }
    return entry;
  });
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
export interface FolderPlan { target: TransferFolderTarget; items: FolderPlanItem[]; /** Empty folder to create during extraction. */ dirs: string[]; base: string | null }

/** Resolve the destination without following links. Report problems with the root or existing components. */
export async function resolveFolderTarget(workRoot: string, target: string | undefined, rootName: string, platform: NodeJS.Platform = process.platform): Promise<TransferFolderTarget> {
  return (await resolveNative(workRoot, target, rootName, platform, false)).target;
}

export function safeComputerName(name: string): string {
  return folderNative().tfSafeComputerName(name, COMPUTER_NAME_LIMIT, UNNAMED_COMPUTER);
}

export function copyFileName(name: string, computer: string, language: string): string {
  return folderNative().tfCopyFileName(name, computer, copyTemplate(language), COMPUTER_NAME_LIMIT, UNNAMED_COMPUTER);
}

function copyDestinationBad(root: string, dest: string, platform: NodeJS.Platform): boolean {
  return folderNative().tfCopyDestinationBad(root, dest, platformCode(platform), WINDOWS_PATH_LIMIT);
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
  const { target, base } = await resolveNative(input.workRoot, input.target, folder.rootName, platform, true);
  if (base === null) return { target, items: [], dirs: [], base };
  const insensitive = await caseInsensitiveAt(base, platform);
  const { items, dirs } = await planNative({
    root: base, platform: platformCode(platform), insensitive, computer: input.computerName, template: copyTemplate(input.language),
    nameLimit: COMPUTER_NAME_LIMIT, pathLimit: WINDOWS_PATH_LIMIT, unnamed: UNNAMED_COMPUTER,
  }, folder.entries, manifest.blobs);
  return { target, items, dirs, base };
}

/* Extraction and undo */

/** Write package range [start, start+bytes) to destination and verify length and sha256. Throw on failure for caller cleanup. */
export async function extractBlob(packageFile: string, start: number, bytes: number, sha256: string, destination: string): Promise<void> {
  return extractNative(packageFile, start, bytes, sha256, destination);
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

/** Create directories below the destination. Existing components must be directories without links. */
async function ensureDirectory(root: string, path: string, platform: NodeJS.Platform, made: Set<string>): Promise<void> {
  if (made.has(path)) return;
  const plan = piecePlanNative(path, root, platform);
  if (!plan.valid) throw new Error('write-failed');
  // Trust root and its ancestors. Check and create only descendants.
  for (const piece of plan.pieces) {
    if (made.has(piece)) continue;
    const found = await lstat(piece).catch(() => null);
    if (!found) await mkdir(piece, { mode: 0o755 });
    else if (!found.isDirectory()) throw new Error('write-failed');
    made.add(piece);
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
  const made = new Set<string>();
  let backups = 0;
  await ensureDirectory(input.workRoot, root, platform, made);
  // Fail before writing files if empty folder creation fails. Retain the package for retry.
  for (const dir of plan.dirs) { await ensureDirectory(root, dir, platform, made); result.counts.create++; }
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
      await ensureDirectory(root, directory, platform, made);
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
        temp = api.join(directory, `.lair-transfer-${randomUUID()}.part`);
        await extractBlob(input.packageFile, input.blobStart + blob.offset, blob.bytes, blob.sha256, temp);
        if (platform !== 'win32') await chmod(temp, entry.executable ? 0o755 : 0o644);
        await utimes(temp, entry.mtime / 1000, entry.mtime / 1000);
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
  await ensureDirectory(workRoot, directory, platform, new Set());
  const current = await lstat(record.path).catch(() => null);
  if (current && !current.isFile()) throw new Error('transfer-invalid-path');
  const temp = api.join(directory, `.lair-transfer-${randomUUID()}.part`);
  try {
    await copyFile(source, temp, constants.COPYFILE_EXCL);
    if (platform !== 'win32') await chmod(temp, record.mode);
    await utimes(temp, record.mtime / 1000, record.mtime / 1000);
    await rename(temp, record.path);
  } catch (error) { await rm(temp, { force: true }).catch(() => undefined); throw error; }
  await rm(source, { force: true });
}
