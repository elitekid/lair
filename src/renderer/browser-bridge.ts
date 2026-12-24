// Select the browser pane bridge. Local and web windows use window.lair.browser directly.
// Desktop windows connected to another computer combine local tabs (own) and remote tabs (host via relay). Prefix remote IDs with 'host:'.
import type { BrowserStorageMode } from '../shared/browser-origins.js';
import type { PreviewBrowserBridge, PreviewTab, RemoteBrowserRelay } from '../shared/contracts.js';
import type { PreviewAttachCheck } from '../shared/preview-bridge.js';
import type { PreviewCodeInput, PreviewLoginState } from '../shared/preview-tab.js';
import type { BrowserLibraryReceiveBridge } from '../shared/web-gap-bridge.js';
import { t } from '../shared/i18n/browser.js';
import { GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP, GUEST_FEATURE_REMOTE_BROWSER_COPY, GUEST_FEATURE_REMOTE_BROWSER_LIBRARY, GUEST_FEATURE_REMOTE_BROWSER_PAGE } from '../remote/shared.js';
import { createMixedChrome } from './browser-bridge-chrome.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { createRelayBrowser } from './relay-browser.js';
import { } from './view-only.js';

const PREFIX = 'host:';
/** Convert an unprefixed history tab ID to the ID used by a connected guest window. */
export const hostTabId = (id: string): string => PREFIX + id;

export const isHostTabId = (id: string): boolean => id.startsWith(PREFIX);
const strip = (id: string): string => id.slice(PREFIX.length);
const mark = (tab: PreviewTab): PreviewTab => ({
  ...tab, id: hostTabId(tab.id),
  ...(tab.openerTabId ? { openerTabId: hostTabId(tab.openerTabId) } : {}),
});
const markLogin = (state: PreviewLoginState): PreviewLoginState => ({ ...state, tabId: PREFIX + state.tabId });

type HostBridge = PreviewBrowserBridge & BrowserLibraryReceiveBridge;
type Mixed = HostBridge & { hostRelay: RemoteBrowserRelay; hostBridge: HostBridge; openOnHost(projectKey: string, folder: string, url: string): Promise<PreviewTab>; clearDataOnHost(projectKey: string, expected?: BrowserStorageMode): Promise<boolean> };

let mixed: Mixed | undefined;

/** Is the host available (remote-browser) and advertising this capability? */
const hostOn = (): boolean => hostSupports('remote-browser');
const hostMark = (name: string): boolean => hostOn() && hostSupports(name);

/** Pin, mute, duplicate, move, keep and reopen are always available locally. Host tabs require the page capability. */
export const hostOps = (host: boolean): boolean => !host || hostMark(GUEST_FEATURE_REMOTE_BROWSER_PAGE);
export const hostTabOps = (tabId: string): boolean => hostOps(isHostTabId(tabId));

// Downloads, history, bookmarks and storage mode use a project key without a tab ID. Both sides can have the same key.
// The selected tab (setLibrarySide) or browser settings page (holdHostLibrary) determines the active side.
let sideTab = false;
let sideHold = false;
const sideListeners = new Set<(host: boolean) => void>();

/** Do storage mode, read-only checks and reconnection target the host? Only mixed bridges can select it via tab or settings override. */
export const librarySideHost = (): boolean => mixedBridge() && (sideTab || sideHold);

/** Downloads, history, bookmarks, reopening and receiving follow only the selected tab, ignoring the settings override. */
export const tabSideHost = (): boolean => mixedBridge() && sideTab;

/** Return whether the storage side (librarySideHost) changed. Also notify subscribers when the library side (tabSideHost) changes. */
function moveSide(change: () => void): boolean {
  if (!mixedBridge()) return false;
  const before = librarySideHost();
  const beforeTab = tabSideHost();
  change();
  const after = librarySideHost();
  const afterTab = tabSideHost();
  if (beforeTab !== afterTab) for (const listener of [...sideListeners]) listener(afterTab);
  return before !== after;
}

/** Report the selected tab's side (true for host). Return true if the storage side actually changed. */
export function setLibrarySide(host: boolean): boolean { return moveSide(() => { sideTab = host; }); }

/** Pin storage mode to the host while browser settings are visible. Only applies to connected windows. */
export function holdHostLibrary(on: boolean): boolean { return moveSide(() => { sideHold = on; }); }

