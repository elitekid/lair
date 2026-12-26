import type { TransferBlob, TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolderEntry } from '../../shared/requests/transfer-package';
import { checkpoints, platformCode, writeIoError } from '../checkpoint-native';
import { copyTitle } from './i18n';

export interface FolderScanOptions { git: boolean; include?: string[]; limitBytes: number; platform?: NodeJS.Platform; signal?: AbortSignal }
export interface FolderPlanItem { index: number; entry: TransferFolderEntry; dest: string; copyName: string; preview: TransferPreviewItem }

const UNNAMED_FOLDER = 'folder';

interface Stop { cancel(): void }
interface Status { code: number; why: { call: string; at: string } }
interface ScanRequest {
  root: string; path: string; platform: number; git: boolean; selected: boolean; aborted: boolean;
  include: string[]; skip: readonly string[]; limit: number; unnamed: string;
}
interface Scan extends Status {
  rootName: string; total: number; count: number; over: boolean; rootBytes: number; rootFiles: number; gitBytes: number;
  subfolders: TransferFolderScan['subfolders']; excluded: TransferFolderExcluded[];
  entries: string;
}
interface Target {
  path: string; defaultPath: string; present: boolean; problem: NonNullable<TransferFolderTarget['problem']> | ''; base: string;
}
interface PlanRequest {
  root: string; platform: number; insensitive: boolean; computer: string; template: string; nameLimit: number; pathLimit: number; unnamed: string;
}
interface FolderNative {
  PruvCancel: new () => Stop;
  tfSafeComputerName(name: string, limit: number, unnamed: string): string;
  tfCopyFileName(name: string, computer: string, template: string, limit: number, unnamed: string): string;
  tfCopyDestinationBad(root: string, dest: string, platform: number, limit: number): boolean;
  tfScanFolder(flag: Stop, request: ScanRequest): Promise<Scan>;
  tfResolveFolderTarget(root: string, target: string, name: string, platform: number, fallback: boolean, unnamed: string): Promise<Target>;
  tfPlanFolder(flag: Stop, request: PlanRequest, names: string, meta: string): Promise<Status & { items: string; dirs: string[] }>;
  tfExtractBlob(range: { source: string; start: number; bytes: number; sha256: string; dest: string }): Promise<Status>;
}

/** Read NUL-terminated fields of a native result in place, so no intermediate rows are held. */
function fieldReader(text: string) {
  let at = 0;
  return {
    more: (): boolean => at < text.length,
    next: (): string => {
      const end = text.indexOf('\0', at);
      const value = text.slice(at, end);
      at = end + 1;
      return value;
    },
  };
}
/** A large scan becomes objects in slices, so the main thread keeps serving other work between them. */
const SLICE_ROWS = 2000;
const breathe = () => new Promise<void>(resolve => setImmediate(resolve));
export const folderNative = (): FolderNative => checkpoints() as unknown as FolderNative;
export const copyTemplate = (language: string) => copyTitle('\0', '\x01', language);
/**
 * NUL-terminated fields: path and link target of each entry, and kind, size, mtime and sha256 in a second string,
 * which V8 keeps at one byte per character when names are not Latin-1. Joining builds no per-entry strings.
 * Validation keeps NUL out of paths, hashes and link targets. It does not check linkTarget on other entries,
 * so only links send it: a NUL there would forge rows.
 */
const planRows = (entries: TransferFolderEntry[], blobs: TransferBlob[]): [names: string, meta: string] => {
  const sha = new Map(blobs.map(blob => [blob.name, blob.sha256]));
  const names: string[] = [], meta: (string | number)[] = [];
  for (const { path, type, bytes, mtime, blob, linkTarget } of entries) {
    names.push(path, (type === 'link' && linkTarget) || '');
    meta.push(type, bytes, mtime, (blob && sha.get(blob)) || '');
  }
  // The empty last element ends the final field.
  names.push('');
  meta.push('');
  return [names.join('\0'), meta.join('\0')];
};

function checkIo({ code, why }: Status): void {
  if (code) throw writeIoError(code, why.call, why.at);
}

