import { utf8Table, type Utf8Table } from './charset';
import { reader, interrupt, readTable, CELL_CUT, type Workbook } from './native';
import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { isRootEnded, isUnder, blockCount, readMeta, readPreviewHtml } from './archive';
import { csvName, unreadableTable } from './sheets';
import { DOC_LIMITS, type DocxPreview, type SheetWindow, type TextAround } from './types';
import { kindOf } from './kinds';
import type { WireKey, WireText } from '../shared/i18n/wire';

// Preview archived DOCX HTML, a window of the source table or lines around a target in a large text file.
// Table and text previews read the source directly, return its SHA-256 and report changed on an expectSource mismatch.

export async function docxPreview(dir: string): Promise<DocxPreview> {
  const meta = await readMeta(dir);
  if (!meta) return { ok: false, reason: '보관이 없어', reasonI18n: { key: 'wireWork.documents.preview.noArchive' satisfies WireKey }, html: '', blocks: 0 };
  try {
    const [html, blocks] = await Promise.all([readPreviewHtml(dir), blockCount(dir)]);
    return { ok: true, html, blocks };
  } catch { return { ok: false, reason: '이 버전은 미리보기가 없어', reasonI18n: { key: 'wireWork.documents.preview.noPreview' satisfies WireKey }, html: '', blocks: 0 }; }
}

/** Shown with a readable window, for a CSV whose encoding is unclear. */
type Warning = Pick<SheetWindow, 'reason' | 'reasonI18n'>;
interface Parsed { key: string; path: string; root?: string; sourceVersion: string; area: string; window: SheetWindow; grid?: object; warning?: Warning }
const parsedCache: Parsed[] = [];

// Avoid retaining the source. If the previous text is still available, compare every block with the file and reuse only the hash.
let recentText: { path: string; root: string; sourceVersion: string; bytes: WeakRef<Buffer> } | undefined;
export function rememberText(path: string, root: string, sourceVersion: string, bytes: Buffer): void {
  // Limit each rehash batch to eight blocks even when only the tail changed.
  if (!isRootEnded(root) && bytes.length <= 8 * READ_BLOCK) {
    recentText = { path, root, sourceVersion, bytes: new WeakRef(bytes) };
  }
}

/** Clear cached full tables with source paths under this temporary root or tagged with this root. */
export function dropParsed(root: string): number {
  let count = 0;
  if (recentText && (recentText.root === root || isUnder(recentText.path, root))) recentText = undefined;
  for (let i = parsedCache.length - 1; i >= 0; i -= 1) {
    if (parsedCache[i].root === root || isUnder(parsedCache[i].path, root)) { parsedCache.splice(i, 1); count += 1; }
  }
  return count;
}
export const parsedCacheSize = (): number => parsedCache.length;

function projectWindow(parsed: Pick<Parsed, 'sourceVersion' | 'warning'>, table: Pick<Workbook, 'window' | 'sizes'>,
  area: { row: number; col: number; rows: number; cols: number }, view: [number, number, number]): SheetWindow {
  const { row, col } = area;
  const selected = table.sizes[view[0]];
  if (!selected) return { ...emptyWindow('시트가 없어', { key: 'wireWork.documents.preview.noSheet' satisfies WireKey }), sourceVersion: parsed.sourceVersion, sheets: table.sizes };
  const { rows: totalRows, cols: totalCols } = selected;
  const [, rowCount, colCount] = view;
  const cells = Array.from({ length: rowCount }, () => Array<string>(colCount).fill(''));
  const cut: Array<[number, number]> = [];
  for (const cell of table.window) {
    cells[cell.r][cell.c] = cell.text;
    if (cell.cut) cut.push([cell.r, cell.c]);
  }
  return { ok: true, ...parsed.warning, sourceVersion: parsed.sourceVersion, sheets: table.sizes,
    sheet: selected.name, row, col, rowCount, colCount, totalRows, totalCols, cells, cut };
}

