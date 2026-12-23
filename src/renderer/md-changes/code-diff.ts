// Compute line changes and assemble DOM for text and code views.
// Receive labels as arguments without depending on UI state or localization.
import { MAX_WORD_CHARS, MAX_WORD_RATIO, diffItems, exceedsCompareLimit, tokenize } from './diff.js';
import { diff } from '@codemirror/merge';
import { MD_CODE_LINE_LIMIT, MD_DIFF_CHAR_LIMIT, type MdDiffBridge } from '../../shared/ipc-channels.js';
import type { Range } from './diff.js';

export type CodeChangeKind = 'mod' | 'add' | 'del';

/** Collapse consecutive deletions above this line count. */
const DEL_FOLD_LINES = 6;
/** Context lines around changes and minimum fold length. */
const CONTEXT_LINES = 3;
const GAP_MIN_LINES = 4;

interface WordDiff { ta: string[]; tb: string[]; ranges: Range[] }

/** One line operation. same and mod carry both indices, del carries bi and add carries ni. */
interface Row {
  kind: 'same' | CodeChangeKind;
  bi: number;
  ni: number;
  words?: WordDiff;
  /** Cached word-highlighted HTML for inline, previous and current views. */
  inl?: string;
  bef?: string;
  nw?: string;
}

/** Line operation group with hunk -1 for unchanged runs or the change hunk number otherwise. */
interface Item { hunk: number; rows: Row[] }

export interface CodeCompare {
  counts: { mod: number; add: number; del: number };
  hunks: number;
  beforeLines: number;
  nowLines: number;
  /** Ordered operation groups. */
  items: Item[];
  /** Highlighted or escaped line HTML. */
  beforeHtml: string[];
  nowHtml: string[];
}

// Line splitting and highlighting

/** Empty input has zero lines. Ignore the empty fragment after a final newline. */
function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const stripCr = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line);

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Keep empty lines open with one space. */
const orBlank = (html: string) => (html.replace(/<[^>]*>/g, '') === '' ? ' ' : html);

/** Split highlighted HTML into lines. Close multiline spans at line ends and reopen on the next line. */
function splitHtmlLines(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  let cur = '';
  for (const m of html.replace(/\r/g, '').matchAll(/<span[^>]*>|<\/span>|\n|[^<\n]+|</g)) {
    const t = m[0];
    if (t === '\n') {
      lines.push(cur + '</span>'.repeat(open.length));
      cur = open.join('');
    } else {
      if (t === '</span>') open.pop();
      else if (t.startsWith('<span')) open.push(t);
      cur += t;
    }
  }
  lines.push(cur + '</span>'.repeat(open.length));
  return lines.map(orBlank);
}

/** Highlight the full text into line HTML. Fall back to escaped text without highlighting or on line count mismatch. */
function paintedLines(raw: string[], text: string, highlight: (text: string) => string | undefined): string[] {
  let html: string | undefined;
  try { html = highlight(text); } catch { html = undefined; }
  if (html !== undefined) {
    const lines = splitHtmlLines(html);
    if (lines.length >= raw.length) return lines.slice(0, raw.length);
  }
  return raw.map(line => {
    const plain = stripCr(line);
    return /[&<>"']/.test(plain) ? esc(plain) : plain || ' ';
  });
}

// Word differences within lines

const isSpace = (s: string) => /^\s+$/.test(s);

/** Word differences between two lines, or null if too long or too different to treat as modified. */
function wordDiff(a: string, b: string): WordDiff | null {
  if (a.length > MAX_WORD_CHARS || b.length > MAX_WORD_CHARS) return null;
  let ta: string[];
  let tb: string[];
  let ranges: Range[];
  try {
    ta = tokenize(a);
    tb = tokenize(b);
    // For a single changed code value only one pair remains after excluding common prefix and suffix.
    let i = 0;
    let end = ta.length;
    if (ta.length === tb.length) {
      while (i < end && ta[i] === tb[i]) i++;
      while (end > i && ta[end - 1] === tb[end - 1]) end--;
    }
    ranges = ta.length === tb.length && end === i + 1
      ? [{ fromA: i, toA: end, fromB: i, toB: end }]
      : diffItems(ta, tb);
  } catch { return null; }
  const words = (list: string[]) => list.reduce((n, s) => n + (isSpace(s) ? 0 : 1), 0);
  let changed = 0;
  for (const r of ranges) changed += words(ta.slice(r.fromA, r.toA)) + words(tb.slice(r.fromB, r.toB));
  const total = words(ta) + words(tb);
  if (total && changed / total > MAX_WORD_RATIO) return null;
  return { ta, tb, ranges };
}

/** Older modules lack word data. Read once in paired change order. */
function wordReader(data: Uint16Array) {
  let cursor = 0;
  const unpack = (line: string, count: number) => {
    const tokens: string[] = [];
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const end = offset + data[cursor++];
      tokens.push(line.slice(offset, end));
      offset = end;
    }
    return tokens;
  };
  return (a: string, b: string): WordDiff | null => {
    const header = data[cursor++];
    if (header === 0) return null;
    if (header === 0xffff) return wordDiff(a, b);
    if (cursor + 2 > data.length) {
      cursor = data.length;
      return wordDiff(a, b);
    }
    const na = data[cursor++];
    const nb = data[cursor++];
    if (cursor + (header - 1) * 4 + na + nb > data.length) {
      cursor = data.length;
      return wordDiff(a, b);
    }
    const ranges: Range[] = [];
    for (let i = 1; i < header; i++) {
      ranges.push({ fromA: data[cursor++], toA: data[cursor++], fromB: data[cursor++], toB: data[cursor++] });
    }
    return { ta: unpack(a, na), tb: unpack(b, nb), ranges };
  };
}

