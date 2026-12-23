// Renderer app zoom state, availability, Ctrl+wheel and status bar popover contents.
// The status bar imports this module. Report changes via the callback passed to start to avoid reverse imports.
// Ignore trackpad pinches reporting ctrlKey without a physical key to preserve normal scrolling.
import { menuCommandIds } from '../shared/commands.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { UI_ZOOM_STEPS } from '../shared/ui-zoom.js';
import { keyOf, MAC_KEYS } from './keys.js';
import { escapeHtml } from './util.js';
import { isWebClient } from './web-notify.js';

/** Exclude image modals, remote screens, remote browser images and terminal content. Their handlers wait for input readiness before preventDefault. */
const WHEEL_EXCLUDED = '.image-viewer, .lair-screen-stage, .browser-relay-image, .xterm';
/** Initial pixel wheel accumulation threshold per trackpad step. Verify with real input. */
const PIXELS_PER_STEP = 50;
const WHEEL_IDLE_MS = 250;
const EPSILON = 1e-6;

let factor: number | null = null;
let usable = false;

/** Current zoom (1 = 100%). Hide the control while unknown or after failed lookup (null). */
export const uiZoomFactor = (): number | null => factor;
export const uiZoomPercent = (): number | null => factor === null ? null : Math.round(factor * 100);
/** Determine availability once at startup. Exclude web, missing bridges and modes without menu zoom. */
export const uiZoomUsable = (): boolean => usable;
/** Percentage steps for AI UI settings queries and commands. */
export const uiZoomPercents = (): number[] => UI_ZOOM_STEPS.map(step => Math.round(step * 100));

const sameFactor = (a: number, b: number): boolean => Math.abs(a - b) < EPSILON;
/** Whether cached zoom is at either limit. False if unknown. */
export const uiZoomAtMin = (): boolean => factor !== null && factor <= UI_ZOOM_STEPS[0] + EPSILON;
export const uiZoomAtMax = (): boolean => factor !== null && factor >= UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1] - EPSILON;
/** Step factor matching the percentage or undefined. */
export function uiZoomStepOf(percent: number): number | undefined {
  return UI_ZOOM_STEPS.find(step => Math.round(step * 100) === percent);
}

// ---------------------------------------------------------------------------
// Each Ctrl+wheel step uses the same main process runMenuCommand as the minus and plus buttons.
// ---------------------------------------------------------------------------
let wheelPixels = 0;
let wheelDirection = 0;
let wheelAt = 0;
/** Track the requested app step until notified. Continue from it and clear on matching notification or modifier release. */
let pendingFactor: number | null = null;

function stepOnce(direction: 1 | -1, inBrowserPanel: boolean): void {
  // Over the browser panel use menu zoom. Main prioritizes a visible tab when the panel is active, page focused or pointer over the page.
  if (inBrowserPanel) { window.lair.runMenuCommand(direction > 0 ? 'zoom-in' : 'zoom-out'); return; }
  // Elsewhere including chat step only app zoom regardless of panel activity. Skip IPC beyond limits.
  const current = pendingFactor ?? factor;
  if (current === null) return;
  const next = direction > 0 ? UI_ZOOM_STEPS.find(step => step > current + EPSILON) : [...UI_ZOOM_STEPS].reverse().find(step => step < current - EPSILON);
  if (next === undefined) return;
  // Remember sent steps to avoid duplicates before notifications. Use notified factor for display and wheel calculations.
  pendingFactor = next;
  window.lair.uiZoom?.set(next);
}

const modifierHeld = (event: { ctrlKey: boolean; metaKey: boolean }): boolean => event.ctrlKey || (MAC_KEYS && event.metaKey);

