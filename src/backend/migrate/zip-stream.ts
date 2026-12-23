// Read large ZIP archives through file handles without additional dependencies.
// Parse the central directory and ZIP64. Stream each entry and count actual decompressed bytes to check limits, ratios and CRC.
// Use entry names only for display and external IDs. Never use them as filesystem paths.
import { isAscii } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import * as zlib from 'node:zlib';
import type { ArchiveErrorCode } from '../../shared/requests/migrate-archive';

/** Total decompressed limit of 64 GiB. */
export const ZIP_TOTAL_LIMIT = 64 * 1024 * 1024 * 1024;
/** Entry count limit. */
export const ZIP_ENTRY_LIMIT = 100_000;
/** Check ratios only for entries above this size. */
export const ZIP_RATIO_FLOOR = 1024 * 1024;
/** Maximum decompressed-to-compressed ratio. */
export const ZIP_RATIO_LIMIT = 1000;
/** Central directory size limit. */
const CENTRAL_LIMIT = 256 * 1024 * 1024;

const EOCD_SIG = 0x06054b50;
const EOCD64_LOC_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

export class ZipError extends Error {
  constructor(readonly code: ArchiveErrorCode, message?: string) { super(message ?? code); this.name = 'ZipError'; }
}

export interface ZipEntry {
  /** Entry name (path inside ZIP) for display and external IDs. */
  name: string;
  /** Lossless external key. Use name for valid UTF-8, otherwise 'hex:' plus the original name bytes in hex. */
  key: string;
  isDir: boolean;
  method: 0 | 8;
  compressedSize: number;
  size: number;
  crc: number;
  headerOffset: number;
  /** Modification time interpreted locally because ZIP lacks time zones. Zero if absent. */
  mtimeMs: number;
}

export interface ZipArchive {
  entries: ZipEntry[];
  /** Decompression stream with a caller-supplied maxBytes per entry. Failures arrive as stream error events. */
  stream(entry: ZipEntry, maxBytes: number): Readable;
  close(): Promise<void>;
}

// Use a narrow assertion for zlib.crc32 available in Node 22.2+ but absent from @types/node 22.13.
const crc32 = (zlib as unknown as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;

const invalid = (why?: string): ZipError => new ZipError('zip-invalid', why);

function safeNumber(big: bigint): number {
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('zip value too large');
  return Number(big);
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buf, done, length - done, position + done);
    if (bytesRead === 0) throw invalid('zip ends early');
    done += bytesRead;
  }
  return buf;
}