interface TextEntry { node: Text; start: number; end: number }

function offsetsOf(tokens: string[]): number[] {
  const out: number[] = [0];
  for (const token of tokens) out.push(out[out.length - 1] + token.length);
  return out;
}

function wrapRange(entry: TextEntry, from: number, to: number, tag: 'ins' | 'del'): HTMLElement | null {
  if (to <= from) return null;
  const head = entry.node;
  const mid = from > 0 ? head.splitText(from) : head;
  if (to - from < mid.data.length) mid.splitText(to - from);
  const el = document.createElement(tag);
  el.className = 'md-chg-word';
  mid.parentNode?.insertBefore(el, mid);
  el.appendChild(mid);
  return el;
}

/** Wrap character range [s, e) across text nodes and return the first wrapper. */
function wrapAt(entries: TextEntry[], s: number, e: number, tag: 'ins' | 'del'): HTMLElement | null {
  let first: HTMLElement | null = null;
  for (let k = entries.length - 1; k >= 0; k--) {
    const entry = entries[k];
    if (entry.end <= s || entry.start >= e) continue;
    const el = wrapRange(entry, Math.max(s, entry.start) - entry.start, Math.min(e, entry.end) - entry.start, tag);
    if (el) first = el;
  }
  return first;
}

function delElement(text: string): HTMLElement {
  const del = document.createElement('del');
  del.className = 'md-chg-word';
  del.textContent = text;
  return del;
}

type MarkMode = 'inline' | 'before' | 'now';

/** Mark words in highlighted HTML. Inline inserts ins and matching del in the current line. Before uses del only on old lines, now uses ins only on current lines. */
function markHtml(html: string, wd: WordDiff, mode: MarkMode): string {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  const entries: TextEntry[] = [];
  const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
  let pos = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (!node.data.length) continue;
    entries.push({ node, start: pos, end: pos + node.data.length });
    pos += node.data.length;
  }
  if (!entries.length) return html;

  const { ta, tb, ranges } = wd;
  const tokens = mode === 'before' ? ta : tb;
  const offsets = offsetsOf(tokens);
  // Work backwards to preserve earlier offsets.
  for (let ri = ranges.length - 1; ri >= 0; ri--) {
    const r = ranges[ri];
    let from = mode === 'before' ? r.fromA : r.fromB;
    let to = mode === 'before' ? r.toA : r.toB;
    while (from < to && isSpace(tokens[from])) from++;
    while (to > from && isSpace(tokens[to - 1])) to--;
    const has = from < to;
    if (mode === 'before') {
      if (has) wrapAt(entries, offsets[from], offsets[to], 'del');
      continue;
    }
    const first = has ? wrapAt(entries, offsets[from], offsets[to], 'ins') : null;
    if (mode !== 'inline') continue;
    const delText = ta.slice(r.fromA, r.toA).join('').trim();
    if (!delText) continue;
    if (first) {
      first.parentNode?.insertBefore(delElement(delText), first);
    } else if (!has) {
      const p = offsets[r.fromB];
      const entry = entries.find(x => x.start <= p && p < x.end);
      if (entry) {
        const local = p - entry.start;
        const tail = local > 0 ? entry.node.splitText(local) : entry.node;
        tail.parentNode?.insertBefore(delElement(delText), tail);
      } else {
        const last = entries[entries.length - 1];
        last.node.parentNode?.insertBefore(delElement(delText), last.node.nextSibling);
      }
    }
  }
  return holder.innerHTML;
}