/** Subscribe to library side changes and return an unsubscribe function. */
export function onLibrarySide(listener: (host: boolean) => void): () => void {
  sideListeners.add(listener);
  return () => { sideListeners.delete(listener); };
}

/** Host library bridge on a mixed bridge, shaped like the web bridge. Otherwise undefined. */
export function hostLibraryBridge(): HostBridge | undefined {
  return mixedBridge() ? (previewBridge() as Mixed).hostBridge : undefined;
}

/**
 * Subscribe on both sides and forward only active-side library changes. Host capabilities may arrive late.
 * Skip missing functions and resubscribe on capability changes. Unsubscribing removes all subscriptions.
 */
function sideChanges<C>(ownSub: (listener: (change: C) => void) => () => void, hostSub: () => ((listener: (change: C) => void) => () => void) | undefined) {
  return (listener: (change: C) => void): (() => void) => {
    const stopOwn = ownSub(change => { if (!tabSideHost()) listener(change); });
    let stopHost: (() => void) | undefined;
    const hook = (): void => { if (!stopHost) stopHost = hostSub()?.(change => { if (tabSideHost()) listener(change); }); };
    hook();
    const stopFeatures = onHostFeaturesChange(hook);
    return () => { stopOwn(); stopFeatures(); stopHost?.(); };
  };
}

