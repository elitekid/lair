// Drag to resize right panels following the existing right split behavior.
// Library, viewer, settings and review panels share --rsplit-width and a single storage key.
// Sidebar resizing shares the same drag behavior.

import { t as panesText } from '../shared/i18n/panes.js';

const KEY = 'lair-next.right-split.width';
/** Match --rsplit-width and --rsplit-min-width in 00-tokens.css. */
const DEFAULT_WIDTH = 520;
const MIN_WIDTH = 320;
/** Minimum central conversation width matching --rsplit-max-width in app.css. */
const CENTER_MIN = 360;
const MAX_RATIO = 0.7;
const STEP = 8;
const BIG_STEP = 40;

/** All --rsplit-width consumers in work.html share this marker, including files, browser, library, materials, settings, review and schedule. */
const RSPLIT_PANELS = '.right-split-panel';

/** Last width written by setWidth or null. Compute hidden panel ARIA values without reading styles. */
let lastWrittenWidth: number | null = null;

function setWidth(width: number | null) {
  lastWrittenWidth = width;
  // Writing to :root recalculates the whole document through inheritance. Write only changed values on consuming panels.
  const value = width === null ? '' : `${width}px`;
  for (const panel of Array.from(document.querySelectorAll<HTMLElement>(RSPLIT_PANELS))) {
    if (panel.style.getPropertyValue('--rsplit-width') === value) continue;
    if (value) panel.style.setProperty('--rsplit-width', value);
    else panel.style.removeProperty('--rsplit-width');
  }
  // The caller synchronizes displayed values once. Immediate reads after writes force layout.
}

/** Avoid layout reads during ARIA updates. Use post-layout ResizeObserver measurements for panels and workspace. */
const observedWidths = new Map<HTMLElement, number>();
let workspaceWidth = 0;
let ariaSyncing = false;
let widthObserver: ResizeObserver | undefined;
let observedWorkspace: HTMLElement | null = null;

function observeWidth(el: HTMLElement) {
  if (typeof ResizeObserver === 'undefined') return;
  widthObserver ??= new ResizeObserver(entries => {
    // Receive workspace width first so clamp uses the new width.
    for (const entry of entries) {
      const width = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width);
      if (entry.target === observedWorkspace) workspaceWidth = width;
      else observedWidths.set(entry.target as HTMLElement, width);
    }
    syncAllWidthSeparators();
  });
  widthObserver.observe(el);
}

function observeWorkspace() {
  const workspace = document.getElementById('workspace');
  if (!workspace || workspace === observedWorkspace) return;
  observedWorkspace = workspace;
  observeWidth(workspace);
}

/**
 * Clamp from 320px to the lesser of 70% of workspace width and workspace width minus 360px, never below minimum. Match the CSS workspace basis
 * to avoid saving widths larger than displayed with an open sidebar when using window width.
 */
function clampWidth(width: number): number {
  // Avoid measuring during ARIA updates. Fall back to window width until notified, then resynchronize.
  const area = ariaSyncing
    ? workspaceWidth || window.innerWidth
    : document.getElementById('workspace')?.getBoundingClientRect().width || window.innerWidth;
  const max = Math.max(MIN_WIDTH, Math.min(Math.floor(area * MAX_RATIO), area - CENTER_MIN));
  return Math.max(MIN_WIDTH, Math.min(max, Math.round(width)));
}

/** Current visible panel width in pixels. */
export function readPanelWidth(panel: HTMLElement): number {
  return Math.round(panel.getBoundingClientRect().width);
}

