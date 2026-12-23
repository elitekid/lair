// Centralize parsing, validation and extraction of capture board video bundles (.clip). Use only required inputs and fs/promises for I/O.
// Layout: [u32 LE header length][UTF-8 JSON header][WebP poster][JPEG images in header frames order][video].
import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BOARD_CLIP_BUNDLE_MAX_BYTES, BOARD_CLIP_FRAME_MAX_BYTES, BOARD_CLIP_FRAMES, BOARD_CLIP_HEADER_MAX_BYTES, BOARD_CLIP_MAX_MS, BOARD_CLIP_VIDEO_MAX_BYTES, BOARD_FILE_VARIANTS,
  type BoardClipFrame, type BoardClipFrameKind, type BoardClipHeader, type BoardClipInfo, type BoardClipMime, type BoardFileVariant,
} from '../shared/board-video';
import { BOARD_IMAGE_MAX_SIDE, BOARD_THUMB_MAX_BYTES } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { SCENE_KINDS } from '../shared/schedule-lists';

/** Extra tolerance above header durationMs for the gap between the recording timer and last chunk. */
const DURATION_SLACK_MS = 2000;
const COPY_CHUNK = 1024 * 1024;
const FRAME_KINDS: readonly BoardClipFrameKind[] = SCENE_KINDS;
const SOURCES: readonly BoardClipHeader['source'][] = ['screen', 'window', 'display'];

export interface UnpackedClip {
  info: BoardClipInfo;
  pxW: number;
  pxH: number;
  source: BoardClipHeader['source'];
  /** Video size in bytes (card bytes field). */
  videoBytes: number;
}

/** Card files use '<version>-<suffix>' with suffixes from BOARD_FILE_VARIANTS. */
export function clipFileName(version: number, variant: BoardFileVariant): string { return `${version}-${BOARD_FILE_VARIANTS[variant].suffix}`; }

const invalid = () => new WireError(wire('wireRecords.boards.clipCheck'), '보드에 넣을 영상 파일을 확인하세요.');
const tooLarge = () => new WireError(wire('wireRecords.boards.clipTooLarge'), '영상이 너무 크거나 깁니다. 10분, 140 MiB 이하만 넣을 수 있습니다.');

function isInt(value: unknown, min: number, max: number): value is number { return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max; }

/** Validate each JSON header field into a fresh object, dropping unknowns. Report tooLarge for exceeded limits and invalid for malformed data. */
function parseHeader(text: string): BoardClipHeader {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw invalid(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const value = raw as Record<string, unknown>;
  if (value.v !== 1 || (value.mime !== 'video/webm' && value.mime !== 'video/mp4') || !SOURCES.includes(value.source as BoardClipHeader['source'])) throw invalid();
  const { durationMs, pxW, pxH, posterBytes, videoBytes } = value;
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) throw invalid();
  if (durationMs > BOARD_CLIP_MAX_MS + DURATION_SLACK_MS) throw tooLarge();
  if (!isInt(pxW, 1, BOARD_IMAGE_MAX_SIDE) || !isInt(pxH, 1, BOARD_IMAGE_MAX_SIDE)) throw invalid();
  if (!isInt(posterBytes, 12, Number.MAX_SAFE_INTEGER) || !isInt(videoBytes, 12, Number.MAX_SAFE_INTEGER)) throw invalid();
  if (posterBytes > BOARD_THUMB_MAX_BYTES || videoBytes > BOARD_CLIP_VIDEO_MAX_BYTES) throw tooLarge();
  if (!Array.isArray(value.frames) || value.frames.length < 1 || value.frames.length > BOARD_CLIP_FRAMES) throw invalid();
  const frames: BoardClipFrame[] = [];
  for (const item of value.frames as unknown[]) {
    if (!item || typeof item !== 'object') throw invalid();
    const { ms, kind, score, bytes } = item as Record<string, unknown>;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > durationMs + DURATION_SLACK_MS || !FRAME_KINDS.includes(kind as BoardClipFrameKind)
      || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || !isInt(bytes, 3, Number.MAX_SAFE_INTEGER)) throw invalid();
    if (bytes > BOARD_CLIP_FRAME_MAX_BYTES) throw tooLarge();
    frames.push({ ms, kind: kind as BoardClipFrameKind, score, bytes });
  }
  return { v: 1, mime: value.mime as BoardClipMime, durationMs, pxW, pxH, source: value.source as BoardClipHeader['source'], posterBytes, videoBytes, frames };
}