function createMixed(own: PreviewBrowserBridge): Mixed {
  /** Side of the last tab closed in this window (true for host). Reopen consumes and clears it. */
  let lastClosedHost: boolean | undefined;
  const host = createRelayBrowser({
    send: request => window.lair.remote.guest({ kind: 'browser', request }),
    fail: message => new Error(message),
    enabled: hostOn,
    login: () => hostOn() && hostSupports('remote-browser-login-offers'),
    page: () => hostMark(GUEST_FEATURE_REMOTE_BROWSER_PAGE),
    copy: () => hostMark(GUEST_FEATURE_REMOTE_BROWSER_COPY),
    library: () => hostMark(GUEST_FEATURE_REMOTE_BROWSER_LIBRARY),
    // Library changes and reconnect greetings arrive through the host event channel.
    events: listener => window.lair.remote.onEvent((channel, value) => listener(channel, [value])),
    // Electron blocks window.open, so use the device browser opening path.
    openUrl: url => window.lair.terminal.openLink(url),
  });
  /** Route by tab ID. Strip the prefix for host tabs and use own for all others. */
  const route = <R>(tabId: string, onHost: (id: string) => R, onOwn: () => R): R => (isHostTabId(tabId) ? onHost(strip(tabId)) : onOwn());
  const refuse = () => Promise.reject(new Error(t('browser.remote.noPick'))) as Promise<never>;
  /** Reject unadvertised host actions and local-only actions on host tabs. */
  const noHost = () => Promise.reject(new Error(t('browser.remote.hostUnsupported'))) as Promise<never>;

  const hostRelay: RemoteBrowserRelay = {
    capture: async (tabId, since, view) => {
      const result = await host.relay.capture(strip(tabId), since, view);
      return { ...result, tab: mark(result.tab) };
    },
    input: (tabId, input) => host.relay.input(strip(tabId), input),
    viewEnd: tabId => host.relay.viewEnd(strip(tabId)),
    pickAt: async (tabId, x, y, peek) => {
      const result = await host.relay.pickAt(strip(tabId), x, y, peek);
      return result?.pick ? { ...result, pick: { ...result.pick, tabId } } : result;
    },
    fetchDownload: (tabId, id) => host.relay.fetchDownload(strip(tabId), id),
    // The host decides takeover and handback for its tabs.
    takeover: (tabId, on) => host.relay.takeover ? host.relay.takeover(strip(tabId), on) : Promise.reject(new Error(t('browser.remote.noPick'))),
    // Page menu and find shortcut functions require host capabilities. Strip prefixes before forwarding.
    get pageMenu() {
      const run = host.relay.pageMenu;
      return run ? (tabId: string, press: string, x: number, y: number) => run(strip(tabId), press, x, y) : undefined;
    },
    get findShortcut() {
      const run = host.relay.findShortcut;
      return run ? (tabId: string, action: 'open' | 'next' | 'previous') => run(strip(tabId), action) : undefined;
    },
  };

  return {
    hostRelay,
    hostBridge: host,
    tabs: async projectKey => {
      const [mine, theirs] = await Promise.all([own.tabs(projectKey), hostOn() ? host.tabs(projectKey).catch((): PreviewTab[] => []) : Promise.resolve([] as PreviewTab[])]);
      return [...mine, ...theirs.map(mark)];
    },
    open: (projectKey, folder, url, focus) => own.open(projectKey, folder, url, focus),
    openOnHost: async (projectKey, folder, url) => mark(await host.open(projectKey, folder, url)),
    navigate: (tabId, target) => route(tabId, id => host.navigate(id, target), () => own.navigate(tabId, target)),
    close: tabId => { lastClosedHost = isHostTabId(tabId); return route(tabId, id => host.close(id), () => own.close(tabId)); },
    show: (tabId, bounds, gen) => { if (tabId && isHostTabId(tabId)) own.show(null, undefined, gen); else own.show(tabId, bounds, gen); },
    cover: (tabId, gen) => (isHostTabId(tabId) ? Promise.resolve(null) : own.cover(tabId, gen)),
    console: tabId => route(tabId, id => host.console(id), () => own.console(tabId)),
    answerDialog: (tabId, accept, text, seq) => route(tabId, id => host.answerDialog(id, accept, text, seq), () => own.answerDialog(tabId, accept, text, seq)),
    continueCertificate: tabId => route(tabId, id => host.continueCertificate(id), () => own.continueCertificate(tabId)),
    // Clear only the side displayed in the panel. This clears local data only. Use clearDataOnHost separately for host data.
    clearData: (projectKey, expected) => own.clearData(projectKey, expected),
    clearDataOnHost: (projectKey, expected) => host.clearData(projectKey, expected),
    // Storage mode follows the library side. The host rejects unsupported requests.
    storageMode: () => (librarySideHost() ? host.storageMode() : own.storageMode()),
    setStorageMode: mode => (librarySideHost() ? host.setStorageMode(mode) : own.setStorageMode(mode)),
    // Route tab bar and page actions by tab ID. Check for missing host functions at call time and reject unsupported actions.
    // Back and forward history lists are local only. Reject host tabs and keep the button menu closed.
    ...(own.navHistory ? { navHistory: (tabId: string) => (isHostTabId(tabId) ? noHost() : own.navHistory!(tabId)) } : {}),
    ...(own.navigateHistory ? { navigateHistory: (tabId: string, offset: number, url?: string) => (isHostTabId(tabId) ? noHost() : own.navigateHistory!(tabId, offset, url)) } : {}),
    ...(own.pin ? { pin: (tabId: string, on: boolean) => route(tabId, id => (host.pin ? host.pin(id, on) : noHost()), () => own.pin!(tabId, on)) } : {}),
    ...(own.mute ? { mute: (tabId: string, on: boolean) => route(tabId, id => (host.mute ? host.mute(id, on) : noHost()), () => own.mute!(tabId, on)) } : {}),
    // move uses toIndex within the same side. Tabs cannot move between local and host lists.
    ...(own.move ? { move: (tabId: string, toIndex: number) => route(tabId, id => (host.move ? host.move(id, toIndex) : noHost()), () => own.move!(tabId, toIndex)) } : {}),
    ...(own.duplicate ? { duplicate: (tabId: string) => route(tabId, async id => (host.duplicate ? mark(await host.duplicate(id)) : noHost()), () => own.duplicate!(tabId)) } : {}),
    // Try the last closed side first because closing a selected tab can change selection. Default to the selected side and try the other if there is nothing to reopen.
    ...(own.reopenClosed ? { reopenClosed: async (projectKey: string, folder: string) => {
      const reopenOn = async (onHost: boolean) => {
        if (!onHost) return own.reopenClosed!(projectKey, folder);
        const got = host.reopenClosed ? await host.reopenClosed(projectKey, folder) : null;
        return got ? mark(got) : null;
      };
      const first = lastClosedHost ?? tabSideHost();
      lastClosedHost = undefined;
      return await reopenOn(first) ?? await reopenOn(!first);
    } } : {}),
    ...(own.keep ? { keep: (tabId: string, on: boolean) => route(tabId, id => (host.keep ? host.keep(id, on) : noHost()), () => own.keep!(tabId, on)) } : {}),
    ...(own.zoom ? { zoom: (tabId: string, step: Parameters<NonNullable<PreviewBrowserBridge['zoom']>>[1]) => route(tabId, id => (host.zoom ? host.zoom(id, step) : noHost()), () => own.zoom!(tabId, step)) } : {}),
    ...(own.find ? { find: (tabId: string, text: string, options: Parameters<NonNullable<PreviewBrowserBridge['find']>>[2]) => route(tabId, id => (host.find ? host.find(id, text, options) : noHost()), () => own.find!(tabId, text, options)) } : {}),
    ...(own.stopFind ? { stopFind: (tabId: string) => route(tabId, id => (host.stopFind ? host.stopFind(id) : noHost()), () => own.stopFind!(tabId)) } : {}),
    ...(own.pageAction ? { pageAction: (tabId: string, token: string, item: Parameters<NonNullable<PreviewBrowserBridge['pageAction']>>[2]) => route(tabId, id => (host.pageAction ? host.pageAction(id, token, item) : noHost()), () => own.pageAction!(tabId, token, item)) } : {}),
    ...(own.savePdf ? { savePdf: (tabId: string) => route(tabId, id => (host.savePdf ? host.savePdf(id) : noHost()), () => own.savePdf!(tabId)) } : {}),
    // Print near the user. For host tabs, receive a PDF locally and open it with the default application via desktop browser-print.
    ...(own.print ? { print: (tabId: string) => route(tabId, async id => { await window.lair.remote.guest({ kind: 'browser-print', tabId: id }); }, () => own.print!(tabId)) } : {}),
    // Merge local and host find results, find shortcuts and page menu events, prefixing host tab IDs.
    ...(own.onFound ? { onFound: (listener: Parameters<NonNullable<PreviewBrowserBridge['onFound']>>[0]) => {
      const stopOwn = own.onFound!(listener);
      const stopHost = host.onFound?.(event => listener({ ...event, tabId: PREFIX + event.tabId }));
      return () => { stopOwn(); stopHost?.(); };
    } } : {}),
    ...(own.onFindShortcut ? { onFindShortcut: (listener: Parameters<NonNullable<PreviewBrowserBridge['onFindShortcut']>>[0]) => {
      const stopOwn = own.onFindShortcut!(listener);
      const stopHost = host.onFindShortcut?.(event => listener({ ...event, tabId: PREFIX + event.tabId }));
      return () => { stopOwn(); stopHost?.(); };
    } } : {}),
    // Send panel activation only to the local bridge. Merge address focus requests from both sides, prefixing host tab IDs.
    ...(own.setPanelActive ? { setPanelActive: own.setPanelActive.bind(own) } : {}),
    ...(own.onFocusAddress ? { onFocusAddress: (listener: (tabId: string) => void) => {
      const stopOwn = own.onFocusAddress!(listener);
      const stopHost = host.onFocusAddress?.(tabId => listener(PREFIX + tabId));
      return () => { stopOwn(); stopHost?.(); };
    } } : {}),
    // Show host Chrome for tabs opened by the host AI when the extension capability is advertised. Otherwise use local Chrome.
    chrome: createMixedChrome(own.chrome, () => hostMark(GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP)),
    ...(own.onPageMenu ? { onPageMenu: (listener: Parameters<NonNullable<PreviewBrowserBridge['onPageMenu']>>[0]) => {
      const stopOwn = own.onPageMenu!(listener);
      const stopHost = host.onPageMenu?.(event => listener({ ...event, tabId: PREFIX + event.tabId }));
      return () => { stopOwn(); stopHost?.(); };
    } } : {}),
    // Local tabs only, unavailable on the web. Reject or ignore host tabs.
    ...(own.onReopenShortcut ? { onReopenShortcut: own.onReopenShortcut.bind(own) } : {}),
    ...(own.onTidied ? { onTidied: own.onTidied.bind(own) } : {}),
    ...(own.onChoice ? { onChoice: own.onChoice.bind(own) } : {}),
    ...(own.dismissBlocked ? { dismissBlocked: (tabId: string, id: number) => (isHostTabId(tabId) ? noHost() : own.dismissBlocked!(tabId, id)) } : {}),
    ...(own.allowBlockedOrigin ? { allowBlockedOrigin: (tabId: string, id: number, scope: 'once' | 'project') => (isHostTabId(tabId) ? noHost() : own.allowBlockedOrigin!(tabId, id, scope)) } : {}),
    ...(own.thumb ? { thumb: (tabId: string) => (isHostTabId(tabId) ? Promise.resolve(null) : own.thumb!(tabId)) } : {}),
    devtools: tabId => route(tabId, id => host.devtools(id), () => own.devtools(tabId)),
    openExternal: tabId => route(tabId, id => host.openExternal(id), () => own.openExternal(tabId)),
    share: (tabId, sessionId) => route(tabId, id => host.share(id, sessionId), () => own.share(tabId, sessionId)),
    // Route local takeover through the local bridge and host takeover through hostRelay. The panel checks relay first.
    ...(own.takeover ? { takeover: (tabId: string, on: boolean) => route(tabId, () => hostRelay.takeover!(tabId, on), () => own.takeover!(tabId, on)) } : {}),
    // Downloads, history and bookmarks follow only the selected tab (tabSideHost). Unsupported host functions are undefined
    // so UI presence checks hide sheets and buttons. Getters resolve the side on every read.
    get downloads() { return tabSideHost() ? host.downloads : own.downloads?.bind(own); },
    get downloadControl() { return tabSideHost() ? host.downloadControl : own.downloadControl?.bind(own); },
    get downloadReceive() { return tabSideHost() ? host.downloadReceive : undefined; },
    get history() { return tabSideHost() ? host.history : own.history?.bind(own); },
    get historyDelete() { return tabSideHost() ? host.historyDelete : own.historyDelete?.bind(own); },
    get historySuggest() { return tabSideHost() ? host.historySuggest : own.historySuggest?.bind(own); },
    get bookmarks() { return tabSideHost() ? host.bookmarks : own.bookmarks?.bind(own); },
    get bookmarkControl() { return tabSideHost() ? host.bookmarkControl : own.bookmarkControl?.bind(own); },
    get onLibraryResync() { return librarySideHost() ? host.onLibraryResync : undefined; },
    ...(own.onDownloadsChanged ? { onDownloadsChanged: sideChanges(own.onDownloadsChanged.bind(own), () => host.onDownloadsChanged) } : {}),
    ...(own.onHistoryChanged ? { onHistoryChanged: sideChanges(own.onHistoryChanged.bind(own), () => host.onHistoryChanged) } : {}),
    ...(own.onBookmarksChanged ? { onBookmarksChanged: sideChanges(own.onBookmarksChanged.bind(own), () => host.onBookmarksChanged) } : {}),
    // Expose only the local login vault. Reject access for prefixed host tabs.
    ...(own.vaultList ? { vaultList: own.vaultList.bind(own) } : {}),
    ...(own.vaultDelete ? { vaultDelete: own.vaultDelete.bind(own) } : {}),
    ...(own.vaultForget ? { vaultForget: own.vaultForget.bind(own) } : {}),
    ...(own.vaultFill ? { vaultFill: (tabId: string, id: string, part?: 'login' | 'code') => (isHostTabId(tabId) ? refuse() : own.vaultFill!(tabId, id, part)) } : {}),
    // Bind project-key operations for two-factor codes and profiles locally only.
    // Reject tab-bound operations (reading tab QR codes and filling profiles) on host tabs.
    ...(own.vaultCode ? { vaultCode: (projectKey: string, input: PreviewCodeInput) => (input.tabId && isHostTabId(input.tabId) ? refuse() : own.vaultCode!(projectKey, input)) } : {}),
    ...(own.vaultCodeCancel ? { vaultCodeCancel: own.vaultCodeCancel.bind(own) } : {}),
    ...(own.vaultCodeRemove ? { vaultCodeRemove: own.vaultCodeRemove.bind(own) } : {}),
    ...(own.vaultCodeCopy ? { vaultCodeCopy: own.vaultCodeCopy.bind(own) } : {}),
    // Expose login imports from other browsers only through the local bridge. Connected windows hide the button.
    ...(own.importSources ? { importSources: own.importSources.bind(own) } : {}),
    ...(own.importPick ? { importPick: own.importPick.bind(own) } : {}),
    ...(own.importStart ? { importStart: own.importStart.bind(own) } : {}),
    ...(own.importCancel ? { importCancel: own.importCancel.bind(own) } : {}),
    ...(own.importDeleteFile ? { importDeleteFile: own.importDeleteFile.bind(own) } : {}),
    ...(own.onImportProgress ? { onImportProgress: own.onImportProgress.bind(own) } : {}),
    ...(own.profileGet ? { profileGet: own.profileGet.bind(own) } : {}),
    ...(own.profileSave ? { profileSave: own.profileSave.bind(own) } : {}),
    ...(own.profileRemove ? { profileRemove: own.profileRemove.bind(own) } : {}),
    ...(own.profileFillPreview ? { profileFillPreview: (tabId: string, profileId: string) => (isHostTabId(tabId) ? refuse() : own.profileFillPreview!(tabId, profileId)) } : {}),
    ...(own.profileFill ? { profileFill: (tabId: string, planId: string, section: number, on: number[]) => (isHostTabId(tabId) ? refuse() : own.profileFill!(tabId, planId, section, on)) } : {}),
    // Strip host tab prefixes and forward save responses only to hosts advertising remote-browser-login-offers. Reject 'never' remotely.
    ...(own.loginAnswer ? { loginAnswer: (tabId: string, offerId: string, answer: 'save' | 'skip' | 'never') => {
      if (!isHostTabId(tabId)) return own.loginAnswer!(tabId, offerId, answer);
      return host.loginAnswer && answer !== 'never' ? host.loginAnswer(strip(tabId), offerId, answer) : refuse();
    } } : {}),
    // Merge local and host status events, prefixing host tab IDs.
    ...(own.onLogin ? { onLogin: (listener: (state: PreviewLoginState) => void) => {
      const stopOwn = own.onLogin!(listener);
      const stopHost = host.onLogin?.(state => listener(markLogin(state)));
      return () => { stopOwn(); stopHost?.(); };
    } } : {}),
    // Fetch both current state tables once to restore the key button and save bar after reload.
    ...(own.loginStates ? { loginStates: async () => {
      const [mine, theirs] = await Promise.all([own.loginStates!(), hostOn() && host.loginStates ? host.loginStates().catch((): PreviewLoginState[] => []) : Promise.resolve([] as PreviewLoginState[])]);
      return [...mine, ...theirs.map(markLogin)];
    } } : {}),
    // Local pages send Cmd/Ctrl+D to this window's bridge. The panel hides the star on host tabs.
    ...(own.onBookmarkShortcut ? { onBookmarkShortcut: own.onBookmarkShortcut.bind(own) } : {}),
    ...(own.onTabKey ? { onTabKey: own.onTabKey.bind(own) } : {}),
    pick: (tabId, on) => (isHostTabId(tabId) ? refuse() : own.pick(tabId, on)),
    onPick: listener => own.onPick(listener),
    onPickEnd: listener => own.onPickEnd(listener),
    area: (tabId, on) => (isHostTabId(tabId) ? refuse() : own.area(tabId, on)),
    onArea: listener => own.onArea(listener),
    onPickToggle: listener => own.onPickToggle(listener),
    setWidth: (tabId, width) => route(tabId, id => host.setWidth(id, width), () => own.setWidth(tabId, width)),
    downloadCancel: tabId => route(tabId, id => host.downloadCancel(id), () => own.downloadCancel(tabId)),
    downloadShow: tabId => route(tabId, id => host.downloadShow(id), () => own.downloadShow(tabId)),
    attachImage: (sessionId, source) => ('tabId' in source
      ? route(source.tabId, id => host.attachImage(sessionId, { ...source, tabId: id }), () => own.attachImage(sessionId, source))
      : own.attachImage(sessionId, source)),
    // Copy local tabs via their own bridge. Strip host prefixes and forward to host, rejecting hosts without remote-browser-copy.
    ...(own.attachTab ? { attachTab: (sessionId: string, tabId: string, language?: 'ko' | 'en') => route(tabId,
      id => (host.attachTab ? host.attachTab(sessionId, id, language) : Promise.reject(new Error(t('browser.attach.hostTab')))),
      () => own.attachTab!(sessionId, tabId, language)) } : {}),
    // Combine pre-send checks from both sides since each knows only its own IDs. Prefix host response IDs.
    ...(own.attachCheck ? { attachCheck: async (sessionId: string, attachmentIds: string[]): Promise<PreviewAttachCheck> => {
      const [mine, theirs] = await Promise.all([own.attachCheck!(sessionId, attachmentIds), host.attachCheck ? host.attachCheck(sessionId, attachmentIds).catch((): PreviewAttachCheck => ({})) : Promise.resolve({} as PreviewAttachCheck)]);
      const marked: PreviewAttachCheck = {};
      for (const [id, entry] of Object.entries(theirs)) marked[id] = { ...entry, tabId: PREFIX + entry.tabId };
      return { ...mine, ...marked };
    } } : {}),
    // Receive terminal detections from this window and from the host relay.
    onDetected: listener => { const stopOwn = own.onDetected(listener); const stopHost = host.onDetected(listener); return () => { stopOwn(); stopHost(); }; },
    candidates: (projectKey, folder, ports) => own.candidates(projectKey, folder, ports),
    onTab: listener => {
      const stopOwn = own.onTab(listener);
      const stopHost = host.onTab(change => listener('closed' in change ? { id: PREFIX + change.id, closed: true } : mark(change)));
      return () => { stopOwn(); stopHost(); };
    },
  };
}

