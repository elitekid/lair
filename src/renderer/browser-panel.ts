// The standalone right panel (#browser-panel) displays the development server in a desktop-owned view.
// Render tabs, toolbar, address bar, console and view placeholder. Report placeholder bounds and app overlay intersections to the desktop.
// Show or hide the view without detaching it. src/desktop handles the view, session and navigation checks.
import type { PreviewBrowserBridge, PreviewConsoleEntry, PreviewPick, PreviewTab, RemoteBrowserInput, Session } from '../shared/contracts.js';
import { engineNoteText } from './browser-engine-note.js';
import type { PreviewZoomStep } from '../shared/preview-tab.js';
import { hostOps, hostTabOps, isHostTabId, librarySideHost, localUrl, mixedBridge, openOnHost, previewBridge, relayFor, setLibrarySide, tabSideHost } from './browser-bridge.js';
import { confirmClearData, dataClearing, loadStorageMode, runClearLocked, storageModeNow, storageReadable, storageSwitching, switchStorage } from './browser-storage.js';
import { openBrowserOrigins } from './browser-origins-view.js';
import { createBookmarkBubble, type BookmarkBubble } from './browser-bookmark-edit.js';
import { createFindBar, searchHiddenForAi, type AiFindOutcome, type FindBar } from './browser-find.js';
import { bookmarkSource, createBookmarkStore, createBrowserLibrary, downloadSource, historySource, type BookmarkStore, type BrowserLibrary } from './browser-library.js';
import { browserMenuKey, wireBrowserShortcuts } from './browser-shortcuts.js';
import { pageMoreGroups, paintZoomBadge, plainLabel, widthMenuItem, printPage, savePdfPage, wirePagePanelMenu, zoomPage } from './browser-page-menu.js';
import { relayInputNotice, relayViewport, wireRelayInput } from './browser-relay-input.js';
import { relayCaptureDelay, RELAY_FAST_MS, RELAY_MS, RELAY_RETRY_MS, RELAY_SAME_MS } from './browser-relay-cadence.js';
import { fitRelay, noteRelayOp, paintRelayOp, type AgentOp } from './browser-relay-op.js';
import { chromeCovering, heldChromeTab, leaveChromeView, mountChromeTabs, releaseChromeHold } from './browser-chrome-tabs.js';
import { sendRelayInput } from './browser-relay-queue.js';
import { wireRelayPick } from './browser-relay-pick.js';
import { createPickTray } from './browser-pick-tray.js';
import { openBrowserCaptureMenu } from './browser-capture-menu.js';
import { createPickKey, pickKeyLabel } from './browser-pick-key.js';
import { dialogArrived, forgetDialog, moveSelections, popupRaised, returnToOpener } from './browser-popup.js';
import { createChoiceBand, type ChoiceBand } from './browser-choice-band.js';
import { createAreaGoals, imageName, notifyBrowserPainted, setBoardHooks } from './browser-area.js';
import { browserQuote, consoleText, pickMemoLines, pickNotesMarkdown, picksText, quoteSource, selectionInline, withQuoteSource, selectionMarkdown } from './browser-quote.js';
import { createPermissionAsk, siteSource, type PermissionAsk } from './browser-site-permission.js';
import { createVaultUi, forgetLogin, hasOffer, vaultSource, watchLogins, type VaultUi } from './browser-vault.js';
import { paintConsoleList } from './browser-console.js';
import { addressAiLock, addressSubmitMode } from './browser-address-lock.js';
import { sortByOrder } from './browser-tab-order.js';
import { agentWork, forgetAgentRun, opLabelFor, paintAgentBar, sessionInfo, setAgentBarDeps, stopAgentClock, stopAgentClocksIn } from './browser-agent-bar.js';
import { bumpSuggestGen, candidateBlock, candidateGroups, clearSuggestTimer, historyChanged, loadCandidates, resetCandidates, resetSuggest, setSuggestDeps } from './browser-suggest.js';
import { wireAddress } from './browser-address.js';
import { paintNavigation } from './browser-nav-paint.js';
import { wireHistoryButtons } from './browser-history-menu.js';
import { paintAgentFrameOf, paintFollowLine, paintTargetLine } from './browser-info-lines.js';
import { lineRowsSignature, paintLineRows, setLineRowsDeps, setTabTakeover, takeoverAction } from './browser-line-rows.js';
import { paintStar, setStarDeps, toggleBookmark } from './browser-star.js';
import { createTabStrip, groupCollapsed, lastUserTab, ownersOf, reopenShortcut, tabName, toggleGroup, type TabStrip } from './browser-tab-strip.js';
import { agentEvent, readingTabs, selectionOnArrival, sentHere, shouldOpenPanel, whileReading } from './browser-agent-reveal.js';
import { fullViewShown, stagePlacement } from './browser-cover.js';
import { cancelPlacement, leaveStage, placeView, relayout } from './browser-view-place.js';
import { hostOfUrl, paintLoadError } from './browser-error.js';
export { hostOfUrl };
import { renderEmpty } from './browser-empty.js';
import { button, iconButton, pageToolGroup, tabLineRow } from './browser-buttons.js';
import { createBusy, createBusyGroup } from './busy.js';
import { attachTextWithSource, fillComposer } from './composer.js';
import { setMentionTabs, setTabViewer, type MentionTab } from './composer-sources.js';
import { closeContextMenu, closeContextMenuIn, openContextMenu, registerContextMenu, wireContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { copyText } from './context-menu-actions.js';
import { mirrorRoot, mirrorStyles } from './browser-window-mirror.js';
import { watchAuxWheel } from './ui-zoom.js';
import { openFrame } from './github-issues.js';
import { hostSupports } from './host-features.js';
import { setLocalLinkOpener } from './local-link.js';
import { confirmDialog, dismissModal, toast as appToast } from './modals.js';
import { openOverViewer, openQuietly, setPanel, showBrowserPanel, viewerBlocking } from './panels.js';
import { releaseOnPageHide, startChromeReveal } from './browser-chrome-reveal.js';
import { setNews } from './browser-news.js';
import { composingKey } from './right-panels.js';
import { sessionPanes, app, attachSlotsOf, drafts, focusPane, focusedPane, paneFolder, paneSession, peekPane, livePane, refreshAllAndWait, scheduleRender, setAttachmentBusy, type Pane } from './state.js';
import { basename, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange, } from './view-only.js';
import { targetOfFolder, type Target } from './browser-target.js';
import { aimPane, aimProblem, chooseAim, type Aim } from './browser-aim.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as panelsContextText } from '../shared/i18n/context-menu-panels.js';

interface PanelState { folder: string }

/** Pinning stops the panel from following focus. tabId identifies the pinned tab and paneId the pane focused when pinned. */
interface Pinned extends Target { tabId: string; paneId?: string; peekId?: string }

interface Ui {
  root: HTMLElement;
  key: string;
  /** Last rendered focused conversation ID or ''. On change, sync reselects and renders the visible tab. */
  session: string;
  address: HTMLInputElement;
  suggest: HTMLElement;
  back: HTMLButtonElement;
  forward: HTMLButtonElement;
  reload: HTMLButtonElement;
  pickButton: HTMLButtonElement;
  captureButton: HTMLButtonElement;
  captureMore: HTMLButtonElement;
  consoleButton: HTMLButtonElement;
  more: HTMLButtonElement;
  /** Show only off 100% zoom. Click to reset to 100%. */
  zoom: HTMLButtonElement;
  /** In-page find bar (browser-find.ts). Update only changed numbers. */
  find: FindBar;
  /** Site device permission prompt (browser-site-permission.ts). */
  ask: PermissionAsk;
  /** Library sheet tabs for downloads, history and bookmarks (browser-library.ts). The sheet is a sibling of stage. */
  library: BrowserLibrary;
  /** Project bookmarks (array and URL index) shared by the star, popover, sheet and address suggestions. */
  bookmarks: BookmarkStore;
  /** Star at the right of the address bar and edit popover below it (browser-bookmark-edit.ts). */
  star: HTMLButtonElement;
  bubble: BookmarkBubble;
  /** Saved login key button and save offer bar (browser-vault.ts). */
  vault: VaultUi;
  strip: HTMLElement;
  /** Update only changed tab rows and fields per notification (browser-tab-strip.ts). strip is the root. */
  tabs: TabStrip;
  flash: HTMLElement;
  /** Question band (browser-choice-band.ts) for the owning conversation's pending question and the option clicked in the mockup. */
  choice: ChoiceBand;
  agent: HTMLElement;
  engine: HTMLElement;
  lines: HTMLElement;
  tray: HTMLElement;
  consoleList: HTMLElement;
  stage: HTMLElement;
  target: HTMLElement;
  /** Single-line notice with a jump action when the conversation works in another tab. */
  follow: HTMLElement;
}

let current: PanelState | null = null;
let ui: Ui | null = null;
const tabsByKey = new Map<string, PreviewTab[]>();
/** User selection, falling back to the project's last tab if missing or closed. */
const selected = new Map<string, string>();
let consoleOpen = false;
let consoleEntries: PreviewConsoleEntry[] = [];
let consoleSeen = ''; // Tab ID and consoleSeq at the last console fetch.
/** Never overwrite the address with the tab URL during editing. */
let editing = false;
/** Address input error text. null indicates the empty-screen hint shown only after closing the last tab. */
let localNotice: string | null = '';
let unsubscribe: (() => void) | null = null;
let observersReady = false;
let frame = 0;
/** Last sent bounds and cover signature. null means hidden and undefined means unsent. */
let sent: { layout: string; cover: string | null } | null | undefined;
let linesSignature = '';
/** In-memory pin cleared on tab close. Follow the focused pane when unpinned. */
export let pinned: Pinned | null = null;
/** Per-conversation tab selection takes precedence over per-key selected for a focused conversation. */
const selectedBySession = new Map<string, string>();
/** Tab where the focused conversation started work during address editing. Clear on jump or visible tab change. */
let followTabId: string | null = null;
/** Last known busy state per tab. Open the panel only on a transition to busy. */
const wasActive = new Set<string>();
/** Known takeovers. Open the panel only for a new takeover. */
const wasHandoff = new Set<string>();
/** Agent tab closure notice after completion. Clear on reopen or view change, keeping limit notices through the triggering new tab selection. */
let tidied: { projectKey: string; count: number; limit: boolean; fresh: boolean } | null = null;

// Render in the right panel (main document) or separate window (child document).

/** UI rendered in the separate window's child document. */
interface ChildSurface {
  win: Window & typeof globalThis;
  doc: Document;
  /** Container for the browser root created by render. */
  host: HTMLElement;
  /** Header text describing follow status. */
  follow: HTMLElement;
  /** Remove observers and listeners in the child document and main window. */
  cleanups: Array<() => void>;
}

/** App panel notice that the browser is in a separate window. */
interface NoticeUi { root: HTMLElement; agent: HTMLElement; tab: HTMLElement }

/** Desktop-confirmed browser location. Only a ready result or onSurface can set window. */
let surface: 'panel' | 'window' = 'panel';
/** Include the last desktop surface generation in show and cover to reject stale documents. Absent until known or on older desktops. */
let surfaceGen: number | undefined;
/** Child document present while rendering there, including during opening before ready. */
let child: ChildSurface | null = null;
/** Opening sequence from request to ready in progress. */
let opening = false;
let notice: NoticeUi | null = null;
/** Remove render's document listeners on rerender or document switch. */
const renderCleanups: Array<() => void> = [];
let resizer: ResizeObserver | null = null;
let frameWin: Window | null = null;

/** Current render document and window. Main for the panel, child for a separate window. */
const drawDoc = (): Document => child?.doc ?? document;
const drawWin = (): Window => child?.win ?? window;
/**
 * Show browser toasts in the rendering document since separate-window users may not see the main window.
 * Pass the document explicitly to appToast for main-window button notifications (giveBackWindow).
 */
function toast(message: string, duration?: number, onClick?: () => void, action?: { label: string; run: () => void }, link?: string): void {
  appToast(message, duration, onClick, action, link, drawDoc());
}
const mainContent = () => document.getElementById('browser-panel-content')!;
const content = () => (child ? child.host : mainContent());
/** Visible only while current still matches and either the separate window is open or the right panel shows the browser. Independent of file preview.revision. */
const alive = (state: PanelState) => current === state && !app.backendUnavailable && (child ? !child.win.closed : app.panel === 'browser');
const bridge = () => previewBridge()!;

/** Web windows display captured host tabs and forward input through window.lair.browser.relay. */
const webRelay = (): boolean => Boolean(window.lair.browser?.relay);

/** Is this tab rendered from captures? Check by ID when no tab object is available. */
const relayId = (tabId: string): boolean => webRelay() || isHostTabId(tabId);

/** Use captures for every web tab and for host tabs in connected desktop windows. */
const relayTab = (tab: PreviewTab | undefined): boolean => webRelay() || (tab ? isHostTabId(tab.id) : false);

/**
 * Show browser tabs locally with a browser component, on web relays with remote-browser,
 * and in other remote windows with preview-tunnel. Phone guests lack window.lair.browser and show tabs with a one-line hint.
 */
export function browserAvailable(): boolean {
  if (window.lair.remote.mode === 'local') return Boolean(window.lair.browser);
  return webRelay() ? hostSupports('remote-browser') || hostSupports('preview-tunnel') : hostSupports('preview-tunnel');
}

/** Can this window render browser content, including guest apps? Exclude web guests without the component and web windows on hosts lacking remote-browser. */
function browserUsable(): boolean {
  return browserAvailable() && Boolean(window.lair.browser) && !(webRelay() && !hostSupports('remote-browser'));
}

/** Guest desktop tunnel tabs use the local pane to route host-local addresses to the host without agent tabs or sharing. Exclude web and host relay tabs. */
const tunnelTab = (tab: PreviewTab | undefined): boolean => window.lair.remote.mode !== 'local' && !relayTab(tab);

/** Reason mutations are blocked for a read-only relay tab, otherwise empty. */
const relayBlock = (tab?: PreviewTab): string => (relayTab(tab) && !inputOpen() ? inputBlockReason() : '');

/** Window-wide reason new tabs are blocked, otherwise empty. Web windows create relay tabs and connected desktops create tunnel tabs regardless of selection. */
const newTabBlock = (): string => (webRelay() && !inputOpen() ? inputBlockReason() : '');

/**
 * Use the window bridge for find, zoom, page menus and printing, including web and mixed bridges with host tabs.
 * Each feature checks its own method and hides its entry when unavailable.
 */
function basicsBridge(tab: PreviewTab | undefined): PreviewBrowserBridge | undefined {
  return tab && window.lair.browser && hostTabOps(tab.id) ? previewBridge() : undefined;
}

/** Send site permission responses for local tabs directly via the device bridge, bypassing mixed routing. Undefined for captured tabs. */
function ownBridge(tab: PreviewTab): PreviewBrowserBridge | undefined {
  const own = window.lair.browser;
  return !relayTab(tab) && own && !own.relay ? own : undefined;
}

/** Project downloads for the sheet follow the selected side. A missing bridge method, including unsupported web or host tabs, yields undefined and hides both sheet and opener. */
function librarySource() {
  return ui ? downloadSource(ui.key) : undefined;
}

/** Sheet history access follows downloads and is undefined without the method. */
function libraryHistory() {
  return ui ? historySource(ui.key) : undefined;
}

/** Sheet login vault access is undefined for web windows, host tabs or missing methods. */
function libraryLogins() {
  return ui && !webRelay() && !relayTab(currentTab()) ? vaultSource(ui.key) : undefined;
}

/** Local tab for registering a two-factor code against its origin. null for web windows, host tabs or no tab. */
function libraryActiveTab(): { id: string; url: string; projectKey: string } | null {
  const tab = currentTab();
  return ui && tab && !webRelay() && !relayTab(tab) && !isHostTabId(tab.id) ? { id: tab.id, url: tab.url, projectKey: tab.projectKey } : null;
}

/** Bookmark project key. Missing methods, including on unsupported web or host tabs, yield '' to hide the star, bookmarks tab and suggestion group. */
function bookmarkKey(): string {
  const own = previewBridge();
  return ui && own && typeof own.bookmarks === 'function' && typeof own.bookmarkControl === 'function' ? ui.key : '';
}

/** Before opening page menus, check that the panel is live and the last update neither hid nor covered the view. */
const viewShown = (): boolean => Boolean(ui && current && alive(current)) && sent !== null && !sent?.cover;

/** Show the reason and return true on read-only rejection. Default to the current tab. */
function refused(tab: PreviewTab | undefined = currentTab()): boolean {
  const reason = relayBlock(tab);
  if (!reason) return false;
  localNotice = reason;
  paint();
  return true;
}

/**
 * Compute the focused pane's browser group. Worktrees use the registered project folder containing the original repository as key and their own port.
 * Otherwise use project-panel's projectFolder. Worktree conversations share storage with the original project.
 */
function targetOf(pane: Pane | undefined): Target {
  if (!pane) return { key: '', folder: '' };
  return targetOfFolder(paneFolder(pane));
}

/** Use the pinned tab's group if present, otherwise derive it from the focused pane. */
function browserTarget(): Target {
  return pinned ?? targetOf(focusedPane());
}

/** Focused conversation ID, absent for terminals, new conversations and unloaded panes. */
function focusSessionId(): string | undefined {
  const pane = focusedPane();
  return pane && !pane.terminal ? paneSession(pane)?.id : undefined;
}

/** Focus the originating pane for in-pane buttons to show its conversation's tabs. Preserve focus for outside actions such as tab strip clicks or restoration. */
export function openBrowser(folder: string, opener: HTMLElement) {
  const pane = sessionPanes().find(item => item.host?.contains(opener));
  if (!peekPane && pane && pane.id !== focusedPane()?.id) focusPane(pane);
  showBrowser(folder, opener);
}

/** Open only the panel with the tab preselected by observeTab or openUrlInPane. */
function showBrowser(folder: string, opener: HTMLElement) {

  if (app.backendUnavailable || app.restarting || !folder || !browserAvailable()) return;
  // While rendering separately, show only a notice in the app panel and preserve the separate window's state and UI.
  if (child) {
    showBrowserPanel();
    current ??= { folder };
    paintNotice();
    return;
  }
  // setPanel closes any file panel state. A fresh current value blocks stale replies.
  showBrowserPanel();
  current = { folder };
  if (!window.lair.browser || (webRelay() && !hostSupports('remote-browser'))) { renderUnsupported(current); return; }
  consoleOpen = false;
  resetView();
  setNews(false);
  render(current);
  watch();
  subscribe();
  void refresh();
  void loadStorageMode();
}

/**
 * On leaving the browser via setPanel changing app.panel, hide the view with show(null) and keep tabs open.
 * When rendering separately, remove only the app panel notice. Preserve browser state, conversation following and separate rendering.
 */
export function abandonBrowserPanel() {
  if (child) { clearNotice(); return; }
  if (!current && !ui) return;
  current = null;
  ui = null;
  releaseDrawing();
  void stopPick();
  hide();
}

/** Remove current document observers, listeners, scheduled work and timers on surface change or panel exit. The caller manages ui and current. */
function releaseDrawing() {
  stopAgentClock();
  stopRelay();
  closeContextMenu();
  cancelFrame();
  cancelPlacement();
  resizer?.disconnect();
  resizer = null;
  for (const run of renderCleanups.splice(0)) run();
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = undefined; }
}