// Comparison

/** Count only '\n' under splitLines counting rules. */
function countLines(text: string): number {
  if (!text) return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return text.endsWith('\n') ? n : n + 1;
}

/** True above character or combined line limits. Check before computing numbers. */
export function exceedsCodeLimit(before: string, now: string): boolean {
  return exceedsCompareLimit(before, now) || countLines(before) + countLines(now) > MD_CODE_LINE_LIMIT;
}

// At most 40,000 lines combined allow one code unit per line below the surrogate range.
// Compute exact ranges since timing-dependent approximations produce revision numbers inconsistent with native results.
async function lineRanges(a: string[], b: string[], signal?: AbortSignal): Promise<readonly Range[]> {
  const ids = new Map<string, number>();
  const encode = (lines: string[]) => {
    const values = new Uint16Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let id = ids.get(line);
      if (!id) {
        id = ids.size + 256;
        ids.set(line, id);
      }
      values[i] = id;
    }
    return values;
  };
  const x = encode(a);
  const y = encode(b);
  let start = 0;
  let u = x.length;
  let v = y.length;
  while (start < u && start < v && x[start] === y[start]) start++;
  while (u > start && v > start && x[u - 1] === y[v - 1]) { u--; v--; }
  if (start === u && start === v) return [];
  // Skip Myers search if no lines overlap after removing shared prefix and suffix.
  if (u > start && v > start && u + v - 2 * start > 32) {
    const seen = new Uint8Array(ids.size + 256);
    for (let i = start; i < u; i++) seen[x[i]] = 1;
    let j = start;
    while (j < v && !seen[y[j]]) j++;
    if (j === v) return [{ fromA: start, toA: u, fromB: start, toB: v }];
  }
  const left = String.fromCharCode(...x);
  const right = String.fromCharCode(...y);
  // Upper edit distance bound from pairing corresponding positions. Handle small edits without worker startup.
  let distance = Math.abs(u - v);
  for (let i = start; i < Math.min(u, v); i++) if (x[i] !== y[i]) distance += 2;
  if (distance > 2400 && Math.min(u, v) > start && typeof Worker !== 'undefined') {
    const ranges = await workerRanges(left, right, signal);
    if (ranges) return ranges;
  }
  return diff(left, right);
}

async function workerRanges(left: string, right: string, signal?: AbortSignal): Promise<Range[] | undefined> {
  let worker: Worker | undefined;
  let cancel: (() => void) | undefined;
  try {
    worker = new Worker(location.protocol === 'file:' ? './code-lines.js' : '/lair/web/renderer/code-lines.js');
    return await new Promise<Range[] | undefined>(resolve => {
      cancel = () => resolve([]);
      signal?.addEventListener('abort', cancel, { once: true });
      worker!.onmessage = event => resolve(event.data);
      worker!.onerror = event => { event.preventDefault(); resolve(undefined); };
      worker!.postMessage([left, right]);
    });
  } catch {
    return undefined;
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    worker?.terminate();
  }
}

async function lineLabels(versions: string[][], main: readonly Range[], signal?: AbortSignal): Promise<number[]> {
  let labels = new Array<number>(versions[0].length).fill(0);
  for (let v = 1; v < versions.length; v++) {
    const ranges = versions.length === 2 ? main : await lineRanges(versions[v - 1], versions[v], signal);
    if (signal?.aborted) return [];
    const next = new Array<number>(versions[v].length).fill(v);
    let i = 0;
    let j = 0;
    for (const r of ranges) {
      while (j < r.fromB) next[j++] = labels[i++];
      i = r.toA;
      j = r.toB;
    }
    while (j < next.length) next[j++] = labels[i++];
    labels = next;
  }
  return labels;
}

