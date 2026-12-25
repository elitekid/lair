import { attachmentLocationNative, imageLocationNative, imageRemapNative, ruleContentNative, ruleIoNative, safeNameNative, savePathValidNative, writeIoError } from './checkpoint-native';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { access, link, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { Attachment, FileExport, FileInfo, FilePreview, MemoryFileItem, RuleFileView, ThumbnailSource, UnusedCleanup } from '../shared/contracts';
import { OFFICE_THUMBNAIL_EXTENSIONS, fileKind } from '../shared/file-types';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { PATH_MAX } from './input-limits';
import { redactProviderKeys } from './provider-accounts';
import { isPlainPath, pathState, pathStateSync, samePath, withinPath } from './path-compare';
import { abandonPending, assertNotSource, commitPending, openPending, parseSaveTarget, refusedBeforeWrite, SAVE_REFUSED, SAVE_VERIFY_FAILED, sameFile, saveBytes, syncDirectory } from './save-commit';
import { isToolResultFile, sensitivePath, SENSITIVE_MESSAGE } from './sensitive-paths';
import { svgCandidateHead, svgImage, SVG_LIMIT } from './svg-image';
import { officeThumbnail, zipHead } from './office-thumbnail';
import { readVideoDurationMs } from './video-duration';
import { sessionPathWithin } from './workspace';
import { wire, WireError, wireKo, wireOf, type WireText } from '../shared/i18n/wire';
import { message } from './requests/common';
import { kindOf } from '../documents/kinds';

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const TEXT_LIMIT = 2 * 1024 * 1024;
const IMAGE_LIMIT = 20 * 1024 * 1024;
/** Limit for returning image bytes with thumbnails of result files, generated images and inline reply images. */
const THUMBNAIL_BYTES_LIMIT = 12 * 1024 * 1024;
const TEXT_IMPORT_LIMIT = 1024 * 1024;
/** Text attachment names must end in .txt or .md and exclude separators, Windows-reserved characters and controls. Use .md for browser tab copies, selections and element annotations. */
const TEXT_IMPORT_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,150}\.(?:txt|md)$/u;
/** Preview browser image names allow only ASCII letters, digits, hyphens and dots, end in .png and have at most 80 characters. */
const IMAGE_IMPORT_NAME = /^(?=.{5,80}$)[A-Za-z0-9][A-Za-z0-9.-]*\.png$/;
const CHUNK_SIZE = 128 * 1024;
/** Header size read for thumbnail classification. */
const THUMBNAIL_HEADER = 4096;
/** Office extensions eligible for first-page thumbnails. */
const OFFICE_EXTENSIONS = new Set(OFFICE_THUMBNAIL_EXTENSIONS.map(ext => `.${ext}`));
/** Major or compatible ftyp brands identifying HEIF, HEIC or AVIF images. */
const IMAGE_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis']);
/** Audio-only MP4 major brands. Exclude from video. */
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);
/** Initial box types in older QuickTime files without ftyp. */
const QUICKTIME_ATOMS = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);
/** MPEG audio bitrates in kbps for MPEG-1 layers I, II and III, then MPEG-2/2.5 layer I and layers II/III. */
const MPEG_KBPS = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];
/** Flag checked by the main process when a remote device opens an external file. */
export type OutsideMark = { outside?: true };

type OpenFile = { handle: FileHandle; path: string; initial: BigIntStats; /** Opened read-only outside the workspace and registered projects. */ outside?: true };
type CreatedCopy = { directory: string; identity: BigIntStats; files: Array<{ path: string; identity: BigIntStats }> };
/** Copy tracked by unused-file cleanup under attachments/session ID/attachment ID/name. */
export interface StoredCopy { sessionId: string; attachmentId: string; name: string; path: string; size: number; modifiedAt: string }
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
/** Temporary name left by an interrupted copy (copy's temporary). Never count it as a copy. */
const COPY_TEMPORARY = /^\.import-[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\.pending$/i;
/** Does the filename inside the attachment ID directory match the app's naming pattern? */
const copyName = (name: string) => name === safeNameNative(name) && !COPY_TEMPORARY.test(name);

// Normalize Windows long paths, separators and drive letters and macOS NFC for scope checks only. Preserve the path used to open files.
const within = (root: string, path: string): boolean => withinPath(root, path);

function requireId(id: string): void {
  if (typeof id !== 'string' || !UUID.test(id)) throw new WireError(wire('wireWork.file.idInvalid'));
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function fileSize(info: BigIntStats): number {
  const size = Number(info.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new WireError(wire('wireWork.file.sizeUnknown'), '파일 크기를 정확히 확인할 수 없어.');
  return size;
}

function checkSavePath(destination: string): void {
  if (typeof destination === 'string') {
    const name = basename(destination);
    if (savePathValidNative(destination, normalize(destination), join(dirname(destination), name), name, PATH_MAX)) return;
  }
  throw new WireError(wire('wireWork.save.pathInvalid'), undefined, SAVE_REFUSED);
}

async function checkedDirectory(path: string): Promise<BigIntStats> {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || !await isPlainPath(path)) {
    throw new WireError(wire('wireWork.file.storageFolderChanged'));
  }
  return info;
}

async function ensureDirectory(path: string): Promise<BigIntStats> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return checkedDirectory(path);
}

async function openRegular(path: string): Promise<OpenFile> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new WireError(wire('wireWork.file.pathRequired'));
  const friendly = (error: NodeJS.ErrnoException): never => {
    if (error.code === 'ENOENT') throw new WireError(wire('wireWork.file.missing'));
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new WireError(wire('wireWork.file.noPermission'));
    throw error;
  };
  const initial = await lstat(path, { bigint: true }).catch(friendly);
  if (initial.isSymbolicLink()) throw new WireError(wire('wireWork.file.link'));
  const state = await pathState(path).catch(friendly);
  if (state !== 'ok') throw new WireError(wire(state === 'case' ? 'wireWork.file.caseMismatch' : 'wireWork.file.link'));
  if (!initial.isFile()) throw new WireError(wire(initial.isDirectory() ? 'wireWork.file.directory' : 'wireWork.file.notFile'));
  // Never follow or wait on the final component if replaced by a link or pipe.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(friendly);
  const file = { handle, path, initial };
  try { await verifyOpenFile(file); return file; }
  catch (error) { await handle.close(); throw error; }
}

async function verifyOpenFile(file: OpenFile): Promise<void> {
  const opened = await file.handle.stat({ bigint: true });
  const current = await lstat(file.path, { bigint: true });
  if (!opened.isFile() || !current.isFile() || current.isSymbolicLink()
    || !unchanged(file.initial, opened) || !unchanged(opened, current)
    || await pathState(file.path) !== 'ok') {
    throw new WireError(wire('wireWork.file.changedWhileChecking'));
  }
}

async function streamFile(file: OpenFile, destination?: FileHandle): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  const expected = fileSize(file.initial);
  let position = 0;
  while (true) {
    const read = await file.handle.read(buffer, 0, buffer.length, position);
    if (read.bytesRead === 0) break;
    position += read.bytesRead;
    if (position > expected) throw new WireError(wire('wireWork.attach.sizeChanged'), '읽는 동안 파일 크기가 바뀌었어. 다시 선택해 줘.');
    const bytes = buffer.subarray(0, read.bytesRead);
    hash.update(bytes);
    if (destination) {
      let offset = 0;
      while (offset < bytes.length) {
        const written = await destination.write(bytes, offset, bytes.length - offset, position - bytes.length + offset);
        if (written.bytesWritten === 0) throw new WireError(wire('wireWork.attach.writeStalled'), '첨부 사본 쓰기가 진행되지 않았어.');
        offset += written.bytesWritten;
      }
    }
  }
  if (position !== expected) throw new WireError(wire('wireWork.attach.sizeChanged'), '읽는 동안 파일 크기가 바뀌었어. 다시 선택해 줘.');
  await verifyOpenFile(file);
  return { sha256: hash.digest('hex'), size: position };
}

async function readBounded(file: OpenFile, limit: number): Promise<Buffer> {
  const size = fileSize(file.initial);
  if (size > limit) throw new WireError(wire('wireWork.preview.limitExceeded'), '미리보기 크기 한도를 넘었어.');
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const part = await file.handle.read(bytes, offset, Math.min(CHUNK_SIZE, size - offset), offset);
    if (!part.bytesRead) throw new WireError(wire('wireWork.preview.sizeChanged'), '미리보기를 읽는 동안 파일 크기가 바뀌었어.');
    offset += part.bytesRead;
  }
  await verifyOpenFile(file);
  return bytes;
}

type RuleBuild = (text: string, bytes: Buffer, first: number) => Buffer;

function ruleView(bytes: Buffer, { first, version }: { first: number; version: string }) {
  return { size: bytes.length, text: first < 0 ? undefined : bytes.toString('utf8', first), version };
}

function writtenRule(bytes: Buffer) {
  return { conflict: false, changed: true, ...ruleView(bytes, ruleContentNative(bytes)) };
}

async function ruleOperation(...args: Parameters<typeof ruleIoNative>) {
  const result = await ruleIoNative(...args);
  switch (result.code) {
    case 0: case 17: case 20: case 21: return result;
    case 3: throw new WireError(wire('wireWork.file.missing'));
    case 5: case 6: throw new WireError(wire('wireWork.file.noPermission'));
    case 10: throw new WireError(wire('wireWork.file.pathRequired'));
    case 11: throw new WireError(wire('wireWork.file.link'));
    case 12: throw new WireError(wire('wireWork.file.caseMismatch'));
    case 13: throw new WireError(wire('wireWork.file.directory'));
    case 14: throw new WireError(wire('wireWork.file.notFile'));
    case 15: throw new WireError(wire('wireWork.file.changedWhileChecking'));
    case 16: throw new WireError(wire('wireWork.file.sizeUnknown'), '파일 크기를 정확히 확인할 수 없어.');
    case 18: throw new WireError(wire('wireWork.preview.sizeChanged'), '미리보기를 읽는 동안 파일 크기가 바뀌었어.');
    case 19: throw new WireError(wire('wireWork.rules.removeNoPermission'), '이 폴더에서 지울 권한이 없어.');
    case 22: throw new WireError(wire('wireWork.rules.fileMissing'), '규칙 파일이 옮겨졌거나 없어졌어.');
    default: throw writeIoError(result.code, 'open', args[0]);
  }
}

