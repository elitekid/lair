// Isolated copies for non-Git folders. Apply only changed and new files.
// Native operations return file results. Keep manifests, apply logs and localized messages here.
// Skip links anywhere in file, folder or parent paths. Never delete original files. Report deletions in the copy only.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CopyApplyFileResult, CopyApplyItem, CopyApplyPreview, CopyChangeResult, CopyCleanPreview } from '../shared/contracts';
import { isWireText, wire, wireKo, WireError, type WireText } from '../shared/i18n/wire';
import {
  cleanPreviewNative, copyApplyNative, copyScannedNative, removeCopyNative, scanCopyNative, writeIoError,
  type IsoFault, type IsoReply, type IsoRow,
} from './checkpoint-native';
import { wireReason } from './wire-reason';

/** Skip creation if the scan exceeds 5,000 files, 500 MB total or 1 MB per file. */
export const COPY_FILE_LIMIT = 5000;
export const COPY_BYTE_LIMIT = 500 * 1024 * 1024;
export const COPY_MAX_FILE = 1024 * 1024;
/** Exclude folders with these names at any depth by rule. */
export const COPY_SKIP_DIRS = ['.git', 'node_modules', '.venv', 'dist', 'build', '.lair-worktrees'];
/** Stop after this many entries to guard against enormous trees. */
const VISIT_LIMIT = 200_000;
const PATH_LIMIT = 1024;
/** Skip the apply preview list if the copy has grown this large. */
const PREVIEW = { files: 10_000, bytes: 1024 * 1024 * 1024 };
const LOSE_NAMES = 10;
const APPLY_LOG_LIMIT = 10;

export const REASON_RULE = '규칙으로 뺌';
export const REASON_LINK = '링크라 뺌';
export const REASON_LARGE = '커서 뺌';
const REASON_NOT_FILE = '일반 파일이 아니라 뺌';
const REASON_LONG = '경로가 길어 뺌';
// Determine localization keys alongside exclusion reasons during scanning and store both in the manifest.
const I18N_RULE = wire('wireWork.worktree.copy.reasonRule');
const I18N_LINK = wire('wireWork.worktree.include.skipLink');
const I18N_LARGE = wire('wireWork.worktree.copy.reasonLarge');
const I18N_NOT_FILE = wire('wireWork.worktree.include.skipNotFile');
const I18N_LONG = wire('wireWork.worktree.copy.reasonLong');
/** Map native exclusion codes 1–6 to reason text and localization keys. Leave 0 empty for included entries. */
const EXCLUDED: ReadonlyArray<readonly [string, WireText]> = [
  ['', I18N_RULE], [REASON_RULE, I18N_RULE], [REASON_LINK, I18N_LINK], [REASON_LARGE, I18N_LARGE],
  [REASON_NOT_FILE, I18N_NOT_FILE], [REASON_LONG, I18N_LONG], [REASON_LONG, I18N_LONG],
];

export interface ScanItem { path: string; dir?: true; include: boolean; reason?: string; reasonI18n?: WireText; size: number; mtime: string }
/** over explains the limit exceeded. overI18n localizes it and overPreview includes the apply preview error prefix. */
export interface ScanResult { items: ScanItem[]; files: number; bytes: number; excluded: number; over?: string; overI18n?: WireText; overPreview?: WireText }

/** Older manifests lack optional reasonI18n. Display reason verbatim when absent. */
export interface ManifestEntry { path: string; include: boolean; reason?: string; reasonI18n?: WireText; dir?: true; size: number; sha256?: string; mtime: string }
export interface ApplyLog { at: string; backupDir?: string; results: CopyApplyFileResult[] }
export interface CopyManifest { version: 1; id: string; sourceRoot: string; createdAt: string; entries: ManifestEntry[]; applies: ApplyLog[] }

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const absolute = (root: string, path: string) => join(root, ...path.split('/'));
const mb = (bytes: number) => Math.ceil(bytes / 1024 / 1024).toLocaleString('en-US');
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function scanAsk(root: string, limits?: { files: number; bytes: number }) {
  return {
    root, files: limits?.files ?? -1, bytes: limits?.bytes ?? -1,
    visitLimit: VISIT_LIMIT, pathLimit: PATH_LIMIT, maxFile: COPY_MAX_FILE, skip: COPY_SKIP_DIRS,
  };
}

