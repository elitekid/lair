import { isUtf8 } from 'node:buffer';
import { reader } from './native';

// The order matches csv_charset in native/documents/csv-charset.pruv. CP949 is decoded natively.
const CANDIDATES = [[null, 'CP949'], ['shift_jis', 'Shift_JIS'], ['euc-jp', 'EUC-JP'], ['gbk', 'GBK'], ['big5', 'Big5'], ['windows-1252', 'Windows-1252']] as const;
const BLOCK = 1024 * 1024;

// The ideographs an encoding lists first because they are frequent: JIS level 1, GB 2312 level 1, Big5 frequent.
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
function block(label: string, leads: number[], trails: number[]): string {
  const pairs = leads.flatMap(lead => trails.flatMap(trail => [lead, trail]));
  return new TextDecoder(label).decode(Uint8Array.from(pairs)).replace(/[\x00-\u2fff\ue000-\uffff]/g, '');
}
let common: [string, string, string] | undefined;
const frequent = () => common ??= [
  block('shift_jis', span(0x89, 0x97), [...span(0x40, 0x7e), ...span(0x80, 0xfc)]),
  block('gbk', span(0xb0, 0xd7), span(0xa1, 0xfe)),
  block('big5', span(0xa4, 0xc6), [...span(0x40, 0x7e), ...span(0xa1, 0xfe)]),
];
// Windows-1252 text that was most likely saved as something else: another single-byte encoding (Central
// European, Turkish, Mac Roman) or UTF-8 with damaged bytes. Unused bytes, UTF-8 pairs, a symbol or a
// capital inside a word, Turkish ş read as þ, and Czech ř read as ø.
const NOT_LATIN = /[\x80-\x9f]|[ÃÂ][\xa0-\xbf€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]|\p{Ll}(?![\x00-\x7f])\p{Lu}|\p{L}(?![\x00-\x7f])\p{Lu}\p{Ll}|\p{L}[¢¥§³¹¿†‡¼½¾]\p{L}|£(?![\x00-\x7f])\p{Ll}|\p{L}þ(?![aáeéiíoóuúyýæörjv])|ø[áíéý]/u;
// Symbols and capital Cyrillic or Greek decode as halfwidth kana alone in Shift_JIS.
const HALFWIDTH_ONLY = /^[\x00-\x7f\uff61-\uff9f\ufffd]*$/;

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
  const [ko, sjis, eucjp, gbk, big5, latin] = CANDIDATES.map(([label]) =>
    label === null ? reader.csvKorean(sample).toString() : new TextDecoder(label).decode(sample, { stream: true }));
  const text = sample.toString('latin1');
  const tiny = (text.match(/[\x80-\xff]/g)?.length ?? 0) < 6 && /[\x80-\xff]{2}/.test(text);
  const picked = reader.csvCharset(ko, sjis, eucjp, gbk, big5, latin, ...frequent(), tiny);
  const [label, charset] = CANDIDATES[picked >> 1];
  let unsure = picked % 2 === 1 || (charset === 'Windows-1252' && NOT_LATIN.test(latin)) || (charset === 'Shift_JIS' && HALFWIDTH_ONLY.test(sjis));
  if (label === null) {
    const converted = reader.csvKorean(bytes);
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