function dosTime(date: number, time: number): number {
  if (date === 0) return 0;
  const ms = new Date(((date >> 9) & 0x7f) + 1980, Math.max(0, ((date >> 5) & 0xf) - 1), Math.max(1, date & 0x1f), (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** Decode ZIP64 extra field 0x0001 for a central directory entry to replace 32-bit sentinel values. */
function zip64Extra(extra: Buffer, want: { size: boolean; csize: boolean; offset: boolean; disk: boolean }): { size?: number; csize?: number; offset?: number; disk?: number } {
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = extra.readUInt16LE(p);
    const len = extra.readUInt16LE(p + 2);
    const end = p + 4 + len;
    if (end > extra.length) throw invalid('extra field overflows');
    if (id === 0x0001) {
      let q = p + 4;
      const out: { size?: number; csize?: number; offset?: number; disk?: number } = {};
      const need = (n: number): void => { if (q + n > end) throw invalid('ZIP64 extra too short'); };
      if (want.size) { need(8); out.size = safeNumber(extra.readBigUInt64LE(q)); q += 8; }
      if (want.csize) { need(8); out.csize = safeNumber(extra.readBigUInt64LE(q)); q += 8; }
      if (want.offset) { need(8); out.offset = safeNumber(extra.readBigUInt64LE(q)); q += 8; }
      if (want.disk) { need(4); out.disk = extra.readUInt32LE(q); q += 4; }
      return out;
    }
    p = end;
  }
  if (want.size || want.csize || want.offset || want.disk) throw invalid('ZIP64 extra missing');
  return {};
}

/** Open the ZIP and read its central directory. Throw ZipError for exceeded limits or malformed data. */
export async function openZip(path: string): Promise<ZipArchive> {
  if (typeof crc32 !== 'function') throw invalid('CRC32 unavailable');
  let handle: FileHandle;
  try { handle = await open(path, 'r'); } catch (error) { throw new ZipError('read-failed', (error as Error).message); }
  try {
    const entries = await readCentral(handle);
    let sum = 0;
    for (const entry of entries) {
      sum += entry.size;
      if (sum > ZIP_TOTAL_LIMIT) throw new ZipError('zip-limit', 'total uncompressed size over limit');
      if (entry.size > ZIP_RATIO_FLOOR && entry.size > ZIP_RATIO_LIMIT * Math.max(1, entry.compressedSize)) throw new ZipError('zip-limit', 'compression ratio over limit');
    }
    const fileSize = (await handle.stat()).size;
    const state = { total: 0, closed: false };
    return {
      entries,
      stream: (entry, maxBytes) => entryStream(path, handle, fileSize, entry, maxBytes, state),
      close: async () => { state.closed = true; await handle.close().catch(() => undefined); },
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error instanceof ZipError ? error : new ZipError('read-failed', (error as Error).message);
  }
}

async function readCentral(handle: FileHandle): Promise<ZipEntry[]> {
  const fileSize = (await handle.stat()).size;
  if (fileSize < 22) throw invalid('zip too small');
  const tailLen = Math.min(fileSize, 65557);
  const tailStart = fileSize - tailLen;
  const tail = await readAt(handle, tailStart, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) { eocd = i; break; }
  }
  if (eocd < 0) throw invalid('end of central directory not found');
  let disk = tail.readUInt16LE(eocd + 4);
  let cdDisk = tail.readUInt16LE(eocd + 6);
  let onDisk = tail.readUInt16LE(eocd + 8);
  let total = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  const eocdPos = tailStart + eocd;
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || disk === 0xffff || cdDisk === 0xffff) {
    // Follow the ZIP64 locator just before the end record to EOCD64.
    if (eocdPos < 20) throw invalid('ZIP64 locator missing');
    const loc = await readAt(handle, eocdPos - 20, 20);
    if (loc.readUInt32LE(0) !== EOCD64_LOC_SIG) throw invalid('ZIP64 locator missing');
    if (loc.readUInt32LE(4) !== 0 || loc.readUInt32LE(16) > 1) throw invalid('multi-disk zip');
    const pos = safeNumber(loc.readBigUInt64LE(8));
    if (pos + 56 > eocdPos) throw invalid('bad ZIP64 record offset');
    const rec = await readAt(handle, pos, 56);
    if (rec.readUInt32LE(0) !== EOCD64_SIG) throw invalid('bad ZIP64 record');
    disk = rec.readUInt32LE(16);
    cdDisk = rec.readUInt32LE(20);
    onDisk = safeNumber(rec.readBigUInt64LE(24));
    total = safeNumber(rec.readBigUInt64LE(32));
    cdSize = safeNumber(rec.readBigUInt64LE(40));
    cdOffset = safeNumber(rec.readBigUInt64LE(48));
  }
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw invalid('multi-disk zip');
  if (total > ZIP_ENTRY_LIMIT) throw new ZipError('zip-limit', 'entry count over limit');
  if (cdSize > CENTRAL_LIMIT) throw new ZipError('zip-limit', 'central directory too large');
  if (cdOffset + cdSize > eocdPos) throw invalid('bad central directory offset');
  const cd = await readAt(handle, cdOffset, cdSize);

  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let previousStamp = -1;
  let mtimeMs = 0;
  let p = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL_SIG) throw invalid('bad central directory entry');
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const stamp = cd.readUInt32LE(p + 12); // Low 16 bits hold DOS time and high 16 bits hold the date.
    const crc = cd.readUInt32LE(p + 16);
    let csize = cd.readUInt32LE(p + 20);
    let usize = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let diskStart = cd.readUInt16LE(p + 34);
    let localOffset = cd.readUInt32LE(p + 42);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cd.length) throw invalid('central directory entry overflows');
    const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
    const name = nameBytes.toString('utf8');
    // Build a lossless key from raw bytes for non-ASCII names without bit 11 (UTF-8) or when strict decoding fails.
    let lossless = true;
    if (!isAscii(nameBytes)) {
      if ((flags & 0x800) === 0) lossless = false;
      else { try { decoder.decode(nameBytes); } catch { lossless = false; } }
    }
    const key = lossless ? name : `hex:${nameBytes.toString('hex')}`;
    const want = { size: usize === 0xffffffff, csize: csize === 0xffffffff, offset: localOffset === 0xffffffff, disk: diskStart === 0xffff };
    if (want.size || want.csize || want.offset || want.disk) {
      const z = zip64Extra(cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen), want);
      if (z.size !== undefined) usize = z.size;
      if (z.csize !== undefined) csize = z.csize;
      if (z.offset !== undefined) localOffset = z.offset;
      if (z.disk !== undefined) diskStart = z.disk;
    }
    p = next;
    if ((flags & 0x41) !== 0) throw new ZipError('zip-encrypted', 'encrypted entry');
    if (diskStart !== 0) throw invalid('multi-disk zip');
    const isDir = name.endsWith('/');
    if (method !== 0 && method !== 8) {
      if (isDir) continue; // Directory markers have no data, so ignore their compression method.
      throw invalid('unsupported compression method');
    }
    if (method === 0 && csize !== usize) throw invalid('stored entry size mismatch');
    if (localOffset + 30 > cdOffset) throw invalid('bad local header offset');
    if (stamp !== previousStamp) {
      mtimeMs = dosTime(stamp >>> 16, stamp & 0xffff);
      previousStamp = stamp;
    }
    entries.push({ name, key, isDir, method: method as 0 | 8, compressedSize: csize, size: usize, crc, headerOffset: localOffset, mtimeMs });
  }
  return entries;
}