function onWheel(event: WheelEvent): void {
  // Ordinary wheel events exit at the modifier check.
  if (!modifierHeld(event)) return;
  // Separate window elements fail instanceof Element across realms. Check for closest instead.
  const target = event.target as { closest?: (selector: string) => Element | null } | null;
  if (typeof target?.closest === 'function' && target.closest(WHEEL_EXCLUDED)) { wheelPixels = 0; return; }
  if (event.defaultPrevented) return;
  if (event.deltaY === 0) return;
  event.preventDefault();
  const direction = event.deltaY < 0 ? 1 : -1;
  if (direction !== wheelDirection || event.timeStamp - wheelAt > WHEEL_IDLE_MS) wheelPixels = 0;
  wheelDirection = direction;
  wheelAt = event.timeStamp;
  // Undo zoom scaling of wheel deltas. Treat line or page units or at least one full step as a mouse notch.
  // Separate browser windows use factor 1 without app zoom. Cmd+wheel anywhere including address and toolbar zooms the tab.
  const inAux = event.view !== null && event.view !== window;
  const size = Math.abs(event.deltaY) * (inAux ? 1 : factor ?? 1);
  const inBrowserPanel = inAux || (typeof target?.closest === 'function' && target.closest('#browser-panel, .browser-panel') !== null);
  if (event.deltaMode !== 0 || size >= PIXELS_PER_STEP) { wheelPixels = 0; stepOnce(direction, inBrowserPanel); return; }
  wheelPixels += size;
  if (wheelPixels < PIXELS_PER_STEP) return;
  wheelPixels -= PIXELS_PER_STEP;
  stepOnce(direction, inBrowserPanel);
}

// Attach the nonpassive wheel handler only while modifiers are down to preserve ordinary scrolling.
const armedWindows = new Set<Window>();
function armWheel(target: Window = window): void {
  if (armedWindows.has(target)) return;
  armedWindows.add(target);
  target.addEventListener('wheel', onWheel, { passive: false });
}
/** With only supplied remove handlers just from that window to protect main window scrolling. Otherwise remove all. */
function disarmWheel(only?: Window): void {
  if (armedWindows.size === 0) return;
  for (const target of armedWindows) {
    if (only && target !== only) continue;
    try { target.removeEventListener('wheel', onWheel); } catch { /* Window closed. */ }
    armedWindows.delete(target);
  }
  if (armedWindows.size > 0) return;
  wheelPixels = 0;
  wheelDirection = 0;
  pendingFactor = null;
}
const onModifierDown = (event: KeyboardEvent): void => { if (modifierHeld(event)) armWheel(); };
/** Attach Ctrl/Cmd+wheel to separate browser documents since main window listeners miss their events. Return cleanup. */
export function watchAuxWheel(win: Window): () => void {
  const down = (event: KeyboardEvent): void => { if (modifierHeld(event)) armWheel(win); };
  const up = (event: KeyboardEvent): void => { if (!modifierHeld(event)) disarmWheel(win); };
  const sync = (event: PointerEvent): void => { if (modifierHeld(event)) armWheel(win); else disarmWheel(win); };
  const blur = (): void => disarmWheel(win);
  win.addEventListener('keydown', down, { capture: true, passive: true });
  win.addEventListener('keyup', up, { capture: true, passive: true });
  win.addEventListener('pointerover', sync, { capture: true, passive: true });
  win.addEventListener('pointerdown', sync, { capture: true, passive: true });
  win.addEventListener('blur', blur, { passive: true });
  return () => {
    for (const [name, fn, opt] of [['keydown', down, true], ['keyup', up, true], ['pointerover', sync, true], ['pointerdown', sync, true], ['blur', blur, false]] as const) {
      try { win.removeEventListener(name, fn as EventListener, opt); } catch { /* Window closed. */ }
    }
    disarmWheel(win);
  };
}
const onModifierUp = (event: KeyboardEvent): void => { if (!modifierHeld(event)) disarmWheel(); };
const onVisibility = (): void => { if (document.visibilityState === 'hidden') disarmWheel(); };
// Returning with modifiers held skips keydown. Sync from pointer entry or press and avoid frequent pointermove events.
const onPointerSync = (event: PointerEvent): void => { if (modifierHeld(event)) armWheel(); else disarmWheel(); };

/**
 * Subscribe before initial lookup. Discard results after notifications during lookup or after disposal. Leave failures unknown.
 * Skip unsupported windows. Call rerender on zoom changes to update the status bar. Return full cleanup.
 */