let nativeUnavailable = false;

/** When revision numbers are needed send base, intermediate revisions and current text once with the main comparison. */
export async function compareCode(before: string, now: string, versions: string[] | undefined,
  highlight: (text: string) => string | undefined, live: () => boolean, signal?: AbortSignal) {
  if (exceedsCodeLimit(before, now)) return null;
  if (versions && versions.length > 2) {
    let previous = 0;
    let total = 0;
    for (const text of versions) {
      total += text.length;
      const count = countLines(text);
      if (total > MD_DIFF_CHAR_LIMIT || previous + count > MD_CODE_LINE_LIMIT) {
        versions = undefined;
        break;
      }
      previous = count;
    }
  }

  const compare = !nativeUnavailable && (window.lair as Partial<MdDiffBridge>).compareCodeLines;
  const texts = versions ?? [before, now];
  // N-API string conversion replaces unpaired surrogates with replacement characters.
  const result = compare && !texts.some(t => /[\uD800-\uDFFF]/u.test(t))
    ? await compare(texts, !!versions).catch(() => undefined) : undefined;
  if (!live()) return null;
  if (result === null) nativeUnavailable = true;

  const a = splitLines(before);
  const b = splitLines(now);
  const ka = before.includes('\r') ? a.map(stripCr) : a;
  const kb = now.includes('\r') ? b.map(stripCr) : b;
  let ranges: readonly Range[];
  let labels: number[] = [];
  if (result) {
    const data = result.ranges;
    const edits: Range[] = [];
    for (let i = 0; i < data.length; i += 4) {
      edits.push({ fromA: data[i], toA: data[i + 1], fromB: data[i + 2], toB: data[i + 3] });
    }
    ranges = edits;
    labels = Array.from(result.labels);
  } else {
    ranges = await lineRanges(ka, kb, signal);
    if (!live()) return null;
    if (versions) {
      labels = await lineLabels([ka, ...versions.slice(1, -1).map(t => splitLines(t).map(stripCr)), kb], ranges, signal);
      if (!live()) return null;
    }
  }
  return { labels, cmp: assemble(a, b, ka, kb, ranges, before, now, highlight, result?.words ? wordReader(result.words) : wordDiff) };
}

function assemble(a: string[], b: string[], ka: string[], kb: string[], ranges: readonly Range[],
  before: string, now: string, highlight: (text: string) => string | undefined, readWords: typeof wordDiff): CodeCompare {
  const counts = { mod: 0, add: 0, del: 0 };
  const items: Item[] = [];
  let hunks = 0;
  const pushSame = (fromA: number, fromB: number, n: number) => {
    if (n <= 0) return;
    const rows: Row[] = [];
    for (let i = 0; i < n; i++) rows.push({ kind: 'same', bi: fromA + i, ni: fromB + i });
    items.push({ hunk: -1, rows });
  };
  let ia = 0;
  let ib = 0;
  for (const r of ranges) {
    // Ranges empty on both sides after normalization are neither changes nor navigation targets.
    if (r.fromA === r.toA && r.fromB === r.toB) continue;
    pushSame(ia, ib, r.fromA - ia);
    // Pair in order within ranges as modifications or deletion plus addition. Treat leftovers as deletions or additions.
    const na = r.toA - r.fromA;
    const nb = r.toB - r.fromB;
    const pairs = Math.min(na, nb);
    const rows: Row[] = [];
    for (let i = 0; i < pairs; i++) {
      const bi = r.fromA + i;
      const ni = r.fromB + i;
      const words = readWords(ka[bi], kb[ni]);
      if (words) {
        rows.push({ kind: 'mod', bi, ni, words });
      } else {
        rows.push({ kind: 'del', bi, ni: -1 });
        rows.push({ kind: 'add', bi: -1, ni });
      }
    }
    for (let i = pairs; i < na; i++) rows.push({ kind: 'del', bi: r.fromA + i, ni: -1 });
    for (let i = pairs; i < nb; i++) rows.push({ kind: 'add', bi: -1, ni: r.fromB + i });
    for (const row of rows) counts[row.kind as CodeChangeKind]++;
    items.push({ hunk: hunks++, rows });
    ia = r.toA;
    ib = r.toB;
  }
  pushSame(ia, ib, a.length - ia);

  return {
    counts,
    hunks,
    beforeLines: a.length,
    nowLines: b.length,
    items,
    beforeHtml: paintedLines(a, before, highlight),
    nowHtml: paintedLines(b, now, highlight),
  };
}

