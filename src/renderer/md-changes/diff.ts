// Compute Markdown preview changes and assemble the DOM.
// Accept labels as arguments to stay independent of UI state and i18n.
import { MD_DIFF_BLOCK_LIMIT, MD_DIFF_CHAR_LIMIT, MD_DIFF_HISTORY_LIMIT, type MdDiffBridge } from '../../shared/ipc-channels.js';
import { diff } from '@codemirror/merge';

export type MdChangeKind = 'mod' | 'add' | 'del';

export interface MdMarkedView {
  root: HTMLElement;
  marks: HTMLElement[];
  counts: { mod: number; add: number; del: number };
}

export interface MdMarkOptions {
  labels?: (string | undefined)[];
  collapsedText: (count: number) => string;
  kindLabel: (kind: MdChangeKind) => string;
}

export const MAX_WORD_CHARS = 20_000;
export const SINGLE_UNIT_IDS = 6400;
export const MAX_WORD_RATIO = 0.6;
const COLLAPSE_COUNT = 2;
const COLLAPSE_CHARS = 280;
/** Maximum numbered versions, excluding the baseline and including current text. */
const MAX_LABEL_VERSIONS = MD_DIFF_HISTORY_LIMIT + 1;
/** Time limit per character diff in milliseconds. */
const DIFF_TIMEOUT_MS = 200;

interface Blk { type: string; raw: string; html: string }
/** Inject markdownBlocks from markdown.ts to split top-level blocks without circular imports. */
export type MdBlocksFn = (text: string) => Blk[];
export type MdBlock = Blk;
export interface Range { fromA: number; toA: number; fromB: number; toB: number }
export interface Op { kind: 'same' | 'mod' | 'add' | 'del'; before?: Blk; now?: Blk; beforeIndex: number; nowIndex: number }

// Compute the longest common subsequence of items via string diff.

interface Encoded { str: string; u2i: number[] }

/** Assign each item a unique private-use character starting at U+E000, then U+F0000 on overflow. Map character positions back to item indices. */
function encode(items: string[], map: Map<string, string>): Encoded {
  let str = '';
  const u2i: number[] = [];
  for (let i = 0; i < items.length; i++) {
    let ch = map.get(items[i]);
    if (ch === undefined) {
      const n = map.size;
      const cp = n < SINGLE_UNIT_IDS ? 0xE000 + n : 0xF0000 + (n - SINGLE_UNIT_IDS);
      if (cp > 0xFFFFD) throw new Error('too many distinct items');
      ch = String.fromCodePoint(cp);
      map.set(items[i], ch);
    }
    str += ch;
    for (let k = 0; k < ch.length; k++) u2i.push(i);
  }
  u2i.push(items.length);
  return { str, u2i };
}

function ceilItem(e: Encoded, unit: number): number {
  if (unit > 0 && unit < e.u2i.length - 1 && e.u2i[unit - 1] === e.u2i[unit]) return e.u2i[unit] + 1;
  return e.u2i[unit];
}

/** Ordered nonoverlapping changed ranges in item indices. */
export function diffItems(a: string[], b: string[]): Range[] {
  const map = new Map<string, string>();
  const ea = encode(a, map);
  const eb = encode(b, map);
  const out: Range[] = [];
  let pa = 0;
  let pb = 0;
  for (const c of diff(ea.str, eb.str, { timeout: DIFF_TIMEOUT_MS })) {
    const fromA = Math.max(ea.u2i[c.fromA], pa);
    const toA = Math.max(ceilItem(ea, c.toA), fromA);
    const fromB = Math.max(eb.u2i[c.fromB], pb);
    const toB = Math.max(ceilItem(eb, c.toB), fromB);
    if (toA === fromA && toB === fromB) continue;
    out.push({ fromA, toA, fromB, toB });
    pa = toA;
    pb = toB;
  }
  return out;
}

// Block pairing

// Compare source and parsed output together. Reference link definitions affect only html and omitted image URLs only raw.
const blockKey = (b: Blk) => `${b.raw.trim()}\u0000${b.html}`;

