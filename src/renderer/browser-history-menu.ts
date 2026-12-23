// Hold Back or Forward for about 500 ms, right-click or use the menu key to show history in that direction by title or readable URL.
// Show up to NAV_HISTORY_LIMIT entries nearest first. Select one to navigate. Read history once when opening the menu and never during paint.
// registerContextMenu requires a synchronous build without IPC. Read asynchronously here and use openContextMenu for the same component and appearance.
// Handle ordinary clicks here too so releasing a long press cannot navigate back again. Accept actions as arguments to avoid panel state dependencies and circular imports.
import type { PreviewTab } from '../shared/contracts.js';
import { NAV_HISTORY_LIMIT, type PreviewNavEntry, type PreviewNavHistory } from '../shared/preview-bridge.js';
import { t } from '../shared/i18n/browser.js';
import { isHostTabId, previewBridge } from './browser-bridge.js';
import { displayUrl } from './browser-url-display.js';
import { openContextMenu, type MenuGroup } from './context-menu.js';

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;
/** Time window preventing a long press and native contextmenu from opening twice for one gesture. */
const REOPEN_GUARD_MS = 800;

type Direction = 'back' | 'forward';

export interface HistoryButtonDeps {
  tab: () => PreviewTab | undefined;
  /** Ordinary click moves one step back or forward. */
  step: (action: Direction) => void;
  /** Notify the user of read or navigation failures. */
  fail: (reason: unknown) => void;
}

/** Use the title, then a readable URL, then the blank page label. */
export function entryLabel(entry: PreviewNavEntry): string {
  const title = entry.title.trim();
  if (title) return title;
  const address = displayUrl(entry.url).trim();
  return address || t('browser.navHistory.blank');
}

/** History requires both bridge methods and excludes remote computer tabs. Some web and connected windows lack these methods. */
function supported(tab: PreviewTab | undefined) {
  const bridge = previewBridge();
  if (!tab || !bridge?.navHistory || !bridge.navigateHistory || isHostTabId(tab.id)) return null;
  return { tabId: tab.id, read: bridge.navHistory.bind(bridge), go: bridge.navigateHistory.bind(bridge) };
}

/**
 * Bind clicks, long presses, right-clicks and the menu key to both buttons. The returned function clears handlers, timers and pending reads.
 * On unsupported tabs (web or remote computer), handle only clicks and leave long presses and right-clicks to default behavior.
 */
export function wireHistoryButtons(back: HTMLButtonElement, forward: HTMLButtonElement, deps: HistoryButtonDeps): () => void {
  const abort = new AbortController();
  const { signal } = abort;
  let token = 0;
  let lastOpenAt = -Infinity;

  const open = async (button: HTMLButtonElement, direction: Direction): Promise<boolean> => {
    const use = supported(deps.tab());
    if (!use) return false;
    const mine = ++token;
    lastOpenAt = performance.now();
    let history: PreviewNavHistory;
    try { history = await use.read(use.tabId); } catch (reason) { deps.fail(reason); return false; }
    // Discard if another request started, the panel rerendered or the tab changed during the read.
    if (mine !== token || signal.aborted || !button.isConnected || deps.tab()?.id !== use.tabId) return false;
    const entries = (direction === 'back' ? history.back : history.forward).slice(0, NAV_HISTORY_LIMIT);
    if (!entries.length) return false;
    const group: MenuGroup = entries.map(entry => ({ label: entryLabel(entry), run: () => { void use.go(use.tabId, entry.offset, entry.url).catch(deps.fail); } }));
    const rect = button.getBoundingClientRect();
    const title = t(direction === 'back' ? 'browser.navHistory.back' : 'browser.navHistory.forward');
    return openContextMenu([group], { x: rect.left, y: rect.bottom }, { source: 'mouse', target: button, title });
  };

  const wire = (button: HTMLButtonElement, direction: Direction) => {
    let timer = 0;
    let start: { x: number; y: number; id: number } | null = null;
    /** Suppress one release click after attempting to open via long press. */
    let fired = false;
    const stop = () => { window.clearTimeout(timer); timer = 0; start = null; };
    // Clear pending long-press timers during panel rerender cleanup.
    signal.addEventListener('abort', stop, { once: true });
    button.addEventListener('pointerdown', event => {
      fired = false;
      stop();
      if (!event.isPrimary || event.button !== 0 || button.disabled || !supported(deps.tab())) return;
      start = { x: event.clientX, y: event.clientY, id: event.pointerId };
      timer = window.setTimeout(() => { timer = 0; start = null; fired = true; void open(button, direction); }, LONG_PRESS_MS);
    }, { signal });
    button.addEventListener('pointermove', event => {
      if (start && event.pointerId === start.id && Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP) stop();
    }, { passive: true, signal });
    for (const name of ['pointerup', 'pointercancel', 'pointerleave'] as const) button.addEventListener(name, stop, { signal });
    button.addEventListener('click', event => {
      if (fired) { fired = false; event.preventDefault(); event.stopPropagation(); return; }
      deps.step(direction);
    }, { signal });
    button.addEventListener('contextmenu', event => {
      if (!supported(deps.tab())) return;
      event.preventDefault();
      // Only suppress the native contextmenu if a long press already opened the menu for this gesture.
      if (performance.now() - lastOpenAt < REOPEN_GUARD_MS) return;
      void open(button, direction);
    }, { signal });
    button.addEventListener('keydown', event => {
      fired = false;
      if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) || !supported(deps.tab())) return;
      event.preventDefault();
      void open(button, direction);
    }, { signal });
  };

  wire(back, 'back');
  wire(forward, 'forward');
  return () => { token += 1; abort.abort(); };
}
