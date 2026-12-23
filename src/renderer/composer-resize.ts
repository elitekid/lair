// Create a vertical drag handle in JS along the top edge of #input-area to resize the composer.
// Keep composer.ts auto-growth by default. Manual sizing sets textarea min-height and lets longer text grow beyond it.
// Store one height per device in localStorage for the single composer. Measure the one-line minimum on drag or key start and the layoutBounds maximum to keep 200px for replies and the send row inside #main.
// Adapt right-split.ts wireWidthDrag vertically with pointer capture, one update per rAF, Escape cancellation, keyboard support and double-click to reset.
import { t as appText } from '../shared/i18n/app-actions.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { done, fail, invalid, num, type Handler } from './screen-ai-result.js';

export const COMPOSER_HEIGHT_KEY = 'lair-next.composer.height';
const STEP = 8;
const BIG_STEP = 40;
/** Minimum vertical drag distance in pixels. */
const DRAG_THRESHOLD = 4;
/** Reply height reserved in pixels when setting the maximum. */
const REPLY_MIN = 200;

/** Manual pixel height or null for automatic. Temporarily hold the starting height during drags to prevent automatic overrides. */
export let composerHeightFixed: number | null = null;

interface Bounds { min: number; max: number }
interface Drag { startY: number; startHeight: number; height: number; moved: boolean; prev: number | null; bounds: Bounds; pointerId: number }

let prompt: HTMLTextAreaElement | null = null;
let main: HTMLElement | null = null;
let handle: HTMLElement | null = null;
let onAuto: () => void = () => {};
/** Applied manual textarea height, below composerHeightFixed when clipped by a small window. */
let shown: number | null = null;
/** Reuse the last measured line height on window resize to avoid forced layout. */
let lastMin = 0;
let drag: Drag | null = null;
let dragFrame = 0;
let windowFrame = 0;
let unwirePrevious: (() => void) | null = null;

/** Whether the new conversation screen suspends manual sizing. composerHeightFixed stays null to allow automatic growth. */
let hold = false;
/** Hold the manual height during suspension without changing localStorage. Restore on return to chat. */
let held: number | null = null;

/**
 * On opening the new conversation screen (on), clear manual sizing for auto-growth. Restore the held height on close.
 * The hidden handle on this screen previously left a manual height blocking growth. Call only on screen changes, never per character.
 */
export function holdHandHeight(on: boolean) {
  if (on === hold) return;
  hold = on;
  if (!prompt) return;
  if (on) {
    if (composerHeightFixed === null) return;
    held = composerHeightFixed;
    composerHeightFixed = null;
    shown = null;
    prompt.style.height = '';
    prompt.style.minHeight = '';
    onAuto();
    return;
  }
  if (held === null) { onAuto(); return; }
  composerHeightFixed = held;
  held = null;
  const bounds = boundsNow();
  const target = bounds ? clampTo(composerHeightFixed, bounds) : composerHeightFixed;
  writeHeight(target);
  syncAria(bounds, target);
}

/** Whether manual height exceeds one line and needs multiline display. Used by composer.ts autoResize without remeasuring. */
export function handHeightMulti(): boolean { return shown !== null && lastMin > 0 && shown > lastMin; }

/** Check for dragging so AI screen commands cannot interrupt user input. */
export function composerResizing(): boolean { return drag !== null; }

