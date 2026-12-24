// Web and remote computer windows share a relay bridge for viewing and controlling connected computer tabs via remote:browser.
// The caller defines request transport and error construction.
import type { PreviewBrowserBridge, PreviewCandidates, PreviewConsoleEntry, PreviewTab, RemoteBrowserCapture, RemoteBrowserFetched, RemoteBrowserInput,
  RemoteBrowserPickAt, RemoteBrowserRect, RemoteBrowserRelay, RemoteBrowserRequest, Snapshot } from '../shared/contracts.js';
import type { PreviewAttachCheck, PreviewTabAttach, RemoteBrowserFound, RemoteBrowserPageMenu } from '../shared/preview-bridge.js';
import type { BrowserStorageMode, BrowserStorageSwitch } from '../shared/browser-origins.js';
import type { BrowserLibraryReceiveBridge } from '../shared/web-gap-bridge.js';
import type { RevealTab } from './browser-agent-reveal.js';
import type { PreviewBookmark, PreviewBookmarkAction, PreviewBookmarkControlResult, PreviewBookmarksChange, PreviewDownloadAction, PreviewDownloadControlResult,
  PreviewDownloadEntry, PreviewDownloadsChange, PreviewHistoryChange, PreviewHistoryDeleteResult, PreviewHistoryDeleteTarget, PreviewHistoryPage, PreviewHistoryQuery,
  PreviewHistorySuggestion } from '../shared/preview-tab.js';
import type { PreviewLoginState } from '../shared/preview-tab.js';
import type { PreviewFindOptions, PreviewFindShortcut, PreviewFound, PreviewPageActionResult, PreviewPageMenu, PreviewPageMenuItem, PreviewZoomStep } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';

export interface RelayBrowserDeps {
  send(request: RemoteBrowserRequest): Promise<unknown>;
  fail(message: string): Error;
  /** Is polling allowed? */
  enabled(): boolean;
  /** Open URLs in this device's browser. Fall back to window.open. Electron windows provide this because they reject new windows. */
  openUrl?(url: string): Promise<void>;
  /** Receive completed downloads locally. Default to the raw response. Web windows delegate to browser downloads. */
  fetchDownload?(request: { action: 'download-fetch'; tabId: string; id: string } | { action: 'pdf'; tabId: string }
    | { action: 'download-receive'; projectKey: string; id: string }): Promise<RemoteBrowserFetched>;
  /** Check remote-browser-page on every call since capabilities arrive after connection. Hide new actions unless advertised. */
  page?(): boolean;
  /** Check remote-browser-copy on every call after connection. Hide tab copy attachments and board insertion unless advertised. */
  copy?(): boolean;
  /** Check remote-browser-library on every call after connection. Hide library, suggestions, storage mode and change subscriptions unless advertised. */
  library?(): boolean;
  /** Check remote-browser-login-offers on every call after connection. Hide loginStates, loginAnswer and onLogin unless advertised. */
  login?(): boolean;
  /** Subscribe to connected computer app events and return unsubscribe. Reconnection greetings (remote:hello) use the same channel. */
  events?(listener: (channel: string, args: unknown[]) => void): () => void;
}

/** Poll tabs every two seconds with remote view active and every five otherwise. */
const POLL_VIEW_MS = 2000;
const POLL_IDLE_MS = 5000;
/** Consider remote view active if the last capture falls within this interval. */
const VIEW_RECENT_MS = 10_000;

/** Is this address reachable only on this computer? */
function localAddress(url: string): boolean {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return host === 'localhost' || host.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '[::1]';
}

/** Is the change payload an object with a projectKey string? */
function hasProjectKey(value: unknown): value is { projectKey: string } {
  return !!value && typeof value === 'object' && typeof (value as { projectKey?: unknown }).projectKey === 'string' && (value as { projectKey: string }).projectKey !== '';
}

/** Interval for batching bookmark changes by project. */
const BOOKMARK_REREAD_MS = 300;