/** Current browser surface for element picking, progress and context menus. Use 'window' when open separately. */
export function browserSurface(): 'panel' | 'window' {
  return surface;
}

/** Browser tab remembered per workspace, or null when this panel is hidden. */
export function browserPanelMemo(): { folder: string } | null {
  return current && app.panel === 'browser' && alive(current) ? { folder: current.folder } : null;
}

/** Receive tab events even while closed for agent activity indicators and automatic opening. Paint only while open. */
function subscribe() {
  if (unsubscribe || !window.lair?.browser) return;
  subscribeAttach();
  unsubscribe = bridge().onTab(change => {
    let closedKey = ''; // Project key containing the closed tab.
    let watched = false; // Was the closed tab selected?
    if ('closed' in change) {
      // Show an empty-screen notice only when the selected tab was the last one. Never redirect instructions to another tab.
      const focus = focusSessionId();
      watched = Boolean(ui && current && alive(current) && (currentTab()?.id === change.id || selected.get(ui.key) === change.id || (focus && selectedBySession.get(focus) === change.id)));
      const closedTab = findTab(change.id);
      closedKey = closedTab?.projectKey ?? '';
      if (closedTab) forgetTab(closedTab, watched);
      // Closure can arrive without a takeover release event, leaving a browser card below the conversation.
      if (closedKey) { if (tidied?.projectKey === closedKey && !tabsByKey.get(closedKey)?.length) tidied = null; scheduleRender(); }
      moveSelections(selectedBySession, change.id, undefined);
      wasActive.delete(change.id);
      wasHandoff.delete(change.id);
      forgetDialog(change.id);
      forgetLogin(change.id);
      forgetAgentRun(change.id);
      // Closing a pinned tab releases the pin and restores focused-pane targeting.
      if (pinned?.tabId === change.id) { pinned = null; retarget(true); }
    } else {
      const list = tabsByKey.get(change.projectKey) ?? [];
      const at = list.findIndex(tab => tab.id === change.id);
      const previous = at < 0 ? undefined : list[at];
      const focus = focusSessionId();
      const owned = ownersOf(change).length > 0;
      const raised = !editing && !readingTabs(change.projectKey) && Boolean(current && alive(current)) && popupRaised(change, previous, currentTab()?.id);
      if (at < 0) {
        // Do not select tabs received while restoring the list after restart as new tabs. currentTab uses lastUserTab to restore the active tab.
        if (ui?.key === change.projectKey && !pinned && current && alive(current) && !readingTabs(change.projectKey)) {
          const before = change.openerTabId || focus ? currentTab()?.id
            : list.find(tab => tab.id === selected.get(change.projectKey))?.id;
          const next = selectionOnArrival(change, before, Boolean(focus), owned, editing);
          if (next) (focus ? selectedBySession : selected).set(focus ?? change.projectKey, next);
          if (focus && next === change.id) resetView();
        }
        list.push(change);
      } else list[at] = change;
      // On reorder events (one per tab) or new tabs, restore desktop position order.
      if (at < 0 || previous?.order !== change.order) sortByOrder(list);
      // Takeover, pending handback and user turns can change without conversation events, leaving stale pane cards.
      if (previous && (previous.takeover?.state !== change.takeover?.state || Boolean(previous.handoff) !== Boolean(change.handoff) || Boolean(previous.userTurn) !== Boolean(change.userTurn))) scheduleRender();
      tabsByKey.set(change.projectKey, list);
      const event = agentEvent(change, at < 0, owned, wasActive, wasHandoff);
      if (event === 'popup') {
        if (browserUsable() && currentTab()?.id !== change.id) setNews(true);
      } else if (event) revealForAgent(change, event === 'fresh');
      // For a newly pending dialog outside the visible selected tab, add only a dot. Keep panel, tab and focus unchanged.
      if (dialogArrived(change) && (ui && current && alive(current) ? currentTab()?.id : undefined) !== change.id) setNews(true);
      if (raised) selectTabNow(change);
    }
    paintSummary();
    // For changes or closures outside the rendered project, update only the summary. Still repaint if the visible tab closed.
    if (!ui || ('closed' in change ? !watched && closedKey !== ui.key : change.projectKey !== ui.key)) return;
    paint();
    const tab = currentTab();
    // Refetch only if consoleSeq (last line) or tab ID changed and a tab closed or the selected tab changed. Skip repainting identical content (browser-console.ts).
    if (consoleOpen && tab && consoleSeen !== `${tab.id}|${tab.consoleSeq ?? ''}` && ('closed' in change || change.id === tab.id)) void loadConsole(tab.id);
    schedule();
  });
  // Subscribe to vault offers and saved login counts before opening too. Unsubscribe with tab events.
  const stopTabs = unsubscribe;
  const stopLogins = watchLogins(() => { if (ui) { linesSignature = ''; paint(); schedule(); } });
  const stopChrome = startChromeReveal(previewBridge()?.chrome, {
    pinned: () => Boolean(pinned),
    panelOpen: () => Boolean(ui && current && alive(current)) || app.panel === 'browser' || surface === 'window',
    editing: () => editing,
    viewerTabs: viewerBlocking,
    openPanel: folder => openOverViewer(() => openQuietly(() => showBrowser(folder, document.body))),
  });
  unsubscribe = releaseOnPageHide([() => stopTabs?.(), stopLogins, stopChrome], () => { unsubscribe = null; });
}

/**
 * Record the tab for AI events (creation, work start or user turn request) as the owner's selection without moving keyboard focus.
 * - For a focused owner without a pin, switch tabs unless editing the address. While editing, show only a notice.
 * - For new tabs or user turns (openPanel), open a closed panel via openQuietly to preserve input focus. Work start alone never reopens it.
 * - For other owners, update only their selection and add a dot if offscreen. Late events must not replace the current view.
 */
function revealForAgent(tab: PreviewTab, openPanel: boolean) {
  if (!browserUsable()) return;
  const focus = focusSessionId();
  const owners = ownersOf(tab);
  const open = Boolean(ui && current && alive(current));
  for (const id of owners) if (id !== focus) selectedBySession.set(id, tab.id);
  if (focus && owners.includes(focus) && !pinned) {
    if (open && editing && currentTab()?.id !== tab.id) { followTabId = tab.id; return; }
    const before = open ? currentTab()?.id : undefined;
    selectedBySession.set(focus, tab.id);
    if (open && before !== tab.id) resetView();
  }
  if (openPanel && shouldOpenPanel(owners, focus, Boolean(pinned), open || app.panel === 'browser' || surface === 'window', viewerBlocking()) && sentHere(tab)) openOverViewer(() => openQuietly(() => showBrowser(tab.folder, document.body)));
  const shown = ui && current && alive(current) ? currentTab() : undefined;
  if (shown?.id !== tab.id) setNews(true);
}

/** On visible tab change, clear old console lines, selection, address editing, alerts and jump hints. The caller reloads the console. */
function resetView(keepClosed = false) {
  // Discard pending suggestions when the visible target tab changes.
  bumpSuggestGen();
  consoleEntries = [];
  consolePicked.clear();
  editing = false;
  localNotice = keepClosed ? null : '';
  tidied = tidied?.fresh ? { ...tidied, fresh: false } : null;
  followTabId = null;
}

/** After pin, focused pane or conversation changes, sync key and conversation ID and repaint. Reload tabs on group change. */
function retarget(unpinnedByClose = false) {
  if (!ui) return;
  const key = browserTarget().key;
  resetView(unpinnedByClose && ui.key === key && localNotice === null);
  ui.session = focusSessionId() ?? '';
  if (ui.key !== key) { ui.key = key; void refresh(); return; }
  const tab = currentTab();
  if (consoleOpen && tab) void loadConsole(tab.id);
  paint();
  schedule();
}

/** Pin the visible tab and group to stop following focus. */
export function pinTab(tab: PreviewTab) {
  const pane = focusedPane();
  const focusTarget = targetOf(pane);
  leaveChromeView();
  pinned = { key: tab.projectKey, folder: tab.folder, ...(focusTarget.key === tab.projectKey && focusTarget.port ? { port: focusTarget.port } : {}), tabId: tab.id, ...(pane ? { paneId: pane.id } : {}) };
  if (ui) { ui.key = tab.projectKey; paint(); schedule(); }
}

export function unpinTab() {
  pinned = null;
  retarget();
}

/**
 * For pane cards and progress, prefer the conversation's handoff tab, then takeover, then active AI work.
 * Use the panel bar and border's agentWork check so work stays active between tool calls during a request.
 */
export function browserTabFor(sessionId: string): PreviewTab | undefined {
  let busy: PreviewTab | undefined;
  let takeoverTab: PreviewTab | undefined;
  for (const list of tabsByKey.values()) {
    for (const tab of list) {
      if (!ownersOf(tab).includes(sessionId)) continue;
      if (tab.handoff) return tab;
      if (tab.takeover && !takeoverTab) takeoverTab = tab;
      if (!busy && agentWork(tab)?.sessionId === sessionId) busy = tab;
    }
  }
  // After handoff, prefer tabs taken over by the user and awaiting return.
  return takeoverTab ?? busy;
}

// Re-export the pane's browser chip thumbnail from browser-thumb.ts to preserve import paths.
export { syncBrowserThumb, dropBrowserThumb } from './browser-thumb.js';

function findTab(tabId: string): PreviewTab | undefined {
  for (const list of tabsByKey.values()) {
    const found = list.find(tab => tab.id === tabId);
    if (found) return found;
  }
  return undefined;
}

/**
 * Open from a result chip or progress menu. Show existing tabs or, after confirmation, reopen a closed or lost tab's URL in a new user tab.
 * Fall back to the focused pane for unmounted conversations. Show only guidance when web tabs cannot open due to read-only mode or missing components.
 */
export async function openTurnTab(sessionId: string, tabId: string, url: string, opener: HTMLElement): Promise<void> {
  const pane = sessionPanes().find(item => !item.terminal && paneSession(item)?.id === sessionId);
  let tab = findTab(tabId);
  if (!tab && browserUsable()) {
    // Projects whose panel never opened may lack a loaded list. A missing tab after loading is closed.
    const key = targetOf(pane ?? focusedPane()).key;
    if (key && !tabsByKey.has(key)) {
      // Never overwrite a group list populated by tab events while awaiting a late response.
      try { const list = await whileReading(key, () => bridge().tabs(key)); if (!tabsByKey.has(key)) tabsByKey.set(key, list); } catch { /* Treat unreadable tabs as closed. */ }
      tab = findTab(tabId);
    }
  }
  if (tab) { observeTab(tab, pane); return; }
  const block = newTabBlock();
  // Conversation card actions show alerts in the main window even when rendering separately.
  if (!url || !browserUsable() || app.backendUnavailable || app.restarting) { appToast(t('browser.evidence.tab.unavailable'), 4000); return; }
  if (block) { appToast(block, 4000); return; }
  const ok = await confirmDialog({ title: t('browser.evidence.tab.closedTitle'), body: t('browser.evidence.tab.closedBody', { url }), confirmLabel: t('browser.evidence.tab.reopen') });
  if (!ok) return;
  if (!openUrlInPane(pane ?? focusedPane(), url, opener)) appToast(t('browser.evidence.tab.unavailable'), 4000);
}

/**
 * Context menu group for tab chips and progress browser buttons, registered by context-menu-panels.ts.
 * Read only data-session-id, data-tab-id and data-url from the element. External opening requires a live tab and the same route as the panel menu.
 */
export function turnTabMenuGroups(el: Element): MenuGroup[] | null {
  const { sessionId, tabId, url } = (el as HTMLElement).dataset;
  if (!sessionId || !tabId) return null;
  const tab = findTab(tabId);
  const address = url ?? tab?.url ?? '';
  const view: MenuItem[] = [{ label: t('browser.evidence.tab.menuView'), icon: 'monitor', run: () => { void openTurnTab(sessionId, tabId, address, el as HTMLElement); } }];
  const outside: MenuItem[] = [];
  if (address) outside.push({ label: t('browser.evidence.tab.menuCopy'), icon: 'copy', run: () => copyText(address) });
  if (tab && browserUsable() && (!relayTab(tab) || !localUrl(tab.url))) {
    outside.push({
      label: relayTab(tab) ? t('browser.remote.menuExternal') : t('browser.panel.menuExternal'),
      icon: 'arrow-square-out',
      run: () => { void bridge().openExternal(tab.id).catch(reason => appToast(t('browser.panel.openFailed', { reason: messageOf(reason) }), 5000)); },
    });
  }
  return [view, outside];
}

/**
 * Select the tab for the pane's conversation or the tab owner and show it. Focus that pane if necessary because the panel targets the focused pane.
 * Pin tabs unrelated to the focused conversation through either pane or owner. Open the panel if hidden, otherwise repaint.
 */
export function observeTab(tab: PreviewTab, source?: Pane) {
  const pane = source && livePane(source) && (!peekPane || source === peekPane) ? source : undefined;
  const paneSessionId = pane && !pane.terminal ? paneSession(pane)?.id : undefined;
  const sessionId = paneSessionId ?? ownersOf(tab).find(id => id === focusSessionId());
  selected.set(tab.projectKey, tab.id);
  if (sessionId) selectedBySession.set(sessionId, tab.id);
  leaveChromeView();
  if (pane) {
    pinned = null;
    if (pane !== focusedPane()) focusPane(pane);
  } else if (sessionId) pinned = null;
  else pinned = { key: tab.projectKey, folder: tab.folder, tabId: tab.id, peekId: peekPane?.id };
  if (ui && current && alive(current)) {
    retarget();
    // For explicit user actions while rendering separately, raise that window without focus and leave the panel closed.
    if (surface === 'window') frontWindow();
    return;
  }
  showBrowser(tab.folder, pane?.host ?? document.body);
}

/**
 * For composer @ tab mentions, use cached project tabs without IPC only for the focused pane's conversation.
 * Include its own agent tabs and all user tabs regardless of sharing. Exclude other conversations' agent tabs and blank tabs. Host tabs require copy support upstream.
 */
function mentionTabsOf(sessionId: string): MentionTab[] {
  const pane = focusedPane();
  if (!pane || pane.terminal || paneSession(pane)?.id !== sessionId || !browserUsable()) return [];
  const key = targetOf(pane).key;
  if (!key) return [];
  const shownId = ui && current && alive(current) ? currentTab()?.id : undefined;
  return (tabsByKey.get(key) ?? [])
    .filter(tab => (!tab.ownerSessionId || tab.ownerSessionId === sessionId) && tab.url && tab.url !== 'about:blank')
    .map(tab => ({ id: tab.id, title: tab.title, url: tab.url, host: hostOfUrl(tab.url), suspended: Boolean(tab.suspended), shown: tab.id === shownId, lastUsed: tab.lastUsed }));
}

/** The chip's View Tab action selects the tab for the focused conversation in the panel. Return false if unlisted. */
function viewTabById(tabId: string): boolean {
  const tab = findTab(tabId);
  if (!tab || !browserUsable()) return false;
  observeTab(tab, focusedPane());
  return true;
}

setMentionTabs(mentionTabsOf);
setTabViewer(viewTabById);

/** Header summary and list include tabs under agent control, awaiting user action or taken over, along with their conversations. */
function summaryTabs(): { tab: PreviewTab; sessionId: string; handoff: boolean }[] {
  const found: { tab: PreviewTab; sessionId: string; handoff: boolean }[] = [];
  for (const list of tabsByKey.values()) {
    for (const tab of list) {
      if (!tab.handoff && !tab.takeover && !tab.agentActive) continue;
      const sessionId = tab.handoff ? tab.handoff.sessionId : tab.takeover ? tab.takeover.sessionId : tab.ownerSessionId ?? tab.sharedSessionId;
      if (sessionId) found.push({ tab, sessionId, handoff: Boolean(tab.handoff) });
    }
  }
  return found;
}

function summaryButton(): HTMLButtonElement | null {
  const element = document.getElementById('browser-summary') as HTMLButtonElement | null;
  if (element && !element.dataset.bound) {
    element.dataset.bound = '1';
    element.addEventListener('click', event => { event.stopPropagation(); openSummary(element); });
  }
  return element;
}