/** Handle ARIA width. For hidden zero-width panels prefer shared CSS over storage. With live false use observed width or zero before notification. */
function readSeparatorValue(
  panel: HTMLElement,
  key: string,
  clamp: (width: number) => number,
  cssRoot: HTMLElement,
  cssProp: string,
  defaultWidth: number,
  live = true,
): number {
  const measured = live ? readPanelWidth(panel) : observedWidths.get(panel) ?? 0;
  if (measured > 0) return clamp(measured);
  if (!live) {
    // Avoid style reads for hidden panel ARIA after large DOM changes. Prefer last written width, then saved width, then default.
    // Independent variables such as the sidebar use their own saved value then default.
    const own = cssRoot !== panel || cssProp !== '--rsplit-width';
    if (!own && lastWrittenWidth !== null) return clamp(lastWrittenWidth);
    const stored = Number.parseInt(localStorage.getItem(key) || '', 10);
    return clamp(Number.isFinite(stored) && stored > 0 ? stored : defaultWidth);
  }
  const fromCss = Number.parseInt(getComputedStyle(cssRoot).getPropertyValue(cssProp).trim(), 10);
  if (Number.isFinite(fromCss) && fromCss > 0) return clamp(fromCss);
  const saved = Number.parseInt(localStorage.getItem(key) || '', 10);
  if (Number.isFinite(saved)) return clamp(saved);
  return clamp(defaultWidth);
}

const wiredSeparators: { handle: HTMLElement; panel: HTMLElement; key: string; clamp: (width: number) => number; cssRoot: HTMLElement; cssProp: string; defaultWidth: number }[] = [];

/** Update registered separator ARIA on window resize, panel visibility or shared width changes. */
export function syncAllWidthSeparators() {
  // Use observed widths without forcing layout. Resynchronize changed widths after layout notification.
  ariaSyncing = true;
  let results: { entry: SeparatorEntry; min: number; max: number; now: number }[];
  try {
    results = wiredSeparators.map(entry => ({ entry, ...separatorValues(entry, false) }));
  } finally {
    ariaSyncing = false;
  }
  for (const { entry, min, max, now } of results) writeSeparatorAria(entry.handle, min, max, now);
}

function writeSeparatorAria(handle: HTMLElement, min: number, max: number, now: number) {
  // Skip identical attribute writes to avoid accessibility tree updates.
  const values: [string, number][] = [['aria-valuemin', min], ['aria-valuemax', max], ['aria-valuenow', now]];
  for (const [name, value] of values) {
    const text = String(value);
    if (handle.getAttribute(name) !== text) handle.setAttribute(name, text);
  }
}

let layoutSyncFrame = 0;

/** ResizeObserver tracks visibility and width. Schedule at most one extra next-frame update in case size stays unchanged. */
export function scheduleWidthSeparatorSync() {
  if (layoutSyncFrame) return;
  layoutSyncFrame = requestAnimationFrame(() => {
    layoutSyncFrame = 0;
    syncAllWidthSeparators();
  });
}

/** After hiding or rendering panels, schedule separator ARIA updates next frame to avoid forcing layout from recent style writes. */
export function afterPanelLayoutSync() {
  scheduleWidthSeparatorSync();
}

type SeparatorEntry = {
  handle: HTMLElement;
  panel: HTMLElement;
  key: string;
  clamp: (width: number) => number;
  cssRoot: HTMLElement;
  cssProp: string;
  defaultWidth: number;
};

/** Read-only handle ARIA values. */
function separatorValues(entry: SeparatorEntry, live = true): { min: number; max: number; now: number } {
  const { panel, key, clamp, cssRoot, cssProp, defaultWidth } = entry;
  const { min, max } = panelWidthBounds(clamp);
  return { min, max, now: readSeparatorValue(panel, key, clamp, cssRoot, cssProp, defaultWidth, live) };
}

function syncSeparatorAria(entry: SeparatorEntry) {
  // On initial binding, use fallback widths until measurements arrive if unavailable.
  ariaSyncing = true;
  let values: { min: number; max: number; now: number };
  try { values = separatorValues(entry, false); } finally { ariaSyncing = false; }
  const { min, max, now } = values;
  writeSeparatorAria(entry.handle, min, max, now);
}

/** Persist when dragging or keyboard resizing ends. */
export function persistPanelWidth(key: string, width: number) {
  localStorage.setItem(key, String(width));
}

/** Double-click, Enter or Space restores CSS defaults and clears storage. */
export function resetPanelWidth(key: string, apply: (width: number | null) => void) {
  localStorage.removeItem(key);
  apply(null);
}

/** Clamp and apply width, persisting only when save is true. */
export function applyPanelWidth(
  width: number,
  clamp: (width: number) => number,
  apply: (width: number | null) => void,
  key: string,
  save: boolean,
): number {
  const next = clamp(width);
  apply(next);
  if (save) persistPanelWidth(key, next);
  return next;
}