async function readRuleBytes(path: string, version = '') {
  const result = await ruleOperation(path, 0, 0, 0, version);
  const { size, initial, code, data, first, conflict } = result;
  // Saving uses only mode and the identifiers and timestamps read by unchanged.
  return { size, initial: initial as BigIntStats, first, conflict, bytes: code === 17 ? undefined : data, view: ruleView(data, result) };
}

export async function readRuleFileAt(path: string): Promise<RuleFileView> {
  const { actual: realPath, size, code, data, version } = await ruleOperation(path, 1);
  if (code === 17) return { path, realPath, size, notice: '2 MiB를 넘는 파일은 내용을 보이지 않아.', noticeI18n: wire('wireWork.rules.tooLarge') };
  if (code === 21) return { path, realPath, size, notice: 'UTF-8 텍스트가 아니어서 내용을 보이지 않아.', noticeI18n: wire('wireWork.rules.notUtf8') };
  return { path, realPath, size, text: data.toString('utf8'), version };
}

/** Rule chunk result with problem for oversized or non-text files, otherwise text and the next byte offset. */
export type RuleChunk =
  | { realPath: string; size: number; problem: 'too-large' | 'not-text' }
  | { realPath: string; size: number; text: string; nextOffset: number; more: boolean };

/** offset and maxBytes are byte counts. The native reader aligns UTF-8 boundaries. */
export async function readRuleChunkAt(path: string, offset: number, maxBytes: number): Promise<RuleChunk> {
  const { actual: realPath, size, code, data, next: nextOffset, more } = await ruleOperation(path, 2, offset, maxBytes);
  if (code === 17) return { realPath, size, problem: 'too-large' };
  if (code === 21) return { realPath, size, problem: 'not-text' };
  return { realPath, size, text: data.toString('utf8'), nextOffset, more };
}

/** Automatic memory filenames must end in .md, contain no separators and be visible. */
export function memoryFileName(name: string): boolean {
  return typeof name === 'string' && name.length <= 255 && /\.md$/i.test(name) && !name.startsWith('.') && !/[/\\\u0000-\u001f]/.test(name);
}
/** Memory front matter type and description, unquoted and limited to 200 characters. */
function memoryHead(text: string): { type?: string; description?: string } {
  const head = text.replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!head) return {};
  const clean = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, '$2').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  let type: string | undefined;
  let description: string | undefined;
  for (const line of head[1].split(/\r?\n/)) {
    const t = line.match(/^\s*type:\s*(.+)$/);
    if (t && !type) type = clean(t[1]);
    const d = line.match(/^description:\s*(.+)$/);
    if (d && !description) description = clean(d[1]);
  }
  return { ...(type ? { type } : {}), ...(description ? { description } : {}) };
}

/** Detect PNG, JPEG, WebP or GIF MIME types from header bytes. Return nothing otherwise. */
export function imageType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  return;
}

/** Synchronously identify generated and inline reply images from the first 16 bytes of an open handle and return their MIME type. */
function headImageSync(fd: number): string | undefined {
  const head = Buffer.alloc(16);
  const count = readSync(fd, head, 0, 16, 0);
  return imageType(head.subarray(0, count));
}

/** Resolved generated_images directory in the Codex home. Return nothing if missing or link checks fail. */
export function generatedImagesRoot(home: string): string | undefined {
  try { return realpathSync(join(realpathSync(home), 'generated_images')); } catch { return undefined; }
}

/**
 * Synchronously validate an absolute generated image path resolving inside this home's real generated_images directory.
 * Return the real path only if the same O_NOFOLLOW handle shows a regular file with an image signature, at most 20 MiB.
 */
export function checkGeneratedImage(home: string, path: unknown): string | undefined {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || !isAbsolute(path)) return undefined;
  const root = generatedImagesRoot(home);
  if (!root) return undefined;
  let fd: number | undefined;
  try {
    const real = realpathSync(path);
    if (imageLocationNative(root, real) !== 0) return undefined;
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > IMAGE_LIMIT || !headImageSync(fd)) return undefined;
    return real;
  } catch { return undefined; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* Already closed. */ } } }
}

/**
 * Resolve root-owned top-level OS links such as macOS /tmp, /var and /etc. These system links are exempt from user link rejection.
 * Resolve only the first component once. Still reject links in its destination or descendants. Leave Windows and non-link paths unchanged.
 */
export function systemTopLink(abs: string): string {
  if (process.platform === 'win32' || !abs.startsWith(sep)) return abs;
  const [top, ...rest] = abs.slice(1).split(sep);
  if (!top) return abs;
  try {
    const info = lstatSync(sep + top);
    if (!info.isSymbolicLink() || info.uid !== 0) return abs;
    // Resolve one level only. Leave chained destinations unchanged for rejection because they may contain user links.
    const target = resolve(sep, readlinkSync(sep + top));
    if (realpathSync(target) !== target) return abs;
    return join(target, ...rest);
  } catch { return abs; }
}

/** Inline reply image open error. Expected refusals use code reply-image-unavailable. */
function replyImageRefused(expected = true): WireError {
  return new WireError(wire('wireWork.image.replyRefused'), '답 안 그림을 열 수 없어.', expected ? 'reply-image-unavailable' : undefined);
}

/**
 * Limit inline image paths to 4,096 characters without NUL. Try verbatim first and percent-decode once only if missing.
 * Keep the workspace as the outside boundary even if locate chooses another relative candidate. Require a link-free regular file with an image signature.
 * Flag non-raster SVG header candidates as svg. Asynchronous thumbnail and preview checks make the final determination.
 */
export function resolveReplyImage(project: string, src: unknown, dataDir?: string, locate?: (abs: string, src: string) => string): { root: string; path: string; svg?: true; outside?: true } {
  try { return resolveReplyImageExact(project, src, dataDir, locate); }
  catch (error) {
    if (!(error instanceof WireError) || error.code !== 'reply-image-unavailable' || typeof src !== 'string') throw error;
    const decoded = percentDecodedPath(src);
    if (decoded === undefined) throw error;
    return resolveReplyImageExact(project, decoded, dataDir, locate);
  }
}

/** Decode a percent-encoded path. Return undefined for malformed encoding or nothing to decode. */
export function percentDecodedPath(src: string): string | undefined {
  if (!/%[0-9a-f]{2}/i.test(src)) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(src); } catch { return undefined; }
  return decoded === src ? undefined : decoded;
}

function resolveReplyImageExact(project: string, src: unknown, dataDir?: string, locate?: (abs: string, src: string) => string): { root: string; path: string; svg?: true; outside?: true } {
  const refused = (expected = true): never => { throw replyImageRefused(expected); };
  if (typeof src !== 'string' || !src || src.length > 4096 || src.includes('\0')) return refused();
  // Reject network locations (//host/... or UNC shares) before filesystem calls to prevent Windows contacting the host.
  // Even rendering an inline reply image invokes this path.
  if (/^[\\/]{2}/.test(src)) return refused();
  let root: string;
  let abs: string;
  let fd: number | undefined;
  try {
    root = realpathSync(project);
    abs = isAbsolute(src) ? normalize(src) : resolve(project, src);
    if (locate) abs = locate(abs, src);
    // When a trusted directory uses a linked spelling such as macOS /var, rebase paths within it on the real directory.
    if (imageRemapNative(root, project, abs)) abs = join(root, relative(project, abs));
    abs = systemTopLink(abs);
    const real = realpathSync(abs);
    const location = imageLocationNative(root, real);
    if (location === 2 || pathStateSync(abs) !== 'ok') return refused();
    // Allow nonsensitive images outside the workspace. Links and real paths were checked from the filesystem root above.
    const outside = location === 1;
    if (outside && !isToolResultFile(real, dataDir) && (sensitivePath(real, { dataDir }) || sensitivePath(abs, { dataDir }))) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE);
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return refused();
    // Limit synchronous reads on this frequent path to the first 16 bytes.
    const head = Buffer.alloc(16);
    const count = readSync(fd, head, 0, 16, 0);
    if (!imageType(head.subarray(0, count))) {
      if (info.size <= SVG_LIMIT && !isToolResultFile(real, dataDir) && svgCandidateHead(head.subarray(0, count))) return { root, path: real, svg: true, ...(outside ? { outside: true as const } : {}) };
      return refused();
    }
    if (info.size > IMAGE_LIMIT) throw new WireError(wire('wireWork.fileNote.imageTooBig'), '20 MiB를 넘는 이미지는 열 수 없어.');
    return { root, path: real, ...(outside ? { outside: true as const } : {}) };
  } catch (error) {
    // Propagate explicit refusals. Only missing files count as expected read refusals. Keep other read errors as app errors without a code.
    if (error instanceof WireError) throw error;
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === 'ENOENT' || errno === 'ENOTDIR') return refused();
    return refused(false);
  } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* Already closed. */ } } }
}

/** MPEG audio frame length at offset at, or zero for invalid version, layer, bitrate, sample rate or emphasis. */
function mpegFrame(bytes: Buffer, at: number): number {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) return 0;
  const version = (bytes[at + 1] >> 3) & 3; // 0 = 2.5, 1 = reserved, 2 = 2, 3 = 1
  const layer = (bytes[at + 1] >> 1) & 3; // 1: III, 2: II, 3: I
  const rate = bytes[at + 2] >> 4;
  const sample = (bytes[at + 2] >> 2) & 3;
  if (version === 1 || layer === 0 || rate === 0 || rate === 15 || sample === 3 || (bytes[at + 3] & 3) === 2) return 0;
  const bits = MPEG_KBPS[version === 3 ? 3 - layer : layer === 3 ? 3 : 4][rate] * 1000;
  const hz = [44100, 48000, 32000][sample] >> (version === 3 ? 0 : version === 2 ? 1 : 2);
  const padding = (bytes[at + 2] >> 1) & 1;
  if (layer === 3) return (Math.floor(12 * bits / hz) + padding) * 4;
  return Math.floor((layer === 1 && version !== 3 ? 72 : 144) * bits / hz) + padding;
}

