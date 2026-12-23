import { constants, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

// Extract embedded artwork from MP3 ID3 (prefer front cover), MP4 covr and FLAC picture blocks.
// Check JPEG or PNG headers without decoding. The sandboxed renderer resizes and crops.

/** Maximum artwork size to return. */
const ART_LIMIT = 8 * 1024 * 1024;
/** Maximum ID3 tag, MP4 covr box or FLAC picture block read at once. */
const TAG_LIMIT = 16 * 1024 * 1024;

interface ArtSource { path: string; size: number; modified: string }
interface Picture { type: number; data: Buffer }

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** Prefer picture type 3 (front cover), falling back to the first. Return data URLs only for JPEG or PNG up to 8 MiB. */
function best(pictures: Picture[]): string | null {
  for (const picture of [...pictures.filter(item => item.type === 3), ...pictures.filter(item => item.type !== 3)]) {
    const { data } = picture;
    if (data.length < 8 || data.length > ART_LIMIT) continue;
    const type = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'image/jpeg'
      : data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a ? 'image/png' : null;
    if (type) return `data:${type};base64,${data.toString('base64')}`;
  }
  return null;
}

function syncsafe(bytes: Buffer, at: number): number {
  return (bytes[at] & 0x7f) * 0x200000 + (bytes[at + 1] & 0x7f) * 0x4000 + (bytes[at + 2] & 0x7f) * 0x80 + (bytes[at + 3] & 0x7f);
}

/** Reverse ID3 unsynchronization (00 inserted after FF). */
function resync(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    out[length++] = bytes[index];
    if (bytes[index] === 0xff && bytes[index + 1] === 0x00) index++;
  }
  return out.subarray(0, length);
}

/** APIC (PIC in 2.2) body contains encoding, format (null-terminated MIME in 2.3/2.4 or three characters in 2.2), picture type, description and image. */
function pictureFrame(frame: Buffer, version: number): Picture | null {
  let at = 1;
  if (version === 2) at += 3;
  else {
    const end = frame.indexOf(0, at);
    if (end < 0) return null;
    at = end + 1;
  }
  const type = frame[at++];
  if (frame[0] === 1 || frame[0] === 2) {
    // UTF-16 descriptions end with an aligned 00 00 pair.
    while (at + 1 < frame.length && (frame[at] !== 0 || frame[at + 1] !== 0)) at += 2;
    at += 2;
  } else {
    const end = frame.indexOf(0, at);
    if (end < 0) return null;
    at = end + 1;
  }
  return at < frame.length ? { type, data: frame.subarray(at) } : null;
}

/** Collect images from an ID3v2 tag including its 10-byte header. Skip compressed or encrypted frames. */
function id3Pictures(tag: Buffer): Picture[] {
  const version = tag[3];
  const flags = tag[5];
  let body = tag.subarray(10);
  if (flags & 0x80 && version < 4) body = resync(body);
  let at = 0;
  if (flags & 0x40 && version > 2) at = version === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4;
  const pictures: Picture[] = [];
  const head = version === 2 ? 6 : 10;
  while (at + head <= body.length) {
    const id = body.toString('latin1', at, at + (version === 2 ? 3 : 4));
    // Stop when padding (00) begins after frames.
    if (!/^[A-Z0-9]+$/.test(id)) break;
    const size = version === 2 ? body.readUIntBE(at + 3, 3) : version === 4 ? syncsafe(body, at + 4) : body.readUInt32BE(at + 4);
    const format = version === 2 ? 0 : body[at + 9];
    const start = at + head;
    if (start + size > body.length) break;
    at = start + size;
    if (id !== (version === 2 ? 'PIC' : 'APIC')) continue;
    let frame = body.subarray(start, start + size);
    if (version === 4) {
      if (format & 0x0c) continue;
      if (format & 0x40) frame = frame.subarray(1);
      if (format & 0x01) frame = frame.subarray(4);
      if (format & 0x02 || flags & 0x80) frame = resync(frame);
    } else if (version === 3) {
      if (format & 0xc0) continue;
      if (format & 0x20) frame = frame.subarray(1);
    }
    const picture = frame.length > 4 ? pictureFrame(frame, version) : null;
    if (picture) pictures.push(picture);
  }
  return pictures;
}

/** Body range of the first box of type within start to end. Null if its size exceeds the range. */
async function box(handle: FileHandle, start: number, end: number, type: string): Promise<{ start: number; end: number } | null> {
  for (let at = start; at + 8 <= end;) {
    const head = await readAt(handle, at, 16);
    if (head.length < 8) return null;
    let size = head.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      if (head.length < 16) return null;
      size = Number(head.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header || at + size > end) return null;
    if (head.toString('latin1', 4, 8) === type) return { start: at + header, end: at + size };
    at += size;
  }
  return null;
}