/** Minimum and maximum widths allowed by clamp. */
export function panelWidthBounds(clamp: (width: number) => number): { min: number; max: number } {
  return { min: clamp(0), max: clamp(Number.MAX_SAFE_INTEGER) };
}

/** Apply saved width at startup. CSS caps it in small windows and restores it as the window grows. */
export function restoreRightSplitWidth() {
  const saved = Number.parseInt(localStorage.getItem(KEY) || '', 10);
  if (Number.isFinite(saved) && saved >= MIN_WIDTH) setWidth(saved);
  syncAllWidthSeparators();
}

let resizeListener: (() => void) | undefined;
let windowResizingTimer = 0;
function ensureResizeListener() {
  if (resizeListener) return;
  // Workspace observations handle window resizing. Schedule only a next-frame fallback for missing notifications.
  // Disable transitions during resizing since animating responsive gaps repeatedly lays out the entire workspace.
  resizeListener = () => {
    scheduleWidthSeparatorSync();
    if (!document.body.classList.contains('lair-window-resizing')) document.body.classList.add('lair-window-resizing');
    clearTimeout(windowResizingTimer);
    windowResizingTimer = window.setTimeout(() => {
      windowResizingTimer = 0;
      document.body.classList.remove('lair-window-resizing');
    }, 150);
  };
  window.addEventListener('resize', resizeListener);
}

/** The right-panel-width command shares handle clamping, application and persistence. Null clears storage and restores defaults. */
export function setRightPanelWidth(width: number | null): { width: number | null; min: number; max: number } {
  const bounds = panelWidthBounds(clampWidth);
  let applied: number | null = null;
  if (width === null) resetPanelWidth(KEY, setWidth);
  else applied = applyPanelWidth(width, clampWidth, setWidth, KEY, true);
  scheduleWidthSeparatorSync();
  return { width: applied, ...bounds };
}

/** Left panel handle widens on left drag, saves on release and resets on double-click. */
export function wireRightSplitResize(handle: HTMLElement, panel: HTMLElement) {
  wireWidthDrag(handle, panel, { key: KEY, edge: 'left', clamp: clampWidth, apply: setWidth });
}

export interface WidthDrag {
  /** App storage key written on release and cleared on double-click. */
  key: string;
  /** Draggable edge. Drag left for left edges or right for right edges to widen. */
  edge: 'left' | 'right';
  clamp: (width: number) => number;
  /** Null restores CSS default width. */
  apply: (width: number | null) => void;
  /** CSS variable and root for hidden ARIA width. Defaults use --rsplit-width, document root and DEFAULT_WIDTH. */
  cssRoot?: HTMLElement;
  cssProp?: string;
  defaultWidth?: number;
}