async function parsedSheets(path: string, name: string, wanted: string, area: { row: number; col: number; rows: number; cols: number }, root?: string): Promise<Parsed> {
  const info = await stat(path);
  if (info.size > DOC_LIMITS.fileBytes) {
    const mib = Math.round(DOC_LIMITS.fileBytes / 1024 / 1024);
    throw Object.assign(new Error(`파일이 ${mib} MiB 를 넘어서 표 미리보기를 하지 않아`), { i18n: { key: 'wireWork.documents.preview.tooLarge' satisfies WireKey, args: { mib } } });
  }
  const ended = (): boolean => (root !== undefined && isRootEnded(root)) || isRootEnded(path);
  if (ended()) throw Object.assign(new Error('이 임시 대화가 끝나서 읽지 않아'), { i18n: { key: 'wireWork.documents.preview.temporaryEnded' satisfies WireKey } });
  const key = JSON.stringify([root, path, name, info.size, info.mtimeMs]);
  const areaKey = JSON.stringify([wanted, area]);
  const hit = parsedCache.find(item => item.key === key && item.area === areaKey);
  if (hit) return hit;
  const prior = parsedCache.find(item => item.key === key && item.grid);
  if (prior?.grid && prior.window) {
    const { window, view } = reader.sheetWindow(prior.grid, wanted, { ...area, cut: CELL_CUT }, interrupt);
    prior.window = projectWindow(prior, { sizes: prior.window.sheets, window }, area, view);
    prior.area = areaKey;
    return prior;
  }
  const kind = kindOf(name);
  if (kind !== 'xlsx' && kind !== 'csv') throw Object.assign(new Error('표 파일이 아니야'), { i18n: { key: 'wireWork.documents.preview.notSheet' satisfies WireKey } });
  const bytes = await readFile(path);
  const source: Utf8Table = kind === 'csv' ? utf8Table(bytes) : { bytes };
  const table = await readTable(source.bytes, kind === 'xlsx', csvName(name), /\.tsv$/i.test(name), DOC_LIMITS, detail => unreadableTable(bytes, DOC_LIMITS.zipBytes, detail), area);
  if (!table) unreadableTable(bytes, DOC_LIMITS.zipBytes);
  if (ended()) throw Object.assign(new Error('이 임시 대화가 끝나서 읽지 않아'), { i18n: { key: 'wireWork.documents.preview.temporaryEnded' satisfies WireKey } });
  const sourceVersion = createHash('sha256').update(bytes).digest('hex');
  const first = wanted && table.grid ? reader.sheetWindow(table.grid, wanted, { ...area, cut: CELL_CUT }, interrupt) : table;
  const warning: Warning | undefined = source.unsure ? { reason: `${source.charset} 인코딩으로 읽었지만 글자가 깨졌을 수 있어. UTF-8 로 저장해 다시 첨부해 줘`,
    reasonI18n: { key: 'wireDocs.reason.encodingUnsure' satisfies WireKey, args: { encoding: source.charset! } } } : undefined;
  const parsed: Parsed = { key, path, ...(root ? { root } : {}), sourceVersion, area: areaKey, grid: table.grid, warning,
    window: projectWindow({ sourceVersion, warning }, { sizes: table.sizes, window: first.window }, area, first.view!) };
  parsedCache.unshift(parsed);
  parsedCache.length = Math.min(parsedCache.length, 2);
  return parsed;
}

const MAX_ROWS = 500;
const MAX_COLS = 100;

export interface SheetWindowRequest { path: string; name: string; sheet?: string; row?: number; col?: number; rows?: number; cols?: number; expectSource?: string; root?: string }

const emptyWindow = (reason: string, reasonI18n?: WireText): SheetWindow => ({ ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), sheets: [], sheet: '', row: 1, col: 1, rowCount: 0, colCount: 0, totalRows: 0, totalCols: 0, cells: [], cut: [] });