/** Header pill counts conversations for browser work, user turns and manual control. Hide for all zeros or no browser. Preserve open menus. */
function paintSummary() {
  const element = summaryButton();
  if (!element) return;
  const list = summaryTabs();
  const working = new Set<string>();
  const waiting = new Set<string>();
  const taken = new Set<string>();
  for (const { tab } of list) {
    if (tab.agentActive) { const id = tab.ownerSessionId ?? tab.sharedSessionId ?? tab.handoff?.sessionId; if (id) working.add(id); }
    if (tab.handoff) waiting.add(tab.handoff.sessionId);
    if (tab.takeover) taken.add(tab.takeover.sessionId);
  }
  const show = browserAvailable() && (working.size > 0 || waiting.size > 0 || taken.size > 0);
  element.hidden = !show;
  if (!show) return;
  // Omit zero categories, showing only user turns if that is the only activity.
  const text = [...(working.size ? [t('browser.panel.summaryWork', { n: working.size })] : []), ...(waiting.size ? [t('browser.panel.summaryHandoff', { m: waiting.size })] : []), ...(taken.size ? [t('browser.panel.summaryTakeover', { k: taken.size })] : [])].join(' · ');
  if (element.textContent !== text) element.textContent = text;
}

function openSummary(anchorButton: HTMLButtonElement) {
  const list = summaryTabs();
  if (!list.length) return;
  const items: MenuItem[] = list.map(item => {
    const state = item.handoff ? t('browser.panel.stateHandoff') : item.tab.takeover ? t('browser.panel.stateTakeover') : t('browser.panel.summaryAgent');
    const op = opLabelFor(item.tab, item.sessionId);
    const label = `${sessionInfo(item.sessionId).title} · ${basename(item.tab.folder)} · ${state}${op ? ` · ${op}` : ''}`;
    const pane = ownersOf(item.tab).map(id => sessionPanes().find(other => !other.terminal && paneSession(other)?.id === id)).find(found => found);
    return { label, run: () => observeTab(item.tab, pane) };
  });
  openContextMenu([items], anchorButton);
}

/** Does the agent currently control any of this conversation's tabs? Used by the pane's bottom progress bar. */
export function browserUse(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  for (const list of tabsByKey.values()) {
    if (list.some(tab => tab.agentActive && (tab.ownerSessionId === sessionId || tab.sharedSessionId === sessionId))) return true;
  }
  return false;
}

/**
 * Display priority is pinned tab, focused conversation's selection, its last owned tab, then none.
 * Without a focused conversation (new, terminal or unloaded), prefer per-key selection, last used user tab after restart, then last tab.
 */
export function currentTab(): PreviewTab | undefined {
  if (!ui) return undefined;
  const list = tabsByKey.get(ui.key) ?? [];
  if (pinned) {
    const pinnedTab = list.find(tab => tab.id === pinned!.tabId);
    if (pinnedTab) return pinnedTab;
  }
  const sessionId = focusSessionId();
  if (sessionId) {
    const picked = list.find(tab => tab.id === selectedBySession.get(sessionId));
    if (picked) return picked;
    const owned = [...list].reverse().find(tab => ownersOf(tab).includes(sessionId));
    if (owned) return owned;
    // Unowned user tabs belong to no conversation. Without a conversation selection, show the group's last selected user tab.
    // In-memory selection is lost on restart or reload. Fall back to the most recently used user tab by lastUsed.
    const keyPicked = list.find(tab => tab.id === selected.get(ui!.key)) ?? lastUserTab(list);
    return keyPicked && !ownersOf(keyPicked).length ? keyPicked : undefined;
  }
  return list.find(tab => tab.id === selected.get(ui!.key)) ?? lastUserTab(list) ?? list[list.length - 1];
}

/** Web and phone guests show tabs with a one-line content hint. */
function renderUnsupported(state: PanelState) {
  ui = null;
  const root = node('div', 'browser-panel');
  root.append(node('p', 'browser-line browser-notice', t('browser.panel.guestNotice')));
  content().replaceChildren(root);
}

function render(state: PanelState) {
  stopRelay();
  // Remove previous document listeners and observers before rendering again in the same document.
  resizer?.disconnect();
  for (const run of renderCleanups.splice(0)) run();
  resetSuggest();
  const target = browserTarget();
  const root = node('div', 'browser-panel');
  const bar = node('div', 'browser-toolbar');
  const back = iconButton('caret-left', commonText('common.back'), '', 16);
  const forward = iconButton('caret-right', t('browser.panel.forward'), '', 16);
  const reload = iconButton('arrows-clockwise', t('browser.panel.reload'), '', 16);
  const wrap = node('div', 'browser-address-wrap');
  const address = node('input', 'browser-address');
  address.type = 'text';
  address.spellcheck = false;
  address.autocomplete = 'off';
  address.placeholder = t('browser.panel.addressPlaceholder');
  address.setAttribute('aria-label', t('browser.panel.address'));
  // The address combobox uses Up and Down for suggestions and aria-activedescendant for the highlighted option.
  address.setAttribute('role', 'combobox');
  address.setAttribute('aria-autocomplete', 'list');
  address.setAttribute('aria-haspopup', 'listbox');
  address.setAttribute('aria-expanded', 'false');
  address.setAttribute('aria-controls', 'browser-suggest-list');
  const suggest = node('div', 'browser-suggest');
  suggest.id = 'browser-suggest-list';
  suggest.setAttribute('role', 'listbox');
  suggest.setAttribute('aria-label', t('browser.suggest.aria'));
  suggest.hidden = true;
  const star = iconButton('star', t('browser.bookmarks.star'), 'browser-star');
  star.hidden = true;
  star.setAttribute('aria-haspopup', 'dialog');
  // Overlay the saved login key just left of the star only when the current tab has saved logins.
  const vault = createVaultUi({
    tab: currentTab,
    tabs: () => tabsByKey.get(ui?.key ?? '') ?? [],
    name: tabName,
    select: selectTabNow,
    repaint: () => { linesSignature = ''; paint(); },
    notice: text => { localNotice = text; paint(); },
    notify: message => toast(message, 6000),
    doc: drawDoc,
  });
  wrap.append(address, star, vault.key, suggest);
  const tools = pageToolGroup({ pick: t('browser.panel.pick'), capture: t('browser.panel.capture'), captureMode: t('browser.panel.captureMode'), console: t('browser.panel.console') });
  const { pickButton, captureButton, captureMore, consoleButton } = tools;
  const more = iconButton('dots-three', commonText('common.more'), '', 16);
  more.setAttribute('aria-haspopup', 'menu');
  const zoomBadge = button('', 'browser-text-btn browser-zoom-badge');
  zoomBadge.hidden = true;
  // Share bookmarks across the star, popover, sheet tab and suggestions only for this render's lifetime.
  const bookmarks = createBookmarkStore(bookmarkSource);
  const bubble = createBookmarkBubble({
    store: bookmarks, host: () => wrap, star: () => ui?.star, projectKey: () => ui?.key ?? '', tabId: () => currentTab()?.id ?? '',
    composingKey, schedule, notify: message => toast(message, 5000),
  });
  const library = createBrowserLibrary({
    source: librarySource, history: libraryHistory, logins: libraryLogins, activeTab: libraryActiveTab, bookmarks, stage: () => ui?.stage, schedule, copyText, composingKey, fallbackFocus: () => ui?.more,
    openUrl: openLibraryUrl, editBookmark: (bookmark, anchor) => bubble.open(bookmark, anchor),
  });
  bar.append(back, forward, reload, wrap, zoomBadge, tools.el, library.button, more);
  // Mount find and permission bars below the toolbar, initially hidden. paint updates both on tab changes.
  const find = createFindBar({ tab: currentTab, bridge: basicsBridge, events: () => previewBridge(), root: () => ui?.root, schedule, fail });
  const ask = createPermissionAsk({ tab: currentTab, bridge: ownBridge, schedule, fail });
  const tabs = createTabStrip(tabStripDeps());
  const strip = tabs.el;
  const flash = node('p', 'browser-flash');
  flash.hidden = true;
  flash.setAttribute('role', 'status');
  const choice = createChoiceBand({ tab: currentTab, events: () => previewBridge(), notify: flashLine, fill: fillComposer, composerMax: COMPOSER_MAX });
  renderCleanups.push(choice.dispose);
  const agent = node('div', 'browser-agent');
  agent.hidden = true;
  const engine = node('p', 'browser-line browser-engine-note');
  engine.hidden = true;
  const lines = node('div', 'browser-lines');
  const tray = node('div', 'browser-tray');
  tray.hidden = true;
  const consoleList = node('div', 'browser-console');
  consoleList.hidden = true;
  const stage = node('div', 'browser-stage');
  const observedLine = node('p', 'browser-line browser-target');
  observedLine.hidden = true;
  const follow = node('p', 'browser-line browser-follow');
  follow.hidden = true;
  root.append(bar, ask.el, find.el, tabLineRow(strip, observedLine), choice.el, agent, follow, flash, engine, lines, tray, consoleList, stage, library.sheet);
  if (webRelay()) stage.before(relayInputNotice());
  ui = { root, key: target.key, session: focusSessionId() ?? '', follow, address, suggest, back, forward, reload, pickButton, captureButton, captureMore, consoleButton, more, zoom: zoomBadge, find, ask, library, bookmarks, star, bubble, vault, strip, tabs, flash, choice, agent, engine, lines, tray, consoleList, stage, target: observedLine };
  linesSignature = '';
  pickTray.clearSignature();
  engineSignature = '';
  // Close tab row context menus before a full panel render removes the old rows.
  closeContextMenuIn(content());
  content().replaceChildren(root);
  // Append Chrome extension tabs on supported desktops. Clicking overlays the body with Chrome content (browser-chrome-tabs.ts).
  renderCleanups.push(mountChromeTabs({ chrome: previewBridge()?.chrome, strip, stage, address, editing: () => editing, openUrl: url => openLibraryUrl(url, true), repaint: schedule }));

  renderCleanups.push(wireHistoryButtons(back, forward, { tab: currentTab, step: action => { void act({ action }); }, fail }));
  reload.addEventListener('click', () => act({ action: currentTab()?.loading ? 'stop' : 'reload' }));
  pickButton.addEventListener('click', () => { void togglePick(); });
  captureButton.addEventListener('click', () => { void capture(); });
  captureMore.addEventListener('click', event => { event.stopPropagation(); openCaptureMenu(); });
  consoleButton.addEventListener('click', () => {
    consoleOpen = !consoleOpen;
    const tab = currentTab();
    if (consoleOpen && tab) void loadConsole(tab.id);
    paint();
    schedule();
  });
  more.addEventListener('click', event => { event.stopPropagation(); openMore(); });
  zoomBadge.addEventListener('click', () => { const tab = currentTab(); if (tab) void zoomPage(tab, basicsBridge(tab), 'reset', relayBlock(tab), fail); });
  // On teardown, clear find subscriptions and timers, stop active searches and unsubscribe from page menus.
  renderCleanups.push(find.dispose);
  // Also remove download sheet subscriptions and context menu registrations.
  renderCleanups.push(library.dispose);
  // Remove popover document handlers, bookmark subscriptions, suggestion timers and history subscriptions too.
  renderCleanups.push(bubble.dispose);
  renderCleanups.push(vault.dispose);
  renderCleanups.push(bookmarks.dispose);
  renderCleanups.push(bookmarks.subscribe(() => { if (ui) paintStar(currentTab()); }));
  renderCleanups.push(clearSuggestTimer);
  // Clear suggestions only on remove so visits preserve suggestions during typing. The library history tab receives both.
  const stopHistory = bridge().onHistoryChanged?.(change => { if (ui && ui.key === change.projectKey && change.kind === 'remove') historyChanged(); });
  if (stopHistory) renderCleanups.push(stopHistory);
  star.addEventListener('mousedown', event => event.preventDefault());
  star.addEventListener('click', () => { void toggleBookmark(); });
  renderCleanups.push(wirePagePanelMenu({
    tab: currentTab, bridge: basicsBridge, events: () => previewBridge(), root: () => ui?.root, gen: () => surfaceGen, schedule, fail,
    viewShown,
    relayShown: () => Boolean(relayView && !relayView.stopped && relayView.tabId === currentTab()?.id),
    openFind: () => { ui?.find.open(); },
    toChat: quoteSelection,
  }));
  // browser-address.ts handles focus, blur, outside clicks, input and keydown. Remove handlers on teardown.
  renderCleanups.push(wireAddress({
    address, root, ui: () => ui, drawDoc, schedule, paint,
    setEditing: value => { editing = value; },
    clearNotice: () => { localNotice = ''; },
    submit, composing: composingKey,
  }));
  // browser-shortcuts.ts tracks activation and handles reload, address focus, back/forward, Escape stop, Cmd+Shift+T and Cmd+D until teardown.
  renderCleanups.push(wireBrowserShortcuts({
    root, doc: drawDoc(), address, bridge: previewBridge, tab: currentTab,
    act: action => { void act({ action }); },
    stoppable: () => Boolean(currentTab()?.loading) && !picking && Boolean(ui?.find.el.hidden),
    canReopen: () => Boolean(bridge().reopenClosed), reopen: () => { void reopenClosedTab(); },
    canBookmark: () => Boolean(ui && !ui.star.hidden), bookmark: () => { void toggleBookmark(); },
    tabs: () => ui?.tabs.visibleTabs() ?? [],
    select: selectTabNow,
    newTab: () => { void newTab(); },
    closeTab: tab => { void closeTab(tab); },
    canDevtools: tab => !relayTab(tab),
    devtools: tab => { void bridge().devtools(tab.id).catch(fail); },
  }));
  // Register agent group header menus only while mounted. context-menu-panels.ts opens row menus via browserTabMenuGroups.
  renderCleanups.push(registerContextMenu({ selector: '.browser-tab-group-head[data-group]', longPress: true, build: item => groupHeadMenuGroups(item) }));
  // Show request-end AI tab closures only while viewing that project. Subscribe only for this render's lifetime.
  const stopTidied = bridge().onTidied?.(event => {
    if (!ui || ui.key !== event.projectKey || !event.count) return;
    tidied = { projectKey: event.projectKey, count: event.count, limit: event.limit === true, fresh: event.limit === true };
    paint();
  });
  if (stopTidied) renderCleanups.push(stopTidied);
  // Observe bars, tray and console above the placeholder since resizing them can move it without resizing it.
  // Use observers from the rendering window because child elements belong to the child window.
  const observer = new (drawWin() as Window & typeof globalThis).ResizeObserver(schedule);
  resizer = observer;
  for (const element of [stage, ui!.lines, ui!.tray, ui!.consoleList, ui!.flash, ui!.choice.el, ui!.agent, ui!.engine, ui!.strip, ui!.target, ui!.follow, ui!.find.el, ui!.ask.el]) observer.observe(element);
  paint();
  schedule();
}