/** Drag the edge handle to move only the guide. Apply and save once on release. Double-click resets width. */
export function wireWidthDrag(handle: HTMLElement, panel: HTMLElement, dragOpts: WidthDrag) {
  const { key, edge, clamp, apply } = dragOpts;
  // Read the default variable on the panel where setWidth writes it. Missing values inherit the :root default.
  const cssRoot = dragOpts.cssRoot ?? panel;
  const cssProp = dragOpts.cssProp ?? '--rsplit-width';
  const defaultWidth = dragOpts.defaultWidth ?? DEFAULT_WIDTH;
  const ariaEntry = { handle, panel, key, clamp, cssRoot, cssProp, defaultWidth };
  let drag: {
    startX: number; startWidth: number; width: number; moved: boolean;
    edgeX: number; min: number; max: number; pointerId: number; veil: HTMLElement; guide: HTMLElement;
  } | null = null;
  let frame = 0;
  const label = handle.title || panesText('panes.rightSplit.resize');
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', label);
  wiredSeparators.push(ariaEntry);
  ensureResizeListener();
  observeWorkspace();
  observeWidth(panel);
  syncSeparatorAria(ariaEntry);
  const resizeBy = (delta: number, save: boolean) => {
    const base = readSeparatorValue(panel, key, clamp, cssRoot, cssProp, defaultWidth);
    applyPanelWidth(base + delta, clamp, apply, key, save);
    syncAllWidthSeparators();
  };
  // Apply and save only after movement with commit true. Cancellation or no movement preserves saved width.
  const finish = (commit: boolean) => {
    if (!drag) return;
    const done = drag;
    drag = null;
    cancelAnimationFrame(frame);
    frame = 0;
    document.removeEventListener('keydown', onDragKey, true);
    done.veil.remove();
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.body.classList.remove('lair-width-dragging');
    try { handle.releasePointerCapture(done.pointerId); } catch { /* Already released. */ }
    if (commit && done.moved) {
      apply(done.width);
      persistPanelWidth(key, done.width);
    }
    // Restore or finalize temporary drag ARIA values against actual width.
    syncAllWidthSeparators();
  };
  const onDragKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // Consume Escape solely to cancel dragging without triggering panel closure or other handlers.
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  };
  handle.addEventListener('pointerdown', event => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (drag) finish(false);
    // Measure once at drag start. Avoid layout reads during movement.
    const rect = panel.getBoundingClientRect();
    const { min, max } = panelWidthBounds(clamp);
    // Center the guide on the docked sidebar's right handle midway through the pane gap, offset from the edge by half the gap or zero without a gap.
    const handleRect = handle.getBoundingClientRect();
    const edgeX = edge === 'left' ? rect.left : rect.right + (handleRect.width > 0 ? handleRect.left + handleRect.width / 2 - rect.right : 0);
    const veil = document.createElement('div');
    veil.className = 'lair-width-drag-veil';
    const guide = document.createElement('div');
    guide.className = 'lair-width-guide';
    guide.style.transform = `translateX(${edgeX - 1}px)`;
    veil.appendChild(guide);
    document.body.appendChild(veil);
    drag = { startX: event.clientX, startWidth: rect.width, width: Math.round(rect.width), moved: false, edgeX, min, max, pointerId: event.pointerId, veil, guide };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    // Disable workspace push animations while dragging.
    document.body.classList.add('lair-width-dragging');
    document.addEventListener('keydown', onDragKey, true);
    // Cancel immediately if the pointer vanished before capture to avoid leaving an overlay or cursor.
    try { handle.setPointerCapture(event.pointerId); } catch { finish(false); return; }
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (!drag) return;
    const moved = event.clientX - drag.startX;
    // Skip applying width without horizontal movement so narrow window constraints cannot overwrite saved width.
    if (moved !== 0) drag.moved = true;
    if (!drag.moved) return;
    const raw = drag.startWidth + (edge === 'right' ? moved : -moved);
    drag.width = Math.round(Math.max(drag.min, Math.min(drag.max, raw)));
    // Move the guide once per frame. Apply actual width on release.
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (!drag) return;
      const shift = drag.width - drag.startWidth;
      const x = drag.edgeX + (edge === 'left' ? -shift : shift) - 1;
      drag.guide.style.transform = `translateX(${x}px)`;
      handle.setAttribute('aria-valuenow', String(drag.width));
    });
  });
  handle.addEventListener('pointerup', () => finish(true));
  handle.addEventListener('pointercancel', () => finish(false));
  // Clean up only active drags on capture loss. Chromium sends lostpointercapture with buttons zero before pointerup. Treat that as release and held buttons as cancellation. Ignore the subsequent pointerup.
  handle.addEventListener('lostpointercapture', event => finish(event.buttons === 0));
  handle.addEventListener('dblclick', () => {
    resetPanelWidth(key, apply);
    syncAllWidthSeparators();
  });
  handle.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    // Leave Ctrl, Meta and Alt combinations such as conversation navigation shortcuts unconsumed.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? BIG_STEP : STEP;
    const { min, max } = panelWidthBounds(clamp);
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      resizeBy(edge === 'left' ? step : -step, true);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      resizeBy(edge === 'right' ? step : -step, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyPanelWidth(min, clamp, apply, key, true);
      syncAllWidthSeparators();
    } else if (event.key === 'End') {
      event.preventDefault();
      applyPanelWidth(max, clamp, apply, key, true);
      syncAllWidthSeparators();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      resetPanelWidth(key, apply);
      syncAllWidthSeparators();
    }
  });
}
