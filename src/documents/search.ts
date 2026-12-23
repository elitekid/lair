// BM25 search without embeddings. Native bm25 indexes words plus Hangul, Han and kana bigrams.

import { join } from 'node:path';

const CJK = /^[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// Match only legacy index keys of three or more characters starting with a supplementary-plane CJK code point.
const legacyRun = new RegExp(String.raw`"(?=[\u{10000}-\u{10FFFF}])${CJK.source.slice(1)}[^"]{2}`, 'u');
export const needsCodePointIndex = (json: string): boolean => /"[\uD800-\uDBFF]/.test(json) && legacyRun.test(json);

/** Archive format. Consecutive chunk numbers start at 1, so slot i = n - 1. terms[word] = [slot, frequency, slot, frequency, ...] */
export interface SearchIndex { v: 1; count: number; avg: number; lens: number[] | Uint32Array; terms: Record<string, number[]> }

// Load once per worker.
let nativeBuild: ((texts: string[]) => Buffer) | undefined;

export function buildIndex(texts: string[]): Buffer {
  nativeBuild ??= require(join(__dirname, 'native', `bm25-${process.platform}-${process.arch}.node`)).buildBytes as (texts: string[]) => Buffer;
  return nativeBuild(texts);
}