/**
 * Walk root and classify each file. Exclude file and directory links without following them and skip rule-excluded directories without descending.
 * Record separate reasons for non-regular files and files over 1 MB. If limits are supplied, stop as soon as included files exceed them and set over.
 * Copy only files and omit empty directories.
 * The native checkpoints module (scan_copy in native/checkpoints/index.pruv) scans and classifies in one pass. Build only entries and reason text here.
 */
export async function scanFolder(root: string, limits?: { files: number; bytes: number }): Promise<ScanResult> {
  const reply = await scanCopyNative(scanAsk(root, limits));
  if (reply.code === 2) {
    // Reread the inaccessible folder to reproduce the old scanner's Node readdir error.
    await readdir(reply.failed ? absolute(root, reply.failed) : root);
    throw new Error(`Copy scan could not read ${reply.failed || '.'}`);
  }
  if (reply.code !== 0) throw new Error(`Copy scan failed (${reply.code})`);
  const text = reply.names.toString('utf8');
  const paths = text ? text.slice(0, -1).split('\0') : [];
  const values = reply.values;
  const items: ScanItem[] = new Array(paths.length);
  for (let at = 0; at < paths.length; at++) {
    const kind = values[at * 3];
    const mtime = new Date(Math.round(values[at * 3 + 2])).toISOString();
    const path = paths[at];
    if (kind === 0) { items[at] = { path, include: true, size: values[at * 3 + 1], mtime }; continue; }
    const [reason, reasonI18n] = EXCLUDED[kind];
    items[at] = { path, ...(kind === 1 || kind === 5 ? { dir: true as const } : {}), include: false, reason, reasonI18n, size: 0, mtime };
  }
  const { files, bytes, excluded } = reply;
  return { items, files, bytes, excluded, ...scanLimit(reply.over, bytes, limits) };
}

function scanLimit(over: number, bytes: number, limits?: { files: number; bytes: number }) {
  if (over === 1) {
    const args = { limit: VISIT_LIMIT.toLocaleString('en-US') };
    return { over: `폴더 안 항목이 ${args.limit}개를 넘어 더 확인하지 않았어.`, overI18n: wire('wireWork.worktree.copy.errOverVisit', args), overPreview: wire('wireWork.worktree.copy.errTooBigVisit', args) };
  }
  if (over === 2 && limits) {
    const args = { limit: limits.files.toLocaleString('en-US') };
    return { over: `복사할 파일이 ${args.limit}개를 넘어 한도(${args.limit}개)를 넘었어. 폴더를 좁혀 줘.`, overI18n: wire('wireWork.worktree.copy.errOverFiles', args), overPreview: wire('wireWork.worktree.copy.errTooBigFiles', args) };
  }
  if (over === 3 && limits) {
    const args = { mb: mb(bytes), limit: mb(limits.bytes) };
    return { over: `복사할 파일이 합계 ${args.mb}MB 를 넘어 한도(${args.limit}MB)를 넘었어. 폴더를 좁혀 줘.`, overI18n: wire('wireWork.worktree.copy.errOverBytes', args), overPreview: wire('wireWork.worktree.copy.errTooBigBytes', args) };
  }
  return {};
}

const calls = ['lstat', 'open', 'fstat', 'read', 'mkdir', 'write', 'close', 'rename', 'realpath', 'scandir'];

function ioError(fault: IsoFault, roots: string[], target?: string) {
  const path = fault.path ? absolute(roots[fault.base], fault.path) : roots[fault.base];
  const code = fault.errorName ? { os: fault.code - 1000, errorName: fault.errorName } : fault.code;
  const error = writeIoError(code, calls[fault.op], path);
  // fstat, read, write and close ran on a file handle before the port, so those Node errors named no path.
  if ([2, 3, 5, 6].includes(fault.op)) {
    error.message = error.message.replace(` '${path}'`, '');
    delete error.path;
  }
  if (fault.op === 7 && target) {
    const dest = absolute(roots[0], target);
    Object.assign(error, { dest });
    error.message += ` -> '${dest}'`;
  }
  return error;
}

