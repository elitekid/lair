// Isolated copies for non-Git folders. Apply only changed and new files.
// Handle scans, copying, manifests, previews, application and cleanup here. worktrees.ts and service.ts manage records and occupancy.
// Skip links anywhere in file, folder or parent paths. Never delete original files. Report deletions in the copy only.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CopyApplyFileResult, CopyApplyItem, CopyApplyPreview, CopyChangeResult, CopyCleanPreview } from '../shared/contracts';
import { isWireText, wire, wireKo, WireError, type WireText } from '../shared/i18n/wire';
import { cleanPreviewNative, removeCopyNative, scanCopyNative, snapshotValidNative, writeIoError } from './checkpoint-native';
import { samePath } from './path-compare';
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
const PREVIEW_FILE_LIMIT = 10_000;
const PREVIEW_BYTE_LIMIT = 1024 * 1024 * 1024;
const LOSE_NAMES = 10;
const APPLY_LOG_LIMIT = 10;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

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
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const absolute = (root: string, path: string) => join(root, ...path.split('/'));
const mb = (bytes: number) => Math.ceil(bytes / 1024 / 1024).toLocaleString('en-US');
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Walk root and classify each file. Exclude file and directory links without following them and skip rule-excluded directories without descending.
 * Record separate reasons for non-regular files and files over 1 MB. If limits are supplied, stop as soon as included files exceed them and set over.
 * Copy only files and omit empty directories.
 * The native checkpoints module (scan_copy in native/checkpoints/index.pruv) scans and classifies in one pass. Build only entries and reason text here.
 */
export async function scanFolder(root: string, limits?: { files: number; bytes: number }): Promise<ScanResult> {
  const reply = await scanCopyNative({
    root, files: limits?.files ?? -1, bytes: limits?.bytes ?? -1,
    visitLimit: VISIT_LIMIT, pathLimit: PATH_LIMIT, maxFile: COPY_MAX_FILE, skip: COPY_SKIP_DIRS,
  });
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
  const result: ScanResult = { items, files, bytes, excluded };
  if (reply.over === 1) {
    const args = { limit: VISIT_LIMIT.toLocaleString('en-US') };
    return { ...result, over: `폴더 안 항목이 ${args.limit}개를 넘어 더 확인하지 않았어.`, overI18n: wire('wireWork.worktree.copy.errOverVisit', args), overPreview: wire('wireWork.worktree.copy.errTooBigVisit', args) };
  }
  if (reply.over === 2 && limits) {
    const args = { limit: limits.files.toLocaleString('en-US') };
    return { ...result, over: `복사할 파일이 ${args.limit}개를 넘어 한도(${args.limit}개)를 넘었어. 폴더를 좁혀 줘.`, overI18n: wire('wireWork.worktree.copy.errOverFiles', args), overPreview: wire('wireWork.worktree.copy.errTooBigFiles', args) };
  }
  if (reply.over === 3 && limits) {
    const args = { mb: mb(bytes), limit: mb(limits.bytes) };
    return { ...result, over: `복사할 파일이 합계 ${args.mb}MB 를 넘어 한도(${args.limit}MB)를 넘었어. 폴더를 좁혀 줘.`, overI18n: wire('wireWork.worktree.copy.errOverBytes', args), overPreview: wire('wireWork.worktree.copy.errTooBigBytes', args) };
  }
  return result;
}

/** Read one regular file in full without following links (up to max bytes). Recheck size afterward. Only app reasons carry i18n keys. Preserve raw OS errors. */
async function readPlain(path: string, max: number): Promise<{ ok: true; data: Buffer; mode: number; mtime: string } | { ok: false; reason: string; i18n?: WireText; link?: true; large?: true }> {
  try {
    const before = await lstat(path);
    if (before.isSymbolicLink()) return { ok: false, reason: '링크라서', i18n: wire('wireWork.worktree.copy.readLink'), link: true };
    const handle = await open(path, constants.O_RDONLY | NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return { ok: false, reason: '일반 파일이 아니라서', i18n: wire('wireWork.worktree.copy.readNotFile') };
      if (info.size > max) return { ok: false, reason: '커서', i18n: wire('wireWork.worktree.copy.readLarge'), large: true };
      const data = await handle.readFile();
      if (data.length > max) return { ok: false, reason: '커서', i18n: wire('wireWork.worktree.copy.readLarge'), large: true };
      return { ok: true, data, mode: info.mode & 0o777, mtime: info.mtime.toISOString() };
    } finally { await handle.close(); }
  } catch (error) { return { ok: false, reason: reasonOf(error) }; }
}

