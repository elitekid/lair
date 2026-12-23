// Pane split tree and layout persistence cover the tree, resizing, solo view and layout store rules.
// These include divider segment rotation, snapping, Shift group ranges and swapping pane positions.
// Use only pure functions and renderer storage access. Leave DOM and app state untouched.
import { ENGINE_IDS, type EngineId } from '../shared/contracts.js';
import { TERMINAL_ID } from '../shared/terminal-protocol.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { hostScoped } from './storage-scope.js';
import {
  clampRatioMinPx, clampSizeA, createLeaf, getNodeAtPath, leaves, MAX_LEAVES, PANE_DIVIDER_PX, PANE_MIN_H, PANE_MIN_V,
  setNodeAtPath, SIZE_A_MAX, SIZE_A_MIN, treeRequiredWidth, type Side, type SplitDir, type SplitNode, type TreeNode,
} from '../logic/pane-layout-tree.js';

let dividerCache: { key: string; px: number } | null = null;
/** Current divider thickness uses --ui-gap for spaced styles and the thin PANE_DIVIDER_PX line for zero gaps. */
export function dividerPx(): number {
  if (typeof document === 'undefined') return PANE_DIVIDER_PX;
  // Reread only on style marker changes to avoid recalculating styles on each call.
  const key = `${document.documentElement.getAttribute('data-ui-style') ?? ''}|${document.body?.getAttribute('data-ui-style') ?? ''}`;
  if (dividerCache && dividerCache.key === key) return dividerCache.px;
  const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-gap'));
  const px = Number.isFinite(gap) && gap > 0 ? gap : PANE_DIVIDER_PX;
  dividerCache = { key, px };
  return px;
}
export function narrowHint(): string { return panesText('panes.tree.narrowHint'); }
/** Extra width required only when restoring panes to prevent count oscillation near thresholds. */
const NARROW_HYSTERESIS_PX = 24;

/** Maximum ratio difference allowing rotation when dragging a crossing segment. */
export const ALIGN_SIZE_TOL = 0.02;
/** Allow larger differences if rotation moves the display by at most this many pixels. */
export const ROTATE_JUMP_PX = 12;

/** Two columns each split vertically as h(v(A,B),v(C,D)). A through D are panes or subtrees. */
export function isLocalHVV(node: TreeNode | null): node is SplitNode & { a: SplitNode; b: SplitNode } {
  return node?.type === 'split' && node.dir === 'h' && node.a.type === 'split' && node.a.dir === 'v'
    && node.b.type === 'split' && node.b.dir === 'v';
}

/** Two rows each split horizontally as v(h(A,C),h(B,D)). */
export function isLocalVHH(node: TreeNode | null): node is SplitNode & { a: SplitNode; b: SplitNode } {
  return node?.type === 'split' && node.dir === 'v' && node.a.type === 'split' && node.a.dir === 'h'
    && node.b.type === 'split' && node.b.dir === 'h';
}

/** Rotate if ratios are close enough or the jump stays within ROTATE_JUMP_PX. */
export function canRotateByAlignOrJump(sizeA1: number, sizeA2: number, axisPx?: number): boolean {
  const delta = Math.abs(clampSizeA(sizeA1) - clampSizeA(sizeA2));
  if (delta <= ALIGN_SIZE_TOL) return true;
  return axisPx !== undefined && Number.isFinite(axisPx) && axisPx > 0 && delta * axisPx <= ROTATE_JUMP_PX;
}

/** Convert h(v(A,B),v(C,D)) to v(h(A,C),h(B,D)) using the column-width-weighted average for the new vertical ratio. */
export function rotateHVVToVHH(node: SplitNode & { a: SplitNode; b: SplitNode }): SplitNode {
  const x = clampSizeA(node.sizeA);
  const sizeA = clampSizeA(clampSizeA(node.a.sizeA) * x + clampSizeA(node.b.sizeA) * (1 - x));
  return {
    type: 'split', dir: 'v', sizeA,
    a: { type: 'split', dir: 'h', sizeA: x, a: node.a.a, b: node.b.a },
    b: { type: 'split', dir: 'h', sizeA: x, a: node.a.b, b: node.b.b },
  };
}

