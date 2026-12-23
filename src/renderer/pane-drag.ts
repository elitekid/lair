// Resize dividers and drag titles to swap panes. Support divider segments, Shift groups and snapping.
// Track divider drags by pointer ID on the document because pressing a segment can rotate the local layout,
// rebuilding the grid and replacing divider elements. End active drags on other grid rebuilds.
import {
  ALIGN_GROUP_PX, dividerPx, excludeGroupFromSnapCandidates, filterAbsInRange, filterValidSnapPositions,
  intersectAbsRanges, isLocalHVV, isLocalVHH, legalAbsRange, paneBasisCalc, ratioFromAbs, resolveSegmentResize,
  resolveSnapWithHysteresis, displaySizeA, storedSizeA, clampDisplaySizeA,
} from './pane-tree.js';
import {
  boxAtPath, pathToLeaf, treeRequiredWidth, treeRequiredHeight, clampRatioMinPx, dockFits, getNodeAtPath,
  leaves, PANE_DIVIDER_PX,
  setSizeAtPath, setSizesAtPaths, type DockEdge, type Side, type SplitDir, type SplitNode, type TreeNode,
} from '../logic/pane-layout-tree.js';
import { clearPaneDropMark, markPaneDropTarget, PaneDropCache } from './pane-drop-target.js';
import { paneGridBox } from './pane-move.js';
import { app, applyTreeSizes, markManualLayout, focusPane, movePanes, scheduleLayoutSave, setTree, swapPanes, type Pane } from './state.js';
import { MODAL_OPEN_EVENT } from './modals.js';
import { node } from './util.js';
import { t as panesText } from '../shared/i18n/panes.js';

/** Title movement must exceed this pixel threshold to start swapping. Shorter presses only focus. */
export const TITLE_DRAG_THRESHOLD_PX = 6;
const GHOST_OFFSET_X = 12;
const GHOST_OFFSET_Y = 14;
/** Truncate drop hint titles beyond this length. */
const SWAP_TITLE_MAX_CHARS = 14;

let rebuildGrid: () => void = () => {};
/** Rebuild the grid immediately after segment rotation via panes.ts renderPanes. */
export function bindGridRebuild(rebuild: () => void) { rebuildGrid = rebuild; }

let sizeCommitted: () => void = () => {};
/** app.ts supplies sidebar map redraw after pane sizes are committed. */
export function bindSizeCommitted(fn: () => void) { sizeCommitted = fn; }

let sizePreview: (path: Side[], ratio: number) => void = () => {};
/** app.ts supplies live ratio previews on the map. */
export function bindSizePreview(fn: (path: Side[], ratio: number) => void) { sizePreview = fn; }

let dockGesture: { active: () => boolean; cancel: () => void } = { active: () => false, cancel: () => {} };
/** app.ts supplies sidebar map drag state and cancellation to avoid a reverse import. */
export function bindDockGesture(gesture: { active: () => boolean; cancel: () => void }) { dockGesture = gesture; }

/** Pressed segment, divider, split region and children, original tree position and minimum pane sizes on both sides. */
interface Boundary { segment: HTMLElement; divider: HTMLElement; split: HTMLElement; elA: HTMLElement; elB: HTMLElement; path: Side[]; mins: [number, number] }
interface Member extends Boundary { startAbs: number; pending: number | null }
interface Resize extends Member {
  dir: SplitDir;
  pointerId: number;
  snappedTo: number | null;
  /** Capture pointer minus divider origin on the drag axis at press. Subtract while dragging to recover the origin. */
  grab: number;
  shiftGroup: boolean;
  group: Member[];
  baseTree: TreeNode;
  didRotate: boolean;
}
interface Swap {
  phase: 'pending' | 'dragging';
  sourceId: string;
  startX: number;
  startY: number;
  pointerId: number;
  bar: HTMLElement;
  targetId: string | null;
  /** Drop edge or null for center swap. */
  edge: DockEdge | null;
  sourceTitle: string;
  ghost: HTMLElement | null;
  fitCache: PaneDropCache;
  /** Last pointer position for reevaluating indicators after pane area resizing. */
  lastX: number;
  lastY: number;
  /** Marked pane element for cleanup even if switching sets detaches it. */
  marked: Set<HTMLElement>;
}

let resize: Resize | null = null;
let swap: Swap | null = null;
let shiftDown = false;
let hoverSegment: HTMLElement | null = null;
let focusSegment: HTMLElement | null = null;
let shiftHint: HTMLElement | null = null;
let snapGuide: HTMLElement | null = null;
let resizeShield: HTMLElement | null = null;
const dividerMins = new WeakMap<HTMLElement, [number, number]>();