// align maps each new block to its one-based old position or zero if absent. Only gaps between matching runs changed.
function alignedRanges(a: Uint16Array, b: Uint16Array, match: Uint16Array): Range[] {
  const ranges: Range[] = [];
  let fromA = 0;
  let fromB = 0;
  for (let j = 0; j <= b.length; j++) {
    const next = j === b.length ? a.length + 1 : match[j];
    if (!next) continue;
    if (fromA !== next - 1 || fromB !== j) ranges.push({ fromA, toA: next - 1, fromB, toB: j });
    fromA = next;
    fromB = j + 1;
  }

  // Follow @codemirror/merge 6.12.2 normalization. Each block occupies one code unit so surrogate adjustments are unnecessary.
  const x = String.fromCharCode(...a);
  const y = String.fromCharCode(...b);
  let moved: boolean;
  do {
    let count = 0;
    for (const r of ranges) {
      const last = ranges[count - 1];
      if (last && last.toA === r.fromA && last.toB === r.fromB) {
        last.toA = r.toA;
        last.toB = r.toB;
      } else ranges[count++] = r;
    }
    ranges.length = count;
    moved = false;
    for (let i = 0; i < count; i++) {
      const r = ranges[i];
      // Match the original first commonPrefix check by comparing fromA with toB.
      if (r.fromA !== r.toB) {
        while (r.fromA < r.toA && r.fromB < r.toB && a[r.fromA] === b[r.fromB]) {
          r.fromA++;
          r.fromB++;
        }
      }
      while (r.fromA < r.toA && r.fromB < r.toB && a[r.toA - 1] === b[r.toB - 1]) {
        r.toA--;
        r.toB--;
      }
      if (r.fromA !== r.toA && r.fromB !== r.toB) continue;
      const left = ranges[i - 1]?.toA ?? 0;
      const right = ranges[i + 1]?.fromA ?? a.length;
      if (left === r.fromA || right === r.toA) continue;
      const change = r.fromA === r.toA ? y.slice(r.fromB, r.toB) : x.slice(r.fromA, r.toA);
      // If insertions or deletions can shift across adjacent matches, merge touching changes on the next pass.
      const shift = change.endsWith(x.slice(left, r.fromA)) ? left - r.fromA
        : change.startsWith(x.slice(r.toA, right)) ? right - r.toA : 0;
      if (!shift) continue;
      r.fromA += shift;
      r.toA += shift;
      r.fromB += shift;
      r.toB += shift;
      moved = true;
    }
  } while (moved);
  return ranges;
}

let nativeUnavailable = false;

async function blockRanges(before: Blk[], now: Blk[], live: () => boolean): Promise<Range[] | null> {
  const align = !nativeUnavailable && (window.lair as Partial<MdDiffBridge>).alignMdBlocks;
  if (align) {
    const ids = new Map<string, number>();
    const id = (block: Blk) => {
      const key = blockKey(block);
      const value = ids.get(key);
      if (value !== undefined) return value;
      ids.set(key, ids.size + 1);
      return ids.size;
    };
    const a = Uint16Array.from(before, id);
    const b = Uint16Array.from(now, id);
    const match = await align(a, b).catch(() => undefined);
    if (!live()) return null;
    if (match === null) nativeUnavailable = true;
    if (match && match.length === b.length) return alignedRanges(a, b, match);
  }
  return diffItems(before.map(blockKey), now.map(blockKey));
}