async function act(target: { action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop' },tab: PreviewTab | undefined = currentTab()) {
  if (!tab || refused(tab)) return;
  try { await bridge().navigate(tab.id, target); localNotice = ''; paint(); } catch (reason) { localNotice = messageOf(reason); paint(); }
}

/** On Enter, block navigation during AI work. Navigate user tabs directly or open a new user tab for missing or idle AI tabs. */
async function submit(text: string) {
  if (!ui || refused()) return;
  const url = text.trim();
  const tab = currentTab();
  const lock = addressAiLock(tab);
  const mode = addressSubmitMode(tab, lock);
  const target = browserTarget();
  localNotice = '';
  editing = false;
  try {
    if (mode === null) throw new Error(lock);
    if (mode === 'open' && newTabBlock()) throw new Error(newTabBlock());
    if (tab && mode === 'move') await bridge().navigate(tab.id, { url, focus: true });
    else if (!target.key || !target.folder) throw new Error(t('browser.panel.chooseFolderFirst'));
    else adopt(await bridge().open(target.key, target.folder, url, true));
  } catch (reason) { localNotice = messageOf(reason); }
  paint();
  schedule();
}

/** Add and select the user-opened tab, also selecting it for the conversation (focused by default). Move any existing pin to it. */
function adopt(tab: PreviewTab, sessionId: string | undefined = focusSessionId()) {
  const list = tabsByKey.get(tab.projectKey) ?? [];
  const at = list.findIndex(other => other.id === tab.id);
  if (at < 0) list.push(tab); else list[at] = tab;
  sortByOrder(list);
  tabsByKey.set(tab.projectKey, list);
  selected.set(tab.projectKey, tab.id);
  if (sessionId) selectedBySession.set(sessionId, tab.id);
  if (pinned) pinned = { ...pinned, tabId: tab.id };
  followTabId = null;
}

/** If pinned to another project, only add to the list and preserve pin and selection. Otherwise behave like adopt. */
function adoptUnlessPinnedElsewhere(tab: PreviewTab) {
  if (pinned && pinned.key !== tab.projectKey) {
    const list = tabsByKey.get(tab.projectKey) ?? [];
    if (!list.some(other => other.id === tab.id)) list.push(tab);
    tabsByKey.set(tab.projectKey, list);
  } else adopt(tab);
}

/** Select the visible tab from a tab strip click or a Switch to Tab suggestion. */
function selectTabNow(tab: PreviewTab) {
  if (!ui) return;
  selected.set(ui.key, tab.id);
  const sessionId = focusSessionId();
  if (sessionId) selectedBySession.set(sessionId, tab.id);
  if (pinned) pinned = { ...pinned, tabId: tab.id };
  resetView();
  if (consoleOpen) void loadConsole(tab.id);
  paint();
  schedule();
}

/**
 * Open history or bookmark rows in the current tab when newTab is false unless absent or AI-owned, in which case open a new tab.
 * The sheet has already closed before this call.
 */
function openLibraryUrl(url: string, newTab: boolean) {
  if (!ui) return;
  const tab = currentTab();
  const reuse = !newTab && tab !== undefined && !tab.ownerSessionId;
  const block = reuse ? relayBlock(tab) : newTabBlock();
  if (block) { localNotice = block; paint(); return; }
  const target = browserTarget();
  localNotice = '';
  if (reuse && tab) {
    void bridge().navigate(tab.id, { url }).then(() => { if (ui) paint(); }).catch(fail);
    return;
  }
  if (!target.key || !target.folder) { fail(new Error(t('browser.panel.chooseFolderFirst'))); return; }
  void bridge().open(target.key, target.folder, url).then(opened => {
    adopt(opened);
    if (ui) { paint(); schedule(); }
  }).catch(fail);
}

// Bind browser-star.ts panel readers once at load. Callbacks resolve lazily and the module rereads after await.
setStarDeps({
  panelUi: () => ui,
  currentTab: () => currentTab(),
  bookmarkKey: () => bookmarkKey(),
  toast: (message, duration) => toast(message, duration),
});

/** New tab progress. The strip reuses one plus button. tabStripDeps().paintPlus reapplies state when the blocking reason changes. */
const newTabBusy = createBusy(() => ui?.strip.querySelector<HTMLElement>('.browser-tab-plus'));

async function newTab() {
  await newTabBusy.run(async () => {
    const target = browserTarget();
    if (!ui || !target.key || !target.folder) return;
    const block = newTabBlock();
    if (block) { localNotice = block; paint(); return; }
    localNotice = '';
    try { adopt(await bridge().open(target.key, target.folder, '')); } catch (reason) { localNotice = messageOf(reason); }
    paint();
    schedule();
    ui?.address.focus();
  });
}

/** Close progress by tab ID. Both button and menu use closeTab to ignore overlaps. The strip binds paintClose during row creation. */
// In a separate window the strip renders in that window's document.
const closeBusy = createBusyGroup({ root: () => drawDoc() });
async function closeTab(tab: PreviewTab) {
  if (refused(tab)) return;
  await closeBusy.run(tab.id, 'close', async () => {
    try { await bridge().close(tab.id); } catch (reason) { localNotice = messageOf(reason); }
    forgetTab(tab);
    paint();
    schedule();
  });
}

function forgetTab(tab: PreviewTab, watched?: boolean) {
  const list = tabsByKey.get(tab.projectKey);
  if (!list?.length) return;
  const openerId = returnToOpener(list, tab, currentTab()?.id, focusSessionId(), selected, selectedBySession);
  if (openerId && pinned?.tabId === tab.id) pinned = { ...pinned, tabId: openerId };
  if (list.length === 1 && list[0].id === tab.id && ui?.key === tab.projectKey && (watched ?? (currentTab()?.id === tab.id && !localNotice))) localNotice = null;
  tabsByKey.set(tab.projectKey, list.filter(other => other.id !== tab.id));
}

/**
 * User tab actions for screen-ai-browser.ts use the same bridge and list updates as panel actions. Report failures
 * as exceptions so the AI receives the outcome. Apply the same read-only relay restrictions as for users.
 */
export async function openHumanTabForAi(target: Target, url: string): Promise<PreviewTab> {
  const block = newTabBlock();
  if (block) throw new Error(block);
  // Open a closed panel for the project folder first. Leave an open panel as is.
  if (!(current && alive(current))) openQuietly(() => showBrowser(target.folder, document.body));
  const tab = await bridge().open(target.key, target.folder, url);
  adoptUnlessPinnedElsewhere(tab);
  localNotice = '';
  if (ui) { paint(); schedule(); }
  return tab;
}

export async function navigateTabForAi(tab: PreviewTab, target: { url: string } | { action: 'back' | 'forward' | 'reload' | 'stop' }): Promise<void> {
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await bridge().navigate(tab.id, target);
  localNotice = '';
  if (ui) paint();
}

export async function closeTabForAi(tab: PreviewTab): Promise<void> {
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await bridge().close(tab.id);
  forgetTab(tab);
  if (ui) { paint(); schedule(); }
}

/**
 * Tab actions in screen-ai-browser-tabs.ts use the same bridge as the strip and menus. Tab notifications update the list.
 * Throw if the window bridge lacks the method, as can happen on web or connected desktops.
 */
function unsupportedTabAction(): Error { return new Error(t('browser.tabs.unsupported')); }

export async function pinTabForAi(tab: PreviewTab, on: boolean): Promise<void> {
  const pin = tabAction.pin();
  if (!pin) throw unsupportedTabAction();
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await pin(tab.id, on);
}

export async function muteTabForAi(tab: PreviewTab, on: boolean): Promise<void> {
  const mute = tabAction.mute();
  if (!mute) throw unsupportedTabAction();
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await mute(tab.id, on);
}

/** Keep an agent tab after completion. screen.browser-keep uses the same bridge call as the tab menu. */
export async function keepTabForAi(tab: PreviewTab, on: boolean): Promise<void> {
  const keep = tabAction.keep();
  if (!keep) throw unsupportedTabAction();
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await keep(tab.id, on);
}

export async function moveTabForAi(tab: PreviewTab, toIndex: number): Promise<void> {
  const move = tabAction.move();
  if (!move) throw unsupportedTabAction();
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  await move(tab.id, toIndex);
}

export async function duplicateTabForAi(tab: PreviewTab): Promise<PreviewTab> {
  const duplicate = tabAction.duplicate();
  if (!duplicate) throw unsupportedTabAction();
  const block = relayBlock(tab);
  if (block) throw new Error(block);
  const copy = await duplicate(tab.id);
  adoptUnlessPinnedElsewhere(copy);
  localNotice = '';
  if (ui) { paint(); schedule(); }
  return copy;
}

/** Return null without closed tabs. As for user tabs, open a closed panel for the project folder first. */
export async function reopenTabForAi(target: Target): Promise<PreviewTab | null> {
  const reopen = tabAction.reopen();
  if (!reopen) throw unsupportedTabAction();
  const block = newTabBlock();
  if (block) throw new Error(block);
  if (!(current && alive(current))) openQuietly(() => showBrowser(target.folder, document.body));
  const tab = await reopen(target.key, target.folder);
  if (!tab) return null;
  adoptUnlessPinnedElsewhere(tab);
  localNotice = '';
  if (ui) { paint(); schedule(); }
  return tab;
}

/** Clear project site data with the menu's clearData call. The approval card provides confirmation without a separate user dialog. */
export async function clearDataForAi(key: string): Promise<void> {
  const block = relayBlock(undefined) || newTabBlock();
  if (block) throw new Error(block);
  await runClearLocked(() => bridge().clearData(key).then(() => undefined));
}

/** Load and display tabs for this pane's project. */
async function refresh() {
  const state = current;
  if (!state || !ui) return;
  const target = browserTarget();
  // On project change, drop previous local and history suggestions and increment the generation.
  if (ui.key !== target.key) resetCandidates();
  bumpSuggestGen();
  ui.key = target.key;
  paint();
  if (!target.key) return;
  try {
    const list = await whileReading(target.key, () => bridge().tabs(target.key));
    if (!ui || ui.key !== target.key || !alive(state)) return;
    sortByOrder(list);
    tabsByKey.set(target.key, list);
    paintSummary();
  } catch (reason) {
    if (ui && ui.key === target.key) { localNotice = t('browser.panel.tabsFailed', { reason: messageOf(reason) }); }
  }
  void loadCandidates();
  const tab = currentTab();
  if (consoleOpen && tab) void loadConsole(tab.id);
  paint();
  schedule();
}

async function loadConsole(tabId: string) {
  consoleSeen = `${tabId}|${findTab(tabId)?.consoleSeq ?? ''}`;
  try {
    const entries = await bridge().console(tabId);
    if (currentTab()?.id !== tabId) return;
    consoleEntries = entries;
    const seqs = new Set(entries.map(entry => entry.seq));
    for (const seq of Array.from(consolePicked)) if (!seqs.has(seq)) consolePicked.delete(seq);
  } catch { consoleEntries = []; consolePicked.clear(); }
  paintConsole();
}

// Bind browser-suggest.ts panel readers and actions once at load. Callbacks resolve lazily and are reread after await.
setSuggestDeps({
  panelUi: () => ui,
  isEditing: () => editing,
  panelGone: () => !current || !alive(current),
  webRelay: () => webRelay(),
  relayTab: tab => relayTab(tab),
  relayBlock: tab => relayBlock(tab),
  newTabBlock: () => newTabBlock(),
  currentTab: () => currentTab(),
  tabsOf: key => tabsByKey.get(key),
  tabName: tab => tabName(tab),
  selectTabNow: tab => selectTabNow(tab),
  submit: text => submit(text),
  schedule: () => schedule(),
  paintEmpty: () => paintEmpty(),
  browserTarget: () => browserTarget(),
});

export function paint() {
  if (!ui) return;
  const tab = currentTab();
  if (setLibrarySide(Boolean(tab && isHostTabId(tab.id)))) void loadStorageMode(); // Read the new side's storage mode when the side changes.
  const list = tabsByKey.get(ui.key) ?? [];
  const block = relayBlock(tab);
  paintNavigation(ui, tab, block, addressAiLock(tab), editing);
  ui.consoleButton.classList.toggle('is-open', consoleOpen);
  ui.consoleButton.setAttribute('aria-pressed', String(consoleOpen));
  ui.more.disabled = !ui.key;
  paintZoomBadge(ui.zoom, tab, basicsBridge(tab), relayBlock(tab));
  ui.ask.update();
  ui.find.update();
  // Refetch only on project or support changes by value. List notifications update button visibility.
  ui.library.update();
  paintStar(tab);
  ui.vault.paint(tab);

  // Connected desktops show tunnel tabs first, then a separator and host tabs. Update only changed rows and fields.
  const mixed = mixedBridge();
  ui.tabs.update({ key: ui.key, own: mixed ? list.filter(item => !isHostTabId(item.id)) : list, remote: mixed ? list.filter(item => isHostTabId(item.id)) : [] });
  paintTargetLine(ui.target, tab, { pinned: Boolean(tab && pinned?.tabId === tab.id), relay: relayTab(tab) });
  paintFollowLine(ui.follow, tab, followTabId ? (tabsByKey.get(ui.key) ?? []).find(item => item.id === followTabId) : undefined, tabId => {
    const sessionId = focusSessionId();
    if (sessionId) selectedBySession.set(sessionId, tabId);
    retarget();
  });
  paintAgentFrameOf(ui.stage, tab);
  paintAgent(tab);
  paintEngineNote();
  paintLines(tab);
  paintAttach(tab);
  paintConsole();
  paintEmpty();
  paintWindowChrome(tab);
  paintNotice();
  wireWindowButton();
  notifyBrowserPainted();
}

// Bind lazy activity bar readers and actions once at load since browserTabFor uses agentWork even before the panel opens.
setAgentBarDeps({
  panelGone: () => !current || !alive(current) || (!ui && !notice),
  currentTab: () => currentTab(),
  paint: () => paint(),
  button: (label, className) => button(label, className),
  takeoverAction: tab => takeoverAction(tab),
  setTabTakeover: (tab, on) => setTabTakeover(tab, on),
  toast: (message, duration) => toast(message, duration),
});

/**
 * The current tab's AI bar above the target row shows a live dot, engine icon and name, action, step, elapsed time and stop button while working.
 * Otherwise show the last action and result without buttons. Direct user input takes precedence. Inactivity alone never implies completion.
 */
function paintAgent(tab: PreviewTab | undefined) {
  if (ui) paintAgentBar(ui.agent, tab);
  if (notice) paintAgentBar(notice.agent, tab);
}

/**
 * Panel readers and actions for browser-tab-strip.ts. Bind handlers once per row and always invoke them with the latest tab.
 * Block new tabs per window because web windows create relay tabs and connected desktops create local tunnel tabs.
 */
function tabStripDeps(): Parameters<typeof createTabStrip>[0] {
  return {
    active: () => currentTab()?.id,
    name: tabName,
    offer: tab => hasOffer(tab.id),
    chat: sessionInfo,
    isHost: tab => mixedBridge() && isHostTabId(tab.id),
    closeBlock: relayBlock,
    newBlock: newTabBlock,
    canMove: tab => typeof bridge().move === 'function' && (!isHostTabId(tab.id) || hostSupports('remote-browser-page')),
    canMute: () => typeof bridge().mute === 'function',
    select: selectTabNow,
    close: tab => { void closeTab(tab); },
    mute: tab => { void setTabMuted(tab, !tab.muted); },
    move: (tab, toIndex) => { void moveTab(tab, toIndex); },
    newTab: () => { void newTab(); },
    refresh: () => { if (ui) { paint(); schedule(); } },
    // Apply pending close state now and recompute relayBlock from current conditions when restoring the lock.
    paintClose: (tab, button) => closeBusy.paint(tab().id, 'close', button, () => !relayBlock(tab())),
    paintPlus: button => newTabBusy.paint(button),
  };
}

/** Hide menus and dragging for unavailable tab actions on web or connected desktops. Return the bridge method or undefined. */
const tabAction = {
  pin: () => bridge().pin?.bind(bridge()),
  mute: () => bridge().mute?.bind(bridge()),
  move: () => bridge().move?.bind(bridge()),
  duplicate: () => bridge().duplicate?.bind(bridge()),
  reopen: () => (hostOps(tabSideHost()) ? bridge().reopenClosed?.bind(bridge()) : undefined),
  keep: () => bridge().keep?.bind(bridge()),
};

async function setTabKeep(tab: PreviewTab, on: boolean) {
  const keep = tabAction.keep();
  if (!keep || refused(tab)) return;
  try { await keep(tab.id, on); } catch (reason) { fail(reason); }
}

async function setTabPinned(tab: PreviewTab, on: boolean) {
  const pin = tabAction.pin();
  if (!pin || refused(tab)) return;
  try { await pin(tab.id, on); } catch (reason) { fail(reason); }
}

async function setTabMuted(tab: PreviewTab, on: boolean) {
  const mute = tabAction.mute();
  if (!mute || refused(tab)) return;
  try { await mute(tab.id, on); } catch (reason) { fail(reason); }
}

async function moveTab(tab: PreviewTab, toIndex: number) {
  const move = tabAction.move();
  if (!move || refused(tab)) return;
  try { await move(tab.id, toIndex); } catch (reason) { fail(reason); }
}

async function duplicateTab(tab: PreviewTab) {
  const duplicate = tabAction.duplicate();
  if (!duplicate || refused(tab)) return;
  try { adoptUnlessPinnedElsewhere(await duplicate(tab.id)); localNotice = ''; } catch (reason) { localNotice = messageOf(reason); }
  paint();
  schedule();
}

/** Open a blank tab then immediately move it to the right of this one. Host tabs use host creation and indices. Keep the new tab if moving fails. */
async function openTabRightOf(tab: PreviewTab) {
  await newTabBusy.run(async () => {
    const move = tabAction.move();
    const block = newTabBlock();
    if (!ui || !move) return;
    if (block) { localNotice = block; paint(); return; }
    localNotice = '';
    try {
      const list = tabsByKey.get(tab.projectKey) ?? [];
      const opened = isHostTabId(tab.id) ? await openOnHost(tab.projectKey, tab.folder, '') : await bridge().open(tab.projectKey, tab.folder, '');
      adopt(opened);
      const at = (tab.order ?? list.filter(other => isHostTabId(other.id) === isHostTabId(tab.id)).findIndex(other => other.id === tab.id)) + 1;
      if (at > 0 && at !== opened.order) await move(opened.id, at);
    } catch (reason) { localNotice = messageOf(reason); }
    paint();
    schedule();
    ui?.address.focus();
  });
}

/** Close eligible tabs sequentially using close button rules, excluding read-only relay tabs. */
async function closeTabs(tabs: PreviewTab[]) {
  for (const tab of tabs) if (!relayBlock(tab)) await closeTab(tab);
}

/** Close Others and Close Right skip pinned tabs without close buttons and potentially active agent tabs. Close these individually or via group headers. */
const bulkClosable = (tab: PreviewTab): boolean => !tab.pinned && !tab.ownerSessionId && !relayBlock(tab);

/** Reopen from the menu or Cmd+Shift+T. Show only a hint when nothing is closed. */
/** Reopen up to count tabs newest first, using the closure count for request cleanup notices. Select the last reopened tab. */
async function reopenClosedTab(count = 1) {
  const reopen = tabAction.reopen();
  const target = browserTarget();
  if (!ui || !reopen || !target.key || !target.folder) return;
  const block = newTabBlock();
  if (block) { localNotice = block; paint(); return; }
  try {
    let last: PreviewTab | null = null;
    for (let index = 0; index < count; index++) {
      const tab = await reopen(target.key, target.folder);
      if (!tab) break;
      last = tab;
    }
    if (last) { adoptUnlessPinnedElsewhere(last); localNotice = ''; } else { tidied = null; toast(t('browser.tabs.noClosed'), 3000); }
  } catch (reason) { localNotice = messageOf(reason); }
  paint();
  schedule();
}

// Bind lazy panel readers and actions for takeover and download rows (browser-line-rows.ts) once at load.
setLineRowsDeps({
  setNotice: text => { localNotice = text; },
  invalidateLines: () => { linesSignature = ''; },
  paint: () => paint(),
  paintLines: tab => paintLines(tab),
  button: (label, className) => button(label, className),
  libraryHandle: () => (ui && librarySource() ? ui.library : undefined),
  refused: tab => refused(tab),
  relayTab: tab => relayTab(tab),
  relayBlock: tab => relayBlock(tab),
  toast: (message, duration) => toast(message, duration),
  tunnelTab: tab => tunnelTab(tab),
  findTab: id => findTab(id),
});

/** paintLineRows in browser-line-rows.ts uses per-type signatures to rebuild only changed rows under tabs. Preserve prompt input during download updates. */
function paintLines(tab: PreviewTab | undefined) {
  if (!ui) return;
  const notice = localNotice || tab?.notice || '';
  const signature = lineRowsSignature(tab, notice, tidied, ui.vault.signature(tab));
  if (signature === linesSignature) return;
  linesSignature = signature;
  const { vault } = ui;
  // Show request-end AI tab closure notices only for the displayed project and allow reopening.
  const kept = tidied && tidied.projectKey === ui.key ? tidied : null;
  const count = kept?.count ?? 0;
  paintLineRows({
    list: ui.lines, tab, notice, vaultSig: vault.signature(tab), vaultRows: () => vault.rows(tab),
    tidied: kept ? { count, limit: kept.limit, reopen: tabAction.reopen() ? () => { tidied = null; linesSignature = ''; void reopenClosedTab(count); } : undefined } : null,
  });
  schedule();
}

function paintConsole() {
  if (!ui) return;
  paintConsoleList({
    list: ui.consoleList, tab: currentTab(), open: consoleOpen, entries: consoleEntries, picked: consolePicked,
    aimBlock: () => { const blocked = takeAim(); return typeof blocked === 'string' ? blocked : ''; },
    setBlock: text => { consoleBlock = text; },
    button, insert: opener => { void insertConsole(opener); }, repaint: paintConsole, schedule,
  });
}

/** Show empty state and suggestions in the placeholder when no tabs remain. */
function paintEmpty() {
  if (!ui) return;
  const tab = currentTab();
  // Errors take precedence over remote frames. Stop frames for the error screen and resume rendering below on recovery.
  if (tab && relayTab(tab) && !tab.loadError) { paintRelay(tab); return; }
  stopRelay();
  if (tab) {
    if (paintLoadError(ui.stage, tab, { block: relayBlock(tab), external: !(relayTab(tab) && localUrl(tab.url)) }, message => toast(message, 4000))) schedule();
    return;
  }
  // When the focused conversation has no visible tab, explain that first without substituting another conversation's tab.
  renderEmpty({ stage: ui.stage, closed: localNotice === null, noSessionTab: !!focusSessionId() && (tabsByKey.get(ui.key)?.length ?? 0) > 0, groups: candidateGroups(), block: candidateBlock, submit: url => { void submit(url); } });
}

/** Open a shared menu below the toolbar button. The document observer (watch) rechecks view overlap. */
function openFromButton(groups: MenuGroup[], anchor: HTMLElement) {
  openContextMenu(groups, anchor);
}

function openMore() {
  if (!ui) return;
  const tab = currentTab();
  const key = ui.key;
  const groups: MenuGroup[] = [];
  if (tab) {
    const widthBlock = relayBlock(tab);
    groups.push([widthMenuItem(plainLabel(t('browser.panel.menuWidth')), tab.width ?? null, widthBlock, width => { if (!refused(tab)) void bridge().setWidth(tab.id, width).catch(fail); })]);
    // Offer find, zoom and print only for supported bridge methods. Omit on captured tabs, web and connected windows without support.
    const pageBridge = basicsBridge(tab);
    groups.push(...pageMoreGroups(tab, pageBridge, typeof pageBridge?.find === 'function' && typeof pageBridge.stopFind === 'function', {
      zoom: step => { void zoomPage(tab, pageBridge, step, relayBlock(tab), fail); }, find: () => { ui?.find.open(); }, print: () => { void printPage(tab, pageBridge, fail); }, pdf: () => { void savePdfPage(tab, pageBridge, fail); },
    }, relayBlock(tab)));
    // Omit DevTools for web and host relay tabs since it opens on the host. External browsing uses this device, so omit unreachable local URLs.
    const outside: MenuItem[] = [];
    if (!relayTab(tab)) {
      outside.push({ label: t('browser.panel.menuDevtools'), shortcut: browserMenuKey('devtools'), run: () => { void bridge().devtools(tab.id).catch(fail); } });
      outside.push({ label: t('browser.panel.menuExternal'), run: () => { void bridge().openExternal(tab.id).catch(fail); } });
    } else if (!localUrl(tab.url)) {
      outside.push({ label: t('browser.remote.menuExternal'), run: () => { void bridge().openExternal(tab.id).catch(fail); } });
    }
    groups.push(outside);
    if (!tab.ownerSessionId && !tunnelTab(tab)) groups.push(shareItems(tab));
    if (pinned) groups.push([{ label: t('browser.panel.unpin'), run: unpinTab }]);
    else groups.push([{ label: t('browser.panel.pin'), run: () => pinTab(tab) }]);
  } else if (pinned) groups.push([{ label: t('browser.panel.unpin'), run: unpinTab }]);
  const clearBlock = relayBlock(tab) || newTabBlock() || (key ? '' : contextText('contextMenu.blocked.busy'));
  // Manage storage mode for this window's browser and external address permissions. Web windows read and change host mode only when the connection supports the web library.
  const manage: MenuItem[] = [];
  if (storageReadable()) {
    manage.push({
      label: t('browser.panel.menuStorageShared'),
      checked: storageModeNow() === 'shared',
      disabled: clearBlock || (storageModeNow() === null || storageSwitching() || librarySideHost() !== tabSideHost() ? contextText('contextMenu.blocked.busy') : undefined) || undefined,
      run: () => { const mode = storageModeNow(); if (!refused(tab) && mode) switchStorage(mode === 'shared' ? 'project' : 'shared', drawDoc(), () => { void refresh(); }, fail); },
    });
  }
  const library = ui.library;
  const moreButton = ui.more;
  if (librarySource()) manage.push({ label: t('browser.library.open'), run: () => { library.open(moreButton); } });
  // Open history and bookmarks in their respective library sheet tabs. Omit for host tabs and unsupported web windows.
  if (libraryHistory()) manage.push({ label: t('browser.library.openHistory'), run: () => { library.open(moreButton, 'history'); } });
  if (ui.bookmarks.available()) manage.push({ label: t('browser.library.openBookmarks'), run: () => { library.open(moreButton, 'bookmarks'); } });
  if (libraryLogins()) manage.push({ label: t('browser.library.openLogins'), run: () => { library.open(moreButton, 'logins'); } });
  const { folder: originsFolder, key: originsKey } = browserTarget();
  manage.push({
    label: t('browser.panel.menuOrigins'),
    disabled: originsFolder ? undefined : t('browser.origins.blocked.none'),
    run: () => { if (originsFolder) openBrowserOrigins(originsFolder, originsKey, drawDoc(), siteSource(originsKey)); },
  });
  groups.push(manage);
  groups.push([{
    label: `${t('browser.panel.menuClearData')}…`,
    danger: true,
    disabled: clearBlock || undefined,
    run: () => {
      if (refused(tab) || dataClearing()) return;
      // Clear only the visible side, host for host tabs and all web windows, local otherwise. browser-storage.ts handles wording and mode confirmation.
      void confirmClearData({ key, doc: drawDoc(), remote: webRelay() || (tab ? isHostTabId(tab.id) : false), tabId: tab?.id, onFail: fail });
    },
  }]);
  openFromButton(groups, ui.more);
}

/** Capture the viewport or a region using the capture button's state rules. */
function openCaptureMenu() {
  if (!ui) return;
  const tab = currentTab();
  const busy = contextText('contextMenu.blocked.busy');
  const blocked = ui.captureButton.disabled;
  openBrowserCaptureMenu({ visibleBlock: blocked ? busy : undefined, areaBlock: blocked ? busy : relayBlock(tab) || undefined, visible: () => { void capture(); }, area: () => { void startArea(); } }, ui.captureMore);
}

/** Up to five sharing candidates from this project folder, open pane conversations first and recent ones next. */
function shareChoices(key: string): Array<{ id: string; title: string }> {
  const keyOf = (root: string) => targetOfFolder(root).key;
  const sessions = (app.snapshot?.sessions ?? []).filter(summary => !summary.temporary);
  const same = sessions.filter(summary => keyOf(summary.sourceRoot ?? summary.projectPath) === key);
  const open = new Set(sessionPanes().map(pane => paneSession(pane)?.id).filter((id): id is string => Boolean(id)));
  const ordered = [...same.filter(summary => open.has(summary.id)), ...same.filter(summary => !open.has(summary.id)).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))];
  return ordered.slice(0, 5).map(summary => ({ id: summary.id, title: summary.title || t('browser.panel.untitledChat') }));
}