/** Suppress map rebuilds during divider drags. */
export function paneResizeActive(): boolean { return Boolean(resize); }
/** Block single-pane toggles during divider, title or map pane drags. */
export function paneGestureActive(): boolean { return Boolean(resize || swap || dockGesture.active()); }

function dirOf(element: HTMLElement): SplitDir { return element.dataset.dir === 'v' ? 'v' : 'h'; }
function parsePath(element: HTMLElement): Side[] {
  return (element.dataset.path || '').split(',').filter((side): side is Side => side === 'a' || side === 'b');
}
function thickness(line: HTMLElement, dir: SplitDir): number { return (dir === 'v' ? line.offsetHeight : line.offsetWidth) || PANE_DIVIDER_PX; }
function axisStart(rect: DOMRect, dir: SplitDir): number { return dir === 'v' ? rect.top : rect.left; }
/** Remaining shares recorded per split path each render. Omit splits without missing panes. */
const keepByPath = new Map<string, [number, number]>();
function keepOf(path: Side[]): [number, number] | undefined { return keepByPath.get(path.join(',')); }
/** Original persisted tree ratio */
function storedAt(path: Side[]): number {
  const split = app.tree && getNodeAtPath(app.tree, path);
  return split?.type === 'split' ? split.sizeA : 0.5;
}
/** Visible divider ratio differs from stored ratio with missing panes. */
function sizeAt(path: Side[]): number { return displaySizeA(storedAt(path), keepOf(path)); }
/** Clamp visible ratio to projected storage limits. */
function clampShown(path: Side[], ratio: number): number { return clampDisplaySizeA(ratio, keepOf(path)); }
function showRatio(boundary: Pick<Boundary, 'elA' | 'elB'>, ratio: number) {
  boundary.elA.style.flexBasis = paneBasisCalc(ratio);
  boundary.elB.style.flexBasis = paneBasisCalc(1 - ratio);
}
function markValue(line: HTMLElement) {
  const now = String(Math.round(sizeAt(parsePath(line)) * 100));
  for (const segment of Array.from(line.querySelectorAll('.pane-divider-segment'))) segment.setAttribute('aria-valuenow', now);
}

function boundaryOf(segment: HTMLElement): Boundary | null {
  const divider = segment.closest<HTMLElement>('.pane-divider');
  const split = divider?.parentElement;
  const elA = divider?.previousElementSibling;
  const elB = divider?.nextElementSibling;
  if (!divider || !split?.classList.contains('pane-split') || !(elA instanceof HTMLElement) || !(elB instanceof HTMLElement)) return null;
  return { segment, divider, split, elA, elB, path: parsePath(divider), mins: dividerMins.get(divider) ?? [0, 0] };
}

/** Split crossing dividers (two stacked columns or side-by-side rows) at the average of the two ratios. Others remain whole. */
function segmentSpecs(split: SplitNode): { id: 'a' | 'b' | 'full'; label: string; style?: Partial<CSSStyleDeclaration> }[] {
  if (isLocalHVV(split)) {
    const top = Math.max(5, Math.min(95, ((split.a.sizeA + split.b.sizeA) / 2) * 100));
    return [
      { id: 'a', label: panesText('panes.drag.vTop'), style: { top: '0%', height: `${top}%` } },
      { id: 'b', label: panesText('panes.drag.vBottom'), style: { top: `${top}%`, height: `${100 - top}%` } },
    ];
  }
  if (isLocalVHH(split)) {
    const left = Math.max(5, Math.min(95, ((split.a.sizeA + split.b.sizeA) / 2) * 100));
    return [
      { id: 'a', label: panesText('panes.drag.hLeft'), style: { left: '0%', width: `${left}%` } },
      { id: 'b', label: panesText('panes.drag.hRight'), style: { left: `${left}%`, width: `${100 - left}%` } },
    ];
  }
  return [{ id: 'full', label: split.dir === 'v' ? panesText('panes.drag.hFull') : panesText('panes.drag.vFull') }];
}

/**
 * Drag or use arrows (Shift for larger steps) to resize a visible split. Double-click resets to halves.
 * Respect minimum sizes (mins) on both sides and store at path in the original layout tree.
 */
