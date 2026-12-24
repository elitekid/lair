import type { BrowserWindow, WebContents, WebContentsView } from 'electron';

/**
 * Manage tab view attachment, removal and destruction (mountView and dropView).
 * Structural types expose only the fields read here.
 */
export interface ViewTab {
  view: WebContentsView;
  closed: boolean;
  suspended: boolean;
}

export interface TabViewDeps<T extends ViewTab> {
  /** Window currently hosting the browser tab views. */
  host(tab: T): BrowserWindow;
  tabByContents: WeakMap<WebContents, T>;
  attachEvents(tab: T): void;
  /** During teardown (dispose, confirmed main window close or host destruction), view destruction preserves tabs. */
  ending(): boolean;
  /** Close, notify and save if the page destroys its own webContents (e.g. window.close). */
  gone(tab: T): void;
}

export function createTabView<T extends ViewTab>(deps: TabViewDeps<T>) {
  const { host, tabByContents, attachEvents, ending, gone } = deps;

  /** Attach the current view hidden and register listeners for both creation and revival. */
  function mountView(tab: T): void {
    const view = tab.view;
    host(tab).contentView.addChildView(view);
    view.setVisible(false);
    // Keep zoom per tab to avoid overriding other tabs on the same origin.
    view.webContents.setZoomMode('isolated');
    tabByContents.set(view.webContents, tab);
    attachEvents(tab);
    // Close only for destruction of the current live, unsuspended view. Ignore discarded views and window teardown.
    view.webContents.once('destroyed', () => { if (tab.view === view && !tab.closed && !tab.suspended && !ending()) gone(tab); });
  }
  /** Detach the view and debugger and close it. Listeners expire with webContents. Shared by removeTab, suspension and failed revival. */
  function dropView(tab: T): void {
    const contents = tab.view.webContents;
    // Unregister first so the file filter rejects the old view even before destruction. mountView registers the replacement.
    tabByContents.delete(contents);
    try { const parent = host(tab); if (!parent.isDestroyed()) parent.contentView.removeChildView(tab.view); } catch { /* Window already disposed. */ }
    try {
      if (!contents.isDestroyed()) {
        if (contents.debugger.isAttached()) contents.debugger.detach();
        contents.close({ waitForBeforeUnload: false });
      }
    } catch { /* Already closed. */ }
  }

  /** Attach the current view to target when moving between a separate window and the panel. */
  function rehostView(tab: T, target: BrowserWindow): void {
    target.contentView.addChildView(tab.view);
  }

  return { mountView, dropView, gone, rehostView };
}

/** Tab tracking AI input via dispatching and its current view. */
export interface AgentInputTab { dispatching: number; view: WebContentsView }

/** Count menu shortcut holds per webContents across AI input, autofill and remote frame input. Restore at zero. */
const menuHolds = new WeakMap<WebContents, number>();

/** Prevent synthetic keys from reaching window menu shortcuts. Pair with releaseMenuKeys. */
export function holdMenuKeys(contents: WebContents): void {
  const count = menuHolds.get(contents) ?? 0;
  menuHolds.set(contents, count + 1);
  if (count === 0) setIgnore(contents, true);
}

/** Release one holdMenuKeys call. After the last release, restore normal menu shortcuts for human input. */
export function releaseMenuKeys(contents: WebContents): void {
  const count = menuHolds.get(contents) ?? 0;
  if (count <= 1) {
    menuHolds.delete(contents);
    if (count === 1) setIgnore(contents, false);
  } else {
    menuHolds.set(contents, count - 1);
  }
}

function setIgnore(contents: WebContents, on: boolean): void {
  try { if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(on); } catch { /* Already disposed. */ }
}

/**
 * Mark the start of AI input and disable app menu shortcuts on the tab's webContents.
 * Otherwise Electron forwards unhandled keys such as Ctrl+A on Windows/Linux to the menu and selects the entire app UI.
 * Autofill uses this too. tab-revive prevents suspension while dispatching > 0 so begin and end target the same view.
 */
export function beginAgentInput(tab: AgentInputTab): void {
  if (tab.dispatching === 0) agentSpans.set(tab.view.webContents, { from: Date.now(), to: Infinity });
  tab.dispatching++;
  holdMenuKeys(tab.view.webContents);
}

/** Latest AI input interval per webContents (to is infinite until completion). The mockup picker distinguishes AI clicks from human selections. */
const agentSpans = new WeakMap<WebContents, { from: number; to: number }>();
const AGENT_SPAN_SLACK_MS = 300;

/** Does page timestamp at (ms) fall within AI input or its brief trailing grace period? */
export function agentInputCovers(contents: WebContents, at: number): boolean {
  const span = agentSpans.get(contents);
  return !!span && at >= span.from - AGENT_SPAN_SLACK_MS && at <= span.to + AGENT_SPAN_SLACK_MS;
}

/** Release an AI input or autofill hold if present. Restore menu shortcuts after the last hold. */
export function endAgentInput(tab: AgentInputTab): void {
  if (tab.dispatching <= 0) return;
  tab.dispatching--;
  const span = agentSpans.get(tab.view.webContents);
  if (tab.dispatching === 0 && span) span.to = Date.now();
  releaseMenuKeys(tab.view.webContents);
}
