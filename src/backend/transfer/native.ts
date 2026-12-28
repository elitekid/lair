import type { TransferBlob, TransferChoice, TransferFolderExcluded, TransferFolderScan, TransferFolderTarget, TransferPreviewItem } from '../../shared/requests/transfer';
import type { TransferFolderEntry } from '../../shared/requests/transfer-package';
import { checkpoints, platformCode, writeIoError } from '../checkpoint-native';
import { copyTitle } from './i18n';

/**
 * Stops one export by a direct call. AbortController.abort() builds two objects before its first listener runs, which
 * made cancelling a folder of small files slower than the TypeScript walk on a single physical core.
 */
export class ExportStop {
  aborted = false;
  private heard: (() => void)[] = [];
  /** Runs at abort, in the order added. Returns the removal. */
  onAbort(run: () => void): () => void {
    this.heard.push(run);
    return () => { this.heard = this.heard.filter(other => other !== run); };
  }
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    for (const run of this.heard) run();
  }
}
export interface FolderScanOptions { git: boolean; include?: string[]; limitBytes: number; platform?: NodeJS.Platform; stop?: ExportStop }
export interface FolderPlanItem { entry: TransferFolderEntry; preview: TransferPreviewItem }

const UNNAMED_FOLDER = 'folder';

interface Stop { cancel(): void }