/**
 * The user tab sharing action disables active sharing or opens a conversation picker on click.
 * Fetch candidates only on invocation (run) since this scans all conversations.
 */
function shareItems(tab: PreviewTab): MenuItem[] {
  const share = (sessionId: string | null) => { if (refused(tab)) return; void bridge().share(tab.id, sessionId).catch(fail); };
  if (tab.sharedSessionId) return [{ label: t('browser.panel.shareOff', { title: sessionInfo(tab.sharedSessionId).title }), run: () => share(null) }];
  return [{
    label: `${plainLabel(t('browser.panel.shareMenu'))}…`,
    run: ctx => {
      const choices = shareChoices(tab.projectKey);
      if (!choices.length) { toast(t('browser.panel.shareNone'), 4000); return; }
      openContextMenu([choices.map((choice): MenuItem => ({ label: choice.title, run: () => share(choice.id) }))], { x: ctx.x, y: ctx.y }, { source: ctx.source, target: ctx.target });
    },
  }];
}

/** In connected windows, open the local tunnel tab's URL in a host tab and select it. */
async function openTabOnHost(tab: PreviewTab) {
  const target = browserTarget();
  if (!ui || !target.key || !target.folder) return;
  localNotice = '';
  try { adopt(await openOnHost(target.key, target.folder, tab.url)); } catch (reason) { localNotice = messageOf(reason); }
  paint();
  schedule();
}

/**
 * Context menu groups for .browser-tab[data-tab-id], registered once per strip by context-menu-panels.ts.
 * Use the strip's latest tab snapshot without lookup. The synchronous provider only selects close targets from the list. Defer IPC until click.
 * AI tabs support pinning, duplication, dragging and closed history like user tabs. Duplicate and reopen create user tabs. Omit reload and sharing. Tunnel tabs replace sharing with opening on the host.
 * Omit unsupported bridge actions in web and connected windows.
 */
export function browserTabMenuGroups(item: Element): MenuGroup[] | null {
  const tab = ui?.tabs.tabOf(item);
  if (!tab) return null;
  const owned = Boolean(tab.ownerSessionId);
  const tunnel = tunnelTab(tab);
  if (tunnel && !owned && (!mixedBridge() || !hostSupports('remote-browser') || (!inputOpen() && inputBlockReason()))) return null;
  const block = relayBlock(tab);
  const blank = !tab.url || tab.url === 'about:blank';
  const busy = contextText('contextMenu.blocked.busy');
  const list = tabsByKey.get(tab.projectKey) ?? [];
  const at = list.findIndex(other => other.id === tab.id);
  const first: MenuItem[] = [];
  const address: MenuItem[] = [];
  const share: MenuItem[] = [];
  if (!owned) {
    if (tunnel) first.push({ label: t('browser.remote.openOnHost'), icon: 'monitor', disabled: blank ? busy : undefined, run: () => { void openTabOnHost(tab); } });
    first.push({ label: t('browser.panel.reload'), icon: 'arrows-clockwise', disabled: block || undefined, run: () => { void act({ action: 'reload' }, tab); } });
  }
  // Include copy URL and external opening on AI tabs too since ownership does not affect read actions.
  if (!blank) address.push({ label: panelsContextText('contextMenu.panels.browser.copyAddress'), icon: 'copy', run: () => copyText(tab.url) });
  if (!relayTab(tab)) address.push({ label: t('browser.panel.menuExternal'), icon: 'arrow-square-out', run: () => { void bridge().openExternal(tab.id).catch(fail); } });
  else if (!localUrl(tab.url)) address.push({ label: t('browser.remote.menuExternal'), icon: 'arrow-square-out', run: () => { void bridge().openExternal(tab.id).catch(fail); } });
  if (!owned && !tunnel) share.push(...shareItems(tab));
  // Offer supported takeover or handback according to agent or shared tab state, plus keeping agent tabs after completion.
  const cowork: MenuItem[] = [];
  if (takeoverAction(tab)) {
    if (tab.takeover) cowork.push({ label: t('browser.tabs.giveBack'), icon: 'arrow-bend-up-left', disabled: tab.takeover.state === 'starting' ? t('browser.panel.takeoverStarting') : block || undefined, run: () => { void setTabTakeover(tab, false); } });
    else if (owned || tab.sharedSessionId) cowork.push({ label: t('browser.tabs.takeover'), icon: 'user', disabled: block || undefined, run: () => { void setTabTakeover(tab, true); } });
  }
  if (owned && tabAction.keep() && hostTabOps(tab.id)) cowork.push({ label: t('browser.tabs.keep'), checked: Boolean(tab.keep), disabled: block || undefined, hint: t('browser.tabs.keepHint'), run: () => { void setTabKeep(tab, !tab.keep); } });
  // Include only tab management actions supported by this bridge.
  const manage: MenuItem[] = [];
  const newBlock = newTabBlock() || block;
  if (tabAction.move() && hostTabOps(tab.id)) manage.push({ label: t('browser.tabs.newRight'), icon: 'plus', disabled: newBlock || undefined, run: () => { void openTabRightOf(tab); } });
  if (tabAction.duplicate() && hostTabOps(tab.id)) manage.push({ label: t('browser.tabs.duplicate'), icon: 'copy', disabled: block || undefined, run: () => { void duplicateTab(tab); } });
  if (tabAction.pin() && hostTabOps(tab.id)) manage.push({ label: tab.pinned ? t('browser.tabs.unpinFront') : t('browser.tabs.pinFront'), icon: 'map-pin', disabled: block || undefined, run: () => { void setTabPinned(tab, !tab.pinned); } });
  if (tabAction.mute() && hostTabOps(tab.id)) manage.push({ label: tab.muted ? t('browser.tabs.unmute') : t('browser.tabs.mute'), icon: 'speaker-simple-high', disabled: block || undefined, run: () => { void setTabMuted(tab, !tab.muted); } });
  // Offer close actions only where permitted, excluding read-only relay tabs. Pinned tabs lack a close button but allow menu closure.
  const others = list.filter(other => other.id !== tab.id && bulkClosable(other));
  const right = at < 0 ? [] : list.slice(at + 1).filter(bulkClosable);
  const close: MenuItem[] = [{ label: t('browser.panel.closeTab'), icon: 'x', disabled: block || undefined, shortcut: browserMenuKey('close-tab'), run: () => { void closeTab(tab); } }];
  close.push({ label: t('browser.tabs.closeOthers'), icon: 'x-circle', disabled: others.length ? undefined : t('browser.tabs.noOthers'), run: () => { void closeTabs(others); } });
  close.push({ label: t('browser.tabs.closeRight'), icon: 'x-circle', disabled: right.length ? undefined : t('browser.tabs.noRight'), run: () => { void closeTabs(right); } });
  if (tabAction.reopen()) close.push({ label: t('browser.tabs.reopen'), icon: 'arrow-bend-up-left', disabled: newTabBlock() || undefined, shortcut: reopenShortcut(), run: () => { void reopenClosedTab(); } });
  return [first, address, share, cowork, manage, windowPlaceItems(), close];
}

/**
 * Agent group header (.browser-tab-group-head[data-group]) menu for collapsing, expanding and closing the group.
 * Include only tabs rendered under this header and eligible for the close button.
 */
function groupHeadMenuGroups(head: Element): MenuGroup[] | null {
  const sessionId = (head as HTMLElement).dataset.group;
  if (!ui || !sessionId) return null;
  const members = ui.tabs.groupMembers(sessionId);
  const closable = members.filter(tab => !relayBlock(tab));
  const collapsed = groupCollapsed(sessionId);
  return [
    [{ label: collapsed ? t('browser.tabs.groupExpand') : t('browser.tabs.groupCollapse'), icon: collapsed ? 'caret-down' : 'caret-right', run: () => { toggleGroup(sessionId); if (ui) { paint(); schedule(); } } }],
    [{ label: t('browser.tabs.groupCloseAll'), icon: 'x', disabled: closable.length ? undefined : t('browser.tabs.noClosable'), run: () => { void closeTabs(closable); } }],
  ];
}

/** Show separate window menus only in local windows with desktop bridge support. */
function windowAvailable(): boolean {
  return Boolean(windowBridge()) && !webRelay();
}

/** Offer moving to a separate window from the panel or returning from that window. Return an empty group if unsupported. */
function windowPlaceItems(): MenuItem[] {
  if (!windowAvailable()) return [];
  if (surface === 'window') return [{ label: t('browser.window.giveBack'), run: () => giveBackWindow() }];
  return [{ label: t('browser.window.menuMove'), icon: 'monitor', disabled: opening || child ? t('browser.window.busy') : undefined, run: () => { void openWindow(); } }];
}

/** Sync the separate header, title and app panel notice immediately after follow or pin changes. pinTab and unpinTab already repaint when ui exists. */
function repaintWindow() {
  paintWindowChrome(currentTab());
  paintNotice();
}

/**
 * Context menu for .browser-window-header registered by context-menu-panels.ts.
 * Follow current conversation (checked, click to unpin), pin tab, return to panel or move to primary display. Return null outside a separate window.
 */
export function browserWindowHeaderMenuGroups(): MenuGroup[] | null {
  if (!windowAvailable() || surface !== 'window') return null;
  const tab = currentTab();
  const follow: MenuItem[] = [
    { label: t('browser.window.menuFollow'), checked: !pinned && !heldChromeTab(), run: () => { if (pinned || heldChromeTab()) { releaseChromeHold(); if (pinned) unpinTab(); repaintWindow(); } } },
    {
      label: t('browser.panel.pin'),
      checked: Boolean(pinned || heldChromeTab()),
      disabled: tab ? undefined : t('browser.window.noTab'),
      run: () => { const shown = currentTab(); if (shown) { pinTab(shown); repaintWindow(); } },
    },
  ];
  return [follow, [{ label: t('browser.window.giveBack'), run: () => giveBackWindow() }, { label: t('browser.window.menuToPrimary'), run: () => moveBrowserWindowToPrimary() }]];
}

/**
 * App panel .browser-window-notice menu for raising the window, returning to panel and copying the visible tab URL
 * (disabled without a tab or for about:blank). Return null outside separate window mode.
 */
