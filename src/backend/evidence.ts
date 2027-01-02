/** Pure helpers for normalizing document evidence, formatting engine source text (locations, ranges and lengths) and copying read state. */
import type { DocStatus } from '../documents/types';
import { joinRangeParts } from '../documents/context';
import { EVIDENCE_LIMITS, type DocLocView, type DocStateView, type TurnEvidence } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { wire, type WireText } from '../shared/i18n/wire';
import { DOC_KINDS, storedShape } from './store';
import { storeNative } from './store-native';

/** Sentence preceding a citation group, trimmed of final punctuation and bounded by the previous sentence break or 300 characters. */
export function sentenceBefore(text: string, start: number): string {
  const head = text.slice(Math.max(0, start - 600), start).replace(/\[\s*S\d{1,6}-\d{1,6}(?:\s*,\s*S\d{1,6}-\d{1,6})*\s*\]/g, ' ').replace(/[\s.!?。]+$/, '');
  let cut = -1;
  for (let index = head.length - 1; index >= 0; index--) if ('.!?。\n'.includes(head[index])) { cut = index; break; }
  return head.slice(cut + 1).trim().slice(-300).replace(/^[\uDC00-\uDFFF]/, '');
}

/**
 * Choose the 400-character chunk excerpt with the most words shared with the reply sentence. Sample every 100 characters, aligning to line starts where possible.
 * Default to the chunk start if no words overlap. For line-based chunks record the first excerpt line, assuming one-to-one source lines.
 */
export function pickExcerpt(chunk: string, sentence: string, loc: DocLocView): { excerpt: string; excerptAt?: { offset: number; line?: number } } {
  const size = EVIDENCE_LIMITS.excerpt;
  const words = (value: string) => new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length >= 2));
  const wanted = words(sentence);
  let best = 0; let bestScore = 0;
  if (wanted.size && chunk.length > size) {
    for (let at = 100; at < chunk.length; at += 100) {
      let from = at;
      const lineHead = chunk.lastIndexOf('\n', at - 1) + 1;
      if (lineHead > 0 && at - lineHead <= 150) from = lineHead;
      const found = words(chunk.slice(from, from + size));
      let score = 0;
      for (const word of wanted) if (found.has(word)) score += 1;
      if (score > bestScore) { bestScore = score; best = from; }
    }
    const first = words(chunk.slice(0, size));
    let score = 0;
    for (const word of wanted) if (first.has(word)) score += 1;
    if (score >= bestScore) { best = 0; bestScore = score; }
  }
  const end = best + size;
  if ((chunk.charCodeAt(best) & 0xfc00) === 0xdc00) best++;
  const excerpt = chunk.slice(best, end).replace(/[\uD800-\uDBFF]$/, '');
  if (best <= 0) return { excerpt };
  const line = loc.kind === 'lines' ? loc.from + (chunk.slice(0, best).match(/\n/g)?.length ?? 0) : undefined;
  return { excerpt, excerptAt: { offset: best, ...(line ? { line } : {}) } };
}

/**
 * The runner normalizes evidence here alone before storage or display. Enforce array and text limits, a 64 KiB total, ID format, uniqueness,
 * 64-digit hex revisions, location bounds and references (items and cited to sources, cited.turnId to earlier requests). Discard invalid fields.
 * Keep normalization idempotent and omit undefined fields for deep equality on save retries. Return undefined if nothing remains.
 */
export function normalizeEvidence(input: unknown, priorTurnIds: ReadonlySet<string>): TurnEvidence | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  // Web evidence follows the reload rule. Its separate 32 KiB budget does not count toward the 64 KiB document limit.
  // The rule checks turn references only against a listed `earlier`, which it then leaves out of the result.
  const web = storedShape('tWeb', priorTurnIds && raw.web && typeof raw.web === 'object'
    ? { ...raw.web, earlier: [...priorTurnIds] } : raw.web) as TurnEvidence['web'];
  const text = storeNative<{
    evidNormalize(value: string, prior: string[], web: string, limits: string, kinds: string[]): string;
  }>().evidNormalize(JSON.stringify({ ...raw, web: undefined }), [...priorTurnIds], web ? JSON.stringify(web) : '',
    JSON.stringify(EVIDENCE_LIMITS), [...DOC_KINDS].filter(kind => kind !== 'unsupported'));
  return text ? JSON.parse(text) as TurnEvidence : undefined;
}

/** Format a location for chunk headers and notes. */
export function locLabel(loc: DocLocView, language: InstructionLanguage): string {
  const where = engineText(ENGINE_TEXT.sourceContext, language).where;
  if (loc.kind === 'page') return where.page(loc.page);
  if (loc.kind === 'block') return where.block(loc.from, loc.to);
  if (loc.kind === 'lines') return where.lines(loc.from, loc.to);
  if (loc.kind === 'cells') return `${loc.sheet}!${loc.range}`;
  return where.image;
}

/** Group consecutive sorted numbers into [start, end] ranges. */
function numberRanges(values: number[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const value of [...new Set(values)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && value <= last[1] + 1) last[1] = value; else ranges.push([value, value]);
  }
  return ranges;
}

/**
 * Describe omissions explicitly. List only fully omitted pages, merge omitted chunk ranges for blocks and lines, and show only the first few omitted range names for tables.
 * heads contains all chunk headers for this extraction revision. included contains the selected chunk numbers.
 */
