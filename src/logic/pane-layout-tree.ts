import { DOCK_EDGES } from '../shared/screen-ai-commands';
import { PANES_MAX } from '../shared/session-run';

export type SplitDir = 'h' | 'v';
export type Side = 'a' | 'b';
export interface LeafNode { type: 'leaf'; paneId: string }
/**
 * sizeA is the share allocated to a. Only display trees carry path, the original tree position,
 * and keep, the surviving fractions [fa, fb] of each side's original share. Omit keep when both are 1.
 */
export interface SplitNode { type: 'split'; dir: SplitDir; a: TreeNode; b: TreeNode; sizeA: number; path?: Side[]; keep?: [number, number] }
export type TreeNode = LeafNode | SplitNode;

/** The shared PANES_MAX raises the previous eight-pane limit. */
export const MAX_LEAVES = PANES_MAX;
export const SIZE_A_MIN = 0.05;
export const SIZE_A_MAX = 0.95;
/** Minimum pane width for side-by-side splits and height for stacked splits, in pixels. */
export const PANE_MIN_H = 240;
export const PANE_MIN_V = 120;
export const PANE_DIVIDER_PX = 1;

export function createLeaf(paneId: string): LeafNode { return { type: 'leaf', paneId }; }

function collectLeaves(node: TreeNode | null, ids: string[]): void {
  if (!node) return;
  if (node.type === 'leaf') ids.push(node.paneId);
  else {
    collectLeaves(node.a, ids);
    collectLeaves(node.b, ids);
  }
}

/** List panes in order, left or top first. */
export function leaves(tree: TreeNode | null): string[] {
  const ids: string[] = [];
  collectLeaves(tree, ids);
  return ids;
}

export function clampSizeA(sizeA: number): number {
  const n = Number(sizeA);
  return Number.isFinite(n) ? Math.min(SIZE_A_MAX, Math.max(SIZE_A_MIN, n)) : 0.5;
}

export function getNodeAtPath(tree: TreeNode | null, path: Side[]): TreeNode | null {
  let node = tree;
  for (const side of path) {
    if (!node || node.type !== 'split') return null;
    node = node[side];
  }
  return node;
}

function withChild(node: SplitNode, side: Side, child: TreeNode): SplitNode {
  return side === 'a' ? { type: 'split', dir: node.dir, a: child, b: node.b, sizeA: node.sizeA }
    : { type: 'split', dir: node.dir, a: node.a, b: child, sizeA: node.sizeA };
}

/** Return a new tree changing only the split ratio at path, or the original if path misses a split. */
export function setSizeAtPath(tree: TreeNode, path: Side[], sizeA: number): TreeNode {
  const value = clampSizeA(sizeA);
  const update = (node: TreeNode, rest: Side[]): TreeNode => {
    if (node.type !== 'split') return node;
    if (!rest.length) return node.sizeA === value ? node : { type: 'split', dir: node.dir, a: node.a, b: node.b, sizeA: value };
    const child = update(node[rest[0]], rest.slice(1));
    return child === node[rest[0]] ? node : withChild(node, rest[0], child);
  };
  return update(tree, path);
}

/** Update several split ratios at once for group resizing with Shift. */
export function setSizesAtPaths(tree: TreeNode, updates: { path: Side[]; sizeA: number }[]): TreeNode {
  return updates.reduce((next, update) => setSizeAtPath(next, update.path, update.sizeA), tree);
}

/** Return a new tree replacing the node at path. An empty path replaces the root. */
export function setNodeAtPath(tree: TreeNode, path: Side[], next: TreeNode): TreeNode {
  if (!path.length) return next;
  if (tree.type !== 'split') return tree;
  const child = setNodeAtPath(tree[path[0]], path.slice(1), next);
  return child === tree[path[0]] ? tree : withChild(tree, path[0], child);
}

/** Split evenly with the original pane on the left or top (a) and the new pane on the right or bottom (b). */
export function splitLeaf(tree: TreeNode, paneId: string, dir: SplitDir, newPaneId: string): TreeNode {
  if (tree.type === 'leaf') {
    return tree.paneId === paneId ? { type: 'split', dir, a: tree, b: createLeaf(newPaneId), sizeA: 0.5 } : tree;
  }
  const a = splitLeaf(tree.a, paneId, dir, newPaneId);
  if (a !== tree.a) return withChild(tree, 'a', a);
  const b = splitLeaf(tree.b, paneId, dir, newPaneId);
  return b !== tree.b ? withChild(tree, 'b', b) : tree;
}

