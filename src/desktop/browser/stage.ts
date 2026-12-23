import { app, BaseWindow } from 'electron';

/**
 * Views attached to minimized or hidden Lair windows stop compositing, causing capture timeouts.
 * Temporarily move them to a transparent, inactive offscreen window during capture.
 * Remote viewing captures repeatedly. Keep the view until 3 s of inactivity or return it immediately when the original window reappears.
 * Restore the original stacking order unless the tab closed or moved to another window.
 * The helper passes mouse events through, avoids focus (showInactive, focusable false) and closes when empty.
 * Return 'hidden' if the helper would be visible to the user.
 * Showing a window unhides a hidden macOS app. Linux Wayland lacks reliable positioning, opacity and inactive display.
 */

/** Tab view to capture (CaptureTab.view in capture.ts). */
export type StageView = Electron.View & { webContents: Electron.WebContents };

/** order shares the initial child order across views from one window. until is the idle return deadline. */
interface Borrowed { host: BaseWindow; order: Electron.View[]; users: number; until: number; gone: () => boolean; onBack: () => void }

/** Idle delay before returning a view after capture. */
const STAGE_IDLE_MS = 3000;
let stage: BaseWindow | null = null;
let idleTimer: NodeJS.Timeout | null = null;
const borrowed = new Map<StageView, Borrowed>();

const wayland = process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY);

/**
 * Helper opacity. X11 (Mutter) skips rendering fully transparent windows, stalling every other Page.captureScreenshot.
 * At 0.01 capture completes reliably and offscreen placement hides the window. task-lease.ts uses the same value.
 */
export const STAGE_OPACITY = process.platform === 'linux' ? 0.01 : 0;

function hostOf(view: StageView): BaseWindow | undefined {
  return BaseWindow.getAllWindows().find(win => !win.isDestroyed() && win !== stage && win.contentView.children.includes(view));
}

function openStage(width: number, height: number): BaseWindow {
  if (stage && !stage.isDestroyed()) {
    const now = stage.getContentBounds();
    if (now.width < width || now.height < height) stage.setContentSize(Math.max(now.width, width), Math.max(now.height, height));
    return stage;
  }
  // Also set opacity because macOS moves offscreen windows back onscreen.
  stage = new BaseWindow({ show: false, frame: false, focusable: false, skipTaskbar: true, hasShadow: false, resizable: false, x: -32000, y: -32000, width, height, useContentSize: true });
  stage.setOpacity(STAGE_OPACITY);
  stage.setIgnoreMouseEvents(true);
  stage.showInactive();
  return stage;
}

function closeStage(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const win = stage;
  stage = null;
  if (win && !win.isDestroyed()) win.destroy();
}

/** Restore the original stacking position even during capture. Capture continues there once the original window reappears. */
function giveBack(view: StageView): void {
  const entry = borrowed.get(view);
  if (!entry) return;
  borrowed.delete(view);
  if (!entry.host.isDestroyed()) {
    entry.host.off('restore', entry.onBack);
    entry.host.off('show', entry.onBack);
  }
  const stillHere = !!stage && !stage.isDestroyed() && stage.contentView.children.includes(view);
  if (stillHere) {
    const bounds = view.getBounds();
    stage!.contentView.removeChildView(view);
    if (!entry.gone() && !entry.host.isDestroyed() && !view.webContents.isDestroyed()) {
      const mine = entry.order.indexOf(view);
      const now = entry.host.contentView.children;
      const above = now.findIndex(child => entry.order.indexOf(child) > mine);
      entry.host.contentView.addChildView(view, above < 0 ? now.length : above);
      view.setBounds(bounds);
    }
  }
  if (borrowed.size === 0) closeStage();
}

/** Use one timer for the earliest idle deadline so repeated captures of other tabs cannot delay returns. */
function scheduleIdle(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  let next = Infinity;
  for (const entry of borrowed.values()) if (entry.users === 0) next = Math.min(next, entry.until);
  if (next === Infinity) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    const now = Date.now();
    for (const [view, entry] of [...borrowed]) if (entry.users === 0 && entry.until <= now) giveBack(view);
    scheduleIdle();
  }, Math.max(0, next - Date.now()));
  idleTimer.unref?.();
}

/** Return 'ok' for direct capture or a missing window, 'stage' for helper capture and 'hidden' if the helper would be visible. */
function hostState(view: StageView): 'ok' | 'stage' | 'hidden' {
  if (process.platform === 'darwin' && app.isHidden()) return 'hidden';
  if (borrowed.has(view)) {
    if (stage && !stage.isDestroyed() && stage.contentView.children.includes(view)) return 'stage';
    giveBack(view); // The view moved. Drop stale staging state and check its current window.
  }
  const host = hostOf(view);
  if (!host) return 'ok';
  // Avoid isVisible on macOS because it returns false for occluded windows too.
  const away = process.platform === 'darwin' ? host.isMinimized() : host.isMinimized() || !host.isVisible();
  if (!away) return 'ok';
  return wayland ? 'hidden' : 'stage';
}

/**
 * Stage views from minimized or hidden windows during work. Otherwise run directly. Throw the onHidden error for 'hidden'.
 * gone indicates a closed tab that must never be reattached.
 */
export async function onStage<R>(view: StageView, gone: () => boolean, onHidden: () => Error, work: () => Promise<R>): Promise<R> {
  const state = hostState(view);
  if (state === 'hidden') throw onHidden();
  if (state === 'ok') return await work();
  let entry = borrowed.get(view);
  if (!entry) {
    const host = hostOf(view);
    if (!host) return await work();
    const content = host.getContentBounds();
    const win = openStage(Math.max(1, content.width), Math.max(1, content.height));
    const onBack = () => giveBack(view);
    const sibling = [...borrowed.values()].find(other => other.host === host);
    entry = { host, order: sibling ? sibling.order : [...host.contentView.children], users: 0, until: 0, gone, onBack };
    borrowed.set(view, entry);
    host.on('restore', onBack);
    host.on('show', onBack);
    try {
      const bounds = view.getBounds();
      win.contentView.addChildView(view);
      view.setBounds(bounds);
    } catch (error) { giveBack(view); throw error; }
  }
  entry.users++;
  try {
    return await work();
  } finally {
    entry.users--;
    if (borrowed.get(view) === entry && entry.users === 0) { entry.until = Date.now() + STAGE_IDLE_MS; scheduleIdle(); }
  }
}
