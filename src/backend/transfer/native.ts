import type { TransferBlob, TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolderEntry } from '../../shared/requests/transfer-package';
import { checkpoints, platformCode, writeIoError } from '../checkpoint-native';
import { copyTitle } from './i18n';

export interface FolderScanOptions { git: boolean; include?: string[]; limitBytes: number; platform?: NodeJS.Platform; signal?: AbortSignal }
export interface FolderPlanItem { index: number; entry: TransferFolderEntry; dest: string; copyName: string; preview: TransferPreviewItem }

const UNNAMED_FOLDER = 'folder';

interface Stop { cancel(): void }
interface Status { code: number; why: { call: string; at: string } }
interface Entry {
  path: string; kind: TransferFolderEntry['type']; bytes: number; mtime: number; target: string; blob: string;
}
interface ScanRequest {
  root: string; path: string; platform: number; git: boolean; selected: boolean; aborted: boolean;
  include: string[]; skip: readonly string[]; limit: number; unnamed: string;
}
interface Scan extends Status {
  rootName: string; total: number; count: number; over: boolean; rootBytes: number; rootFiles: number; gitBytes: number;
  subfolders: TransferFolderScan['subfolders']; excluded: TransferFolderExcluded[];
  entries: (Entry & { executable: boolean; abs: string; offset: number })[];
}
interface Target {
  path: string; defaultPath: string; present: boolean; problem: NonNullable<TransferFolderTarget['problem']> | ''; base: string;
}
interface PlanRequest {
  root: string; platform: number; insensitive: boolean; computer: string; template: string; nameLimit: number; pathLimit: number; unnamed: string;
}
interface Item {
  index: number; dest: string; copyName: string; copyTitle: string; state: TransferPreviewItem['state'];
  choices: TransferChoice[]; blocked: NonNullable<TransferPreviewItem['blocked']> | ''; existing: boolean; stamp: number;
}
interface FolderNative {
  PruvCancel: new () => Stop;
  tfSafeComputerName(name: string, limit: number, unnamed: string): string;
  tfCopyFileName(name: string, computer: string, template: string, limit: number, unnamed: string): string;
  tfCopyDestinationBad(root: string, dest: string, platform: number, limit: number): boolean;
  tfScanFolder(flag: Stop, request: ScanRequest): Promise<Scan>;
  tfResolveFolderTarget(root: string, target: string, name: string, platform: number, fallback: boolean, unnamed: string): Promise<Target>;
  tfPlanFolder(flag: Stop, request: PlanRequest, rows: string): Promise<Status & { items: Item[]; dirs: string[] }>;
  tfExtractBlob(range: { source: string; start: number; bytes: number; sha256: string; dest: string }): Promise<Status>;
}

export const folderNative = (): FolderNative => checkpoints() as unknown as FolderNative;
export const copyTemplate = (language: string) => copyTitle('\0', '\x01', language);
/**
 * Six NUL-terminated fields per entry. Validation keeps NUL out of paths, hashes and link targets.
 * It does not check linkTarget on other entries, so only links send it: a NUL there would forge rows.
 */
const planRows = (entries: TransferFolderEntry[], blobs: TransferBlob[]): string => {
  const sha = new Map(blobs.map(blob => [blob.name, blob.sha256]));
  return entries.map(({ path, type, bytes, mtime, blob, linkTarget }) =>
    `${path}\0${type}\0${bytes}\0${mtime}\0${(blob && sha.get(blob)) || ''}\0${(type === 'link' && linkTarget) || ''}\0`).join('');
};

function checkIo({ code, why }: Status): void {
  if (code) throw writeIoError(code, why.call, why.at);
}

export async function scanNative(root: string, path: string, options: FolderScanOptions, skip: readonly string[]) {
  const api = folderNative();
  const flag = new api.PruvCancel();
  const { signal } = options;
  const cancel = () => flag.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await api.tfScanFolder(flag, {
      root, path, platform: platformCode(options.platform ?? process.platform), git: options.git, aborted: signal?.aborted ?? false,
      selected: options.include !== undefined, include: options.include ?? [], skip, limit: options.limitBytes, unnamed: UNNAMED_FOLDER,
    });
    if (result.code === -1) throw new Error('transfer-invalid-path');
    if (result.code === -2) throw new Error('cancelled');
    checkIo(result);
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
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
  const result = await api.tfPlanFolder(new api.PruvCancel(), request, planRows(entries, blobs));
  if (result.code === -1) throw new Error('transfer-invalid-folder');
  checkIo(result);
  const items = result.items.map(({ index, dest, copyName, copyTitle, state, choices, blocked, existing, stamp }): FolderPlanItem => {
    const entry = entries[index];
    const { type, path } = entry;
    return { index, entry, dest, copyName, preview: {
      key: type + ':' + index, itemKind: type, title: path, bytes: type === 'dir' ? 0 : entry.bytes, updatedAt: entry.mtime,
      state, defaultChoice: choices[0], choices, copyTitle,
      ...(existing ? { existing: { id: path, title: path, updatedAt: stamp } } : {}),
      ...(blocked ? { blocked } : {}),
    } };
  });
  return { items, dirs: result.dirs };
}

export async function extractNative(source: string, start: number, bytes: number, sha256: string, dest: string): Promise<void> {
  const result = await folderNative().tfExtractBlob({ source, start, bytes, sha256, dest });
  if (result.code === -1) throw new Error('missing-file');
  if (result.code === -2) throw new Error('hash-mismatch');
  checkIo(result);
}

/** d folder, f file, x executable file, l outside link, s secret file, p special file. */
export interface SkillRow { kind: 'd' | 'f' | 'x' | 'l' | 's' | 'p'; path: string; bytes: number }
interface SkillNative {
  tfSkillHash(root: string, limit: number, max: number): Promise<string>;
  tfSkillCollect(root: string, used: number, limit: number, max: number): Promise<Status & { rows: string }>;
}
const skillNative = (): SkillNative => checkpoints() as unknown as SkillNative;

/** Content hash of a skill folder, or null when it is oversized or unreadable. */
export async function skillHashNative(root: string, limitBytes: number, maxEntries: number): Promise<string | null> {
  try { return await skillNative().tfSkillHash(root, limitBytes, maxEntries) || null; } catch { return null; }
}

/** Entries of one skill folder in walk order. used is the file size total of the folders already read. */
export async function skillRowsNative(root: string, used: number, limitBytes: number, maxEntries: number): Promise<SkillRow[]> {
  const result = await skillNative().tfSkillCollect(root, used, limitBytes, maxEntries);
  if (result.code === -1) throw new Error('transfer-too-large');
  checkIo(result);
  const fields = result.rows.split('\0');
  const rows: SkillRow[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) rows.push({ kind: fields[i] as SkillRow['kind'], path: fields[i + 1], bytes: Number(fields[i + 2]) });
  return rows;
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
  tfWriteSmall(path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Status;
}
/** Packages up to this size and file count are handled on the calling thread. */
export const SMALL_PACKAGE = { bytes: 1024 * 1024, files: 16 } as const;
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
