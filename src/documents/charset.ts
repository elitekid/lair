import { isUtf8 } from 'node:buffer';
import { reader } from './native';

// The order matches csv_charset in native/documents/csv-charset.pruv. CP949 is decoded natively.
const CANDIDATES = [[null, 'CP949'], ['shift_jis', 'Shift_JIS'], ['euc-jp', 'EUC-JP'], ['gbk', 'GBK'], ['big5', 'Big5'], ['windows-1252', 'Windows-1252']] as const;
const BLOCK = 1024 * 1024;

export interface Utf8Table {
  bytes: Buffer;
  /** Set when the file was converted from a legacy encoding. */
  charset?: typeof CANDIDATES[number][1];
  /** The encoding is a guess, or some bytes did not decode. */
  unsure?: boolean;
}

/** Convert a CSV that has no BOM and is not UTF-8 with the platform decoders. Other input is returned as is. */
export function utf8Table(bytes: Buffer): Utf8Table {
  const head = bytes.length > 1 ? bytes.readUInt16BE(0) : 0;
  if (head === 0xfffe || head === 0xfeff || (head === 0xefbb && bytes[2] === 0xbf) || isUtf8(bytes)) return { bytes };
  const sample = reader.csvSample(bytes);
  const [ko, sjis, eucjp, gbk, big5, latin] = CANDIDATES.map(([label]) => {
    if (label === null) return reader.csvKorean(sample, true).toString();
    const decoder = new TextDecoder(label, { fatal: true });
    try { return decoder.decode(sample, { stream: true }); }
    catch { return ''; }
  });
  const picked = reader.csvCharset(ko, sjis, eucjp, gbk, big5, latin);
  const [label, charset] = CANDIDATES[picked >> 1];
  let unsure = picked % 2 === 1;
  if (label === null) {
    const converted = reader.csvKorean(bytes, false);
    return { bytes: converted, charset, unsure: unsure || converted.includes('\uFFFD') };
  }
  const decoder = new TextDecoder(label);
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += BLOCK) {
    const text = decoder.decode(bytes.subarray(at, at + BLOCK), { stream: at + BLOCK < bytes.length });
    unsure ||= text.includes('\uFFFD');
    parts.push(Buffer.from(text));
  }
  return { bytes: Buffer.concat(parts), charset, unsure };
}