/** Count input bytes for ratio checks. */
class Counter extends Transform {
  bytes = 0;
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void { this.bytes += chunk.length; cb(null, chunk); }
}

/** Final stage counts decompressed bytes and checks limits, ratio, size and CRC. Stop upstream streams on termination. */
class EntryGuard extends Transform {
  upstream: Readable[] = [];
  inBytes = (): number => 0;
  private out = 0;
  private crc = 0;
  constructor(private readonly entry: ZipEntry, private readonly maxBytes: number, private readonly state: { total: number }) { super(); }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.out += chunk.length;
    this.state.total += chunk.length;
    if (this.out > this.maxBytes) return cb(new ZipError('zip-limit', 'entry over limit'));
    if (this.state.total > ZIP_TOTAL_LIMIT) return cb(new ZipError('zip-limit', 'total uncompressed size over limit'));
    if (this.out > this.entry.size) return cb(invalid('uncompressed size exceeds header'));
    if (this.out > ZIP_RATIO_FLOOR && this.out > ZIP_RATIO_LIMIT * Math.max(1, this.inBytes())) return cb(new ZipError('zip-limit', 'compression ratio over limit'));
    this.crc = crc32!(chunk, this.crc) >>> 0;
    cb(null, chunk);
  }
  override _flush(cb: TransformCallback): void {
    if (this.out !== this.entry.size) return cb(invalid('uncompressed size differs from header'));
    if (this.crc !== this.entry.crc) return cb(invalid('CRC mismatch'));
    cb();
  }
  override _destroy(error: Error | null, cb: (error?: Error | null) => void): void {
    for (const s of this.upstream) s.destroy();
    cb(error);
  }
}

function entryStream(path: string, handle: FileHandle, fileSize: number, entry: ZipEntry, maxBytes: number, state: { total: number; closed: boolean }): Readable {
  const guard = new EntryGuard(entry, maxBytes, state);
  const fail = (error: unknown): void => {
    guard.destroy(error instanceof ZipError ? error : new ZipError(isZipDataError(error) ? 'zip-invalid' : 'read-failed', (error as Error).message));
  };
  void (async () => {
    if (state.closed) throw new ZipError('read-failed', 'zip already closed');
    const local = await readAt(handle, entry.headerOffset, 30);
    if (local.readUInt32LE(0) !== LOCAL_SIG) throw invalid('bad local header');
    if ((local.readUInt16LE(6) & 0x41) !== 0) throw new ZipError('zip-encrypted', 'encrypted entry');
    const start = entry.headerOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (start + entry.compressedSize > fileSize) throw invalid('entry data outside file');
    if (guard.destroyed) return;
    // Workers decompress in one pass only up to the ratio threshold. Use the same guard for size, cumulative bytes and CRC.
    if (entry.size <= ZIP_RATIO_FLOOR && entry.compressedSize <= ZIP_RATIO_FLOOR && entry.size <= maxBytes) {
      const data = await readAt(handle, start, entry.compressedSize);
      if (guard.destroyed) return;
      // zlib requires maxOutputLength of at least 1. The guard still checks for zero actual output on empty entries.
      const raw = entry.method === 8
        ? zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) })
        : data;
      guard.end(raw);
      return;
    }
    const source = entry.compressedSize === 0 ? Readable.from([]) : createReadStream(path, { start, end: start + entry.compressedSize - 1 });
    const counter = new Counter();
    guard.inBytes = () => counter.bytes;
    const upstream: Readable[] = [source, counter];
    source.on('error', fail);
    counter.on('error', fail);
    source.pipe(counter);
    if (entry.method === 8) {
      const inflate = zlib.createInflateRaw();
      inflate.on('error', fail);
      upstream.push(inflate);
      counter.pipe(inflate).pipe(guard);
    } else {
      counter.pipe(guard);
    }
    guard.upstream = upstream;
  })().catch(fail);
  return guard;
}

/** Is this a zlib data error such as Z_DATA_ERROR or Z_BUF_ERROR? */
function isZipDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('Z_') || code === 'ERR_BUFFER_TOO_LARGE');
}
