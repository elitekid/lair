// Folder packages support sender scans and writing plus receiver assessment, extraction and undo.
// Keep this module independent of notes, boards, package.ts and requests.ts for reuse by skills and MCP.
// Worker scans and asynchronous writes use lstat and lexical resolution to avoid following links.
import type { TransferBlob, TransferChoice, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolder, TransferFolderEntry, TransferManifest } from '../../shared/requests/transfer-package';
import { platformCode } from '../checkpoint-native';
import { applyNative, copyTemplate, exportFolderNative, extractNative, folderNative, planNative, resolveNative, restoreNative, writePatchedNative, type FolderPlanItem, type FolderScanOptions } from './native';
export type { FolderPlanItem, FolderScanOptions };

/** Default exclusions omit directories with these names at any depth. */
export const FOLDER_DEFAULT_EXCLUDED: readonly string[] = ['node_modules', '.lair-worktrees', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', '__pycache__', '.venv', 'target', '.gradle', 'DerivedData'];
const WINDOWS_PATH_LIMIT = 260;
const COMPUTER_NAME_LIMIT = 64;
const UNNAMED_COMPUTER = 'computer';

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

/** File to include. writeFolderBlobs replaces the blob's sha256 placeholder during writing. */
export type FolderBlobFile = { abs: string; blob: TransferBlob };

/**
 * Write a folder's package to destination, which must not exist. Reject intermediate links. bytes is 0 when the folder or its
 * header is over the limit and nothing was written; scan then holds per-subfolder sizes so the UI can offer a selection.
 * prefix is the manifest JSON before the folder. Throw on interruption or error and leave cleanup to the caller.
 */
export async function writeFolderPackage(workRoot: string, path: string, options: FolderScanOptions, destination: string, prefix: string, headerLimit: number): Promise<{ bytes: number; itemCount: number; scan: TransferFolderScan }> {
  const { scan: found, bytes, items } = await exportFolderNative(workRoot, path, options, FOLDER_DEFAULT_EXCLUDED, destination, prefix, headerLimit);
  const { rootName, subfolders, gitBytes } = found;
  const scan: TransferFolderScan = {
    rootName, totalBytes: found.total, fileCount: found.count, limitBytes: options.limitBytes, subfolders,
    rootFiles: { bytes: found.rootBytes, files: found.rootFiles }, gitBytes: gitBytes < 0 ? null : gitBytes,
  };
  return { bytes, itemCount: bytes ? items : 0, scan };
}

/**
 * Write the header, append file contents in order and fill the header's sha256 placeholders in place.
 * Fixed 64-character hashes preserve header length and allow a single read. Throw on error and leave cleanup to the caller.
 */
export async function writeFolderBlobs(destination: string, files: FolderBlobFile[], header: Buffer): Promise<void> {
  const shas = await writePatchedNative(destination, header, files);
  files.forEach(({ blob }, index) => { blob.sha256 = shas.slice(index * 64, index * 64 + 64); });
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
  // The native planner probes case sensitivity unless another OS is simulated.
  const { items, dirs } = await planNative({
    root: base, platform: platformCode(platform), insensitive: false, probe: platform === process.platform, computer: input.computerName, template: copyTemplate(input.language),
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

/** Apply assessed entries using choices keyed by preview key, defaulting when absent. Continue after individual failures. */
export async function applyFolder(manifest: TransferManifest, plan: FolderPlan, choices: Map<string, TransferChoice>, input: FolderApplyInput): Promise<FolderApplyResult> {
  const platform = input.platform ?? process.platform;
  if (!plan.base || plan.target.problem) throw new Error('transfer-invalid-target');
  const blobs = new Map(manifest.blobs.map(blob => [blob.name, blob]));
  const result: FolderApplyResult = { counts: { create: plan.dirs.length, copy: 0, skip: 0, overwrite: 0, append: 0 }, items: [], overwritten: false };
  const chosen: TransferChoice[] = [];
  result.overwritten = await applyNative({ workRoot: input.workRoot, root: plan.base, platform: platformCode(platform), pathLimit: WINDOWS_PATH_LIMIT,
    source: input.packageFile, blobStart: input.blobStart, dirs: plan.dirs, count: plan.items.length,
    item: index => {
      const { preview, entry } = plan.items[index];
      // The copy title is the entry's folder and the copy name.
      const copyName = preview.copyTitle!.slice(preview.copyTitle!.lastIndexOf('/') + 1);
      const choice = choices.get(preview.key) ?? preview.defaultChoice;
      chosen[index] = choice;
      const blob = entry.blob ? blobs.get(entry.blob) : undefined;
      return { path: entry.path, copyName, choice, link: entry.type === 'link', target: entry.linkTarget ?? '', blob: blob !== undefined,
        offset: blob?.offset ?? 0, bytes: blob?.bytes ?? 0, sha256: blob?.sha256 ?? '', mtime: Math.floor(entry.mtime), executable: entry.executable ?? false };
    },
    result: (index, code, dest) => {
      const choice = chosen[index], key = plan.items[index].preview.key;
      if (code) result.items.push({ key, choice, localId: null, errorCode: code as 'missing-file' | 'hash-mismatch' | 'write-failed' });
      else { result.counts[choice]++; result.items.push({ key, choice, localId: choice === 'skip' ? null : dest }); }
    } }, input);
  return result;
}

/** Restore one overwritten file from backup. Reject recorded paths outside the working root or through links. Preserve newly created files. */
export async function restoreFolderFile(workRoot: string, undoDirectory: string, record: FolderUndoRecord, platform: NodeJS.Platform = process.platform): Promise<void> {
  return restoreNative(workRoot, undoDirectory, record.path, record.backup, Math.floor(record.mtime), record.mode, platform);
}