/** Convert v(h(A,C),h(B,D)) to h(v(A,B),v(C,D)). Symmetry with rotateHVVToVHH preserves aligned round trips. */
export function rotateVHHToHVV(node: SplitNode & { a: SplitNode; b: SplitNode }): SplitNode {
  const y = clampSizeA(node.sizeA);
  const sizeA = clampSizeA(clampSizeA(node.a.sizeA) * y + clampSizeA(node.b.sizeA) * (1 - y));
  return {
    type: 'split', dir: 'h', sizeA,
    a: { type: 'split', dir: 'v', sizeA: y, a: node.a.a, b: node.b.a },
    b: { type: 'split', dir: 'v', sizeA: y, a: node.a.b, b: node.b.b },
  };
}

/**
 * Resolve the split dragged at a crossing (a top or left, b bottom or right). When possible rotate locally at path
 * and return the segment's split (path plus segment). Excessive ratio differences move the entire original divider instead.
 */
export function resolveSegmentResize(tree: TreeNode, path: Side[], segment: Side,
  options: { axisPx?: number; allowRotate?: boolean } = {}): { tree: TreeNode; path: Side[]; rotated: boolean; fallback: boolean } {
  const node = getNodeAtPath(tree, path);
  if (!node || node.type !== 'split') return { tree, path, rotated: false, fallback: true };
  const hvv = isLocalHVV(node);
  if (!hvv && !isLocalVHH(node)) return { tree, path, rotated: false, fallback: false };
  if (options.allowRotate === false || !canRotateByAlignOrJump(node.a.sizeA, node.b.sizeA, options.axisPx)) {
    return { tree, path, rotated: false, fallback: true };
  }
  const rotated = hvv ? rotateHVVToVHH(node) : rotateVHHToHVV(node);
  return { tree: setNodeAtPath(tree, path, rotated), path: [...path, segment], rotated: true, fallback: false };
}

/** Pane flex-basis equals ratio × (split size + gap) minus gap, aligning nested boundaries at equal cumulative ratios. */
export function paneBasisCalc(ratio: number, gapVar = '--pane-gap'): string {
  return `calc((100% + var(${gapVar})) * ${ratio} - var(${gapVar}))`;
}

export function ratioFromPointer(dir: SplitDir, clientX: number, clientY: number, rect: DOMRect, dividerPx = 0,
  minA?: number, minB?: number): number {
  const total = dir === 'v' ? rect.height : rect.width;
  if (!(total > 0)) return 0.5;
  // Coordinates mark divider starts. Pane A spans sizeA × (total + thickness) minus thickness, so ratio equals (coordinate + thickness) / (total + thickness).
  const gap = Math.max(0, dividerPx);
  const pos = dir === 'v' ? clientY - rect.top : clientX - rect.left;
  return clampRatioMinPx(dir, (pos + gap) / (total + gap), total, dividerPx, minA, minB);
}

// Snapping and Shift group resizing use absolute screen coordinates along the drag axis, x for side-by-side and y for stacked panes.
/** Snap within this many pixels of another divider. */
export const SNAP_ENTER_PX = 10;
/** Release only beyond this larger pixel distance to avoid jitter. */
export const SNAP_EXIT_PX = 14;
/** Pixel tolerance for grouping dividers during Shift drag, determined once on press. */
export const ALIGN_GROUP_PX = 2;

export interface AbsRange { min: number; max: number }

/** Convert absolute positions to local ratios so grouped dividers align within their respective split areas. */
export function ratioFromAbs(dir: SplitDir, abs: number, rect: DOMRect, dividerPx = 0, minA?: number, minB?: number): number {
  return dir === 'v' ? ratioFromPointer('v', 0, abs, rect, dividerPx, minA, minB) : ratioFromPointer('h', abs, 0, rect, dividerPx, minA, minB);
}

/** Allowed absolute range preserving both minimum sizes, null if they cannot coexist. */
export function legalAbsRange(dir: SplitDir, rect: DOMRect, dividerPx = 0, minA?: number, minB?: number, keep?: [number, number]): AbsRange | null {
  const total = dir === 'v' ? rect.height : rect.width;
  const origin = dir === 'v' ? rect.top : rect.left;
  if (!(total > 0) || !Number.isFinite(origin)) return null;
  const single = dir === 'v' ? PANE_MIN_V : PANE_MIN_H;
  const gap = Math.max(0, dividerPx);
  const share = total + gap;
  // Include display ratio limits in group ranges too.
  const lo = Math.max(((minA ?? single) + gap) / share, displaySizeA(SIZE_A_MIN, keep));
  const hi = Math.min(1 - ((minB ?? single) + gap) / share, displaySizeA(SIZE_A_MAX, keep));
  return lo > hi ? null : { min: origin + lo * share - gap, max: origin + hi * share - gap };
}