export function paneDivider(split: SplitNode, mins: [number, number]): HTMLElement {
  wireGlobalKeys();
  const dir = split.dir;
  const line = node('div', 'pane-divider');
  line.dataset.dir = dir;
  line.dataset.path = (split.path ?? []).join(',');
  if (split.keep) keepByPath.set(line.dataset.path, split.keep);
  else keepByPath.delete(line.dataset.path);
  line.setAttribute('role', 'separator');
  line.setAttribute('aria-orientation', dir === 'v' ? 'horizontal' : 'vertical');
  line.title = panesText('panes.drag.lineTip');
  dividerMins.set(line, mins);
  const specs = segmentSpecs(split);
  line.dataset.segments = String(specs.length);
  for (const spec of specs) {
    const segment = node('div', 'pane-divider-segment');
    segment.dataset.seg = spec.id;
    segment.dataset.dir = dir;
    segment.dataset.path = line.dataset.path;
    segment.tabIndex = 0;
    segment.setAttribute('role', 'separator');
    segment.setAttribute('aria-orientation', dir === 'v' ? 'horizontal' : 'vertical');
    segment.setAttribute('aria-label', spec.label);
    segment.setAttribute('aria-valuemin', '5');
    segment.setAttribute('aria-valuemax', '95');
    segment.setAttribute('aria-valuenow', String(Math.round(split.sizeA * 100)));
    if (spec.style) Object.assign(segment.style, spec.style);
    segment.addEventListener('pointerdown', event => startResize(event, segment));
    segment.addEventListener('keydown', event => nudge(event, line));
    // Preview linked dividers on hover or focus with Shift.
    segment.addEventListener('mouseenter', () => { hoverSegment = segment; if (shiftDown) refreshShiftPreview(); });
    segment.addEventListener('mouseleave', () => { if (hoverSegment === segment) hoverSegment = null; refreshShiftPreview(); });
    segment.addEventListener('focus', () => { focusSegment = segment; if (shiftDown) refreshShiftPreview(); });
    segment.addEventListener('blur', () => { if (focusSegment === segment) focusSegment = null; refreshShiftPreview(); });
    line.append(segment);
  }
  line.addEventListener('dblclick', event => { event.preventDefault(); commitSize(line, 0.5); });
  return line;
}

function commitSize(line: HTMLElement, ratio: number) {
  if (!app.tree) return;
  const path = parsePath(line);
  markManualLayout();
  setTree(setSizeAtPath(app.tree, path, storedSizeA(clampShown(path, ratio), keepOf(path))));
  sizeCommitted();
  const elA = line.previousElementSibling;
  const elB = line.nextElementSibling;
  if (elA instanceof HTMLElement && elB instanceof HTMLElement) showRatio({ elA, elB }, sizeAt(path));
  markValue(line);
  scheduleLayoutSave();
}

export type PaneShareResult =
  | { ok: true; percent: number; previous: number }
  | { ok: false; reason: 'gesture' | 'missing' | 'hidden' | 'range' };

/**
 * AI commands set the pane side's percent at its nearest matching split (width horizontally, height vertically).
 * Adjust visible dividers directly. For hidden windows compute from grid dimensions and saved tree.
 */
export function setPaneShare(paneId: string, axis: 'width' | 'height', percent: number): PaneShareResult {
  if (paneGestureActive()) return { ok: false, reason: 'gesture' };
  if (!app.tree) return { ok: false, reason: 'missing' };
  const leafPath = pathToLeaf(app.tree, paneId);
  if (!leafPath) return { ok: false, reason: 'missing' };
  const dir: SplitDir = axis === 'height' ? 'v' : 'h';
  let splitPath: Side[] | null = null;
  for (let length = leafPath.length - 1; length >= 0; length--) {
    const candidate = getNodeAtPath(app.tree, leafPath.slice(0, length));
    if (candidate?.type === 'split' && candidate.dir === dir) { splitPath = leafPath.slice(0, length); break; }
  }
  if (!splitPath) return { ok: false, reason: 'missing' };
  const grid = paneGridBox();
  if (grid?.visible) {
    const key = splitPath.join(',');
    const line = Array.from(document.querySelectorAll<HTMLElement>('.pane-grid .pane-divider')).find(item => item.dataset.path === key && dirOf(item) === dir);
    const split = line?.parentElement;
    if (!line || !split?.classList.contains('pane-split')) return { ok: false, reason: 'hidden' };
    const mins = dividerMins.get(line) ?? [0, 0];
    const rect = split.getBoundingClientRect();
    const thick = thickness(line, dir);
    const range = legalAbsRange(dir, rect, thick, ...mins, keepOf(splitPath));
    if (!range) return { ok: false, reason: 'range' };
    const second = leafPath[splitPath.length] === 'b';
    const wantA = second ? 1 - percent / 100 : percent / 100;
    const total = dir === 'v' ? rect.height : rect.width;
    const origin = dir === 'v' ? rect.top : rect.left;
    const abs = Math.min(range.max, Math.max(range.min, origin + wantA * (total - thick)));
    const previousA = sizeAt(splitPath);
    commitSize(line, ratioFromAbs(dir, abs, rect, thick, ...mins));
    const nowA = sizeAt(splitPath);
    const share = (value: number) => Math.round((second ? 1 - value : value) * 100);
    return { ok: true, percent: share(nowA), previous: share(previousA) };
  }
  const gap = dividerPx();
  const box = grid && boxAtPath(app.tree, splitPath, grid, gap);
  const split = getNodeAtPath(app.tree, splitPath);
  if (!box) return { ok: false, reason: 'hidden' };
  if (split?.type !== 'split') return { ok: false, reason: 'missing' };
  const required = dir === 'h' ? treeRequiredWidth : treeRequiredHeight;
  const minA = required(split.a, gap);
  const minB = required(split.b, gap);
  const total = box[axis];
  if (total < minA + minB + gap) return { ok: false, reason: 'range' };
  const second = leafPath[splitPath.length] === 'b';
  const previousA = split.sizeA;
  const nowA = clampRatioMinPx(dir, second ? 1 - percent / 100 : percent / 100, total, gap, minA, minB);
  if (nowA !== previousA) {
    applyTreeSizes(setSizeAtPath(app.tree, splitPath, nowA));
    sizeCommitted();
  }
  const share = (value: number) => Math.round((second ? 1 - value : value) * 100);
  return { ok: true, percent: share(nowA), previous: share(previousA) };
}