/** Check each parent of rel under root in order. Return a reason for links or non-directories and missing for absent parents and their descendants. */
async function parentState(root: string, rel: string): Promise<{ ok: true; missing?: true } | { ok: false; reason: string; reasonI18n: WireText; conflictI18n: WireText }> {
  const pieces = rel.split('/');
  let current = root;
  for (let i = 0; i < pieces.length - 1; i++) {
    current = join(current, pieces[i]);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : (() => { throw error; })());
    if (info === null) return { ok: true, missing: true };
    const path = pieces.slice(0, i + 1).join('/');
    if (info.isSymbolicLink()) return { ok: false, reason: `경로(${path})가 링크라서`, reasonI18n: wire('wireWork.worktree.copy.parentLink', { path }), conflictI18n: wire('wireWork.worktree.copy.conflictParentLink', { path }) };
    if (!info.isDirectory()) return { ok: false, reason: `경로(${path})가 폴더가 아니라서`, reasonI18n: wire('wireWork.worktree.copy.parentNotDir', { path }), conflictI18n: wire('wireWork.worktree.copy.conflictParentNotDir', { path }) };
  }
  return { ok: true };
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
  const hashes = new Map<string, { size: number; sha256: string; mtime: string }>();
  const adjusted: ScanItem[] = [];
  for (const item of scan.items) {
    if (!item.include) { adjusted.push(item); continue; }
    const read = await readPlain(absolute(source, item.path), COPY_MAX_FILE);
    if (!read.ok) {
      adjusted.push({ ...item, include: false, size: 0,
        ...(read.link ? { reason: REASON_LINK, reasonI18n: I18N_LINK } : read.large ? { reason: REASON_LARGE, reasonI18n: I18N_LARGE }
          : { reason: `복사하지 못해 뺌(${read.reason})`, reasonI18n: wire('wireWork.worktree.copy.reasonCopyFailed', read.i18n ? wireReason(new WireError(read.i18n)) : { reason: read.reason, reasonEn: read.reason }) }) });
      continue;
    }
    const target = absolute(dir, item.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, read.data, { flag: 'wx', mode: read.mode });
    hashes.set(item.path, { size: read.data.length, sha256: sha256(read.data), mtime: read.mtime });
    adjusted.push(item);
  }
  return manifestOf(id, sourceRoot, { ...scan, items: adjusted }, hashes);
}

export function manifestCounts(manifest: CopyManifest): { included: number; bytes: number; excluded: number } {
  let included = 0, bytes = 0, excluded = 0;
  for (const entry of manifest.entries) { if (entry.include) { included++; bytes += entry.size; } else excluded++; }
  return { included, bytes, excluded };
}

// ---- Apply preview ----

interface Planned { item: CopyApplyItem; sha: string; mode: number }

/** Check the original path. Changed files must match the manifest SHA and new paths must be absent. Return a reason for links or mismatches. */
async function checkOriginal(sourceRoot: string, path: string, kind: 'changed' | 'new', baselineSha: string | undefined)
  : Promise<{ ok: true; data?: Buffer; mode?: number } | { ok: false; reason: string; reasonI18n: WireText }> {
  const parents = await parentState(sourceRoot, path);
  if (!parents.ok) return { ok: false, reason: `원래 폴더의 ${parents.reason} 반영하지 않아`, reasonI18n: parents.conflictI18n };
  const target = absolute(sourceRoot, path);
  const info = parents.missing ? null : await lstat(target).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : (() => { throw error; })());
  if (kind === 'new') return info === null ? { ok: true } : { ok: false, reason: '원래 폴더에 같은 이름이 있음', reasonI18n: wire('wireWork.worktree.copy.conflictExists') };
  if (info === null) return { ok: false, reason: '원래 폴더에서 그사이 바뀜(파일이 없어졌어)', reasonI18n: wire('wireWork.worktree.copy.conflictGone') };
  if (info.isSymbolicLink()) return { ok: false, reason: '원래 폴더의 같은 경로가 링크로 바뀌어 반영하지 않아', reasonI18n: wire('wireWork.worktree.copy.conflictLinked') };
  if (info.isDirectory()) return { ok: false, reason: '원래 폴더에서 그사이 바뀜(폴더로 바뀌었어)', reasonI18n: wire('wireWork.worktree.copy.conflictNowDir') };
  const read = await readPlain(target, COPY_MAX_FILE);
  if (!read.ok || sha256(read.data) !== baselineSha) return { ok: false, reason: '원래 폴더에서 그사이 바뀜', reasonI18n: wire('wireWork.worktree.copy.conflictChanged') };
  return { ok: true, data: read.data, mode: read.mode };
}