/**
 * Detect audio by signature, including ID3, MPEG audio frames, ADTS AAC, WAVE, FLAC
 * and Ogg containing only Vorbis, Opus or FLAC. For headerless frames, validate the next frame too if within the bytes read.
 */
function audioHeader(bytes: Buffer): boolean {
  const tag = bytes.toString('latin1', 0, 4);
  if (bytes.length >= 10 && tag.startsWith('ID3') && bytes[3] >= 2 && bytes[3] <= 4 && bytes.subarray(6, 10).every(byte => byte < 0x80)) return true;
  if (tag === 'fLaC' || (tag === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE')) return true;
  if (tag === 'OggS') {
    // All beginning-of-stream pages come first. Reject audio classification if any stream contains video such as Theora.
    let audio = false;
    for (let at = 0; at + 27 <= bytes.length && bytes.toString('latin1', at, at + 4) === 'OggS' && (bytes[at + 5] & 2);) {
      const body = at + 27 + bytes[at + 26];
      if (body + 8 > bytes.length) break;
      const packet = bytes.toString('latin1', body, body + 8);
      if (packet.slice(1, 7) === 'theora' || packet.startsWith('BBCD')) return false;
      if (packet.slice(1, 7) === 'vorbis' || packet === 'OpusHead' || packet.slice(1, 5) === 'FLAC') audio = true;
      let length = 0;
      for (let i = 0; i < bytes[at + 26]; i++) length += bytes[at + 27 + i];
      at = body + length;
    }
    return audio;
  }
  // The UTF-16 FF FE prefix overlaps an MPEG layer I header.
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] === 0xfe) return false;
  const frame = mpegFrame(bytes, 0);
  if (frame) return frame + 4 > bytes.length || mpegFrame(bytes, frame) > 0;
  if (bytes.length < 7 || (bytes[1] & 0xf6) !== 0xf0 || ((bytes[2] >> 2) & 0xf) > 12) return false;
  const adts = ((bytes[3] & 3) << 11) | (bytes[4] << 3) | (bytes[5] >> 5);
  if (adts < 7) return false;
  return adts + 2 > bytes.length || (bytes[adts] === 0xff && (bytes[adts + 1] & 0xf6) === 0xf0);
}

/**
 * Detect thumbnail and playback type from the header. Return null for text disguised by an image extension.
 * Use total file size to validate legacy QuickTime box sizes. Consult the filename only to identify
 * audio in video containers (m4a and weba).
 */
function thumbnailMedia(bytes: Buffer, total: number, name: string): ThumbnailSource['media'] {
  const media = headerMedia(bytes, total);
  // Office files with ZIP headers and docx, xlsx or pptx extensions qualify for first-page thumbnails.
  if (media === null && zipHead(bytes) && OFFICE_EXTENSIONS.has(extname(name).toLowerCase())) return 'document';
  return media === 'video' && fileKind(name) === 'audio' ? 'audio' : media;
}

function headerMedia(bytes: Buffer, total: number): ThumbnailSource['media'] {
  if (imageType(bytes)) return 'image';
  if (audioHeader(bytes)) return 'audio';
  const head = bytes.length >= 4 ? bytes.readUInt32BE(0) : -1;
  // Since text may also start with 'BM', check the following BMP information header size (12–124).
  if (bytes.length >= 18 && bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.readUInt32LE(14) >= 12 && bytes.readUInt32LE(14) <= 124) return 'image';
  // TIFF(II*\0, MM\0*), ICO(00 00 01 00)
  if (head === 0x49492a00 || head === 0x4d4d002a || head === 0x00000100) return 'image';
  if (bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp') {
    // Inspect ISO-BMFF major brand (8–12) and compatible brands (four bytes each from 16) only within the box and bytes read.
    if (head < 16) return null;
    const end = Math.min(head, bytes.length);
    const major = bytes.toString('latin1', 8, 12);
    const brands = [major];
    for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(bytes.toString('latin1', offset, offset + 4));
    if (brands.some(brand => IMAGE_BRANDS.has(brand))) return 'image';
    return AUDIO_BRANDS.has(major) ? 'audio' : 'video';
  }
  // Accept legacy QuickTime only for initial size 0 (through EOF), 1 (64-bit size follows) or larger than the header and within the file.
  if (bytes.length >= 8 && QUICKTIME_ATOMS.has(bytes.toString('latin1', 4, 8))
    && (head === 0 || head === 1 || (head >= 8 && head <= total))) return 'video';
  // WebM·MKV(EBML), AVI
  if (head === 0x1a45dfa3) return 'video';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'AVI ') return 'video';
  if (bytes.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  // SVG is text. Require '<' after leading whitespace and the presence of '<svg' for image classification.
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (text.startsWith('<') && text.toLowerCase().includes('<svg')) return 'image';
  return null;
}

/** Per-file unused copy cleanup failure. Include wire keys only when supplied. Otherwise send original text once to limit remote payloads and avoid duplicate notice headings. */
export function unusedFailure(name: string, error: unknown): UnusedCleanup['failed'][number] {
  const i18n = wireOf(error);
  return i18n ? { name, reason: wireKo(i18n), reasonI18n: i18n } : { name, reason: message(error) };
}

export class FileAccess {
  private readonly directory: string;
  private readonly directoryIdentity: BigIntStats;
  /** App data directory for sensitive location checks (engine-homes, secrets and remote). Temporary storage is supplied separately. */
  private readonly dataDir: string;
  /** Where the copy of an archived conversation is stored. Undefined for every other one. Rejects with the reason when its folder is missing. */
  packedCopy?: (sessionId: string, attachmentId: string, name: string) => Promise<string> | undefined;

  constructor(directory: string, dataDir?: string) {
    if (!isAbsolute(directory)) throw new WireError(wire('wireWork.file.storageAbsolutePathRequired'), '첨부 저장소의 전체 경로가 필요해.');
    this.directory = realpathSync(directory);
    this.dataDir = dataDir ?? this.directory;
    this.directoryIdentity = statSync(this.directory, { bigint: true });
    if (!this.directoryIdentity.isDirectory()) throw new WireError(wire('wireWork.file.storageNotDirectory'), '첨부 저장소가 폴더가 아니야.');
  }

  /** Where this conversation's copied attachments are stored. */
  attachmentFolder(sessionId: string): string {
    return join(this.directory, 'attachments', sessionId);
  }

  private async checkStorage(): Promise<void> {
    if (!sameFile(await checkedDirectory(this.directory), this.directoryIdentity)) {
      throw new WireError(wire('wireWork.file.storageMoved'));
    }
  }