export async function scanNative(root: string, path: string, options: FolderScanOptions, skip: readonly string[]) {
  const api = folderNative();
  const flag = new api.PruvCancel();
  const { signal } = options;
  // The scan only reads, so an abort rejects at once while the native walk stops at its next entry.
  let cancel = () => {};
  const stopped = new Promise<never>((_, reject) => { cancel = () => { flag.cancel(); reject(new Error('cancelled')); }; });
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await Promise.race([api.tfScanFolder(flag, {
      root, path, platform: platformCode(options.platform ?? process.platform), git: options.git, aborted: signal?.aborted ?? false,
      selected: options.include !== undefined, include: options.include ?? [], skip, limit: options.limitBytes, unnamed: UNNAMED_FOLDER,
    }), stopped]);
    if (result.code === -1) throw new Error('transfer-invalid-path');
    if (result.code === -2) throw new Error('cancelled');
    checkIo(result);
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

/** Visit scanned entries in walk order: nine NUL-terminated fields each. An abort between slices stops the conversion. */
export async function visitScanned(entries: string, visit: (entry: TransferFolderEntry, abs: string, offset: number) => void, signal?: AbortSignal): Promise<void> {
  const { more, next: field } = fieldReader(entries);
  for (let row = 1; more(); row++) {
    const path = field(), type = field() as TransferFolderEntry['type'], bytes = Number(field()), mtime = Number(field());
    const executable = field() === '1', target = field(), blob = field(), abs = field(), offset = Number(field());
    const entry: TransferFolderEntry = { path, type, bytes, mtime, executable };
    if (type === 'link') entry.linkTarget = target;
    if (type === 'file') entry.blob = blob;
    visit(entry, abs, offset);
    if (row % SLICE_ROWS === 0 && more()) {
      await breathe();
      if (signal?.aborted) throw new Error('cancelled');
    }
  }
}

export async function resolveNative(root: string, path: string | undefined, name: string, platform: NodeJS.Platform, fallback: boolean) {
  const result = await folderNative().tfResolveFolderTarget(root, path ?? '', name, platformCode(platform), fallback, UNNAMED_FOLDER);
  const target: TransferFolderTarget = { path: result.path, defaultPath: result.defaultPath, root, exists: result.present,
    ...(result.problem ? { problem: result.problem } : {}) };
  return { target, base: result.base || null };
}

export async function planNative(request: PlanRequest, entries: TransferFolderEntry[], blobs: TransferBlob[]) {
  const api = folderNative();
  const result = await api.tfPlanFolder(new api.PruvCancel(), request, ...planRows(entries, blobs));
  if (result.code === -1) throw new Error('transfer-invalid-folder');
  checkIo(result);
  // Eight NUL-terminated fields per item.
  const { more, next: field } = fieldReader(result.items);
  const items: FolderPlanItem[] = [];
  while (more()) {
    const index = Number(field()), dest = field(), copyName = field(), copyTitle = field();
    const state = field() as TransferPreviewItem['state'];
    const choices = field().split(',') as TransferChoice[];
    const blocked = field() as NonNullable<TransferPreviewItem['blocked']> | '';
    const stamp = field();
    const entry = entries[index];
    const { type, path } = entry;
    items.push({ index, entry, dest, copyName, preview: {
      key: type + ':' + index, itemKind: type, title: path, bytes: type === 'dir' ? 0 : entry.bytes, updatedAt: entry.mtime,
      state, defaultChoice: choices[0], choices, copyTitle,
      ...(stamp ? { existing: { id: path, title: path, updatedAt: Number(stamp) } } : {}),
      ...(blocked ? { blocked } : {}),
    } });
  }
  return { items, dirs: result.dirs };
}

export async function extractNative(source: string, start: number, bytes: number, sha256: string, dest: string): Promise<void> {
  const result = await folderNative().tfExtractBlob({ source, start, bytes, sha256, dest });
  if (result.code === -1) throw new Error('missing-file');
  if (result.code === -2) throw new Error('hash-mismatch');
  checkIo(result);
}

/** d folder, f file, x executable file, l outside link, s secret file, p special file. */
export type SkillRow = 'd' | 'f' | 'x' | 'l' | 's' | 'p';
interface SkillNative {
  tfSkillHash(root: string, limit: number, max: number): Promise<string>;
  tfSkillCollect(root: string, used: number, limit: number, max: number): Promise<Status & { rows: string }>;
}
const skillNative = (): SkillNative => checkpoints() as unknown as SkillNative;

/** Content hash of a skill folder, or null when it is oversized or unreadable. */
export async function skillHashNative(root: string, limitBytes: number, maxEntries: number): Promise<string | null> {
  try { return await skillNative().tfSkillHash(root, limitBytes, maxEntries) || null; } catch { return null; }
}

/** Visit the entries of one skill folder in walk order. used is the file size total of the folders already read. */
export async function skillRowsNative(root: string, used: number, limitBytes: number, maxEntries: number,
  visit: (kind: SkillRow, path: string, bytes: number) => void): Promise<void> {
  const result = await skillNative().tfSkillCollect(root, used, limitBytes, maxEntries);
  if (result.code === -1) throw new Error('transfer-too-large');
  checkIo(result);
  // Three NUL-terminated fields per entry.
  const { more, next: field } = fieldReader(result.rows);
  while (more()) visit(field() as SkillRow, field(), Number(field()));
}

type PackagePart = Omit<TransferBlob, 'name'>;
interface PackageNative {
  tfStagePackage(path: string, base: number, blobs: TransferBlob[], dir: string): Promise<Status & { outcomes: number[] }>;
  tfLegacyTheme(path: string): Promise<Status & { legacy: boolean }>;
  tfHashSources(files: string[], limit: number): Promise<Status & { total: number; blobs: PackagePart[] }>;
  tfWritePackage(path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Promise<Status>;
  tfSweepPackages(root: string, keep: number): Status;
  tfStageSmall(path: string, base: number, blobs: TransferBlob[], dir: string): Status & { outcomes: number[] };
  tfHashSmall(files: string[], limit: number): Status & { total: number; blobs: PackagePart[] };
  tfWriteSmall(path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Status | null;
  tfWriteBlobs(flag: Stop, path: string, header: Buffer, files: string[], sizes: number[]): Promise<Status & { shas: string }>;
  PruvCancel: new () => Stop;
}
/**
 * Packages up to this size and file count are handled on the calling thread. Windows file calls block for tens of
 * milliseconds, so only packages without files stay there.
 */
export const SMALL_PACKAGE = { bytes: 1024 * 1024, files: process.platform === 'win32' ? 0 : 16 } as const;
export const packageNative = (): PackageNative => checkpoints() as unknown as PackageNative;

const PACKAGE_ERRORS = ['', 'missing-file', 'hash-mismatch', 'transfer-invalid-file', 'transfer-invalid-size',
  'transfer-invalid-header', 'transfer-too-large', 'transfer-invalid-directory'];
/** Negative codes are package rules. Positive codes are file errors worded like Node's. */
export function checkPackage({ code, why }: Status, destination?: string): void {
  if (!code) return;
  if (code < 0) throw new Error(PACKAGE_ERRORS[-code]);
  const error = writeIoError(code, why.call, why.at);
  if (!why.at) {
    error.message = error.message.replace(/ ''$/, '');
    delete error.path;
  }
  if (why.call === 'rename' && destination) {
    error.message += ` -> '${destination}'`;
    Object.assign(error, { dest: destination });
  }
  throw error;
}

/** Write the header and then the file contents to a new file. Returns 64 hex sha256 characters per file. */
export async function writeBlobsNative(path: string, header: Buffer, files: readonly { abs: string; blob: TransferBlob }[], signal?: AbortSignal): Promise<string> {
  const api = packageNative();
  const flag = new api.PruvCancel();
  const cancel = () => flag.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const result = await api.tfWriteBlobs(flag, path, header, files.map(file => file.abs), files.map(file => file.blob.bytes));
    if (result.code === -8) throw new Error('cancelled');
    checkPackage(result);
    return result.shas;
  } finally { signal?.removeEventListener('abort', cancel); }
}