/** Arrows move 2%, Shift arrows 10%, independently of Shift grouping. */
function nudge(event: KeyboardEvent, line: HTMLElement) {
  // Leave Ctrl, Meta and Alt combinations for shortcuts such as chat history navigation.
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const dir = dirOf(line);
  const back = dir === 'v' ? 'ArrowUp' : 'ArrowLeft';
  const forward = dir === 'v' ? 'ArrowDown' : 'ArrowRight';
  if (event.key !== back && event.key !== forward) return;
  event.preventDefault();
  const step = (event.shiftKey ? 0.1 : 0.02) * (event.key === back ? -1 : 1);
  const rect = line.parentElement?.getBoundingClientRect();
  const total = rect ? (dir === 'v' ? rect.height : rect.width) : 0;
  const next = sizeAt(parsePath(line)) + step;
  const mins = dividerMins.get(line);
  commitSize(line, total > 0 ? clampRatioMinPx(dir, next, total, thickness(line, dir), mins?.[0], mins?.[1]) : next);
}

/**
 * On pressing a crossing segment rotate locally and transfer dragging to its row's divider.
 * Drag the entire divider if ratios differ too much to rotate or narrow layout hides any of the four panes.
 * With Shift group aligned parallel dividers once at press time.
 */
function startResize(event: PointerEvent, segment: HTMLElement) {
  if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  if (paneGestureActive() || !app.tree) return;
  event.preventDefault();
  event.stopPropagation();
  const first = boundaryOf(segment);
  if (!first) return;
  const baseTree = app.tree;
  const piece = segment.dataset.seg;
  const pattern = getNodeAtPath(app.tree, first.path);
  const shown = new Set(app.display.leafIds ?? leaves(app.tree));
  let path = first.path;
  let rotated = false;
  if ((piece === 'a' || piece === 'b') && (isLocalHVV(pattern) || isLocalVHH(pattern)) && leaves(pattern).every(id => shown.has(id))) {
    const rect = first.split.getBoundingClientRect();
    // Measure rotation displacement across the split using pane shares including gaps (height for vertical dividers, width for horizontal).
    const axisPx = (dirOf(first.divider) === 'h' ? rect.height : rect.width) + thickness(first.divider, dirOf(first.divider));
    const resolved = resolveSegmentResize(app.tree, first.path, piece, { axisPx });
    if (resolved.rotated) {
      setTree(resolved.tree);
      path = resolved.path;
      rotated = true;
      rebuildGrid();
      sizeCommitted();
    }
  }
  const key = path.join(',');
  const liveDivider = rotated ? Array.from(document.querySelectorAll<HTMLElement>('.pane-grid .pane-divider')).find(line => line.dataset.path === key) : first.divider;
  const liveSegment = rotated ? liveDivider?.querySelector<HTMLElement>('.pane-divider-segment') : segment;
  const live = liveSegment ? boundaryOf(liveSegment) : null;
  if (!live) {
    // Restore the original layout if no receiving divider exists after rotation.
    if (rotated) { setTree(baseTree); rebuildGrid(); sizeCommitted(); }
    return;
  }
  const dir = dirOf(live.divider);
  const aligned = event.shiftKey ? alignedGroup(live.segment) : [];
  const shiftGroup = aligned.length >= 2;
  const own = aligned.find(member => member.segment === live.segment || member.divider === live.divider);
  const startAbs = own?.startAbs ?? axisStart(live.segment.getBoundingClientRect(), dir);
  resize = {
    ...live,
    startAbs,
    pending: null,
    dir,
    pointerId: event.pointerId,
    snappedTo: null,
    grab: (dir === 'v' ? event.clientY : event.clientX) - startAbs,
    shiftGroup,
    group: shiftGroup ? aligned.filter(member => member !== own) : [],
    baseTree,
    didRotate: rotated,
  };
  if (!resizeShield) {
    resizeShield = node('div', 'pane-resize-shield');
    resizeShield.setAttribute('aria-hidden', 'true');
    document.body.append(resizeShield);
  }
  resizeShield.dataset.dir = dir;
  document.addEventListener('pointermove', onResizeMove, true);
  document.addEventListener('pointerup', onResizeUp, true);
  document.addEventListener('pointercancel', onResizeCancel, true);
  if (shiftGroup) applyShiftVisual(live.segment, aligned, true);
  else clearShiftVisual();
  applyDragRatio(event.clientX, event.clientY);
}