/** Intersect ranges. Return null for any missing range or empty intersection. */
export function intersectAbsRanges(ranges: (AbsRange | null)[]): AbsRange | null {
  if (!ranges.length) return null;
  let min = -Infinity;
  let max = Infinity;
  for (const range of ranges) {
    if (!range) return null;
    min = Math.max(min, range.min);
    max = Math.min(max, range.max);
  }
  return min <= max ? { min, max } : null;
}

export function filterAbsInRange(candidates: number[], range: AbsRange): number[] {
  return candidates.filter(value => value >= range.min && value <= range.max);
}

/** When group range is empty, keep only candidates inside this split respecting minimum sizes. */
export function filterValidSnapPositions(dir: SplitDir, candidates: number[], rect: DOMRect, dividerPx = 0,
  minA?: number, minB?: number): number[] {
  const range = legalAbsRange(dir, rect, dividerPx, minA, minB);
  if (!range) return [];
  const origin = dir === 'v' ? rect.top : rect.left;
  const total = dir === 'v' ? rect.height : rect.width;
  return candidates.filter(value => value - origin > 0 && value - origin < total && value >= range.min && value <= range.max);
}

/** Exclude positions near grouped dividers' starting points to avoid snapping to self or moving peers. */
export function excludeGroupFromSnapCandidates(candidates: number[], groupAbs: number[], tolPx = ALIGN_GROUP_PX): number[] {
  return candidates.filter(value => !groupAbs.some(abs => Math.abs(value - abs) <= tolPx));
}

/** Stay snapped within release distance. Otherwise snap to the closest candidate within capture distance. */
export function resolveSnapWithHysteresis(raw: number, candidates: number[], snappedTo: number | null,
  enterPx = SNAP_ENTER_PX, exitPx = SNAP_EXIT_PX): { pos: number; snappedTo: number | null } {
  if (snappedTo !== null && Math.abs(raw - snappedTo) <= Math.max(enterPx, exitPx)) return { pos: snappedTo, snappedTo };
  let best: number | null = null;
  for (const value of candidates) {
    const distance = Math.abs(raw - value);
    if (distance <= enterPx && (best === null || distance < Math.abs(raw - best))) best = value;
  }
  return best === null ? { pos: raw, snappedTo: null } : { pos: best, snappedTo: best };
}

/** Next solo pane on title double-click. Repeat on the same pane to exit (null). */
export function nextSoloPaneId(current: string | null, clicked: string, leafIds: string[]): string | null {
  if (leafIds.length < 2 || !leafIds.includes(clicked) || current === clicked) return null;
  return clicked;
}

export function normalizeSoloPaneId(solo: string | null, leafIds: string[]): string | null {
  return solo && leafIds.length >= 2 && leafIds.includes(solo) ? solo : null;
}

/** Compute display ratio from stored s and remaining fractions [fa, fb]. Without keep return unchanged. */
export function displaySizeA(s: number, keep?: [number, number]): number {
  if (!keep) return s;
  const wa = s * keep[0];
  const total = wa + (1 - s) * keep[1];
  return total > 0 ? wa / total : s;
}

/** Invert displaySizeA for display ratio d. Without keep return unchanged. */
export function storedSizeA(d: number, keep?: [number, number]): number {
  if (!keep) return d;
  const wa = d * keep[1];
  const total = wa + (1 - d) * keep[0];
  return total > 0 ? wa / total : d;
}

/** Clamp display ratios to the projection of stored limits (0.05 to 0.95) to avoid later clipping and display mismatch. Preserve NaN. */
export function clampDisplaySizeA(d: number, keep?: [number, number]): number {
  if (!Number.isFinite(d)) return d;
  return Math.min(displaySizeA(SIZE_A_MAX, keep), Math.max(displaySizeA(SIZE_A_MIN, keep), d));
}

/** Return the display tree with its remaining fraction (1 for all, 0 for none). */
function pruneWithShare(node: TreeNode, keep: Set<string>, path: Side[]): { tree: TreeNode | null; share: number } {
  if (node.type === 'leaf') return keep.has(node.paneId) ? { tree: node, share: 1 } : { tree: null, share: 0 };
  const a = pruneWithShare(node.a, keep, [...path, 'a']);
  const b = pruneWithShare(node.b, keep, [...path, 'b']);
  const share = node.sizeA * a.share + (1 - node.sizeA) * b.share;
  if (!a.tree || !b.tree) return { tree: a.tree || b.tree, share };
  const kept: [number, number] = [a.share, b.share];
  const whole = a.share === 1 && b.share === 1;
  return {
    tree: {
      type: 'split', dir: node.dir, a: a.tree, b: b.tree,
      sizeA: whole ? node.sizeA : displaySizeA(node.sizeA, kept), path, ...(whole ? {} : { keep: kept }),
    },
    share,
  };
}