/** Read exactly length bytes from position. Short files are invalid. */
async function readExact(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (!bytesRead) throw invalid();
    done += bytesRead;
  }
  return buffer;
}

const isWebp = (head: Buffer) => head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP';
const isJpeg = (head: Buffer) => head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
const isEbml = (head: Buffer) => head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
const isMp4 = (head: Buffer) => head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp';

/** Copy [from, from+length) into a new file (wx, 0o600) in chunks of at most 1 MiB. */
async function copySection(source: FileHandle, buffer: Buffer, from: number, length: number, destination: string): Promise<void> {
  const target = await open(destination, 'wx', 0o600);
  try {
    let done = 0;
    while (done < length) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, length - done), from + done);
      if (!bytesRead) throw invalid();
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await target.write(buffer, written, bytesRead - written, done);
        if (!bytesWritten) throw invalid();
        written += bytesWritten;
        done += bytesWritten;
      }
    }
  } finally { await target.close().catch(() => undefined); }
}

/**
 * Validate one bundle and extract <version>-thumb.webp, <version>-frame-<n>.jpg and <version>-clip.webm|mp4 into the existing card directory.
 * Verify signatures and sizes before writing. Throw on write failure so the caller removes the directory. The caller first checks for a regular file in .incoming.
 */
export async function unpackClip(path: string, directory: string, version: number): Promise<UnpackedClip> {
  const info = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw invalid(); throw error; });
  if (!info.isFile() || info.isSymbolicLink()) throw invalid();
  if (info.size > BOARD_CLIP_BUNDLE_MAX_BYTES) throw tooLarge();
  if (info.size < 4 + 2) throw invalid();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const headerLength = (await readExact(handle, 0, 4)).readUInt32LE(0);
    if (headerLength < 2 || headerLength > BOARD_CLIP_HEADER_MAX_BYTES || 4 + headerLength > info.size) throw invalid();
    const header = parseHeader((await readExact(handle, 4, headerLength)).toString('utf8'));
    // Require the sum of field sizes to match the file exactly.
    const frameBytes = header.frames.reduce((sum, frame) => sum + frame.bytes, 0);
    if (frameBytes > BOARD_CLIP_FRAME_MAX_BYTES * BOARD_CLIP_FRAMES) throw tooLarge();
    if (4 + headerLength + header.posterBytes + frameBytes + header.videoBytes !== info.size) throw invalid();
    // Check every signature before writing.
    let offset = 4 + headerLength;
    const posterAt = offset;
    if (!isWebp(await readExact(handle, posterAt, 12))) throw invalid();
    offset += header.posterBytes;
    const frameAt: number[] = [];
    for (const frame of header.frames) {
      if (!isJpeg(await readExact(handle, offset, 3))) throw invalid();
      frameAt.push(offset);
      offset += frame.bytes;
    }
    const head = await readExact(handle, offset, 8);
    if (!(header.mime === 'video/webm' ? isEbml(head) : isMp4(head))) throw invalid();
    const videoAt = offset;
    // Extract the poster, frames and video in order.
    const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK, Math.max(header.posterBytes, frameBytes, header.videoBytes)));
    await copySection(handle, buffer, posterAt, header.posterBytes, join(directory, clipFileName(version, 'thumb')));
    for (const [index, frame] of header.frames.entries()) await copySection(handle, buffer, frameAt[index], frame.bytes, join(directory, clipFileName(version, `frame-${index}` as BoardFileVariant)));
    await copySection(handle, buffer, videoAt, header.videoBytes, join(directory, clipFileName(version, header.mime === 'video/webm' ? 'clip-webm' : 'clip-mp4')));
    return { info: { mime: header.mime, durationMs: header.durationMs, frames: header.frames }, pxW: header.pxW, pxH: header.pxH, source: header.source, videoBytes: header.videoBytes };
  } finally { await handle.close().catch(() => undefined); }
}
