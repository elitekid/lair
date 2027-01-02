/** Pure helpers for normalizing document evidence, formatting engine source text (locations, ranges and lengths) and copying read state. */
import type { DocStatus } from '../documents/types';
import { joinRangeParts } from '../documents/context';
import { EVIDENCE_LIMITS, type DocKindView, type DocLocView, type DocStateView, type EvidenceCite, type EvidenceItem, type EvidenceSkipped, type EvidenceSource, type TurnEvidence } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { identifier } from './requests/common';
import { wire, type WireText, type WireTexts } from '../shared/i18n/wire';
import { sizedWireText, storedShape, wirePairsOf } from './store';

const HEX64 = /^[0-9a-f]{64}$/;
const EVIDENCE_KINDS = new Set<string>(['pdf', 'docx', 'xlsx', 'csv', 'text', 'image', 'unknown']);

const evidenceInt = (value: unknown, min = 0): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined);
const evidenceText = (value: unknown, max: number): string | undefined => (typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : undefined);
/**
 * Filter and truncate display keys in step with the corresponding text entries. Drop the companion array if malformed or of unequal length.
 * Omit i18n when no keys remain to keep normalization idempotent.
 */
function evidenceStrings(value: unknown, pairs: unknown, max: number, each: number): { list: string[]; i18n?: WireTexts } {
  const source = Array.isArray(value) ? value : [];
  const keys = wirePairsOf(pairs, source.length);
  const list: string[] = [];
  const kept: WireTexts = [];
  source.forEach((item, index) => {
    if (typeof item !== 'string' || !item || list.length >= max) return;
    list.push(item.replace(/\u0000/g, '').slice(0, each).replace(/[\uD800-\uDBFF]$/, ''));
    kept.push(keys?.[index] ?? null);
  });
  return kept.some(item => item !== null) ? { list, i18n: kept } : { list };
}