async function compareBlocks(before: Blk[], now: Blk[], live: () => boolean): Promise<Op[] | null> {
  if (before.length + now.length > MD_DIFF_BLOCK_LIMIT) return null;
  const ranges = await blockRanges(before, now, live);
  if (!ranges || !live()) return null;
  ranges.push({ fromA: before.length, toA: before.length, fromB: now.length, toB: now.length });
  const ops: Op[] = [];
  let ia = 0;
  let ib = 0;
  for (const r of ranges) {
    while (ia < r.fromA && ib < r.fromB) {
      ops.push({ kind: 'same', before: before[ia], now: now[ib], beforeIndex: ia, nowIndex: ib });
      ia++;
      ib++;
    }
    ia = r.fromA;
    ib = r.fromB;
    // Pair changed blocks of the same type from the front. Treat skipped old blocks as deletions.
    // Stack positions in reverse to pop the earliest remaining position.
    const positions = new Map<string, number[]>();
    for (let k = r.toA - 1; k >= ia && ib < r.toB; k--) {
      const type = before[k].type;
      const list = positions.get(type);
      if (list) list.push(k);
      else positions.set(type, [k]);
    }
    let p = ia;
    for (let j = ib; j < r.toB; j++) {
      const list = positions.get(now[j].type);
      let q = list?.pop();
      while (q !== undefined && q < p) q = list?.pop();
      if (q !== undefined) {
        for (let k = p; k < q; k++) ops.push({ kind: 'del', before: before[k], beforeIndex: k, nowIndex: -1 });
        ops.push({ kind: 'mod', before: before[q], now: now[j], beforeIndex: q, nowIndex: j });
        p = q + 1;
      } else {
        ops.push({ kind: 'add', now: now[j], beforeIndex: -1, nowIndex: j });
      }
    }
    for (let k = p; k < r.toA; k++) ops.push({ kind: 'del', before: before[k], beforeIndex: k, nowIndex: -1 });
    ia = r.toA;
    ib = r.toB;
  }
  return ops;
}

/** Cheap combined length check before splitting blocks. */
export function exceedsCompareLimit(before: string, now: string): boolean {
  return before.length + now.length > MD_DIFF_CHAR_LIMIT;
}

/** Run the main comparison once before numbering. Return null on cancellation or limit overflow. */
export async function compareMarkdown(before: string, now: string, blocks: MdBlocksFn, live: () => boolean): Promise<Op[] | null> {
  if (exceedsCompareLimit(before, now)) return null;
  return compareBlocks(blocks(before), blocks(now), live);
}

// Word highlighting

const HANGUL = /[ㄱ-ㆎ가-힣]/;
const WORD_PART = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

/** Split whitespace and non-whitespace runs. Further split non-whitespace runs without Hangul into words and punctuation. */
export function tokenize(text: string): string[] {
  if (!HANGUL.test(text)) return text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
  const out: string[] = [];
  for (const chunk of text.match(/\s+|\S+/g) ?? []) {
    if (/^\s/.test(chunk) || HANGUL.test(chunk)) out.push(chunk);
    else out.push(...(chunk.match(WORD_PART) ?? [chunk]));
  }
  return out;
}

const isSpace = (s: string) => /^\s+$/.test(s);

function holderOf(html: string): HTMLElement {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder;
}

interface TextEntry { node: Text; start: number; end: number }

function inSkipped(node: Node): boolean {
  return Boolean(node.parentElement?.closest('pre, table'));
}

function wrapRange(entry: TextEntry, from: number, to: number): HTMLElement | null {
  if (inSkipped(entry.node) || to <= from) return null;
  const head = entry.node;
  const mid = from > 0 ? head.splitText(from) : head;
  if (to - from < mid.data.length) mid.splitText(to - from);
  const ins = document.createElement('ins');
  ins.className = 'md-chg-word';
  mid.parentNode?.insertBefore(ins, mid);
  ins.appendChild(mid);
  return ins;
}

function delElement(text: string): HTMLElement {
  const del = document.createElement('del');
  del.className = 'md-chg-word';
  del.textContent = text;
  return del;
}

