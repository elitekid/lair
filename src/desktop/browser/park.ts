import type { BrowserWindow, WebContentsView } from 'electron';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { withTimeout } from './debugger-timeout';
import { sameZoom, zoomLayout } from './zoom';

const PARK_FALLBACK = { width: 1280, height: 800 };
const PARK_SETTLE_MS = 80;
/** Retry interval and count for rejected emulation cleanup during brief renderer switches. */
const CLEAR_RETRY_MS = 250;
const CLEAR_RETRIES = 2;

/**
 * Tab parking via parkCorner, emulateParked, park and unpark.
 * Accept a structural tab type containing only fields used here.
 */
export interface ParkTab {
  view: WebContentsView;
  parked: boolean;
  shown: boolean;
  covered: boolean;
  lastBounds: Electron.Rectangle | null;
  closed: boolean;
  emulated: boolean;
  emuSize: { width: number; height: number } | null;
  emuRetry: boolean;
  lastSize: { width: number; height: number } | null;
  width: number | null;
  userZoom: number;
  active: number;
  picking: boolean;
  remoteLease: NodeJS.Timeout | null;
}

export interface ParkDeps<T extends ParkTab> {
  /** Window currently hosting the browser tab view. */
  host(tab: T): BrowserWindow;
  setViewVisible(tab: T, visible: boolean): void;
  glowOff(tab: T): void;
  log(line: string): void;
  /** Read the latest layout through a getter because preview-browser reassigns it. */
  lastPlaceholder(): { width: number; height: number } | null;
  /** Resolve suspension lazily because the suspender is created later. */
  requestSuspend(): void;
}