/** Filter to panes in keep. Annotate surviving splits with original path and remaining fractions (keep) when panes were removed. */
export function pruneTreeToLeaves(node: TreeNode, keep: Set<string>, path: Side[] = []): TreeNode | null {
  return pruneWithShare(node, keep, path).tree;
}

/** Trim from the end to k panes, retaining focus and as many required panes as possible. */
function keepLeavesOfCount(ids: string[], focus: string, k: number, required: Set<string>): string[] {
  const target = Math.max(1, Math.min(k, ids.length));
  let keep = ids.slice();
  while (keep.length > target) {
    let index = -1;
    for (let i = keep.length - 1; i >= 0; i--) if (keep[i] !== focus && !required.has(keep[i])) { index = i; break; }
    if (index < 0) for (let i = keep.length - 1; i >= 0; i--) if (keep[i] !== focus) { index = i; break; }
    if (index < 0) break;
    keep.splice(index, 1);
  }
  if (!keep.includes(focus)) keep = [focus];
  return keep;
}

/**
 * Find a removable pane in an overflowing branch. Try b first for columns and the wider required branch first for rows.
 * Measure required width once per branch. Return null without a removable pane.
 */
function pickRemovable(node: TreeNode, focus: string, skip: Set<string>, gap: number): string | null {
  if (node.type === 'leaf') return node.paneId !== focus && !skip.has(node.paneId) ? node.paneId : null;
  if (node.dir === 'h') return pickRemovable(node.b, focus, skip, gap) ?? pickRemovable(node.a, focus, skip, gap);
  const wide = treeRequiredWidth(node.a, gap) > treeRequiredWidth(node.b, gap) ? 'a' : 'b';
  const other: Side = wide === 'a' ? 'b' : 'a';
  return pickRemovable(node[wide], focus, skip, gap) ?? pickRemovable(node[other], focus, skip, gap);
}

function selectKeepLeaves(tree: TreeNode, width: number, focus: string, required: Set<string>, gap: number): string[] {
  let keep = leaves(tree);
  while (keep.length > 1) {
    const pruned = pruneTreeToLeaves(tree, new Set(keep));
    if (!pruned || treeRequiredWidth(pruned, gap) <= width) break;
    // For stacked ties prefer b, checking a first only when strictly wider.
    const victim = pickRemovable(pruned, focus, required, gap) ?? pickRemovable(pruned, focus, new Set(), gap);
    keep = victim ? keep.filter(id => id !== victim) : keepLeavesOfCount(keep, focus, keep.length - 1, required);
  }
  return keep.includes(focus) ? keep : [focus];
}

export interface DisplayFit { displayTree: TreeNode; leafIds: string[]; constrained: boolean }

/**
 * Fit available width by hiding trailing panes first, always retaining focus and preserving saved layout.
 * Shrink immediately but restore only with spare width above requirements. Show all if width is unknown (zero).
 */
export function resolveDisplayTree(tree: TreeNode, width: number, focusId: string,
  options: { prevLeafIds?: string[] | null; requiredLeafIds?: string[] | null } = {}): DisplayFit {
  if (tree.type === 'leaf') return { displayTree: tree, leafIds: [tree.paneId], constrained: false };
  const all = leaves(tree);
  const focus = all.includes(focusId) ? focusId : all[0];
  const required = new Set((options.requiredLeafIds || []).filter(id => all.includes(id)));
  let resultIds = all;
  if (Number.isFinite(width) && width > 0) {
    const gap = dividerPx();
    const ideal = selectKeepLeaves(tree, width, focus, required, gap);
    resultIds = ideal;
    const prev = (options.prevLeafIds || []).filter(id => all.includes(id));
    if (prev.length && prev.includes(focus) && [...required].every(id => prev.includes(id)) && ideal.length > prev.length) {
      const idealWidth = treeRequiredWidth(pruneTreeToLeaves(tree, new Set(ideal)), gap);
      const prevWidth = treeRequiredWidth(pruneTreeToLeaves(tree, new Set(prev)), gap);
      if (width < idealWidth + NARROW_HYSTERESIS_PX && width >= prevWidth) resultIds = prev;
    }
  }
  const displayTree = pruneTreeToLeaves(tree, new Set(resultIds)) || createLeaf(focus);
  const leafIds = leaves(displayTree);
  return { displayTree, leafIds, constrained: leafIds.length < all.length };
}