// Shared DOM assembly

export interface CodeViewOptions {
  context: boolean;
  wrap: boolean;
  labels?: number[];
  labelText?: (k: number) => string | undefined;
  collapsedText: (n: number) => string;
  unchangedText: (n: number) => string;
  kindLabel: (k: CodeChangeKind) => string;
}

const SIGNS: Record<CodeChangeKind, string> = { mod: '~', add: '+', del: '−' };

interface Piece { hunk: number; rows: Row[]; gap?: boolean }

/** Keep three unchanged lines around changes and split remaining middles of four or more lines into gaps. */
function planPieces(cmp: CodeCompare, context: boolean): Piece[] {
  const out: Piece[] = [];
  cmp.items.forEach((item, idx) => {
    if (item.hunk >= 0 || !context) { out.push({ hunk: item.hunk, rows: item.rows }); return; }
    const head = idx > 0 ? CONTEXT_LINES : 0;
    const tail = idx < cmp.items.length - 1 ? CONTEXT_LINES : 0;
    const hidden = item.rows.length - head - tail;
    if (hidden < GAP_MIN_LINES) { out.push({ hunk: -1, rows: item.rows }); return; }
    if (head) out.push({ hunk: -1, rows: item.rows.slice(0, head) });
    out.push({ hunk: -1, rows: item.rows.slice(head, head + hidden), gap: true });
    if (tail) out.push({ hunk: -1, rows: item.rows.slice(head + hidden) });
  });
  return out;
}

/** Classify pure additions as add, pure deletions as del and mixed hunks as mod. */
function hunkKind(rows: Row[]): CodeChangeKind {
  if (rows.every(r => r.kind === 'add')) return 'add';
  if (rows.every(r => r.kind === 'del')) return 'del';
  return 'mod';
}

/** Use the highest revision among current lines in the hunk for chip text, or undefined if absent. */
function chipText(rows: Row[], options: CodeViewOptions): string | undefined {
  if (!options.labels || !options.labelText) return undefined;
  let k = -1;
  for (const row of rows) {
    if (row.ni < 0) continue;
    const v = options.labels[row.ni];
    if (v !== undefined && v > k) k = v;
  }
  return k < 0 ? undefined : options.labelText(k) || undefined;
}

interface RowOpts { kind?: CodeChangeKind; ln: number; text: string; chip?: string; mark?: number; hunk?: number }

/** Line row HTML helpers precompute symbol aria-label values once. */
function formatter(options: CodeViewOptions) {
  const signs: Record<CodeChangeKind, string> = {
    mod: `<span class="code-chg-sign" role="img" aria-label="${esc(options.kindLabel('mod'))}">${SIGNS.mod}</span>`,
    add: `<span class="code-chg-sign" role="img" aria-label="${esc(options.kindLabel('add'))}">${SIGNS.add}</span>`,
    del: `<span class="code-chg-sign" role="img" aria-label="${esc(options.kindLabel('del'))}">${SIGNS.del}</span>`,
  };
  const row = (o: RowOpts) => {
    const kind = o.kind ? ` data-kind="${o.kind}"` : '';
    const mark = (o.mark === undefined ? '' : ` data-mark="${o.mark}"`) + (o.hunk === undefined ? '' : ` data-hunk="${o.hunk}"`);
    const chip = o.chip ? `<span class="md-chg-req">${esc(o.chip)}</span>` : '';
    const sign = o.kind ? signs[o.kind] : '<span class="code-chg-sign"></span>';
    const ln = o.ln > 0 ? o.ln : '';
    return `<div class="code-chg-row"${kind}${mark}><span class="code-chg-ln">${ln}</span>${sign}<code class="code-chg-text">${o.text}</code>${chip}</div>`;
  };
  const fold = (cls: string, id: number, text: string, delKind: boolean) => {
    const kind = delKind ? ' data-kind="del"' : '';
    const sign = delKind ? signs.del : '<span class="code-chg-sign"></span>';
    return `<div class="code-chg-row ${cls}"${kind} data-fold="${id}"><span class="code-chg-ln"></span>${sign}<button type="button" class="md-chg-expand" aria-expanded="false">${esc(text)}</button></div>`;
  };
  const fill = (hunk: number) =>
    `<div class="code-chg-row is-fill" data-hunk="${hunk}" aria-hidden="true"><span class="code-chg-ln"></span><span class="code-chg-sign"></span><code class="code-chg-text"> </code></div>`;
  return { row, fold, fill };
}