  /** Preserve a browser extension copy's original format only when header bytes match it. */
  async importImage(root: string, sessionId: string, value: unknown, name?: unknown): Promise<Attachment> {
    requireId(sessionId);
    sessionPathWithin(root, root);
    const mime = value instanceof Uint8Array && value.byteLength <= IMAGE_LIMIT
      ? imageType(Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, 16))) : undefined;
    const shared = mime && name === `browser-share.${mime.slice(6)}`;
    if (!(value instanceof Uint8Array) || (!shared && mime !== 'image/png')) {
      throw new WireError(wire('wireWork.paste.imageInvalid'), '붙여넣을 PNG 이미지를 확인해 줘. 20 MiB를 넘으면 파일로 첨부해 줘.');
    }
    if (!shared && name !== undefined && (typeof name !== 'string' || !IMAGE_IMPORT_NAME.test(name))) throw new WireError(wire('wireWork.paste.imageName'), '이미지 파일 이름을 확인해 줘.');
    return this.importBytes(sessionId, value, name ?? `clipboard-${new Date().toISOString().replace(/[:.]/g, '-')}.png`, 'image');
  }

  /** Attach UI-generated text (terminal output) as a text file copy. */
  async importText(root: string, sessionId: string, name: unknown, text: unknown): Promise<Attachment> {
    requireId(sessionId);
    sessionPathWithin(root, root);
    if (typeof text !== 'string' || !text.length || text.length > TEXT_IMPORT_LIMIT) throw new WireError(wire('wireWork.paste.textInvalid'), '붙일 글을 확인해 줘. 1 MiB까지 붙일 수 있어.');
    if (typeof name !== 'string' || !TEXT_IMPORT_NAME.test(name)) throw new WireError(wire('wireWork.paste.textName'), '붙일 글의 파일 이름을 확인해 줘.');
    return this.importBytes(sessionId, new Uint8Array(Buffer.from(text, 'utf8')), name, 'text');
  }

  /** Create a copy attachment from artifact version bytes. Limit to 20 MiB and change the name only for safety. */
  async importVersionCopy(root: string, sessionId: string, name: string, bytes: Uint8Array): Promise<Attachment> {
    requireId(sessionId);
    sessionPathWithin(root, root);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > IMAGE_LIMIT) throw new WireError(wire('wireWork.paste.versionTooBig'), '버전 사본은 20 MiB까지 첨부할 수 있어.');
    return this.importBytes(sessionId, bytes, safeNameNative(redactProviderKeys(name)), 'version');
  }

  /** Read up to 20 MiB of generated image data only from link-free regular files with image signatures inside the trusted root. */
  async readImageFile(root: string, path: string): Promise<{ name: string; bytes: Buffer }> {
    // Keep generated images inside the root. Only previews may open external files.
    if (typeof path !== 'string' || !within(root, path)) throw new WireError(wire('wireWork.file.outsideRoot'));
    const file = await this.openTarget(root, null, { path });
    try {
      const bytes = await readBounded(file, IMAGE_LIMIT);
      if (!imageType(bytes.subarray(0, 16))) throw new WireError(wire('wireWork.image.notImage'), '그림 파일이 아니야.');
      return { name: basename(file.path), bytes };
    } finally { await file.handle.close(); }
  }

  /** Write in-memory bytes to a temporary file and copy from the same handle to avoid reopening a different file. */
  private async importBytes(sessionId: string, value: Uint8Array, name: string, kind: 'image' | 'text' | 'version'): Promise<Attachment> {
    await this.checkStorage();
    const temporary = join(this.directory, `.clipboard-${randomUUID()}.pending`);
    const handle = await open(temporary, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    const identity = await handle.stat({ bigint: true });
    const created: CreatedCopy[] = [];
    try {
      await this.checkStorage();
      await verifyOpenFile({ handle, path: temporary, initial: identity });
      await handle.writeFile(value);
      const source = { handle, path: temporary, initial: await handle.stat({ bigint: true }) };
      await verifyOpenFile(source);
      const copied = await this.copy(sessionId, randomUUID(), name, source, created);
      if (copied.sha256 !== createHash('sha256').update(value).digest('hex')) {
        const changed = kind === 'image' ? 'wireWork.paste.changedImage' : kind === 'text' ? 'wireWork.paste.changedText' : 'wireWork.paste.changedVersion';
        throw new WireError(wire(changed), `${kind === 'image' ? '붙여넣은 이미지' : kind === 'text' ? '붙인 글' : '버전 사본'}의 내용이 보관 중 바뀌었어.`);
      }
      return copied;
    } catch (error) {
      for (const copy of created.reverse()) await this.cleanup(copy);
      throw error;
    } finally {
      await handle.close();
      try {
        await this.checkStorage();
        const current = await lstat(temporary, { bigint: true });
        if (current.isFile() && sameFile(identity, current)) await unlink(temporary);
      } catch { /* Never expand deletion scope if this temporary file moves. */ }
    }
  }

  /** Only the backend supplies names (board-<index>.png for board cards). Default to the filename. */
  async import(root: string, sessionId: string, paths: string[], names?: readonly string[]): Promise<Attachment[]> {
    requireId(sessionId);
    sessionPathWithin(root, root);
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > ATTACHMENTS_PER_REQUEST) throw new WireError(wire('wireWork.attach.countRange', { count: ATTACHMENTS_PER_REQUEST }), `파일은 한 번에 1개부터 ${ATTACHMENTS_PER_REQUEST}개까지 선택해 줘.`);
    const attachments: Attachment[] = [];
    const created: CreatedCopy[] = [];
    try {
      for (const [index, path] of paths.entries()) {
        sessionPathWithin(root, root);
        const source = await openRegular(path);
        try {
          const id = randomUUID();
          // Redact secrets in names before truncating to 180 bytes.
          const name = safeNameNative(redactProviderKeys(names?.[index] ?? path));
          // Read only header duration for mp4, mov and m4v. Omit the field without throwing on failure.
          const durationMs = await readVideoDurationMs(source.handle, source.path, fileSize(source.initial));
          const duration = durationMs === undefined ? {} : { durationMs };
          if (within(root, source.path)) {
            await verifyOpenFile(source);
            attachments.push({ id, name, path: source.path, mode: 'reference', size: fileSize(source.initial),
              createdAt: new Date().toISOString(), ...duration });
          } else {
            attachments.push({ ...await this.copy(sessionId, id, name, source, created), ...duration });
          }
        } finally { await source.handle.close(); }
      }
      sessionPathWithin(root, root);
      return attachments;
    } catch (error) {
      // Remove only incomplete copies from this call. Preserve earlier attachments and the storage directory.
      for (const copy of created.reverse()) await this.cleanup(copy);
      throw error;
    }
  }

  /**
   * Import legacy app attachments by reading only regular files in the selected directory. Even inside the workspace,
   * copy them into session storage instead of retaining references. Return reasons for open failures. On storage failure remove this batch's copies and throw.
   * discard removes these copies if saving the conversation fails.
   */
  async importLairCopies(sessionId: string, folder: string, sources: Array<{ path: string; name: string; createdAt: string }>)
    : Promise<{ results: Array<Attachment | string>; discard: () => Promise<void> }> {
    requireId(sessionId);
    const created: CreatedCopy[] = [];
    const results: Array<Attachment | string> = [];
    try {
      for (const source of sources) {
        let file: OpenFile;
        try {
          if (!within(folder, source.path) || dirname(source.path) !== folder) throw new Error('고른 폴더 밖의 파일');
          file = await openRegular(source.path);
        } catch { results.push('읽지 못함'); continue; }
        try {
          const copied = await this.copy(sessionId, randomUUID(), safeNameNative(redactProviderKeys(source.name)), file, created);
          results.push({ ...copied, createdAt: source.createdAt });
        } finally { await file.handle.close(); }
      }
    } catch (error) {
      for (const copy of created.reverse()) await this.cleanup(copy);
      throw error;
    }
    return { results, discard: async () => { for (const copy of [...created].reverse()) await this.cleanup(copy); } };
  }

  /**
   * Branch attachments into the new conversation's ownership. Open stored copies (mode copy) with the original validation
   * and store them under new IDs. Preserve reference paths (mode reference). Report reasons for inaccessible copies rather than silently omitting them.
   * discard removes these copies if saving the new conversation fails.
   */
  async duplicateCopies(root: string, fromSessionId: string, toSessionId: string, attachments: Attachment[])
    : Promise<{ results: Array<Attachment | string>; discard: () => Promise<void> }> {
    requireId(fromSessionId);
    requireId(toSessionId);
    const created: CreatedCopy[] = [];
    const results: Array<Attachment | string> = [];
    const duplicate = async (attachment: Attachment): Promise<Attachment | string> => {
      if (attachment.mode === 'reference') { const { uploadId: _upload, ...plain } = attachment; return { ...plain, id: randomUUID() }; }
      let file: OpenFile;
      try { file = await this.openAttachment(root, fromSessionId, attachment); }
      catch (error) { if (wireOf(error)?.key === 'wireWork.file.storageMoved') throw error; return '읽지 못함'; }
      try {
        const copied = await this.copy(toSessionId, randomUUID(), safeNameNative(redactProviderKeys(attachment.name)), file, created);
        // Preserve video grouping metadata (scene) in branch and rewind copies.
        return { ...copied, createdAt: attachment.createdAt, ...(attachment.scene ? { scene: attachment.scene } : {}), ...(attachment.origin ? { origin: attachment.origin } : {}) };
      } finally { await file.handle.close(); }
    };
    try {
      for (let start = 0; start < attachments.length; start += 4) {
        // Propagate errors in input order after the batch finishes to prevent late copies during cleanup.
        const batch = await Promise.allSettled(attachments.slice(start, start + 4).map(duplicate));
        for (const result of batch) {
          if (result.status === 'rejected') throw result.reason;
          results.push(result.value);
        }
      }
    } catch (error) {
      for (const copy of created.reverse()) await this.cleanup(copy);
      throw error;
    }
    return { results, discard: async () => { for (const copy of [...created].reverse()) await this.cleanup(copy); } };
  }

  private async copy(sessionId: string, id: string, name: string, source: OpenFile, created: CreatedCopy[]): Promise<Attachment> {
    await this.checkStorage();
    const attachmentRoot = join(this.directory, 'attachments');
    await ensureDirectory(attachmentRoot);
    const sessionRoot = join(attachmentRoot, sessionId);
    await ensureDirectory(sessionRoot);
    const directory = join(sessionRoot, id);
    // Never reuse an existing directory even with a new random ID.
    await mkdir(directory, { mode: 0o700 });
    const identity = await checkedDirectory(directory);
    const owned: CreatedCopy = { directory, identity, files: [] };
    created.push(owned);
    const destination = join(directory, name);
    const temporary = join(directory, `.import-${randomUUID()}.pending`);
    const output = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    const outputIdentity = await output.stat({ bigint: true });
    owned.files.push({ path: temporary, identity: outputIdentity });
    let copied: { sha256: string; size: number };
    try {
      if (!outputIdentity.isFile()) throw new WireError(wire('wireWork.attach.copyNotFile'), '첨부 사본이 일반 파일이 아니야.');
      await this.checkStorage();
      if (!sameFile(await checkedDirectory(directory), identity) || !await isPlainPath(temporary)
        || !sameFile(await lstat(temporary, { bigint: true }), outputIdentity)) {
        throw new WireError(wire('wireWork.attach.storageMovedBeforeOpen'), '첨부 사본을 열기 전에 보관 경로가 바뀌었어.');
      }
      copied = await streamFile(source, output);
      await output.sync();
      if (!sameFile(await checkedDirectory(directory), identity)) throw new WireError(wire('wireWork.attach.storageMovedWhileCopy'), '첨부 보관 위치가 복사 중 바뀌었어.');
      const current = await lstat(temporary, { bigint: true });
      if (!current.isFile() || !sameFile(current, outputIdentity)) throw new WireError(wire('wireWork.attach.copyPathChanged'), '첨부 사본의 경로가 바뀌었어.');
    } finally { await output.close(); }
    await this.checkStorage();
    if (!sameFile(await checkedDirectory(directory), identity)) throw new WireError(wire('wireWork.attach.storagePathChanged'), '첨부 보관 경로가 바뀌었어.');
    // Create exclusively to avoid overwriting a file created concurrently under the same name.
    await link(temporary, destination);
    owned.files.push({ path: destination, identity: outputIdentity });
    await unlink(temporary);
    await syncDirectory(directory);
    await syncDirectory(sessionRoot);
    await syncDirectory(attachmentRoot);
    await syncDirectory(this.directory);
    return { id, name, path: destination, mode: 'copy', size: copied.size, sha256: copied.sha256,
      createdAt: new Date().toISOString() };
  }

  /**
   * Hard-link a multi-send staging copy (source) into this store for sessionId.
   * Share one file with separate attachment records per session. Return null for unsupported volumes or filesystems so copyStaged can copy the bytes.
   * Copies only read the source and may overlap other destinations. On failure remove only this directory.
   */
  async linkStaged(sessionId: string, source: Attachment): Promise<Attachment | null> {
    requireId(sessionId);
    if (source.mode !== 'copy' || typeof source.sha256 !== 'string' || !isAbsolute(source.path) || !Number.isSafeInteger(source.size) || source.size < 0) {
      throw new WireError(wire('wireWork.file.copyRecordInvalid'));
    }
    await this.checkStorage();
    const attachmentRoot = join(this.directory, 'attachments');
    await ensureDirectory(attachmentRoot);
    const sessionRoot = join(attachmentRoot, sessionId);
    await ensureDirectory(sessionRoot);
    const id = randomUUID();
    const directory = join(sessionRoot, id);
    // Never reuse an existing directory even with a new random ID.
    await mkdir(directory, { mode: 0o700 });
    const identity = await checkedDirectory(directory);
    const owned: CreatedCopy = { directory, identity, files: [] };
    const name = safeNameNative(redactProviderKeys(source.name));
    const destination = join(directory, name);
    try {
      const original = await lstat(source.path, { bigint: true });
      if (!original.isFile() || original.isSymbolicLink() || fileSize(original) !== source.size) throw new WireError(wire('wireWork.file.copyChanged'));
      await this.checkStorage();
      if (!sameFile(await checkedDirectory(directory), identity)) throw new WireError(wire('wireWork.attach.storagePathChanged'), '첨부 보관 경로가 바뀌었어.');
      await link(source.path, destination);
      owned.files.push({ path: destination, identity: original });
      await syncDirectory(directory);
      await syncDirectory(sessionRoot);
      await syncDirectory(attachmentRoot);
      await syncDirectory(this.directory);
      return { id, name, path: destination, mode: 'copy', size: source.size, sha256: source.sha256, createdAt: new Date().toISOString() };
    } catch (error) {
      await this.cleanup(owned);
      // Fall back to copying only this destination across volumes or on filesystems without hard links.
      if (['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    }
  }

  /** Copy files when linkStaged returns null. Read-only source access permits concurrent sends and copies to other destinations. */
  async copyStaged(sessionId: string, source: Attachment): Promise<Attachment> {
    requireId(sessionId);
    const name = safeNameNative(redactProviderKeys(source.name));
    const file = await openRegular(source.path);
    const created: CreatedCopy[] = [];
    try { return await this.copy(sessionId, randomUUID(), name, file, created); }
    catch (copyError) { for (const copy of created.reverse()) await this.cleanup(copy); throw copyError; }
    finally { await file.handle.close(); }
  }

  private async cleanup(copy: CreatedCopy): Promise<void> {
    try {
      await this.checkStorage();
      if (!sameFile(await checkedDirectory(copy.directory), copy.identity)) return;
      for (const file of copy.files) {
        try {
          const current = await lstat(file.path, { bigint: true });
          if (current.isFile() && sameFile(current, file.identity)) await unlink(file.path);
        } catch { /* Never follow vanished or changed paths for deletion. */ }
      }
      await rmdir(copy.directory);
    } catch { /* Never expand deletion scope after cleanup failure or path replacement. */ }
  }

  /**
   * Find stored copies that skip does not select.
   * Count only attachment ID directories containing exactly one matching regular file. Skip ambiguous temporary files, multiple files and links.
   */
  async scanCopies(skip: (sessionId: string, attachmentId: string) => boolean): Promise<StoredCopy[]> {
    await this.checkStorage();
    const root = join(this.directory, 'attachments');
    try { await checkedDirectory(root); }
    catch (error) { if (missing(error)) return []; throw error; }
    const found: StoredCopy[] = [];
    for (const session of await readdir(root, { withFileTypes: true })) {
      if (!session.isDirectory() || !UUID.test(session.name)) continue;
      const entries = await readdir(join(root, session.name), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID.test(entry.name) || skip(session.name, entry.name)) continue;
        const copy = await this.soleCopy(session.name, entry.name).catch(() => null);
        if (copy) found.push(copy);
      }
    }
    return found;
  }

  /** Return the sole matching regular file in the attachment ID directory, null for unexpected layouts or throw ENOENT for missing directories. */
  private async soleCopy(sessionId: string, attachmentId: string): Promise<StoredCopy | null> {
    const sessionDirectory = join(this.directory, 'attachments', sessionId);
    const directory = join(sessionDirectory, attachmentId);
    await checkedDirectory(sessionDirectory);
    await checkedDirectory(directory);
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isFile() || !copyName(entries[0].name)) return null;
    const path = join(directory, entries[0].name);
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) return null;
    return { sessionId, attachmentId, name: entries[0].name, path, size: fileSize(info), modifiedAt: new Date(Number(info.mtimeMs)).toISOString() };
  }

  /**
   * Build an attachment record on demand to open an untracked copy.
   * Compute verification data from current contents. Opening and previewing revalidate this record like any stored copy.
   */
  async describeCopy(sessionId: string, attachmentId: string): Promise<Attachment> {
    requireId(sessionId);
    requireId(attachmentId);
    await this.checkStorage();
    const copy = await this.soleCopy(sessionId, attachmentId).catch(error => {
      if (missing(error)) throw new WireError(wire('wireWork.unused.copyGone'), '사본이 이미 없어. 목록을 새로 고쳐 줘.');
      throw error;
    });
    if (!copy) throw new WireError(wire('wireWork.unused.copyShape'), '사본 폴더의 모양이 달라 열지 않았어.');
    const file = await openRegular(copy.path);
    try {
      const { sha256, size } = await streamFile(file);
      return { id: attachmentId, name: copy.name, path: copy.path, mode: 'copy', size, sha256, createdAt: copy.modifiedAt };
    } finally { await file.handle.close(); }
  }

  /**
   * Delete one unused copy by removing only the single regular file under attachments/session ID/attachment ID
   * and its empty attachment directory. With dropSession also remove the session directory if empty. Require a matching filename when name is supplied.
   * Return 'missing' if already absent. Throw the reason without deleting unexpected layouts.
   */
  async removeCopy(sessionId: string, attachmentId: string, name: string | null, dropSession: boolean): Promise<'removed' | 'missing'> {
    requireId(sessionId);
    requireId(attachmentId);
    await this.checkStorage();
    const root = join(this.directory, 'attachments');
    const sessionDirectory = join(root, sessionId);
    const directory = join(sessionDirectory, attachmentId);
    let identity: BigIntStats;
    try {
      await checkedDirectory(root);
      await checkedDirectory(sessionDirectory);
      identity = await checkedDirectory(directory);
    } catch (error) {
      if (missing(error)) return 'missing';
      throw error;
    }
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.length > 1) throw new WireError(wire('wireWork.unused.extraFiles'));
    if (entries.length === 1) {
      const entry = entries[0];
      if (!entry.isFile() || !copyName(entry.name)) throw new WireError(wire('wireWork.unused.folderShape'));
      if (name !== null && entry.name !== name) throw new WireError(wire('wireWork.unused.nameMismatch'));
      const path = join(directory, entry.name);
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) throw new WireError(wire('wireWork.unused.notFile'));
      // Recheck storage and directory identity immediately before deletion.
      await this.checkStorage();
      if (!sameFile(await checkedDirectory(directory), identity)) throw new WireError(wire('wireWork.unused.folderMoved'));
      await unlink(path);
    }
    await rmdir(directory);
    await syncDirectory(sessionDirectory);
    if (dropSession) {
      try { await rmdir(sessionDirectory); await syncDirectory(root); }
      catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error; }
    }
    return entries.length === 1 ? 'removed' : 'missing';
  }

  /** Only previews and info views set view. Engine intake and delivery checks still reject references outside the workspace. */
  private async openAttachment(root: string, sessionId: string, attachment: Attachment, checkCopyContent = true, view = false): Promise<OpenFile> {
    requireId(sessionId);
    requireId(attachment.id);
    sessionPathWithin(root, root);
    if (typeof attachment.name !== 'string' || typeof attachment.path !== 'string'
      || !Number.isSafeInteger(attachment.size) || attachment.size < 0) throw new WireError(wire('wireWork.file.recordInvalid'));
    let outside = false;
    if (attachment.mode === 'reference') {
      // Open external references read-only. Block sensitive locations both inside and outside the workspace.
      const location = attachmentLocationNative(root, attachment.path);
      if (location === 2) throw new WireError(wire('wireWork.file.pathRequired'));
      outside = location === 1;
      if (!view && outside) throw new WireError(wire('wireWork.file.outsideRoot'));
      this.guardSensitive(root, attachment.path, outside);
    } else if (attachment.mode === 'copy') {
      await this.checkStorage();
      // Stored paths are absolute at creation. Check only the last four components (attachments/session/attachment/name) so relocated backups work.
      const tail = attachment.path.split(/[\\/]/).slice(-4);
      if (attachment.name !== safeNameNative(attachment.name)
        || tail.join('/') !== ['attachments', sessionId, attachment.id, attachment.name].join('/')
        || typeof attachment.sha256 !== 'string' || !/^[a-f\d]{64}$/.test(attachment.sha256)) {
        throw new WireError(wire('wireWork.file.copyRecordInvalid'));
      }
    } else throw new WireError(wire('wireWork.file.storageModeUnknown'));
    // Open stored copies relative to the current data directory. Recheck contents with SHA-256 below.
    // A packed copy is named by its hash. Name and type still come from the attachment record.
    const packed = attachment.mode === 'copy' ? this.packedCopy?.(sessionId, attachment.id, attachment.name) : undefined;
    const file = await openRegular(packed ? await packed : attachment.mode === 'copy'
      ? join(this.directory, 'attachments', sessionId, attachment.id, attachment.name) : attachment.path);
    if (outside) file.outside = true;
    try {
      if (attachment.mode === 'copy') {
        if (checkCopyContent && (fileSize(file.initial) !== attachment.size || (await streamFile(file)).sha256 !== attachment.sha256)) {
          throw new WireError(wire('wireWork.file.copyChanged'));
        }
        await this.checkStorage();
      }
      sessionPathWithin(root, root);
      return file;
    } catch (error) { await file.handle.close(); throw error; }
  }

  /** Evaluate each result and cancellation immediately in original order. Cancellation during later cleanup must not override earlier errors. */
  async verifyForSend(root: string, sessionId: string, files: readonly Attachment[], refuseIfCancelled: () => void): Promise<void> {
    const limit = 4;
    for (let i = 0; i < files.length; i += limit) {
      const batch = files.slice(i, i + limit);
      const checks = batch.map(file => this.resolve(root, sessionId, file));
      // Attach handlers immediately even for checks that fail before their turn.
      const settled = Promise.allSettled(checks);
      try {
        for (const check of checks) {
          await check;
          refuseIfCancelled();
        }
      } catch (error) {
        await settled;
        throw error;
      }
    }
  }

  /** Verify large copies without loading entire contents into memory. */
  async resolve(root: string, sessionId: string, attachment: Attachment): Promise<string> {
    const file = await this.openAttachment(root, sessionId, attachment);
    try { await verifyOpenFile(file); return file.path; }
    finally { await file.handle.close(); }
  }

  /**
   * Only for intake preparation and pre-delivery checks. Verify actual size and full SHA-256 without changing attachment records.
   * Fingerprint safely opened regular files for both references and copies. Reject canonical entries with sha256: null.
   */
  async verifyReceiptAttachment(root: string, sessionId: string, attachment: Attachment,
    expected?: { sha256?: string | null; size?: number }): Promise<{ sha256: string; size: number }> {
    const file = await this.openAttachment(root, sessionId, attachment);
    try {
      await verifyOpenFile(file);
      const size = fileSize(file.initial);
      if (expected?.size !== undefined && expected.size !== size) {
        throw new WireError(wire('wireWork.receipt.sizeChanged'), '준비된 접수의 첨부 크기가 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
      if (expected !== undefined && 'sha256' in expected && expected.sha256 === null) {
        throw new WireError(wire('wireWork.receipt.noHash'), '준비된 접수에 첨부 확인 값이 없어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
      // openAttachment already verified the full copy hash on this handle and changes were rechecked above.
      const sha256 = attachment.mode === 'copy' && attachment.sha256
        ? attachment.sha256 : (await streamFile(file)).sha256;
      if (typeof expected?.sha256 === 'string' && sha256 !== expected.sha256) {
        throw new WireError(wire('wireWork.receipt.contentChanged'), '준비된 접수의 첨부 내용이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
      if (attachment.sha256 && sha256 !== attachment.sha256) {
        throw new WireError(wire('wireWork.receipt.contentChanged'), '준비된 접수의 첨부 내용이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
      return { sha256, size };
    } finally { await file.handle.close(); }
  }

  /**
   * Only for comparing evidence versions. Compute full SHA-256 from current copy or reference bytes without returning cached hashes or throwing on mismatches.
   * Skip stored copy size and hash matching so content changes appear as version differences. Retain path, link and regular file checks.
   */
  async currentSha256(root: string, sessionId: string, attachment: Attachment): Promise<{ sha256: string; size: number }> {
    const file = await this.openAttachment(root, sessionId, attachment, false);
    try {
      await verifyOpenFile(file);
      const size = fileSize(file.initial);
      const { sha256 } = await streamFile(file);
      return { sha256, size };
    } finally { await file.handle.close(); }
  }

  /** Attachments require a session ID. Open only regular files within the work root for results and workspace files. */
  private async openTarget(root: string, sessionId: string | null, target: Attachment | { path: string }): Promise<OpenFile> {
    sessionPathWithin(root, root);
    if ('id' in target) {
      if (sessionId === null) throw new WireError(wire('wireWork.file.sessionRequired'));
      return this.openAttachment(root, sessionId, target, true, true);
    }
    const location = typeof target.path === 'string' ? attachmentLocationNative(root, target.path) : 2;
    if (location === 2 || target.path.includes('\0')) throw new WireError(wire('wireWork.file.pathRequired'));
    // Open external files read-only too. openRegular checks links and regular files from the filesystem root.
    this.guardSensitive(root, target.path, location === 1);
    const file = await openRegular(target.path);
    // Keep tool result image exceptions only for actual images to block text or secrets named .png.
    if (this.isToolResultPath(target.path)) {
      const head = Buffer.alloc(16);
      const { bytesRead } = await file.handle.read(head, 0, 16, 0).catch(() => ({ bytesRead: 0 }));
      if (!imageType(head.subarray(0, bytesRead))) { await file.handle.close(); throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE); }
    }
    if (location === 1) file.outside = true;
    return file;
  }

  /**
   * Throw for sensitive real paths. Exempt files within generated_images because its Codex home parent is sensitive.
   * Verify the root lies directly under the host or app account Codex home. Its name alone is insufficient.
   */
  private isToolResultPath(path: string): boolean {
    let real = path;
    try { real = realpathSync(path); } catch { /* openRegular reports missing files. */ }
    return isToolResultFile(real, this.dataDir);
  }

  private guardSensitive(root: string, path: string, outside: boolean): void {
    if (!outside && this.generatedRoot(root)) return;
    let real = path;
    try { real = realpathSync(path); } catch { /* openRegular reports missing files. */ }
    if (isToolResultFile(real, this.dataDir)) return;
    if (sensitivePath(real, { dataDir: this.dataDir }) || sensitivePath(path, { dataDir: this.dataDir })) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE);
  }

  /** Is root the actual generated_images directory immediately under a Codex home, as returned by generatedImagesRoot? */
  private generatedRoot(root: string): boolean {
    if (basename(root) !== 'generated_images') return false;
    const home = dirname(root);
    const real = (value: string): string => { try { return realpathSync(value); } catch { return value; } };
    const hostHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
    if (samePath(home, real(hostHome))) return true;
    const accounts = real(join(this.dataDir, 'engine-homes', 'codex'));
    return samePath(dirname(home), accounts);
  }

  async info(root: string, sessionId: string | null, target: Attachment | { path: string }): Promise<FileInfo & OutsideMark> {
    const file = await this.openTarget(root, sessionId, target);
    try {
      await verifyOpenFile(file);
      sessionPathWithin(root, root);
      return { name: 'name' in target ? target.name : basename(file.path), path: file.path, size: fileSize(file.initial), ...(file.outside ? { outside: true as const } : {}) };
    } finally { await file.handle.close(); }
  }

  /**
   * Export conversation text to the chosen location. Finish writing a sibling temporary file before committing.
   * Without saveTarget create only new files. For replace from the local save dialog, replace only the file seen at selection (save-commit.ts).
   */
  async exportText(destination: string, text: string | Buffer, saveTarget?: unknown): Promise<FileExport> {
    checkSavePath(destination);
    const target = parseSaveTarget(saveTarget);
    const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await saveBytes(destination, bytes, target);
    return { path: destination, size: bytes.length, sha256 };
  }

  async exportCopy(root: string, sessionId: string | null, target: Attachment | { path: string }, destination: string, insideOnly = false, saveTarget?: unknown): Promise<FileExport> {
    checkSavePath(destination);
    const place = parseSaveTarget(saveTarget);
    let source: OpenFile | undefined;
    let pending: Awaited<ReturnType<typeof openPending>> | undefined;
    try {
      // Classify all source open failures as refusedBeforeWrite to avoid wrapping them as uncertain completion.
      source = await this.openTarget(root, sessionId, target).catch(refusedBeforeWrite);
      // Allow saving copies of external files. openTarget already checked sensitive locations, links and regular file status.
      // For remote saves, files inside at lookup must also be inside when opened (insideOnly).
      if (insideOnly && source.outside) throw new WireError(wire('wireWork.file.outsideRoot'), undefined, SAVE_REFUSED);
      // Reject replacing the source itself, including hard links and case aliases, to avoid losing it.
      assertNotSource(place, source.initial);
      pending = await openPending(destination, place);
      const copied = await streamFile(source, pending.handle);
      if ('id' in target && target.mode === 'copy'
        && (copied.size !== target.size || copied.sha256 !== target.sha256)) {
        throw new WireError(wire('wireWork.file.copyChanged'), undefined, SAVE_VERIFY_FAILED);
      }
      await verifyOpenFile(source);
      sessionPathWithin(root, root);
      if ('id' in target && target.mode === 'copy') await this.checkStorage();
      await source.handle.close();
      source = undefined;
      await commitPending(pending, copied.size, place);
      return { path: destination, ...copied };
    } finally {
      await source?.handle.close().catch(() => {});
      // Never delete the final destination. Clean up only this temporary file.
      if (pending) await abandonPending(pending);
    }
  }

  /**
   * Open an engine-reported rule file read-only. Follow links like the engine, open the real file
   * and return both paths. Skip workspace checks. The caller verifies the engine reported this path for the request.
   */
  async readRuleFile(path: string): Promise<RuleFileView> { return readRuleFileAt(path); }

  /**
   * Edit one rule file at its resolved path. The caller verifies the engine reported it for this request
   * and it lies in the workspace. Write only if contents match the version read. Preserve BOM and CRLF.
   */
  async writeRuleFile(path: string, version: string, text: string, kind: 'rule' | 'file' = 'rule'): Promise<{ conflict: boolean; view: RuleFileView }> {
    if (typeof text !== 'string' || typeof version !== 'string' || !/^[a-f\d]{64}$/.test(version)) {
      throw new WireError(wire(kind === 'rule' ? 'wireWork.edit.invalidTextRule' : 'wireWork.edit.invalidTextFile'), `저장할 ${kind === 'rule' ? '규칙 파일' : '파일'} 글을 확인할 수 없어.`);
    }
    const result = await this.replaceRuleFile(path, version, (before, bytes, first) => {
      // Text boxes normalize newlines to LF. Restore CRLF if all original line breaks used it.
      const crlf = before.includes('\r\n') && !/(^|[^\r])\n/.test(before);
      const body = Buffer.from(crlf ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8');
      return first ? Buffer.concat([bytes.subarray(0, first), body]) : body;
    }, kind);
    return { conflict: result.conflict, view: { path, realPath: path, size: result.size, text: result.text, version: result.version } };
  }

  /**
   * Read the common rules target, resolving links. If missing, provide its creation location in the real directory.
   * Record the reason in problem if unreadable.
   */
  async readRuleTarget(path: string, allowed?: (realPath: string) => boolean): Promise<{ exists: boolean; realPath: string; size?: number; text?: string; version?: string; problem?: string; problemI18n?: WireText }> {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (!info) {
      const folder = await realpath(dirname(path)).catch(() => undefined);
      return folder ? { exists: false, realPath: join(folder, basename(path)) }
        : { exists: false, realPath: path, problem: '파일을 둘 폴더가 없어.', problemI18n: wire('wireWork.rules.targetNoFolder') };
    }
    let realPath: string;
    try { realPath = await realpath(path); }
    catch { return { exists: true, realPath: path, problem: '링크가 가리키는 파일이 없어.', problemI18n: wire('wireWork.rules.targetLinkBroken') }; }
    if (allowed && !allowed(realPath)) {
      const problemI18n = wire('wireWork.rules.reqCommonEngines');
      return { exists: true, realPath, problem: wireKo(problemI18n), problemI18n };
    }
    try {
      const read = await readRuleBytes(realPath);
      if (!read.bytes) return { exists: true, realPath, size: read.size, problem: '2 MiB를 넘는 파일이야.', problemI18n: wire('wireWork.rules.targetTooLarge') };
      const { text, version } = read.view;
      return text === undefined ? { exists: true, realPath, size: read.size, problem: 'UTF-8 텍스트가 아니야.', problemI18n: wire('wireWork.rules.targetNotUtf8') }
        : { exists: true, realPath, size: read.size, text, version };
    } catch (error) {
      const problemI18n = wireOf(error);
      return { exists: true, realPath, problem: error instanceof Error ? error.message : String(error), ...(problemI18n ? { problemI18n } : {}) };
    }
  }

  /**
   * Version-checked replacement shared by rule editing and common rules sections. Use the resolved file path. build derives new bytes
   * from current text and bytes. Skip unchanged data. Finish a sibling temporary file, match permissions and rename atomically.
   * With null version create only if absent, never overwrite. On version mismatch return current contents as a conflict without writing.
   */
  async replaceRuleFile(path: string, version: string | null, build: RuleBuild, kind: 'rule' | 'file' = 'rule'):
    Promise<{ conflict: boolean; changed: boolean; size: number; text?: string; version?: string }> {
    const rule = kind === 'rule';
    const noun = rule ? '규칙 파일' : '파일';
    if (version === null) return this.createRuleFile(path, build);
    // Recheck from scratch if the file changes between verification and replacement, even for mtime alone. Stop on content conflict.
    for (let attempt = 0; attempt < 3; attempt++) {
      const read = await readRuleBytes(path, version);
      if (!read.bytes) throw new WireError(wire(rule ? 'wireWork.edit.tooLargeRule' : 'wireWork.edit.tooLargeFile'), `2 MiB를 넘는 ${noun}은 고치지 않아.`);
      const before = read.view.text;
      if (before === undefined) throw new WireError(wire(rule ? 'wireWork.edit.notUtf8Rule' : 'wireWork.edit.notUtf8File'), `UTF-8 텍스트가 아닌 ${noun}은 고치지 않아.`);
      if (read.conflict) return { conflict: true, changed: false, ...read.view };
      const bytes = build(before, read.bytes, read.first);
      if (bytes.length > TEXT_LIMIT) throw new WireError(wire(rule ? 'wireWork.edit.saveLimitRule' : 'wireWork.edit.saveLimitFile'), `${noun}은 2 MiB까지만 저장해.`);
      if (bytes.equals(read.bytes)) return { conflict: false, changed: false, ...read.view };
      if (!await access(path, constants.W_OK).then(() => true, () => false)) throw new WireError(wire('wireWork.edit.noWrite'), '쓰기 권한이 없는 파일이라 고치지 않았어.');
      const parent = dirname(path);
      const parentIdentity = await checkedDirectory(parent);
      const temporary = join(parent, `.${basename(path)}.lair-${randomUUID()}.tmp`);
      let output: FileHandle | undefined;
      let identity: BigIntStats | undefined;
      let replaced = false;
      try {
        output = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        identity = await output.stat({ bigint: true });
        if (!identity.isFile()) throw new WireError(wire('wireWork.edit.tempNotFile'), '저장할 임시 파일이 일반 파일이 아니야.');
        await output.writeFile(bytes);
        await output.chmod(Number(read.initial.mode) & 0o777);
        await output.sync();
        await output.close();
        output = undefined;
        const now = await lstat(path, { bigint: true }).catch(() => undefined);
        if (!now?.isFile() || now.isSymbolicLink() || !unchanged(read.initial, now)) continue;
        if (!sameFile(await checkedDirectory(parent), parentIdentity)) throw new WireError(wire(rule ? 'wireWork.edit.folderChangedRule' : 'wireWork.edit.folderChangedFile'), `${noun}이 있는 폴더가 바뀌었어. 다시 열어 줘.`);
        await rename(temporary, path);
        replaced = true;
        await syncDirectory(parent);
        return writtenRule(bytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EPERM') {
          throw new WireError(wire(rule ? 'wireWork.edit.folderNoWriteRule' : 'wireWork.edit.folderNoWriteFile'), `이 폴더에 쓸 권한이 없어서 ${noun}을 고치지 않았어.`);
        }
        throw error;
      } finally {
        await output?.close().catch(() => undefined);
        if (identity && !replaced) {
          const left = await lstat(temporary, { bigint: true }).catch(() => undefined);
          if (left?.isFile() && sameFile(left, identity)) await unlink(temporary).catch(() => undefined);
        }
      }
    }
    throw new WireError(wire(rule ? 'wireWork.edit.keepChangingRule' : 'wireWork.edit.keepChangingFile'), `저장하는 동안 ${noun}이 계속 바뀌었어. 잠시 뒤 다시 저장해 줘.`);
  }

  /**
   * Forget automatic memory by deleting the rule file at its real path only if the version is unchanged.
   * On version mismatch or changes just before deletion, return current contents without deleting.
   */
  async removeRuleFile(path: string, version: string): Promise<{ conflict: boolean; size: number; text?: string; version?: string }> {
    const result = await ruleOperation(path, 3, 0, 0, version);
    if (result.code === 17) throw new WireError(wire('wireWork.rules.removeTooLarge'), '2 MiB를 넘는 파일은 지우지 않아.');
    if (result.code === 20) return { conflict: false, size: 0 };
    return { conflict: true, size: result.size, version: result.version, text: result.code === 21 ? undefined : result.data.toString('utf8') };
  }

  /**
   * List regular .md files directly under the resolved automatic memory directory. Exclude links, subdirectories and hidden files.
   * Read front matter type (also under metadata) and description. Put MEMORY.md first.
   */
  async listMemoryFolder(dir: string): Promise<{ exists: boolean; files: MemoryFileItem[] }> {
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (!info) return { exists: false, files: [] };
    if (!info.isDirectory() || !await isPlainPath(dir)) throw new WireError(wire('wireWork.rules.memoryFolderNotReal'), '기억 폴더가 실제 폴더가 아니야.');
    const files: MemoryFileItem[] = [];
    for (const name of (await readdir(dir)).sort((a, b) => a.localeCompare(b)).slice(0, 1000)) {
      if (!memoryFileName(name)) continue;
      const path = join(dir, name);
      const stat = await lstat(path).catch(() => undefined);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      const item: MemoryFileItem = { name, size: stat.size, modifiedAt: stat.mtime.toISOString() };
      if (stat.size <= TEXT_LIMIT) {
        const text = await ruleOperation(path, 4).then(read => read.code === 0 ? read.data.toString('utf8') : undefined, () => undefined);
        if (text !== undefined) Object.assign(item, memoryHead(text));
      }
      files.push(item);
    }
    files.sort((a, b) => Number(b.name === 'MEMORY.md') - Number(a.name === 'MEMORY.md'));
    return { exists: true, files };
  }

  /** Create a missing rule file. If created concurrently, return its contents as a conflict without overwriting. */
  private async createRuleFile(path: string, build: RuleBuild) {
    const parent = dirname(path);
    const parentIdentity = await checkedDirectory(parent);
    const bytes = build('', Buffer.alloc(0), 0);
    if (bytes.length > TEXT_LIMIT) throw new WireError(wire('wireWork.rules.createLimit'), '규칙 파일은 2 MiB까지만 저장해.');
    const existing = async () => { const read = await readRuleBytes(path); if (!read.bytes) throw new WireError(wire('wireWork.rules.createExistingTooLarge'), '2 MiB를 넘는 규칙 파일은 고치지 않아.'); return { conflict: true, changed: false, ...read.view }; };
    if (await lstat(path).then(() => true, () => false)) return existing();
    const temporary = join(parent, `.${basename(path)}.lair-${randomUUID()}.tmp`);
    let identity: BigIntStats | undefined;
    let output: FileHandle | undefined;
    try {
      output = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
      identity = await output.stat({ bigint: true });
      await output.writeFile(bytes);
      await output.sync();
      await output.close();
      output = undefined;
      if (!sameFile(await checkedDirectory(parent), parentIdentity)) throw new WireError(wire('wireWork.rules.createFolderChanged'), '규칙 파일을 둘 폴더가 바뀌었어.');
      // Commit only a new name in the same directory. Never overwrite a concurrently created file.
      try { await link(temporary, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return existing(); throw error; }
      await syncDirectory(parent);
      return writtenRule(bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EPERM') {
        throw new WireError(wire('wireWork.rules.createNoWrite'), '이 폴더에 쓸 권한이 없어서 규칙 파일을 만들지 않았어.');
      }
      throw error;
    } finally {
      await output?.close().catch(() => undefined);
      if (identity) {
        const left = await lstat(temporary, { bigint: true }).catch(() => undefined);
        if (left?.isFile() && sameFile(left, identity)) await unlink(temporary).catch(() => undefined);
      }
    }
  }

  async preview(root: string, sessionId: string | null, target: Attachment | { path: string }, svgCandidate = false): Promise<FilePreview> {
    const file = await this.openTarget(root, sessionId, target);
    try {
      const size = fileSize(file.initial);
      // Use only the open file's existing stat for modification time. Omit if unavailable without another stat call.
      const modifiedMs = Number(file.initial.mtimeMs);
      const modifiedAt = Number.isFinite(modifiedMs) && Math.abs(modifiedMs) <= 8.64e15 ? new Date(modifiedMs).toISOString() : undefined;
      const meta = { name: 'name' in target ? target.name : basename(file.path), path: file.path, size, ...(modifiedAt ? { modifiedAt } : {}) };
      if (svgCandidate) {
        // Read each inline SVG candidate fully from the same handle, classify once and send the checked source and aspect ratio to the desktop.
        if (size > SVG_LIMIT) throw replyImageRefused();
        const bytes = await readBounded(file, SVG_LIMIT);
        const box = svgImage(bytes);
        if (!box) throw replyImageRefused();
        const preview: FilePreview = { ...meta, kind: 'image', svg: { bytes: bytes.toString('base64'), ...box } };
        await verifyOpenFile(file);
        sessionPathWithin(root, root);
        return file.outside ? { ...preview, outside: true } : preview;
      }
      // Identify video from the first 4 KiB as in thumbnail source checks.
      const header = Buffer.alloc(Math.min(THUMBNAIL_HEADER, size));
      let filled = 0;
      while (filled < header.length) {
        const part = await file.handle.read(header, filled, header.length - filled, filled);
        if (!part.bytesRead) break;
        filled += part.bytesRead;
      }
      const mime = imageType(header.subarray(0, Math.min(filled, 16)));
      const docKind = kindOf(meta.name);
      let preview: FilePreview;
      let media: ThumbnailSource['media'];
      if (mime && size <= IMAGE_LIMIT) {
        preview = { ...meta, kind: 'image', dataUrl: `data:${mime};base64,${(await readBounded(file, IMAGE_LIMIT)).toString('base64')}` };
      } else if (mime) {
        preview = { ...meta, kind: 'unsupported', notice: '20 MiB를 넘는 이미지는 파일 정보만 표시해.', noticeI18n: wire('wireWork.preview.imageTooBig') };
      } else if ((media = thumbnailMedia(header.subarray(0, filled), size, meta.name)) === 'video' || media === 'audio' || media === 'pdf') {
        // Omit contents. The UI obtains playback or viewing URLs separately.
        preview = { ...meta, kind: media };
      } else if ((docKind === 'docx' && header[0] === 0x50 && header[1] === 0x4b) || (docKind === 'xlsx' && header[0] === 0x50 && header[1] === 0x4b) || docKind === 'csv') {
        // Omit contents. The UI requests a read-only docx preview or xlsx/csv/tsv sheet window separately via 'source-view document'.
        preview = { ...meta, kind: docKind === 'docx' ? 'docx' : 'sheet' };
      } else if (size > TEXT_LIMIT) {
        // Display large text around the target line only. Show only file info if the first 4 KiB are not UTF-8 text.
        let largeText = false;
        if (docKind === 'text' || docKind === 'unknown') {
          try { largeText = !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(new TextDecoder('utf-8', { fatal: true }).decode(header.subarray(0, Math.min(filled, 4096)), { stream: true })); } catch { largeText = false; }
        }
        preview = largeText ? { ...meta, kind: 'text-large', notice: '2 MiB를 넘는 글 파일은 보고 싶은 줄 둘레만 읽어 보여 줘.', noticeI18n: wire('wireWork.preview.textLarge') }
          : { ...meta, kind: 'unsupported', notice: '2 MiB를 넘는 파일은 텍스트 미리보기 대신 파일 정보만 표시해.', noticeI18n: wire('wireWork.preview.fileTooBig') };
      } else {
        const bytes = await readBounded(file, TEXT_LIMIT);
        let text: string | undefined;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Never execute or arbitrarily convert non-UTF-8 input. */ }
        if (text !== undefined && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
          // The UI runs HTML in a canvas isolated from the app and displays source in the code view.
          preview = { ...meta, kind: 'text', text };
        } else preview = { ...meta, kind: 'unsupported', notice: 'UTF-8 텍스트나 지원 이미지가 아니어서 파일 정보만 표시해.', noticeI18n: wire('wireWork.preview.unsupported') };
      }
      await verifyOpenFile(file);
      sessionPathWithin(root, root);
      return file.outside ? { ...preview, outside: true } : preview;
    } finally { await file.handle.close(); }
  }

  /**
   * Validate file grid thumbnail sources using the same open checks as preview and file info.
   * Read only the first 4 KiB to identify images, video or PDF. Use the verified real path from file info (copy path for stored copies).
   * The main process keys cached thumbnails by this path, size and modification time.
   */
  async thumbnailSource(root: string, sessionId: string | null, target: Attachment | { path: string }, withBytes = false, svgCandidate = false, extra: { svgByName?: true; explicitBytes?: true } = {}): Promise<ThumbnailSource & OutsideMark> {
    const file = await this.openTarget(root, sessionId, target);
    try {
      const size = fileSize(file.initial);
      // Route .svg results and attachments exceeding SVG_LIMIT through normal handling.
      if (svgCandidate && extra.svgByName && size > SVG_LIMIT) svgCandidate = false;
      if (svgCandidate) {
        // For inline SVG candidates without bytes, flag only candidacy. With bytes, classify the entire file once to determine svg and bytes.
        // Skip thumbnailMedia's first-4-KiB classification.
        let svg: Pick<ThumbnailSource, 'svgCandidate' | 'svg' | 'bytes'> = { svgCandidate: true };
        if (withBytes) {
          if (size > SVG_LIMIT) throw replyImageRefused();
          const bytes = await readBounded(file, SVG_LIMIT);
          const box = svgImage(bytes);
          if (!box) throw replyImageRefused();
          svg = { svg: box, bytes: bytes.toString('base64') };
        }
        await verifyOpenFile(file);
        sessionPathWithin(root, root);
        const opened = await file.handle.stat({ bigint: true });
        return { path: file.path, size, modified: String(file.initial.mtimeNs), media: 'image', ...svg, file: `${opened.dev}:${opened.ino}`, ...(file.outside ? { outside: true as const } : {}) };
      }
      const header = Buffer.alloc(Math.min(THUMBNAIL_HEADER, size));
      let filled = 0;
      while (filled < header.length) {
        const part = await file.handle.read(header, filled, header.length - filled, filled);
        if (!part.bytesRead) break;
        filled += part.bytesRead;
      }
      const media = thumbnailMedia(header.subarray(0, filled), size, 'name' in target ? target.name : basename(file.path));
      // For results, generated images and inline images, use bytes from the same verified handle without reopening the path.
      let image: Pick<ThumbnailSource, 'bytes' | 'noBytes'> = {};
      if (withBytes && media === 'image') {
        image = size <= THUMBNAIL_BYTES_LIMIT ? { bytes: (await readBounded(file, THUMBNAIL_BYTES_LIMIT)).toString('base64') } : { noBytes: true };
      } else if (extra.explicitBytes && media === 'document') {
        // Extract embedded Office thumbnails from that handle only on explicit desktop byte requests after OS thumbnail failure.
        const embedded = await officeThumbnail(file.handle, size);
        if (embedded) image = { bytes: embedded.toString('base64') };
      }
      await verifyOpenFile(file);
      sessionPathWithin(root, root);
      // Verified device and inode for checking that remote streaming reopened the same file.
      const opened = await file.handle.stat({ bigint: true });
      return { path: file.path, size, modified: String(file.initial.mtimeNs), media, ...image, file: `${opened.dev}:${opened.ino}`, ...(file.outside ? { outside: true as const } : {}) };
    } finally { await file.handle.close(); }
  }
}

/**
 * Create a file exclusively under the given name directly in the directory and write the bytes.
 * On collision try name-2.ext through name-99.ext without overwriting.
 */
export async function writeNewCopy(folder: string, name: string, bytes: Uint8Array, expectedReal?: string): Promise<{ path: string; name: string }> {
  const changed = (): never => { throw new WireError(wire('wireWork.copy.workFolderChanged'), '작업 폴더가 바뀌어 저장하지 않았어.'); };
  const trusted = expectedReal ?? await realpath(folder);
  const parentIsTrusted = async (): Promise<boolean> => samePath(await realpath(folder).catch(() => ''), trusted);
  if (!await parentIsTrusted()) changed();
  const clean = safeNameNative(name);
  const extension = extname(clean);
  const stem = extension ? clean.slice(0, -extension.length) : clean;
  for (let index = 1; index <= 99; index++) {
    const candidate = index === 1 ? clean : `${stem}-${index}${extension}`;
    const path = join(folder, candidate);
    let handle: FileHandle;
    try { handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
    // Bind path checks and cleanup to the new file's identity so parent changes cannot redirect writes or deletion.
    const made = await handle.stat({ bigint: true }).catch(() => undefined);
    const isMade = async (): Promise<boolean> => {
      if (!made) return false;
      const named = await lstat(path, { bigint: true }).catch(() => undefined);
      return Boolean(named?.isFile() && named.dev === made.dev && named.ino === made.ino);
    };
    try {
      // After exclusive creation, write only if the real parent matches the verified workspace and the path identifies the newly opened file.
      if (!await parentIsTrusted() || !await isMade()) changed();
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      // Delete only if the path still identifies the file just created. Otherwise leave the potentially unrelated file and report failure.
      if (await isMade()) await unlink(path).catch(() => undefined);
      throw error;
    }
    await handle.close();
    return { path, name: candidate };
  }
  throw new WireError(wire('wireWork.copy.tooManySame'), '같은 이름이 너무 많아 작업 폴더에 저장하지 못했어.');
}