function onResizeMove(event: PointerEvent) {
  if (!resize || event.pointerId !== resize.pointerId) return;
  event.preventDefault();
  applyDragRatio(event.clientX, event.clientY);
}
function onResizeUp(event: PointerEvent) {
  if (!resize || event.pointerId !== resize.pointerId) return;
  event.preventDefault();
  commitResize();
}
function onResizeCancel(event: PointerEvent) {
  if (resize && event.pointerId === resize.pointerId) cancelResize();
}

/** Parallel dividers within ALIGN_GROUP_PX of the pressed segment. Put that segment first even if alone. */
function alignedGroup(primary: HTMLElement): Member[] {
  const grid = primary.closest('.pane-grid');
  if (!grid) return [];
  const dir = dirOf(primary);
  const primaryAbs = axisStart(primary.getBoundingClientRect(), dir);
  const byPath = new Map<string, Member>();
  for (const segment of Array.from(grid.querySelectorAll<HTMLElement>('.pane-divider-segment'))) {
    if (dirOf(segment) !== dir) continue;
    const rect = segment.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const boundary = boundaryOf(segment);
    if (!boundary) continue;
    const abs = axisStart(boundary.divider.getBoundingClientRect(), dir);
    if (Math.abs(abs - primaryAbs) > ALIGN_GROUP_PX) continue;
    // Count crossing segments once per split, prioritizing the pressed one.
    const key = boundary.path.join(',');
    if (segment === primary || !byPath.has(key)) byPath.set(key, { ...boundary, startAbs: abs, pending: null });
  }
  const members = [...byPath.values()];
  if (!members.some(member => member.segment === primary)) return [];
  return members.sort((x, y) => Number(y.segment === primary) - Number(x.segment === primary));
}

/** Snap to parallel divider positions excluding the dragged divider and its group. */
function snapCandidates(st: Resize): number[] {
  const grid = st.split.closest('.pane-grid');
  if (!grid) return [];
  const skip = new Set<Element>([st.segment, st.divider, ...st.group.flatMap(member => [member.segment, member.divider])]);
  const found: number[] = [];
  for (const segment of Array.from(grid.querySelectorAll<HTMLElement>('.pane-divider-segment'))) {
    if (skip.has(segment) || dirOf(segment) !== st.dir) continue;
    const line = segment.closest('.pane-divider');
    if (line && skip.has(line)) continue;
    const rect = segment.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    found.push(axisStart(rect, st.dir));
  }
  // Keep the starting position for solo drags to allow snapping to initially aligned neighbors.
  return st.shiftGroup ? excludeGroupFromSnapCandidates(found, [st.startAbs, ...st.group.map(member => member.startAbs)]) : found;
}

function legalRange(boundary: Boundary, dir: SplitDir) {
  return legalAbsRange(dir, boundary.split.getBoundingClientRect(), thickness(boundary.divider, dir), ...boundary.mins, keepOf(boundary.path));
}

function applyDragRatio(clientX: number, clientY: number) {
  const st = resize;
  if (!st) return;
  const rect = st.split.getBoundingClientRect();
  const dividerPx = thickness(st.divider, st.dir);
  // Restrict movement and snapping to the intersection of all grouped dividers' minimum-size ranges.
  const legal = intersectAbsRanges([st, ...st.group].map(boundary => legalRange(boundary, st.dir)));
  const all = snapCandidates(st);
  const candidates = legal ? filterAbsInRange(all, legal) : filterValidSnapPositions(st.dir, all, rect, dividerPx, ...st.mins);
  const snapped = resolveSnapWithHysteresis((st.dir === 'v' ? clientY : clientX) - st.grab, candidates, st.snappedTo);
  st.snappedTo = snapped.snappedTo;
  const target = legal ? Math.min(legal.max, Math.max(legal.min, snapped.pos)) : snapped.pos;
  if (snapped.snappedTo !== null) showSnapGuide(st.dir, snapped.snappedTo);
  else clearSnapGuide();
  st.pending = clampShown(st.path, ratioFromAbs(st.dir, target, rect, dividerPx, ...st.mins));
  showRatio(st, st.pending);
  sizePreview(st.path, storedSizeA(st.pending, keepOf(st.path)));
  for (const member of st.group) {
    member.pending = clampShown(member.path, ratioFromAbs(st.dir, target, member.split.getBoundingClientRect(), thickness(member.divider, st.dir), ...member.mins));
    showRatio(member, member.pending);
    sizePreview(member.path, storedSizeA(member.pending, keepOf(member.path)));
  }
}