/** Flags of native copies still running. Process exit waits for them, so shutdown cancels them first. */
const copying = new Set<Stop>();
export function stopTransferCopies(): void {
  for (const flag of copying) flag.cancel();
}
async function whileCopying<T>(flag: Stop, call: Promise<T>): Promise<T> {
  copying.add(flag);
  try { return await call; } finally { copying.delete(flag); }
}
interface Status { code: number; why: { call: string; at: string } }
interface ScanRequest {
  root: string; path: string; platform: number; git: boolean; selected: boolean; aborted: boolean;
  include: string[]; skip: readonly string[]; limit: number; unnamed: string;
}
interface Scan extends Status {
  rootName: string; total: number; count: number; over: boolean; rootBytes: number; rootFiles: number; gitBytes: number;
  subfolders: TransferFolderScan['subfolders']; excluded: TransferFolderExcluded[];
}
interface Target {
  path: string; defaultPath: string; present: boolean; problem: NonNullable<TransferFolderTarget['problem']> | ''; base: string;
}
interface PlanRequest {
  root: string; platform: number; insensitive: boolean; probe: boolean; computer: string; template: string; nameLimit: number; pathLimit: number; unnamed: string;
}
export interface ApplyItem {
  path: string; copyName: string; link: boolean; target: string; choice: string; blob: boolean; offset: number; bytes: number;
  sha256: string; mtime: number; executable: boolean;
}
type ApplyJob = object;
type PlanJob = object;
interface ApplyStep { kind: number; index: number; path: string; mtime: number; mode: number; results: string; overwritten: boolean }
interface FolderNative {
  PruvCancel: new () => Stop;
  tfSafeComputerName(name: string, limit: number, unnamed: string): string;
  tfCopyFileName(name: string, computer: string, template: string, limit: number, unnamed: string): string;
  tfExportFolder(flag: Stop, request: ScanRequest, path: string, open: string, headerLimit: number, byteLimit: number): Promise<Status & { scan: Scan; bytes: number; items: number }>;
  tfResolveFolderTarget(root: string, target: string, name: string, platform: number, fallback: boolean, unnamed: string): Promise<Target>;
  tfPlanBegin(): PlanJob;
  tfPlanPaths(job: PlanJob, flag: Stop, request: PlanRequest, paths: string): Promise<number>;
  tfPlanRows(job: PlanJob, flag: Stop, request: PlanRequest, names: string, meta: string): Promise<Status & { fields: string[]; dirs: string[] }>;
  tfExtractBlob(range: { source: string; start: number; bytes: number; sha256: string; dest: string }): Promise<Status>;
  tfApplyBegin(workRoot: string, root: string, platform: number, pathLimit: number, source: string, blobStart: number, dirs: string[]): ApplyJob;
  tfApplyAdd(job: ApplyJob, items: ApplyItem[]): number;
  tfApplyStep(job: ApplyJob, flag: Stop, undo: string, fail: boolean): Promise<ApplyStep>;
  tfRestoreFile(workRoot: string, undo: string, path: string, backup: string, mtime: number, mode: number, platform: number): Promise<number>;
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
export const folderNative = (): FolderNative => checkpoints() as unknown as FolderNative;
export const copyTemplate = (language: string) => copyTitle('\0', '\x01', language);
/**
 * NUL-terminated fields: path and link target of each entry, and kind, size, mtime and sha256 in a second string,
 * which V8 keeps at one byte per character when names are not Latin-1. Joining builds no per-entry strings.
 * Validation keeps NUL out of paths, hashes and link targets. It does not check linkTarget on other entries,
 * so only links send it: a NUL there would forge rows.
 */
const planRows = (entries: TransferFolderEntry[], sha: Map<string, string>): [names: string, meta: string] => {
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

/**
 * Scan a folder and write its package in one native call, so no per-entry object reaches this thread. open is the manifest
 * JSON before the folder. bytes is the written size, 0 when the folder or header is over its limit.
 */
export async function exportFolderNative(root: string, path: string, options: FolderScanOptions, skip: readonly string[], destination: string, open: string, headerLimit: number) {
  const api = folderNative();
  const flag = new api.PruvCancel();
  const { stop } = options;
  // The native call stops at its next entry or chunk. The caller of this export has already been answered, so the flag
  // is set on the next turn and the answer does not wait for it.
  const cancel = () => { setImmediate(() => flag.cancel()); };
  const unheard = stop?.onAbort(cancel);
  // The export can be stopped before this call, while the caller was still preparing.
  if (stop?.aborted) flag.cancel();
  try {
    const result = await whileCopying(flag, api.tfExportFolder(flag, {
      root, path, platform: platformCode(options.platform ?? process.platform), git: options.git, aborted: stop?.aborted ?? false,
      selected: options.include !== undefined, include: options.include ?? [], skip, limit: options.limitBytes, unnamed: UNNAMED_FOLDER,
    }, destination, open, headerLimit, options.limitBytes));
    const { scan } = result;
    if (scan.code === -1) throw new Error('transfer-invalid-path');
    if (scan.code === -2 || result.code === -8) throw new Error('cancelled');
    checkIo(scan);
    if (result.code !== -6) checkPackage(result);
    return result;
  } finally {
    unheard?.();
  }
}

export async function resolveNative(root: string, path: string | undefined, name: string, platform: NodeJS.Platform, fallback: boolean) {
  const result = await folderNative().tfResolveFolderTarget(root, path ?? '', name, platformCode(platform), fallback, UNNAMED_FOLDER);
  const target: TransferFolderTarget = { path: result.path, defaultPath: result.defaultPath, root, exists: result.present,
    ...(result.problem ? { problem: result.problem } : {}) };
  return { target, base: result.base || null };
}

const PLAN_SLICE = 500;

/**
 * Rows and items cross a slice at a time, so a large folder neither holds this thread nor keeps its rows or results
 * twice. All paths go first: they decide which folders have entries below them and which names clash.
 */
export async function planNative(request: PlanRequest, entries: TransferFolderEntry[], blobs: TransferBlob[]) {
  const api = folderNative();
  const job = api.tfPlanBegin();
  const flag = new api.PruvCancel();
  for (let from = 0; from < entries.length; from += PLAN_SLICE) {
    await api.tfPlanPaths(job, flag, request, entries.slice(from, from + PLAN_SLICE).map(entry => entry.path + '\0').join(''));
  }
  const sha = new Map(blobs.map(blob => [blob.name, blob.sha256]));
  // State, choices and reason are a few fixed words. Items share them instead of keeping a copy each.
  const shared = new Map<string, string[]>();
  const words = (text: string): string[] => {
    let known = shared.get(text);
    if (!known) shared.set(text, known = text.split(','));
    return known;
  };
  const items: FolderPlanItem[] = [];
  const dirs: string[] = [];
  for (let from = 0; from < entries.length; from += PLAN_SLICE) {
    const step = await api.tfPlanRows(job, flag, request, ...planRows(entries.slice(from, from + PLAN_SLICE), sha));
    if (step.code === -1) throw new Error('transfer-invalid-folder');
    checkIo(step);
    for (const dir of step.dirs) dirs.push(dir);
    const { fields } = step;
    let at = 0;
    const field = () => fields[at++];
    while (at < fields.length) {
      const index = Number(field()), copyTitle = field();
      const state = words(field())[0] as TransferPreviewItem['state'];
      const choices = [...words(field())] as TransferChoice[];
      const blocked = words(field())[0] as NonNullable<TransferPreviewItem['blocked']> | '';
      const stamp = field();
      const entry = entries[index];
      const { type, path } = entry;
      items.push({ entry, preview: {
        key: type + ':' + index, itemKind: type, title: path, bytes: type === 'dir' ? 0 : entry.bytes, updatedAt: entry.mtime,
        state, defaultChoice: choices[0], choices, copyTitle,
        ...(stamp ? { existing: { id: path, title: path, updatedAt: Number(stamp) } } : {}),
        ...(blocked ? { blocked } : {}),
      } });
    }
  }
  return { items, dirs };
}

export interface ApplyHost {
  undoDirectory(): string;
  backup(index: number, record: { path: string; backup: string; mtime: number; mode: number }): void;
  unbackup(index: number): void;
}

const APPLY_SLICE = 500;

/**
 * Write the assessed entries natively. The walk returns after each backup copy so its undo row is saved before the file
 * is overwritten. result receives '' or an error code and the destination for each item. Items and results cross in
 * slices so a large folder does not hold this thread. Returns whether any file was overwritten.
 */
export async function applyNative(request: { workRoot: string; root: string; platform: number; pathLimit: number; source: string; blobStart: number; dirs: string[]; count: number;
  item(index: number): ApplyItem; result(index: number, code: string, dest: string): void }, host: ApplyHost) {
  const api = folderNative();
  const flag = new api.PruvCancel();
  const job = api.tfApplyBegin(request.workRoot, request.root, request.platform, request.pathLimit, request.source, request.blobStart, request.dirs);
  // Registered for the whole import: a quit between the slices must still cancel the first step.
  copying.add(flag);
  try {
    let slice: ApplyItem[] = [];
    for (let index = 0; index < request.count; index++) {
      slice.push(request.item(index));
      if (slice.length < APPLY_SLICE && index + 1 < request.count) continue;
      api.tfApplyAdd(job, slice);
      slice = [];
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    let undo = '', fail = false;
    for (;;) {
      const step = await api.tfApplyStep(job, flag, undo, fail);
      fail = false;
      if (step.kind === 0) {
        const { more, next: field } = fieldReader(step.results);
        for (let index = 0; more(); index++) {
          if (index && index % APPLY_SLICE === 0) await new Promise<void>(resolve => setImmediate(resolve));
          request.result(index, field(), field());
        }
        return step.overwritten;
      }
      if (step.kind === 4) throw new Error('write-failed');
      if (step.kind === 5) throw new Error('cancelled');
      try {
        if (step.kind === 1) host.backup(step.index, { path: step.path, backup: `file-${step.index}`, mtime: step.mtime, mode: step.mode });
        else if (step.kind === 2) undo = host.undoDirectory();
        else host.unbackup(step.index);
      } catch (error) {
        if (step.kind === 3) throw error;
        fail = true;
      }
    }
  } finally { copying.delete(flag); }
}

export async function restoreNative(workRoot: string, undo: string, path: string, backup: string, mtime: number, mode: number, platform: NodeJS.Platform): Promise<void> {
  const code = await folderNative().tfRestoreFile(workRoot, undo, path, backup, mtime, mode, platformCode(platform));
  if (code === 1) throw new Error('transfer-invalid-path');
  if (code === 2) throw new Error('missing-file');
  if (code) throw new Error('write-failed');
}

export async function extractNative(source: string, start: number, bytes: number, sha256: string, dest: string): Promise<void> {
  const result = await folderNative().tfExtractBlob({ source, start, bytes, sha256, dest });
  if (result.code === -1) throw new Error('missing-file');
  if (result.code === -2) throw new Error('hash-mismatch');
  checkIo(result);
}

interface SkillNative {
  tfSkillCopyStem(folder: string, computer: string): string;
  tfSkillHash(root: string, limit: number, max: number): Promise<string>;
  tfExportSkills(flag: Stop, roots: string[], names: string[], folders: string[], owners: string[], path: string, open: string,
    headerLimit: number, byteLimit: number, max: number): Promise<Status & { bytes: number; items: number }>;
}
const skillNative = (): SkillNative => checkpoints() as unknown as SkillNative;

/** Content hash of a skill folder, or null when it is oversized or unreadable. */
export async function skillHashNative(root: string, limitBytes: number, maxEntries: number): Promise<string | null> {
  try { return await skillNative().tfSkillHash(root, limitBytes, maxEntries) || null; } catch { return null; }
}

export const skillCopyStem = (folder: string, computer: string): string => skillNative().tfSkillCopyStem(folder, computer);

/** Selected skill folders in order. names are the SKILL.md names, owners the project names or ''. */
export interface SkillSources { roots: string[]; names: string[]; folders: string[]; owners: string[] }

/** Walk the folders and write their package in one native call. open is the manifest JSON before the skills. */
export async function exportSkillsNative(sources: SkillSources, destination: string, open: string, headerLimit: number, byteLimit: number, maxEntries: number) {
  const api = packageNative();
  const flag = new api.PruvCancel();
  const { roots, names, folders, owners } = sources;
  const result = await whileCopying(flag, skillNative().tfExportSkills(flag, roots, names, folders, owners, destination, open, headerLimit, byteLimit, maxEntries));
  if (result.code === -9) throw new Error('transfer-invalid-skill');
  checkPackage(result);
  return result;
}

type PackagePart = Omit<TransferBlob, 'name'>;
interface PackageNative {
  tfStagePackage(path: string, base: number, blobs: TransferBlob[], dir: string): Promise<Status & { outcomes: number[] }>;
  tfLegacyTheme(path: string): Promise<Status & { legacy: boolean }>;
  tfWriteCollected(flag: Stop, path: string, header: Buffer, at: number, files: string[], names: string[], manifestLimit: number, byteLimit: number): Promise<Status & { bytes: number }>;
  tfWritePackage(flag: Stop, path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Promise<Status>;
  tfSweepPackages(root: string, keep: number): Status;
  tfStageSmall(path: string, base: number, blobs: TransferBlob[], dir: string): Status & { outcomes: number[] };
  tfHashSmall(files: string[], limit: number): Status & { total: number; blobs: PackagePart[] };
  tfWriteSmall(path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Status | null;
  tfWritePatched(flag: Stop, path: string, header: Buffer, files: string[], sizes: number[]): Promise<Status & { shas: string }>;
  PruvCancel: new () => Stop;
}
/**
 * Packages up to this size and file count are handled on the calling thread. Windows file calls block for tens of
 * milliseconds, so only packages without files stay there.
 */
export const SMALL_PACKAGE = { bytes: 1024 * 1024, files: process.platform === 'win32' ? 0 : 16 } as const;
export const packageNative = (): PackageNative => checkpoints() as unknown as PackageNative;

const PACKAGE_ERRORS = ['', 'missing-file', 'hash-mismatch', 'transfer-invalid-file', 'transfer-invalid-size',
  'transfer-invalid-header', 'transfer-too-large', 'transfer-invalid-directory', 'cancelled'];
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

/**
 * Write the header and the file contents to a new file, then fill each sha256 placeholder of the header in place.
 * Returns 64 hex sha256 characters per file.
 */
export async function writePatchedNative(path: string, header: Buffer, files: readonly { abs: string; blob: TransferBlob }[]): Promise<string> {
  const api = packageNative();
  const flag = new api.PruvCancel();
  const result = await whileCopying(flag, api.tfWritePatched(flag, path, header, files.map(file => file.abs), files.map(file => file.blob.bytes)));
  checkPackage(result);
  return result.shas;
}

/** Write a finished package on the thread pool. */
export async function writePackageNative(path: string, header: Buffer, files: string[], blobs: TransferBlob[]): Promise<Status> {
  const api = packageNative();
  const flag = new api.PruvCancel();
  return whileCopying(flag, api.tfWritePackage(flag, path, header, files, blobs));
}

/** Size, hash and write collected files in one thread pool call. header holds an empty blob list and at points inside it. */
export async function writeCollectedNative(path: string, header: Buffer, at: number, files: string[], names: string[], manifestLimit: number, byteLimit: number) {
  const api = packageNative();
  const flag = new api.PruvCancel();
  return whileCopying(flag, api.tfWriteCollected(flag, path, header, at, files, names, manifestLimit, byteLimit));
}