/** data boxes under moov/udta/meta/ilst/covr or the equivalent under moov/meta. */
async function mp4Art(handle: FileHandle, size: number): Promise<string | null> {
  const moov = await box(handle, 0, size, 'moov');
  if (!moov) return null;
  const udta = await box(handle, moov.start, moov.end, 'udta');
  const meta = (udta && await box(handle, udta.start, udta.end, 'meta')) || await box(handle, moov.start, moov.end, 'meta');
  if (!meta) return null;
  // ISO meta starts with four version and flag bytes. QuickTime starts directly with hdlr.
  const peek = await readAt(handle, meta.start, 8);
  const ilst = await box(handle, peek.toString('latin1', 4, 8) === 'hdlr' ? meta.start : meta.start + 4, meta.end, 'ilst');
  const covr = ilst && await box(handle, ilst.start, ilst.end, 'covr');
  if (!covr || covr.end - covr.start > TAG_LIMIT) return null;
  const items = await readAt(handle, covr.start, covr.end - covr.start);
  const pictures: Picture[] = [];
  // data box layout is size, 'data', 4-byte type (13 JPEG, 14 PNG), 4-byte locale and image.
  for (let at = 0; at + 16 <= items.length;) {
    const length = items.readUInt32BE(at);
    if (length < 16 || at + length > items.length) break;
    if (items.toString('latin1', at + 4, at + 8) === 'data') pictures.push({ type: 3, data: items.subarray(at + 16, at + length) });
    at += length;
  }
  return best(pictures);
}

/** Picture blocks (6) among metadata blocks after fLaC. */
async function flacArt(handle: FileHandle, start: number, size: number): Promise<string | null> {
  const pictures: Picture[] = [];
  for (let at = start + 4, last = false; !last && at + 4 <= size;) {
    const head = await readAt(handle, at, 4);
    if (head.length < 4) break;
    last = (head[0] & 0x80) !== 0;
    const length = head.readUIntBE(1, 3);
    if ((head[0] & 0x7f) === 6 && length <= TAG_LIMIT) {
      // Picture type, MIME length and MIME, description length and description, width, height, depth, color count, image length and image.
      const block = await readAt(handle, at + 4, length);
      let offset = 4;
      if (offset + 4 <= block.length) offset += 4 + block.readUInt32BE(offset);
      if (offset + 4 <= block.length) offset += 4 + block.readUInt32BE(offset) + 16;
      if (offset + 4 <= block.length) {
        const bytes = block.readUInt32BE(offset);
        if (offset + 4 + bytes <= block.length) pictures.push({ type: block.readUInt32BE(0), data: block.subarray(offset + 4, offset + 4 + bytes) });
      }
    }
    at += 4 + length;
  }
  return best(pictures);
}

/**
 * Return a cover data URL for backend-verified audio or null if missing or unreadable. Open read-only without following the final symlink.
 * Require a regular file matching the backend's size and modification time before and after reading.
 */
export async function audioArt(source: ArtSource): Promise<string | null> {
  let handle: FileHandle;
  // Windows lacks O_NOFOLLOW.
  try { handle = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return null; }
  const same = (stat: BigIntStats) => stat.isFile() && stat.size === BigInt(source.size) && String(stat.mtimeNs) === source.modified;
  try {
    if (!same(await handle.stat({ bigint: true }))) return null;
    const head = await readAt(handle, 0, 10);
    let url: string | null = null;
    let after = 0;
    if (head.length === 10 && head.toString('latin1', 0, 3) === 'ID3' && head[3] >= 2 && head[3] <= 4) {
      // Tag size excludes the 10-byte header and optional 10-byte ID3v2.4 footer.
      const length = 10 + syncsafe(head, 6);
      if (length <= TAG_LIMIT) url = best(id3Pictures(await readAt(handle, 0, length)));
      after = length + (head[3] === 4 && head[5] & 0x10 ? 10 : 0);
    }
    // Some FLAC files start with an ID3 tag.
    if (!url && (await readAt(handle, after, 4)).toString('latin1') === 'fLaC') url = await flacArt(handle, after, source.size);
    else if (!url && after === 0 && head.toString('latin1', 4, 8) === 'ftyp') url = await mp4Art(handle, source.size);
    return url && same(await handle.stat({ bigint: true })) ? url : null;
  } catch { return null; }
  finally { await handle.close().catch(() => undefined); }
}