function readFailure(row: IsoRow, root: string) {
  if (row.code === 10) return new WireError(wire('wireWork.worktree.copy.readLink'), '링크라서');
  if (row.code === 11) return new WireError(wire('wireWork.worktree.copy.readNotFile'), '일반 파일이 아니라서');
  if (row.code === 12) return new WireError(wire('wireWork.worktree.copy.readLarge'), '커서');
  return ioError({ ...row.fault, path: row.path }, [root]);
}

// ---- Manifest file ----

export function manifestOf(id: string, sourceRoot: string, scan: ScanResult, hashes: Map<string, { size: number; sha256: string; mtime: string }>): CopyManifest {
  const entries: ManifestEntry[] = scan.items.map(item => {
    const made = hashes.get(item.path);
    if (item.include && made) return { path: item.path, include: true, size: made.size, sha256: made.sha256, mtime: made.mtime };
    return { path: item.path, include: false, ...(item.reason ? { reason: item.reason, ...(item.reasonI18n ? { reasonI18n: item.reasonI18n } : {}) } : {}), ...(item.dir ? { dir: true as const } : {}), size: item.size, mtime: item.mtime };
  });
  return { version: 1, id, sourceRoot, createdAt: new Date().toISOString(), entries, applies: [] };
}

/** Write to a temporary file in the same directory and rename to avoid a partial manifest. */
export async function writeManifest(file: string, manifest: CopyManifest): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch (error) { await unlink(temp).catch(() => undefined); throw error; }
}