export function omittedText(heads: Array<{ n: number; loc: DocLocView }>, included: ReadonlySet<number>, language: InstructionLanguage): { text: string[]; i18n: WireText[] } {
  const text = engineText(ENGINE_TEXT.sourceContext, language).omit;
  const out: string[] = [];
  // Build display keys in engine text order from the same calculation. Format ranges like "3-5, 8" without units.
  const keys: WireText[] = [];
  // Above 400 characters, cut at a range boundary and append ", …" within the 500-character stored argument limit. Preserve the full engine rangeText.
  const rangeKey = (ranges: Array<[number, number]>) => joinRangeParts(ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)));
  // Compute ranges once for both original text and key arguments.
  const rangesOf = (ranges: Array<[number, number]>) => ({ text: rangeText(ranges).join(', '), key: rangeKey(ranges) });
  const pages = new Map<number, { some: boolean; miss: boolean }>();
  const blocks: number[][] = [];
  const lines: number[][] = [];
  const cells: string[] = [];
  for (const head of heads) {
    const kept = included.has(head.n);
    const loc = head.loc;
    if (loc.kind === 'page') { const seen = pages.get(loc.page) ?? { some: false, miss: false }; pages.set(loc.page, { some: seen.some || kept, miss: seen.miss || !kept }); }
    else if (kept) continue;
    else if (loc.kind === 'block') blocks.push([loc.from, loc.to]);
    else if (loc.kind === 'lines') lines.push([loc.from, loc.to]);
    else if (loc.kind === 'cells') cells.push(`${loc.sheet}!${loc.range}`);
  }
  const rangeText = (ranges: Array<[number, number]>) => ranges.map(([a, b]) => (a === b ? `${a}` : `${a}~${b}`));
  const merged = (spans: number[][]) => {
    const sorted = [...spans].sort((a, b) => a[0] - b[0]);
    const result: Array<[number, number]> = [];
    for (const [from, to] of sorted) { const last = result.at(-1); if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to); else result.push([from, to]); }
    return result;
  };
  const missingPages = [...pages].filter(([, seen]) => !seen.some).map(([page]) => page);
  if (missingPages.length) { const r = rangesOf(numberRanges(missingPages)); out.push(text.page(r.text)); keys.push(wire('wireDocs.omit.page', { ranges: r.key })); }
  // For partially included pages, explicitly identify the remaining chunks as omitted.
  const partialPages = [...pages].filter(([, seen]) => seen.some && seen.miss).map(([page]) => page);
  if (partialPages.length) { const r = rangesOf(numberRanges(partialPages)); out.push(text.partialPage(r.text)); keys.push(wire('wireDocs.omit.partialPage', { ranges: r.key })); }
  if (blocks.length) { const r = rangesOf(merged(blocks)); out.push(text.block(r.text)); keys.push(wire('wireDocs.omit.block', { ranges: r.key })); }
  if (lines.length) { const r = rangesOf(merged(lines)); out.push(text.lines(r.text)); keys.push(wire('wireDocs.omit.lines', { ranges: r.key })); }
  if (cells.length) {
    out.push(text.cells(cells.slice(0, 5).join(', '), Math.max(0, cells.length - 5)));
    const names = cells.slice(0, 5).join(', ');
    keys.push(cells.length > 5 ? wire('wireDocs.omit.cellsMore', { names, more: cells.length - 5 }) : wire('wireDocs.omit.cells', { names }));
  }
  return { text: out, i18n: keys };
}

/** Format source length (e.g. "12 pages"). Return empty text if unknown. */
export function extentText(status: { pages?: number; blocks?: number; lines?: number; sheets?: unknown[]; locKind?: string }, language: InstructionLanguage): string {
  const text = engineText(ENGINE_TEXT.sourceContext, language);
  if (status.pages) return text.pages(status.pages);
  if (status.blocks) return text.blocks(status.blocks);
  if (status.lines) return text.lines(status.lines);
  if (status.sheets?.length) return text.sheets(status.sheets.length);
  if (status.locKind === 'image') return text.imageExtent;
  return '';
}

export function docStateView(status: DocStatus): DocStateView {
  return { state: status.state, kind: status.kind, ...(status.progress ? { progress: { ...status.progress } } : {}), missing: [...status.missing],
    ...(status.missingI18n ? { missingI18n: [...status.missingI18n] } : {}), notes: [...status.notes], ...(status.notesI18n ? { notesI18n: [...status.notesI18n] } : {}),
    ...(status.reason ? { reason: status.reason } : {}), ...(status.reasonI18n ? { reasonI18n: status.reasonI18n } : {}), ...(status.chunkCount !== undefined ? { chunkCount: status.chunkCount } : {}), ...(status.charCount !== undefined ? { charCount: status.charCount } : {}),
    ...(status.pages !== undefined ? { pages: status.pages } : {}), ...(status.lines !== undefined ? { lines: status.lines } : {}), ...(status.blocks !== undefined ? { blocks: status.blocks } : {}),
    ...(status.sheets ? { sheets: status.sheets.map(sheet => ({ ...sheet })) } : {}), ...(status.ocr ? { ocr: { ...status.ocr } } : {}), ...(status.reused ? { reused: true } : {}), ...(status.cancelled ? { cancelled: true } : {}),
    ...(status.finishedAt !== undefined ? { finishedAt: status.finishedAt } : {}) };
}
