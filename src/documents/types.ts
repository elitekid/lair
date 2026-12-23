// Shared types for the document worker and backend client. Does not load heavy dependencies.
import { DOC_FILE_BYTES } from '../shared/document-limits';
import type { WireText, WireTexts } from '../shared/i18n/wire';

/** Detected format. For unknown extensions, inspect the file to determine whether it is text. */
export type DocKind = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'text' | 'image' | 'unknown' | 'unsupported';
/** Queued, reading, done, partial, failed, or unsupported. */
export type DocState = 'queued' | 'reading' | 'done' | 'partial' | 'failed' | 'unsupported';

// One byte shared with the document worker. The low bits carry Pruv cancellation signals.
export const DOC_INTERRUPT = { idle: 0, cancel: 1, extracting: 2, ocr: 4, stopOcr: 6, reading: 8, stopRead: 10 } as const;

/** Read request owner. If a session is specified, only its work can be cancelled. Temporary owners write only to temporary archives. */
export interface DocOwner { sessionId?: string; temporary?: boolean; projectId?: string; sourceId?: string }

/** Extraction version reference. Uses root when set, otherwise the permanent cacheDir. */
export interface DocRef { version: string; root?: string }

/** Source location referenced by a chunk or evidence. */
export type DocLoc =
  | { kind: 'page'; page: number }
  | { kind: 'block'; from: number; to: number }
  | { kind: 'cells'; sheet: string; range: string; row1: number; row2: number; col1: number; col2: number }
  | { kind: 'lines'; from: number; to: number }
  | { kind: 'image' };

export interface DocOcrInfo { confidence: number; blurry: boolean }

/** Chunk metadata. Numbers start at 1 and remain stable within an extraction version. */
export interface DocChunkInfo { n: number; loc: DocLoc; chars: number; ocr?: DocOcrInfo }
export interface DocChunk extends DocChunkInfo { text: string }

/** Display key for unitI18n; unit is shown as-is when absent. */
export interface DocProgress { done: number; total: number; unit: string; unitI18n?: WireText }

/** Read status returned by notifications and queries. */
export interface DocStatus {
  id: string;
  name: string;
  kind: DocKind;
  state: DocState;
  progress?: DocProgress;
  /** Source version (SHA-256 of the bytes read) */
  sourceVersion?: string;
  /** Extraction version derived from source and extractor versions as 64 hex digits */
  version?: string;
  ref?: DocRef;
  /** Whether the result came directly from the archive */
  reused?: boolean;
  chunkCount?: number;
  charCount?: number;
  /** Location type */
  locKind?: DocLoc['kind'];
  pages?: number;
  blocks?: number;
  lines?: number;
  sheets?: Array<{ name: string; rows: number; cols: number }>;
  /** Human-readable missing ranges for partial results */
  missing: string[];
  /** Display keys aligned with missing, with null for unkeyed entries. Omit the field if no keys exist. */
  missingI18n?: WireTexts;
  /** Reading notes such as image counts per page or low recognition confidence */
  notes: string[];
  /** Display keys aligned one-to-one with notes */
  notesI18n?: WireTexts;
  /** Reason for failed, unsupported or partial results */
  reason?: string;
  /** Display key for reason */
  reasonI18n?: WireText;
  cancelled?: boolean;
  ocr?: { units: number; confidence: number; blurry: number };
  size?: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface DocJob {
  id: string;
  /** Resolves to the final state even on failure. Never rejects. */
  done: Promise<DocStatus>;
}

export interface DocHit {
  ref: DocRef;
  n: number;
  loc: DocLoc;
  chars: number;
  score: number;
  text: string;
  ocr?: DocOcrInfo;
}

export interface DocSearchResult {
  hits: DocHit[];
  /** Number of chunks above the minimum score */
  matched: number;
  /** Number of chunks omitted due to the character budget */
  skipped: number;
  usedChars: number;
  /** Versions unavailable due to missing or corrupt archives */
  missingRefs: DocRef[];
}

export interface DocxPreview {
  ok: boolean;
  reason?: string;
  reasonI18n?: WireText;
  html: string;
  blocks: number;
}

export interface SheetWindow {
  ok: boolean;
  reason?: string;
  reasonI18n?: WireText;
  /** SHA-256 of bytes read. A mismatch with expectSource gives ok=false, reason='changed'. */
  sourceVersion?: string;
  sheets: Array<{ name: string; rows: number; cols: number }>;
  sheet: string;
  /** One-based window origin and actual row and column counts returned */
  row: number;
  col: number;
  rowCount: number;
  colCount: number;
  totalRows: number;
  totalCols: number;
  cells: string[][];
  /** Truncated cells as zero-based [row, column] pairs within the window */
  cut: Array<[number, number]>;
}

export interface TextAround {
  ok: boolean;
  reason?: string;
  reasonI18n?: WireText;
  sourceVersion?: string;
  totalLines: number;
  /** Inclusive one-based range of returned lines */
  from: number;
  to: number;
  target: number;
  text: string;
  /** Whether the byte limit truncated surrounding text or the target line */
  truncated: boolean;
  bytes: number;
  /** Whether text includes the target line. Always true on success, even if the line exceeds the limit and is truncated. */
  targetIncluded?: boolean;
  /** The target line alone exceeded the byte limit and lost its tail. */
  targetTruncated?: boolean;
}

export interface DocLimits {
  fileBytes: number;
  pdfPages: number;
  ocrPages: number;
  ocrPageMs: number;
  jobMs: number;
  zipBytes: number;
  chars: number;
  cells: number;
  /** Total chunks per project. The worker reports the count and the caller checks it. */
  projectChunks: number;
  /** Maximum pixels per OCR image */
  imagePixels: number;
  chunkChars: number;
}

export const DOC_LIMITS: DocLimits = {
  fileBytes: DOC_FILE_BYTES,
  pdfPages: 2000,
  ocrPages: 100,
  ocrPageMs: 60_000,
  jobMs: 15 * 60_000,
  zipBytes: 300 * 1024 * 1024,
  chars: 10_000_000,
  cells: 1_000_000,
  projectChunks: 20_000,
  imagePixels: 25_000_000,
  chunkChars: 1500,
};

export const CACHE_LIMIT_BYTES = 1024 * 1024 * 1024;
/** Non-whitespace character threshold for identifying scanned pages */
export const SCAN_PAGE_CHARS = 20;
/** Confidence threshold for flagging blurry text */
export const BLURRY_BELOW = 60;