/** Save on release even after rotation alone because tree structure changed. */
function commitResize() {
  const st = resize;
  if (!st) return;
  const moved = [st, ...st.group];
  const updates = moved.flatMap(member => (member.pending === null ? [] : [{ path: member.path, sizeA: storedSizeA(clampShown(member.path, member.pending), keepOf(member.path)) }]));
  endResize();
  if (updates.length && app.tree) {
    setTree(setSizesAtPaths(app.tree, updates));
  }
  sizeCommitted();
  for (const member of moved) markValue(member.divider);
  if (updates.length || st.didRotate) { markManualLayout(); scheduleLayoutSave(); }
  if (shiftDown) refreshShiftPreview();
}

/** Restore pre-press layout without saving on Esc, window switch or pointer cancellation. */
function cancelResize() {
  const st = resize;
  if (!st) { clearShiftVisual(); clearSnapGuide(); return; }
  endResize();
  setTree(st.baseTree);
  sizeCommitted();
  for (const member of [st, ...st.group]) sizePreview(member.path, storedAt(member.path));
  if (st.didRotate) rebuildGrid();
  else for (const member of [st, ...st.group]) showRatio(member, sizeAt(member.path));
}

function endResize() {
  document.removeEventListener('pointermove', onResizeMove, true);
  document.removeEventListener('pointerup', onResizeUp, true);
  document.removeEventListener('pointercancel', onResizeCancel, true);
  resize = null;
  resizeShield?.remove();
  resizeShield = null;
  clearShiftVisual();
  clearSnapGuide();
}

/**
 * Before grid rebuild end drags and clear indicators holding old elements. Preserve layout.
 * For cancellation without rebuild (list toggle or overlay opening), restore resets both display and tree.
 */
export function endPaneGestures(restore = false) {
  if (resize) { if (restore) cancelResize(); else endResize(); }
  else clearShiftVisual();
  clearSnapGuide();
  hoverSegment = null;
  focusSegment = null;
  if (swap) endSwap();
  dockGesture.cancel();
}

function refreshShiftPreview() {
  if (resize) return;
  const primary = hoverSegment?.isConnected ? hoverSegment : focusSegment?.isConnected ? focusSegment : null;
  const members = shiftDown && primary ? alignedGroup(primary) : [];
  // Highlight linked dividers only when at least two move together.
  if (primary && members.length >= 2) applyShiftVisual(primary, members, false);
  else clearShiftVisual();
}

function sweepShiftClasses() {
  for (const segment of Array.from(document.querySelectorAll<HTMLElement>('.pane-divider-segment.is-shift-preview, .pane-divider-segment.is-shift-active, .pane-divider-segment[data-shift-group]'))) {
    segment.classList.remove('is-shift-preview', 'is-shift-active');
    delete segment.dataset.shiftGroup;
  }
}

function applyShiftVisual(primary: HTMLElement, members: Member[], active: boolean) {
  sweepShiftClasses();
  for (const member of members) {
    member.segment.classList.add(active ? 'is-shift-active' : 'is-shift-preview');
    member.segment.dataset.shiftGroup = '1';
  }
  // Reuse the same live region for announcements.
  const hint = shiftHint?.isConnected ? shiftHint : node('div', 'pane-shift-group-hint');
  hint.setAttribute('role', 'status');
  hint.setAttribute('aria-live', 'polite');
  hint.textContent = panesText('panes.drag.groupHint', { n: members.length });
  hint.dataset.dir = dirOf(primary);
  if (hint.parentElement !== primary) primary.append(hint);
  shiftHint = hint;
}

function clearShiftVisual() {
  sweepShiftClasses();
  for (const hint of Array.from(document.querySelectorAll('.pane-shift-group-hint'))) hint.remove();
  shiftHint = null;
}

/** Full-screen guide while snapped. */
function showSnapGuide(dir: SplitDir, abs: number) {
  snapGuide ??= node('div', 'pane-snap-guide');
  snapGuide.setAttribute('aria-hidden', 'true');
  snapGuide.dataset.dir = dir;
  Object.assign(snapGuide.style, dir === 'v' ? { top: `${abs}px`, left: '0', width: '100%', height: '1px' }
    : { left: `${abs}px`, top: '0', height: '100%', width: '1px' });
  if (snapGuide.parentElement !== document.body) document.body.append(snapGuide);
}