/** Remove a pane by promoting its sibling, preserving other directions and ratios. Keep the last pane. */
export function removeLeaf(tree: TreeNode, paneId: string): TreeNode {
  if (tree.type === 'leaf') return tree;
  if (tree.a.type === 'leaf' && tree.a.paneId === paneId) return tree.b;
  if (tree.b.type === 'leaf' && tree.b.paneId === paneId) return tree.a;
  const a = removeLeaf(tree.a, paneId);
  if (a !== tree.a) return { ...tree, a };
  const b = removeLeaf(tree.b, paneId);
  return b !== tree.b ? { ...tree, b } : tree;
}

/** After closing a pane, focus the first pane in its sibling subtree. */
export function siblingFirstLeaf(tree: TreeNode, paneId: string): string | null {
  if (tree.type === 'leaf') return null;
  if (tree.a.type === 'leaf' && tree.a.paneId === paneId) return leaves(tree.b)[0] ?? null;
  if (tree.b.type === 'leaf' && tree.b.paneId === paneId) return leaves(tree.a)[0] ?? null;
  return siblingFirstLeaf(tree.a, paneId) ?? siblingFirstLeaf(tree.b, paneId);
}

/** Swap only pane names to preserve split directions and ratios. Return the original tree if either pane is missing. */
export function swapLeaves(tree: TreeNode, paneIdA: string, paneIdB: string): TreeNode {
  const ids = leaves(tree);
  if (paneIdA === paneIdB || !ids.includes(paneIdA) || !ids.includes(paneIdB)) return tree;
  const walk = (node: TreeNode): TreeNode => {
    if (node.type === 'leaf') {
      return node.paneId === paneIdA ? createLeaf(paneIdB) : node.paneId === paneIdB ? createLeaf(paneIdA) : node;
    }
    const a = walk(node.a);
    const b = walk(node.b);
    return a === node.a && b === node.b ? node : { type: 'split', dir: node.dir, a, b, sizeA: node.sizeA };
  };
  return walk(tree);
}

/**
 * Clamp the ratio to the pixel minima of the two subtrees. minA and minB each default to one pane.
 * Split evenly if the two minima cannot fit together.
 * Pane size = ratio × (split size + gap) − gap.
 */
export function clampRatioMinPx(dir: SplitDir, ratio: number, totalPx: number, dividerPx = 0, minA?: number, minB?: number): number {
  const single = dir === 'v' ? PANE_MIN_V : PANE_MIN_H;
  if (!(totalPx > 0)) return clampSizeA(ratio);
  const gap = Math.max(0, dividerPx);
  const share = totalPx + gap;
  const lo = ((minA ?? single) + gap) / share;
  const hi = 1 - ((minB ?? single) + gap) / share;
  if (lo > hi + 1e-9) return 0.5;
  return clampSizeA(Math.min(hi, Math.max(lo, Number.isFinite(ratio) ? ratio : 0.5)));
}

/** Collect sizeA values in preorder, left or top first, for undo snapshots and comparisons. */
export function splitSizes(tree: TreeNode): number[] {
  const found: number[] = [];
  const walk = (node: TreeNode) => {
    if (node.type === 'leaf') return;
    found.push(node.sizeA);
    walk(node.a);
    walk(node.b);
  };
  walk(tree);
  return found;
}

/** Fingerprint leaf order and split directions without ratios. Structured serialization, e.g. ["h","p1",["v","p2","p3"]], preserves boundaries for arbitrary pane IDs. */
export function treeFingerprint(tree: TreeNode): string {
  const walk = (node: TreeNode): unknown => (node.type === 'leaf' ? node.paneId : [node.dir, walk(node.a), walk(node.b)]);
  return JSON.stringify(walk(tree));
}