/** Mark additions with ins and deletions with del at their positions in the current block holder. Leave ineligible blocks untouched. */
function markWords(holder: HTMLElement, beforeHtml: string, type: string): void {
  if (type === 'code' || type === 'table') return;
  const nowText = holder.textContent ?? '';
  const beforeText = holderOf(beforeHtml).textContent ?? '';
  if (nowText.length > MAX_WORD_CHARS || beforeText.length > MAX_WORD_CHARS) return;
  let ta: string[];
  let tb: string[];
  let ranges: Range[];
  try {
    ta = tokenize(beforeText);
    tb = tokenize(nowText);
    ranges = diffItems(ta, tb);
  } catch { return; }
  if (!ranges.length) return;

  // Use block marks alone when changed words excluding whitespace exceed 60% of both sides' words.
  const words = (list: string[]) => list.reduce((n, s) => n + (isSpace(s) ? 0 : 1), 0);
  let changed = 0;
  for (const r of ranges) changed += words(ta.slice(r.fromA, r.toA)) + words(tb.slice(r.fromB, r.toB));
  const total = words(ta) + words(tb);
  if (!total || changed / total > MAX_WORD_RATIO) return;

  const offsets: number[] = [0];
  for (const token of tb) offsets.push(offsets[offsets.length - 1] + token.length);

  const entries: TextEntry[] = [];
  const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
  let pos = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (!node.data.length) continue;
    entries.push({ node, start: pos, end: pos + node.data.length });
    pos += node.data.length;
  }
  if (!entries.length) return;

  // Edit backward to preserve earlier character offsets.
  for (let ri = ranges.length - 1; ri >= 0; ri--) {
    const r = ranges[ri];
    let fb = r.fromB;
    let tbEnd = r.toB;
    while (fb < tbEnd && isSpace(tb[fb])) fb++;
    while (tbEnd > fb && isSpace(tb[tbEnd - 1])) tbEnd--;
    const hasIns = fb < tbEnd;
    const delText = ta.slice(r.fromA, r.toA).join('').trim();

    let firstIns: HTMLElement | null = null;
    if (hasIns) {
      const s = offsets[fb];
      const e = offsets[tbEnd];
      for (let k = entries.length - 1; k >= 0; k--) {
        const entry = entries[k];
        if (entry.end <= s || entry.start >= e) continue;
        const ins = wrapRange(entry, Math.max(s, entry.start) - entry.start, Math.min(e, entry.end) - entry.start);
        if (ins) firstIns = ins;
      }
    }
    if (!delText) continue;
    if (firstIns) {
      firstIns.parentNode?.insertBefore(delElement(delText), firstIns);
    } else if (!hasIns) {
      const p = offsets[r.fromB];
      let entry = entries.find(x => x.start <= p && p < x.end);
      if (entry) {
        if (inSkipped(entry.node)) continue;
        const local = p - entry.start;
        const tail = local > 0 ? entry.node.splitText(local) : entry.node;
        tail.parentNode?.insertBefore(delElement(delText), tail);
      } else {
        entry = entries[entries.length - 1];
        if (inSkipped(entry.node)) continue;
        entry.node.parentNode?.insertBefore(delElement(delText), entry.node.nextSibling);
      }
    }
  }
}

// Inline change marks

const SIGNS: Record<MdChangeKind, string> = { mod: '~', add: '+', del: '−' };

function wrapper(kind: MdChangeKind, options: MdMarkOptions, label?: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'md-chg';
  wrap.dataset.kind = kind;
  const sign = document.createElement('span');
  sign.className = 'md-chg-sign';
  sign.setAttribute('role', 'img');
  sign.setAttribute('aria-label', options.kindLabel(kind));
  sign.textContent = SIGNS[kind];
  wrap.appendChild(sign);
  if (label) {
    const chip = document.createElement('span');
    chip.className = 'md-chg-req';
    chip.textContent = label;
    wrap.appendChild(chip);
  }
  return wrap;
}

function appendHtml(parent: HTMLElement, html: string): void {
  const holder = holderOf(html);
  while (holder.firstChild) parent.appendChild(holder.firstChild);
}

function emptyRoot(): HTMLElement {
  const root = document.createElement('div');
  root.className = 'lair-preview-markdown md-marked';
  return root;
}