// Restore layouts and pane chats across window reopening and app restarts. Never store messages here because the backend owns them.
// One layout per view using the plain v2 key. Read workspace v1 keys only as migration sources.
// Store per window slot on desktop and in tab session storage on the web.
const STORAGE_KEY = 'lair-next.paneLayout.v2';
const OPENED_KEY = 'lair-next.paneLayout.opened';

function layoutKey(): { key: string; storage: Storage } {
  const slot = window.lair?.windowSlot;
  const key = slot && slot >= 2 ? `${STORAGE_KEY}.w${slot}` : STORAGE_KEY;
  return { key: hostScoped(key), storage: slot === undefined ? sessionStorage : localStorage };
}
const LEGACY_KEY = 'lair-next.paneLayout.v1';
const LEGACY_PANEL_KEY = 'lair-next.rightPanel.v1';
const WORKSPACE_KEY = 'lair-next.workspace';
const PANEL_KEY = 'lair-next.rightPanel.v2';
const MIGRATED_KEY = 'lair-next.screenMigrated.v2';
const LAYOUT_VERSION = 1;

export interface SavedLayout {
  v: typeof LAYOUT_VERSION;
  tree: TreeNode;
  focusedPaneId: string;
  /** terminal denotes a shell pane. Restart with a fresh shell using the same directory and shell type. */
  panes: Record<string, { sessionId: string | null; terminal?: SavedTerminal; dest?: SavedDest }>;
  /** Owning pane set for current v2 layouts only. Absent from nested set layouts and older saves. */
  setId?: string;
  lastId?: string | null;
  /** Only current v2 layouts store the writer's short hash of the saved set layout to detect stale data after external edits. */
  base?: string;
}

/**
 * Persist empty new chat destinations (project, actual path and organizing folder) fixed at opening for reuse after restart.
 * Optional field ignored by older builds without a layout version bump.
 */
export interface SavedDest { projectId?: string; path: string; folderId?: string }

function readDest(value: unknown): SavedDest | undefined {
  const raw = value as { projectId?: unknown; path?: unknown; folderId?: unknown } | null;
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path || raw.path.length > 4096) return undefined;
  const id = (item: unknown) => typeof item === 'string' && item && item.length <= 128 ? item : undefined;
  const projectId = id(raw.projectId);
  const folderId = id(raw.folderId);
  return { path: raw.path, ...(projectId ? { projectId } : {}), ...(folderId ? { folderId } : {}) };
}

/**
 * Saved terminal panes include chat ID and engine for engine terminals. id identifies the terminal. On reload,
 * reattach by ID or open a fresh terminal with the same directory and shell if missing after restart.
 */
export interface SavedTerminal { shellId: string; cwd: string; sessionId?: string; engine?: EngineId; id?: string }

function readTerminal(value: unknown): SavedTerminal | undefined {
  const raw = value as { shellId?: unknown; cwd?: unknown; sessionId?: unknown; engine?: unknown; id?: unknown } | null;
  if (!raw || typeof raw !== 'object' || typeof raw.cwd !== 'string' || !raw.cwd || raw.cwd.length > 4096) return undefined;
  const engine = ENGINE_IDS.includes(raw.engine as EngineId) ? raw.engine as EngineId : undefined;
  const sessionId = typeof raw.sessionId === 'string' && /^[\da-f-]{36}$/i.test(raw.sessionId) ? raw.sessionId : undefined;
  return { shellId: typeof raw.shellId === 'string' && raw.shellId.length <= 64 ? raw.shellId : '', cwd: raw.cwd,
    ...(engine && sessionId ? { sessionId, engine } : {}), ...(typeof raw.id === 'string' && TERMINAL_ID.test(raw.id) ? { id: raw.id } : {}) };
}

