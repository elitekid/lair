import { DOC_INTERRUPT, type DocLimits } from './types';
import { join } from 'node:path';
import { workerData } from 'node:worker_threads';
import type { SearchIndex } from './search';

// Native search attaches term positions on the first query. This reference keeps them alive.
export interface PackedIndex { bytes: Buffer }

export interface PackedArchive {
  bin: Buffer;
  table: Buffer;
  index: Buffer;
  count: number;
  chars: number;
  blockTable?: Buffer;
  preview?: Buffer;
  dropped?: [number, number];
}

export interface Workbook {
  view?: [number, number, number];
  grid?: object;
  archive?: PackedArchive;
  name: string;
  window: { r: number; c: number; text: string; cut: boolean }[];
  sizes: { name: string; rows: number; cols: number }[];
  stopped: number;
  row: number;
  byCells: boolean;
}

export const CELL_CUT = 200;

export interface PdfImage { width: number; height: number; kind: number; data: Buffer }

type PageCount = { page: number; count: number };
export interface ChunkTable {
  heads(): string;
  select(first: number, last: number): { heads: string; start: number; end: number; cuts: Uint32Array };
}

interface DocumentReader {
  archiveVictims(): number[];
  archiveRecent(size: number): boolean;
  archiveIndex(samples: Float64Array): number;
  archiveSkip(count: number, first: string, keep: string): boolean;
  archiveEvict(names: string[], rows: Float64Array, keep: string, now: number, limit: number): number[];
  archiveFinish(search: InstanceType<DocumentReader['DocumentSearch']>, budget: number, limit: number, flag: Buffer): Float64Array;
  ChunkTable: new (bytes: Buffer, flag: Buffer) => ChunkTable;
  docxPreview(table: Buffer, flag: Buffer): number;
  clipSheet(width: number, height: number, background: Buffer, count: number, decode: (i: number) => {
    x: number; y: number; w: number; h: number; sw: number; sh: number; data: Buffer;
    strips: { left: number; top: number; w: number; h: number; x: number; y: number; glyphs: Buffer }[];
  }): Buffer;
  AroundScan: new (line: number, before: number, after: number, maxBytes: number) => {
    feed(block: Buffer): void;
    range(): [number, number];
    finish(window: Buffer, interrupt: Buffer): {
      totalLines: number; from: number; to: number; target: number; text: string; truncated: boolean; bytes: number; targetTruncated?: true;
    };
  };
  shrinkJpeg(bytes: Buffer, attachment: boolean, flag: Buffer,
    decode: (orientation: number, w: number, h: number) => { width: number; height: number; data?: Buffer; encoded?: Buffer },
    encode: (image: { w: number; h: number; data: Buffer }) => Buffer): Buffer | null;
  looksBinary(data: Buffer): boolean;
  csvSample(bytes: Buffer): Buffer;
  csvKorean(bytes: Buffer): Buffer;
  csvCharset(ko: string, sjis: string, eucjp: string, gbk: string, big5: string, latin: string,
    jisCommon: string, gbCommon: string, big5Common: string, tiny: boolean): number;
  readOcr(text: string, score: number, below: number, flag: Buffer, limit?: number, budget?: number):
    { text: string; confidence: number; blurry: boolean; packed?: PackedArchive; empty: boolean };
  imagePixels(w: number, h: number, kind: number, data: Buffer, limit: number, flag: Buffer): { w: number; h: number; data: Buffer } | null;
  DocumentSearch: new (query: string, minimum: number) => {
    add(position: number, index: SearchIndex | PackedIndex, table: ChunkTable, flag: Buffer): void;
  };
  readVision(boxes: Float64Array, texts: string[], below: number, flag: Buffer, limit?: number, budget?: number):
    ReturnType<DocumentReader['readOcr']>;
  readPdf(bytes: Buffer, limit: number, chars: number, pages: number, flag: Buffer, minimum: number): (PackedArchive & { pages: number; imageNotes?: PageCount[] }) | { pages: number; readable: number; source: object } | 1 | 2 | 3 | null;
  PdfDocument: new (total: number, pages: number, minimum: number, limit: number, tiny: number, cap: number, below: number) => {
    last: number;
    paint(bytes: Buffer, source: object, flag: Buffer): {
      ocr: boolean; images: PdfImage[]; failed: boolean;
    } | null;
    supply(data: { texts: string[]; scores: number[]; failed: boolean }): void;
    finish(max: number, chars: number, flag: Buffer): {
      packed: PackedArchive; imageNotes: PageCount[]; overCap: PageCount[]; tinyNotes: PageCount[]; lost: PageCount[];
      skippedCount: boolean; unreadable: number[]; blurry: number[]; blank: number[]; ocrSkipped: number[];
      units: number; confidenceSum: number;
    };
  };
  sheetWindow(grid: object, wanted: string, area: Area & { cut: number }, flag: Buffer): { view: [number, number, number]; window: Workbook['window'] };
  readTable(bytes: Buffer, req: Area & { zip: number; deadline?: number; name: string; tab: boolean; xlsx: boolean; cut: number; max: number; cells: number; chars: number },
    flag: Buffer, decimal: (n: number, digits: number) => string,
    utc: (value: number | string) => number[]): Workbook | null;
  readText(bytes: Buffer, chunk: number, chars: number, interrupt: Buffer): PackedArchive & { lines: number; kept: number; encoding: string };
  readWord(bytes: Buffer, zip: number, chunk: number, chars: number, interrupt: Buffer): (PackedArchive & { blocks: number; images: number }) | string | null;
}

export const reader: DocumentReader = require(join(__dirname, 'native', `documents-${process.platform}-${process.arch}.node`));
export const interrupt = Buffer.from(workerData?.interrupt?.buffer ?? new SharedArrayBuffer(1));

// If completion races with cancellation, the first state change wins.
export const extractionCancelled = Symbol('extractionCancelled');
function beginExtraction(): void {
  const { idle, extracting } = DOC_INTERRUPT;
  if (Atomics.compareExchange(interrupt, 0, idle, extracting) !== idle) throw extractionCancelled;
}

function finishExtraction(): void {
  const { idle, cancel } = DOC_INTERRUPT;
  if (Atomics.exchange(interrupt, 0, idle) === cancel) throw extractionCancelled;
}

export function extractNative<T>(run: () => T): T {
  beginExtraction();
  try { return run(); }
  finally { finishExtraction(); }
}

interface Area { row: number; col: number; rows: number; cols: number }

export function readWord(bytes: Buffer, limits: DocLimits) {
  return reader.readWord(bytes, limits.zipBytes, limits.chunkChars, limits.chars, interrupt);
}

type TableFail = (detail: string) => never;

export function readTable(bytes: Buffer, xlsx: boolean, name: string, tab: boolean, limits: DocLimits, fail: TableFail,
  area: Area = { row: 0, col: 0, rows: 0, cols: 0 }, deadline?: number) {
  try {
    return reader.readTable(bytes, {
      name, xlsx, tab, zip: limits.zipBytes, deadline, ...area, cut: CELL_CUT, max: limits.chunkChars, cells: limits.cells, chars: limits.chars,
    }, interrupt, (n, digits) => String(Number(n.toPrecision(digits))), value => {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? [] : [date.getUTCFullYear(), date.getUTCMonth() + 1,
        date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
    });
  } catch (error) {
    if (!xlsx || Atomics.load(interrupt, 0) === DOC_INTERRUPT.cancel) throw error;
    fail((error as Error).message);
  }
}