function clearSnapGuide() { snapGuide?.remove(); }

let globalWired = false;
/** Handle Shift previews and drag cancellation on Esc or window switch globally. */
function wireGlobalKeys() {
  if (globalWired) return;
  globalWired = true;
  window.addEventListener('keydown', event => {
    if (event.key === 'Shift') { shiftDown = true; refreshShiftPreview(); return; }
    if (event.key !== 'Escape') return;
    if (resize) { event.preventDefault(); event.stopPropagation(); cancelResize(); }
    else if (swap) { event.preventDefault(); event.stopPropagation(); endSwap(); }
    else if (shiftHint) clearShiftVisual();
  }, true);
  window.addEventListener('keyup', event => {
    if (event.key !== 'Shift') return;
    shiftDown = false;
    // Clear only pre-drag preview. Active groups remain fixed from press time.
    if (!resize) clearShiftVisual();
  }, true);
  // End gestures when shared dialogs open to avoid lingering ghosts and intercepted Esc.
  const onModalOpen = () => endPaneGestures(true);
  window.addEventListener(MODAL_OPEN_EVENT, onModalOpen);
  window.addEventListener('pagehide', event => { if (!event.persisted) window.removeEventListener(MODAL_OPEN_EVENT, onModalOpen); });
  window.addEventListener('blur', () => {
    shiftDown = false;
    // Cancel pending and active title drags on window exit.
    if (swap) endSwap();
    if (resize) cancelResize();
    else clearShiftVisual();
  });
}