/**
 * Rescan the copy under the same rules to identify changed, new and deleted files. Never apply previously excluded paths such as oversized files.
 * Mark changes writable only if the original matches the manifest SHA and new files only if the path is absent. Otherwise report a conflict.
 * version hashes the writable list (kind, path, copy SHA and size).
 */
export async function previewApply(sourceRoot: string | undefined, dir: string, manifest: CopyManifest): Promise<{ preview: CopyApplyPreview; planned: Map<string, Planned> }> {
  const planned = new Map<string, Planned>();
  const empty: CopyApplyPreview = { version: '', items: [], deleted: [], skipped: [], write: 0, conflicts: 0 };
  const dirInfo = await lstat(dir).catch(() => undefined);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return { preview: { ...empty, missing: true }, planned };
  // Skip the original tree without sourceRoot so cleanup can estimate losses even if the original is gone.
  const rootInfo = sourceRoot === undefined ? undefined : await lstat(sourceRoot).catch(() => undefined);
  if (sourceRoot !== undefined && (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory() || !samePath(await realpath(sourceRoot), sourceRoot))) {
    return { preview: { ...empty, error: '원래 폴더를 찾을 수 없거나 링크로 바뀌어 반영하지 않아.', errorI18n: wire('wireWork.worktree.copy.errSourceGone') }, planned };
  }
  const scan = await scanFolder(dir, { files: PREVIEW_FILE_LIMIT, bytes: PREVIEW_BYTE_LIMIT });
  if (scan.over) return { preview: { ...empty, error: `복사본이 너무 커져 반영 목록을 만들지 못했어. ${scan.over}`, ...(scan.overPreview ? { errorI18n: scan.overPreview } : {}) }, planned };
  const known = new Map(manifest.entries.map(entry => [entry.path, entry]));
  const present = new Set(scan.items.map(item => item.path));
  const items: CopyApplyItem[] = [];
  const skipped: CopyApplyPreview['skipped'] = [];
  const excludedAbove = (path: string): ManifestEntry | undefined => {
    const pieces = path.split('/');
    for (let i = 1; i < pieces.length; i++) { const above = known.get(pieces.slice(0, i).join('/')); if (above && !above.include) return above; }
    return undefined;
  };
  for (const item of scan.items) {
    const entry = known.get(item.path);
    if (!item.include) {
      // Ignore rule-excluded folders such as node_modules and prior manifest exclusions. Report only copy files that cannot be applied.
      if (item.dir || (entry && !entry.include)) continue;
      // Render fixed app reasons in both languages for the enclosing message key. Omit the key if only reason text is available.
      const inner = item.reason === undefined ? wireReason(new WireError(wire('wireWork.worktree.copy.reasonNotApplicable'))) : item.reasonI18n ? wireReason(new WireError(item.reasonI18n, item.reason)) : undefined;
      skipped.push({ path: item.path, reason: `${entry ? '바뀐' : '새'} 파일(${item.reason ?? '반영할 수 없어'})이라 반영하지 않아`,
        ...(inner ? { reasonI18n: entry ? wire('wireWork.worktree.copy.skipChanged', inner) : wire('wireWork.worktree.copy.skipNew', inner) } : {}) });
      continue;
    }
    // The copy has no .git, so a name that opens the original's .git is an ordinary folder here. Never write it back.
    // A backslash is a plain name character outside Windows, and Windows names cannot contain one.
    if (!snapshotValidNative(item.path.replaceAll('\\', '-'))) {
      const reasonI18n = wire('wireWork.deleg.item.unsafePath');
      skipped.push({ path: item.path, reason: wireKo(reasonI18n), reasonI18n });
      continue;
    }
    if (entry && !entry.include) {
      // Display original reason text for legacy manifests without keys.
      const inner = entry.reason === undefined ? wireReason(new WireError(wire('wireWork.worktree.copy.reasonExcluded'))) : entry.reasonI18n ? wireReason(new WireError(entry.reasonI18n, entry.reason)) : undefined;
      skipped.push({ path: item.path, reason: `명세에서 제외였던 경로(${entry.reason ?? '제외'})라 반영하지 않아`, ...(inner ? { reasonI18n: wire('wireWork.worktree.copy.skipExcluded', inner) } : {}) });
      continue;
    }
    const above = entry ? undefined : excludedAbove(item.path);
    if (above) {
      const inner = above.reason === undefined ? wireReason(new WireError(wire('wireWork.worktree.copy.reasonExcluded'))) : above.reasonI18n ? wireReason(new WireError(above.reasonI18n, above.reason)) : undefined;
      skipped.push({ path: item.path, reason: `명세에서 제외한 경로(${above.path}, ${above.reason ?? '제외'}) 아래라 반영하지 않아`, ...(inner ? { reasonI18n: wire('wireWork.worktree.copy.skipExcludedAbove', { ...inner, path: above.path }) } : {}) });
      continue;
    }
    const read = await readPlain(absolute(dir, item.path), COPY_MAX_FILE);
    if (!read.ok) {
      // Use keys for app reasons (links, non-regular or oversized files). Preserve original OS errors in both languages.
      const inner = read.i18n ? wireReason(new WireError(read.i18n)) : { reason: read.reason, reasonEn: read.reason };
      skipped.push({ path: item.path, reason: `복사본 파일을 읽지 못해 반영하지 않아(${read.reason})`, reasonI18n: wire('wireWork.worktree.copy.skipUnreadable', inner) });
      continue;
    }
    const sha = sha256(read.data);
    if (entry && entry.sha256 === sha) continue;
    const kind = entry ? 'changed' as const : 'new' as const;
    const checked: { ok: true } | { ok: false; reason: string; reasonI18n: WireText } = sourceRoot === undefined ? { ok: true } : await checkOriginal(sourceRoot, item.path, kind, entry?.sha256);
    const row: CopyApplyItem = { path: item.path, kind, size: read.data.length, action: checked.ok ? 'write' : 'conflict', ...(checked.ok ? {} : { reason: checked.reason, reasonI18n: checked.reasonI18n }) };
    items.push(row);
    if (checked.ok) planned.set(item.path, { item: row, sha, mode: read.mode });
  }
  const deleted = manifest.entries.filter(entry => entry.include && !present.has(entry.path)).map(entry => entry.path).sort(byCodePoint);
  const writes = items.filter(row => row.action === 'write');
  const version = createHash('sha256').update(writes.map(row => `${row.kind}\0${row.path}\0${planned.get(row.path)!.sha}\0${row.size}`).join('\n')).digest('hex');
  return { preview: { version, items, deleted, skipped, write: writes.length, conflicts: items.length - writes.length }, planned };
}