export async function readManifest(file: string, id: string): Promise<CopyManifest> {
  let value: unknown;
  try { value = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { throw new WireError(wire('wireWork.worktree.copy.errManifestRead', wireReason(error)), `격리 복사본 명세 파일을 읽지 못했어. ${reasonOf(error)}`); }
  const manifest = value as CopyManifest;
  const valid = manifest && typeof manifest === 'object' && manifest.version === 1 && manifest.id === id && Array.isArray(manifest.entries) && Array.isArray(manifest.applies)
    && manifest.entries.every(entry => entry && typeof entry.path === 'string' && typeof entry.include === 'boolean' && (!entry.include || (typeof entry.sha256 === 'string' && entry.sha256.length === 64)));
  if (!valid) throw new WireError(wire('wireWork.worktree.copy.errManifestInvalid'), '격리 복사본 명세 파일의 형식을 확인할 수 없어.');
  // Older manifests lack the optional exclusion key. Use it only if valid and accompanied by reason. Otherwise discard it and display reason verbatim.
  for (const entry of manifest.entries) if (entry.reasonI18n !== undefined && (typeof entry.reason !== 'string' || !isWireText(entry.reasonI18n))) delete entry.reasonI18n;
  return manifest;
}

// ---- Creation ----

/**
 * Copy included files to dir and return the manifest. Reread immediately before copying and skip files that became links or grew too large.
 * dir must be an empty directory created beforehand. Throw on failure and leave cleanup to the caller.
 */
export async function copyScanned(source: string, dir: string, id: string, sourceRoot: string, scan: ScanResult): Promise<CopyManifest> {
  const out = await copyScannedNative(source, dir, scan.items.filter(item => item.include).map(item => item.path), COPY_MAX_FILE);
  if (out.code === 40) throw ioError(out.fault, [source, dir]);
  if (out.code) throw new Error(`Copy scan failed (${out.code})`);
  const hashes = new Map<string, { size: number; sha256: string; mtime: string }>();
  let index = 0;
  const items = scan.items.map(item => {
    if (!item.include) return item;
    const row = out.rows[index++];
    if (row.code === 0) {
      hashes.set(item.path, { size: row.size, sha256: row.sha, mtime: new Date(Math.round(row.ms)).toISOString() });
      return item;
    }
    const skipped = { ...item, include: false, size: 0 };
    if (row.code === 10) return { ...skipped, reason: REASON_LINK, reasonI18n: I18N_LINK };
    if (row.code === 12) return { ...skipped, reason: REASON_LARGE, reasonI18n: I18N_LARGE };
    const error = readFailure(row, source);
    return { ...skipped, reason: `복사하지 못해 뺌(${error.message})`, reasonI18n: wire('wireWork.worktree.copy.reasonCopyFailed', wireReason(error)) };
  });
  return manifestOf(id, sourceRoot, { ...scan, items }, hashes);
}

export function manifestCounts(manifest: CopyManifest): { included: number; bytes: number; excluded: number } {
  let included = 0, bytes = 0, excluded = 0;
  for (const entry of manifest.entries) { if (entry.include) { included++; bytes += entry.size; } else excluded++; }
  return { included, bytes, excluded };
}

// ---- Apply preview ----

function blocked(out: IsoReply, source: string | undefined, dir: string): CopyApplyPreview | undefined {
  if (!out.code || out.code === 11) return;
  const empty: CopyApplyPreview = { version: '', items: [], deleted: [], skipped: [], write: 0, conflicts: 0 };
  if (out.code === 8) return { ...empty, missing: true };
  if (out.code === 9) return { ...empty, error: '원래 폴더를 찾을 수 없거나 링크로 바뀌어 반영하지 않아.', errorI18n: wire('wireWork.worktree.copy.errSourceGone') };
  if (out.code === 10) {
    const scan = scanLimit(out.over, out.bytes, PREVIEW);
    return { ...empty, error: `복사본이 너무 커져 반영 목록을 만들지 못했어. ${scan.over}`, errorI18n: scan.overPreview };
  }
  if (out.code === 40) throw ioError(out.fault, [source ?? '', dir]);
  throw new Error(`Copy scan failed (${out.code})`);
}

function conflict({ code, fault: { path } }: IsoRow) {
  switch (code) {
    case 20: return { reason: `원래 폴더의 경로(${path})가 링크라서 반영하지 않아`, reasonI18n: wire('wireWork.worktree.copy.conflictParentLink', { path }) };
    case 21: return { reason: `원래 폴더의 경로(${path})가 폴더가 아니라서 반영하지 않아`, reasonI18n: wire('wireWork.worktree.copy.conflictParentNotDir', { path }) };
    case 22: return { reason: '원래 폴더에 같은 이름이 있음', reasonI18n: wire('wireWork.worktree.copy.conflictExists') };
    case 23: return { reason: '원래 폴더에서 그사이 바뀜(파일이 없어졌어)', reasonI18n: wire('wireWork.worktree.copy.conflictGone') };
    case 24: return { reason: '원래 폴더의 같은 경로가 링크로 바뀌어 반영하지 않아', reasonI18n: wire('wireWork.worktree.copy.conflictLinked') };
    case 25: return { reason: '원래 폴더에서 그사이 바뀜(폴더로 바뀌었어)', reasonI18n: wire('wireWork.worktree.copy.conflictNowDir') };
    default: return { reason: '원래 폴더에서 그사이 바뀜', reasonI18n: wire('wireWork.worktree.copy.conflictChanged') };
  }
}

function skipReason(row: IsoRow, dir: string, entries: ManifestEntry[]) {
  const { code, index } = row;
  if (code <= 6) {
    const [reason, key] = EXCLUDED[code];
    const inner = wireReason(new WireError(key, reason));
    return { reason: `${index >= 0 ? '바뀐' : '새'} 파일(${reason})이라 반영하지 않아`,
      reasonI18n: index >= 0 ? wire('wireWork.worktree.copy.skipChanged', inner) : wire('wireWork.worktree.copy.skipNew', inner) };
  }
  if (code === 7) {
    const reasonI18n = wire('wireWork.deleg.item.unsafePath');
    return { reason: wireKo(reasonI18n), reasonI18n };
  }
  if (code === 8 || code === 9) {
    // Preserve unkeyed reasons from legacy manifests.
    const { path, reason, reasonI18n } = entries[index];
    const inner = reason === undefined ? wireReason(new WireError(wire('wireWork.worktree.copy.reasonExcluded'))) : reasonI18n ? wireReason(new WireError(reasonI18n, reason)) : undefined;
    return code === 8
      ? { reason: `명세에서 제외였던 경로(${reason ?? '제외'})라 반영하지 않아`, ...(inner ? { reasonI18n: wire('wireWork.worktree.copy.skipExcluded', inner) } : {}) }
      : { reason: `명세에서 제외한 경로(${path}, ${reason ?? '제외'}) 아래라 반영하지 않아`, ...(inner ? { reasonI18n: wire('wireWork.worktree.copy.skipExcludedAbove', { ...inner, path }) } : {}) };
  }
  const error = readFailure(row, dir);
  return { reason: `복사본 파일을 읽지 못해 반영하지 않아(${error.message})`, reasonI18n: wire('wireWork.worktree.copy.skipUnreadable', wireReason(error)) };
}

export async function previewApply(sourceRoot: string | undefined, dir: string, manifest: CopyManifest): Promise<CopyApplyPreview> {
  const out = await copyApplyNative(scanAsk(dir, PREVIEW), sourceRoot, manifest.entries);
  const issue = blocked(out, sourceRoot, dir);
  if (issue) return issue;
  let write = 0;
  const items: CopyApplyItem[] = [], skipped: CopyApplyPreview['skipped'] = [];
  for (const row of out.rows) {
    const { path, index, size, code } = row;
    if (code && code < 20) { skipped.push({ path, ...skipReason(row, dir, manifest.entries) }); continue; }
    if (!code) write++;
    items.push({ path, kind: index < 0 ? 'new' : 'changed', size, action: code ? 'conflict' : 'write', ...(code ? conflict(row) : {}) });
  }
  return { version: out.version, items, deleted: out.deleted, skipped, write, conflicts: items.length - write };
}

// ---- Apply changes ----

function refusal(row: IsoRow) {
  const { code, fault: { path } } = row;
  if (code < 30) {
    const inner = conflict(row);
    return { reason: `충돌(${inner.reason})`, reasonI18n: wire('wireWork.worktree.copy.conflictWrap', wireReason(new WireError(inner.reasonI18n))) };
  }
  if (code === 30 || code === 31) {
    const key = code === 30 ? wire('wireWork.worktree.copy.parentLink', { path }) : wire('wireWork.worktree.copy.parentNotDir', { path });
    const reason = code === 30 ? `경로(${path})가 링크라서` : `경로(${path})가 폴더가 아니라서`;
    return { reason: `복사본의 경로가 바뀌었어(${reason})`, reasonI18n: wire('wireWork.worktree.copy.refusedCopyPathWith', wireReason(new WireError(key))) };
  }
  if (code === 32) return { reason: '복사본의 경로가 바뀌었어', reasonI18n: wire('wireWork.worktree.copy.refusedCopyPath') };
  if (code === 33) return { reason: '복사본이 그사이 바뀌었어', reasonI18n: wire('wireWork.worktree.copy.refusedCopyChanged') };
  if (code === 34) return { reason: `부모 경로(${path})가 링크라 거절했어`, reasonI18n: wire('wireWork.worktree.copy.refusedParentLink', { path }) };
  if (code === 35) return { reason: `부모 경로(${path})가 폴더가 아니라 거절했어`, reasonI18n: wire('wireWork.worktree.copy.refusedParentNotDir', { path }) };
  return { reason: '앞 파일에서 실패해 멈춰 쓰지 않았어', reasonI18n: wire('wireWork.worktree.copy.refusedAfterFailure') };
}

export async function applyCopy(input: { sourceRoot: string; dir: string; manifest: CopyManifest; expect: string; backupRoot: string })
  : Promise<{ result: CopyChangeResult; manifest: CopyManifest; changed: boolean }> {
  const { sourceRoot, dir, backupRoot } = input;
  const manifest = structuredClone(input.manifest);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = await copyApplyNative(scanAsk(dir, PREVIEW), sourceRoot, manifest.entries, { expect: input.expect, backupRoot, stamp });
  const preview = blocked(out, sourceRoot, dir);
  if (preview?.missing) return { result: { outcome: 'blocked', message: '복사본 폴더가 없어.', messageI18n: wire('wireWork.worktree.copy.msgMissing') }, manifest, changed: false };
  if (preview?.error) return { result: { outcome: 'blocked', message: preview.error, ...(preview.errorI18n ? { messageI18n: preview.errorI18n } : {}) }, manifest, changed: false };
  if (out.code === 11) return { result: { outcome: 'stale', message: '그사이 바뀌었어. 다시 열어 줘.', messageI18n: wire('wireWork.worktree.copy.msgStale') }, manifest, changed: false };
  if (!out.rows.length) return { result: { outcome: 'nothing', message: '반영할 바뀐 파일이나 새 파일이 없어.', messageI18n: wire('wireWork.worktree.copy.msgNothing') }, manifest, changed: false };
  const results: CopyApplyFileResult[] = [];
  const backupDir = out.backup ? join(backupRoot, stamp) : undefined;
  let stopped: { reason: string; reasonEn: string } | undefined; let stoppedText = '';
  let written = 0;
  for (const row of out.rows) {
    const { path, index, code } = row;
    const kind = index < 0 ? 'new' : 'changed';
    if (code === 0) {
      written++;
      results.push({ path, kind, result: 'written' });
      const next: ManifestEntry = { path, include: true, size: row.size, sha256: row.sha, mtime: new Date(Math.round(row.ms)).toISOString() };
      if (index < 0) manifest.entries.push(next); else Object.assign(manifest.entries[index], next);
    } else if (code === 40 || code === 41) {
      const error = code === 41 ? new WireError(wire('wireWork.worktree.copy.refusedBackupLink'), '백업 폴더가 링크라 쓰지 않았어.')
        : ioError(row.fault, [sourceRoot, dir, backupRoot], path);
      results.push({ path, kind, result: 'failed', reason: error.message, ...(error instanceof WireError ? { reasonI18n: error.i18n } : {}) });
      stopped = wireReason(error); stoppedText = error.message;
    } else results.push({ path, kind, result: 'skipped', ...refusal(row) });
  }
  manifest.entries.sort((a, b) => byCodePoint(a.path, b.path));
  manifest.applies = [...manifest.applies, { at: new Date().toISOString(), ...(backupDir ? { backupDir } : {}), results }].slice(-APPLY_LOG_LIMIT);
  const skippedCount = results.filter(item => item.result === 'skipped').length;
  const backupText = backupDir ? ` 덮어쓴 원래 파일은 ${backupDir} 에 백업했어.` : '';
  const deletedText = out.deleted.length ? ` 복사본에서 지운 파일 ${out.deleted.length}개는 원래 폴더에 그대로 뒀어.` : '';
  if (stopped) {
    const stoppedArgs = { ...stopped, count: written };
    const stoppedI18n = backupDir ? wire('wireWork.worktree.copy.msgStoppedBackup', { ...stoppedArgs, backupDir }) : wire('wireWork.worktree.copy.msgStopped', stoppedArgs);
    return { result: { outcome: written ? 'partial' : 'failed', message: `중간에 실패해 멈췄어(${stoppedText}). 이미 쓴 파일 ${written}개는 결과 목록에 있어.${backupText}`, messageI18n: stoppedI18n, results, ...(backupDir ? { backupDir } : {}) }, manifest, changed: true };
  }
  const deleted = out.deleted.length;
  const appliedI18n = skippedCount
    ? (backupDir ? (deleted ? wire('wireWork.worktree.copy.msgAppliedSkipBackupDeleted', { written, skipped: skippedCount, backupDir, deleted }) : wire('wireWork.worktree.copy.msgAppliedSkipBackup', { written, skipped: skippedCount, backupDir }))
      : (deleted ? wire('wireWork.worktree.copy.msgAppliedSkipDeleted', { written, skipped: skippedCount, deleted }) : wire('wireWork.worktree.copy.msgAppliedSkip', { written, skipped: skippedCount })))
    : (backupDir ? (deleted ? wire('wireWork.worktree.copy.msgAppliedBackupDeleted', { written, backupDir, deleted }) : wire('wireWork.worktree.copy.msgAppliedBackup', { written, backupDir }))
      : (deleted ? wire('wireWork.worktree.copy.msgAppliedDeleted', { written, deleted }) : wire('wireWork.worktree.copy.msgApplied', { written })));
  return { result: { outcome: 'applied', message: `반영했어. 쓴 파일 ${written}개${skippedCount ? `, 건너뛴 파일 ${skippedCount}개` : ''}.${backupText}${deletedText}`, messageI18n: appliedI18n, results, ...(backupDir ? { backupDir } : {}) }, manifest, changed: true };
}

// ---- Cleanup ----

/**
 * Cleanup preview counts all files in the copy that have not been applied to the original.
 * Count independently of previewApply. Cleanup also removes rule-excluded directories (e.g. build), manifest exclusions, oversized paths, links and non-regular files.
 * Only included manifest files with unchanged size and SHA are safe. Files already deleted in the copy do not count as losses. Never follow links.
 */
export async function previewClean(dir: string, manifest: CopyManifest): Promise<CopyCleanPreview> {
  const none = { changed: 0, added: 0, lose: { count: 0, names: [] as string[] } };
  try {
    const result = await cleanPreviewNative({
      root: dir, skip: COPY_SKIP_DIRS, visitLimit: VISIT_LIMIT, maxFile: COPY_MAX_FILE, samples: LOSE_NAMES,
    }, manifest.entries);
    // Code 8 means missing root (writes.pruv CLEAN_GONE). Raise other codes such as 1 (BAD) to block cleanup.
    if (result.code === 8) return { missing: true, ...none };
    if (result.code === 2) return { error: `복사본 안 항목이 ${VISIT_LIMIT.toLocaleString('en-US')}개를 넘어 판정하지 못했어. 판정이 불분명해 정리하지 않아.`, errorI18n: wire('wireWork.worktree.copy.errCleanVisit', { limit: VISIT_LIMIT.toLocaleString('en-US') }), ...none };
    if (result.code !== 0) throw writeIoError(result.code, 'scandir', result.failed);
    const labels = ['반영 못 하는 파일', '규칙 폴더 안 파일', '새 파일', '바뀐 파일'];
    const keys = ['wireWork.worktree.lose.copyUnsupported', 'wireWork.worktree.lose.copyRuleDir', 'wireWork.worktree.lose.untracked', 'wireWork.worktree.lose.copyChanged'] as const;
    const names = result.names.map((path, i) => `${labels[result.kinds[i]]} ${path}`);
    const namesI18n = result.names.map((path, i) => wire(keys[result.kinds[i]], { path }));
    return { changed: result.changed, added: result.added, lose: { count: result.count, names, namesI18n } };
  } catch (error) { return { error: `복사본을 확인하지 못했어(${reasonOf(error)}). 판정이 불분명해 정리하지 않아.`, errorI18n: wire('wireWork.worktree.copy.errCleanScan', { reason: reasonOf(error) }), ...none }; }
}

/**
 * Delete only one copy directory. First verify it sits directly under the managed location (.lair-worktrees), has the expected name, is not a link,
 * and resolves to the recorded dir. Prefer managedDir recorded at creation.
 * For legacy records use the resolved parent if named managedFolder, otherwise appRoot/managedFolder. Preserve <name>-backup. Do nothing if already absent.
 */
export async function removeCopyDir(input: { dir: string; expectedName: string; managedFolder: string; appRoot: string; managedDir?: string }): Promise<'removed' | 'missing'> {
  const code = await removeCopyNative(input);
  if (code === 1) return 'missing';
  if (code === 10) throw new WireError(wire('wireWork.worktree.copy.errRemoveNotDir'), '복사본 위치가 링크이거나 폴더가 아니라 지우지 않았어.');
  if (code === 11) throw new WireError(wire('wireWork.worktree.copy.errRemoveManaged'), '기록된 관리 위치가 격리 복사본 폴더가 아니라 지우지 않았어.');
  if (code === 12) throw new WireError(wire('wireWork.worktree.copy.errRemoveLocation'), '복사본이 격리 복사본 폴더 바로 아래가 아니거나 기록과 달라 지우지 않았어.');
  if (code !== 0) throw writeIoError(code, 'rm', input.dir);
  return 'removed';
}