// Drag titles to swap panes
function hostOf(paneId: string): HTMLElement | null { return app.panes.find(pane => pane.id === paneId)?.host ?? null; }
function paneTitle(paneId: string): string { return hostOf(paneId)?.querySelector('[data-role="pane-title"]')?.textContent?.trim() || ''; }
function shortTitle(text: string): string {
  const value = text.trim();
  if (!value) return panesText('panes.drag.untitled');
  return value.length <= SWAP_TITLE_MAX_CHARS ? value : `${value.slice(0, SWAP_TITLE_MAX_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/** Use pane headers as swap handles. Click to focus or drop over another pane to swap. */
export function wireTitleDrag(bar: HTMLElement, pane: Pane) {
  wireGlobalKeys();
  bar.addEventListener('pointerdown', event => startSwap(event, pane, bar));
  bar.addEventListener('pointermove', event => moveSwap(event, bar));
  bar.addEventListener('pointerup', event => dropSwap(event, bar));
  // Never swap on pointer cancellation even with a target.
  bar.addEventListener('pointercancel', event => { if (swap?.bar === bar && swap.pointerId === event.pointerId) endSwap(); });
  // On capture loss treat buttons 0 as release (Chromium fires before pointerup), otherwise cancel.
  // Recheck event coordinates on release and ignore drops outside panes.
  bar.addEventListener('lostpointercapture', event => { if (swap?.bar === bar) { if (event.buttons === 0) dropSwap(event, bar); else endSwap(); } });
}

function startSwap(event: PointerEvent, pane: Pane, bar: HTMLElement) {
  if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
  // Reserve Shift presses for multi-chat selection without starting swaps.
  if (event.shiftKey) return;
  // Skip interactive header children such as buttons and folder chips because capture redirects clicks to the header.
  if ((event.target as HTMLElement).closest('[data-pane-action], button, a, input, textarea, select, [role="button"]')) return;
  // Skip single-pane view, reduced narrow layouts and divider drags.
  if (app.display.narrow || app.soloId || paneGestureActive() || !app.tree) return;
  const ids = leaves(app.tree);
  if (ids.length < 2 || !ids.includes(pane.id)) return;
  swap = { phase: 'pending', sourceId: pane.id, startX: event.clientX, startY: event.clientY, pointerId: event.pointerId, bar, targetId: null, edge: null, sourceTitle: '', ghost: null, fitCache: new PaneDropCache(), lastX: event.clientX, lastY: event.clientY, marked: new Set() };
  try { bar.setPointerCapture(event.pointerId); } catch { /* Already ended pointers count as clicks without dragging. */ }
}

function moveSwap(event: PointerEvent, bar: HTMLElement) {
  const st = swap;
  if (!st || st.bar !== bar || st.pointerId !== event.pointerId) return;
  if (st.phase === 'pending' && Math.hypot(event.clientX - st.startX, event.clientY - st.startY) < TITLE_DRAG_THRESHOLD_PX) return;
  st.lastX = event.clientX;
  st.lastY = event.clientY;
  // Read layout at event start before writing ghosts or markers to avoid forced layout.
  const hit = resolveSwapTarget(st, event.clientX, event.clientY);
  if (st.phase === 'pending') {
    st.phase = 'dragging';
    st.sourceTitle = paneTitle(st.sourceId);
    const source = hostOf(st.sourceId);
    if (source) { st.marked.add(source); source.classList.add('pane-swap-source'); source.dataset.swapRole = 'source'; source.dataset.swapSourceLabel = panesText('panes.drag.sourceBadge'); }
    st.ghost = node('div', 'pane-swap-ghost', st.sourceTitle);
    st.ghost.setAttribute('aria-hidden', 'true');
    st.ghost.setAttribute('role', 'presentation');
    document.body.append(st.ghost);
    const pane = app.panes.find(candidate => candidate.id === st.sourceId);
    if (pane) focusPane(pane);
  }
  event.preventDefault();
  if (st.ghost) {
    st.ghost.style.left = `${event.clientX + GHOST_OFFSET_X}px`;
    st.ghost.style.top = `${event.clientY + GHOST_OFFSET_Y}px`;
  }
  setSwapTarget(hit?.id ?? null, hit?.edge ?? null);
}

function resolveSwapTarget(st: Swap, x: number, y: number) {
  const tree = app.tree;
  if (!tree) return null;
  return st.fitCache.resolve(tree, st.sourceId, x, y,
    (id, edge, box) => dockFits(tree, st.sourceId, id, edge, box, dividerPx()));
}

/** When panes.ts reports area resizing during drag, reread only target positions and reevaluate target and marker at the last pointer position. */
export function refreshSwapTarget(box: { width: number; height: number }) {
  const st = swap;
  if (!st || st.phase !== 'dragging') return;
  if (!st.fitCache.resize(app.tree, box)) return;
  const hit = resolveSwapTarget(st, st.lastX, st.lastY);
  setSwapTarget(hit?.id ?? null, hit?.edge ?? null);
}

/** Highlight the target and show both titles with a swap hint via CSS data attributes. */
function setSwapTarget(targetId: string | null, edge: DockEdge | null) {
  const st = swap;
  if (!st || (st.targetId === targetId && st.edge === edge)) return;
  const previous = st.targetId ? hostOf(st.targetId) : null;
  if (previous) clearPaneDropMark(previous);
  st.targetId = targetId;
  st.edge = targetId ? edge : null;
  const host = targetId ? hostOf(targetId) : null;
  if (!host || !targetId) return;
  st.marked.add(host);
  if (edge) markPaneDropTarget(host, edge, panesText('panes.drag.dockHint'));
  else markPaneDropTarget(host, edge, panesText('panes.drag.dropHint'), {
    from: shortTitle(st.sourceTitle),
    to: shortTitle(paneTitle(targetId)),
  });
}

function dropSwap(event: PointerEvent, bar: HTMLElement) {
  const st = swap;
  if (!st || st.bar !== bar || st.pointerId !== event.pointerId) return;
  // Resolve drop coordinates before endSwap clears the cache. Ignore outside drops regardless of previous hover.
  st.fitCache.reset();
  const hit = st.phase === 'dragging' ? resolveSwapTarget(st, event.clientX, event.clientY) : null;
  // Cancel if pane or direction differs from the displayed target after a last-minute layout change.
  const shown = hit && st.targetId === hit.id && st.edge === hit.edge;
  // Move or swap before clearing ghosts and markers because reading dimensions after cleanup forces another grid measurement.
  try {
    if (!hit || !shown) return;
    if (hit.edge) movePanes(st.sourceId, hit.id, hit.edge);
    else swapPanes(st.sourceId, hit.id);
  } finally { endSwap(); }
}

function endSwap() {
  const st = swap;
  swap = null;
  st?.ghost?.remove();
  const hosts = new Set(st?.marked);
  for (const host of Array.from(document.querySelectorAll<HTMLElement>('.pane-host.pane-swap-source, .pane-host.pane-swap-target, .pane-host.pane-dock-target, .pane-host[data-dock-edge], .pane-host[data-swap-role], .pane-host[data-swap-from], .pane-host[data-swap-to], .pane-host[data-swap-source-label], .pane-host[data-swap-hint]'))) hosts.add(host);
  for (const host of hosts) {
    clearPaneDropMark(host);
    host.classList.remove('pane-swap-source');
    delete host.dataset.swapSourceLabel;
    delete host.dataset.swapRole;
  }
  if (!st) return;
  try { st.bar.releasePointerCapture(st.pointerId); } catch { /* Pointer already released */ }
  st.bar.style.pointerEvents = '';
}