/** Compact fingerprint of pane key order, split directions and ratios (32-bit FNV-1a in base 36). Tracks changes to pane mappings and layout. */
export function layoutRev(keys: readonly string[], tree: TreeNode | null): string {
  const text = JSON.stringify([keys, tree ? treeFingerprint(tree) : null, tree ? splitSizes(tree) : null]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Replace ratios in splitSizes order, preserving structure and pane names. Return null on a split count mismatch. */
export function withSplitSizes(tree: TreeNode, sizes: number[]): TreeNode | null {
  let index = 0;
  const walk = (node: TreeNode): TreeNode => {
    if (node.type === 'leaf') return node;
    const sizeA = clampSizeA(sizes[index++]);
    return { type: 'split', dir: node.dir, sizeA, a: walk(node.a), b: walk(node.b) };
  };
  const next = walk(tree);
  return index === sizes.length ? next : null;
}

/** Replace one pane ID on restore to avoid collisions with panes in other workspaces. */
export function renameLeaf(tree: TreeNode, from: string, to: string): TreeNode {
  if (tree.type === 'leaf') return tree.paneId === from ? createLeaf(to) : tree;
  return { ...tree, a: renameLeaf(tree.a, from, to), b: renameLeaf(tree.b, from, to) };
}

export type DockEdge = (typeof DOCK_EDGES)[number];

/** Replace the target leaf, rebuilding only the affected branch. */
function replaceLeaf(tree: TreeNode, paneId: string, replacement: TreeNode): TreeNode {
  if (tree.type === 'leaf') return tree.paneId === paneId ? replacement : tree;
  const a = replaceLeaf(tree.a, paneId, replacement);
  if (a !== tree.a) return { ...tree, a };
  const b = replaceLeaf(tree.b, paneId, replacement);
  return b !== tree.b ? { ...tree, b } : tree;
}

/**
 * Detach the source and split the target evenly, using 'h' for left/right and 'v' for top/bottom.
 * The source comes first (a) for left/top and last (b) otherwise. Return the original tree for missing or identical panes or a single pane.
 */
export function moveLeaf(tree: TreeNode, sourceId: string, targetId: string, edge: DockEdge): TreeNode {
  const ids = leaves(tree);
  if (ids.length < 2 || sourceId === targetId || !ids.includes(sourceId) || !ids.includes(targetId)) return tree;
  const rest = removeLeaf(tree, sourceId);
  if (rest === tree) return tree;
  const dir: SplitDir = edge === 'left' || edge === 'right' ? 'h' : 'v';
  const source = createLeaf(sourceId);
  const target = createLeaf(targetId);
  const wrapped: TreeNode = edge === 'left' || edge === 'top'
    ? { type: 'split', dir, a: source, b: target, sizeA: 0.5 }
    : { type: 'split', dir, a: target, b: source, sizeA: 0.5 };
  return replaceLeaf(rest, targetId, wrapped);
}

/** Stable JSON for equivalent layouts built with different key orders across code paths. Shared with pane-sets.ts. */
export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') {
    // Write sorted keys directly only for exact enumerable key sets of stored trees. Use the general path for path, keep, etc.
    const node = value as Partial<TreeNode>;
    if (node.type === 'leaf' && typeof node.paneId === 'string') {
      const keys = Object.keys(node);
      if (keys.length === 2 && keys.includes('type') && keys.includes('paneId')) {
        return `{"paneId":${JSON.stringify(node.paneId)},"type":"leaf"}`;
      }
    } else if (node.type === 'split' && (node.dir === 'h' || node.dir === 'v')
      && typeof node.sizeA === 'number' && node.a !== undefined && node.b !== undefined) {
      const keys = Object.keys(node);
      if (keys.length === 5 && keys.includes('type') && keys.includes('dir') && keys.includes('sizeA') && keys.includes('a') && keys.includes('b')) {
        return `{"a":${canon(node.a)},"b":${canon(node.b)},"dir":"${node.dir}","sizeA":${JSON.stringify(node.sizeA)},"type":"split"}`;
      }
    }
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canon(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Minimum layout width. Sum side-by-side widths and take the wider of stacked panes. */
export function treeRequiredWidth(node: TreeNode | null, gap: number): number {
  if (!node) return 0;
  if (node.type === 'leaf') return PANE_MIN_H;
  const a = treeRequiredWidth(node.a, gap);
  const b = treeRequiredWidth(node.b, gap);
  return node.dir === 'v' ? Math.max(a, b) : a + b + gap;
}

/** Minimum layout height. Sum stacked heights and take the taller of side-by-side panes. */
export function treeRequiredHeight(node: TreeNode | null, gap: number): number {
  if (!node) return 0;
  if (node.type === 'leaf') return PANE_MIN_V;
  const a = treeRequiredHeight(node.a, gap);
  const b = treeRequiredHeight(node.b, gap);
  return node.dir === 'h' ? Math.max(a, b) : a + b + gap;
}

/** Subtree column and row counts along each split axis and minimum width and height. */
interface SubtreeNeed { cols: number; rows: number; width: number; height: number }
const LEAF_NEED: SubtreeNeed = { cols: 1, rows: 1, width: PANE_MIN_H, height: PANE_MIN_V };

/**
 * Treat consecutive splits on one axis as siblings to equalize row heights and widths within each row without changing the layout.
 * sizeA is a's fraction of all columns for horizontal splits or rows for vertical splits. Count a perpendicular split as one.
 * Given a pixel box, clamp each split to both subtrees' requirements, summing widths side by side or heights when stacked.
 * Gather sizes in one bottom-up pass and assign ratios in one top-down pass.
 */
export function equalizeSizes(tree: TreeNode, box: { width: number; height: number } | undefined, gap: number): TreeNode {
  const needs = new Map<SplitNode, SubtreeNeed>();
  const measure = (node: TreeNode): SubtreeNeed => {
    if (node.type === 'leaf') return LEAF_NEED;
    const a = measure(node.a);
    const b = measure(node.b);
    const need: SubtreeNeed = {
      cols: node.dir === 'h' ? a.cols + b.cols : 1,
      rows: node.dir === 'v' ? a.rows + b.rows : 1,
      width: node.dir === 'v' ? Math.max(a.width, b.width) : a.width + b.width + gap,
      height: node.dir === 'h' ? Math.max(a.height, b.height) : a.height + b.height + gap,
    };
    needs.set(node, need);
    return need;
  };
  const needOf = (node: TreeNode): SubtreeNeed => (node.type === 'leaf' ? LEAF_NEED : needs.get(node) ?? LEAF_NEED);
  measure(tree);
  const build = (node: TreeNode, width: number, height: number): TreeNode => {
    if (node.type === 'leaf') return node;
    const a = needOf(node.a);
    const b = needOf(node.b);
    const horizontal = node.dir === 'h';
    const total = horizontal ? width : height;
    const ratio = horizontal ? a.cols / (a.cols + b.cols) : a.rows / (a.rows + b.rows);
    const sizeA = clampRatioMinPx(node.dir, ratio, total, gap,
      horizontal ? a.width : a.height, horizontal ? b.width : b.height);
    // Pane size = ratio × (split size + gap) − gap.
    const aPx = total > 0 ? sizeA * (total + gap) - gap : 0;
    const bPx = total > 0 ? (1 - sizeA) * (total + gap) - gap : 0;
    return {
      type: 'split', dir: node.dir, sizeA,
      a: build(node.a, horizontal ? aPx : width, horizontal ? height : aPx),
      b: build(node.b, horizontal ? bPx : width, horizontal ? height : bPx),
    };
  };
  return build(tree, Math.max(0, box?.width ?? 0), Math.max(0, box?.height ?? 0));
}

/**
 * Add a pane when none is empty. Row axis M is 'v' for a vertical root split and 'h' otherwise. C is perpendicular.
 * Flatten consecutive M splits from the root into rows. Count panes by flattening C splits in each row, counting perpendicular splits as one.
 * Append to the first shortest row. For equal counts, choose a new row or extend the first row to bring the smallest pane closest to 4:3, favoring a new row on ties.
 * Rebalance only the same-axis chain in the affected row, or the root M chain when adding a row.
 * Apply actual ratios down from box. On each axis the smallest leaf must meet the minimum or be at least as large as the current smallest leaf.
 * If that fails, try the alternative, either a new row or existing rows in increasing pane count. Return null if none fit.
 */
export function growTree(tree: TreeNode, newPaneId: string, box: { width: number; height: number }, gap: number): TreeNode | null {
  const M: SplitDir = tree.type === 'split' && tree.dir === 'v' ? 'v' : 'h';
  const C: SplitDir = M === 'v' ? 'h' : 'v';
  const countOf = (node: TreeNode, dir: SplitDir): number => (node.type === 'split' && node.dir === dir ? countOf(node.a, dir) + countOf(node.b, dir) : 1);
  const pieces = (node: TreeNode, dir: SplitDir): TreeNode[] => (node.type === 'split' && node.dir === dir ? [...pieces(node.a, dir), ...pieces(node.b, dir)] : [node]);
  /** For each consecutive split along dir, set sizeA to the first child's share of the total piece count. */
  const evenChain = (node: TreeNode, dir: SplitDir): TreeNode => {
    if (node.type !== 'split' || node.dir !== dir) return node;
    const ratio = countOf(node.a, dir) / countOf(node, dir);
    return { ...node, sizeA: Math.min(SIZE_A_MAX, Math.max(SIZE_A_MIN, ratio)), a: evenChain(node.a, dir), b: evenChain(node.b, dir) };
  };
  const newLeaf = (): TreeNode => ({ type: 'leaf', paneId: newPaneId });
  const lines = pieces(tree, M);
  const counts = lines.map(line => countOf(line, C));
  const fillTree = (index: number): TreeNode => {
    let at = 0;
    const walk = (node: TreeNode): TreeNode => {
      if (node.type === 'split' && node.dir === M) return { ...node, a: walk(node.a), b: walk(node.b) };
      return at++ === index ? evenChain({ type: 'split', dir: C, a: node, b: newLeaf(), sizeA: 0.5 }, C) : node;
    };
    return walk(tree);
  };
  const newLineTree = (): TreeNode => evenChain({ type: 'split', dir: M, a: tree, b: newLeaf(), sizeA: 0.5 }, M);
  /** Find the minimum leaf width and height by applying actual ratios top-down from box. */
  const smallestLeaf = (root: TreeNode): { width: number; height: number } => {
    let minWidth = Infinity;
    let minHeight = Infinity;
    const walk = (node: TreeNode, width: number, height: number) => {
      if (node.type === 'leaf') {
        minWidth = Math.min(minWidth, width);
        minHeight = Math.min(minHeight, height);
        return;
      }
      const horizontal = node.dir === 'h';
      const total = horizontal ? width : height;
      // Pane size = ratio × (split size + gap) − gap.
      const aPx = node.sizeA * (total + gap) - gap;
      const bPx = (1 - node.sizeA) * (total + gap) - gap;
      walk(node.a, horizontal ? aPx : width, horizontal ? height : aPx);
      walk(node.b, horizontal ? bPx : width, horizontal ? height : bPx);
    };
    walk(root, box.width, box.height);
    return { width: minWidth, height: minHeight };
  };
  const EPS = 1e-6;
  const before = smallestLeaf(tree);
  // Each axis must meet its minimum or, if already undersized, shrink no further.
  const fits = (candidate: TreeNode) => {
    const after = smallestLeaf(candidate);
    return (after.width >= PANE_MIN_H - EPS || after.width >= before.width - EPS)
      && (after.height >= PANE_MIN_V - EPS || after.height >= before.height - EPS);
  };
  const widest = Math.max(...counts);
  const order = counts.map((count, index) => ({ count, index })).filter(item => item.count < widest).sort((a, b) => a.count - b.count || a.index - b.index);
  /** For equal row counts, try adding a row or extending the first row according to which puts the smallest pane closer to the target aspect ratio. */
  const TARGET_PANE_RATIO = 4 / 3;
  const evenAttempts = (): Array<() => TreeNode> => {
    const rest = counts.slice(1).map((_, index) => () => fillTree(index + 1));
    const newLine = newLineTree();
    const firstFill = fillTree(0);
    const lineLeaf = smallestLeaf(newLine);
    const fillLeaf = smallestLeaf(firstFill);
    const usable = lineLeaf.width > 0 && lineLeaf.height > 0 && fillLeaf.width > 0 && fillLeaf.height > 0;
    const distance = (leaf: { width: number; height: number }) => Math.abs(Math.log(leaf.width / leaf.height / TARGET_PANE_RATIO));
    const fillFirst = usable && distance(fillLeaf) < distance(lineLeaf);
    return fillFirst
      ? [() => firstFill, () => newLine, ...rest]
      : [() => newLine, () => firstFill, ...rest];
  };
  const attempts: Array<() => TreeNode> = order.length
    ? [() => fillTree(order[0].index), newLineTree]
    : evenAttempts();
  for (const attempt of attempts) {
    const candidate = attempt();
    if (fits(candidate)) return candidate;
  }
  return null;
}

/** Check every pane against PANE_MIN_H and PANE_MIN_V using stored ratios in box. Pane size = ratio × (split size + gap) − gap. */
export function leavesFitBox(tree: TreeNode, box: { width: number; height: number }, gap: number): boolean {
  const walk = (node: TreeNode, width: number, height: number): boolean => {
    if (node.type === 'leaf') return width >= PANE_MIN_H - 0.5 && height >= PANE_MIN_V - 0.5;
    const total = node.dir === 'h' ? width : height;
    let a = node.sizeA * (total + gap) - gap;
    // Match buildGrid in panes.ts, where both side-by-side children enforce treeRequiredWidth before applying the ratio.
    if (node.dir === 'h') {
      a = Math.max(a, treeRequiredWidth(node.a, gap));
      a = Math.min(a, total - gap - treeRequiredWidth(node.b, gap));
    }
    const b = total - a - gap;
    return node.dir === 'h' ? walk(node.a, a, height) && walk(node.b, b, height) : walk(node.a, width, a) && walk(node.b, width, b);
  };
  return walk(tree, box.width, box.height);
}

/** Check all pane minima after a move. Allow the move if the available size is unknown. */
export function dockFits(tree: TreeNode, sourceId: string, targetId: string, edge: DockEdge, box: { width: number; height: number } | null, gap: number): boolean {
  const next = moveLeaf(tree, sourceId, targetId, edge);
  if (next === tree) return false;
  if (!box) return true;
  return treeRequiredWidth(next, gap) <= box.width && treeRequiredHeight(next, gap) <= box.height;
}

/** Check whether the layout fits after adding a pane. */
export function dockNewFits(tree: TreeNode, targetId: string, edge: DockEdge, box: { width: number; height: number }, gap: number, tempId: string): boolean {
  const dir = edge === 'left' || edge === 'right' ? 'h' : 'v';
  const candidate = splitLeaf(tree, targetId, dir, tempId);
  return dockFits(candidate, tempId, targetId, edge, box, gap);
}

/** Path to the pane in the original tree, or null if absent. */
export function pathToLeaf(tree: TreeNode, paneId: string, path: Side[] = []): Side[] | null {
  if (tree.type === 'leaf') return tree.paneId === paneId ? path : null;
  return pathToLeaf(tree.a, paneId, [...path, 'a']) ?? pathToLeaf(tree.b, paneId, [...path, 'b']);
}

export function boxAtPath(tree: TreeNode, path: Side[], box: { width: number; height: number }, gap: number) {
  let { width, height } = box;
  for (const side of path) {
    if (tree.type !== 'split') return null;
    const total = tree.dir === 'h' ? width : height;
    let a = tree.sizeA * (total + gap) - gap;
    if (tree.dir === 'h') a = Math.min(Math.max(a, treeRequiredWidth(tree.a, gap)), total - gap - treeRequiredWidth(tree.b, gap));
    const length = side === 'a' ? a : total - a - gap;
    if (tree.dir === 'h') width = length;
    else height = length;
    tree = tree[side];
  }
  return { width, height };
}

/** Leave room for both title and body during autofill. Keep manual split minima unchanged. */
export function autoGrid(width: number, height: number, gap: number) {
  const fit = (size: number, min: number) => Math.max(1, Math.min(MAX_LEAVES, Math.floor((size + gap) / (min + gap))));
  return { columns: fit(width, 360), rows: fit(height, 280) };
}

/** Lay out panes in row-major order, sharing spare width within a partially filled last row. */
export function autoPaneTree(ids: readonly string[], grid?: ReturnType<typeof autoGrid>): TreeNode {
  const line = (nodes: TreeNode[], dir: SplitDir): TreeNode => nodes.length === 1 ? nodes[0]
    : { type: 'split', dir, a: nodes[0], b: line(nodes.slice(1), dir), sizeA: 1 / nodes.length };
  if (!ids.length) throw new Error('empty pane layout');
  const cells = ids.map(createLeaf);
  const square = Math.ceil(Math.sqrt(cells.length));
  // Add columns for overflow and let narrow panes truncate content. Keep rows within the screen height.
  const columns = grid
    ? Math.max(Math.ceil(cells.length / grid.rows), Math.min(grid.columns, square)) : square;
  if (cells.length === 3 && columns === 2) return line([cells[0], line(cells.slice(1), 'v')], 'h');
  const rows: TreeNode[] = [];
  for (let i = 0; i < cells.length; i += columns) rows.push(line(cells.slice(i, i + columns), 'h'));
  return line(rows, 'v');
}
