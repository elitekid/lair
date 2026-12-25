import type { TransferBlob, TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolderEntry } from '../../shared/requests/transfer-package';
import { checkpoints, platformCode, writeIoError } from '../checkpoint-native';
import type { FolderPlanItem, FolderScanOptions } from './folder';
import { copyTitle } from './i18n';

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
  tfLinkInside(dir: string, target: string, windows: boolean): boolean;
  tfEntryPathValid(path: string): boolean;
  tfValidateFolder(entries: Entry[], blobs: TransferBlob[]): boolean;
  tfSafeComputerName(name: string, limit: number, unnamed: string): string;
  tfCopyFileName(name: string, computer: string, template: string, limit: number, unnamed: string): string;
  tfCopyDestinationBad(root: string, dest: string, platform: number, limit: number): boolean;
  tfScanFolder(flag: Stop, request: ScanRequest): Promise<Scan>;
  tfResolveFolderTarget(root: string, target: string, name: string, platform: number, fallback: boolean, unnamed: string): Promise<Target>;
  tfPlanFolder(flag: Stop, request: PlanRequest, entries: Entry[], blobs: TransferBlob[]): Promise<Status & { items: Item[]; dirs: string[] }>;
  tfExtractBlob(range: { source: string; start: number; bytes: number; sha256: string; dest: string }): Promise<Status>;
}

export const folderNative = (): FolderNative => checkpoints() as unknown as FolderNative;
export const copyTemplate = (language: string) => copyTitle('\0', '\x01', language);
export const nativeEntries = (entries: TransferFolderEntry[]): Entry[] => entries.map(({ path, type, bytes, mtime, blob, linkTarget }) => ({
  path, kind: type, bytes, mtime, blob: blob ?? '', target: linkTarget ?? '',
}));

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
  const result = await api.tfPlanFolder(new api.PruvCancel(), request, nativeEntries(entries), blobs);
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
