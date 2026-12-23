// Order native page view moves to prevent tearing.
// The desktop applies setBounds immediately, but the DOM appears one or two frames later. Moving outside the old viewport too early
// covers the conversation and input for a frame in expanded mode on Linux. Send contained bounds immediately. For expansion, shrink to the intersection first,
// then send the new bounds after one DOM frame. On Windows, replace the view with a screenshot and hide it before clearing the panel for a separate window.
import type { PreviewBounds } from '../shared/contracts.js';
import { VIEW_INSET } from './browser-cover.js';

/** The desktop uses the extra covered field solely as an overlap flag. */
type Placement = PreviewBounds & { covered?: boolean };
type Show = (tabId: string | null, bounds?: PreviewBounds, gen?: number) => void;
type Rect = PreviewBounds;

/** Last bounds sent to the desktop, where the view actually sits. Null means we sent a hide request. */
let applied: { tabId: string; gen: number | undefined; bounds: Placement } | null = null;
let pending: { win: Window; frame: number; run: () => void } | null = null;
/** True while leaveStage hides the view. Drop show requests from sync to prevent the view reappearing over an empty panel. */
let leaving = false;
/** Latest relayout sequence. Finishing an earlier relayout must never clear the image size pinned by a later one. */
let relayouts = 0;

function cancelPending(): void {
  if (pending) { try { pending.win.cancelAnimationFrame(pending.frame); } catch { /* Window closed. */ } }
  pending = null;
}

/** Cancel deferred placement when releasing the rendering window to avoid retaining a closed window. */
export function cancelPlacement(): void { cancelPending(); }

