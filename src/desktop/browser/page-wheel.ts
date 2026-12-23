/**
 * Ctrl/Cmd wheel and trackpad pinch zoom.
 * One script handles macOS Cmd or Ctrl wheel and trackpad pinch, Windows Ctrl wheel and precision touchpad pinch,
 * and Linux Ctrl wheel and touchpad pinch. Chromium delivers pinch as wheel with ctrlKey=true.
 * On debugger attach, register a wheel listener per document and expose __lairWheel only in the isolated 'lair-wheel' world.
 * Like login-capture.ts, keep the binding inaccessible to the page main world. No polling or timers.
 * Capture Cmd wheel (metaKey) and report only direction ('1' or '-1') at one step per 100 ms.
 * Handle Ctrl wheel and pinch (ctrlKey) during bubbling. Respect page preventDefault calls such as those from maps.
 * Otherwise preventDefault to avoid duplicate Chromium zoom-changed and send 'd' plus accumulated deltaY at a threshold of 10.
 * Chromium divides WheelEvent deltaY by page zoom, so the main process handles accumulation and step detection.
 * Multiply by tab zoom and step at absolute totals of 50 or more so one wheel notch gives one step at any zoom.
 * Check each page event for a 400 ms pause or direction change. Prefix the first batch after reset with 'n' and subsequent batches with 'd'.
 * On 'n', main resets that tab's total before adding. New documents always start with 'n'.
 * zoom-changed in preview-browser.ts handles pages awaiting injection. The receiver filters tabs under remote viewing leases.
 */

const WORLD = 'lair-wheel';
const BINDING = '__lairWheel';
/** Drop wheel events within this interval using timestamps alone. */
const STEP_MS = 100;
/** Clear page accumulation after a longer Ctrl wheel pause. */
const WHEEL_IDLE_MS = 400;
/** Step when the absolute accumulated deltaY times zoom reaches this value. A notch gives 100 to 120 and small pinch deltas add up. */
const WHEEL_UNIT = 50;
/** Page deltaY reporting threshold in CSS px. Even at maximum 5x zoom a 120-unit notch gives 24, above this threshold. */
const WHEEL_SEND = 10;

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Isolated-world script. Keep comments free of Korean for the build literal check. */
export const PAGE_WHEEL_SCRIPT = String.raw`(() => {
  if (globalThis.__lairWheelInstalled) return;
  globalThis.__lairWheelInstalled = true;
  let lastCall = 0;
  let sum = 0;
  let lastWheel = 0;
  let fresh = true;
  let lastSign = 0;
  const notify = (direction) => {
    try { globalThis.__lairWheel(direction); } catch (error) { /* binding missing */ }
  };
  addEventListener('wheel', (event) => {
    if (!event.metaKey || event.ctrlKey || !event.deltaY) return;
    event.preventDefault();
    const at = Date.now();
    if (at - lastCall < ${STEP_MS}) return;
    lastCall = at;
    notify(event.deltaY < 0 ? '1' : '-1');
  }, { capture: true, passive: false });
  addEventListener('wheel', (event) => {
    if (event.metaKey || !event.ctrlKey || !event.deltaY) return;
    if (event.defaultPrevented) return;
    event.preventDefault();
    const at = Date.now();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
    const delta = event.deltaY * unit;
    if (at - lastWheel > ${WHEEL_IDLE_MS} || (lastSign !== 0 && lastSign !== Math.sign(delta))) { sum = 0; fresh = true; }
    lastWheel = at;
    lastSign = Math.sign(delta);
    sum += delta;
    if (Math.abs(sum) < ${WHEEL_SEND}) return;
    const total = sum;
    sum = 0;
    notify((fresh ? 'n' : 'd') + total);
    fresh = false;
  }, { passive: false });
})();`;

export interface PageWheelDeps {
  /** Send CDP commands to the tab's top session. */
  send(tabId: string, method: string, params?: Params): Promise<Params>;
  /** Request one zoom step (1 in, -1 out). The receiver filters remote leases. */
  step(tabId: string, direction: 1 | -1): void;
  /** Current page zoom via webContents.getZoomFactor() or 1 if unavailable. */
  zoom(tabId: string): number;
  log(line: string): void;
  now?: () => number;
}

export interface PageWheel {
  /** Inject the same script once per debugger attachment on macOS, Windows and Linux. */
  install(tabId: string): Promise<void>;
  /** Handle only Runtime.bindingCalled debugger events. */
  onMessage(tabId: string, method: string, params: Params): void;
  drop(tabId: string): void;
}

export function createPageWheel(deps: PageWheelDeps): PageWheel {
  const now = deps.now ?? Date.now;
  const lastAt = new Map<string, number>();
  const wheels = new Map<string, number>();
  return {
    async install(tabId) {
      try {
        await deps.send(tabId, 'Runtime.addBinding', { name: BINDING, executionContextName: WORLD });
        await deps.send(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: PAGE_WHEEL_SCRIPT, worldName: WORLD, runImmediately: true });
      } catch (error) { deps.log(`page wheel script install failed · ${(error as Error)?.message ?? error}`); }
    },
    onMessage(tabId, method, params) {
      if (method !== 'Runtime.bindingCalled' || params.name !== BINDING) return;
      const at = now();
      let direction: 1 | -1 | 0 = params.payload === '1' ? 1 : params.payload === '-1' ? -1 : 0;
      if (direction === 0 && typeof params.payload === 'string' && (params.payload.startsWith('d') || params.payload.startsWith('n'))) {
        const delta = Number(params.payload.slice(1));
        if (!Number.isFinite(delta) || delta === 0) return;
        const total = (params.payload.startsWith('n') ? 0 : wheels.get(tabId) ?? 0) + delta * deps.zoom(tabId);
        if (Math.abs(total) < WHEEL_UNIT) { wheels.set(tabId, total); return; }
        direction = total < 0 ? 1 : -1;
        wheels.set(tabId, 0);
      }
      if (direction === 0) return;
      const previous = lastAt.get(tabId);
      if (previous !== undefined && at - previous < STEP_MS) return;
      lastAt.set(tabId, at);
      deps.step(tabId, direction);
    },
    drop(tabId) { lastAt.delete(tabId); wheels.delete(tabId); },
  };
}
