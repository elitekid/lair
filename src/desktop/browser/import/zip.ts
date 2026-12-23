// Read .csv files in ZIP archives using only the central directory.
import * as zlib from 'node:zlib';
import { ImportFailure } from './protocol';

const MAX_OUTPUT = 100 * 1024 * 1024;
const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const bad = (): ImportFailure => new ImportFailure('bad-file');

/** Locate EOCD from the end of the file. */
function findEocd(file: Buffer): number {
  const stop = Math.max(0, file.length - 65557);
  for (let i = file.length - 22; i >= stop; i--) if (file.readUInt32LE(i) === EOCD_SIG) return i;
  throw bad();
}

/** Return .csv entry contents in sequence. Report malformed archives as bad-file. */
export function csvEntries(file: Buffer): Buffer[] {
  const crc32 = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof crc32 !== 'function') throw bad();

  const eocd = findEocd(file);
  const disk = file.readUInt16LE(eocd + 4);
  const cdDisk = file.readUInt16LE(eocd + 6);
  const onDisk = file.readUInt16LE(eocd + 8);
  const total = file.readUInt16LE(eocd + 10);
  const cdSize = file.readUInt32LE(eocd + 12);
  const cdOffset = file.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad();
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw bad();
  if (cdOffset + cdSize > eocd) throw bad();

  const out: Buffer[] = [];
  let produced = 0;
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > eocd || file.readUInt32LE(p) !== CENTRAL_SIG) throw bad();
    const flags = file.readUInt16LE(p + 8);
    const method = file.readUInt16LE(p + 10);
    const crc = file.readUInt32LE(p + 16);
    const csize = file.readUInt32LE(p + 20);
    const usize = file.readUInt32LE(p + 24);
    const nameLen = file.readUInt16LE(p + 28);
    const extraLen = file.readUInt16LE(p + 30);
    const commentLen = file.readUInt16LE(p + 32);
    const diskStart = file.readUInt16LE(p + 34);
    const localOffset = file.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > eocd) throw bad();
    const name = file.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!name.toLowerCase().endsWith('.csv')) continue;

    // Reject sentinel values, encryption and split archives.
    if (csize === 0xffffffff || usize === 0xffffffff || localOffset === 0xffffffff || diskStart === 0xffff) throw bad();
    if ((flags & 1) !== 0 || diskStart !== 0) throw bad();
    if (method !== 0 && method !== 8) throw bad();
    if (usize > MAX_OUTPUT || produced + usize > MAX_OUTPUT) throw bad();

    if (localOffset + 30 > file.length || file.readUInt32LE(localOffset) !== LOCAL_SIG) throw bad();
    const start = localOffset + 30 + file.readUInt16LE(localOffset + 26) + file.readUInt16LE(localOffset + 28);
    const end = start + csize;
    if (end > file.length) throw bad();

    // Use central directory sizes regardless of bit 3.
    const data = file.subarray(start, end);
    let content: Buffer;
    if (method === 0) {
      if (csize !== usize) throw bad();
      content = data;
    } else {
      try { content = zlib.inflateRawSync(data, { maxOutputLength: MAX_OUTPUT }); } catch { throw bad(); }
    }
    if (content.length !== usize) throw bad();
    if ((crc32(content) >>> 0) !== crc) throw bad();
    produced += content.length;
    out.push(content);
  }
  return out;
}