/** Cache line HTML with word markings. */
function inlineText(cmp: CodeCompare, row: Row): string {
  if (row.kind === 'del') return cmp.beforeHtml[row.bi];
  if (row.kind !== 'mod') return cmp.nowHtml[row.ni];
  return (row.inl ??= markHtml(cmp.nowHtml[row.ni], row.words!, 'inline'));
}
const beforeText = (cmp: CodeCompare, row: Row) =>
  row.kind === 'mod' ? (row.bef ??= markHtml(cmp.beforeHtml[row.bi], row.words!, 'before')) : cmp.beforeHtml[row.bi];
const nowText = (cmp: CodeCompare, row: Row) =>
  row.kind === 'mod' ? (row.nw ??= markHtml(cmp.nowHtml[row.ni], row.words!, 'now')) : cmp.nowHtml[row.ni];

/** Delegate expansion clicks to one host. Replace matching data-fold rows in both side-by-side columns with saved HTML. */
function delegateExpand(host: HTMLElement, folds: Map<number, string[]>): void {
  host.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest?.('.md-chg-expand');
    const row = button?.closest<HTMLElement>('.code-chg-row[data-fold]');
    if (!button || !row || !host.contains(row)) return;
    const id = Number(row.dataset.fold);
    const parts = folds.get(id);
    if (!parts) return;
    host.querySelectorAll<HTMLElement>(`.code-chg-row[data-fold="${id}"]`).forEach((r, i) => {
      r.insertAdjacentHTML('beforebegin', parts[i] ?? parts[0]);
      r.remove();
    });
    folds.delete(id);
  });
}

// Inline view

/** marks holds hunk elements in navigation order. */
export function buildCodeView(cmp: CodeCompare, options: CodeViewOptions): { root: HTMLElement; marks: HTMLElement[] } {
  const fmt = formatter(options);
  const folds = new Map<number, string[]>();
  let seq = 0;
  const plainRow = (row: Row) => fmt.row({ ln: row.ni + 1, text: inlineText(cmp, row) });
  let html = '';
  for (const piece of planPieces(cmp, options.context)) {
    if (piece.gap) {
      const id = seq++;
      folds.set(id, [piece.rows.map(plainRow).join('')]);
      html += fmt.fold('is-gap', id, options.unchangedText(piece.rows.length), false);
      continue;
    }
    if (piece.hunk < 0) {
      for (const row of piece.rows) html += plainRow(row);
      continue;
    }
    // Between modified lines place deletions before additions in each run. Fold more than six deletions per run into one row.
    const rows = piece.rows;
    const delRow = (row: Row) => fmt.row({ kind: 'del', ln: 0, text: inlineText(cmp, row) });
    html += `<div class="code-chg-hunk" data-kind="${hunkKind(rows)}" data-hunk="${piece.hunk}">`;
    let chip = chipText(rows, options);
    const nowRow = (row: Row) => {
      const text = fmt.row({ kind: row.kind as CodeChangeKind, ln: row.ni + 1, text: inlineText(cmp, row), chip });
      chip = undefined;
      return text;
    };
    let segDels: Row[] = [];
    let segAdds: Row[] = [];
    const flush = () => {
      if (segDels.length > DEL_FOLD_LINES) {
        const id = seq++;
        folds.set(id, [segDels.map(delRow).join('')]);
        html += fmt.fold('is-fold', id, options.collapsedText(segDels.length), true);
      } else {
        for (const row of segDels) html += delRow(row);
      }
      for (const row of segAdds) html += nowRow(row);
      segDels = [];
      segAdds = [];
    };
    for (const row of rows) {
      if (row.kind === 'mod') {
        flush();
        html += nowRow(row);
      } else if (row.kind === 'del') {
        segDels.push(row);
      } else {
        segAdds.push(row);
      }
    }
    flush();
    html += '</div>';
  }
  const root = document.createElement('div');
  root.className = options.wrap ? 'code-chg is-wrapped' : 'code-chg';
  const rowsEl = document.createElement('div');
  rowsEl.className = 'code-chg-rows';
  rowsEl.innerHTML = html;
  root.appendChild(rowsEl);
  delegateExpand(root, folds);
  return { root, marks: Array.from(rowsEl.querySelectorAll<HTMLElement>('.code-chg-hunk')) };
}

