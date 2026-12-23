import type { FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

// Extract only embedded docProps/thumbnail.jpeg or png from Office ZIPs (docx, xlsx, pptx). Locate the central directory via EOCD and read only bounded required entries
// asynchronously through the same caller-validated handle without reopening the path. Ignore other formats such as emf and wmf.

const inflate = promisify(inflateRaw);
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_EOCD_SEARCH = 65_557;
/** Central directory read limit */
const MAX_DIRECTORY = 1024 * 1024;
/** Compressed and decompressed thumbnail size limits */
const MAX_THUMBNAIL = 2 * 1024 * 1024;
const NAMES = ['docProps/thumbnail.jpeg', 'docProps/thumbnail.png'];

/** Does the file start with a ZIP local header (PK 03 04)? */
export function zipHead(head: Buffer): boolean {
  return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
}

/** Read exactly length bytes from position. Return null on short reads. */
async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const part = await handle.read(bytes, filled, length - filled, position + filled);
    if (!part.bytesRead) return null;
    filled += part.bytesRead;
  }
  return bytes;
}

/** Check magic bytes against the filename (FF D8 FF for JPEG or the PNG signature). */
function matchesName(name: string, bytes: Buffer): boolean {
  if (name.endsWith('.png')) return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** Embedded ZIP thumbnail bytes or null if missing or invalid in format, size or structure. */
export async function officeThumbnail(handle: FileHandle, size: number): Promise<Buffer | null> {
  try {
    if (!Number.isSafeInteger(size) || size < EOCD_SIZE) return null;
    const tailLength = Math.min(size, MAX_EOCD_SEARCH);
    const tailStart = size - tailLength;
    const tail = await readAt(handle, tailStart, tailLength);
    if (!tail) return null;
    let eocd = -1;
    for (let i = tailLength - EOCD_SIZE; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue;
      if (EOCD_SIZE + tail.readUInt16LE(i + 20) !== tailLength - i) continue;
      eocd = i;
      break;
    }
    if (eocd < 0) return null;
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    // Reject ZIP64 sentinels and reads beyond limits or file boundaries.
    if (tail.readUInt16LE(eocd + 10) === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) return null;
    if (directorySize < 46 || directorySize > MAX_DIRECTORY || directoryOffset + directorySize > size) return null;
    const directory = await readAt(handle, directoryOffset, directorySize);
    if (!directory) return null;

    const found: Array<{ name: string; method: number; compressed: number; plain: number; offset: number }> = [];
    for (let at = 0; at + 46 <= directory.length;) {
      if (directory.readUInt32LE(at) !== CENTRAL_SIGNATURE) break;
      const nameLength = directory.readUInt16LE(at + 28);
      const next = at + 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
      if (next > directory.length) break;
      const name = directory.toString('utf8', at + 46, at + 46 + nameLength);
      // Skip encrypted entries (bit 0).
      if (NAMES.includes(name) && !(directory.readUInt16LE(at + 8) & 1)) {
        found.push({ name, method: directory.readUInt16LE(at + 10), compressed: directory.readUInt32LE(at + 20), plain: directory.readUInt32LE(at + 24), offset: directory.readUInt32LE(at + 42) });
      }
      at = next;
    }
    // Prefer JPEG and fall back to PNG
    for (const name of NAMES) {
      const entry = found.find(item => item.name === name);
      if (!entry) continue;
      if ((entry.method !== 0 && entry.method !== 8) || entry.compressed < 1 || entry.compressed > MAX_THUMBNAIL || entry.plain < 1 || entry.plain > MAX_THUMBNAIL) continue;
      if (entry.method === 0 && entry.compressed !== entry.plain) continue;
      if (entry.offset + 30 > size) continue;
      const local = await readAt(handle, entry.offset, 30);
      if (!local || local.readUInt32LE(0) !== LOCAL_SIGNATURE) continue;
      const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      if (start + entry.compressed > size) continue;
      const data = await readAt(handle, start, entry.compressed);
      if (!data) continue;
      let plain: Buffer;
      try { plain = entry.method === 0 ? data : await inflate(data, { maxOutputLength: MAX_THUMBNAIL }); } catch { continue; }
      if (plain.length === entry.plain && matchesName(entry.name, plain)) return plain;
    }
    return null;
  } catch { return null; }
}