export function createRelayBrowser(deps: RelayBrowserDeps): PreviewBrowserBridge & BrowserLibraryReceiveBridge & { relay: RemoteBrowserRelay } {
  const { send, fail, enabled } = deps;

  let lastCaptureAt = 0;
  /** Last known URL per tab ID for opening in the system browser. */
  const urls = new Map<string, string>();
  /** Last announced tab representation as JSON across projects. Polls report only differences. */
  let known = new Map<string, string>();
  /** Projects already listed via tabs or open. Report new and changed tabs there even on first poll. */
  const listedKeys = new Set<string>();
  /** Has any poll succeeded? Initial filtering differs because the first result includes state predating panel opening. */
  let primed = false;
  /** Last successful poll time and last agentOp.seq per observed tab (zero if absent) for detecting missed AI actions. */
  let lastReadAt = 0;
  const opSeen = new Map<string, number>();
  const listeners = new Set<(tab: PreviewTab | { id: string; closed: true }) => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Project per tab ID for refreshing its list after tab row actions. */
  const projects = new Map<string, string>();
  /** Latest find invalidation generation per tab from capture responses and find results. */
  const epochs = new Map<string, number>();
  /** Outstanding find requests from this view per tab. */
  const findWaiting = new Map<string, number>();
  /** Tabs with deferred resets pending find responses. */
  const deferredReset = new Set<string>();
  const foundListeners = new Set<(event: PreviewFound) => void>();
  const shortcutListeners = new Set<(event: PreviewFindShortcut) => void>();
  const menuListeners = new Set<(event: PreviewPageMenu) => void>();
  /** Find owner token for this view, up to 64 characters. Avoid crypto.randomUUID because web access may use HTTP. */
  const owner = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`.slice(0, 64);

  const note = (tab: PreviewTab) => { urls.set(tab.id, tab.url); projects.set(tab.id, tab.projectKey); return tab; };
  const noteAll = (list: PreviewTab[]) => { list.forEach(note); return list; };
  /** Clear closed tab state including announced representation, project, find generation and login status. */
  const forget = (id: string) => { known.delete(id); opSeen.delete(id); projects.delete(id); epochs.delete(id); findWaiting.delete(id); deferredReset.delete(id); dropLogin(id); };
  const emit = <E>(listeners: Set<(event: E) => void>, event: E) => { for (const listener of [...listeners]) listener(event); };

  // For remote-browser-login-offers reread offers during tab polling without another timer. Notify onLogin only for changes since last announcement.
  const loginListeners = new Set<(state: PreviewLoginState) => void>();
  /** Last announced or received login state per tab as JSON. */
  const loginKnown = new Map<string, string>();
  /** Discard late responses after a newer read starts or the cache clears using this generation. */
  let loginSeq = 0;
  /** Clear a closed tab's cache and announce no offer. */
  function dropLogin(tabId: string): void {
    loginSeq += 1;
    if (loginKnown.delete(tabId)) emit(loginListeners, { tabId, logins: 0, offer: null });
  }
  /** Clear all caches on disconnection and announce no offers. */
  const dropLogins = () => { loginSeq += 1; for (const id of [...loginKnown.keys()]) dropLogin(id); };
  /** Reconcile results with cache. With announce, report changed tabs but silently remember first sightings without offers or guidance. */
  const applyLogins = (list: PreviewLoginState[], announce: boolean) => {
    const present = new Set(list.map(state => state.tabId));
    for (const id of [...loginKnown.keys()]) {
      if (present.has(id)) continue;
      if (announce) dropLogin(id); else loginKnown.delete(id);
    }
    for (const state of list) {
      const key = JSON.stringify(state);
      const before = loginKnown.get(state.tabId);
      if (before === key) continue;
      loginKnown.set(state.tabId, key);
      if (announce && (before !== undefined || state.offer || state.unavailable)) emit(loginListeners, state);
    }
  };
  /** Read once and announce changes. Ignore failures until the next poll catches up. */
  const readLogins = async (): Promise<void> => {
    if (!deps.login?.()) return;
    const seq = (loginSeq += 1);
    try {
      const list = await send({ action: 'login-states' }) as PreviewLoginState[];
      if (seq === loginSeq) applyLogins(list, true);
    } catch { if (seq === loginSeq) dropLogins(); /* Even on permission denial clear only for the latest read. Repopulate on the next successful poll. */ }
  };

  /** Emit and clear deferred reset once no find requests remain. */
  const flushDeferredReset = (tabId: string) => {
    if (findWaiting.has(tabId) || !deferredReset.delete(tabId)) return;
    emit(foundListeners, { tabId, gen: 0, active: 0, matches: 0, reset: true });
  };

  /** After successful tab actions refresh the project list once and notify onTab subscribers of changes including order. Polls recover silently from failures. */
  const refresh = async (projectKey: string | undefined) => {
    if (!projectKey) return;
    try {
      const list = noteAll(await send({ action: 'tabs', projectKey }) as PreviewTab[]);
      listedKeys.add(projectKey);
      const ids = new Set(list.map(tab => tab.id));
      const gone = [...known.keys()].filter(id => projects.get(id) === projectKey && !ids.has(id));
      const changed = list.filter(tab => known.get(tab.id) !== JSON.stringify(tab));
      for (const tab of list) known.set(tab.id, JSON.stringify(tab));
      for (const id of gone) forget(id);
      for (const tab of changed) emit(listeners, tab);
      for (const id of gone) emit(listeners, { id, closed: true });
    } catch { /* Ignore silently. */ }
  };
  /** Remember newly received tabs as in open. */
  const remember = (tab: PreviewTab) => { note(tab); listedKeys.add(tab.projectKey); known.set(tab.id, JSON.stringify(tab)); return tab; };

  const poll = async () => {
    timer = undefined;
    if (!listeners.size) return;
    if (enabled() && document.visibilityState !== 'hidden') {
      try {
        const list = noteAll(await send({ action: 'tabs' }) as PreviewTab[]);
        if (listeners.size) {
          // Announcing all initial tabs as new would override selection with preexisting user tabs.
          // Initially announce only agentActive, handoff and takeover tabs plus new or changed tabs in projects already listed by the panel.
          // Always announce closures. Initially known contains only panel-listed tabs, so only intervening closures qualify.
          const first = !primed;
          // Desktop receives immediate activity events. Polling misses short AI operations on new tabs completed between polls.
          // Flag a missed first operation for browser-agent-reveal.ts if an owned tab was unseen or at sequence zero last poll and is now idle after its first operation.
          // Exclude subsequent operations on existing tabs, initial polls and delayed polls after hiding or disconnection to avoid surfacing old activity.
          // Only polling updates the sequence baseline so tabs and open cannot consume events.
          const now = Date.now();
          const recent = !first && now - lastReadAt <= POLL_IDLE_MS * 2;
          const next = new Map<string, string>();
          const events: RevealTab[] = [];
          for (const tab of list) {
            const json = JSON.stringify(tab);
            next.set(tab.id, json);
            const seq = tab.agentOp?.seq ?? 0;
            const before = opSeen.get(tab.id);
            opSeen.set(tab.id, seq);
            if (recent && seq > 0 && !before && tab.ownerSessionId && !tab.agentActive) events.push({ ...tab, agentMissed: true });
            else if (known.get(tab.id) !== json && (!first || tab.agentActive || tab.handoff || tab.takeover || listedKeys.has(tab.projectKey))) events.push(tab);
          }
          const gone = [...known.keys()].filter(id => !next.has(id));
          lastReadAt = now;
          known = next;
          for (const id of gone) forget(id);
          primed = true;
          for (const event of events) emit(listeners, event);
          for (const id of gone) emit(listeners, { id, closed: true });
        }
        if (loginListeners.size) await readLogins();
      } catch { dropLogins(); /* Retry silently next poll. */ }
    }
    if (listeners.size && !timer) timer = setTimeout(() => { void poll(); }, Date.now() - lastCaptureAt < VIEW_RECENT_MS ? POLL_VIEW_MS : POLL_IDLE_MS);
  };

  const noWindow = () => Promise.reject(fail(t('browser.remote.noWindow'))) as Promise<never>;
  const noPick = () => Promise.reject(fail(t('browser.remote.noPick'))) as Promise<never>;
  const noStorage = () => Promise.reject(fail(t('browser.remote.noStorage'))) as Promise<never>;
  const unsubscribed = () => () => undefined;

  const relay: RemoteBrowserRelay = {
    capture: async (tabId, since, view) => {
      lastCaptureAt = Date.now();
      const result = await (send({ action: 'capture', tabId, owner, ...(since ? { since } : {}), ...(view ? { view } : {}) }) as Promise<RemoteBrowserCapture>).catch(async (reason: unknown) => {
        // The tab may have closed since the last poll, as a finished popup does. Announce that now instead of showing a read failure until the next poll.
        await refresh(projects.get(tabId));
        throw reason;
      });
      note(result.tab);
      // Signal clearing find counts when generation changes on navigation, stop, closure or owner change. Skip first capture without a baseline.
      if (result.findEpoch !== undefined) {
        const before = epochs.get(tabId);
        epochs.set(tabId, result.findEpoch);
        if (before !== undefined && before !== result.findEpoch) {
          if (findWaiting.has(tabId)) deferredReset.add(tabId);
          else emit(foundListeners, { tabId, gen: 0, active: 0, matches: 0, reset: true });
        }
      }
      return result;
    },
    input: async (tabId: string, input: RemoteBrowserInput) => {
      // Older hosts return only { ok } without copied.
      const result = await send({ action: 'input', tabId, input }) as { copied?: unknown } | null;
      return typeof result?.copied === 'string' ? { copied: result.copied } : undefined;
    },
    viewEnd: tabId => { void send({ action: 'view-end', tabId }).catch(() => undefined); },
    pickAt: async (tabId, x, y, peek) => await send({ action: 'pick-at', tabId, x, y, ...(peek ? { peek: true } : {}) }) as RemoteBrowserPickAt | null,
    fetchDownload: async (tabId, id) => {
      const request = { action: 'download-fetch' as const, tabId, id };
      return deps.fetchDownload ? deps.fetchDownload(request) : await send(request) as RemoteBrowserFetched;
    },
    // Propagate errors unchanged when older hosts reject unsupported takeover or return actions.
    takeover: async (tabId, on) => { await send({ action: 'takeover', tabId, on }); },
    // Expose page menus and find shortcuts only for hosts advertising support.
    get pageMenu() { return deps.page?.() ? pageMenu : undefined; },
    get findShortcut() { return deps.page?.() ? findShortcut : undefined; },
  };

  const pageMenu = async (tabId: string, press: string, x: number, y: number): Promise<void> => {
    const menu = await send({ action: 'page-menu', tabId, press }) as RemoteBrowserPageMenu | null;
    if (!menu) return;
    const copy: NonNullable<PreviewPageMenu['copy']> = {};
    if (menu.link) copy.link = menu.link;
    if (menu.selection) copy.selection = menu.selection;
    // Use gen 0 to skip generation comparisons because web panels lack desktop surface generations (undefined).
    emit(menuListeners, { tabId, token: menu.token, gen: 0, x, y, items: menu.items, copy });
  };
  const findShortcut = (tabId: string, action: PreviewFindShortcut['action']): void => { emit(shortcutListeners, { tabId, action }); };

  /** Feature-gated methods. Each getter rechecks the flag and returns a function or undefined. */
  const tabOp = {
    pin: async (tabId: string, on: boolean) => { await send({ action: 'pin', tabId, on }); await refresh(projects.get(tabId)); },
    mute: async (tabId: string, on: boolean) => { await send({ action: 'mute', tabId, on }); },
    move: async (tabId: string, toIndex: number) => { await send({ action: 'move', tabId, toIndex }); await refresh(projects.get(tabId)); },
    duplicate: async (tabId: string) => {
      const tab = remember(await send({ action: 'duplicate', tabId }) as PreviewTab);
      await refresh(tab.projectKey);
      return tab;
    },
    reopenClosed: async (projectKey: string, folder: string) => {
      const got = await send({ action: 'reopen', projectKey, folder }) as PreviewTab | null;
      if (!got) return null;
      const tab = remember(got);
      await refresh(projectKey);
      return tab;
    },
    keep: async (tabId: string, on: boolean) => { await send({ action: 'keep', tabId, on }); },
    zoom: async (tabId: string, step: PreviewZoomStep) => { await send({ action: 'zoom', tabId, step }); },
    find: async (tabId: string, text: string, options: PreviewFindOptions) => {
      // Defer resets from generation changes while awaiting a response until this find settles to avoid clearing the new search.
      findWaiting.set(tabId, (findWaiting.get(tabId) ?? 0) + 1);
      let found: RemoteBrowserFound | null = null;
      let failed = true;
      try {
        found = await send({ action: 'find', tabId, owner, text, options }) as RemoteBrowserFound | null;
        failed = false;
      } finally {
        const left = (findWaiting.get(tabId) ?? 1) - 1;
        if (left > 0) findWaiting.set(tabId, left); else findWaiting.delete(tabId);
        if (failed) flushDeferredReset(tabId);
      }
      if (!found) { flushDeferredReset(tabId); return; }
      const seen = epochs.get(tabId);
      // Discard late results if a subsequent capture reported a newer generation.
      if (seen !== undefined && found.epoch < seen) { flushDeferredReset(tabId); return; }
      deferredReset.delete(tabId);
      epochs.set(tabId, found.epoch);
      emit(foundListeners, { tabId, gen: options.gen, active: found.active, matches: found.matches });
    },
    stopFind: async (tabId: string) => { await send({ action: 'find-stop', tabId, owner }); },
    pageAction: async (tabId: string, token: string, item: PreviewPageMenuItem) => (await send({ action: 'page-action', tabId, token, item }) ?? {}) as PreviewPageActionResult,
    savePdf: async (tabId: string): Promise<string | null> => {
      const request = { action: 'pdf' as const, tabId };
      return (deps.fetchDownload ? await deps.fetchDownload(request) : await send(request) as RemoteBrowserFetched).name;
    },
  };
  /** Tab copy attachments, pre-send confirmation and board insertion. The connected computer generates text and images. This view receives IDs only. */
  const copyOp = {
    attachTab: async (sessionId: string, tabId: string, language?: 'ko' | 'en') =>
      await send({ action: 'attach-tab', sessionId, tabId, ...(language ? { language } : {}) }) as PreviewTabAttach<Snapshot>,
    attachCheck: async (sessionId: string, attachmentIds: string[]) => await send({ action: 'attach-check', sessionId, attachmentIds }) as PreviewAttachCheck,
    boardShot: async (tabId: string, boardId: string, rect?: RemoteBrowserRect) =>
      await send({ action: 'board-shot', tabId, boardId, ...(rect ? { rect } : {}) }) as { cardId: string },
  };
  /** Expose downloads, history, bookmarks and storage mode only with remote-browser-library. */
  const libraryOp = {
    downloads: async (projectKey: string, check?: boolean) =>
      await send({ action: 'downloads', projectKey, ...(check === undefined ? {} : { check }) }) as PreviewDownloadEntry[],
    downloadControl: async (projectKey: string, id: string, action: PreviewDownloadAction): Promise<PreviewDownloadControlResult> => {
      // Reject reveal in folder because the host file manager is invisible on web. Use downloadReceive instead.
      if (action === 'show') return noWindow();
      return await send({ action: 'download-control', projectKey, id, control: action }) as PreviewDownloadControlResult;
    },
    downloadReceive: async (projectKey: string, id: string): Promise<string> => {
      const request = { action: 'download-receive' as const, projectKey, id };
      return (deps.fetchDownload ? await deps.fetchDownload(request) : await send(request) as RemoteBrowserFetched).name;
    },
    history: async (projectKey: string, query: PreviewHistoryQuery) => {
      // Pass viewer through when present since it only narrows results (other users' chats expose only id, at, who and origin). Copy only allowed fields into a fresh object.
      const safe: PreviewHistoryQuery = {};
      if (query.viewer !== undefined) safe.viewer = query.viewer;
      if (query.query !== undefined) safe.query = query.query;
      if (query.who !== undefined) safe.who = query.who;
      if (query.offset !== undefined) safe.offset = query.offset;
      if (query.limit !== undefined) safe.limit = query.limit;
      if (query.id !== undefined) safe.id = query.id;
      return await send({ action: 'history', projectKey, query: safe }) as PreviewHistoryPage;
    },
    historyDelete: async (projectKey: string, target: PreviewHistoryDeleteTarget) =>
      await send({ action: 'history-delete', projectKey, target }) as PreviewHistoryDeleteResult,
    historySuggest: async (projectKey: string, text: string) =>
      await send({ action: 'history-suggest', projectKey, text }) as PreviewHistorySuggestion[],
    bookmarks: async (projectKey: string) => await send({ action: 'bookmarks', projectKey }) as PreviewBookmark[],
    bookmarkControl: async (projectKey: string, action: PreviewBookmarkAction) =>
      await send({ action: 'bookmark-control', projectKey, control: action }) as PreviewBookmarkControlResult,
  };

  /** Expose login save offers and answers only with remote-browser-login-offers. Reject 'never' remotely. */
  const loginOp = {
    // Fill missed events with a UI read. Update cache silently to suppress identical notifications on the next poll.
    states: async (): Promise<PreviewLoginState[]> => {
      const seq = (loginSeq += 1);
      const list = await send({ action: 'login-states' }) as PreviewLoginState[];
      if (seq === loginSeq) { applyLogins(list, false); return list; }
      // Return current cache instead of late results after newer reads or cleanup to avoid reviving dismissed offers.
      return [...loginKnown.values()].map(value => JSON.parse(value) as PreviewLoginState);
    },
    answer: async (tabId: string, offerId: string, answer: 'save' | 'skip' | 'never'): Promise<void> => {
      if (answer === 'never') throw fail(t('browser.remote.noPick'));
      await send({ action: 'login-answer', tabId, offerId, answer });
      await readLogins();
    },
    onLogin: (listener: (state: PreviewLoginState) => void) => { loginListeners.add(listener); return () => { loginListeners.delete(listener); }; },
  };

  // Share one event subscription while any subscriber remains. Release subscription and timers when all leave. No polling.
  const downloadListeners = new Set<(change: PreviewDownloadsChange) => void>();
  const historyListeners = new Set<(change: PreviewHistoryChange) => void>();
  const bookmarkListeners = new Set<(change: PreviewBookmarksChange) => void>();
  const resyncListeners = new Set<() => void>();
  const detectedListeners = new Set<(event: { terminalId: string; folder: string; url: string }) => void>();
  let eventsOff: (() => void) | undefined;
  /** Pending bookmark refresh timers by project. */
  const bookmarkTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Allocate per-project bookmark refresh generations globally to avoid collisions with stale responses after resubscribing. */
  const bookmarkGens = new Map<string, number>();
  let bookmarkSeq = 0;

  const rereadBookmarks = async (projectKey: string) => {
    bookmarkTimers.delete(projectKey);
    if (!bookmarkListeners.size) return;
    const gen = ++bookmarkSeq;
    bookmarkGens.set(projectKey, gen);
    try {
      const bookmarks = await send({ action: 'bookmarks', projectKey }) as PreviewBookmark[];
      // Responses are stale after a newer read or unsubscribe.
      if (bookmarkGens.get(projectKey) !== gen || !bookmarkListeners.size) return;
      emit(bookmarkListeners, { projectKey, bookmarks });
    } catch { /* Ignore silently. */ }
  };
  const handleHostEvent = (channel: string, args: unknown[]) => {
    if (channel === 'lair:browser-downloads-changed') {
      if (hasProjectKey(args[0])) emit(downloadListeners, args[0] as PreviewDownloadsChange);
    } else if (channel === 'lair:browser-history-changed') {
      if (hasProjectKey(args[0])) emit(historyListeners, args[0] as PreviewHistoryChange);
    } else if (channel === 'lair:browser-bookmarks-changed') {
      if (!hasProjectKey(args[0]) || !bookmarkListeners.size) return;
      const { projectKey } = args[0];
      if (!bookmarkTimers.has(projectKey)) bookmarkTimers.set(projectKey, setTimeout(() => { void rereadBookmarks(projectKey); }, BOOKMARK_REREAD_MS));
    } else if (channel === 'lair:browser-detected') {
      const found = args[0] as { terminalId?: unknown; folder?: unknown; url?: unknown } | undefined;
      if (typeof found?.terminalId === 'string' && typeof found.folder === 'string' && typeof found.url === 'string') emit(detectedListeners, { terminalId: found.terminalId, folder: found.folder, url: found.url });
    } else if (channel === 'remote:hello') {
      // Resync on every subscribed greeting. Library subscriptions usually follow connection, so even the first greeting may mean reconnection. Initial connections incur only one extra read.
      for (const listener of [...resyncListeners]) listener();
    }
  };
  const watching = () => downloadListeners.size + historyListeners.size + bookmarkListeners.size + resyncListeners.size + detectedListeners.size > 0;
  const attachEvents = () => {
    if (eventsOff || !deps.events) return;
    eventsOff = deps.events(handleHostEvent);
  };
  const detachEvents = () => {
    if (!bookmarkListeners.size) {
      for (const timer of bookmarkTimers.values()) clearTimeout(timer);
      bookmarkTimers.clear();
      bookmarkGens.clear();
    }
    if (watching()) return;
    eventsOff?.();
    eventsOff = undefined;
  };
  const watch = <L>(set: Set<L>) => (listener: L) => {
    set.add(listener);
    attachEvents();
    return () => { set.delete(listener); detachEvents(); };
  };

  const subscribe = <E>(set: Set<(event: E) => void>) => (listener: (event: E) => void) => { set.add(listener); return () => { set.delete(listener); }; };

  return {
    relay,
    get pin() { return deps.page?.() ? tabOp.pin : undefined; },
    get mute() { return deps.page?.() ? tabOp.mute : undefined; },
    get move() { return deps.page?.() ? tabOp.move : undefined; },
    get duplicate() { return deps.page?.() ? tabOp.duplicate : undefined; },
    get reopenClosed() { return deps.page?.() ? tabOp.reopenClosed : undefined; },
    get keep() { return deps.page?.() ? tabOp.keep : undefined; },
    get zoom() { return deps.page?.() ? tabOp.zoom : undefined; },
    get find() { return deps.page?.() ? tabOp.find : undefined; },
    get stopFind() { return deps.page?.() ? tabOp.stopFind : undefined; },
    get pageAction() { return deps.page?.() ? tabOp.pageAction : undefined; },
    get savePdf() { return deps.page?.() ? tabOp.savePdf : undefined; },
    get attachTab() { return deps.copy?.() ? copyOp.attachTab : undefined; },
    get attachCheck() { return deps.copy?.() ? copyOp.attachCheck : undefined; },
    get boardShot() { return deps.copy?.() ? copyOp.boardShot : undefined; },
    get downloads() { return deps.library?.() ? libraryOp.downloads : undefined; },
    get downloadControl() { return deps.library?.() ? libraryOp.downloadControl : undefined; },
    get downloadReceive() { return deps.library?.() ? libraryOp.downloadReceive : undefined; },
    get history() { return deps.library?.() ? libraryOp.history : undefined; },
    get historyDelete() { return deps.library?.() ? libraryOp.historyDelete : undefined; },
    get historySuggest() { return deps.library?.() ? libraryOp.historySuggest : undefined; },
    get bookmarks() { return deps.library?.() ? libraryOp.bookmarks : undefined; },
    get bookmarkControl() { return deps.library?.() ? libraryOp.bookmarkControl : undefined; },
    get loginStates() { return deps.login?.() ? loginOp.states : undefined; },
    get loginAnswer() { return deps.login?.() ? loginOp.answer : undefined; },
    // Subscribe once at module load even before capabilities arrive. readLogins checks capability on each poll before reading.
    get onLogin() { return deps.login ? loginOp.onLogin : undefined; },
    get onDownloadsChanged() { return deps.library?.() ? watch(downloadListeners) : undefined; },
    get onHistoryChanged() { return deps.library?.() ? watch(historyListeners) : undefined; },
    get onBookmarksChanged() { return deps.library?.() ? watch(bookmarkListeners) : undefined; },
    get onLibraryResync() { return deps.library?.() ? watch(resyncListeners) : undefined; },
    onFound: subscribe(foundListeners),
    onFindShortcut: subscribe(shortcutListeners),
    onPageMenu: subscribe(menuListeners),
    tabs: async (projectKey, options) => {
      const list = noteAll(await send({ action: 'tabs', projectKey, ...(options?.restore === false ? { restore: false } : {}) }) as PreviewTab[]);
      listedKeys.add(projectKey);
      for (const tab of list) known.set(tab.id, JSON.stringify(tab));
      return list;
    },
    open: async (projectKey, folder, url) => {
      const tab = note(await send({ action: 'open', projectKey, folder, url }) as PreviewTab);
      listedKeys.add(projectKey);
      known.set(tab.id, JSON.stringify(tab));
      return tab;
    },
    navigate: async (tabId, target) => { await send({ action: 'navigate', tabId, target }); },
    close: async tabId => { await send({ action: 'close', tabId }); },
    show: () => undefined,
    cover: () => Promise.resolve(null),
    console: tabId => send({ action: 'console', tabId }) as Promise<PreviewConsoleEntry[]>,
    answerDialog: async (tabId, accept, text, seq) => { await send({ action: 'dialog', tabId, accept, ...(text === undefined ? {} : { text }), ...(seq === undefined ? {} : { seq }) }); },
    continueCertificate: async tabId => { await send({ action: 'certificate', tabId }); },
    clearData: async (projectKey, expected) => {
      const got = await send({ action: 'clear-data', projectKey, ...(expected ? { expectedMode: expected } : {}) });
      // Newer hosts return cleared. Preserve false and assume true only for older hosts missing the field.
      const cleared = got && typeof got === 'object' ? (got as { cleared?: unknown }).cleared : undefined;
      return typeof cleared === 'boolean' ? cleared : true;
    },
    // Allow reading and changing storage mode only on hosts advertising remote-browser-library. Reject otherwise.
    storageMode: () => deps.library?.() ? send({ action: 'storage-mode' }) as Promise<BrowserStorageMode> : noStorage(),
    setStorageMode: mode => deps.library?.() ? send({ action: 'set-storage-mode', mode }) as Promise<BrowserStorageSwitch> : noStorage(),
    devtools: () => noWindow(),
    openExternal: async tabId => {
      const url = urls.get(tabId) ?? '';
      if (!url || url === 'about:blank' || localAddress(url)) throw fail(t('browser.remote.localOnly'));
      if (deps.openUrl) await deps.openUrl(url);
      else window.open(url, '_blank', 'noopener');
    },
    share: async (tabId, sessionId) => { await send({ action: 'share', tabId, sessionId }); },
    pick: () => noPick(),
    onPick: unsubscribed,
    onPickEnd: unsubscribed,
    area: () => noPick(),
    onArea: unsubscribed,
    onPickToggle: unsubscribed,
    setWidth: async (tabId, width) => { await send({ action: 'width', tabId, width }); },
    downloadCancel: async tabId => { await send({ action: 'download-cancel', tabId }); },
    downloadShow: () => noWindow(),
    attachImage: (sessionId, source) => send({ action: 'attach', sessionId, source }) as Promise<Snapshot | null>,
    onDetected: watch(detectedListeners),
    candidates: (projectKey, folder, ports) => send({ action: 'candidates', projectKey, folder, ...(ports ? { ports } : {}) }) as Promise<PreviewCandidates>,
    onTab: listener => {
      listeners.add(listener);
      if (!timer) timer = setTimeout(() => { void poll(); }, 0);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && timer) { clearTimeout(timer); timer = undefined; }
      };
    },
  };
}