/** Is the address reachable only on this computer (localhost, *.localhost, 127.x or [::1])? */
export function localUrl(url: string): boolean {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return host === 'localhost' || host.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '[::1]';
}

/** Is a connected desktop window using a mixed bridge? False for local, web and browserless windows. */
export function mixedBridge(): boolean {
  return window.lair.remote.mode !== 'local' && Boolean(window.lair.browser) && !window.lair.browser?.relay;
}

/** Browser pane bridge. Construct the mixed bridge only once. */
export function previewBridge(): PreviewBrowserBridge | undefined {
  if (!mixedBridge()) return window.lair.browser;
  mixed ??= createMixed(window.lair.browser!);
  return mixed;
}

/**
 * Bridge for tab copies (@ mentions) and pre-send checks. Return the local desktop bridge or web relay bridge, whose functions require host support.
 * For connected desktop windows, return the mixed bridge only when the host advertises remote-browser-copy.
 */
export function tabAttachBridge(): PreviewBrowserBridge | undefined {
  const own = window.lair.browser;
  if (!own || !own.attachTab || !own.attachCheck) return undefined;
  if (mixedBridge()) return hostMark(GUEST_FEATURE_REMOTE_BROWSER_COPY) ? previewBridge() : undefined;
  return own.relay || window.lair.remote.mode === 'local' ? own : undefined;
}

