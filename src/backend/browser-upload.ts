// Validate browser_upload files and prepare temporary copies.
// Accept only regular workspace files or matching chat attachments. Copy only bytes read from open files and pass only copy paths to the desktop.
// A single attachment lookup function supplies chat records without requiring the service.
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import type { Attachment } from '../shared/contracts';
import { engineText, type EngineLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { samePath, withinPath } from './path-compare';

export const BROWSER_UPLOAD_FOLDER = 'browser-upload';
/** Total upload size limit. */
export const BROWSER_UPLOAD_LIMIT = 10 * 1024 * 1024;

/** Each approval target signature uses the size and lowercase hexadecimal SHA-256 computed from copied bytes. */
export interface UploadMeta { size: number; sha256: string }
export type UploadPrepared = { files: string[]; meta: UploadMeta[] } | { error: string };
/**
 * Find matching attachment paths in this chat. real holds the path resolved by FileAccess.resolve or null on failure.
 * The caller in src/backend/browser-attachments.ts sets search scope and resolution rules.
 */
export type UploadAttachmentFinder = (paths: string[]) => Promise<Array<{ record: Attachment; real: string | null }>>;
/** Optional attachment lookup and rejection language. Default to workspace files only and Korean messages. */
export interface UploadOptions { attachments?: UploadAttachmentFinder; language?: EngineLanguage }

/** Strip path components and control characters to produce one filename. */
function copyName(name: string): string {
  const clean = name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  return clean.slice(0, 200) || 'file';
}

/** Number collisions in destDir as "name (2).ext". */
function uniqueName(name: string, taken: Set<string>): string {
  const { name: stem, ext } = parse(name);
  let candidate = name;
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem} (${n})${ext}`;
  taken.add(candidate);
  return candidate;
}

/**
 * Validate uploads and create copies in destDir. Remove the created directory on failure or signal cancellation.
 * The caller manages successful copies and deletes them for ended requests. After dispatch, src/desktop/browser/upload-copies.ts cleans up with the receiving tab.
 */
export async function prepareUploads(workFolder: string, paths: string[], destDir: string, signal?: AbortSignal, options: UploadOptions = {}): Promise<UploadPrepared> {
  let result: UploadPrepared;
  try { result = await copyUploads(workFolder, paths, destDir, signal, options); }
  catch { result = { error: '파일을 복사하지 못했어.' }; }
  if ('error' in result || signal?.aborted) {
    await rm(destDir, { recursive: true, force: true }).catch(() => undefined);
    return 'error' in result ? result : { error: '요청이 끝나 파일을 올리지 않았어.' };
  }
  return result;
}

/** Remove copies after approval denial prevents desktop resubmission. files contains paths returned by prepareCallUploads. */
export async function discardUploads(files: string[]): Promise<void> {
  await Promise.all([...new Set(files.map(file => dirname(file)))].map(folder => rm(folder, { recursive: true, force: true }).catch(() => undefined)));
}

export type BrowserPrepareJob = { abort: AbortController; done: Promise<UploadPrepared> };

/**
 * Prepare one browser_upload using files under execution.projectPath (including worktrees or isolated copies) or matching chat attachment records.
 * Validate and replace them with temporary copies under app data. Send only copy paths to the desktop.
 * If the request ended or stopped during preparation, delete copies and return refused. The caller chooses the message.
 */
export async function prepareCallUploads(input: {
  dataDir: string;
  turnId: string;
  workFolder: string;
  files: string[];
  signal: AbortSignal;
  jobs: Map<string, Set<BrowserPrepareJob>>;
  /** After preparation, 'live' continues, 'gone' means the request ended and 'stopped' indicates a stop. */
  state(): 'live' | 'gone' | 'stopped';
} & UploadOptions): Promise<UploadPrepared | { refused: 'ended' | 'stopped' }> {
  const { turnId, signal, jobs: all } = input;
  const destDir = join(input.dataDir, BROWSER_UPLOAD_FOLDER, turnId, randomUUID());
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (signal.aborted) abort.abort(); else signal.addEventListener('abort', onAbort, { once: true });
  const job = { abort, done: prepareUploads(input.workFolder, input.files, destDir, abort.signal, { attachments: input.attachments, language: input.language }) };
  const jobs = all.get(turnId) ?? new Set();
  jobs.add(job);
  all.set(turnId, jobs);
  let result: UploadPrepared;
  try { result = await job.done; }
  finally {
    signal.removeEventListener('abort', onAbort);
    jobs.delete(job);
    if (!jobs.size && all.get(turnId) === jobs) all.delete(turnId);
  }
  const state = input.state();
  if (state !== 'live') {
    if ('files' in result) await rm(destDir, { recursive: true, force: true }).catch(() => undefined);
    return { refused: state === 'stopped' ? 'stopped' : 'ended' };
  }
  return result;
}

const cancelled = { error: '요청이 끝나 파일을 올리지 않았어.' };

/**
 * Check that the handle still refers to the same workspace file to guard against parent directory swaps.
 * Node lacks directory-handle-relative opens. Even dev, ino and real path checks cannot fully rule out
 * a directory swap reversed between the checks immediately before and after opening.
 */
async function sameInsideRoot(root: string, file: string, handle: { stat(options: { bigint: true }): Promise<{ dev: bigint; ino: bigint }> }): Promise<boolean> {
  try {
    const actual = await realpath(file);
    if (!withinPath(root, actual)) return false;
    const [opened, current] = await Promise.all([handle.stat({ bigint: true }), stat(actual, { bigint: true })]);
    return opened.dev === current.dev && opened.ino === current.ino;
  } catch { return false; }
}

/** Check each component from the real workspace path to the file with lstat. Return false on any symlink. */
async function noLinkOnPath(root: string, file: string): Promise<boolean> {
  try {
    const parts = relative(root, file).split(sep).filter(Boolean);
    if (parts.length === 0 || parts[0] === '..') return false;
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if ((await lstat(current)).isSymbolicLink()) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * Match external files to this chat's attachment records. Return undefined for no match to preserve the workspace rejection.
 * Require the resolved record and requested file to share a real path. Reference attachments must also store that exact path.
 * Copied attachments require a recorded SHA-256. sameAsRecord checks size and hash against copied bytes.
 */
async function attachmentSource(given: string, file: string, real: string, find: UploadAttachmentFinder | undefined, language: EngineLanguage): Promise<{ root: string; record: Attachment } | { error: string } | undefined> {
  if (!find) return undefined;
  const found = await find([file, real]).catch(() => []);
  if (!found.length) return undefined;
  for (const { record, real: resolved } of found) {
    if (record.mode === 'copy' && !record.sha256) return { error: engineText(SERVICE_ENGINE_TEXT.uploadAttachmentNoHash, language)(given) };
    if (record.mode === 'reference' && !samePath(record.path, real)) return { error: engineText(SERVICE_ENGINE_TEXT.uploadAttachmentPath, language)(given) };
    if (!resolved) continue;
    const actual = await realpath(resolved).catch(() => undefined);
    if (actual && samePath(actual, real)) return { root: dirname(actual), record };
  }
  return { error: engineText(SERVICE_ENGINE_TEXT.uploadAttachmentUnresolved, language)(given) };
}

/** Compare copied size and SHA-256 with the attachment record. Check reference hashes only when recorded. */
function sameAsRecord(record: Attachment, meta: UploadMeta): boolean {
  if (meta.size !== record.size) return false;
  return record.mode === 'copy' ? meta.sha256 === record.sha256 : !record.sha256 || meta.sha256 === record.sha256;
}

async function copyUploads(workFolder: string, paths: string[], destDir: string, signal?: AbortSignal, options: UploadOptions = {}): Promise<UploadPrepared> {
  const language = options.language ?? 'ko';
  let workRoot: string;
  try { workRoot = await realpath(workFolder); }
  catch { return { error: '작업 폴더를 확인하지 못해 파일을 올리지 않았어.' }; }
  const taken = new Set<string>();
  const files: string[] = [];
  const meta: UploadMeta[] = [];
  let total = 0;
  let made = false;
  for (const given of paths) {
    if (signal?.aborted) return cancelled;
    const file = isAbsolute(given) ? given : resolve(workFolder, given);
    let parent: string;
    try { parent = await realpath(dirname(file)); }
    catch { return { error: `${given}: 파일을 찾을 수 없어.` }; }
    const real = join(parent, basename(file));
    const outside = { error: `${given}: 이 대화 작업 폴더 밖의 파일은 올릴 수 없어.` };
    // For external files require a chat attachment match. Use its parent as root with the same open and link checks.
    let root = workRoot;
    let record: Attachment | undefined;
    if (!withinPath(workRoot, parent)) {
      const source = await attachmentSource(given, file, real, options.attachments, language);
      if (!source) return outside;
      if ('error' in source) return source;
      root = source.root;
      record = source.record;
    }
    // Without O_NOFOLLOW (Windows), reject links via lstat before opening. All platforms share the post-open checks below.
    if (!fsConstants.O_NOFOLLOW) {
      const info = await lstat(real).catch(() => undefined);
      if (!info) return { error: `${given}: 파일을 찾을 수 없어.` };
      if (info.isSymbolicLink()) return { error: `${given}: 링크는 올릴 수 없어. 실제 파일을 줘.` };
    }
    const linkRefused = { error: `${given}: 경로 중간에 링크가 있어 올릴 수 없어. 실제 파일을 줘.` };
    if (!await noLinkOnPath(root, real)) return linkRefused;
    let handle;
    try { handle = await open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { error: code === 'ELOOP' || code === 'EMLINK' ? `${given}: 링크는 올릴 수 없어. 실제 파일을 줘.` : `${given}: 파일을 열 수 없어.` };
    }
    try {
      // Immediately verify workspace containment and handle identity against the real path. Also check the handle's target path on Linux.
      if (!await sameInsideRoot(root, real, handle)) return outside;
      if (process.platform === 'linux') {
        const target = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
        if (!target || !withinPath(root, target)) return outside;
      }
      const info = await handle.stat();
      if (!info.isFile()) return { error: `${given}: 일반 파일이 아니라서 올릴 수 없어.` };
      // A copied attachment shares its file with the backup made before an update for a short time. Its hash is checked below.
      if (info.nlink !== 1 && record?.mode !== 'copy') return { error: `${given}: 다른 이름으로도 연결된 파일(하드링크)은 올릴 수 없어.` };
      total += info.size;
      if (total > BROWSER_UPLOAD_LIMIT) return { error: '올릴 파일이 합계 10MB 를 넘어.' };
      const bytes = await handle.readFile();
      // Recheck bytes read in case the file grew after the size check.
      if (bytes.length > info.size) { total += bytes.length - info.size; if (total > BROWSER_UPLOAD_LIMIT) return { error: '올릴 파일이 합계 10MB 를 넘어.' }; }
      // Recheck file identity and containment after reading.
      if (!await sameInsideRoot(root, real, handle)) return outside;
      if (!await noLinkOnPath(root, real)) return linkRefused;
      // Compute size and hash once from the bytes read. Attachments must match their records.
      const copied = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      if (record && !sameAsRecord(record, copied)) return { error: engineText(SERVICE_ENGINE_TEXT.uploadAttachmentChanged, language)(given) };
      if (signal?.aborted) return cancelled;
      if (!made) { await mkdir(destDir, { recursive: true, mode: 0o700 }); made = true; }
      const target = join(destDir, uniqueName(copyName(basename(file)), taken));
      const out = await open(target, 'wx', 0o600);
      try { await out.writeFile(bytes); } finally { await out.close(); }
      files.push(target);
      meta.push(copied);
    } catch { return { error: `${given}: 파일을 복사하지 못했어.` }; }
    finally { await handle.close().catch(() => undefined); }
  }
  return { files, meta };
}