export async function sheetWindow(request: SheetWindowRequest): Promise<SheetWindow> {
  const row = Math.max(1, Math.floor(request.row ?? 1));
  const col = Math.max(1, Math.floor(request.col ?? 1));
  const wantRows = Math.min(MAX_ROWS, Math.max(1, Math.floor(request.rows ?? 200)));
  const wantCols = Math.min(MAX_COLS, Math.max(1, Math.floor(request.cols ?? 50)));
  let parsed: Parsed;
  try { parsed = await parsedSheets(request.path, request.name, request.sheet ?? '', { row, col, rows: wantRows, cols: wantCols }, request.root); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? emptyWindow('파일이 없어', { key: 'wireWork.documents.preview.fileMissing' satisfies WireKey })
      : emptyWindow((error as Error).message, (error as { i18n?: WireText }).i18n);
  }
  if (request.expectSource && request.expectSource !== parsed.sourceVersion) return { ...emptyWindow('changed'), sourceVersion: parsed.sourceVersion, sheets: parsed.window.sheets };
  return parsed.window;
}

export interface TextAroundRequest { path: string; line: number; before?: number; after?: number; maxBytes?: number; expectSource?: string }

const READ_BLOCK = 1024 * 1024;
const failAround = (reason: string, extra: Partial<TextAround> = {}): TextAround =>
  ({ ok: false, reason, totalLines: 0, from: 0, to: 0, target: 0, text: '', truncated: false, bytes: 0, ...extra });

/** Default to 200 lines on either side of the target, up to 256 KiB. Compute the hash, line count and line offsets in one pass. */
export async function textAround(request: TextAroundRequest): Promise<TextAround> {
  const before = Math.max(0, request.before ?? 200);
  const after = Math.max(0, request.after ?? 200);
  const maxBytes = request.maxBytes ?? 256 * 1024;
  let file;
  try { file = await open(request.path, 'r'); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? failAround('파일이 없어', { reasonI18n: { key: 'wireWork.documents.preview.fileMissing' satisfies WireKey } })
      : failAround('파일을 열지 못했어', { reasonI18n: { key: 'wireWork.documents.preview.openFailed' satisfies WireKey } });
  }
  try {
    const target = Math.max(1, Math.floor(request.line));
    const hash = createHash('sha256');
    const recent = recentText?.path === request.path ? recentText : undefined;
    let original = recent?.bytes.deref();
    let offsetRead = 0;
    const scan = new reader.AroundScan(target, before, after, maxBytes);
    // Hash and count lines in the previous block while reading the next within the same memory budget.
    const half = READ_BLOCK / 2;
    const buffer = Buffer.allocUnsafeSlow(READ_BLOCK);
    let current = buffer.subarray(0, half);
    let spare = buffer.subarray(half);
    let { bytesRead } = await file.read(current);
    while (bytesRead) {
      const next = file.read(spare);
      try {
        const data = current.subarray(0, bytesRead);
        if (original && !original.subarray(offsetRead, offsetRead + bytesRead).equals(data)) {
          // If the file changed, rehash the matching prefix too.
          hash.update(original.subarray(0, offsetRead));
          original = undefined;
        }
        if (!original) hash.update(data);
        scan.feed(data);
        offsetRead += bytesRead;
      } finally {
        bytesRead = (await next).bytesRead;
      }
      const prev = current;
      current = spare;
      spare = prev;
    }
    if (original && offsetRead < original.length) hash.update(original.subarray(0, offsetRead));
    const sourceVersion = original && recent && offsetRead === original.length ? recent.sourceVersion : hash.digest('hex');
    if (request.expectSource && request.expectSource !== sourceVersion) return failAround('changed', { sourceVersion });
    const [offset, length] = scan.range();
    const window = original ? original.subarray(offset, offset + length) : Buffer.allocUnsafe(length);
    for (let done = 0; !original && done < length;) {
      const { bytesRead } = await file.read(window, done, length - done, offset + done);
      if (!bytesRead) return failAround('changed');
      done += bytesRead;
    }
    const result = scan.finish(window, interrupt);
    if (!result.target) return failAround('그 줄이 파일 끝을 넘었어', { sourceVersion, totalLines: result.totalLines, reasonI18n: { key: 'wireWork.documents.preview.linePastEnd' satisfies WireKey } });
    return { ok: true, sourceVersion, totalLines: result.totalLines, from: result.from, to: result.to, target: result.target,
      text: result.text, truncated: result.truncated, bytes: result.bytes, targetIncluded: true, ...(result.targetTruncated ? { targetTruncated: true } : {}) };
  } finally { await file.close(); }
}