function readSaved(): number | null {
  try {
    const value = Number.parseInt(localStorage.getItem(COMPOSER_HEIGHT_KEY) || '', 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

/** Measure height:auto with rows=1 and restore within the same operation before paint. Return zero if unavailable. */
function measureMin(): number {
  if (!prompt) return 0;
  const height = prompt.style.height;
  const minHeight = prompt.style.minHeight;
  prompt.style.height = 'auto';
  prompt.style.minHeight = '';
  const value = Math.ceil(prompt.offsetHeight);
  prompt.style.height = height;
  prompt.style.minHeight = minHeight;
  if (value > 0) lastMin = value;
  return value;
}

/**
 * Measured maximum equals textarea height plus reply space beyond 200px plus space below the composer including margins inside #main.
 * Keep the send row inside #main even on the start screen without replies. Call only on drag or key start, AI commands and resize rAF, outside typing and autoResize.
 */
function layoutBounds(min: number): Bounds | null {
  if (!prompt || !main || !min) return null;
  const mainRect = main.getBoundingClientRect();
  if (!mainRect.height) return null;
  const area = prompt.closest<HTMLElement>('#input-area');
  const view = document.getElementById('view-container');
  const textareaHeight = prompt.offsetHeight;
  let slack = 0;
  if (area) {
    const areaRect = area.getBoundingClientRect();
    const areaBottom = areaRect.bottom + (Number.parseFloat(getComputedStyle(area).marginBottom) || 0);
    // Leave unclamped so negative overflow reduces the maximum.
    slack = mainRect.bottom - areaBottom;
    // Add reply height beyond 200px only above the composer. The start screen below is already included.
    if (view && view.getBoundingClientRect().top < areaRect.top) slack += view.clientHeight - REPLY_MIN;
  }
  const max = Math.floor(textareaHeight + slack);
  return { min, max: Math.max(min, max) };
}

function boundsNow(): Bounds | null {
  if (!prompt || !main) return null;
  return layoutBounds(measureMin());
}

const clampTo = (value: number, bounds: Bounds) => Math.round(Math.min(bounds.max, Math.max(bounds.min, value)));

function syncAria(bounds: Bounds | null, now: number) {
  if (!handle) return;
  if (bounds) {
    handle.setAttribute('aria-valuemin', String(bounds.min));
    handle.setAttribute('aria-valuemax', String(bounds.max));
  }
  handle.setAttribute('aria-valuenow', String(Math.round(now)));
}

/** Set textarea min-height manually. Let composer.ts onAuto force height and multiline updates with one layout read. */
function writeHeight(height: number) {
  if (!prompt) return;
  // Manual min-height takes precedence over CSS max-height and can exceed it.
  prompt.style.minHeight = `${height}px`;
  shown = height;
  // onAuto remeasures inline height as max(manual, content) to avoid stale values and alone determines multiline state.
  onAuto();
}

/** Save manual height. Return false on failure. */
function saveHeight(height: number): boolean {
  try { localStorage.setItem(COMPOSER_HEIGHT_KEY, String(height)); return true; } catch { return false; }
}

/** Clear stored manual height. */
function forgetHeight(): void {
  try { localStorage.removeItem(COMPOSER_HEIGHT_KEY); } catch { /* Without storage, auto mode lasts only for this run. */ }
}

/** Clear manual and stored height and return to automatic sizing. */
function backToAuto(save: boolean) {
  if (!prompt) return;
  composerHeightFixed = null;
  shown = null;
  prompt.style.height = '';
  prompt.style.minHeight = '';
  if (save) forgetHeight();
  onAuto();
  syncAria(boundsNow(), prompt.offsetHeight);
}

/** Set manual height clamped to bounds. Return false if saving fails. */
function setFixed(height: number, bounds: Bounds, save: boolean): boolean {
  composerHeightFixed = height;
  writeHeight(height);
  syncAria(bounds, height);
  if (!save) return true;
  return saveHeight(height);
}

export interface ComposerHeightChange { height: number; auto: boolean; clamped: boolean; min: number; max: number }

/** Shared keyboard and AI setter. null restores automatic sizing. Fail with busy during drag, hidden for invisible composer or notSaved. */
export function setComposerHeight(height: number | null): ComposerHeightChange | 'busy' | 'hidden' | 'notSaved' {
  if (drag) return 'busy';
  if (!prompt) return 'hidden';
  if (hold) {
    // On the new conversation screen update only held and stored values, leaving inline height unchanged until holdHandHeight(false) on return.
    if (height === null) {
      held = null;
      forgetHeight();
      return { height: prompt.offsetHeight, auto: true, clamped: false, min: lastMin, max: 0 };
    }
    if (!saveHeight(height)) return 'notSaved';
    held = height;
    return { height, auto: false, clamped: false, min: lastMin, max: height };
  }
  if (height === null) {
    backToAuto(true);
    const bounds = boundsNow();
    return { height: prompt.offsetHeight, auto: true, clamped: false, min: bounds?.min ?? lastMin, max: bounds?.max ?? 0 };
  }
  const bounds = boundsNow();
  if (!bounds) return 'hidden';
  const next = clampTo(height, bounds);
  if (!setFixed(next, bounds, true)) return 'notSaved';
  return { height: next, auto: false, clamped: next !== height, min: bounds.min, max: bounds.max };
}

/** Clamp when shrinking and restore stored height when growing. Once per frame reuse the last line height without remeasuring. */
function fitToWindow() {
  windowFrame = 0;
  if (drag || !main || !prompt) return;
  const bounds = layoutBounds(lastMin || measureMin());
  if (!bounds) return;
  if (composerHeightFixed === null) { syncAria(bounds, prompt.offsetHeight); return; }
  const target = clampTo(composerHeightFixed, bounds);
  if (target !== shown) writeHeight(target);
  // Refresh measured ARIA bounds even if height stays unchanged.
  syncAria(bounds, target);
}

function onWindowResize() {
  if (windowFrame) return;
  windowFrame = requestAnimationFrame(fitToWindow);
}

/**
 * Mount the height handle on #input-area and apply stored height. Disconnect previous wiring first on repeat calls. Return cleanup.
 * autoHeight is composer.ts forceResize for remeasuring after manual height clears.
 */
export function wireComposerResize(textarea: HTMLTextAreaElement, autoHeight: () => void): () => void {
  unwirePrevious?.();
  const area = textarea.closest<HTMLElement>('#input-area');
  if (!area) return () => {};
  prompt = textarea;
  main = document.getElementById('main') ?? area.parentElement;
  onAuto = autoHeight;
  const bar = document.createElement('div');
  handle = bar;
  bar.className = 'composer-resize-handle';
  bar.tabIndex = 0;
  bar.setAttribute('role', 'separator');
  bar.setAttribute('aria-orientation', 'horizontal');
  bar.title = composerText('composer.resizeHandle.title');
  bar.setAttribute('aria-label', composerText('composer.resizeHandle.aria'));
  area.appendChild(bar);

  const finish = (commit: boolean) => {
    if (!drag) return;
    const ended = drag;
    drag = null;
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    document.removeEventListener('keydown', onDragKey, true);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    bar.classList.remove('is-dragging');
    try { bar.releasePointerCapture(ended.pointerId); } catch { /* Already released. */ }
    if (commit && ended.moved) {
      if (!setFixed(ended.height, ended.bounds, true)) toastNotSaved();
      return;
    }
    // Restore pre-drag state on cancellation or no movement. Storage remains unchanged.
    if (ended.prev === null) {
      backToAuto(false);
    } else {
      composerHeightFixed = ended.prev;
      const target = Math.max(ended.bounds.min, Math.min(ended.prev, ended.bounds.max));
      writeHeight(target);
      syncAria(ended.bounds, target);
    }
  };
  const onDragKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // Consume Escape only to cancel dragging.
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  };
  bar.addEventListener('pointerdown', event => {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    if (drag) finish(false);
    // Measure bounds once at start. During movement onAuto reads layout each frame to fit height.
    const bounds = boundsNow();
    if (!bounds) return;
    const startHeight = Math.round(textarea.offsetHeight);
    drag = { startY: event.clientY, startHeight, height: startHeight, moved: false, prev: composerHeightFixed, bounds, pointerId: event.pointerId };
    // Lock manual height during drag against automatic changes from resize notifications or typing.
    composerHeightFixed = startHeight;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
    bar.classList.add('is-dragging');
    document.addEventListener('keydown', onDragKey, true);
    // Cancel immediately if the pointer vanished before capture to avoid leaving the cursor set.
    try { bar.setPointerCapture(event.pointerId); } catch { finish(false); return; }
    event.preventDefault();
  });
  bar.addEventListener('pointermove', event => {
    if (!drag) return;
    const raw = drag.startHeight + (drag.startY - event.clientY);
    const next = clampTo(raw, drag.bounds);
    // Require at least 4px vertical displacement from start to avoid saving clicks or jitter.
    if (!drag.moved && Math.abs(drag.startY - event.clientY) >= DRAG_THRESHOLD) drag.moved = true;
    if (!drag.moved) return;
    drag.height = next;
    if (!dragFrame) dragFrame = requestAnimationFrame(() => {
      dragFrame = 0;
      if (!drag) return;
      writeHeight(drag.height);
      bar.setAttribute('aria-valuenow', String(drag.height));
    });
  });
  bar.addEventListener('pointerup', () => finish(true));
  bar.addEventListener('pointercancel', () => finish(false));
  // As in right-split.ts, Chromium sends lostpointercapture with buttons zero before pointerup. Treat as release, or cancel if still pressed.
  bar.addEventListener('lostpointercapture', event => finish(event.buttons === 0));
  bar.addEventListener('dblclick', () => { if (!drag) backToAuto(true); });
  bar.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || drag) return;
    const step = event.shiftKey ? BIG_STEP : STEP;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      backToAuto(true);
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const bounds = boundsNow();
    if (!bounds) return;
    const base = shown ?? Math.round(textarea.offsetHeight);
    const raw = event.key === 'ArrowUp' ? base + step : event.key === 'ArrowDown' ? base - step : event.key === 'Home' ? bounds.min : bounds.max;
    if (!setFixed(clampTo(raw, bounds), bounds, true)) toastNotSaved();
  });
  // Measure bounds once on first hover or focus to sync ARIA values.
  const refresh = () => { if (!drag) syncAria(boundsNow(), shown ?? textarea.offsetHeight); };
  bar.addEventListener('pointerenter', refresh);
  bar.addEventListener('focus', refresh);
  window.addEventListener('resize', onWindowResize);

  // Clamp stored height to the maximum without overwriting storage so larger windows restore it. If unmeasurable apply as stored and clamp on resize.
  const saved = readSaved();
  if (saved !== null && hold) {
    held = saved;
  } else if (saved !== null) {
    composerHeightFixed = saved;
    const bounds = boundsNow();
    if (bounds) { writeHeight(clampTo(saved, bounds)); syncAria(bounds, shown ?? saved); } else { writeHeight(saved); syncAria(null, saved); }
  }

  const unwire = () => {
    finish(false);
    cancelAnimationFrame(windowFrame);
    windowFrame = 0;
    window.removeEventListener('resize', onWindowResize);
    bar.remove();
    if (handle === bar) { handle = null; prompt = null; main = null; shown = null; composerHeightFixed = null; held = null; onAuto = () => {}; }
    if (unwirePrevious === unwire) unwirePrevious = null;
  };
  unwirePrevious = unwire;
  return unwire;
}

/** Log save failures only to the console since session-only height would otherwise disappear unexpectedly on restart. */
function toastNotSaved() { console.warn('composer height was not saved'); }

/** AI composer-height command (src/shared/screen-ai-commands.ts). Share setComposerHeight with keyboard input and reject during drag. */
export const composerHeight: Handler = async args => {
  const height = num(args, 'height');
  const reset = args.reset;
  if (reset !== undefined && typeof reset !== 'boolean') return invalid('reset');
  if (height === undefined && reset !== true) return fail('failed', appText('appActions.screen.noChange'));
  if (height !== undefined && reset !== undefined) return invalid('reset');
  if (height !== undefined && (!Number.isFinite(height) || !Number.isInteger(height))) return invalid('height');
  if (drag) return fail('failed', appText('appActions.screen.composerHeightDrag'));
  const result = setComposerHeight(height ?? null);
  if (result === 'busy') return fail('failed', appText('appActions.screen.composerHeightDrag'));
  if (result === 'hidden') return fail('failed', appText('appActions.screen.composerHeightHidden'));
  if (result === 'notSaved') return fail('failed', appText('appActions.screen.notSaved'));
  return done({ ...result });
};
