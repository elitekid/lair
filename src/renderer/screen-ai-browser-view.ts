// AI browser display handlers for browser-tab-show, browser-follow, browser-view-state, browser-group, browser-window and browser-layout.
// See src/shared/screen-ai-commands.ts. Validate tabs against the calling conversation's project list just before execution without restoring saved tabs. Omit unshared titles and URLs from results.
// Switching to or restoring the browser panel loses file tabs. browser-tab-show and browser-layout park them until the browser pane closes.
// Block these commands for views that cannot be parked (text views and temporary conversation tabs). Block browser-window whenever file tabs exist.
import type { PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/app-actions.js';
import { chosenChromeTab, heldChromeTab, holdChromeTab, leaveChromeView, releaseChromeHold, requestChromeShow, shownChromeTab } from './browser-chrome-tabs.js';
import { browserAvailable, browserSurface, currentTab, giveBackBrowserWindow, observeTab, openBrowser, openWindow, paint, pinTab, pinned, schedule, unpinTab } from './browser-panel.js';
import { groupCollapsed, toggleGroup } from './browser-tab-strip.js';
import { viewerTabCount, browserEnlarged, setBrowserEnlarged, openQuietly, openOverViewer, viewerParkable } from './panels/viewer.js';
import { chromeTabs, currentTabs, callerOf, listedTab, tabGone, type Caller } from './screen-ai-browser.js';
import { done, fail, invalid, isFailure, pagedData, str, type Failure, type Handler, type HandlerContext, st } from './screen-ai-result.js';
import { app, focusedPane, paneFolder, paneSession, paneVisible } from './state.js';

/** Detached windows require a local desktop bridge. Exclude web relay workspaces and remote windows. */
function windowOpenable(): boolean {
  return Boolean(window.lair.browser?.window) && !window.lair.browser?.relay && window.lair?.remote?.mode !== 'remote';
}

/** Block actions that would lose open file tabs. Return undefined if none exist. */
function fileTabsBlock(): Failure | undefined {
  const count = viewerTabCount();
  if (count > 0) return fail('failed', st('appActions.screen.viewerTabsOpen', { count }));
  // Switching panels also clears tabless text (handoff or summary) and its return state.
  return app.panel === 'file' ? fail('failed', st('appActions.screen.viewerTextOpen')) : undefined;
}

/** Allow parkable file views or return the fileTabsBlock failure. */
function unparkableBlock(): Failure | undefined {
  return viewerParkable() ? undefined : fileTabsBlock();
}

/**
 * Silently open a closed browser panel for AI commands requiring it via the normal user path without moving pane focus.
 * browserTarget renders the focused pane's project. Use its folder or fall back to the calling conversation's folder.
 * If park is true, park file tabs before opening. Return any blocking failure without opening or a failure if opening fails. Return undefined if open or successfully opened.
 */
function openPanelForAi(context: HandlerContext | undefined, park = false): Failure | undefined {
  if (app.panel === 'browser') return undefined;
  const blocked = park ? unparkableBlock() : fileTabsBlock();
  if (blocked) return blocked;
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const focused = focusedPane();
  const folder = (focused ? paneFolder(focused) : '') || caller.target.folder || caller.target.key;
  // Use openBrowser to render content. It calls showBrowserPanel internally, which alone displays only the panel frame.
  const open = () => openQuietly(() => openBrowser(folder, document.body));
  if (park) openOverViewer(open); else open();
  // Reread the actual value after openBrowser to undo narrowing from the initial check.
  return (app.panel as typeof app.panel | 'browser') === 'browser' ? undefined : fail('failed', st('appActions.screen.browserUnavailable'));
}

/** Look up the ID in the caller project's latest tabs or fail. Accept host: tabs from the combined bridge in connected windows because the panel renders them via relay. */
async function projectTab(tabId: string | undefined, caller: Caller): Promise<PreviewTab | Failure> {
  if (!tabId) return invalid('tabId');
  const tabs = await currentTabs(caller.target.key);
  if (isFailure(tabs)) return tabs;
  const tab = listedTab(tabs, tabId, caller.target.key);
  if (!tab) return tabGone(tabs, caller);
  return tab;
}

/**
 * Show a Chrome tab in the browser pane. As for Lair tabs, reject tabs opened by AI in another conversation.
 * With hold, lock the display to that Chrome tab and release any Lair lock to keep only one. Showing another Chrome tab without hold releases the lock.
 * Run in the requesting window, including connected windows. Leave other local window panels unchanged.
 */
async function showChromeTab(tabId: string, hold: boolean, context: HandlerContext | undefined): ReturnType<Handler> {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = (await chromeTabs(caller)).find(item => item.id === tabId);
  if (!tab) return fail('failed', st('appActions.screen.browserTabGone'));
  if (tab.agentSessionId && tab.agentSessionId !== caller.sessionId) return fail('failed', st('appActions.screen.browserAiTab'));
  if (browserSurface() === 'panel') {
    const unopened = openPanelForAi(context, true);
    if (unopened) return unopened;
  }
  if (hold) {
    if (pinned) unpinTab();
    holdChromeTab(tab.id);
  } else if (heldChromeTab() !== tab.id) releaseChromeHold();
  requestChromeShow(tab.id);
  const data = { tabId: tab.id, ...(hold ? { held: true } : {}) };
  return shownChromeTab() === tab.id ? done(data) : { ok: true, status: 'started', data };
}

/** Select the tab in the caller pane if focused. Otherwise pin it without moving focus, matching the composer chip's show-tab action. hold locks the display to the tab. */
export const browserTabShow: Handler = async (args, pane, context) => {
  const hold = args.hold;
  if (hold !== undefined && typeof hold !== 'boolean') return invalid('hold');
  const requested = str(args, 'tabId');
  if (requested?.startsWith('chrome:')) return showChromeTab(requested, hold === true, context);
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await projectTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  // Recheck after awaiting tabs because the pane may close or switch conversations. Fall back to pinned display without a pane if invalid. Never await between this check and pinTab.
  // observeTab on an unfocused pane would move focus and redirect typing from another composer. Pin without a pane instead.
  const target = pane && !pane.terminal && app.panes.includes(pane) && paneSession(pane)?.id === caller.sessionId && paneVisible(pane) && focusedPane() === pane ? pane : undefined;
  // Park file tabs when switching a closed panel to browser mode. If detached, only the detached window changes.
  if (browserSurface() === 'panel' && app.panel !== 'browser') {
    const blocked = unparkableBlock();
    if (blocked) return blocked;
  }
  // Never await between the guard and observeTab because the file view could change and invalidate the check.
  // Treat a lock on another project as opening because observeTab releases it and refreshes the list.
  const alive = (app.panel === 'browser' || browserSurface() === 'window') && (!pinned || pinned.key === tab.projectKey);
  // Remove any covering Chrome view so this tab becomes visible.
  leaveChromeView();
  openOverViewer(() => openQuietly(() => observeTab(tab, target)));
  // An already open panel missing the tab in cache may show another tab because it skips refreshing the list.
  // A panel switching projects without a pane is still loading the new list. Treat absent or previous project tabs as opening rather than failure.
  const shown = alive ? currentTab() : undefined;
  if (alive && shown?.id !== tab.id && shown?.projectKey === tab.projectKey) return fail('failed', st('appActions.screen.browserTabNotShown'));
  const loading = alive && shown?.id !== tab.id;
  if (hold === true) pinTab(tab);
  const data = { tabId: tab.id, ...(hold === true ? { held: true } : {}) };
  // Return started while a newly opened panel loads tabs.
  return alive && !loading ? done(data) : { ok: true, status: 'started', data };
};

export const browserFollow: Handler = async () => {
  if (pinned === null && heldChromeTab() === null) return done({ already: true });
  releaseChromeHold();
  if (pinned !== null) unpinTab();
  return done();
};

export const browserViewState: Handler = async (_args, _pane, context) => {
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tabs = await currentTabs(caller.target.key);
  if (isFailure(tabs)) return tabs;
  const owners = [...new Set(tabs.filter(tab => tab.projectKey === caller.target.key).map(tab => tab.ownerSessionId).filter((id): id is string => Boolean(id)))];
  const base = {
    panel: app.panel === 'browser', surface: browserSurface(), window: windowOpenable(), large: browserEnlarged(), hold: heldChromeTab() ?? pinned?.tabId ?? null,
    // Return null if the selected Chrome tab is pending or failed. Never report the obscured Lair tab.
    shownTabId: shownChromeTab() ?? (chosenChromeTab() ? null : currentTab()?.id ?? null),
  };
  const data = pagedData('groups', owners.map(sessionId => ({ sessionId, collapsed: groupCollapsed(sessionId) })), 0, base);
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  const { nextOffset, ...rest } = data;
  return done({ ...rest, ...(nextOffset !== undefined ? { groupsTruncated: true } : {}) });
};

/** Collapse or expand the tab's AI group via the group header menu action. Skip unchanged values. */
export const browserGroup: Handler = async (args, _pane, context) => {
  const collapsed = args.collapsed;
  if (typeof collapsed !== 'boolean') return invalid('collapsed');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const tab = await projectTab(str(args, 'tabId'), caller);
  if (isFailure(tab)) return tab;
  const id = tab.ownerSessionId;
  if (!id) return fail('failed', st('appActions.screen.browserGroupNone'));
  if (groupCollapsed(id) !== collapsed) {
    toggleGroup(id);
    paint();
    schedule();
  }
  return done({ collapsed: groupCollapsed(id) });
};

/** Detach via the normal button action or return to the panel. Both are asynchronous. Return started and read the outcome via browser-view-state. */
export const browserWindow: Handler = async (args, _pane, context) => {
  const open = args.open;
  if (typeof open !== 'boolean') return invalid('open');
  if (open) {
    if (!windowOpenable()) return fail('failed', st('appActions.screen.browserWindowUnavailable'));
    if (browserSurface() === 'window') return done({ already: true });
    if (!browserAvailable()) return fail('failed', st('appActions.screen.browserUnavailable'));
    // Silently open a closed panel. No deferral is needed because openWindow awaits the desktop request before touching the panel, allowing rendering to finish.
    const unopened = openPanelForAi(context);
    if (unopened) return unopened;
    // Use showInactive (restore=true) for AI calls to preserve input focus.
    void openWindow(true);
    return { ok: true, status: 'started' };
  }
  if (browserSurface() === 'panel') return done({ already: true });
  // Returning opens the browser panel in the main window.
  if (app.panel !== 'browser') {
    const blocked = fileTabsBlock();
    if (blocked) return blocked;
  }
  giveBackBrowserWindow();
  return { ok: true, status: 'started' };
};

/** Maximize via the same state as the user button. When detached, maximize the main window's information panel too. */
export const browserLayoutCommand: Handler = async (args, _pane, context) => {
  const large = args.large;
  if (typeof large !== 'boolean') return invalid('large');
  // Switching panels clears maximization, so change it only while the browser panel is visible. Silently open it first if closed.
  const unopened = openPanelForAi(context, true);
  if (unopened) return unopened;
  setBrowserEnlarged(large);
  return done({ large: browserEnlarged() });
};
