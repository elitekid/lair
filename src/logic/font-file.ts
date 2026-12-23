/**
 * Detect the format from the first four bytes regardless of extension and read the display name, weight and italic flag.
 * Return null for WOFF1, TTC collections and other unsupported formats. No file I/O, Electron or decompression here. Callers supply decompressed WOFF2 tables.
 * This is a preliminary filter. The rendering engine uses OTS to check that the font actually opens.
 */

import type { THEME_FONT_EXTENSIONS } from '../shared/theme-catalog';

export type FontKind = typeof THEME_FONT_EXTENSIONS[number];

export function sniffFont(bytes: Uint8Array): FontKind | null {
  if (bytes.byteLength < 12) return null;
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (tag === 'wOF2') return 'woff2';
  if (tag === 'OTTO') return 'otf';
  if (tag === 'true' || (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) return 'ttf';
  return null;
}

export interface FontInfo { family: string; weight: number; italic: boolean }

const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const NAME_MAX_BYTES = 512;
export const NAME_DECODE_BUDGET = 64 * 1024;

/** Unicode mapping for Mac Roman 0x80–0xFF. Values through 0x7F are ASCII. */
const MAC_ROMAN_HIGH = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';
const macRoman = (raw: Uint8Array): string => { let text = ''; for (const byte of raw) text += byte < 0x80 ? String.fromCharCode(byte) : MAC_ROMAN_HIGH[byte - 0x80]; return text; };

/** Read only the selected name from the source, preserving odd lengths and unpaired UTF-16 code units. */
export function decodeFontName(raw: Uint8Array, roman: boolean): string {
  if (roman) return macRoman(raw);
  let text = '';
  for (let i = 0; i + 1 < raw.length; i += 2) text += String.fromCharCode((raw[i] << 8) | raw[i + 1]);
  return text;
}

/** Read the family from name (prefer ID 16 over 1). Decode platform 0 and platform 3 encodings 0/1/10 as UTF-16BE, platform 1 encoding 0 as Mac Roman. Skip other records and return an empty string if none qualify. */
function readName(table: Uint8Array): string {
  if (table.byteLength < 6) return '';
  const dv = view(table);
  const count = dv.getUint16(2);
  const stringsAt = dv.getUint16(4);
  const best: Record<number, string> = {};
  let budget = NAME_DECODE_BUDGET;
  for (let index = 0; index < count && 6 + (index + 1) * 12 <= table.byteLength; index += 1) {
    const at = 6 + index * 12;
    const platform = dv.getUint16(at);
    const encoding = dv.getUint16(at + 2);
    const nameId = dv.getUint16(at + 6);
    const length = dv.getUint16(at + 8);
    const offset = stringsAt + dv.getUint16(at + 10);
    // Cap each name and total decoding work so thousands of references to the same text cannot amplify the cost.
    if ((nameId !== 1 && nameId !== 16) || length > NAME_MAX_BYTES || offset + length > table.byteLength) continue;
    budget -= length;
    if (budget < 0) break;
    const raw = table.subarray(offset, offset + length);
    const roman = platform === 1 && encoding === 0;
    if (!roman && platform !== 0 && !(platform === 3 && (encoding === 0 || encoding === 1 || encoding === 10))) continue;
    const text = decodeFontName(raw, roman);
    // Prefer Unicode names.
    if (text && (!best[nameId] || platform !== 1)) best[nameId] = text;
  }
  return (best[16] ?? best[1] ?? '').trim();
}

/** Map table tags to bytes. Only name and OS/2 are needed. */
export type FontTables = Partial<Record<'name' | 'OS/2', Uint8Array>>;

/** Read display metadata from table bytes. Fall back to an empty name, weight 400 and upright style. */
export function readFontInfo(tables: FontTables): FontInfo {
  const os2 = tables['OS/2'];
  let weight = 400;
  let italic = false;
  if (os2 && os2.byteLength >= 64) {
    const dv = view(os2);
    const klass = dv.getUint16(4);
    if (klass >= 1 && klass <= 1000) weight = klass;
    italic = (dv.getUint16(62) & 1) === 1;
  }
  return { family: tables.name ? readName(tables.name) : '', weight, italic };
}

/** Extract name and OS/2 from the TrueType or OpenType directory, skipping out-of-bounds tables. */
export function sfntTables(bytes: Uint8Array): FontTables {
  const out: FontTables = {};
  if (bytes.byteLength < 12) return out;
  const dv = view(bytes);
  const count = dv.getUint16(4);
  for (let index = 0; index < count && 12 + (index + 1) * 16 <= bytes.byteLength; index += 1) {
    const at = 12 + index * 16;
    const tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    if (tag !== 'name' && tag !== 'OS/2') continue;
    const offset = dv.getUint32(at + 8);
    const length = dv.getUint32(at + 12);
    if (offset + length <= bytes.byteLength) out[tag] = bytes.subarray(offset, offset + length);
  }
  return out;
}

export interface Woff2Layout {
  /** Offset and length of the compressed table stream. */
  dataAt: number;
  dataLength: number;
  /** Locations of untransformed name and OS/2 tables in the decompressed stream. */
  tables: Array<{ tag: 'name' | 'OS/2'; offset: number; length: number }>;
}

const KNOWN_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];

/** Parse the WOFF2 header and directory to locate name and OS/2 after decompression. Return null for invalid input. */
export function woff2Layout(bytes: Uint8Array): Woff2Layout | null {
  if (bytes.byteLength < 48) return null;
  const dv = view(bytes);
  const numTables = dv.getUint16(12);
  const compressed = dv.getUint32(20);
  let at = 48;
  let offset = 0;
  const tables: Woff2Layout['tables'] = [];
  const base128 = (): number | null => {
    let value = 0;
    for (let i = 0; i < 5; i += 1) {
      if (at >= bytes.byteLength) return null;
      const byte = bytes[at];
      at += 1;
      value = value * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    return null;
  };
  for (let index = 0; index < numTables; index += 1) {
    if (at >= bytes.byteLength) return null;
    const flags = bytes[at];
    at += 1;
    const known = flags & 0x3f;
    let tag: string;
    if (known === 63) {
      if (at + 4 > bytes.byteLength) return null;
      tag = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
      at += 4;
    } else tag = KNOWN_TAGS[known] ?? '';
    const origLength = base128();
    if (origLength === null) return null;
    // Version 0 transforms glyf and loca by default, adding a length field. For other tables it means no transform.
    const version = flags >> 6;
    const transformed = tag === 'glyf' || tag === 'loca' ? version === 0 : version !== 0;
    let length = origLength;
    if (transformed) {
      const transformLength = base128();
      if (transformLength === null) return null;
      length = transformLength;
    }
    if ((tag === 'name' || tag === 'OS/2') && !transformed) tables.push({ tag, offset, length });
    offset += length;
  }
  return { dataAt: at, dataLength: compressed, tables };
}