export function browserWindowNoticeMenuGroups(): MenuGroup[] | null {
  if (!windowAvailable() || surface !== 'window') return null;
  const tab = currentTab();
  const url = tab?.url ?? '';
  const blank = !url || url === 'about:blank';
  return [
    [{ label: t('browser.window.front'), run: () => frontWindow() }, { label: t('browser.window.giveBack'), run: () => giveBackWindow(document) }],
    [{ label: panelsContextText('contextMenu.panels.browser.copyAddress'), icon: 'copy', disabled: blank ? t('browser.window.noTab') : undefined, run: () => { const shown = currentTab(); if (shown?.url && shown.url !== 'about:blank') copyText(shown.url); } }],
  ];
}

function fail(reason: unknown) { localNotice = messageOf(reason); paint(); }

// Browser actions for find, zoom, printing and page menus.

/**
 * Insert page selections up to 1,500 characters directly as quoted lines (> prefix) plus a source line without an edit preview.
 * Attach longer selections as a single Markdown quote chip. Without attachText, keep the edit preview followed by composer text.
 */
function quoteSelection(text: string, source?: { url: string; title: string }) {
  const tab = withQuoteSource(currentTab(), source);
  if (!ui || !tab || !text.trim()) return;
  const got = takeAim();
  if (typeof got === 'string') { toast(got, 4000); return; }
  if (text.length <= SELECTION_INLINE_MAX) { void putSelectionInline(got, tab, text); return; }
  if (chipsAvailable()) { void attachSelectionChip(got, tab, text); return; }
  const head = t('browser.quote.selectionHead', { url: quoteSource(tab) || t('browser.quote.noUrl'), time: new Date().toLocaleString() });
  openInsertPreview({ title: t('browser.pageMenu.quoteTitle'), text: browserQuote(head, [text]), aim: got, opener: ui.root, images: [], notes: [], done: () => undefined });
}

/** Attachment chips require lair:attach-text. Otherwise use composer text. */
function chipsAvailable(): boolean {
  return typeof window.lair.attachText === 'function';
}

/** Return a blocking reason or empty text. The receiving conversation must be unchanged and input enabled. */
function deliverProblem(target: Aim): string {
  const problem = aimProblem(target);
  if (problem) return problem;
  return inputOpen() ? '' : inputBlockReason();
}

/** Append short selections as quotes without an edit preview. */
async function putSelectionInline(target: Aim, tab: PreviewTab, text: string) {
  const problem = deliverProblem(target);
  if (problem) { toast(problem, 4000); return; }
  const body = selectionInline(text, quoteSource(tab) || t('browser.quote.noUrl'), tab.title);
  if ((drafts.get(target.sessionId)?.text.length ?? 0) + body.length + 2 > COMPOSER_MAX) { toast(t('browser.panel.previewTooLong'), 4000); return; }
  const pane = aimPane(target.paneId);
  if (pane && pane !== focusedPane()) focusPane(pane);
  if (aimProblem(target) || !await fillComposer(target.sessionId, body)) { toast(aimProblem(target) || t('browser.panel.previewFailed'), 4000); return; }
  toast(t('browser.panel.inserted', { aim: aimTitle(target) }), 3500);
}

/** Attach long selections as one Markdown chip with URL, title, timestamp and quote. Record source kind selection. */
async function attachSelectionChip(target: Aim, tab: PreviewTab, text: string) {
  const problem = deliverProblem(target);
  if (problem) { toast(problem, 4000); return; }
  const pane = aimPane(target.paneId);
  if (!pane) return;
  // Do not interrupt attachment preparation held by another attachment (such as element annotations) or send, or release another operation's lock.
  const sessionId = target.sessionId;
  if (app.attachmentBusy.has(sessionId) || app.sending.has(sessionId) || app.pending.has(sessionId) || app.stopping.has(sessionId)) { toast(t('browser.panel.pickBusy'), 4000); return; }
  const left = attachSlotsOf(pane);
  if (left < 1) { toast(t('browser.panel.pickNoSlots', { need: 1, left }), 6000); return; }
  if (pane !== focusedPane()) focusPane(pane);
  try {
    await attachTextWithSource(target.sessionId, 'browser-selection.md', selectionMarkdown(text, quoteSource(tab) || t('browser.quote.noUrl'), tab.title),
      { tabId: tab.id, url: tab.url, title: tab.title, kind: 'selection' });
    toast(t('browser.panel.selectionChip', { aim: aimTitle(target) }), 3500);
  } catch (reason) { toast(t('browser.panel.chipFailed', { reason: messageOf(reason) }), 5000); }
}

/** screen.browser-zoom uses the panel zoom bridge call. Throw if zoom is unavailable. */
export async function zoomTabForAi(tab: PreviewTab, step: PreviewZoomStep): Promise<void> {
  const lair = basicsBridge(tab);
  if (!lair?.zoom) throw unsupportedTabAction();
  await lair.zoom(tab.id, step);
}

/**
 * For visible tabs, screen.browser-find uses the visible find bar with text and counts. Empty text ends the search (null).
 * Search hidden tabs via browser-find.ts without opening the panel. On timeout found is null. Retrieve late results by findId.
 */
export async function findInTabForAi(tab: PreviewTab, text: string, forward: boolean, next: boolean, sessionId: string): Promise<AiFindOutcome | null> {
  const lair = basicsBridge(tab);
  if (!lair?.find || !lair.stopFind) throw unsupportedTabAction();
  if (ui && current && alive(current) && currentTab()?.id === tab.id) return ui.find.search(tab, text, forward, next, sessionId);
  return searchHiddenForAi(lair, tab, text, forward, next, sessionId);
}

// User attachments from element selection, console and capture to the composer.

interface Picked { pick: PreviewPick; note: string }

/** Number of elements collected at once. */
const PICK_MAX = 20;
/** Composer and service input limit of 50,000 characters. */
const COMPOSER_MAX = 50_000;
/** Insert selections up to this length directly as quotes without an edit preview. */
const SELECTION_INLINE_MAX = 1500;
/** Prevent overlapping insertions while attaching element annotation chips. */
let insertingPicks = false;

let aim: Aim | null = null;
/** Tab with picking enabled, or null when disabled. */
let picking: string | null = null;
/** True for region picking. Region and element picking are mutually exclusive. */
let pickArea = false;
/** Lock the region capture tab and destination (conversation or board) at start. Consume and clear on release (browser-area.ts). */
const areaGoals = createAreaGoals<Aim>({ bridge, problem: aimProblem, title: target => aimTitle(target), toast, flash: flashLine });
let picks: Picked[] = [];
const consolePicked = new Set<number>();
let engineSignature = '';
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let attachReady = false;

/** Last blocking text rendered for console insertion. Repaint the console list only on change. */
let consoleBlock = '';

/** browser-aim.ts selects the receiving conversation. */
function takeAim(): Aim | string {
  const tab = currentTab();
  return chooseAim(tab ? ownersOf(tab) : [], pinned?.paneId);
}

const aimTitle = (target: Aim) => sessionInfo(target.sessionId).title;

function subscribeAttach() {
  if (attachReady) return;
  attachReady = true;
  const lair = bridge();
  // Immediately recheck picking overlay and buttons on device permission changes. Ignore without a panel.
  onInputOpenChange(() => { if (ui) paint(); });
  lair.onPick(pick => {
    if (picking !== pick.tabId) return;
    if (picks.length >= PICK_MAX) { toast(t('browser.panel.pickMax', { n: PICK_MAX }), 3000); return; }
    picks.push({ pick, note: '' });
    paintTray();
  });
  lair.onPickEnd(tabId => {
    if (picking !== tabId) return;
    picking = null;
    pickArea = false;
    if (ui) paint();
  });
  lair.onArea(event => { void areaGoals.finish(event.tabId, event.image ? { dataUrl: event.image, name: imageName('area-') } : null); });
  lair.onPickToggle(tabId => {
    if (ui && currentTab()?.id === tabId && !ui.pickButton.disabled) void togglePick();
  });
  lair.onReopenShortcut?.(tabId => { if (ui && currentTab()?.id === tabId) void reopenClosedTab(); });
  lair.onBookmarkShortcut?.(tabId => { if (ui && currentTab()?.id === tabId && !ui.star.hidden) void toggleBookmark(); });
  // Show Open in Browser once in the terminal pane header on first local URL detection. panes.ts renders the header.
  lair.onDetected(event => {
    if (dismissed.has(event.terminalId) || detected.has(event.terminalId)) return;
    detected.set(event.terminalId, { folder: event.folder, url: event.url });
    scheduleRender();
  });
}

/** Recheck toolbar buttons and tray on every target pane change (sync). */
function paintAttach(tab: PreviewTab | undefined) {
  if (!ui) return;
  const got = takeAim();
  const blocked = typeof got === 'string' ? got : '';
  // Block read-only relay picking for the same reason as input.
  const pickBlocked = blocked || relayBlock(tab);
  const captureBlocked = blocked;
  const element = Boolean(picking) && !pickArea;
  ui.pickButton.classList.toggle('is-open', element);
  ui.pickButton.setAttribute('aria-pressed', String(element));
  ui.pickButton.disabled = !picking && (!tab || Boolean(pickBlocked));
  ui.pickButton.title = picking ? t('browser.panel.pickEnd') : pickBlocked || t('browser.panel.pickHint', { key: pickKeyLabel() });
  ui.captureButton.disabled = !tab || Boolean(captureBlocked);
  ui.captureButton.title = captureBlocked || t('browser.panel.captureHint');
  ui.captureMore.disabled = ui.captureButton.disabled;
  ui.captureMore.classList.toggle('is-open', Boolean(picking) && pickArea);
  ui.captureMore.title = captureBlocked || (picking && pickArea ? t('browser.panel.areaPicking') : t('browser.panel.captureModeHint'));
  if (blocked !== consoleBlock) { consoleBlock = blocked; paintConsole(); }
  // Stop picking and notify if the receiving conversation disappears.
  // If the device becomes read-only, stop relay picking including regions for the same reason. Local tabs have empty relayBlock and remain unaffected.
  const relayStop = tab && picking === tab.id ? relayBlock(tab) : '';
  if (element && aimProblem(aim)) {
    flashLine(blocked || aimProblem(aim));
    void stopPick().then(() => { if (ui) paint(); });
  } else if (relayStop) {
    flashLine(relayStop);
    void stopPick().then(() => { if (ui) paint(); });
  }
  paintTray();
  ui.choice.paint();
}

async function togglePick() {
  const tab = currentTab();
  if (!tab || !ui) return;
  if (picking) { await stopPick(); paint(); return; }
  const got = takeAim();
  if (typeof got === 'string') { toast(got, 4000); return; }
  // If collected elements target another conversation than the new tab, require handling them first without moving or clearing them.
  if (picks.length && aim && !aimProblem(aim) && got.sessionId !== aim.sessionId) { flashLine(t('browser.panel.picksPending')); return; }
  // Keep the target when elements remain and the recipient matches. Otherwise lock a new target and clear old elements.
  if (!picks.length || aimProblem(aim)) { aim = got; picks = []; }
  picking = tab.id;
  pickArea = false;
  paint();
  // Relay tabs use pick-at over the image without enabling host picking mode.
  if (relayTab(tab)) { if (relayView?.tabId === tab.id) relayView.releasePress?.(); return; }
  try { await bridge().pick(tab.id, true); } catch (reason) { picking = null; fail(reason); }
}

async function stopPick() {
  const tabId = picking;
  const area = pickArea;
  picking = null;
  pickArea = false;
  if (!tabId) return;
  if (relayId(tabId)) {
    // For relay tabs, remove only the image overlay. No host notification is needed.
    if (area) areaGoals.clear();
    relayView?.syncPick();
    return;
  }
  await (area ? bridge().area(tabId, false) : bridge().pick(tabId, false)).catch(() => undefined);
}

/** Picking shortcut (Cmd+Shift+C or Ctrl+Shift+C) implemented in browser-pick-key.ts. */
const onPickKey = createPickKey({ root: () => ui?.root, button: () => ui?.pickButton, toggle: () => { void togglePick(); } });
document.addEventListener('keydown', onPickKey, true);

/** browser-pick-tray.ts manages the selected element tray and its signature. */
const pickTray = createPickTray({
  tray: () => ui?.tray ?? null,
  picks: () => picks,
  removePick: item => { picks = picks.filter(other => other !== item); },
  aim: () => aim,
  aimProblem,
  aimTitle,
  picking: () => picking,
  pickArea: () => pickArea,
  chipsAvailable,
  busy: () => insertingPicks,
  insertPicks: () => { void insertPickChips(); },
  insertPicksText,
  tabOf: findTab,
  stage: () => ui?.stage,
  schedule,
});
const paintTray = () => pickTray.paint();

async function insertPickChips() {
  const target = aim;
  if (!target || !picks.length || insertingPicks) return;
  const problem = deliverProblem(target);
  if (problem) { toast(problem, 4000); return; }
  const sessionId = target.sessionId;
  if (app.attachmentBusy.has(sessionId) || app.sending.has(sessionId) || app.pending.has(sessionId) || app.stopping.has(sessionId)) { toast(t('browser.panel.pickBusy'), 4000); return; }
  // Hold one attachment preparation flag across Markdown, images and notes. Block sends and other attachments until done. Calculate slots only after acquisition.
  insertingPicks = true;
  setAttachmentBusy(sessionId, true);
  scheduleRender();
  try {
    const pane = aimPane(target.paneId);
    if (!pane) return;
    const batch = picks.slice();
    if (!batch.length) return;
    const need = 1 + batch.filter(item => item.pick.image).length;
    const left = attachSlotsOf(pane);
    if (left < need) { toast(t('browser.panel.pickNoSlots', { need, left }), 6000); return; }
    const memo = pickMemoLines(batch);
    if ((drafts.get(sessionId)?.text.length ?? 0) + memo.length + 2 > COMPOSER_MAX) { toast(t('browser.panel.previewTooLong'), 4000); return; }
    if (pane !== focusedPane()) focusPane(pane);
    const first = batch[0].pick;
    try {
      await attachTextWithSource(sessionId, 'browser-elements.md', pickNotesMarkdown(batch.map(item => item.pick)) + await pickTray.diagnostics(first.tabId),
        { tabId: first.tabId, url: first.url, title: findTab(first.tabId)?.title ?? '', kind: 'pick' }, { held: true });
    } catch (reason) { toast(t('browser.panel.chipFailed', { reason: messageOf(reason) }), 5000); return; }
    // The Markdown chip is attached by now. Leave failed images and notes in the tray for retry.
    const imageFailed: Picked[] = [];
    for (const item of batch) {
      const dataUrl = item.pick.image;
      if (!dataUrl) continue;
      try { if (!await bridge().attachImage(sessionId, { dataUrl, name: imageName('element-') })) imageFailed.push(item); } catch { imageFailed.push(item); }
    }
    if (batch.some(item => item.pick.image)) await refreshAllAndWait();
    const memoFailed = Boolean(memo) && !await fillComposer(sessionId, memo);
    const kept = batch.filter(item => imageFailed.includes(item) || (memoFailed && item.note.trim()));
    if (!memoFailed) for (const item of kept) item.note = '';
    picks = picks.filter(item => !batch.includes(item) || kept.includes(item));
    pickTray.clearSignature();
    if (picks.length) { if (ui) paint(); }
    else void stopPick().then(() => { if (ui) paint(); });
    if (kept.length) toast(`${memoFailed ? `${t('browser.panel.pickMemoFailed')} ` : ''}${t('browser.panel.pickKept', { n: kept.length })}`, 6000);
    else toast(t('browser.panel.inserted', { aim: aimTitle(target) }), 3500);
  } finally {
    await refreshAllAndWait();
    setAttachmentBusy(sessionId, false);
    insertingPicks = false;
    scheduleRender();
  }
}

/** The second tray button retains text insertion via editable preview, attaching only images. */
function insertPicksText(opener: HTMLElement, diagnostics: string) {
  if (!aim || !picks.length) return;
  const images = picks.map(item => item.pick.image).filter((image): image is string => Boolean(image));
  openInsertPreview({
    title: t('browser.panel.pickPreviewTitle'), text: picksText(picks) + diagnostics, aim, opener, images,
    notes: [t('browser.panel.pickNoteImage'), t('browser.panel.pickNoteText')],
    done: () => { picks = []; pickTray.clearSignature(); void stopPick().then(() => { if (ui) paint(); }); },
  });
}

async function insertConsole(opener: HTMLElement) {
  const tab = currentTab();
  if (!tab) return;
  const chosen = consoleEntries.filter(entry => consolePicked.has(entry.seq));
  const entries = chosen.length ? chosen : consoleEntries.filter(entry => entry.level !== 'warning');
  if (!entries.length) { toast(t('browser.panel.consoleNoLines'), 3000); return; }
  const got = takeAim();
  if (typeof got === 'string') { toast(got, 4000); return; }
  openInsertPreview({
    title: t('browser.panel.consolePreviewTitle'), text: consoleText(tab.url, entries), aim: got, opener, images: [],
    notes: [t('browser.panel.consoleNote')],
    done: () => { consolePicked.clear(); if (ui) paintConsole(); },
  });
}

interface InsertPreview { title: string; text: string; aim: Aim; opener: HTMLElement; images: string[]; notes: string[]; done: () => void; error?: string }