/** Validate and normalize a saved tree copy. Return null on unknown shapes, duplicate panes or invalid ratios. */
function readTree(value: unknown, seen: Set<string>): TreeNode | null {
  if (!value || typeof value !== 'object') return null;
  const node = value as Record<string, unknown>;
  if (node.type === 'leaf') {
    const paneId = node.paneId;
    if (typeof paneId !== 'string' || !paneId || seen.has(paneId)) return null;
    seen.add(paneId);
    return createLeaf(paneId);
  }
  const dir = node.dir;
  if (node.type !== 'split' || (dir !== 'h' && dir !== 'v')) return null;
  const sizeA = node.sizeA == null ? 0.5 : Number(node.sizeA);
  if (!Number.isFinite(sizeA) || sizeA < 0 || sizeA > 1) return null;
  const a = readTree(node.a, seen);
  const b = a && readTree(node.b, seen);
  return a && b ? { type: 'split', dir, a, b, sizeA: clampSizeA(sizeA) } : null;
}

/**
 * Ensure each chat ID and terminal ID occurs at most once across the layout.
 * Keep the first binding in left/top pane order. For chat and engine terminal panes sharing a chat, clear only the later binding.
 * Either later pane becomes a new chat, never a shell. For duplicate terminal IDs clear only the later ID
 * to reopen it. Preserve valid layouts unchanged and never merge multiple layouts.
 */
export function normalizeLayout(layout: SavedLayout): SavedLayout {
  const sessions = new Set<string>();
  const ptys = new Set<string>();
  const panes: SavedLayout['panes'] = {};
  for (const id of leaves(layout.tree)) {
    const entry = layout.panes[id] ?? { sessionId: null };
    const terminal = entry.terminal;
    if (terminal) {
      if (terminal.sessionId && sessions.has(terminal.sessionId)) { panes[id] = { sessionId: null }; continue; }
      if (terminal.sessionId) sessions.add(terminal.sessionId);
      const { id: pty, ...rest } = terminal;
      if (pty && !ptys.has(pty)) { ptys.add(pty); panes[id] = { sessionId: null, terminal }; }
      else panes[id] = { sessionId: null, terminal: rest };
      continue;
    }
    const sessionId = entry.sessionId && !sessions.has(entry.sessionId) ? entry.sessionId : null;
    if (sessionId) sessions.add(sessionId);
    panes[id] = { sessionId, ...(!sessionId && entry.dest ? { dest: entry.dest } : {}) };
  }
  return { ...layout, panes };
}

export function parseLayout(raw: string | null): SavedLayout | null {
  if (!raw) return null;
  try { return layoutFromValue(JSON.parse(raw)); } catch { return null; }
}

/** Build from parsed JSON. Omit setId to keep nested set layout comparisons stable. */
function layoutFromValue(parsed: unknown): SavedLayout | null {
  try {
    const value = parsed as Record<string, unknown>;
    if (!value || value.v !== LAYOUT_VERSION) return null;
    const tree = readTree(value.tree, new Set());
    const ids = leaves(tree);
    if (!tree || ids.length > MAX_LEAVES) return null;
    const stored = value.panes && typeof value.panes === 'object' ? value.panes as Record<string, { sessionId?: unknown; terminal?: unknown; dest?: unknown }> : {};
    const panes: SavedLayout['panes'] = {};
    for (const id of ids) {
      const terminal = readTerminal(stored[id]?.terminal);
      if (terminal) { panes[id] = { sessionId: null, terminal }; continue; }
      const raw = stored[id]?.sessionId;
      const sessionId = typeof raw === 'string' && raw ? raw : null;
      const dest = sessionId ? undefined : readDest(stored[id]?.dest);
      panes[id] = { sessionId, ...(dest ? { dest } : {}) };
    }
    const saved = value.focusedPaneId;
    const focused = typeof saved === 'string' && ids.includes(saved) ? saved : ids[0];
    // Never share chats or terminals across panes. Clear later duplicate bindings in corrupt saves.
    return normalizeLayout({ v: LAYOUT_VERSION, tree, focusedPaneId: focused, panes });
  } catch { return null; }
}

/** Preserve the first writer's marker even when two empty tabs migrate concurrently. */
function inheritWebLayout(storage: Storage, key: string): void {
  if (storage.getItem(key) !== null) return;
  const legacy = localStorage.getItem(key);
  if (legacy === null) return;
  const prefix = `${key}.tabMigrated.`;
  const claim = prefix + crypto.getRandomValues(new Uint32Array(4)).join('-');
  const claimedByOtherTab = (): boolean => {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (name !== claim && name?.startsWith(prefix)) return true;
    }
    return false;
  };
  if (claimedByOtherTab()) return;
  localStorage.setItem(claim, '1');
  try {
    if (!claimedByOtherTab()) {
      storage.setItem(key, legacy);
      return; // Retain one marker from the tab completing the copy.
    }
  } catch (error) {
    localStorage.removeItem(claim);
    throw error;
  }
  localStorage.removeItem(claim);
}

