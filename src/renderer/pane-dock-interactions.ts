// Swap sidebar pane map positions by dragging one pane button onto another or using the right-click, menu key or long-press menu.
// The caller supplies swap (swapPanes in state.ts) and owns layout logic.
// Use bindDockGesture in pane-drag.ts to exclude simultaneous pane header and divider drags. Imports run only from here to pane-drag.ts.
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { cancelLongPress, closeContextMenuIn, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { paneGestureActive, TITLE_DRAG_THRESHOLD_PX } from './pane-drag.js';
import type { SessionSummary } from '../shared/contracts.js';
import type { Pane } from './state.js';
import { terminalTitle } from './terminal.js';

/** One map pane numbered from one in render order. */
export interface DockPane { id: string; number: number; title: string }

export interface PaneDockDeps {
  /** Map panes in render order. The menu uses only this list. */
  panes: readonly DockPane[];
  focus: (paneId: string) => void;
  swap: (sourceId: string, targetId: string) => void;
  /** Whether the pane remains in the layout tree. */
  exists: (paneId: string) => boolean;
  /** Apply deferred map redraws after dragging ends. */
  refresh: () => void;
  /** Optional equalize action supplied by the caller via equalizeMenuItem in command-handlers. Null if unavailable. */
  layoutItem: () => MenuItem | null;
}

interface Gesture {
  phase: 'pending' | 'dragging';
  pointerId: number;
  sourceId: string;
  startX: number;
  startY: number;
  button: HTMLElement;
  dock: HTMLElement;
  targetEl: HTMLElement | null;
  refresh: () => void;
}

const CELL_SELECTOR = '.pane-dock-cell[data-pane-id]';
const SOURCE_CLASS = 'pane-dock-swap-source';
const TARGET_CLASS = 'pane-dock-swap-target';
/** Maximum time to suppress one click following a drag. */
const CLICK_GUARD_MS = 500;

let gesture: Gesture | null = null;
let guardTimer = 0;
/** Optional handler deferring the click guard timer until a canceled held pointer is released. */
let guardPointerUp: ((event: PointerEvent) => void) | null = null;

/**
 * Define pane titles here alone. Use terminal titles and shared dictionary keys for empty panes, temporary chats and missing titles.
 * summary describes the pane conversation and is unused for terminals and empty panes.
 */
export function dockPaneTitle(pane: Pane | undefined, summary: SessionSummary | undefined): string {
  if (pane?.terminal) return terminalTitle(pane.terminal);
  const sessionId = pane && !pane.showingNew ? pane.sessionId : undefined;
  if (!sessionId) return sidebarText('sidebar.dock.emptyPane');
  if (summary?.temporary) return sidebarText('sidebar.dock.temporary');
  return summary?.title || sidebarText('sidebar.row.untitled');
}

/** Whether a map pane is pressed or dragged. pane-drag.ts uses this to block other drags and single-pane mode changes. */
export function dockGestureActive(): boolean { return gesture !== null; }

/**
 * End map dragging without swapping, including before rebuilding the pane grid or redrawing the map.
 * With pointerEnded (pointercancel or window blur), start timing immediately. Otherwise guard clicks until release.
 */
export function cancelDockGesture(pointerEnded = false): void {
  const current = gesture;
  if (!current) return;
  const dragged = current.phase === 'dragging';
  endGesture(current);
  if (dragged) armClickGuard(pointerEnded ? undefined : current.pointerId);
}

function endGesture(current: Gesture) {
  gesture = null;
  // Apply deferred title and activity updates once after dragging. Swaps already trigger a redraw.
  if (current.phase === 'dragging') queueMicrotask(current.refresh);
  for (const element of Array.from(current.dock.querySelectorAll(`.${SOURCE_CLASS}, .${TARGET_CLASS}`))) element.classList.remove(SOURCE_CLASS, TARGET_CLASS);
  try { current.button.releasePointerCapture(current.pointerId); } catch { /* Pointer already released. */ }
}

function swallowDockClick(event: MouseEvent) {
  // Allow unrelated keyboard clicks with detail zero.
  if (event.detail === 0) return;
  event.preventDefault();
  event.stopPropagation();
  releaseClickGuard();
}

function releaseClickGuard() {
  document.removeEventListener('click', swallowDockClick, true);
  window.clearTimeout(guardTimer);
  guardTimer = 0;
  if (guardPointerUp) {
    document.removeEventListener('pointerup', guardPointerUp, true);
    document.removeEventListener('pointercancel', guardPointerUp, true);
    guardPointerUp = null;
  }
}

/**
 * Consume one post-drag click at document level since swaps or redraws may replace buttons. Time out if none arrives.
 * With heldPointerId, start timing only at that pointer's first release or cancellation.
 */
function armClickGuard(heldPointerId?: number) {
  releaseClickGuard();
  document.addEventListener('click', swallowDockClick, true);
  if (heldPointerId === undefined) {
    guardTimer = window.setTimeout(releaseClickGuard, CLICK_GUARD_MS);
    return;
  }
  const onRelease = (event: PointerEvent) => {
    if (event.pointerId !== heldPointerId) return;
    document.removeEventListener('pointerup', onRelease, true);
    document.removeEventListener('pointercancel', onRelease, true);
    guardPointerUp = null;
    guardTimer = window.setTimeout(releaseClickGuard, CLICK_GUARD_MS);
  };
  guardPointerUp = onRelease;
  document.addEventListener('pointerup', onRelease, true);
  document.addEventListener('pointercancel', onRelease, true);
}

function paneLabel(pane: DockPane): string {
  return sidebarText('sidebar.dock.paneLabel', { number: pane.number, title: pane.title });
}

/**
 * Bind drag and menu handlers to the map root. The disposer unregisters both and ends any drag without swapping.
 * Call before replacing or removing the map and when closing the sidebar.
 */
export function wirePaneDockInteractions(dock: HTMLElement, deps: PaneDockDeps): () => void {
  const abort = new AbortController();
  const { signal } = abort;

  /** Find the drop pane by coordinates because pointer capture keeps event.target on the source. */
  const targetAt = (x: number, y: number, sourceId: string): HTMLElement | null => {
    const cell = document.elementFromPoint(x, y)?.closest<HTMLElement>(CELL_SELECTOR);
    const id = cell?.dataset.paneId;
    if (!cell || !id || id === sourceId || !dock.contains(cell) || !deps.exists(id)) return null;
    return cell;
  };

  const setTarget = (current: Gesture, cell: HTMLElement | null) => {
    if (current.targetEl === cell) return;
    current.targetEl?.classList.remove(TARGET_CLASS);
    current.targetEl = cell;
    cell?.classList.add(TARGET_CLASS);
  };

  dock.addEventListener('pointerdown', event => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const button = (event.target as Element | null)?.closest<HTMLElement>(CELL_SELECTOR);
    const id = button?.dataset.paneId;
    if (!button || !id || !dock.contains(button) || gesture || paneGestureActive() || !deps.exists(id)) return;
    gesture = { phase: 'pending', pointerId: event.pointerId, sourceId: id, startX: event.clientX, startY: event.clientY, button, dock, targetEl: null, refresh: deps.refresh };
    try { button.setPointerCapture(event.pointerId); } catch { /* An ended pointer leaves a press without dragging. */ }
  }, { signal });

  dock.addEventListener('pointermove', event => {
    const current = gesture;
    if (!current || current.dock !== dock || current.pointerId !== event.pointerId) return;
    if (current.phase === 'pending') {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < TITLE_DRAG_THRESHOLD_PX) return;
      if (!deps.exists(current.sourceId)) { cancelDockGesture(); return; }
      current.phase = 'dragging';
      current.button.classList.add(SOURCE_CLASS);
      // Beyond 6px, start dragging and suppress the long-press menu. Leave focus unchanged at drag start.
      cancelLongPress();
    }
    event.preventDefault();
    setTarget(current, targetAt(event.clientX, event.clientY, current.sourceId));
  }, { signal });

  const drop = (event: PointerEvent) => {
    const current = gesture;
    if (!current || current.dock !== dock || current.pointerId !== event.pointerId) return;
    const dragged = current.phase === 'dragging';
    const targetId = dragged ? targetAt(event.clientX, event.clientY, current.sourceId)?.dataset.paneId : undefined;
    endGesture(current);
    // Releasing without dragging lets the normal click move focus.
    if (!dragged) return;
    // After lostpointercapture, wait for release to start timing because pointerup has yet to arrive.
    if (event.type === 'lostpointercapture') armClickGuard(current.pointerId);
    else armClickGuard();
    if (targetId && deps.exists(current.sourceId) && deps.exists(targetId)) deps.swap(current.sourceId, targetId);
  };
  dock.addEventListener('pointerup', drop, { signal });

  // Never swap on pointer cancellation. Treat capture loss as release with buttons zero and cancellation otherwise.
  dock.addEventListener('pointercancel', event => { if (gesture?.dock === dock && gesture.pointerId === event.pointerId) cancelDockGesture(true); }, { signal });
  dock.addEventListener('lostpointercapture', event => {
    if (!gesture || gesture.dock !== dock || gesture.pointerId !== event.pointerId) return;
    if (event.buttons === 0) drop(event);
    else cancelDockGesture();
  }, { signal });
  window.addEventListener('keydown', event => {
    const current = gesture;
    if (event.key !== 'Escape' || !current || current.dock !== dock) return;
    if (current.phase === 'dragging') { event.preventDefault(); event.stopPropagation(); }
    cancelDockGesture();
  }, { capture: true, signal });
  // Treat pointers leaving the window as ended since this document misses the release.
  window.addEventListener('blur', () => { if (gesture?.dock === dock) cancelDockGesture(true); }, { signal });

  const unregisterMenu = registerContextMenu({
    selector: CELL_SELECTOR,
    longPress: true,
    // Discard pending drags if the menu opened first.
    onOpen: () => { if (gesture?.dock === dock) cancelDockGesture(); },
    build: el => {
      const id = (el as HTMLElement).dataset.paneId;
      if (!id || !dock.contains(el) || !deps.exists(id)) return null;
      const swapItems: MenuItem[] = deps.panes.filter(pane => pane.id !== id).map(pane => ({
        label: paneLabel(pane),
        run: () => { if (deps.exists(id) && deps.exists(pane.id)) deps.swap(id, pane.id); },
      }));
      const items: MenuItem[] = [{ label: sidebarText('sidebar.dock.focus'), run: () => { if (deps.exists(id)) deps.focus(id); } }];
      if (swapItems.length) items.push({ label: sidebarText('sidebar.dock.swap'), submenu: swapItems });
      const groups: MenuGroup[] = [items];
      const layout = deps.layoutItem();
      if (layout) groups.push([layout]);
      return groups;
    },
  });

  return () => {
    cancelDockGesture();
    abort.abort();
    unregisterMenu();
    closeContextMenuIn(dock);
  };
}
