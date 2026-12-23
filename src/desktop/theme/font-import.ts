/**
 * Validate a font by its header, read its display name, weight and slant, then check once that the renderer can load it through OTS.
 * The store is independent of Electron, so callers supply the OTS check via loads (the hidden window in ./font-check for the main process).
 * Decode woff2 name and OS/2 tables asynchronously with Brotli, limiting output to prevent decompression bombs. Leave the name blank on failure and accept the font.
 */
import { createBrotliDecompress } from 'node:zlib';
import { THEME_FONT_EXTENSIONS } from '../../shared/theme-catalog';
import { requireAssets } from '../assets-native';
import { decodeFontName, NAME_MAX_BYTES, NAME_DECODE_BUDGET, type FontInfo, type FontKind } from '../../logic/font-file';

/** Cap the decoded woff2 prefix to prevent decompression bombs. Stop at the end of the name and OS/2 tables. */
const UNPACK_MAX = 128 * 1024 * 1024;
/** Cap each name and OS/2 table to prevent inflated lengths from exhausting memory when allocating buffers. */
const TABLE_MAX = 8 * 1024 * 1024;

export type FontImportResult = { ok: true; kind: FontKind; info: FontInfo } | { ok: false; code: 'bad-font' };
export type FontLoads = (bytes: Uint8Array, kind: FontKind) => Promise<boolean>;

/** Decompress sequentially, copying only overlaps with requested ranges (want) into each table buffer. Stop at the last range and throw on short input. */
function unpackTables(packed: Uint8Array, want: Array<{ tag: string; offset: number; length: number }>, need: number): Promise<Record<string, Buffer>> {
  const out = want.map(table => ({ table, buffer: Buffer.alloc(table.length) }));
  return new Promise((resolve, reject) => {
    const stream = createBrotliDecompress();
    let position = 0;
    const done = (): void => { const result: Record<string, Buffer> = {}; for (const item of out) result[item.table.tag] = item.buffer; resolve(result); };
    stream.on('data', (chunk: Buffer) => {
      for (const { table, buffer } of out) {
        const from = Math.max(table.offset, position);
        const to = Math.min(table.offset + table.length, position + chunk.byteLength);
        if (to > from) chunk.copy(buffer, from - table.offset, from - position, to - position);
      }
      position += chunk.byteLength;
      if (position >= need) { stream.destroy(); done(); }
    });
    stream.on('end', () => (position >= need ? undefined : reject(new Error('short'))));
    stream.on('error', reject);
    stream.end(packed);
  });
}

type FontApi = ReturnType<typeof requireAssets>;
type Plan = ReturnType<FontApi['fontPlan']>;

function details(bytes: Uint8Array, info: ReturnType<FontApi['fontDetails']>): FontInfo {
  const family = decodeFontName(bytes.subarray(info.offset, info.offset + info.size), info.roman).trim();
  return { family, weight: info.weight, italic: info.italic };
}

async function woff2Info(bytes: Uint8Array, plan: Plan, api: FontApi): Promise<FontInfo> {
  const none: FontInfo = { family: '', weight: 400, italic: false };
  if (!plan.data) return none;
  const ranges = [];
  if (plan.name >= 0) ranges.push({ tag: 'name', offset: plan.name, length: plan.nameSize });
  if (plan.style >= 0) ranges.push({ tag: 'OS/2', offset: plan.style, length: plan.styleSize });
  let tables: Record<string, Buffer>;
  try {
    tables = await unpackTables(bytes.subarray(plan.data, plan.data + plan.packed), ranges, plan.need);
  } catch { return none; }
  const names = tables.name ?? Buffer.alloc(0);
  const info = api.fontDetails(names, tables['OS/2'] ?? Buffer.alloc(0), NAME_MAX_BYTES, NAME_DECODE_BUDGET);
  return details(names, info);
}

export async function importFont(bytes: Uint8Array, loads: FontLoads): Promise<FontImportResult> {
  const api = requireAssets();
  const plan = api.fontPlan(bytes, UNPACK_MAX, TABLE_MAX, NAME_MAX_BYTES, NAME_DECODE_BUDGET);
  const kind = THEME_FONT_EXTENSIONS[plan.kind - 1];
  if (!kind) return { ok: false, code: 'bad-font' };
  const info = kind === 'woff2' ? await woff2Info(bytes, plan, api) : details(bytes, plan.info!);
  if (!(await loads(bytes, kind))) return { ok: false, code: 'bad-font' };
  return { ok: true, kind, info };
}