let freshLayout: boolean | undefined;
function isFreshLayout(): boolean {
  return freshLayout ??= window.lair?.windowSlot !== undefined && window.lair.windowStart === 'fresh'
    && sessionStorage.getItem(hostScoped(OPENED_KEY)) === null;
}

function writeLayout(raw: string): void {
  const fresh = isFreshLayout();
  const { storage, key } = layoutKey();
  storage.setItem(key, raw);
  if (fresh) {
    window.lair?.windowLayoutSaved?.();
    sessionStorage.setItem(hostScoped(OPENED_KEY), '1');
    freshLayout = false;
  }
}

let stagedLayout: boolean | undefined;
let pendingLayout: string | null = null;
let pendingPanel: string | null = null;
let pendingMigration: Migrated | null = null;
function layoutIsStaged(): boolean {
  return stagedLayout ??= window.lair?.deferWindowLayout?.(() => {
    stagedLayout = false;
    try {
      if (pendingLayout !== null) writeLayout(pendingLayout);
      if (pendingPanel !== null) localStorage.setItem(hostScoped(PANEL_KEY), pendingPanel);
      if (pendingMigration) localStorage.setItem(hostScoped(MIGRATED_KEY), JSON.stringify(pendingMigration));
    } catch { /* Retry migration next launch without a completion marker. */ }
    pendingLayout = null;
    pendingPanel = null;
    pendingMigration = null;
  }) ?? false;
}

/**
 * fresh indicates a reused window number opening this target before its first save. Ignore records left by a different closed window.
 * Preserve the record in case staging is canceled before switching and the original window remains. Overwrite on this page's first save.
 */
function prepareLayout(): ReturnType<typeof layoutKey> & { fresh: boolean } {
  const record = layoutKey();
  const { key, storage } = record;
  if (window.lair?.windowSlot === undefined) {
    inheritWebLayout(storage, key);
    return { ...record, fresh: false };
  }
  return { ...record, fresh: isFreshLayout() };
}

/** Read one view layout from renderer storage. Return null for unreadable or corrupt data. */
export function loadLayout(): SavedLayout | null {
  try {
    const { key, storage, fresh } = prepareLayout();
    const raw = pendingLayout ?? (fresh ? null : storage.getItem(key));
    if (!raw) return null;
    const value = JSON.parse(raw) as { setId?: unknown; base?: unknown; lastId?: unknown } | null;
    const layout = layoutFromValue(value);
    if (!layout) return null;
    const setId = value?.setId;
    const base = value?.base;
    const lastId = value?.lastId;
    return { ...layout,
      ...(lastId === null || typeof lastId === 'string' ? { lastId } : {}),
      ...(typeof setId === 'string' && setId && setId.length <= 128 ? { setId } : {}),
      ...(typeof base === 'string' && base && base.length <= 64 ? { base } : {}),
    };
  } catch { return null; }
}

// Save layout and previous set together without importing the set module.
let previousSet: (() => string | null) | null = null;
export function linkPreviousSet(read: typeof previousSet): void {
  previousSet = read;
}

/** Ignore failures affecting only layout persistence. Omit unknown setId and write the saved layout hash base alongside known setId. */
export function saveLayout(tree: TreeNode, focusedPaneId: string, panes: SavedLayout['panes'], setId?: string, base?: string): void {
  try {
    const layout: SavedLayout = { v: LAYOUT_VERSION, tree: stripPaths(tree), focusedPaneId, panes, ...(setId ? { setId, lastId: previousSet?.() ?? null, ...(base ? { base } : {}) } : {}) };
    const raw = JSON.stringify(layout);
    if (layoutIsStaged()) pendingLayout = raw;
    else writeLayout(raw);
  } catch { /* Without writable storage the next launch starts with one pane. */ }
}

// Migrate workspace-specific v1 layouts to a single v2 view.

/** Completion marker recording only the workspace chosen for initialization. */
interface Migrated { v: 1; from: string; layout: boolean; panel: boolean }

function readMigrated(): Migrated | null {
  if (pendingMigration) return pendingMigration;
  try {
    const value = JSON.parse(localStorage.getItem(hostScoped(MIGRATED_KEY)) || 'null') as Partial<Migrated> | null;
    return value && value.v === 1 && typeof value.from === 'string' ? { v: 1, from: value.from, layout: Boolean(value.layout), panel: Boolean(value.panel) } : null;
  } catch { return null; }
}