/** Original tab ID for approvals and turn history. Strip the prefix only for host tabs on mixed bridges. */
export function sourceTabId(tabId: string): string {
  return mixedBridge() && isHostTabId(tabId) ? strip(tabId) : tabId;
}

/** Relay for rendering and input. Use the web window relay or hostRelay for mixed host tabs, otherwise none. */
export function relayFor(tabId: string): RemoteBrowserRelay | undefined {
  const web = window.lair.browser?.relay;
  if (web) return web;
  if (!mixedBridge() || !isHostTabId(tabId)) return undefined;
  return (previewBridge() as Mixed).hostRelay;
}

/**
 * Clear browser data only on the displayed side. Use the host for mixed host tabs and local storage for local tabs.
 * Web bridges target only the host. expected is the locally confirmed storage mode. On mismatch the desktop returns false without clearing.
 */
export function clearBrowserData(projectKey: string, tabId?: string, expected?: BrowserStorageMode): Promise<boolean> {
  const bridge = previewBridge()!;
  // Follow the tab side when available, otherwise the library side in settings.
  if (mixedBridge() && (tabId ? isHostTabId(tabId) : librarySideHost())) return (bridge as Mixed).clearDataOnHost(projectKey, expected);
  return bridge.clearData(projectKey, expected);
}

/** Open a new host tab on a mixed bridge only and return it with a prefixed ID. */
export function openOnHost(projectKey: string, folder: string, url: string): Promise<PreviewTab> {
  if (!mixedBridge()) return Promise.reject(new Error(t('browser.remote.noWindow')));
  return (previewBridge() as Mixed).openOnHost(projectKey, folder, url);
}