function inside(inner: Rect, outer: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function overlap(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width >= 1 && height >= 1 ? { x, y, width, height } : null;
}

function send(show: Show, tabId: string | null, bounds: Placement | undefined, gen: number | undefined): void {
  applied = tabId && bounds ? { tabId, gen, bounds } : null;
  show(tabId, bounds, gen);
}

/** Run once on win's next frame after this paint. Replace only the callback on a pending frame so continuous expansion cannot postpone it indefinitely. */
function afterPaint(win: Window, run: () => void): void {
  if (pending?.win === win) { pending.run = run; return; }
  cancelPending();
  const entry = { win, frame: 0, run };
  entry.frame = win.requestAnimationFrame(() => { if (pending === entry) { pending = null; entry.run(); } });
  pending = entry;
}

/**
 * Place the view at bounds or hide it for a null tabId. Wait for DOM paint only for expansion beyond current bounds within the same tab and generation.
 * Send covered placements immediately since the view sits in a corner. An intermediate hide would end selection and cancel the screenshot request.
 */
export function placeView(win: Window, show: Show, tabId: string | null, bounds: Placement | undefined, gen: number | undefined): void {
  if (leaving && tabId) return;
  const was = applied;
  if (!tabId || !bounds || !was || was.tabId !== tabId || was.gen !== gen || bounds.covered || was.bounds.covered || inside(bounds, was.bounds)) {
    cancelPending();
    send(show, tabId, bounds, gen);
    return;
  }
  const common = overlap(bounds, was.bounds);
  if (!common) send(show, null, undefined, gen);
  else if (!inside(was.bounds, common)) send(show, tabId, { ...common, covered: bounds.covered }, gen);
  afterPaint(win, () => send(show, tabId, bounds, gen));
}

/**
 * Before clearing the panel DOM, replace the visible view with a screenshot, let it paint, hide the view and wait a frame for the hide to take effect.
 * Preserve sent to prevent showing the view again at the same bounds. The caller clears sent after emptying the panel.
 * If given the viewport box pin, fix the screenshot at the original view position. The caller must unpin it.
 */
export async function leaveStage(win: Window, stage: HTMLElement, show: Show, cover: (tabId: string, gen?: number) => Promise<string | null>, pin?: Rect | null): Promise<void> {
  cancelPending();
  const was = applied;
  if (!was) return;
  leaving = true;
  try {
    // Covered views already have a screenshot. Capturing restoring tabs or hidden windows may stall indefinitely, so wait briefly and then hide without an image.
    const url = was.bounds.covered ? null : await within(win, COVER_WAIT_MS, cover(was.tabId, was.gen).catch(() => null));
    // Wait two frames before hiding. Hiding before the screenshot appears leaves a blank frame on Linux.
    if (url && stage.isConnected) {
      if (pin) pinPicture(stage, pin);
      stage.style.backgroundImage = `url("${url}")`;
      await frame(win);
      await frame(win);
    }
    if (applied) send(show, null, undefined, applied.gen);
    await frame(win);
    await frame(win);
  } finally {
    leaving = false;
  }
}

/**
 * In expanded mode on Linux, even deferred placement can trail the new layout by a frame and leave a blank strip beside the old bounds.
 * Replace the visible view with a screenshot and hide it, apply change, then call reshow after one frame of the new layout.
 * The sync triggered by reshow clears the image. Restore it in the same frame and remove it two frames after the view appears unless another image has replaced it.
 */
export async function relayout(win: Window, stage: HTMLElement, show: Show, cover: (tabId: string, gen?: number) => Promise<string | null>, change: () => void, reshow: () => void): Promise<void> {
  const tabId = applied?.tabId;
  const turn = ++relayouts;
  // The default centered contain layout shrinks or offsets the old image on Linux, leaving it off-center on entry or a gap above on exit.
  // Pin the original capture during the transition to resemble window resizing, then restore it. Measure the viewport box since bounds uses desktop coordinates.
  const box = applied && !applied.bounds.covered ? stage.getBoundingClientRect() : null;
  const pin = box && box.width > VIEW_INSET * 2 && box.height > VIEW_INSET * 2 ? box : null;
  try {
    await leaveStage(win, stage, show, cover, pin);
    const css = stage.style.backgroundImage;
    // Drop show requests through the frame before the new layout paints so sync cannot move the view prematurely on Linux.
    // Always call reshow, even if change throws, to avoid leaving the view hidden.
    leaving = true;
    try {
      change();
      await frame(win);
    } finally {
      leaving = false;
      reshow();
    }
    await frame(win);
    // Never restore the old screenshot after switching tabs.
    if (!css || !applied || applied.tabId !== tabId || applied.bounds.covered || !stage.isConnected) return;
    if (!stage.style.backgroundImage) stage.style.backgroundImage = css;
    await frame(win);
    await frame(win);
    if (stage.style.backgroundImage === css) stage.style.backgroundImage = '';
  } finally {
    if (turn === relayouts) {
      stage.style.backgroundSize = '';
      stage.style.backgroundPosition = '';
    }
  }
}

/** Keep the captured view at its original size and position inside VIEW_INSET. Stretching it across the viewport causes a 3px jump. */
function pinPicture(stage: HTMLElement, box: Rect): void {
  stage.style.backgroundSize = `${box.width - VIEW_INSET * 2}px ${box.height - VIEW_INSET * 2}px`;
  stage.style.backgroundPosition = `${VIEW_INSET}px ${VIEW_INSET}px`;
}

const COVER_WAIT_MS = 200;
const FRAME_WAIT_MS = 100;

/** Wait for the next frame with a short timeout since rAF can stop in obscured or minimized windows. Whichever fires first cancels the other. */
function frame(win: Window): Promise<void> {
  return new Promise<void>(resolve => {
    const done = () => { win.cancelAnimationFrame(raf); win.clearTimeout(timer); resolve(); };
    const raf = win.requestAnimationFrame(done);
    const timer = win.setTimeout(done, FRAME_WAIT_MS);
  });
}

/** Wait at most ms for work, returning null on timeout. Clear the timer on completion. */
function within<T>(win: Window, ms: number, work: Promise<T | null>): Promise<T | null> {
  return new Promise<T | null>(resolve => {
    const timer = win.setTimeout(() => resolve(null), ms);
    void work.then(value => { win.clearTimeout(timer); resolve(value); });
  });
}