// Side-by-side view

/** Two columns without folding. marks targets each hunk's first current line or first previous line for deletion-only hunks. */
export function buildCodeSide(cmp: CodeCompare, options: CodeViewOptions & { beforeHead: string; nowHead: string }): { el: HTMLElement; marks: HTMLElement[] } {
  const fmt = formatter(options);
  const folds = new Map<number, string[]>();
  let seq = 0;
  let left = '';
  let right = '';
  for (const piece of planPieces(cmp, options.context)) {
    if (piece.gap) {
      const id = seq++;
      folds.set(id, [
        piece.rows.map(r => fmt.row({ ln: r.bi + 1, text: cmp.beforeHtml[r.bi] })).join(''),
        piece.rows.map(r => fmt.row({ ln: r.ni + 1, text: cmp.nowHtml[r.ni] })).join(''),
      ]);
      const gap = fmt.fold('is-gap', id, options.unchangedText(piece.rows.length), false);
      left += gap;
      right += gap;
      continue;
    }
    if (piece.hunk < 0) {
      for (const r of piece.rows) {
        left += fmt.row({ ln: r.bi + 1, text: cmp.beforeHtml[r.bi] });
        right += fmt.row({ ln: r.ni + 1, text: cmp.nowHtml[r.ni] });
      }
      continue;
    }
    // One row per line in a hunk with an empty opposite cell for unmatched lines.
    const rows = piece.rows;
    const hasNow = rows.some(r => r.ni >= 0);
    const chip = chipText(rows, options);
    let markedNow = false;
    let markedDel = false;
    const hunk = piece.hunk;
    for (const r of rows) {
      if (r.kind === 'del') {
        const mark = !hasNow && !markedDel ? hunk : undefined;
        markedDel = true;
        left += fmt.row({ kind: 'del', ln: r.bi + 1, text: beforeText(cmp, r), mark, hunk });
        right += fmt.fill(hunk);
        continue;
      }
      const mark = !markedNow ? hunk : undefined;
      const rowChip = !markedNow ? chip : undefined;
      markedNow = true;
      if (r.kind === 'add') {
        left += fmt.fill(hunk);
      } else {
        left += fmt.row({ kind: 'mod', ln: r.bi + 1, text: beforeText(cmp, r), hunk });
      }
      right += fmt.row({ kind: r.kind as CodeChangeKind, ln: r.ni + 1, text: nowText(cmp, r), chip: rowChip, mark, hunk });
    }
  }

  const el = document.createElement('div');
  el.className = 'code-chg-side';
  const column = (head: string, html: string) => {
    const col = document.createElement('div');
    col.className = 'code-chg-side-col';
    const headEl = document.createElement('div');
    headEl.className = 'md-chg-side-head';
    headEl.textContent = head;
    const pane = document.createElement('div');
    pane.className = 'code-chg code-chg-pane';
    const rowsEl = document.createElement('div');
    rowsEl.className = 'code-chg-rows';
    rowsEl.innerHTML = html;
    pane.appendChild(rowsEl);
    col.append(headEl, pane);
    return col;
  };
  el.append(column(options.beforeHead, left), column(options.nowHead, right));
  delegateExpand(el, folds);
  const marks = Array.from(el.querySelectorAll<HTMLElement>('[data-mark]'))
    .sort((x, y) => Number(x.dataset.mark) - Number(y.dataset.mark));
  return { el, marks };
}
