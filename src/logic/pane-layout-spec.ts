// Pure conversions between layout text and pane trees without accessing the DOM or app state.
// node = paneNumber | '+' | ('h'|'v') '[' item (',' item)+ ']', item = [weight ':'] node. h runs left to right, v top to bottom.
import { createLeaf, MAX_LEAVES, SIZE_A_MAX, SIZE_A_MIN, type SplitDir, type TreeNode } from './pane-layout-tree';

/** Parsed layout. pane is a one-based existing pane number or null for a new empty pane ('+'). */
export type LayoutSpec =
  | { type: 'pane'; pane: number | null }
  | { type: 'group'; dir: SplitDir; items: { share: number; node: LayoutSpec }[] };

/** syntax covers malformed text and partial weights, panes flags missing or repeated panes, max flags excess panes and ratio flags out-of-range splits. */
export type LayoutSpecError = 'syntax' | 'panes' | 'max' | 'ratio';

const RATIO_EPS = 1e-9;
/** Allow rounding error when reapplying integer weights. Clamp ratios to the valid range during tree construction. */
const RANGE_SLACK = 1e-4;

function read(text: string): LayoutSpec | null {
  const source = text.replace(/\s+/g, ' ').trim();
  let at = 0;
  const skip = () => { while (source[at] === ' ') at += 1; };
  const take = (char: string): boolean => { skip(); if (source[at] !== char) return false; at += 1; return true; };
  const number = (): number | null => {
    skip();
    const found = /^\d+/.exec(source.slice(at));
    if (!found) return null;
    at += found[0].length;
    return Number(found[0]);
  };
  const node = (): LayoutSpec | null => {
    skip();
    if (take('+')) return { type: 'pane', pane: null };
    const dir = source[at];
    if (dir !== 'h' && dir !== 'v') {
      const pane = number();
      return pane === null ? null : { type: 'pane', pane };
    }
    at += 1;
    if (!take('[')) return null;
    const items: { share: number | null; node: LayoutSpec }[] = [];
    do {
      skip();
      // A number followed by ':' is a weight. Otherwise it identifies a pane.
      const mark = at;
      let share: number | null = number();
      if (share === null || !take(':')) { share = null; at = mark; }
      const child = node();
      if (!child) return null;
      items.push({ share, node: child });
    } while (take(','));
    if (!take(']') || items.length < 2) return null;
    const given = items.filter(item => item.share !== null).length;
    if ((given && given !== items.length) || items.some(item => item.share !== null && !(item.share > 0 && Number.isSafeInteger(item.share)))) return null;
    return { type: 'group', dir, items: items.map(item => ({ share: item.share ?? 1, node: item.node })) };
  };
  const root = node();
  skip();
  return root && at === source.length ? root : null;
}

/** Split ratio for item i in a group of n equals its weight divided by the remaining weight sum. */
const ratioAt = (items: readonly { share: number }[], index: number): number =>
  items[index].share / items.slice(index).reduce((sum, item) => sum + item.share, 0);

function ratiosFit(spec: LayoutSpec): boolean {
  if (spec.type === 'pane') return true;
  for (let index = 0; index < spec.items.length - 1; index += 1) {
    const ratio = ratioAt(spec.items, index);
    if (ratio < SIZE_A_MIN - RANGE_SLACK || ratio > SIZE_A_MAX + RANGE_SLACK) return false;
  }
  return spec.items.every(item => ratiosFit(item.node));
}

function slots(spec: LayoutSpec): (number | null)[] {
  return spec.type === 'pane' ? [spec.pane] : spec.items.flatMap(item => slots(item.node));
}

/** Parse and validate the layout. Each existing pane number from 1 through count must appear exactly once. */
export function parseLayoutSpec(text: string, count: number): { ok: true; spec: LayoutSpec } | { ok: false; error: LayoutSpecError } {
  const spec = read(text);
  if (!spec) return { ok: false, error: 'syntax' };
  const all = slots(spec);
  const numbers = all.filter((pane): pane is number => pane !== null);
  if (numbers.length !== count || new Set(numbers).size !== count || numbers.some(pane => pane < 1 || pane > count)) return { ok: false, error: 'panes' };
  if (all.length > MAX_LEAVES) return { ok: false, error: 'max' };
  if (!ratiosFit(spec)) return { ok: false, error: 'ratio' };
  return { ok: true, spec };
}

/** Build a binary split tree. paneId resolves existing pane numbers and newId supplies IDs for '+' slots, starting from the left or top. */
export function treeFromSpec(spec: LayoutSpec, paneId: (pane: number) => string, newId: () => string): TreeNode {
  if (spec.type === 'pane') return createLeaf(spec.pane === null ? newId() : paneId(spec.pane));
  const children = spec.items.map(item => treeFromSpec(item.node, paneId, newId));
  const chain = (index: number): TreeNode => index === children.length - 1 ? children[index]
    : { type: 'split', dir: spec.dir, a: children[index], b: chain(index + 1), sizeA: Math.min(SIZE_A_MAX, Math.max(SIZE_A_MIN, ratioAt(spec.items, index))) };
  return chain(0);
}

/**
 * Flatten only same-direction splits along the right branch (b) into one group with weights summing to 1.
 * Keep same-direction left splits (a) nested to match treeFromSpec and reproduce the same tree when reapplying the text.
 */
function flatten(node: TreeNode, dir: SplitDir, share: number): { node: TreeNode; share: number }[] {
  if (node.type !== 'split' || node.dir !== dir) return [{ node, share }];
  return [{ node: node.a, share: share * node.sizeA }, ...flatten(node.b, dir, share * (1 - node.sizeA))];
}

/** Scale unit-sum weights to integers targeting total, rounding up the largest remainders first. Give even tiny weights a minimum of 1. */
function rounded(shares: number[], total: number): number[] {
  const exact = shares.map(share => share * total);
  const result = exact.map(value => Math.floor(value + RATIO_EPS));
  let left = total - result.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({ index, rest: value - result[index] })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) { if (left <= 0) break; result[index] += 1; left -= 1; }
  return result.map(value => Math.max(1, value));
}

/** Use percentages for group weights unless rounding would put reapplied ratios out of range, then increase precision. */
function shareNumbers(shares: number[]): number[] {
  const fits = (numbers: number[], total: number) => {
    const items = numbers.map(share => ({ share }));
    // A sum above total means raising tiny weights to 1 distorted the ratios.
    return numbers.reduce((sum, value) => sum + value, 0) === total && items.slice(0, -1).every((_, index) => { const ratio = ratioAt(items, index); return ratio >= SIZE_A_MIN - RANGE_SLACK && ratio <= SIZE_A_MAX + RANGE_SLACK; });
  };
  for (const total of [100, 10_000]) {
    const numbers = rounded(shares, total);
    if (fits(numbers, total)) return numbers;
  }
  return rounded(shares, 1_000_000);
}

/** Serialize the tree with explicit weights. ids lists pane IDs in pane number order (number = index + 1). */
export function formatLayout(tree: TreeNode, ids: readonly string[]): string {
  if (tree.type === 'leaf') return String(ids.indexOf(tree.paneId) + 1);
  const pieces = flatten(tree, tree.dir, 1);
  const shares = shareNumbers(pieces.map(piece => piece.share));
  return `${tree.dir}[${pieces.map((piece, index) => `${shares[index]}:${formatLayout(piece.node, ids)}`).join(',')}]`;
}