// ---- Apply changes ----

/** Localization key for the enclosing conflict message. Wrap the inner reason rendered in both languages. */
function conflictI18n(inner: WireText): WireText {
  return wire('wireWork.worktree.copy.conflictWrap', wireReason(new WireError(inner)));
}

/** A previously writable file skipped by the final pre-write check. Track separately from failures. */
class Refused extends Error {
  constructor(message: string, readonly i18n?: WireText) { super(message); }
}

/** Create parents of rel under root. Reject any existing link or file along the way. */
async function ensureParents(root: string, rel: string): Promise<void> {
  const pieces = rel.split('/');
  let current = root;
  for (let i = 0; i < pieces.length - 1; i++) {
    current = join(current, pieces[i]);
    let info = await lstat(current).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : (() => { throw error; })());
    if (info === null) {
      await mkdir(current).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      info = await lstat(current);
    }
    const path = pieces.slice(0, i + 1).join('/');
    if (info.isSymbolicLink()) throw new Refused(`부모 경로(${path})가 링크라 거절했어`, wire('wireWork.worktree.copy.refusedParentLink', { path }));
    if (!info.isDirectory()) throw new Refused(`부모 경로(${path})가 폴더가 아니라 거절했어`, wire('wireWork.worktree.copy.refusedParentNotDir', { path }));
  }
}