/** Readable remaining v1 layouts keyed by hostScoped v1 keys with ':ID' for projects. */
export function legacyLayouts(): { workspace: string; layout: SavedLayout }[] {
  // Use v1 for chats and v1:ID for projects. hostScoped appends @host last for guest windows.
  const tail = hostScoped('');
  const found: { workspace: string; layout: SavedLayout }[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key === null || !key.startsWith(LEGACY_KEY) || !key.endsWith(tail)) continue;
      const middle = key.slice(LEGACY_KEY.length, key.length - tail.length);
      if ((middle && !middle.startsWith(':')) || middle.includes('@')) continue;
      const workspace = middle.slice(1);
      const layout = parseLayout(localStorage.getItem(key));
      if (layout) found.push({ workspace, layout });
    }
  } catch { /* Treat unreadable storage as no prior layouts. */ }
  return found;
}

/**
 * On first launch import the last workspace's v1 layout and panel memory, falling back to chat workspace ('') for absent or corrupt data.
 * Never merge layouts. Write chosen layout, panel (explicitly closed if absent) and completion marker in that order. Interruption leaves no marker
 * so retry from the same source. Preserve v1 keys. hostScoped limits migration to once per computer or browser
 * independently of database format. Do nothing if marked complete.
 */
export function migrateScreen(): void {
  try {
    const { storage, key, fresh } = prepareLayout();
    if (readMigrated()) return;
    const last = localStorage.getItem(hostScoped(WORKSPACE_KEY)) ?? '';
    const all = legacyLayouts();
    const chosen = all.find(item => item.workspace === last) ?? all.find(item => item.workspace === '') ?? null;
    const staged = layoutIsStaged();
    if (chosen) {
      const layout = normalizeLayout(chosen.layout);
      if (fresh || storage.getItem(key) === null) {
        const raw = JSON.stringify({ ...layout, tree: stripPaths(layout.tree) });
        if (staged) pendingLayout ??= raw;
        else writeLayout(raw);
      }
    }
    // Use the chosen workspace's panel state. Missing memory means user closure, stored explicitly as null memo.
    let memo: unknown = null;
    try {
      const map = JSON.parse(localStorage.getItem(hostScoped(LEGACY_PANEL_KEY)) || '{}') as Record<string, unknown>;
      const value = map && typeof map === 'object' && !Array.isArray(map) ? map[chosen?.workspace ?? ''] : undefined;
      memo = value && typeof value === 'object' ? value : null;
    } catch { memo = null; }
    savePanel(memo);
    const marker: Migrated = { v: 1, from: chosen?.workspace ?? '', layout: Boolean(chosen), panel: Boolean(memo) };
    if (staged) pendingMigration = marker;
    else localStorage.setItem(hostScoped(MIGRATED_KEY), JSON.stringify(marker));
  } catch { /* On storage failure start with one pane and retry next time. */ }
}

/** Workspace used for initialization, excluded from previous layout listings. Null before migration. */
export function migratedFrom(): string | null { return readMigrated()?.from ?? null; }

/** Single-view panel memory text managed by panel-memory, null if never saved. */
export function readPanelStore(): { memo: unknown } | null {
  try {
    const value = JSON.parse(pendingPanel ?? localStorage.getItem(hostScoped(PANEL_KEY)) ?? 'null') as { memo?: unknown } | null;
    return value && typeof value === 'object' && 'memo' in value ? { memo: value.memo ?? null } : null;
  } catch { return null; }
}
function savePanel(memo: unknown): void {
  const raw = JSON.stringify({ memo });
  if (layoutIsStaged()) pendingPanel = raw;
  else localStorage.setItem(hostScoped(PANEL_KEY), raw);
}
export function writePanelStore(memo: unknown): void {
  try { savePanel(memo); } catch { /* If persistence fails the next launch starts with the panel closed. */ }
}

/** Original v1 workspace panel memory for showing open files in previous layouts. */
export function legacyPanelMemo(workspace: string): unknown {
  try {
    const map = JSON.parse(localStorage.getItem(hostScoped(LEGACY_PANEL_KEY)) || '{}') as Record<string, unknown>;
    return map && typeof map === 'object' && !Array.isArray(map) ? map[workspace] ?? null : null;
  } catch { return null; }
}

function stripPaths(node: TreeNode): TreeNode {
  return node.type === 'leaf' ? createLeaf(node.paneId)
    : { type: 'split', dir: node.dir, a: stripPaths(node.a), b: stripPaths(node.b), sizeA: node.sizeA };
}