function normalizeLoc(value: unknown): DocLocView | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const loc = value as Record<string, unknown>;
  if (loc.kind === 'image') return { kind: 'image' };
  if (loc.kind === 'page') { const page = evidenceInt(loc.page, 1); return page === undefined ? undefined : { kind: 'page', page }; }
  if (loc.kind === 'block' || loc.kind === 'lines') {
    const from = evidenceInt(loc.from, 1); const to = evidenceInt(loc.to, 1);
    return from === undefined || to === undefined || to < from ? undefined : { kind: loc.kind, from, to };
  }
  if (loc.kind === 'cells') {
    const sheet = evidenceText(loc.sheet, 100); const range = evidenceText(loc.range, 60);
    const row1 = evidenceInt(loc.row1, 1); const row2 = evidenceInt(loc.row2, 1); const col1 = evidenceInt(loc.col1, 1); const col2 = evidenceInt(loc.col2, 1);
    if (sheet === undefined || !range || row1 === undefined || row2 === undefined || col1 === undefined || col2 === undefined || row2 < row1 || col2 < col1) return undefined;
    return { kind: 'cells', sheet, range, row1, row2, col1, col2 };
  }
  return undefined;
}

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
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const idOf = (value: unknown): string | undefined => (typeof value === 'string' && identifier.test(value) ? value : undefined);
  const sources: EvidenceSource[] = [];
  const numbers = new Set<number>();
  for (const item of list(raw.sources)) {
    if (sources.length >= EVIDENCE_LIMITS.sources) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const n = evidenceInt(r.n, 1); const name = evidenceText(r.name, 200);
    const kind = typeof r.kind === 'string' && EVIDENCE_KINDS.has(r.kind) ? r.kind as DocKindView : undefined;
    const origin = r.origin === 'request' || r.origin === 'project' ? r.origin : undefined;
    const mode = r.mode === 'full' || r.mode === 'search' ? r.mode : undefined;
    const sourceVersion = typeof r.sourceVersion === 'string' && HEX64.test(r.sourceVersion) ? r.sourceVersion : undefined;
    const version = typeof r.version === 'string' && HEX64.test(r.version) ? r.version : undefined;
    const included = evidenceInt(r.included); const total = evidenceInt(r.total);
    const attachmentId = idOf(r.attachmentId); const projectId = idOf(r.projectId); const sourceId = idOf(r.sourceId);
    if (n === undefined || numbers.has(n) || !name || !kind || !origin || !mode || !sourceVersion || !version || included === undefined || total === undefined) continue;
    if (origin === 'request' ? !attachmentId : !projectId || !sourceId) continue;
    numbers.add(n);
    const omitted = evidenceStrings(r.omitted, r.omittedI18n, 20, 300);
    const notes = evidenceStrings(r.notes, r.notesI18n, 20, 400);
    sources.push({ n, name, kind, origin, ...(origin === 'request' ? { attachmentId: attachmentId! } : { projectId: projectId!, sourceId: sourceId! }),
      sourceVersion, version, mode, included, total: Math.max(total, included), omitted: omitted.list, ...(omitted.i18n ? { omittedI18n: omitted.i18n } : {}),
      notes: notes.list, ...(notes.i18n ? { notesI18n: notes.i18n } : {}) });
  }
  const items: EvidenceItem[] = [];
  const itemKeys = new Set<string>();
  let itemsDropped = evidenceInt(raw.itemsDropped) ?? 0;
  for (const item of list(raw.items)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const s = evidenceInt(r.s, 1); const c = evidenceInt(r.c, 1); const loc = normalizeLoc(r.loc); const chars = evidenceInt(r.chars);
    if (s === undefined || c === undefined || !loc || chars === undefined || !numbers.has(s) || itemKeys.has(`${s}-${c}`)) continue;
    itemKeys.add(`${s}-${c}`);
    if (items.length >= EVIDENCE_LIMITS.items) { itemsDropped += 1; continue; }
    items.push({ s, c, loc, chars });
  }
  const cited: EvidenceCite[] = [];
  const citedKeys = new Set<string>();
  let citedDropped = evidenceInt(raw.citedDropped) ?? 0;
  for (const item of list(raw.cited)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const s = evidenceInt(r.s, 1); const c = evidenceInt(r.c, 1); const loc = normalizeLoc(r.loc);
    if (s === undefined || c === undefined || !loc || citedKeys.has(`${s}-${c}`)) continue;
    const turnId = r.turnId === undefined ? undefined : idOf(r.turnId);
    // Current references require a source (skip chunk validation if items were capped). Earlier requests must precede this one in the same conversation.
    if (r.turnId !== undefined ? !turnId || !priorTurnIds.has(turnId) : !numbers.has(s) || (itemsDropped === 0 && !itemKeys.has(`${s}-${c}`))) continue;
    citedKeys.add(`${s}-${c}`);
    if (cited.length >= EVIDENCE_LIMITS.cited) { citedDropped += 1; continue; }
    const excerpt = evidenceText(r.excerpt, EVIDENCE_LIMITS.excerpt);
    const at = excerpt && r.excerptAt && typeof r.excerptAt === 'object' ? r.excerptAt as Record<string, unknown> : undefined;
    const atOffset = at ? evidenceInt(at.offset, 0) : undefined; const atLine = at ? evidenceInt(at.line, 1) : undefined;
    cited.push({ s, c, loc, ...(excerpt ? { excerpt } : {}), ...(excerpt && atOffset !== undefined ? { excerptAt: { offset: atOffset, ...(atLine !== undefined ? { line: atLine } : {}) } } : {}), ...(turnId ? { turnId } : {}) });
  }
  const unknown: string[] = [];
  for (const item of list(raw.unknown)) {
    if (typeof item !== 'string' || !/^S\d{1,6}-\d{1,6}$/.test(item) || unknown.includes(item) || citedKeys.has(item.slice(1)) || unknown.length >= EVIDENCE_LIMITS.unknown) continue;
    unknown.push(item);
  }
  const skipped: EvidenceSkipped[] = [];
  for (const item of list(raw.skipped)) {
    if (skipped.length >= EVIDENCE_LIMITS.skipped || !item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const name = evidenceText(r.name, 200); const reason = evidenceText(r.reason, 300);
    if (name && reason && (r.origin === 'request' || r.origin === 'project')) skipped.push({ name, origin: r.origin, reason, ...(sizedWireText(r.reasonI18n) ? { reasonI18n: r.reasonI18n } : {}) });
  }
  const budgetRaw = raw.budget && typeof raw.budget === 'object' ? raw.budget as Record<string, unknown> : undefined;
  const budgetChars = evidenceInt(budgetRaw?.chars); const budgetNote = evidenceText(budgetRaw?.note, 300);
  const budget = budgetRaw && budgetChars !== undefined && typeof budgetRaw.known === 'boolean' && budgetNote !== undefined
    ? { chars: budgetChars, known: budgetRaw.known, note: budgetNote, ...(sizedWireText(budgetRaw.noteI18n) ? { noteI18n: budgetRaw.noteI18n } : {}) } : undefined;
  // Web evidence follows the reload rule. Its separate 32 KiB budget does not count toward the 64 KiB document limit.
  // The rule checks turn references only against a listed `earlier`, which it then leaves out of the result.
  const web = storedShape('tWeb', priorTurnIds && raw.web && typeof raw.web === 'object'
    ? { ...raw.web, earlier: [...priorTurnIds] } : raw.web) as TurnEvidence['web'];
  if (!sources.length && !cited.length && !unknown.length && !skipped.length && !web) return undefined;
  const out: TurnEvidence = { sources, items, cited, unknown };
  if (citedDropped > 0) out.citedDropped = citedDropped;
  if (skipped.length) out.skipped = skipped;
  if (budget) out.budget = budget;
  // To fit 64 KiB, shorten the chunk list first, then excerpts, then trailing citations.
  const bytes = () => Buffer.byteLength(JSON.stringify(out) + ',"itemsDropped":0000000,"sourcesDropped":0000000', 'utf8');
  while (bytes() > EVIDENCE_LIMITS.bytes && out.items.length) { const cut = Math.max(1, Math.floor(out.items.length / 4)); out.items.splice(out.items.length - cut, cut); itemsDropped += cut; }
  if (bytes() > EVIDENCE_LIMITS.bytes) for (const cite of out.cited) { delete cite.excerpt; delete cite.excerptAt; }
  while (bytes() > EVIDENCE_LIMITS.bytes && out.cited.length) { out.cited.pop(); out.citedDropped = (out.citedDropped ?? 0) + 1; }
  if (bytes() > EVIDENCE_LIMITS.bytes) delete out.skipped;
  // If source descriptions alone overflow, shorten notes and omitted ranges, then drop trailing sources and record how many.
  let sourcesDropped = evidenceInt(raw.sourcesDropped) ?? 0;
  if (bytes() > EVIDENCE_LIMITS.bytes) {
    for (const source of out.sources) {
      source.notes = source.notes.slice(0, 3).map(text => text.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ''));
      source.omitted = source.omitted.slice(0, 3).map(text => text.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ''));
      if (source.notesI18n) source.notesI18n = source.notesI18n.slice(0, 3);
      if (source.omittedI18n) source.omittedI18n = source.omittedI18n.slice(0, 3);
    }
  }
  if (bytes() > EVIDENCE_LIMITS.bytes) {
    for (const source of out.sources) {
      source.notes = []; source.omitted = []; delete source.notesI18n; delete source.omittedI18n;
      source.name = source.name.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
    }
  }
  while (bytes() > EVIDENCE_LIMITS.bytes && out.sources.length > 0) {
    const gone = out.sources.pop()!;
    sourcesDropped += 1;
    out.cited = out.cited.filter(cite => cite.turnId !== undefined || cite.s !== gone.n);
    out.items = out.items.filter(item => item.s !== gone.n);
  }
  if (sourcesDropped > 0) out.sourcesDropped = sourcesDropped;
  if (itemsDropped > 0) out.itemsDropped = itemsDropped;
  if (web) out.web = web;
  return out;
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