/** Use the failure log preview dialog layout with one text field. Recheck the target at insertion and append to the composer. */
function openInsertPreview(options: InsertPreview) {
  const { aim: target } = options;
  // Mount in the initiating separate document so the user can see it even when the main body is out of view.
  const frame = openFrame(options.title, 'browserInsert', options.opener, true, options.opener.ownerDocument ?? drawDoc());
  const line = (text: string, warn = false) => node('p', `lair-wt-note${warn ? ' lair-wt-error' : ''}`, text);
  const aimLine = line('');
  const area = node('textarea', 'lair-wt-input pr-create-body gh-textarea');
  area.rows = 14;
  area.value = options.text;
  area.setAttribute('aria-label', t('browser.panel.previewTextAria'));
  const insert = node('button', 'btn btn-primary');
  insert.type = 'button';
  insert.textContent = t('browser.panel.previewInsert');
  frame.buttons.prepend(insert);
  const status = line(options.error ?? '', true);
  status.hidden = !options.error;
  frame.content.append(aimLine, ...options.notes.map(text => line(text)), area, status);
  const check = () => {
    if (frame.closed()) { clearInterval(timer); return; }
    const problem = aimProblem(target);
    aimLine.textContent = problem || `→ ${aimTitle(target)}`;
    aimLine.classList.toggle('lair-wt-error', Boolean(problem));
    insert.disabled = Boolean(problem);
  };
  const timer = setInterval(check, 500);
  check();
  insert.addEventListener('click', () => { void (async () => {
    check();
    if (insert.disabled) return;
    const text = area.value.trim();
    const fail = (message: string) => { status.textContent = message; status.hidden = false; };
    if (!text) { fail(t('browser.panel.previewEmpty')); return; }
    if (!inputOpen()) { fail(inputBlockReason()); return; }
    const pane = aimPane(target.paneId);
    if (!pane) { check(); return; }
    if ((drafts.get(target.sessionId)?.text.length ?? 0) + text.length + 2 > COMPOSER_MAX) { fail(t('browser.panel.previewTooLong')); return; }
    insert.disabled = true;
    // Focus the receiving pane if needed to bind the composer to its conversation. fillComposer checks the pane and conversation and updates drafts by conversation ID.
    if (pane !== focusedPane()) focusPane(pane);
    if (aimProblem(target) || !await fillComposer(target.sessionId, text)) { insert.disabled = false; fail(aimProblem(target) || t('browser.panel.previewFailed')); return; }
    frame.close();
    let failed = 0;
    for (const dataUrl of options.images) {
      try { if (!await bridge().attachImage(target.sessionId, { dataUrl, name: imageName('element-') })) failed += 1; } catch { failed += 1; }
    }
    if (options.images.length) await refreshAllAndWait();
    options.done();
    toast(failed ? t('browser.panel.insertedPartial', { aim: aimTitle(target), n: failed }) : t('browser.panel.inserted', { aim: aimTitle(target) }), failed ? 5000 : 3500);
  })(); });
}

/**
 * Lock the region capture destination and allow dragging over the page. On release areaGoals.finish delivers the capture.
 * With board from startBoardArea, bypass takeAim and send to the board. Otherwise attach to the target conversation.
 */
async function startArea(board?: { boardId: string; name: string }) {
  const tab = currentTab();
  if (!tab || !ui) return;
  const got = board ? undefined : takeAim();
  if (typeof got === 'string') { toast(got, 4000); return; }
  if (picking) await stopPick();
  areaGoals.begin(tab.id, board ? { kind: 'board', ...board } : { kind: 'chat', target: got as Aim });
  picking = tab.id;
  pickArea = true;
  paint();
  if (relayTab(tab)) { if (relayView?.tabId === tab.id) relayView.releasePress?.(); return; }
  try { await bridge().area(tab.id, true); } catch (reason) { picking = null; pickArea = false; fail(reason); }
}

// Hooks for browser-board.ts expose the visible tab only while the panel is live and support selecting a relay region for the board.
// Register via browser-area.ts to avoid a circular import from the board.
setBoardHooks({
  shownTab: () => (ui && current && alive(current) ? currentTab() : undefined),
  startBoardArea: (boardId, name) => startArea({ boardId, name }),
});

/** Capture the viewport and attach it to the target conversation's composer. */
async function capture() {
  const tab = currentTab();
  if (!tab || !ui) return;
  const got = takeAim();
  if (typeof got === 'string') { toast(got, 4000); return; }
  const button = ui.captureButton;
  button.disabled = true;
  try {
    if (!await bridge().attachImage(got.sessionId, { tabId: tab.id, name: imageName('') })) throw new Error(t('browser.panel.attachNoImage'));
    await refreshAllAndWait();
    flashLine(t('browser.panel.captureAttached', { aim: aimTitle(got) }));
  } catch (reason) {
    toast(t('browser.panel.captureAttachFailed', { reason: messageOf(reason) }), 5000);
  } finally { if (ui) paintAttach(currentTab()); }
}

/** Brief single-line notification below the tabs. */
function flashLine(text: string) {
  if (!ui) return;
  ui.flash.textContent = text;
  ui.flash.hidden = false;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { if (ui) ui.flash.hidden = true; }, 4000);
}

/** Show a toolbar hint for engines without browser tools. User picking and capture work with any engine. */
function paintEngineNote() {
  if (!ui) return;
  const got = takeAim();
  const pane = typeof got === 'string' ? undefined : aimPane(got.paneId);
  const text = engineNoteText(pane && !pane.terminal && !tunnelTab(currentTab()) ? paneSession(pane) : null);
  if (text === engineSignature) return;
  engineSignature = text;
  ui.engine.textContent = text;
  ui.engine.hidden = !text;
}

// Terminal URL detection and local links.

const detected = new Map<string, { folder: string; url: string }>();
/** Keep dismissed hints hidden for the same terminal. */
const dismissed = new Set<string>();

/** Local URL detected by this terminal for the header's Open in Browser action. */
export function detectedUrl(terminalId: string): string | undefined {
  return browserUsable() ? detected.get(terminalId)?.url : undefined;
}

export function dismissDetected(terminalId: string) {
  detected.delete(terminalId);
  dismissed.add(terminalId);
  scheduleRender();
}

/** Open the panel for the pane's working folder and load the URL in a new tab. Return true if handled. */
function openUrlInPane(pane: Pane, url: string, opener: HTMLElement): boolean {
  if (!browserUsable() || app.backendUnavailable || app.restarting) return false;
  const target = targetOf(pane);
  if (!target.key || !target.folder) return false;
  void (async () => {
    try {
      adopt(await bridge().open(target.key, target.folder, url), pane.terminal ? undefined : paneSession(pane)?.id);
      // Focus the target pane because the panel follows focus. Release any pin to show the new tab.
      pinned = null;
      if (!peekPane && livePane(pane) && pane.id !== focusedPane()?.id) focusPane(pane);
      showBrowser(target.folder, opener);
    } catch (reason) { toast(t('browser.panel.openFailed', { reason: messageOf(reason) }), 5000); }
  })();
  return true;
}

/** Terminal pane header's Open in Browser action. */
export function openDetected(pane: Pane, opener: HTMLElement) {
  const terminalId = pane.terminal?.id;
  const found = terminalId ? detected.get(terminalId) : undefined;
  if (!terminalId || !found) return;
  if (openUrlInPane(pane, found.url, opener)) dismissDetected(terminalId);
}

setLocalLinkOpener((url, source) => {
  const pane = sessionPanes().find(item => item.id === source.paneId || (source.terminalId && item.terminal?.id === source.terminalId)) ?? focusedPane();
  return openUrlInPane(pane, url, pane.host ?? document.body);
});

// Web remote view displays captured desktop tabs and forwards input.

interface RelayView {
  state: PanelState;
  tabId: string;
  root: HTMLElement;
  image: HTMLImageElement;
  keys: HTMLTextAreaElement;
  fault: HTMLElement;
  /** Last frame etag. On a match the host returns only same without an image. */
  etag: string | undefined;
  natural: { width: number; height: number } | null;
  /** Consecutive identical frames. */
  same: number;
  /** Expedite the next capture after input. */
  fast: boolean;
  /** Last input time (Date.now). Poll changed frames quickly after recent input. */
  inputAt: number;
  busy: boolean;
  /** Fetch failure stopped the loop pending Retry. */
  failed: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  nextAt: number; // Scheduled timer time based on Date.now.
  /** Serialize input calls, sending each only after the preceding call finishes. */
  queue: Promise<void>;
  /** Sync image overlay, cursor and hint with picking and pickArea. Remove the overlay when disabled. */
  syncPick: () => void;
  /** Send a matching up event for a press still active on the image. */
  releasePress?: () => void;
  /** Remove input listeners and wheel timers when ending the view. */
  unwireInput?: () => void;
  /** Immediately remove the document keydown handler for image picking on view teardown. */
  unwirePick?: () => void;
  /** Document generation and viewport key at capture time for the displayed frame, absent on older hosts. */
  shot: { doc?: number; viewKey?: string };
  /** Consider an AI activity dot only for RELAY_OP_MS after this window first sees the sequence by its own clock. */
  op: { op: AgentOp; at: number } | null;
  /** Track whether any tab update has arrived. Exclude the first action from dot candidates because it finished before opening. */
  opSeen: boolean;
  opLayer: HTMLElement;
  opDot: HTMLElement;
  opTo: HTMLElement;
  opTimer: ReturnType<typeof setTimeout> | undefined;
}

let relayView: RelayView | null = null;

/** Create the remote tab view with image, hidden text field and error row. The caller starts capture. */
function createRelayView(state: PanelState, tabId: string): RelayView {
  const root = node('div', 'browser-relay');
  const fault = node('div', 'browser-line browser-notice browser-relay-fault');
  fault.hidden = true;
  fault.setAttribute('role', 'alert');
  const image = node('img', 'browser-relay-image');
  image.alt = t('browser.remote.imageAlt');
  image.draggable = false;
  image.hidden = true;
  const keys = node('textarea', 'browser-relay-keys');
  keys.setAttribute('aria-label', t('browser.remote.keysAria'));
  keys.setAttribute('autocomplete', 'off');
  keys.setAttribute('autocapitalize', 'off');
  keys.spellcheck = false;
  root.append(fault, image, keys);
  const opLayer = node('div', 'browser-relay-op-layer');
  const opDot = node('div', 'browser-relay-op-dot');
  const opTo = node('div', 'browser-relay-op-dot is-to');
  opDot.hidden = true;
  opTo.hidden = true;
  opLayer.setAttribute('aria-hidden', 'true');
  opLayer.append(opDot, opTo);
  const view: RelayView = { state, tabId, root, image, keys, fault, etag: undefined, natural: null, same: 0, fast: false, inputAt: 0, busy: false, failed: false, stopped: false, timer: undefined, nextAt: 0, queue: Promise.resolve(), syncPick: () => undefined,
    shot: {}, op: null, opSeen: false, opLayer, opDot, opTo, opTimer: undefined };
  view.unwireInput = wireRelayInput(view, { inputOpen, picking: () => picking, sendInput, relay: relayFor, findOpen: () => Boolean(ui && !ui.find.el.hidden), basics: () => basicsBridge(currentTab()), fail });
  const pick = wireRelayPick(view, {
    picking: () => picking,
    pickArea: () => pickArea,
    picks: () => picks,
    pickMax: PICK_MAX,
    relay: relayFor,
    attachAreaSource: source => areaGoals.finish(source.tabId, source),
    imageName,
    stopPick,
    repaint: () => { if (ui) paint(); },
    paintTray,
    toast,
    fail,
    drawDoc,
    panelHas: target => Boolean(ui?.root.contains(target)),
    composingKey,
  });
  view.syncPick = pick.sync;
  view.unwirePick = pick.dispose;
  // Layer dots above the picking overlay without intercepting input (CSS pointer-events: none).
  root.append(opLayer);
  return view;
}

function relayLater(view: RelayView, ms: number) {
  if (view.stopped) return;
  view.nextAt = Date.now() + ms;
  view.timer = setTimeout(() => relayTick(view), ms);
}

/** Fetch once and reschedule. Stop on panel exit. While hidden or covered by Chrome tabs, wait slowly without fetching to avoid tight retries on unmeasurable bounds. */
function relayTick(view: RelayView) {
  view.timer = undefined;
  if (view.stopped) return;
  if (!alive(view.state)) { if (relayView === view) stopRelay(); return; }
  if (view.root.ownerDocument.visibilityState === 'hidden' || chromeCovering()) { relayLater(view, view.failed ? RELAY_RETRY_MS : RELAY_MS); return; }
  // Measure the stage before sending capture. A first frame without view would map clicks against the old viewport.
  const size = relayViewport(view.root);
  if (!size) { relayLater(view, RELAY_SAME_MS); return; }
  const startedAt = performance.now();
  view.busy = true;
  void relayFor(view.tabId)!.capture(view.tabId, view.etag, size).then(result => {
    view.busy = false;
    if (view.stopped) return;
    if ('image' in result) {
      view.same = 0;
      view.etag = result.etag;
      view.natural = { width: result.width, height: result.height };
      view.image.width = result.width;
      view.image.height = result.height;
      view.image.src = result.image.startsWith('data:') ? result.image : `data:image/jpeg;base64,${result.image}`;
      view.image.hidden = false;
      view.shot = { ...(result.doc !== undefined ? { doc: result.doc } : {}), ...(result.viewKey !== undefined ? { viewKey: result.viewKey } : {}) };
      fitRelay(view);
      paintRelayOp(view);
    } else view.same += 1;
    view.failed = false;
    view.fault.hidden = true;
    applyRelayTab(result.tab);
    const next = () => {
      const delay = relayCaptureDelay(startedAt, view.fast, view.same, view.inputAt);
      view.fast = false;
      relayLater(view, delay);
    };
    if ('image' in result) void view.image.decode().then(next, next);
    else next();
  }, (reason: unknown) => {
    view.busy = false;
    if (view.stopped) return;
    view.failed = true;
    const text = node('span', 'browser-line-text', t('browser.remote.viewFailed', { reason: messageOf(reason) }));
    const retry = button(t('browser.remote.retry'));
    retry.addEventListener('click', () => {
      if (view.stopped || view.busy) return;
      // Cancel pending automatic retry and fetch immediately.
      if (view.timer) clearTimeout(view.timer);
      view.timer = undefined;
      view.failed = false;
      view.fault.hidden = true;
      view.etag = undefined;
      view.same = 0;
      relayTick(view);
    });
    view.fault.replaceChildren(text, retry);
    view.fault.hidden = false;
    // Automatically retry after three seconds, keeping the same interval on repeated failure.
    relayLater(view, RELAY_RETRY_MS);
  });
}

/** Apply capture response URL, title and status to the tab list. Skip repaint if unchanged. */
function applyRelayTab(tab: PreviewTab) {
  if (relayView && !relayView.stopped && relayView.tabId === tab.id) noteRelayOp(relayView, tab);
  const list = tabsByKey.get(tab.projectKey);
  const at = list ? list.findIndex(other => other.id === tab.id) : -1;
  if (!list || at < 0 || JSON.stringify(list[at]) === JSON.stringify(tab)) return;
  list[at] = tab;
  if (!ui) return;
  paint();
  if (consoleOpen && currentTab()?.id === tab.id) void loadConsole(tab.id);
}

/** Expedite capture after input. During fetch or decode, set only fast for a short subsequent delay. Never postpone an imminent timer. */
function pokeRelay(view: RelayView) {
  if (view.stopped || view.failed) return;
  view.same = 0;
  view.inputAt = Date.now();
  view.fast = true;
  if (view.busy || !view.timer) return;
  if (view.nextAt - Date.now() <= RELAY_FAST_MS) return;
  clearTimeout(view.timer);
  relayLater(view, RELAY_FAST_MS);
}

/** Queue one input unless read-only. Notify on failure and continue the queue. */
function sendInput(view: RelayView, input: RemoteBrowserInput, copied?: (text: string | undefined) => void) {
  sendRelayInput(view, input, { inputOpen, picking: () => picking, input: (tabId, item) => relayFor(tabId)!.input(tabId, item), poke: () => pokeRelay(view), toast }, copied);
}

/** Mount the current tab view in stage. Reuse it for the same tab or end the previous view before creating another. */
function paintRelay(tab: PreviewTab) {
  if (!ui || !current) return;
  let view = relayView;
  if (view && (view.tabId !== tab.id || view.state !== current || view.root.parentElement !== ui.stage)) { stopRelay(); view = null; }
  if (!view) {
    view = createRelayView(current, tab.id);
    relayView = view;
    ui.stage.replaceChildren(view.root);
    relayTick(view);
  }
  view.image.title = inputOpen() ? '' : inputBlockReason();
  // Stop picking on transition to read-only. Relay stopPick clears picking synchronously so repaint cannot restore it.
  if (picking === tab.id && relayBlock(tab)) void stopPick().then(() => { if (ui) paint(); });
  view.syncPick();
}

/** Stop remote viewing and notify the host to release parking on tab switch or panel exit. */
function stopRelay() {
  const view = relayView;
  if (!view) return;
  relayView = null;
  view.stopped = true;
  if (view.timer) clearTimeout(view.timer);
  if (view.opTimer) clearTimeout(view.opTimer);
  view.unwireInput?.();
  view.unwirePick?.();
  // End picking on this tab when leaving its image on tab switch or panel closure.
  if (picking === view.tabId) {
    picking = null;
    pickArea = false;
    areaGoals.clear();
    view.syncPick();
    schedule();
  }
  relayFor(view.tabId)?.viewEnd(view.tabId);
}

// Placeholder display states handled by the renderer: visible, covered or elsewhere.

function hide() {
  // Web windows have no local native view to receive visibility, cover or hide updates.
  if (webRelay()) return;
  if (ui) ui.stage.style.backgroundImage = '';
  if (sent === null) return;
  sent = null;
  if (window.lair.browser) placeView(drawWin(), bridge().show, null, undefined, surfaceGen);
}

/** For layout changes such as expansion, cover and hide the view before changing and resending bounds. Linux applies view positions one frame out of sync with the DOM. */
export function relayoutBrowser(change: () => void): Promise<void> {
  if (!ui || child || webRelay() || !window.lair.browser || window.lair.platform !== 'linux') { change(); return Promise.resolve(); }
  return relayout(window, ui.stage, bridge().show, bridge().cover, change, () => { sent = undefined; schedule(); });
}

/** Once per rendering window animation frame, report visible, covered or hidden to the desktop based on placeholder bounds and overlay intersections. */
export function schedule() {
  if (frame) return;
  const win = drawWin();
  frameWin = win;
  frame = win.requestAnimationFrame(() => { frame = 0; frameWin = null; sync(); });
}

