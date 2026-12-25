// Page AI app action results for requests with forAi.
// Notes and boards share a UTF-8 byte budget for the entire JSON.stringify result. Always advance by at least one character or item.
import { WireError, wire } from '../../shared/i18n/wire';

export const AI_RESULT_BYTES = 3000;
/** Delegation results are read to the end more often than other results, so their pages are larger, most of all once a read continues. */
export const DELEGATION_PAGE_BYTES = { first: 8000, next: 16000 } as const;

export const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** For long undo results, prioritize unrestored paths over individual runs. Keep paths whole. */
export function compactRewind(value: unknown, bytes: number) {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'rewind'
    || !('notRestored' in value) || !Array.isArray(value.notRestored)) return;
  const { notRestoredCount, opId, stage, wrote, trashed, skipped, unknown } = value as Record<string, unknown>;
  const paths = value.notRestored;
  const result = { kind: value.kind, opId, stage, wrote, trashed, skipped, unknown, truncated: true,
    notRestoredCount: notRestoredCount ?? paths.length, notRestored: [] as string[] };
  let room = bytes - bytesOf(result);
  if (room < 0) return;
  for (const path of paths) {
    if (typeof path !== 'string') continue;
    room -= bytesOf(path) + (result.notRestored.length ? 1 : 0);
    if (room < 0) break;
    result.notRestored.push(path);
  }
  return result;
}

/** Match an empty query or a case-insensitive substring of any text field. */
export const matchesQuery = (query: string | undefined, ...texts: (string | undefined)[]): boolean => {
  const needle = query?.trim().toLowerCase();
  return !needle || texts.some(text => text?.toLowerCase().includes(needle));
};

/** Default offset to zero and require a nonnegative integer when provided. */
export function offsetOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new WireError(wire('wireWork.aiResult.offsetInvalid'), 'offset 은 0 이상의 정수여야 합니다.');
  return value;
}

/** Assuming monotonic fits, find the largest fitting value up to max. Return min for progress even when nothing fits. */
export function largestFit(max: number, fits: (count: number) => boolean, min = 1): number {
  if (fits(max)) return max;
  let low = min;
  let high = max - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Back up one position if offset points to a low surrogate within a pair. Report the adjusted offset in the result. */
export function alignOffset(text: string, offset: number): number {
  return offset > 0 && offset < text.length && isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1)) ? offset - 1 : offset;
}

/**
 * Subtract base with empty lists and worst-case trailing fields. Fill lists in order, serializing each item once.
 * Allow one extra byte per item for commas. cut indicates at least one omitted item.
 */
export function fillLists(base: unknown, lists: readonly (readonly unknown[])[]): { kept: unknown[][]; cut: boolean } {
  let room = AI_RESULT_BYTES - bytesOf(base);
  let cut = false;
  const kept = lists.map(list => {
    const out: unknown[] = [];
    for (const item of list) {
      const cost = bytesOf(item) + 1;
      if (cost > room) { cut = true; break; }
      room -= cost;
      out.push(item);
    }
    if (out.length < list.length) cut = true;
    return out;
  });
  return { kept, cut };
}

/**
 * Take text from the aligned UTF-16 offset while the full JSON fits. build(body, end) includes nextOffset unless at the end.
 * Preserve surrogate pairs and return empty text at or beyond the end.
 */
export function fitSlice(text: string, offset: number, build: (body: string, end: number) => unknown, bytes = AI_RESULT_BYTES): { body: string; end: number } {
  const total = text.length;
  if (offset >= total) return { body: '', end: total };
  // Each UTF-16 unit costs at least one JSON byte. Bound the search by the budget to avoid serializing the entire remainder.
  const size = largestFit(Math.min(total - offset, bytes), count => bytesOf(build(text.slice(offset, offset + count), offset + count)) <= bytes);
  let end = offset + size;
  if (end < total && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end += end - 1 > offset ? -1 : 1;
  return { body: text.slice(offset, end), end };
}

export interface AiPage<T> { items: T[]; total: number; offset: number; nextOffset?: number }

/**
 * Page items from offset within budget. If the first item exceeds it, shorten text via trim(item, character count).
 * Keep the original item if trim is absent or zero characters still exceed the budget to guarantee progress.
 */
export function pageOf<T>(all: readonly T[], offset: number, trim?: (item: T, chars: number) => T, shrinkMax = 200): AiPage<T> {
  const total = all.length;
  const make = (items: T[]): AiPage<T> => {
    const next = offset + items.length;
    return { items, total, offset, ...(next < total ? { nextOffset: next } : {}) };
  };
  if (offset >= total) return make([]);
  // Accumulate serialized sizes until overflow without copying or serializing the rest. Reserve the maximum digit count for nextOffset.
  const head = bytesOf({ items: [], total, offset, nextOffset: total }) - 2;
  let used = head + 2;
  const items: T[] = [];
  for (let index = offset; index < total; index++) {
    const cost = bytesOf(all[index]) + (items.length ? 1 : 0);
    if (used + cost > AI_RESULT_BYTES) break;
    used += cost;
    items.push(all[index]);
  }
  if (items.length) return make(items);
  const first = all[offset];
  if (!trim) return make([first]);
  const chars = largestFit(shrinkMax, size => bytesOf(make([trim(first, size)])) <= AI_RESULT_BYTES, 0);
  return make([trim(first, chars)]);
}

/** Limit text to chars UTF-16 units without splitting surrogate pairs. */
export function clipChars(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const end = chars > 0 && isHighSurrogate(text.charCodeAt(chars - 1)) ? chars - 1 : chars;
  return text.slice(0, end);
}

/** Serialize each masked row once, excluding fixed list framing. The final page can be smaller because it omits nextOffset. */
export function fitListRows(rows: unknown[], show: (row: unknown) => unknown, room: number, start: number, finalTail: string) {
  const kept: unknown[] = [];
  const texts: string[] = [];
  let count = 0;
  let tail = '';
  for (const row of rows) {
    const shown = show(row);
    const text = JSON.stringify(shown) ?? 'null';
    room -= Buffer.byteLength(text) + (texts.length ? 1 : 0);
    if (room < 0) break;
    kept.push(shown);
    texts.push(text);
    const suffix = kept.length === rows.length ? finalTail : `,"nextOffset":${start + kept.length}`;
    if (suffix.length <= room) {
      count = kept.length;
      tail = suffix;
    }
  }
  if (!count) return;
  texts.length = kept.length = count;
  return { kept, body: texts.join(','), tail };
}
