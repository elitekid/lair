// Read ordinary video attachment duration from ISO-BMFF box headers (mp4, mov, m4v).
// Scan only top-level headers for moov and its child headers for mvhd timescale and duration. Never read the whole file or moov box.
// Return undefined without throwing on unsupported formats, corrupt boxes or exceeded limits so callers omit the field.
import { extname } from 'node:path';
import type { FileHandle } from 'node:fs/promises';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);
/** Maximum boxes to skip per level, independently at top level and inside moov. */
const BOXES_MAX = 64;
/** Distrust larger moov boxes to guard against corruption. Never read the entire payload. */
const MOOV_MAX = 512 * 1024 * 1024;
const HEADER_BYTES = 16;
const MVHD_BYTES = 32;

export function isVideoDurationFile(path: string): boolean {
  return VIDEO_EXTENSIONS.has(extname(path).toLowerCase());
}

async function readAt(handle: FileHandle, length: number, position: number): Promise<Buffer | undefined> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const part = await handle.read(buffer, filled, length - filled, position + filled);
    if (!part.bytesRead) break;
    filled += part.bytesRead;
  }
  return filled === length ? buffer : undefined;
}

/** Box header at position. size covers the entire box (zero extends to range end) and header gives header length. */
async function boxAt(handle: FileHandle, position: number, end: number): Promise<{ type: string; size: number; header: number } | undefined> {
  if (position + 8 > end) return undefined;
  const head = await readAt(handle, Math.min(HEADER_BYTES, end - position), position);
  if (!head || head.length < 8) return undefined;
  const type = head.toString('latin1', 4, 8);
  let size = head.readUInt32BE(0);
  let header = 8;
  if (size === 1) {
    if (head.length < HEADER_BYTES) return undefined;
    const big = head.readBigUInt64BE(8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    size = Number(big);
    header = HEADER_BYTES;
  } else if (size === 0) size = end - position;
  if (size < header || position + size > end) return undefined;
  return { type, size, header };
}

function durationOf(body: Buffer): number | undefined {
  const version = body[0];
  let timescale: number;
  let duration: number;
  if (version === 0) {
    if (body.length < 20) return undefined;
    timescale = body.readUInt32BE(12);
    duration = body.readUInt32BE(16);
    if (duration === 0xffffffff) return undefined;
  } else if (version === 1) {
    if (body.length < 32) return undefined;
    timescale = body.readUInt32BE(20);
    const big = body.readBigUInt64BE(24);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    duration = Number(big);
  } else return undefined;
  if (timescale <= 0) return undefined;
  const ms = Math.round((duration * 1000) / timescale);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/** Read duration in milliseconds from an open handle. Return undefined without throwing for nonvideo extensions or read failures. */
export async function readVideoDurationMs(handle: FileHandle, path: string, size: number): Promise<number | undefined> {
  if (!isVideoDurationFile(path) || !Number.isSafeInteger(size) || size < 16) return undefined;
  try {
    let position = 0;
    for (let count = 0; count < BOXES_MAX && position < size; count += 1) {
      const box = await boxAt(handle, position, size);
      if (!box) return undefined;
      if (box.type === 'moov') {
        if (box.size > MOOV_MAX) return undefined;
        const end = position + box.size;
        let child = position + box.header;
        for (let inner = 0; inner < BOXES_MAX && child < end; inner += 1) {
          const item = await boxAt(handle, child, end);
          if (!item) return undefined;
          if (item.type === 'mvhd') {
            const body = await readAt(handle, Math.min(MVHD_BYTES, item.size - item.header), child + item.header);
            return body ? durationOf(body) : undefined;
          }
          child += item.size;
        }
        return undefined;
      }
      position += box.size;
    }
  } catch { /* Omit duration on read failure. */ }
  return undefined;
}