export function buildMarkedView(ops: Op[], options: MdMarkOptions): MdMarkedView {
  const counts = { mod: 0, add: 0, del: 0 };
  const root = emptyRoot();
  const marks: HTMLElement[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === 'same') {
      appendHtml(root, op.now!.html);
      continue;
    }
    if (op.kind === 'add' || op.kind === 'mod') {
      const wrap = wrapper(op.kind, options, options.labels?.[op.nowIndex] || undefined);
      const holder = holderOf(op.now!.html);
      if (op.kind === 'mod') markWords(holder, op.before!.html, op.now!.type);
      while (holder.firstChild) wrap.appendChild(holder.firstChild);
      root.appendChild(wrap);
      marks.push(wrap);
      counts[op.kind]++;
      continue;
    }
    // Group consecutive deleted blocks and collapse long runs to one line.
    let j = i;
    while (j < ops.length && ops[j].kind === 'del') j++;
    const run = ops.slice(i, j);
    i = j - 1;
    const rawSum = run.reduce((n, o) => n + o.before!.raw.length, 0);
    counts.del += run.length;
    if (run.length > COLLAPSE_COUNT || rawSum > COLLAPSE_CHARS) {
      const wrap = wrapper('del', options);
      wrap.classList.add('is-collapsed');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'md-chg-expand';
      button.setAttribute('aria-expanded', 'false');
      button.textContent = options.collapsedText(run.length);
      const hidden = document.createElement('div');
      hidden.className = 'md-chg-hidden';
      hidden.hidden = true;
      for (const o of run) appendHtml(hidden, o.before!.html);
      button.addEventListener('click', () => {
        hidden.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        button.hidden = true;
        wrap.classList.remove('is-collapsed');
      });
      wrap.append(button, hidden);
      root.appendChild(wrap);
      marks.push(wrap);
    } else {
      for (const o of run) {
        const wrap = wrapper('del', options);
        appendHtml(wrap, o.before!.html);
        root.appendChild(wrap);
        marks.push(wrap);
      }
    }
  }
  return { root, marks, counts };
}

// Request numbers beside blocks

/** Last version changing each current block (1..n), or zero if unchanged since texts[0]. Return an empty array above nine nonbaseline versions or the total character limit. */
export async function blockLabelIndexes(texts: string[], markdownBlocks: MdBlocksFn, mainOps: Op[], live: () => boolean): Promise<number[]> {
  if (texts.length < 2 || texts.length - 1 > MAX_LABEL_VERSIONS) return [];
  if (texts.reduce((n, text) => n + text.length, 0) > MD_DIFF_CHAR_LIMIT) return [];
  try {
    const versions = texts.map(text => markdownBlocks(text));
    let labels: number[] = versions[0].map(() => 0);
    for (let v = 1; v < versions.length; v++) {
      const ops = versions.length === 2
        ? mainOps
        : await compareBlocks(versions[v - 1], versions[v], live);
      if (!ops || !live()) return [];
      const next: number[] = versions[v].map(() => v);
      for (const op of ops) {
        if (op.kind === 'same') next[op.nowIndex] = labels[op.beforeIndex];
      }
      labels = next;
    }
    return labels;
  } catch { return []; }
}

// Side-by-side view

function sideColumn(side: 'left' | 'right'): HTMLElement {
  const col = document.createElement('div');
  col.className = `lair-preview-markdown md-side md-side-${side}`;
  return col;
}

function sideBlock(html: string): HTMLElement {
  const block = document.createElement('div');
  block.className = 'md-side-block';
  appendHtml(block, html);
  return block;
}

/** marks contains navigation targets in change order, on the right for mod/add and left for del. */
export function buildSideBySide(sideOps: Op[]) {
  const left = sideColumn('left');
  const right = sideColumn('right');
  const pairs: [HTMLElement, HTMLElement][] = [];
  const marks: HTMLElement[] = [];
  for (let i = 0; i < sideOps.length; i++) {
    const op = sideOps[i];
    if (op.kind === 'del') {
      // Count long deletion runs as one navigation stop as in inline mode, keeping every block on the left.
      let j = i;
      while (j < sideOps.length && sideOps[j].kind === 'del') j++;
      const run = sideOps.slice(i, j);
      i = j - 1;
      const rawSum = run.reduce((n, o) => n + o.before!.raw.length, 0);
      const collapsed = run.length > COLLAPSE_COUNT || rawSum > COLLAPSE_CHARS;
      run.forEach((o, k) => {
        const block = sideBlock(o.before!.html);
        block.classList.add('md-chg');
        block.dataset.kind = 'del';
        left.appendChild(block);
        if (!collapsed || k === 0) marks.push(block);
      });
      continue;
    }
    const r = sideBlock(op.now!.html);
    if (op.kind === 'add') {
      r.dataset.kind = 'add';
      right.appendChild(r);
      marks.push(r);
      continue;
    }
    const l = sideBlock(op.before!.html);
    if (op.kind === 'mod') {
      l.dataset.kind = 'mod';
      r.dataset.kind = 'mod';
      marks.push(r);
    }
    left.appendChild(l);
    right.appendChild(r);
    pairs.push([l, r]);
  }
  return { left, right, pairs, marks };
}