export function createPark<T extends ParkTab>(deps: ParkDeps<T>) {
  const { host, setViewVisible, glowOff, log, lastPlaceholder, requestSuspend } = deps;

  // Never-shown tabs remain hidden at 0x0 despite resizing, blocking captures and clicks. Show 1x1 at the bottom right of host() and emulate page size.

  /** In-flight parking emulation. Chain subsequent park calls for this tab to the same work. */
  const parking = new WeakMap<T, Promise<void>>();

  /** Overlap the window by one pixel for macOS size and capture updates. Use 1x1 when parked and actual view size when obscured. */
  function setCornerBounds(tab: T, size: { width: number; height: number }): void {
    const target = host(tab);
    if (target.isDestroyed()) return;
    const [width, height] = target.getContentSize();
    tab.view.setBounds({
      x: Math.max(0, (width ?? 1) - 1),
      y: Math.max(0, (height ?? 1) - 1),
      width: size.width,
      height: size.height,
    });
  }

  function parkCorner(tab: T): void {
    glowOff(tab);
    setCornerBounds(tab, { width: 1, height: 1 });
  }

  /** Reposition before new layout arrives to keep obscured views hidden during window enlargement. */
  function reparkAll(tabs: Iterable<T>): void {
    for (const tab of tabs) {
      if (tab.closed) continue;
      if (tab.parked) parkCorner(tab);
      else if (tab.shown && tab.covered) setCornerBounds(tab, tab.view.getBounds());
    }
  }

  /** Vary only position for occlusion. Apply the same selected width and manual zoom calculations. */
  function applyLayout(tab: T): void {
    const box = tab.lastBounds;
    const contents = tab.view.webContents;
    if (!box || !tab.shown || tab.closed || contents.isDestroyed()) return;
    const layout = zoomLayout(box.width, box.height, tab.width, tab.userZoom);
    const was = tab.view.getBounds();
    if (tab.covered) setCornerBounds(tab, { width: layout.viewWidth, height: box.height });
    else tab.view.setBounds({ x: box.x + layout.offset, y: box.y, width: layout.viewWidth, height: box.height });
    const zoomed = !sameZoom(contents.getZoomFactor(), layout.factor);
    if (zoomed) contents.setZoomFactor(layout.factor);
    if (zoomed || was.width !== layout.viewWidth || was.height !== box.height) glowOff(tab);
  }

  /**
   * Clear emulation and restore layout and zoom. Use the same CDP session to order cleanup after emulation that might apply late following timeout.
   * During cross-site renderer swaps, clearing can fail with 'No target available' and leave emulation on the new renderer.
   * Retry up to twice after CLEAR_RETRY_MS only while visible without renewed emulation. Timers expire automatically and skip closed tabs.
   */
  function clearEmulation(tab: T, tries = 0): void {
    tab.emulated = false;
    tab.emuSize = null;
    tab.emuRetry = false;
    const contents = tab.view.webContents;
    if (!contents.isDestroyed()) {
      contents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {
        if (tries >= CLEAR_RETRIES || contents.isDestroyed()) return;
        // Cancel the timer on webContents destruction and remove the destruction listener when it fires.
        const cancel = (): void => clearTimeout(timer);
        const timer = setTimeout(() => {
          contents.removeListener('destroyed', cancel);
          if (tab.shown && !tab.closed && !tab.emulated && !contents.isDestroyed()) clearEmulation(tab, tries + 1);
        }, CLEAR_RETRY_MS);
        contents.once('destroyed', cancel);
      });
    }
    applyLayout(tab);
  }
  /** Emulate parked page size. Set emuRetry on failure for the next park. Skip or clear emulation if the real view appears while waiting. */
  async function emulateParked(tab: T): Promise<void> {
    // Skip emulation if the actual view appeared or parking ended during the wait.
    if (!tab.parked || tab.shown || tab.closed || tab.view.webContents.isDestroyed()) return;
    // Preserve the first chosen size for never-shown tabs across parking cycles and layout changes.
    const size = tab.lastSize ?? (tab.lastSize = lastPlaceholder() ?? PARK_FALLBACK);
    const css = zoomLayout(size.width, size.height, tab.width, tab.userZoom).css;
    try {
      // In the corner emulate the CSS size from selected width and manual zoom directly. Hidden captures and crops use this size.
      if (tab.view.webContents.getZoomFactor() !== 1) tab.view.webContents.setZoomFactor(1);
      await withTimeout(tab.view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width: css.width, height: css.height, deviceScaleFactor: 0, mobile: false }), RT.labelPageMetrics);
      // If the real view appeared while awaiting the reply, clear emulation and restore layout and zoom.
      if (tab.shown) { clearEmulation(tab); return; }
      tab.emulated = true;
      tab.emuSize = css;
      tab.emuRetry = false;
      glowOff(tab);
    } catch (error) {
      // Clear visible tabs because timed-out emulation may still take effect later.
      if (tab.shown) { clearEmulation(tab); return; }
      if (!tab.emuRetry) log(`미리보기 탭 주차 중 크기 흉내 실패 · ${(error as Error)?.message ?? error}`);
      tab.emuRetry = true;
    }
  }
  // Renderers created or replaced across sites while the window is obscured, minimized or hidden start hidden.
  // Parking may leave mouseMoved waiting for the first frame. A visible capture wakes the renderer.
  // Capture after every park because process changes restore hidden state. Discard images and ignore rejection.
  // Keep only one pending capture per tab. Minimized windows can delay completion until restoration,
  // adding 5 seconds per agent call if awaited in full. Wake begins on invocation and persists while pending.
  // New renderers also start visible during this time. Keep pending captures across timeouts and skip waiting if already awake.
  // Wait up to PARK_SETTLE_MS only for new captures to avoid accumulating waits on one promise.
  const waking = new WeakMap<T, Promise<void>>();
  async function wakeParked(tab: T): Promise<void> {
    if (tab.shown || tab.closed || tab.view.webContents.isDestroyed() || waking.has(tab)) return;
    const started: Promise<void> = (async (): Promise<void> => {
      try {
        await tab.view.webContents.capturePage(undefined, { stayHidden: false, stayAwake: false });
      } catch {
        // Even rejected captures can wake obscured or minimized windows.
      }
    })().finally(() => { if (waking.get(tab) === started) waking.delete(tab); });
    waking.set(tab, started);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([started, new Promise<void>(done => { timer = setTimeout(done, PARK_SETTLE_MS); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** Park off-layout tabs in the corner using the last visible size, last layout or 1280x800 in that order. */
  async function park(tab: T): Promise<void> {
    const target = host(tab);
    if (tab.shown || tab.closed || target.isDestroyed()) return;
    if (tab.parked) {
      // Wait for pending emulation started during moveViews.
      const working = parking.get(tab);
      if (working) { await working; return; }
      // Retry emulation if the previous park failed.
      if (tab.emuRetry) { await emulateParked(tab); await new Promise<void>(done => setTimeout(done, PARK_SETTLE_MS)); }
      await wakeParked(tab);
      return;
    }
    tab.parked = true;
    const work = (async (): Promise<void> => {
      target.contentView.addChildView(tab.view);
      parkCorner(tab);
      setViewVisible(tab, true);
      await emulateParked(tab);
      if (tab.emuRetry) {
        await new Promise<void>(done => setTimeout(done, PARK_SETTLE_MS));
        await emulateParked(tab);
      }
      await wakeParked(tab);
      await new Promise<void>(done => setTimeout(done, PARK_SETTLE_MS));
    })();
    parking.set(tab, work);
    try { await work; } finally { if (parking.get(tab) === work) parking.delete(tab); }
  }
  /** Unpark and hide unless commands or picking are active. Keep emulation until the actual view returns. */
  function unpark(tab: T): void {
    if (!tab.parked || tab.closed || tab.active > 0 || tab.picking || tab.remoteLease) return;
    tab.parked = false;
    if (!tab.shown) setViewVisible(tab, false);
    requestSuspend();
  }

  return { parking, parkCorner, reparkAll, applyLayout, park, unpark, clearEmulation };
}