export function startUiZoom(rerender: () => void): () => void {
  const bridge = window.lair?.uiZoom;
  usable = Boolean(bridge) && !isWebClient() && menuCommandIds(window.lair.remote.mode).has('zoom-in');
  if (!bridge || !usable) { usable = false; return () => undefined; }
  let stopped = false;
  let heard = false;
  // app.css divides Mac window control clearance --tb-left by this zoom value.
  const setFactor = (value: number): void => {
    factor = value;
    document.documentElement.style.setProperty('--ui-zoom', String(value));
    rerender();
  };
  const off = bridge.onChange(next => {
    if (stopped) return;
    heard = true;
    if (pendingFactor !== null && sameFactor(next, pendingFactor)) pendingFactor = null;
    if (next === factor) return;
    setFactor(next);
  });
  void bridge.get().then(value => {
    if (stopped || heard || typeof value !== 'number' || !Number.isFinite(value) || value === factor) return;
    setFactor(value);
  }, () => undefined);
  const onMainBlur = (): void => disarmWheel(window);
  window.addEventListener('keydown', onModifierDown, { capture: true, passive: true });
  window.addEventListener('keyup', onModifierUp, { capture: true, passive: true });
  window.addEventListener('blur', onMainBlur, { passive: true });
  document.addEventListener('visibilitychange', onVisibility, { passive: true });
  window.addEventListener('pointerover', onPointerSync, { capture: true, passive: true });
  window.addEventListener('pointerdown', onPointerSync, { capture: true, passive: true });
  return () => {
    stopped = true;
    off();
    window.removeEventListener('keydown', onModifierDown, { capture: true });
    window.removeEventListener('keyup', onModifierUp, { capture: true });
    window.removeEventListener('blur', onMainBlur);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pointerover', onPointerSync, { capture: true });
    window.removeEventListener('pointerdown', onPointerSync, { capture: true });
    disarmWheel();
    factor = null;
    usable = false;
  };
}

// ---------------------------------------------------------------------------
// Popover with minus, current percentage, plus, 13 steps, wheel guidance and reset.
// ---------------------------------------------------------------------------
export function zoomPopHtml(): string {
  const now = factor ?? 1;
  const atMin = uiZoomAtMin();
  const atMax = uiZoomAtMax();
  const out = escapeHtml(panesText('panes.zoom.out'));
  const zoomIn = escapeHtml(panesText('panes.zoom.in'));
  // Use a dropdown for 13 choices. Show intermediate wheel values in a placeholder option at the top.
  const onStep = UI_ZOOM_STEPS.some(step => sameFactor(step, now));
  const steps = (onStep ? '' : `<option value="" selected disabled hidden>${Math.round(now * 100)}%</option>`) + UI_ZOOM_STEPS.map(step => {
    const percent = Math.round(step * 100);
    return `<option value="${percent}"${sameFactor(step, now) ? ' selected' : ''}>${percent}%</option>`;
  }).join('');
  const wheel = escapeHtml(panesText(MAC_KEYS ? 'panes.zoom.wheelMac' : 'panes.zoom.wheel'));
  const key = keyOf('zoom-reset');
  return `<p class="status-pop-title">${escapeHtml(panesText('panes.zoom.title'))}</p>`
    + `<div class="status-zoom-now"><button type="button" class="se-opt status-zoom-btn" data-act="zoom-out" aria-label="${out}" title="${out}"${atMin ? ' disabled' : ''}>−</button>`
    + `<span class="status-zoom-pct">${Math.round(now * 100)}%</span>`
    + `<button type="button" class="se-opt status-zoom-btn" data-act="zoom-in" aria-label="${zoomIn}" title="${zoomIn}"${atMax ? ' disabled' : ''}>+</button></div>`
    + `<div class="status-zoom-steps skills-model-select-wrap"><select class="skills-model-select status-zoom-select" data-act="zoom-step" aria-label="${escapeHtml(panesText('panes.zoom.steps'))}">${steps}</select></div>`
    + `<div class="status-zoom-foot"><span class="status-zoom-hint">${wheel}</span>`
    + `<span class="status-zoom-reset"><button type="button" class="se-opt" data-act="zoom-reset">${escapeHtml(commandsText('commands.zoom-reset'))}</button>${key ? `<span class="status-zoom-key">${escapeHtml(key)}</span>` : ''}</span></div>`;
}

/** Handle owned popover button clicks and return true. Minus, plus and reset dispatch commands. */
export function zoomPopClick(target: HTMLElement): boolean {
  const act = target.closest<HTMLElement>('[data-act^="zoom-"]')?.dataset.act;
  if (act !== 'zoom-in' && act !== 'zoom-out' && act !== 'zoom-reset') return false;
  window.lair.runMenuCommand(act);
  return true;
}

/** Set zoom and return true for changes to this module's step dropdown. */
export function zoomPopChange(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLSelectElement) || !target.classList.contains('status-zoom-select')) return false;
  const step = uiZoomStepOf(Number(target.value));
  if (step !== undefined) window.lair.uiZoom?.set(step);
  return true;
}
