// Automatically show new Chrome extension tabs opened by AI in the conversation browser pane. Listen for Chrome changes even when closed.
// Use the Lair tab reveal policy in browser-agent-reveal.ts. requestChromeShow in browser-chrome-tabs.ts selects the tab.
// Avoid cycles by accepting pane state and opening from the caller without importing browser-panel or panels.
import type { PreviewTab } from '../shared/contracts.js';
import type { ChromeBridgeApi, ChromeBridgeTab } from '../shared/browser-chrome.js';
import { sentHere, shouldOpenPanel } from './browser-agent-reveal.js';
import { heldChromeTab, requestChromeShow, sharedChromeState } from './browser-chrome-tabs.js';
import { focusedPane, paneFolder, paneSession } from './state.js';

export interface ChromeRevealDeps {
  /** Whether the pane is pinned to one tab */
  pinned(): boolean;
  /** Whether the browser pane or separate window is visible */
  panelOpen(): boolean;
  /** Whether the user is editing the address bar */
  editing(): boolean;
  /** Number of file tabs preventing the pane from opening (zero if they can be set aside) */
  viewerTabs(): number;
  /** Open the browser pane without moving input focus */
  openPanel(folder: string): void;
}

/**
 * Run unsubscribe callbacks on pagehide unless the window enters bfcache. The returned function also allows early cleanup.
 * Either way, unsubscribe only once and then call done so the caller can subscribe again.
 */
export function releaseOnPageHide(stops: Array<() => void>, done: () => void): () => void {
  const release = (): void => {
    if (!stops.length) return;
    window.removeEventListener('pagehide', onPageHide);
    for (const stop of stops.splice(0)) stop();
    done();
  };
  const onPageHide = (event: PageTransitionEvent): void => { if (!event.persisted) release(); };
  window.addEventListener('pagehide', onPageHide);
  return release;
}

/** Subscribe and return a cleanup function. Do nothing if the channel is unavailable. */
export function startChromeReveal(chrome: ChromeBridgeApi | undefined, deps: ChromeRevealDeps): () => void {
  if (!chrome) return () => undefined;
  /** Last agentSeq seen per tab. Keep disconnected Chrome entries. Overall status stays connected if one of several instances reconnects, so clearing would make old tabs look new. */
  const seen = new Map<string, number>();
  let baseline = false;
  let disposed = false;
  let sequence = 0;
  let applied = 0;
  let cancelShow: (() => void) | undefined;

  function reveal(tab: ChromeBridgeTab): void {
    const pane = focusedPane();
    const focus = pane && !pane.terminal ? paneSession(pane)?.id : undefined;
    if (!pane || !focus || tab.agentSessionId !== focus || !sentHere({ agentRemote: tab.agentRemote } as PreviewTab)) return;
    // Treat AI-pinned Chrome tabs like pinned Lair tabs.
    const pinned = deps.pinned() || heldChromeTab() !== null;
    if (deps.panelOpen()) {
      if (pinned || deps.editing()) return;
    } else {
      if (!shouldOpenPanel([focus], focus, pinned, false, deps.viewerTabs())) return;
      deps.openPanel(paneFolder(pane));
      if (!deps.panelOpen()) return;
    }
    cancelShow = requestChromeShow(tab.id);
  }

  async function read(): Promise<void> {
    const mine = ++sequence;
    let state;
    try { state = await sharedChromeState(chrome!); } catch { return; }
    if (disposed || mine < applied || state.status === 'unavailable') return;
    applied = mine;
    const focusedNow = focusedPane();
    const focus = focusedNow && !focusedNow.terminal ? paneSession(focusedNow)?.id : undefined;
    let newest: ChromeBridgeTab | undefined;
    for (const tab of state.tabs) {
      if (tab.agentSeq === undefined) continue;
      const before = seen.get(tab.id);
      if (before !== undefined && tab.agentSeq <= before) continue;
      seen.set(tab.id, tab.agentSeq);
      // Record the initial list only as a baseline.
      if (!baseline || !focus || tab.agentSessionId !== focus) continue;
      if (!newest || tab.agentSeq > newest.agentSeq!) newest = tab;
    }
    // Remove only vanished tabs from connected Chrome instances that supplied a list, even an empty one. Keep disconnected entries for reconnection. IDs use chrome:<browserId>:<tab>.
    const browserOf = (id: string): string => id.slice(0, id.lastIndexOf(':'));
    const live = new Set(state.tabs.map(tab => tab.id));
    // Ignore empty lists while awaiting a list after reconnection (listed: false). Clearing would reveal old AI tabs as new on the next list.
    const liveBrowsers = new Set(state.browsers.filter(item => item.listed !== false).map(item => `chrome:${item.browserId}`));
    for (const id of seen.keys()) if (!live.has(id) && liveBrowsers.has(browserOf(id))) seen.delete(id);
    baseline = true;
    if (newest) reveal(newest);
  }

  const stopChanged = chrome.onChanged(change => { if (!change) void read(); });
  void read();

  return () => {
    disposed = true;
    stopChanged();
    cancelShow?.();
    seen.clear();
  };
}