/**
 * Return stale if preview version expect differs. Immediately before each write recheck copy contents, original path and parents for links,
 * file/directory mismatches and SHA conditions. Before overwriting, back up to backupRoot/<timestamp>/<relative path>, then write a sibling temporary file and rename.
 * Update manifest SHA and size only for successful writes. Stop on the first I/O failure and report completed writes and backup location.
 * The caller saves the returned updated manifest. Never delete original files.
 */
export async function applyCopy(input: { sourceRoot: string; dir: string; manifest: CopyManifest; expect: string; backupRoot: string })
  : Promise<{ result: CopyChangeResult; manifest: CopyManifest; changed: boolean }> {
  const { sourceRoot, dir, backupRoot } = input;
  const manifest = structuredClone(input.manifest);
  const { preview, planned } = await previewApply(sourceRoot, dir, manifest);
  if (preview.missing) return { result: { outcome: 'blocked', message: '복사본 폴더가 없어.', messageI18n: wire('wireWork.worktree.copy.msgMissing') }, manifest, changed: false };
  if (preview.error) return { result: { outcome: 'blocked', message: preview.error, ...(preview.errorI18n ? { messageI18n: preview.errorI18n } : {}) }, manifest, changed: false };
  if (preview.version !== input.expect) return { result: { outcome: 'stale', message: '그사이 바뀌었어. 다시 열어 줘.', messageI18n: wire('wireWork.worktree.copy.msgStale') }, manifest, changed: false };
  if (!preview.write && !preview.conflicts) return { result: { outcome: 'nothing', message: '반영할 바뀐 파일이나 새 파일이 없어.', messageI18n: wire('wireWork.worktree.copy.msgNothing') }, manifest, changed: false };
  const results: CopyApplyFileResult[] = preview.items.filter(row => row.action === 'conflict').map(row => ({ path: row.path, kind: row.kind, result: 'skipped' as const, reason: `충돌(${row.reason})`, ...(row.reasonI18n ? { reasonI18n: conflictI18n(row.reasonI18n) } : {}) }));
  const known = new Map(manifest.entries.map(entry => [entry.path, entry]));
  let backupDir: string | undefined;
  let stopped: { reason: string; reasonEn: string } | undefined; let stoppedText = '';
  let written = 0;
  const writes = preview.items.filter(row => row.action === 'write');
  for (const row of writes) {
    if (stopped) { results.push({ path: row.path, kind: row.kind, result: 'skipped', reason: '앞 파일에서 실패해 멈춰 쓰지 않았어', reasonI18n: wire('wireWork.worktree.copy.refusedAfterFailure') }); continue; }
    const plan = planned.get(row.path)!;
    try {
      // Require a link-free copy path and contents identical to the preview.
      const copyParents = await parentState(dir, row.path);
      if (!copyParents.ok) throw new Refused(`복사본의 경로가 바뀌었어(${copyParents.reason})`, wire('wireWork.worktree.copy.refusedCopyPathWith', wireReason(new WireError(copyParents.reasonI18n))));
      if (copyParents.missing) throw new Refused('복사본의 경로가 바뀌었어', wire('wireWork.worktree.copy.refusedCopyPath'));
      const source = await readPlain(absolute(dir, row.path), COPY_MAX_FILE);
      if (!source.ok || sha256(source.data) !== plan.sha) throw new Refused('복사본이 그사이 바뀌었어', wire('wireWork.worktree.copy.refusedCopyChanged'));
      // Recheck the original. For changed files obtain backup contents from the same read.
      const checked = await checkOriginal(sourceRoot, row.path, row.kind, known.get(row.path)?.sha256);
      if (!checked.ok) throw new Refused(`충돌(${checked.reason})`, conflictI18n(checked.reasonI18n));
      if (row.kind === 'changed') {
        if (!backupDir) {
          await mkdir(backupRoot, { recursive: true, mode: 0o700 });
          if ((await lstat(backupRoot)).isSymbolicLink()) throw new WireError(wire('wireWork.worktree.copy.refusedBackupLink'), '백업 폴더가 링크라 쓰지 않았어.');
          backupDir = join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-'));
          await mkdir(backupDir, { mode: 0o700 });
        }
        const backup = absolute(backupDir, row.path);
        await mkdir(dirname(backup), { recursive: true });
        await writeFile(backup, checked.data!, { flag: 'wx', mode: 0o600 });
      }
      await ensureParents(sourceRoot, row.path);
      const target = absolute(sourceRoot, row.path);
      const temp = join(dirname(target), `.lair-tmp-${randomUUID().slice(0, 8)}`);
      try {
        await writeFile(temp, source.data, { flag: 'wx', mode: row.kind === 'changed' ? checked.mode ?? plan.mode : plan.mode });
        // Check once more for original changes during the temporary write.
        const again = await lstat(target).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : (() => { throw error; })());
        if (row.kind === 'new' && again !== null) throw new Refused('충돌(원래 폴더에 같은 이름이 있음)', conflictI18n(wire('wireWork.worktree.copy.conflictExists')));
        if (row.kind === 'changed') {
          if (again === null || again.isSymbolicLink() || !again.isFile()) throw new Refused('충돌(원래 폴더에서 그사이 바뀜)', conflictI18n(wire('wireWork.worktree.copy.conflictChanged')));
          const last = await readPlain(target, COPY_MAX_FILE);
          if (!last.ok || sha256(last.data) !== known.get(row.path)?.sha256) throw new Refused('충돌(원래 폴더에서 그사이 바뀜)', conflictI18n(wire('wireWork.worktree.copy.conflictChanged')));
        }
        await rename(temp, target);
      } catch (error) { await unlink(temp).catch(() => undefined); throw error; }
      written++;
      results.push({ path: row.path, kind: row.kind, result: 'written' });
      const next: ManifestEntry = { path: row.path, include: true, size: source.data.length, sha256: plan.sha, mtime: source.mtime };
      const old = known.get(row.path);
      if (old) Object.assign(old, next); else { manifest.entries.push(next); known.set(row.path, next); }
    } catch (error) {
      if (error instanceof Refused) results.push({ path: row.path, kind: row.kind, result: 'skipped', reason: error.message, ...(error.i18n ? { reasonI18n: error.i18n } : {}) });
      else {
        // Preserve raw OS errors and include keys only for app reasons (WireError).
        results.push({ path: row.path, kind: row.kind, result: 'failed', reason: reasonOf(error), ...(error instanceof WireError ? { reasonI18n: error.i18n } : {}) });
        stopped = wireReason(error); stoppedText = reasonOf(error);
      }
    }
  }
  manifest.entries.sort((a, b) => byCodePoint(a.path, b.path));
  manifest.applies = [...manifest.applies, { at: new Date().toISOString(), ...(backupDir ? { backupDir } : {}), results }].slice(-APPLY_LOG_LIMIT);
  const skippedCount = results.filter(item => item.result === 'skipped').length;
  const backupText = backupDir ? ` 덮어쓴 원래 파일은 ${backupDir} 에 백업했어.` : '';
  const deletedText = preview.deleted.length ? ` 복사본에서 지운 파일 ${preview.deleted.length}개는 원래 폴더에 그대로 뒀어.` : '';
  if (stopped) {
    const writtenList = results.filter(item => item.result === 'written').length;
    const stoppedArgs = { ...stopped, count: writtenList };
    const stoppedI18n = backupDir ? wire('wireWork.worktree.copy.msgStoppedBackup', { ...stoppedArgs, backupDir }) : wire('wireWork.worktree.copy.msgStopped', stoppedArgs);
    return { result: { outcome: writtenList ? 'partial' : 'failed', message: `중간에 실패해 멈췄어(${stoppedText}). 이미 쓴 파일 ${writtenList}개는 결과 목록에 있어.${backupText}`, messageI18n: stoppedI18n, results, ...(backupDir ? { backupDir } : {}) }, manifest, changed: true };
  }
  const deleted = preview.deleted.length;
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