/** Always cancel pending frames on surface changes. Closing the rendering window can prevent rAF from firing and leave frame stuck. */
function cancelFrame() {
  if (frame && frameWin) { try { frameWin.cancelAnimationFrame(frame); } catch { /* Window already closed. */ } }
  frame = 0;
  frameWin = null;
}

function sync() {
  // Refit remote frames on stage resize first because web windows return early below.
  if (relayView) fitRelay(relayView);
  const state = current;
  // Suppress placeholder updates before ready while opening separately. The desktop still expects main window coordinates.
  if (child && surface !== 'window') return;
  if (!state || !ui || !alive(state) || !ui.stage.isConnected || !window.lair.browser) { if (sent !== null) hide(); return; }
  // A focused or pinned group change or focused conversation change switches the visible tab. Clean up before repainting.
  if (browserTarget().key !== ui.key || (focusSessionId() ?? '') !== ui.session) retarget();
  const tab = currentTab();
  paintAttach(tab);
  paintEngineNote();
  if (chromeCovering()) { hide(); return; } // Hide the native page view while Chrome tabs cover the body.
  // Web windows use images and skip bounds reporting, cover checks and show.
  if (webRelay()) return;
  // Connected desktop host tabs also use images. Hide only the local native view and let paintEmpty render the image.
  if (relayTab(tab)) { hide(); return; }
  // On return to a local tunnel tab, end image viewing and clear the stage before show below.
  if (relayView) { stopRelay(); ui.stage.replaceChildren(); }
  const rect = ui.stage.getBoundingClientRect();
  // An open library sheet covers the stage. Hide the web view without a cover image as for settings and welcome.
  ui.library.place();
  // Also hide the view during load errors (browser-error.ts) to avoid showing a blank white page.
  if (!tab || tab.loadError || rect.width < 1 || rect.height < 1 || fullViewShown(drawDoc()) || ui.library.isOpen()) { hide(); return; }
  // Include surface generation and window zoom and display scale in the signature. Resend after moves or scale changes even with identical CSS coordinates.
  const scale = drawWin().devicePixelRatio;
  const gen = surfaceGen;
  const { bounds, layout, cover } = stagePlacement(drawDoc(), rect, tab, gen, scale);
  const sameCover = sent?.cover === cover;
  if (sent?.layout === layout && sameCover) return;
  sent = { layout, cover };
  placeView(drawWin(), bridge().show, tab.id, bounds, gen);
  if (sameCover) return;
  ui.stage.style.backgroundImage = '';
  if (cover) {
    // Reuse the same image if only pane size changed during capture.
    void bridge().cover(tab.id, gen).then(url => {
      if (sent?.cover === cover && ui && url) ui.stage.style.backgroundImage = `url("${url}")`;
    }).catch(() => undefined);
  }
}

/** Watch open, display classes, hidden, inline styles for width and position, and menu data-open for layout and overlap changes. */
const WATCHED_ATTRIBUTES = ['open', 'class', 'hidden', 'style', 'data-open'];

/**
 * Watch resize, split width, view switches and app overlays in one document and return cleanup. Limit observation instead of watching the whole subtree.
 * - Watch the panel root (#browser-panel in main or .browser-window-shell separately), ancestors and siblings at each level, including adjacent panels and full-screen settings or welcome,
 * for position, class and visibility changes from splits, full-screen switches and right panel replacement. Also watch ancestor child lists.
 * - Watch body child additions and removals and direct children (modals, menus, popovers and dialogs) for open, class, hidden and style changes.
 * - Watch panel root size for placeholder shifts caused outside the ancestors, such as header height changes.
 * Ignore frequent inner panel changes. Use the child window's observers for elements belonging to its document.
 */
function watchDoc(doc: Document, win: Window & typeof globalThis): () => void {
  const onResize = () => schedule();
  win.addEventListener('resize', onResize);
  // Workspace margin transitions keep moving the view. Listen for events since these changes originate elsewhere.
  doc.addEventListener('transitionend', schedule, true);
  doc.addEventListener('transitionrun', schedule, true);
  const observer = new win.MutationObserver(records => {
    // Observe attributes of new direct body overlays too. Detached nodes stop changing outside the document and need no separate cleanup.
    for (const record of records) {
      if (record.type === 'childList' && record.target === doc.body) {
        record.addedNodes.forEach(added => { if (added.nodeType === 1) observer.observe(added, { attributes: true, attributeFilter: WATCHED_ATTRIBUTES }); });
      }
    }
    if (ui || current || sent !== null) schedule();
  });
  const attributes = { attributes: true, attributeFilter: WATCHED_ATTRIBUTES };
  const chain = new Set<Element>();
  const anchor = doc.getElementById('browser-panel') ?? doc.querySelector('.browser-window-shell');
  for (let step: Element | null = anchor; step && step !== doc.body; step = step.parentElement) {
    chain.add(step);
    // Also observe ancestors for added or removed right panels and full-screen views. Watch only attributes on siblings.
    observer.observe(step, { ...attributes, childList: true });
    for (const sibling of Array.from(step.parentElement?.children ?? [])) if (!chain.has(sibling) && sibling !== step) observer.observe(sibling, attributes);
  }
  observer.observe(doc.body, { ...attributes, childList: true });
  // Skip ancestors since observing the same element again replaces options.
  for (const overlay of Array.from(doc.body.children)) if (!chain.has(overlay)) observer.observe(overlay, attributes);
  // The file drag overlay stays inside the workspace (drop-overlay.active in OVERLAYS).
  const drop = doc.getElementById('drop-overlay');
  if (drop) observer.observe(drop, attributes);
  observer.observe(doc.documentElement, attributes);
  // One resize observer tracks panel root dimensions affected by changes outside its ancestors.
  const resize = anchor ? new win.ResizeObserver(schedule) : null;
  if (anchor) resize?.observe(anchor);
  return () => {
    win.removeEventListener('resize', onResize);
    doc.removeEventListener('transitionend', schedule, true);
    doc.removeEventListener('transitionrun', schedule, true);
    observer.disconnect();
    resize?.disconnect();
  };
}

/** Attach once for the main document's app lifetime. Call watchDoc separately when opening each child document. */
function watch() {
  if (observersReady) return;
  observersReady = true;
  watchDoc(document, window);
}

// Separate window for dual displays.

const windowBridge = () => window.lair.browser?.window;


/** Sync separate window follow text, window title and app panel notice with current state. */
function paintWindowChrome(tab: PreviewTab | undefined) {
  if (!child || child.win.closed) return;
  const name = tab ? tabName(tab) : '';
  const title = name ? t('browser.window.title', { tab: name }) : t('browser.window.titleEmpty');
  if (child.doc.title !== title) child.doc.title = title;
  const follow = pinned ? t('browser.window.pinned') : t('browser.window.following');
  if (child.follow.textContent !== follow) child.follow.textContent = follow;
}

/** Remove the app panel notice without affecting separate window rendering. */
function clearNotice() {
  if (!notice) return;
  stopAgentClocksIn(notice.agent);
  notice.root.remove();
  notice = null;
}

/**
 * Show the separate window notice only after confirmation and while the app panel is open to the browser.
 * Set browser-window-notice and data-browser-window="notice" on the wrapper for the context menu.
 */
function paintNotice() {
  const host = document.getElementById('browser-panel-content');
  if (!child || surface !== 'window' || app.panel !== 'browser' || !host) { clearNotice(); return; }
  if (!notice || !notice.root.isConnected) {
    clearNotice();
    const root = node('div', 'browser-panel browser-window-notice');
    root.dataset.browserWindow = 'notice';
    const agent = node('div', 'browser-agent');
    agent.hidden = true;
    const line = node('p', 'browser-line browser-window-notice-line', t('browser.window.noticeText'));
    const tabLine = node('p', 'browser-line browser-window-notice-tab');
    const actions = node('div', 'browser-window-notice-actions');
    const front = button(t('browser.window.front'), 'lair-handoff-open');
    front.title = t('browser.window.frontHint');
    front.dataset.browserWindowAction = 'front';
    front.addEventListener('click', frontWindow);
    const back = button(t('browser.window.giveBack'), 'lair-handoff-open');
    back.title = t('browser.window.giveBackHint');
    back.dataset.browserWindowAction = 'give-back';
    back.addEventListener('click', () => giveBackWindow(document));
    actions.append(front, back);
    root.append(agent, line, tabLine, actions);
    notice = { root, agent, tab: tabLine };
    host.replaceChildren(root);
  }
  const tab = currentTab();
  const name = tab ? tabName(tab) : t('browser.window.noTab');
  if (notice.tab.textContent !== name) { notice.tab.textContent = name; notice.tab.title = tab?.url && tab.url !== 'about:blank' ? tab.url : name; }
  notice.tab.dataset.tabId = tab?.id ?? '';
  paintAgentBar(notice.agent, tab);
}

/** Raise the separate window without taking focus from the main window. */
function frontWindow() {
  void windowBridge()?.front().catch(() => undefined);
}

/** Return to the panel. After desktop restoration, onSurface switches the rendering document. */
function giveBackWindow(doc: Document = drawDoc()) {
  void windowBridge()?.giveBack().catch(reason => appToast(t('browser.window.giveBackFailed', { reason: messageOf(reason) }), 4000, undefined, undefined, undefined, doc));
}

/** Move to the primary display from the menu using the desktop function for monitor disconnection recovery. */
export function moveBrowserWindowToPrimary() {
  void windowBridge()?.toPrimary().catch(() => undefined);
}

/** Context menu actions for raising the window and returning to the panel. */
export function frontBrowserWindow() { frontWindow(); }
export function giveBackBrowserWindow() { giveBackWindow(); }

/**
 * Build styles, root attributes, header and browser pane in the about:blank child document. Omit scripts because inherited parent CSP blocks inline scripts.
 * Main window JS binds and runs child handlers. Give the separate header browser-window-header for its context menu.
 */
async function prepareChild(win: Window & typeof globalThis): Promise<ChildSurface> {
  const doc = win.document;
  doc.title = t('browser.window.titleEmpty');
  const signature = { value: '' };
  const cleanups: Array<() => void> = [];
  mirrorRoot(document, doc);
  const styled = mirrorStyles(document, doc, signature);

  const shell = doc.createElement('div');
  shell.className = 'browser-window-shell';
  const header = doc.createElement('div');
  header.className = 'file-panel-header rsplit-header browser-window-header';
  header.dataset.browserWindow = 'header';
  const follow = doc.createElement('span');
  follow.className = 'browser-window-follow';
  follow.textContent = pinned ? t('browser.window.pinned') : t('browser.window.following');
  const actions = doc.createElement('div');
  actions.className = 'file-panel-actions';
  const back = doc.createElement('button');
  back.type = 'button';
  back.className = 'file-tab-btn browser-window-back';
  back.textContent = t('browser.window.giveBack');
  back.title = t('browser.window.giveBackHint');
  back.addEventListener('click', () => giveBackWindow(doc));
  actions.append(back);
  header.append(follow, actions);
  const body = doc.createElement('div');
  body.className = 'file-panel-body';
  const host = doc.createElement('div');
  host.className = 'file-preview-content browser-window-content';
  host.setAttribute('aria-live', 'polite');
  body.append(host);
  shell.append(header, body);
  doc.body.replaceChildren(shell);

  // Clone again when main window theme, fonts or styles change.
  const remirror = () => { mirrorRoot(document, doc); void mirrorStyles(document, doc, signature); };
  const rootObserver = new MutationObserver(remirror);
  rootObserver.observe(document.documentElement, { attributes: true });
  rootObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  rootObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
  cleanups.push(() => rootObserver.disconnect());
  // Child document listeners for the picking shortcut and placeholder observation.
  doc.addEventListener('keydown', onPickKey, true);
  cleanups.push(() => { try { doc.removeEventListener('keydown', onPickKey, true); } catch { /* Document closed. */ } });
  cleanups.push(watchDoc(doc, win));
  // Attach shared context menu handlers to the child document too. Use one registration set and close any open menu on cleanup.
  cleanups.push(wireContextMenu(doc));
  // Handle Ctrl/Cmd+wheel zoom separately because the main listener cannot receive child wheel events.
  cleanups.push(watchAuxWheel(win));
  await styled;
  return { win, doc, host, follow, cleanups };
}

/** Remove child observers and listeners, drop DOM references and close the window if still alive. */
function disposeChild(closeWindow: boolean) {
  const old = child;
  if (!old) return;
  child = null;
  // Cancel separate dialogs and attachment previews so closing via the window X leaves no modal stack entries or recurring tasks.
  for (let left = 8; left > 0; left--) {
    try { if (!old.doc.querySelector('.modal-overlay')) break; dismissModal('.modal-overlay', old.doc); } catch { break; }
  }
  for (const run of old.cleanups.splice(0)) { try { run(); } catch { /* Window already closed. */ } }
  if (closeWindow && !old.win.closed) { try { old.win.close(); } catch { /* Already closing. */ } }
}

/**
 * Manual or restored opening proceeds through request, window.open, child setup and rendering, ready, then confirmation.
 * On failure stay in the panel and notify. Ignore if already open or opening.
 */
export async function openWindow(restore = false) {
  const api = windowBridge();
  if (!api || opening || surface === 'window' || child || !browserUsable() || webRelay()) return;
  opening = true;
  let win: (Window & typeof globalThis) | null = null;
  try {
    const request = await api.request(restore);
    if (!request) { if (!restore) toast(t('browser.window.busy'), 4000); return; }
    win = window.open('about:blank', request.name) as (Window & typeof globalThis) | null;
    if (!win) throw new Error(t('browser.window.openRefused'));
    // Reuse main window tab selection as shared state. Tear down the current UI before rendering in the child.
    const state: PanelState = current ?? { folder: targetOf(focusedPane()).folder };
    const prepared = await prepareChild(win);
    // Cover and hide the main view before clearing the panel to avoid a stray frame over the empty panel.
    if (ui) await leaveStage(window, ui.stage, bridge().show, bridge().cover);
    // The child now renders the browser. sync suppresses placeholder updates until ready.
    releaseDrawing();
    if (ui) void stopPick();
    ui = null;
    mainContent().replaceChildren();
    child = prepared;
    sent = undefined;
    current = state;
    render(state);
    watch();
    subscribe();
    void refresh();
    const result = await api.ready();
    if (!result || result.surface !== 'window' || prepared.win.closed) throw new Error(t('browser.window.openFailed'));
    applySurface(result.surface, result.gen);
  } catch (reason) {
    // Tear down the child UI and render back in the panel.
    if (child) revertToPanel();
    else if (win && !win.closed) { try { win.close(); } catch { /* Already closing. */ } }
    toast(t('browser.window.openFailedWithReason', { reason: messageOf(reason) }), 5000);
  } finally {
    opening = false;
  }
}

/** On failure or return, remove the separate UI and render in the main app panel. Quietly open the browser if the panel is closed. */
function revertToPanel() {
  const wasWindow = surface === 'window';
  const state = current;
  releaseDrawing();
  void stopPick();
  ui = null;
  clearNotice();
  disposeChild(true);
  surface = 'panel';
  sent = undefined;
  if (!state) { hide(); return; }
  if (app.panel !== 'browser') {
    // Leave a previously closed panel closed on opening failure. Failed restoration starts in panel mode.
    if (!wasWindow) { current = null; hide(); return; }
    // After returning, quietly open the browser if necessary without changing main window focus.
    openQuietly(() => showBrowserPanel());
  }
  render(state);
  void refresh();
}

/** Switch rendering documents only on desktop surface reports from ready or lair:browser-surface. Close the main right browser panel once the separate window is confirmed. */
function applySurface(next: 'panel' | 'window', gen: number) {
  surfaceGen = gen;
  sent = undefined;
  if (next === 'window') {
    if (!child || child.win.closed) {
      // If the desktop reports a window this renderer did not open, such as after main reload, request return because there is no rendering document.
      if (!child) void windowBridge()?.giveBack().catch(() => undefined);
      return;
    }
    surface = 'window';
    if (app.panel === 'browser') setPanel(null); else paintNotice();
    wireWindowButton();
    schedule();
    return;
  }
  if (child) revertToPanel();
  else { surface = 'panel'; schedule(); }
}

/** Read desktop state once on main renderer startup and restore the separate window if requested without first opening the panel. */
function startWindowBridge() {
  const api = windowBridge();
  if (!api) return;
  api.onSurface(state => { applySurface(state.surface, state.gen); });
  // Resend only placeholder bounds on window movement, resize or scale changes. Keep the same cover image.
  api.onRelayout(() => {
    if (sent) sent.layout = '';
    schedule();
  });
  void api.state().then(state => {
    surfaceGen = state.gen;
    if (state.restore && browserUsable()) void openWindow(true);
  }).catch(() => undefined);
}

/** Hide the header's separate window button where unavailable, including web and phone. */
function wireWindowButton() {
  const element = document.getElementById('browser-panel-window') as HTMLButtonElement | null;
  if (!element) return;
  // Only local desktops open separate windows. Hide the button on web or phone without window.lair.browser.window.
  const supported = Boolean(windowBridge()) && !webRelay();
  element.hidden = !supported;
  if (!supported) return;
  // The build fills Korean HTML from data-i18n-* keys. Refresh accessible names and hints at runtime for English UI.
  const label = t('browser.window.button');
  const hint = t('browser.window.buttonHint');
  if (element.getAttribute('aria-label') !== label) element.setAttribute('aria-label', label);
  if (element.title !== hint) element.title = hint;
  // Disable while opening or open because only one separate window is allowed.
  element.disabled = Boolean(child) || opening;
  if (element.dataset.bound) return;
  element.dataset.bound = '1';
  element.addEventListener('click', () => { void openWindow(); });
}

subscribe();
paintSummary();
wireWindowButton();
startWindowBridge();
