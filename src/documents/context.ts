import type { ChunkDraft } from './chunker';
import type { BlockRow } from './archive';
import type { PackedArchive } from './native';
import type { DocLimits, DocLoc, DocStatus } from './types';
import type { WireKey, WireText, WireTexts } from '../shared/i18n/wire';

/**
 * Carries a key and arguments. Check only key names at compile time so worker messages do not include the full translation catalog.
 * Arguments are language-neutral: numbers, file or sheet names, external error text, and page or line ranges.
 */
export function docText(key: WireKey, args?: Record<string, string | number>): WireText {
  return args && Object.keys(args).length ? { key, args: { ...args } } : { key };
}

/** Thrown when processing one file exceeds 15 minutes. */
export class JobTimeout extends Error {
  readonly i18n: WireText = docText('wireDocs.error.jobTimeout');
  constructor() { super('한 파일 작업 시간(15분)을 넘었어'); }
}

/** Human-readable file read failure. Includes a key when the app defined the reason; message remains unchanged. */
export class Unreadable extends Error {
  readonly i18n?: WireText;
  constructor(message: string, i18n?: WireText) {
    super(message);
    if (i18n) this.i18n = i18n;
  }
}

export interface ExtractContext {
  name: string;
  limits: DocLimits;
  deadline: number;
  /** Display key for unit, or show unit as-is when absent. */
  progress(done: number, total: number, unit: string, unitI18n?: WireText): void;
  /** Throws JobTimeout when the time limit is exceeded. */
  check(): void;
}

/** Extraction result. extract.ts creates the archive and status. */
export interface Draft {
  packed?: PackedArchive;
  chunks: ChunkDraft[];
  locKind: DocLoc['kind'];
  notes: string[];
  /** Display keys parallel to notes; null for entries without keys. Populated only by addNote. */
  notesI18n?: WireTexts;
  missing: string[];
  /** Display keys parallel to missing. Populated only by addMissing. */
  missingI18n?: WireTexts;
  /** Reason for partial extraction when content is missing. */
  partialReason?: string;
  partialReasonI18n?: WireText;
  pages?: number;
  blocks?: number;
  lines?: number;
  sheets?: DocStatus['sheets'];
  blockTable?: BlockRow[];
  previewHtml?: string;
  ocr?: { units: number; confidenceSum: number; blurry: number };
}

/** Called before appending to list; returns a parallel key array, or undefined if there are no keys. */
function padded(list: string[], pairs: WireTexts | undefined, i18n: WireText | undefined): WireTexts | undefined {
  if (!pairs && !i18n) return undefined;
  const out = pairs ?? [];
  while (out.length < list.length) out.push(null);
  return out;
}

/** Append a note and its matching key. */
export function addNote(draft: Draft, text: string, i18n?: WireText): void {
  const pairs = padded(draft.notes, draft.notesI18n, i18n);
  draft.notes.push(text);
  if (pairs) { pairs.push(i18n ?? null); draft.notesI18n = pairs; }
}

/** Append a missing range and its matching key. */
export function addMissing(draft: Draft, text: string, i18n?: WireText): void {
  const pairs = padded(draft.missing, draft.missingI18n, i18n);
  draft.missing.push(text);
  if (pairs) { pairs.push(i18n ?? null); draft.missingI18n = pairs; }
}

/** Set the partial extraction reason and its key. */
export function setPartialReason(draft: Draft, text: string, i18n?: WireText): void {
  draft.partialReason = text;
  if (i18n) draft.partialReasonI18n = i18n;
  else delete draft.partialReasonI18n;
}

const RANGE_TEXT_LIMIT = 400;

/** Format ascending page, line, or block numbers without unit words. Truncate at a range boundary over 400 characters and append ", …". */
export function numberRanges(numbers: number[]): string {
  const out: string[] = [];
  let length = 0;
  for (let i = 0; i < numbers.length;) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j += 1;
    const part = j > i ? `${numbers[i]}-${numbers[j]}` : `${numbers[i]}`;
    length += (out.length ? 2 : 0) + part.length;
    out.push(part);
    if (length > RANGE_TEXT_LIMIT) break;
    i = j + 1;
  }
  return joinRangeParts(out);
}

/** Join display range parts with commas, truncating at a range boundary over 400 characters. Also used by src/backend/evidence.ts. */
export function joinRangeParts(parts: string[]): string {
  const full = parts.join(', ');
  if (full.length <= RANGE_TEXT_LIMIT) return full;
  let kept = '';
  for (const part of parts) {
    const next = kept ? `${kept}, ${part}` : part;
    if (next.length + 3 > RANGE_TEXT_LIMIT) break;
    kept = next;
  }
  return `${kept}, …`;
}

/** Format up to max page counts; report the number of remaining entries as more. */
export function countList(items: Array<{ page: number; count: number }>, max = 20): { list: string; more: number } {
  return { list: items.slice(0, max).map(item => `${item.page} (${item.count})`).join(', '), more: Math.max(0, items.length - max) };
}

/** Format a number with language-neutral thousands separators. */
export const groupedNumber = (value: number): string => value.toLocaleString('en-US');

export function tickOcr(draft: Draft, confidence: number, blurry: boolean): void {
  const ocr = draft.ocr ?? { units: 0, confidenceSum: 0, blurry: 0 };
  ocr.units += 1;
  ocr.confidenceSum += confidence;
  if (blurry) ocr.blurry += 1;
  draft.ocr = ocr;
}
