// Library sheet for downloads, history and bookmarks.
// The sheet overlays its sibling .browser-stage. browser-panel.ts sync hides the web view while open.
// Fetch downloads only on open and project changes. Then update only rows reported by onDownloadsChanged.
// Fetch history only while visible, batching changes for 300ms per refresh. Render bookmarks directly from the panel's BookmarkStore.
// The saved login vault tab from browser-vault.ts fetches once when shown.
// Release subscriptions, timers and context menus on close or panel disposal.
import {
  PREVIEW_DOWNLOAD_ACTIONS, PREVIEW_HISTORY_PAGE_LIMIT, PREVIEW_HISTORY_RANGES, PREVIEW_HISTORY_WHO,
  type PreviewBookmark, type PreviewBookmarkAction, type PreviewBookmarkControlResult, type PreviewDownloadAction, type PreviewDownloadControlResult,
  type PreviewDownloadEntry, type PreviewDownloadsChange, type PreviewDownloadState, type PreviewHistoryChange, type PreviewHistoryDeleteResult,
  type PreviewHistoryDeleteTarget, type PreviewHistoryEntry, type PreviewHistoryPage, type PreviewHistoryQuery, type PreviewHistoryRange, type PreviewHistoryWho,
} from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { onLibrarySide, previewBridge } from './browser-bridge.js';
import { onBrowserManaged, sameStore } from './browser-manage-sync.js';
import { createProfilesPane, profilesAvailable } from './browser-profiles.js';
import { loadStorageMode, storageModeNow } from './browser-storage.js';
import { createLoginsPane, type VaultSource } from './browser-vault.js';
import { onWebResync, webChangeBlock, webLibrary, webReceive } from './browser-web-library.js';
import { onInputOpenChange } from './view-only.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { icon } from './icon-render.js';
import { messageOf, node } from './util.js';

// Bridge

/** Read and manage user downloads for this project. */
export interface DownloadSource {
  projectKey: string;
  /** Desktop checks completed files for existence only when check is true (on open only). */
  list(check: boolean): Promise<PreviewDownloadEntry[]>;
  control(id: string, action: PreviewDownloadAction): Promise<PreviewDownloadControlResult>;
}

/** Return download access or undefined to hide the sheet without a project or bridge methods, including unadvertised web support. */
export function downloadSource(projectKey: string): DownloadSource | undefined {
  const bridge = previewBridge();
  if (!projectKey || !bridge || typeof bridge.downloads !== 'function' || typeof bridge.downloadControl !== 'function') return undefined;
  return {
    projectKey,
    list: check => bridge.downloads!(projectKey, check),
    control: (id, action) => bridge.downloadControl!(projectKey, id, action),
  };
}

/** Read and clear project history. */
export interface HistorySource {
  projectKey: string;
  list(query: PreviewHistoryQuery): Promise<PreviewHistoryPage>;
  remove(target: PreviewHistoryDeleteTarget): Promise<PreviewHistoryDeleteResult>;
}

/** History access or undefined without bridge methods or a project. */
export function historySource(projectKey: string): HistorySource | undefined {
  const bridge = previewBridge();
  if (!projectKey || !bridge || typeof bridge.history !== 'function' || typeof bridge.historyDelete !== 'function') return undefined;
  return {
    projectKey,
    list: query => bridge.history!(projectKey, query),
    remove: target => bridge.historyDelete!(projectKey, target),
  };
}

/** Read and modify project bookmarks. */
export interface BookmarkSource {
  projectKey: string;
  list(): Promise<PreviewBookmark[]>;
  control(action: PreviewBookmarkAction): Promise<PreviewBookmarkControlResult>;
}

/** Bookmark access or undefined without bridge methods or a project. */
export function bookmarkSource(projectKey: string): BookmarkSource | undefined {
  const bridge = previewBridge();
  if (!projectKey || !bridge || typeof bridge.bookmarks !== 'function' || typeof bridge.bookmarkControl !== 'function') return undefined;
  return {
    projectKey,
    list: () => bridge.bookmarks!(projectKey),
    control: action => bridge.bookmarkControl!(projectKey, action),
  };
}

/** Row buttons, context menus and AI commands share this action availability check. */
export function downloadActionAllowed(entry: PreviewDownloadEntry, action: PreviewDownloadAction): boolean {
  switch (action) {
    case 'pause': return entry.live && entry.state === 'progress';
    case 'resume': return entry.live && (entry.state === 'paused' || entry.state === 'interrupted') && entry.canResume;
    case 'cancel': return entry.live;
    case 'show': return entry.state === 'done' && !entry.missing;
    case 'remove': return !entry.live;
    case 'clear-finished': return true;
  }
}

/** Action rejection reason. */
export function downloadReasonText(reason: 'gone' | 'busy' | 'missing' | 'not-allowed'): string {
  return t(`browser.library.reason.${reason}`);
}

/** History deletion rejection reason. */
export function historyReasonText(reason: Extract<PreviewHistoryDeleteResult, { ok: false }>['reason']): string {
  return t(`browser.history.reason.${reason}`);
}

/** Bookmark action rejection reason. */
export function bookmarkReasonText(reason: Extract<PreviewBookmarkControlResult, { ok: false }>['reason']): string {
  return t(`browser.bookmarks.reason.${reason}`);
}

// Bookmark store

/**
 * Fetch once when viewing a project. Keep an array and URL map updated via onBookmarksChanged.
 * The star, edit popover, bookmarks tab and address suggestions share this store. Unsubscribe on dispose.
 */
export interface BookmarkStore {
  /** Set the viewed project ('' if unavailable). Compare keys and reload only on change. */
  watch(key: string): void;
  available(): boolean;
  projectKey(): string;
  list(): readonly PreviewBookmark[];
  has(url: string): boolean;
  find(url: string): PreviewBookmark | undefined;
  byId(id: string): PreviewBookmark | undefined;
  /** Most recently added first. */
  recent(count: number): PreviewBookmark[];
  /** Last fetch error or ''. */
  failure(): string;
  /** Retry a failed initial fetch. */
  retry(): void;
  /** Reload even for the same project to recover missed web updates after reconnect. Discard stale replies by sequence. */
  reload(): void;
  /** forKey identifies the project at action start. Reject with gone if it changed. */
  control(action: PreviewBookmarkAction, forKey?: string): Promise<PreviewBookmarkControlResult>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createBookmarkStore(makeSource: (key: string) => BookmarkSource | undefined): BookmarkStore {
  let items: PreviewBookmark[] = [];
  const byUrl = new Map<string, PreviewBookmark>();
  const byIdMap = new Map<string, PreviewBookmark>();
  const listeners = new Set<() => void>();
  let asked = '';
  let key = '';
  let source: BookmarkSource | undefined;
  let seq = 0;
  let failed = '';
  let disposed = false;

  const notify = (): void => { for (const listener of Array.from(listeners)) listener(); };

  function apply(list: PreviewBookmark[]): void {
    items = list;
    byUrl.clear();
    byIdMap.clear();
    for (const bookmark of list) { byUrl.set(bookmark.url, bookmark); byIdMap.set(bookmark.id, bookmark); }
    failed = '';
    notify();
  }

  function fetchList(): void {
    const from = source;
    if (!from) return;
    const mine = ++seq;
    void from.list()
      .then(list => { if (mine === seq && !disposed) apply(list); })
      .catch((reason: unknown) => { if (mine === seq && !disposed) { failed = messageOf(reason); notify(); } });
  }

  // Notifications supersede pending fetches. Advance the sequence and subscribe on the first watch with access for late web capability announcements.
  let unsubscribe: (() => void) | undefined;
  const subscribeChanges = (): void => {
    if (unsubscribe) return;
    unsubscribe = previewBridge()?.onBookmarksChanged?.(change => {
      if (disposed || !key || change.projectKey !== key) return;
      seq += 1;
      apply(change.bookmarks);
    });
  };

  // Reload from the new local or remote library even for the same project.
  const offSide = onLibrarySide(() => {
    if (disposed || !asked) return;
    const again = asked;
    asked = '';
    store.watch(again);
  });

  const store: BookmarkStore = {
    watch(next) {
      if (disposed || next === asked) return;
      asked = next;
      seq += 1;
      source = next ? makeSource(next) : undefined;
      key = source ? next : '';
      if (key) subscribeChanges();
      items = [];
      byUrl.clear();
      byIdMap.clear();
      failed = '';
      notify();
      fetchList();
    },
    available: () => key !== '',
    projectKey: () => key,
    list: () => items,
    has: url => byUrl.has(url),
    find: url => byUrl.get(url),
    byId: id => byIdMap.get(id),
    recent: count => [...items].sort((a, b) => b.addedAt - a.addedAt).slice(0, count),
    failure: () => failed,
    retry() { if (failed) fetchList(); },
    reload() { if (!disposed && source) fetchList(); },
    async control(action, forKey = key) {
      const from = source;
      if (!from || forKey !== key) return { ok: false, reason: 'gone' };
      // Recheck web view-only access immediately before execution for star, popover and sheet actions alike.
      const block = webChangeBlock();
      if (block) throw new Error(block);
      const result = await from.control(action);
      // Apply success immediately to keep star and popover consistent until the full list notification arrives.
      if (result.ok && !disposed && from === source) {
        if (action.action === 'remove') { seq += 1; apply(items.filter(each => each.id !== action.id)); }
        else if (result.bookmark) {
          const changed = result.bookmark;
          const at = items.findIndex(each => each.id === changed.id);
          seq += 1;
          apply(at < 0 ? [...items, changed] : items.map((each, index) => (index === at ? changed : each)));
        }
      }
      return result;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      seq += 1;
      offSide();
      unsubscribe?.();
      listeners.clear();
    },
  };
  return store;
}

// Sheet

/** Row actions exclude the header action to clear all finished downloads. */
type RowAction = Exclude<PreviewDownloadAction, 'clear-finished'>;
const ROW_ACTIONS = PREVIEW_DOWNLOAD_ACTIONS.filter((action): action is RowAction => action !== 'clear-finished');
/** Web windows cannot show the host file manager. Replace show in folder with receive on this device. */
type RowButton = RowAction | 'receive';

/** Available row buttons. Web substitutes receive for show only if the bridge supports it. */
function rowButtons(entry: PreviewDownloadEntry): RowButton[] {
  const list: RowButton[] = [];
  for (const action of ROW_ACTIONS) {
    if (!downloadActionAllowed(entry, action)) continue;
    if (action === 'show' && webLibrary()) {
      if (webReceive()) list.push('receive');
      continue;
    }
    list.push(action);
  }
  return list;
}

export type LibraryTab = 'downloads' | 'history' | 'bookmarks' | 'logins' | 'profiles';
const TABS: readonly LibraryTab[] = ['downloads', 'history', 'bookmarks', 'logins', 'profiles'];
/** History page size shared with the desktop limit. */
const HISTORY_PAGE = PREVIEW_HISTORY_PAGE_LIMIT;
const SEARCH_DELAY_MS = 150;
const CHANGE_DELAY_MS = 300;

interface RowView {
  el: HTMLElement; name: HTMLElement; meta: HTMLElement; bar: HTMLElement; fill: HTMLElement; actions: HTMLElement;
  /** Mounted buttons. Busy state changes only their disabled property. */
  buttons: Map<RowButton, HTMLButtonElement>; signature: string;
}

interface HistoryRowView { el: HTMLElement; check: HTMLInputElement; name: HTMLElement; meta: HTMLElement; badge: HTMLElement; signature: string }

interface BookmarkRowView {
  el: HTMLElement; main: HTMLElement; name: HTMLElement; url: HTMLElement; actions: HTMLElement; editButton: HTMLButtonElement; removeButton: HTMLButtonElement;
  signature: string; editor: HTMLElement | null;
  /** During inline editing only, keep the save button and permission unsubscribe function for stopEdit. */
  editSave?: HTMLButtonElement; offGate?: () => void;
}

export interface LibraryDeps {
  /** Current panel project access or undefined on web, remote tabs or missing methods. */
  source(): DownloadSource | undefined;
  history(): HistorySource | undefined;
  /** Hide the login tab if browser-vault.ts access is undefined on web, remote tabs or missing bridge methods. */
  logins?(): VaultSource | undefined;
  /** Current local tab for registering two-factor codes against its origin. Null for missing or remote tabs. */
  activeTab?(): { id: string; url: string; projectKey: string } | null;
  /** Panel-owned bookmark store for the sheet to read and update. */
  bookmarks: BookmarkStore;
  stage(): HTMLElement | undefined;
  schedule(): void;
  /** The panel supplies URL copying and Korean IME key checks to avoid circular imports of panel and menu actions. */
  copyText(text: string): void;
  composingKey(event: KeyboardEvent): boolean;
  /** Fallback focus target if the opener is hidden on close. */
  fallbackFocus(): HTMLElement | undefined;
  /** Open history or bookmark rows in a new tab or the current tab if newTab is false. Use a new tab if missing or AI-owned. */
  openUrl(url: string, newTab: boolean): void;
  /** The panel supplies the shared editor for new or existing history bookmarks to avoid circular imports. Fall back to a notification. */
  editBookmark?(bookmark: PreviewBookmark, anchor: HTMLElement): void;
}

export interface BrowserLibrary {
  /** Sheet mounted beside the stage. */
  sheet: HTMLElement;
  /** Toolbar button visible only for active downloads or completions since opening. */
  button: HTMLButtonElement;
  available(): boolean;
  isOpen(): boolean;
  open(opener?: HTMLElement, tab?: LibraryTab): void;
  close(): void;
  /** Align with the stage top when sync runs while open. */
  place(): void;
  /** paint compares project and support values to reconcile lists and buttons. */
  update(): void;
  dispose(): void;
}

/** Check nodeType across child documents with different window constructors. */
const elementOf = (value: unknown): HTMLElement | null => (value && (value as Node).nodeType === 1 ? value as HTMLElement : null);

const finished = (state: PreviewDownloadState): boolean => state === 'done' || state === 'failed' || state === 'cancelled';

function bytesText(bytes: number): string {
  if (bytes < 1024) return t('browser.panel.bytes', { n: bytes });
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB`;
}

function stateText(entry: PreviewDownloadEntry): string {
  switch (entry.state) {
    case 'progress': return entry.total ? t('browser.library.state.progress', { n: Math.min(100, Math.floor((entry.received / entry.total) * 100)) }) : t('browser.library.state.progressNoTotal');
    case 'paused': return t('browser.library.state.paused');
    case 'interrupted': return entry.live && entry.canResume ? t('browser.library.state.interruptedResume') : t('browser.library.state.interruptedNoResume');
    case 'done': return entry.missing ? t('browser.library.state.missing') : t('browser.library.state.done');
    case 'failed': return t('browser.library.state.failed');
    case 'cancelled': return t('browser.library.state.cancelled');
  }
}

function timeText(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function hostText(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

/** Sheet instance number for scoping context menu selectors. */
let sheetScopeSeq = 0;

const dayKeyOf = (date: Date): string => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

export function createBrowserLibrary(deps: LibraryDeps): BrowserLibrary {
  const sheet = node('div', 'browser-library');
  sheet.hidden = true;
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', t('browser.library.sheetTitle'));
  const head = node('div', 'browser-library-head');
  const tablist = node('div', 'browser-library-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', t('browser.library.tabsAria'));
  const tabButtons = new Map<LibraryTab, HTMLButtonElement>();
  for (const name of TABS) {
    const tabButton = node('button', 'browser-library-tab', t(`browser.library.tab.${name}`));
    tabButton.type = 'button';
    tabButton.setAttribute('role', 'tab');
    tabButton.setAttribute('aria-selected', 'false');
    tabButton.tabIndex = -1;
    tabButton.dataset.tab = name;
    tabButtons.set(name, tabButton);
    tablist.append(tabButton);
  }
  const clearButton = node('button', 'btn btn-ghost browser-library-clear', t('browser.library.clearFinished'));
  clearButton.type = 'button';
  clearButton.disabled = true;
  const closeButton = node('button', 'icon-btn browser-btn');
  closeButton.type = 'button';
  closeButton.title = t('browser.library.close');
  closeButton.setAttribute('aria-label', t('browser.library.close'));
  closeButton.innerHTML = icon('x', 14);
  head.append(tablist, clearButton, closeButton);
  const noticeEl = node('p', 'browser-library-notice');
  noticeEl.hidden = true;
  noticeEl.setAttribute('role', 'status');

  // Downloads tab
  const downloadsPane = node('div', 'browser-library-pane');
  downloadsPane.setAttribute('role', 'tabpanel');
  downloadsPane.setAttribute('aria-label', t('browser.library.tab.downloads'));
  const emptyEl = node('p', 'browser-library-empty', t('browser.library.empty'));
  const listEl = node('div', 'browser-library-list');
  listEl.setAttribute('role', 'list');
  listEl.setAttribute('aria-label', t('browser.library.listAria'));
  downloadsPane.append(emptyEl, listEl);

  // History tab
  const historyPane = node('div', 'browser-library-pane');
  historyPane.setAttribute('role', 'tabpanel');
  historyPane.setAttribute('aria-label', t('browser.library.tab.history'));
  historyPane.hidden = true;
  const historyBar = node('div', 'browser-history-bar');
  const searchInput = node('input', 'browser-history-search');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  searchInput.placeholder = t('browser.history.searchPlaceholder');
  searchInput.setAttribute('aria-label', t('browser.history.search'));
  const whoGroup = node('div', 'browser-history-who');
  whoGroup.setAttribute('role', 'group');
  whoGroup.setAttribute('aria-label', t('browser.history.whoAria'));
  const whoButtons = new Map<PreviewHistoryWho, HTMLButtonElement>();
  for (const who of PREVIEW_HISTORY_WHO) {
    const whoButton = node('button', 'browser-history-who-btn', t(`browser.history.who.${who}`));
    whoButton.type = 'button';
    whoButton.setAttribute('aria-pressed', String(who === 'all'));
    whoButtons.set(who, whoButton);
    whoGroup.append(whoButton);
  }
  const deleteSelectedButton = node('button', 'btn btn-ghost browser-library-clear');
  deleteSelectedButton.type = 'button';
  deleteSelectedButton.hidden = true;
  const clearOpenButton = node('button', 'btn btn-ghost browser-library-clear', t('browser.history.clearOpen'));
  clearOpenButton.type = 'button';
  clearOpenButton.setAttribute('aria-expanded', 'false');
  historyBar.append(searchInput, whoGroup, deleteSelectedButton, clearOpenButton);
  // Choose interval and scope here. The card itself confirms history deletion without a second prompt.
  const card = node('div', 'browser-history-card');
  card.hidden = true;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', t('browser.history.clearTitle'));
  const cardTitle = node('p', 'browser-history-card-title', t('browser.history.clearTitle'));
  const rangeSelect = node('select', 'browser-history-select');
  for (const range of PREVIEW_HISTORY_RANGES) {
    const option = node('option', '', t(`browser.history.range.${range}`));
    option.value = range;
    rangeSelect.append(option);
  }
  rangeSelect.value = 'day';
  const whoSelect = node('select', 'browser-history-select');
  for (const who of PREVIEW_HISTORY_WHO) {
    const option = node('option', '', t(`browser.history.who.${who}`));
    option.value = who;
    whoSelect.append(option);
  }
  const rangeField = node('label', 'browser-history-field');
  rangeField.append(node('span', '', t('browser.history.clearRange')), rangeSelect);
  const whoField = node('label', 'browser-history-field');
  whoField.append(node('span', '', t('browser.history.clearWho')), whoSelect);
  const cardNote = node('p', 'browser-history-card-note', t('browser.history.clearNote'));
  const cardConfirm = node('button', 'btn btn-ghost browser-library-clear browser-history-danger', t('browser.history.clearConfirm'));
  cardConfirm.type = 'button';
  const cardCancel = node('button', 'btn btn-ghost browser-library-clear', t('browser.history.clearCancel'));
  cardCancel.type = 'button';
  const cardActions = node('div', 'browser-history-card-actions');
  cardActions.append(cardConfirm, cardCancel);
  card.append(cardTitle, rangeField, whoField, cardNote, cardActions);
  const historyEmpty = node('p', 'browser-library-empty', t('browser.history.empty'));
  historyEmpty.hidden = true;
  const historyList = node('div', 'browser-library-list');
  historyList.setAttribute('role', 'list');
  historyList.setAttribute('aria-label', t('browser.history.listAria'));
  const moreButton = node('button', 'btn btn-ghost browser-history-more', t('browser.history.more'));
  moreButton.type = 'button';
  moreButton.hidden = true;
  historyPane.append(historyBar, card, historyEmpty, historyList, moreButton);

  // Bookmarks tab
  const bookmarksPane = node('div', 'browser-library-pane');
  bookmarksPane.setAttribute('role', 'tabpanel');
  bookmarksPane.setAttribute('aria-label', t('browser.library.tab.bookmarks'));
  bookmarksPane.hidden = true;
  const bookmarksNote = node('p', 'browser-bookmarks-note', t('browser.bookmarks.aiNote'));
  const bookmarksEmpty = node('p', 'browser-library-empty', t('browser.bookmarks.empty'));
  bookmarksEmpty.hidden = true;
  const bookmarksList = node('div', 'browser-library-list');
  bookmarksList.setAttribute('role', 'list');
  bookmarksList.setAttribute('aria-label', t('browser.bookmarks.listAria'));
  bookmarksPane.append(bookmarksNote, bookmarksEmpty, bookmarksList);

  // Fetch logins from browser-vault.ts only while this tab is visible.
  const logins = createLoginsPane({
    source: () => deps.logins?.(), openUrl: (url, newTab) => openEntry(url, newTab), copyText: text => deps.copyText(text), notice: text => setNotice(text),
    fallbackFocus: () => tabButtons.get('logins') ?? closeButton, activeTab: () => deps.activeTab?.() ?? null,
  });
  // Address and contact tab (browser-profiles.ts) shares login visibility rules and uses vault profiles.
  const profiles = createProfilesPane({ source: () => deps.logins?.(), notice: text => setNotice(text) });

  sheet.append(head, noticeEl, downloadsPane, historyPane, bookmarksPane, logins.el, profiles.el);
  const panes: Record<LibraryTab, HTMLElement> = { downloads: downloadsPane, history: historyPane, bookmarks: bookmarksPane, logins: logins.el, profiles: profiles.el };

  const button = node('button', 'icon-btn browser-btn browser-library-btn');
  button.type = 'button';
  button.hidden = true;
  button.title = t('browser.library.open');
  button.setAttribute('aria-label', t('browser.library.open'));
  button.innerHTML = icon('download-simple', 14);

  const entries = new Map<string, PreviewDownloadEntry>();
  const rows = new Map<string, RowView>();
  const busy = new Set<string>();
  /** Items completed since the last opening. */
  const unseen = new Set<string>();
  /** Queue notifications during fetch and apply in order afterward. */
  const queued: PreviewDownloadsChange[] = [];
  let loadedKey = '';
  let supported = false;
  let anyAvailable = false;
  let liveCount = 0;
  let activeId = '';
  let opener: HTMLElement | null = null;
  let loading = false;
  let seq = 0;
  let shown = false;
  let top = '';
  let disposed = false;
  let tab: LibraryTab = 'downloads';
  /** Increment on every open and close to exclude stale history replies on reopening. */
  let sheetGen = 0;
  /** Reason web view-only mode blocks changes or empty if allowed. update compares values. */
  let gate = '';
  let unsubscribeDownloads: (() => void) | undefined;
  let unsubscribeResync: (() => void) | undefined;

  // Last project viewed by the login tab.
  let loginsKey = '';

  // History state
  let historyKey = '';
  let hQuery = '';
  let hWho: PreviewHistoryWho = 'all';
  let hEntries: PreviewHistoryEntry[] = [];
  let hById = new Map<string, PreviewHistoryEntry>();
  let hNext: number | undefined;
  let hSeq = 0;
  let hLoading = false;
  let hLoaded = false;
  let hBusy = false;
  const hPicked = new Set<string>();
  const hRows = new Map<string, HistoryRowView>();
  const hDays = new Map<string, HTMLElement>();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeHistory: (() => void) | undefined;

  // Bookmark state
  const bRows = new Map<string, BookmarkRowView>();
  const bBusy = new Set<string>();

  function setNotice(text: string): void {
    noticeEl.textContent = text;
    noticeEl.hidden = !text;
  }

  function paintButton(): void {
    const visible = supported && (liveCount > 0 || unseen.size > 0);
    if (button.hidden === visible) button.hidden = !visible;
    button.classList.toggle('is-live', liveCount > 0);
  }

  /** Update progress count, empty message and clear button when item count changes. */
  function recount(): void {
    let live = 0;
    let clearable = false;
    for (const entry of entries.values()) {
      if (entry.live) live += 1; else clearable = true;
    }
    liveCount = live;
    const off = !clearable || Boolean(gate);
    // Move focus from the clear button to Close before disabling it.
    if (off && clearButton.ownerDocument.activeElement === clearButton) closeButton.focus();
    clearButton.disabled = off;
    clearButton.title = gate;
    emptyEl.hidden = entries.size > 0;
    if (!rows.has(activeId)) setActive(elementOf(listEl.firstElementChild)?.dataset.id ?? '');
    paintButton();
  }

  function setActive(id: string): void {
    activeId = id;
    for (const [key, view] of rows) {
      view.el.tabIndex = key === id ? 0 : -1;
      view.el.classList.toggle('is-selected', key === id);
    }
  }

  // Rows

  function createRow(id: string): RowView {
    const el = node('div', 'browser-library-row');
    el.setAttribute('role', 'listitem');
    el.tabIndex = -1;
    el.dataset.id = id;
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name');
    const meta = node('span', 'browser-library-meta');
    const bar = node('span', 'browser-library-bar');
    const fill = node('span', 'browser-library-fill');
    bar.hidden = true;
    bar.append(fill);
    main.append(name, meta, bar);
    const actions = node('div', 'browser-library-actions');
    el.append(main, actions);
    // Clicking a row only selects and focuses it without navigation.
    el.addEventListener('click', event => {
      setActive(id);
      if (!elementOf(event.target)?.closest('button')) el.focus();
    });
    return { el, name, meta, bar, fill, actions, buttons: new Map(), signature: '' };
  }

  function actionButton(entry: PreviewDownloadEntry, action: RowButton): HTMLButtonElement {
    const label = t(`browser.library.action.${action}`);
    const element = node('button', 'btn btn-ghost browser-library-act', label);
    element.type = 'button';
    element.setAttribute('aria-label', t('browser.library.actionAria', { action: label, name: entry.name }));
    element.disabled = busy.has(entry.id);
    element.addEventListener('click', event => { event.stopPropagation(); void run(entry.id, action); });
    return element;
  }

  function patchRow(view: RowView, entry: PreviewDownloadEntry): void {
    const state = stateText(entry);
    view.el.dataset.state = entry.state;
    view.el.classList.toggle('is-live', entry.live);
    view.el.setAttribute('aria-label', t('browser.library.rowAria', { name: entry.name, state }));
    if (view.name.textContent !== entry.name) view.name.textContent = entry.name;
    view.name.title = entry.path || entry.name;
    const size = entry.total ? `${bytesText(entry.received)}/${bytesText(entry.total)}` : bytesText(entry.received);
    const meta = [size, state, entry.origin, timeText(entry.startedAt)].filter(Boolean).join(' · ');
    if (view.meta.textContent !== meta) view.meta.textContent = meta;
    const ratio = entry.state === 'progress' && entry.total ? Math.min(1, entry.received / entry.total) : null;
    view.bar.hidden = ratio === null;
    if (ratio !== null) view.fill.style.width = `${Math.round(ratio * 100)}%`;
    const allowed = rowButtons(entry);
    const signature = `${allowed.join(',')}|${entry.name}`;
    if (signature !== view.signature) {
      // If a button here had focus, focus the same row after rebuilding buttons.
      const hadFocus = view.actions.contains(view.el.ownerDocument.activeElement);
      view.signature = signature;
      view.buttons.clear();
      for (const action of allowed) view.buttons.set(action, actionButton(entry, action));
      view.actions.replaceChildren(...Array.from(view.buttons.values()));
      if (hadFocus) view.el.focus();
    }
    const blocked = busy.has(entry.id) || Boolean(gate);
    for (const each of view.buttons.values()) {
      if (each.title !== gate) each.title = gate;
      if (each.disabled === blocked) continue;
      // Move focus to the same row before disabling a focused button.
      if (blocked && each.ownerDocument.activeElement === each) view.el.focus();
      each.disabled = blocked;
    }
  }

  function upsert(entry: PreviewDownloadEntry): RowView {
    entries.set(entry.id, entry);
    let view = rows.get(entry.id);
    if (!view) {
      view = createRow(entry.id);
      rows.set(entry.id, view);
    }
    patchRow(view, entry);
    return view;
  }

  function refreshRow(id: string): void {
    const entry = entries.get(id);
    const view = rows.get(id);
    if (entry && view) patchRow(view, entry);
  }

  function dropRow(id: string): void {
    const view = rows.get(id);
    if (view) {
      closeContextMenuIn(view.el);
      // If focus was inside, prefer the next row, then previous row, then Close.
      const hadFocus = view.el.contains(view.el.ownerDocument.activeElement);
      const neighbor = elementOf(view.el.nextElementSibling) ?? elementOf(view.el.previousElementSibling);
      view.el.remove();
      rows.delete(id);
      if (hadFocus) {
        if (neighbor) setActive(neighbor.dataset.id ?? '');
        (neighbor ?? closeButton).focus();
      }
    }
    entries.delete(id);
    unseen.delete(id);
  }

  /** While closed update only store and button. Build rows from the next opening fetch. */
  function applyChangeClosed(change: PreviewDownloadsChange): void {
    if ('removed' in change) {
      for (const id of change.removed) { entries.delete(id); unseen.delete(id); }
    } else {
      const entry = change.entry;
      const before = entries.get(entry.id);
      entries.set(entry.id, entry);
      if (finished(entry.state) && (!before || !finished(before.state))) unseen.add(entry.id);
    }
    recount();
  }

  /** Insert new rows by descending startedAt. */
  function insertSorted(view: RowView, entry: PreviewDownloadEntry): void {
    for (const child of Array.from(listEl.children)) {
      const other = entries.get(elementOf(child)?.dataset.id ?? '');
      if (other && other.startedAt < entry.startedAt) {
        listEl.insertBefore(view.el, child);
        return;
      }
    }
    listEl.append(view.el);
  }

  // Fetching and notifications

  /** Remove missing rows, update others and reposition only if order changed. */
  function applyList(list: PreviewDownloadEntry[]): void {
    closeContextMenuIn(listEl);
    const next = new Set(list.map(entry => entry.id));
    for (const id of Array.from(rows.keys())) if (!next.has(id)) dropRow(id);
    for (const id of Array.from(entries.keys())) if (!next.has(id)) { entries.delete(id); unseen.delete(id); }
    const sorted = [...list].sort((a, b) => b.startedAt - a.startedAt);
    const ordered = sorted.map(entry => upsert(entry).el);
    if (ordered.some((element, index) => listEl.children[index] !== element) || listEl.children.length !== ordered.length) {
      // Restore focus after reordering if applicable.
      const active = listEl.ownerDocument.activeElement;
      listEl.replaceChildren(...ordered);
      if (active && active !== listEl.ownerDocument.activeElement && listEl.contains(active)) elementOf(active)?.focus();
    }
    recount();
  }

  /** While closed update only store and button from the list without creating rows. */
  function syncEntries(list: PreviewDownloadEntry[]): void {
    const next = new Set(list.map(entry => entry.id));
    for (const id of Array.from(entries.keys())) if (!next.has(id)) { entries.delete(id); unseen.delete(id); }
    for (const entry of list) entries.set(entry.id, entry);
    recount();
  }

  function applyChange(change: PreviewDownloadsChange): void {
    if (!shown) { applyChangeClosed(change); return; }
    if ('removed' in change) {
      for (const id of change.removed) dropRow(id);
      recount();
      return;
    }
    const entry = change.entry;
    const before = entries.get(entry.id);
    const view = upsert(entry);
    if (!before) insertSorted(view, entry);
    recount();
  }

  function onChange(change: PreviewDownloadsChange): void {
    if (disposed || !loadedKey || change.projectKey !== loadedKey) return;
    if (loading) { queued.push(change); return; }
    applyChange(change);
  }

  /** On open check is true to verify files and build rows. Otherwise only synchronize store and button while closed. */
  function load(check: boolean): void {
    const source = deps.source();
    if (!source || disposed) return;
    const mine = ++seq;
    loading = true;
    queued.length = 0;
    void source.list(check)
      .then(list => {
        if (mine !== seq || disposed || source.projectKey !== loadedKey) return;
        // If closed immediately, skip row creation and synchronize only store and button.
        if (check && shown) applyList(list); else syncEntries(list);
      })
      .catch((reason: unknown) => { if (mine === seq && !disposed) setNotice(t('browser.library.loadFailed', { reason: messageOf(reason) })); })
      .finally(() => {
        if (mine !== seq) return;
        loading = false;
        for (const change of queued.splice(0)) applyChange(change);
      });
  }

  function reset(): void {
    seq += 1;
    loading = false;
    queued.length = 0;
    closeContextMenuIn(listEl);
    if (listEl.contains(listEl.ownerDocument.activeElement)) closeButton.focus();
    listEl.replaceChildren();
    rows.clear();
    entries.clear();
    busy.clear();
    unseen.clear();
    activeId = '';
    setNotice('');
    recount();
  }

  // Actions

  /** For web transfers the host serves the file by download ID to this device. Report failures in the sheet. */
  async function receive(id: string): Promise<void> {
    const source = deps.source();
    const entry = entries.get(id);
    const fetchFile = webReceive();
    if (!source || !entry || !fetchFile || busy.has(id) || !downloadActionAllowed(entry, 'show')) return;
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    busy.add(id);
    refreshRow(id);
    try {
      const name = await fetchFile(source.projectKey, id);
      if (!disposed) setNotice(t('browser.library.received', { name }));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.library.failed', { reason: messageOf(reason) }));
    } finally {
      busy.delete(id);
      if (!disposed) refreshRow(id);
    }
  }

  async function run(id: string, action: RowButton): Promise<void> {
    if (action === 'receive') { await receive(id); return; }
    const source = deps.source();
    const entry = entries.get(id);
    if (!source || !entry || busy.has(id) || !downloadActionAllowed(entry, action)) return;
    // Recheck view-only web access immediately before execution.
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    busy.add(id);
    refreshRow(id);
    try {
      const result = await source.control(id, action);
      if (disposed) return;
      if (result.ok) setNotice(action === 'show' ? t('browser.library.opened') : '');
      else setNotice(downloadReasonText(result.reason));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.library.failed', { reason: messageOf(reason) }));
    } finally {
      busy.delete(id);
      if (!disposed) refreshRow(id);
    }
  }

  async function clearFinished(): Promise<void> {
    const source = deps.source();
    if (!source || clearButton.disabled) return;
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    // Focus Close before disabling a focused button to avoid losing focus to body.
    if (clearButton.ownerDocument.activeElement === clearButton) closeButton.focus();
    clearButton.disabled = true;
    try {
      const result = await source.control('', 'clear-finished');
      if (disposed) return;
      setNotice(result.ok ? '' : downloadReasonText(result.reason));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.library.failed', { reason: messageOf(reason) }));
    } finally {
      if (!disposed) recount();
    }
  }

  // Opening history and bookmark rows

  /** On row activation close the sheet to restore the stage before panel navigation. */
  function openEntry(url: string, newTab: boolean): void {
    if (!url || disposed) return;
    close();
    deps.openUrl(url, newTab);
  }

  const newTabClick = (event: MouseEvent): boolean => event.metaKey || event.ctrlKey || event.button === 1;

  // History tab

  function historyDay(at: number, todayKey: string, yesterdayKey: string): { key: string; label: string } {
    const date = new Date(at);
    const key = dayKeyOf(date);
    if (key === todayKey) return { key, label: t('browser.history.today') };
    if (key === yesterdayKey) return { key, label: t('browser.history.yesterday') };
    return { key, label: date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }) };
  }

  function updatePickUi(): void {
    deleteSelectedButton.hidden = hPicked.size === 0;
    deleteSelectedButton.textContent = t('browser.history.deleteSelected', { n: hPicked.size });
    deleteSelectedButton.disabled = hBusy || Boolean(gate);
    deleteSelectedButton.title = gate;
    cardConfirm.disabled = hBusy || Boolean(gate);
    cardConfirm.title = gate;
    clearOpenButton.disabled = Boolean(gate);
    clearOpenButton.title = gate;
  }

  function togglePick(id: string, on: boolean): void {
    if (on) hPicked.add(id); else hPicked.delete(id);
    const view = hRows.get(id);
    const entry = hById.get(id);
    if (view && entry) patchHistoryRow(view, entry);
    updatePickUi();
  }

  function createHistoryRow(id: string): HistoryRowView {
    const el = node('div', 'browser-library-row browser-history-row');
    el.setAttribute('role', 'listitem');
    el.tabIndex = -1;
    el.dataset.id = id;
    const check = node('input', 'browser-history-check');
    check.type = 'checkbox';
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name');
    const meta = node('span', 'browser-library-meta');
    main.append(name, meta);
    const badge = node('span', 'browser-history-ai', t('browser.history.aiMark'));
    badge.title = t('browser.history.aiMarkHint');
    badge.hidden = true;
    el.append(check, main, badge);
    check.addEventListener('click', event => event.stopPropagation());
    check.addEventListener('change', () => togglePick(id, check.checked));
    el.addEventListener('click', event => {
      if (elementOf(event.target)?.closest('input')) return;
      const url = hById.get(id)?.url;
      if (url) openEntry(url, newTabClick(event));
    });
    // Middle-click opens a new tab. Suppress the autoscroll indicator on press.
    el.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
    el.addEventListener('auxclick', event => {
      if (event.button !== 1) return;
      event.preventDefault();
      const url = hById.get(id)?.url;
      if (url) openEntry(url, true);
    });
    el.addEventListener('keydown', event => {
      if (event.target !== el || deps.composingKey(event)) return;
      if (event.key === 'Enter') {
        const url = hById.get(id)?.url;
        if (!url) return;
        event.preventDefault();
        openEntry(url, event.metaKey || event.ctrlKey);
      } else if (event.key === ' ') {
        event.preventDefault();
        togglePick(id, !hPicked.has(id));
      }
    });
    return { el, check, name, meta, badge, signature: '' };
  }

  function patchHistoryRow(view: HistoryRowView, entry: PreviewHistoryEntry): void {
    const url = entry.url ?? '';
    const title = entry.title || url || entry.origin;
    const host = url ? hostText(url) : entry.origin;
    const picked = hPicked.has(entry.id);
    const signature = [title, host, entry.at, entry.who, picked].join('\u0001');
    if (signature === view.signature) return;
    view.signature = signature;
    view.name.textContent = title;
    view.name.title = url || title;
    view.meta.textContent = [host, new Date(entry.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })].join(' · ');
    view.el.setAttribute('aria-label', t('browser.history.rowAria', { name: title, host, time: timeText(entry.at) }));
    view.el.classList.toggle('is-picked', picked);
    view.check.checked = picked;
    view.check.setAttribute('aria-label', t('browser.history.pick', { name: title }));
    view.badge.hidden = entry.who !== 'agent';
  }

  /** Reuse date headers and rows by ID and move only when order changes. */
  function renderHistory(): void {
    closeContextMenuIn(historyList);
    hById = new Map(hEntries.map(entry => [entry.id, entry]));
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const todayKey = dayKeyOf(now);
    const yesterdayKey = dayKeyOf(yesterday);
    const ordered: HTMLElement[] = [];
    const usedDays = new Set<string>();
    let lastDay = '';
    for (const entry of hEntries) {
      const day = historyDay(entry.at, todayKey, yesterdayKey);
      if (day.key !== lastDay) {
        lastDay = day.key;
        usedDays.add(day.key);
        let header = hDays.get(day.key);
        if (!header) {
          header = node('div', 'browser-history-day');
          header.setAttribute('aria-hidden', 'true');
          hDays.set(day.key, header);
        }
        if (header.textContent !== day.label) header.textContent = day.label;
        ordered.push(header);
      }
      let view = hRows.get(entry.id);
      if (!view) {
        view = createHistoryRow(entry.id);
        hRows.set(entry.id, view);
      }
      patchHistoryRow(view, entry);
      ordered.push(view.el);
    }
    // Remove missing rows and move focus to search if it was inside.
    const active = historyList.ownerDocument.activeElement;
    let lostFocus = false;
    for (const [id, view] of Array.from(hRows)) {
      if (hById.has(id)) continue;
      if (view.el.contains(active)) lostFocus = true;
      view.el.remove();
      hRows.delete(id);
    }
    for (const key of Array.from(hDays.keys())) if (!usedDays.has(key)) hDays.delete(key);
    if (ordered.some((element, index) => historyList.children[index] !== element) || historyList.children.length !== ordered.length) {
      historyList.replaceChildren(...ordered);
      if (active && !lostFocus && active !== historyList.ownerDocument.activeElement && historyList.contains(active)) elementOf(active)?.focus();
    }
    if (lostFocus) searchInput.focus();
    historyEmpty.hidden = !hLoaded || hEntries.length > 0;
    historyEmpty.textContent = hQuery ? t('browser.history.emptyFound') : t('browser.history.empty');
    moreButton.hidden = hNext === undefined;
    updatePickUi();
  }

  /** Read count rows from the start in pages. Stop and return null if isStale becomes true. */
  async function readPages(source: HistorySource, from: number, count: number, isStale: () => boolean): Promise<{ list: PreviewHistoryEntry[]; next: number | undefined } | null> {
    const list: PreviewHistoryEntry[] = [];
    let offset = from;
    let next: number | undefined = from;
    while (list.length < count && next !== undefined) {
      const page: PreviewHistoryPage = await source.list({ ...(hQuery ? { query: hQuery } : {}), who: hWho, offset, limit: Math.min(HISTORY_PAGE, count - list.length) });
      if (isStale()) return null;
      list.push(...page.entries);
      // Stop on empty pages or no progress to avoid infinite loops.
      next = page.entries.length && page.nextOffset !== undefined && page.nextOffset > offset ? page.nextOffset : undefined;
      if (next !== undefined) offset = next;
    }
    return { list, next };
  }

  /** fresh loads page one, keep reloads the current count and more appends one page. Require matching sequence, project, query, filter and sheet generation. */
  function requestHistory(mode: 'fresh' | 'keep' | 'more'): void {
    const source = deps.history();
    if (!source || disposed || !shown || tab !== 'history') return;
    if (mode === 'more' && hNext === undefined) return;
    const stamp = { seq: ++hSeq, key: source.projectKey, query: hQuery, who: hWho, gen: sheetGen };
    const current = (): boolean => !disposed && stamp.seq === hSeq && stamp.key === historyKey && stamp.query === hQuery && stamp.who === hWho && stamp.gen === sheetGen;
    hLoading = true;
    moreButton.disabled = true;
    const from = mode === 'more' ? hNext ?? 0 : 0;
    const count = mode === 'keep' ? Math.max(hEntries.length, HISTORY_PAGE) : HISTORY_PAGE;
    void readPages(source, from, count, () => !current())
      .then(result => {
        if (!result || !current()) return;
        if (mode === 'more') {
          const known = new Set(hEntries.map(entry => entry.id));
          hEntries = [...hEntries, ...result.list.filter(entry => !known.has(entry.id))];
        } else {
          hEntries = result.list;
          // Keep only selections still present.
          const ids = new Set(result.list.map(entry => entry.id));
          for (const id of Array.from(hPicked)) if (!ids.has(id)) hPicked.delete(id);
        }
        hNext = result.next;
        hLoaded = true;
        renderHistory();
      })
      .catch((reason: unknown) => { if (current()) setNotice(t('browser.history.loadFailed', { reason: messageOf(reason) })); })
      .finally(() => {
        if (stamp.seq !== hSeq) return;
        hLoading = false;
        moreButton.disabled = false;
      });
  }

  function scheduleHistoryReload(): void {
    if (!shown || tab !== 'history' || disposed) return;
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { changeTimer = undefined; requestHistory('keep'); }, CHANGE_DELAY_MS);
  }

  function onHistoryChange(change: PreviewHistoryChange): void {
    if (disposed || !historyKey || change.projectKey !== historyKey) return;
    scheduleHistoryReload();
  }

  /** Subscribe to history changes only with the sheet open on History. */
  function syncHistoryWatch(): void {
    const want = shown && tab === 'history' && !disposed;
    if (want && !unsubscribeHistory) unsubscribeHistory = previewBridge()?.onHistoryChanged?.(onHistoryChange);
    if (!want) {
      unsubscribeHistory?.();
      unsubscribeHistory = undefined;
      if (changeTimer) { clearTimeout(changeTimer); changeTimer = undefined; }
      if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
    }
  }

  function applySearch(): void {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
    const next = searchInput.value.trim();
    if (next === hQuery) return;
    hQuery = next;
    requestHistory('fresh');
  }

  function setWho(who: PreviewHistoryWho): void {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = undefined; }
    hQuery = searchInput.value.trim();
    if (who === hWho) return;
    hWho = who;
    for (const [key, each] of whoButtons) each.setAttribute('aria-pressed', String(key === who));
    requestHistory('fresh');
  }

  function resetHistory(): void {
    hSeq += 1;
    hLoading = false;
    hLoaded = false;
    hEntries = [];
    hById = new Map();
    hNext = undefined;
    hPicked.clear();
    closeContextMenuIn(historyList);
    historyList.replaceChildren();
    hRows.clear();
    hDays.clear();
    hQuery = '';
    hWho = 'all';
    searchInput.value = '';
    for (const [key, each] of whoButtons) each.setAttribute('aria-pressed', String(key === 'all'));
    hideCard(false);
    historyEmpty.hidden = true;
    moreButton.hidden = true;
    updatePickUi();
  }

  function cardOpen(): boolean {
    return !card.hidden;
  }

  function showCard(): void {
    card.hidden = false;
    clearOpenButton.setAttribute('aria-expanded', 'true');
    rangeSelect.focus();
    deps.schedule();
  }

  function hideCard(restore: boolean): void {
    if (card.hidden) return;
    card.hidden = true;
    clearOpenButton.setAttribute('aria-expanded', 'false');
    if (restore) clearOpenButton.focus();
    deps.schedule();
  }

  /** After clearing history notify on success and refresh via change notification or fallback timer. */
  async function removeHistory(target: PreviewHistoryDeleteTarget): Promise<void> {
    const source = deps.history();
    if (!source || hBusy) return;
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    hBusy = true;
    updatePickUi();
    try {
      const result = await source.remove(target);
      if (disposed) return;
      if (result.ok) {
        if ('ids' in target) for (const id of target.ids) hPicked.delete(id);
        setNotice(t('browser.history.deleted', { n: result.removed }));
        hideCard(true);
        // Move focus to search before clearing selection hides the delete button and sends focus to body.
        const focused = searchInput.ownerDocument.activeElement;
        if (focused === deleteSelectedButton || focused === searchInput.ownerDocument.body) searchInput.focus();
        scheduleHistoryReload();
      } else setNotice(historyReasonText(result.reason));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.history.failed', { reason: messageOf(reason) }));
    } finally {
      hBusy = false;
      if (!disposed) updatePickUi();
    }
  }

  function clearByRange(): void {
    const range = PREVIEW_HISTORY_RANGES.find((each): each is PreviewHistoryRange => each === rangeSelect.value);
    const who = PREVIEW_HISTORY_WHO.find((each): each is PreviewHistoryWho => each === whoSelect.value);
    if (!range || !who) return;
    void removeHistory({ range, who });
  }

  /** Open the shared editor below the history row for the new or existing bookmark. Fall back to a success notice. */
  async function addBookmark(id: string, url: string, title: string): Promise<void> {
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    try {
      const forKey = deps.bookmarks.projectKey();
      const result = await deps.bookmarks.control({ action: 'add', url, title }, forKey);
      if (disposed) return;
      if (!result.ok) { setNotice(bookmarkReasonText(result.reason)); return; }
      const saved = result.bookmark ?? deps.bookmarks.find(url);
      const anchor = hRows.get(id)?.el;
      if (saved && anchor?.isConnected && deps.editBookmark && deps.bookmarks.projectKey() === forKey) { setNotice(''); deps.editBookmark(saved, anchor); return; }
      setNotice(`${t('browser.bookmarks.added')} ${t('browser.bookmarks.aiNote')}`);
    } catch (reason) {
      if (!disposed) setNotice(t('browser.bookmarks.failed', { reason: messageOf(reason) }));
    }
  }

  // Bookmarks tab

  function createBookmarkRow(id: string): BookmarkRowView {
    const el = node('div', 'browser-library-row browser-bookmark-row');
    el.setAttribute('role', 'listitem');
    el.tabIndex = -1;
    el.dataset.id = id;
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name');
    const url = node('span', 'browser-library-meta');
    main.append(name, url);
    const actions = node('div', 'browser-library-actions');
    const editButton = node('button', 'btn btn-ghost browser-library-act', t('browser.bookmarks.edit'));
    editButton.type = 'button';
    const removeButton = node('button', 'btn btn-ghost browser-library-act', t('browser.bookmarks.remove'));
    removeButton.type = 'button';
    actions.append(editButton, removeButton);
    el.append(main, actions);
    editButton.addEventListener('click', event => { event.stopPropagation(); startEdit(id); });
    removeButton.addEventListener('click', event => { event.stopPropagation(); void removeBookmark(id); });
    el.addEventListener('click', event => {
      if (elementOf(event.target)?.closest('button, input')) return;
      const bookmark = deps.bookmarks.byId(id);
      if (bookmark && !bRows.get(id)?.editor) openEntry(bookmark.url, newTabClick(event));
    });
    el.addEventListener('mousedown', event => { if (event.button === 1 && !elementOf(event.target)?.closest('input')) event.preventDefault(); });
    el.addEventListener('auxclick', event => {
      if (event.button !== 1 || elementOf(event.target)?.closest('button, input')) return;
      event.preventDefault();
      const bookmark = deps.bookmarks.byId(id);
      if (bookmark && !bRows.get(id)?.editor) openEntry(bookmark.url, true);
    });
    el.addEventListener('keydown', event => {
      if (event.target !== el || deps.composingKey(event) || event.key !== 'Enter') return;
      const bookmark = deps.bookmarks.byId(id);
      if (!bookmark) return;
      event.preventDefault();
      openEntry(bookmark.url, event.metaKey || event.ctrlKey);
    });
    return { el, main, name, url, actions, editButton, removeButton, signature: '', editor: null };
  }

  function patchBookmarkRow(view: BookmarkRowView, bookmark: PreviewBookmark): void {
    const title = bookmark.title || bookmark.url;
    const signature = `${title}\u0001${bookmark.url}`;
    const blocked = bBusy.has(bookmark.id) || Boolean(gate);
    view.editButton.disabled = blocked;
    view.removeButton.disabled = blocked;
    view.editButton.title = gate;
    view.removeButton.title = gate;
    if (signature === view.signature) return;
    view.signature = signature;
    view.name.textContent = title;
    view.url.textContent = bookmark.url;
    view.url.title = bookmark.url;
    view.el.setAttribute('aria-label', t('browser.bookmarks.rowAria', { name: title, url: bookmark.url }));
    view.editButton.setAttribute('aria-label', `${t('browser.bookmarks.edit')}: ${title}`);
    view.removeButton.setAttribute('aria-label', `${t('browser.bookmarks.remove')}: ${title}`);
  }

  /** Render store rows without disturbing active edits. */
  function renderBookmarks(): void {
    closeContextMenuIn(bookmarksList);
    const list = deps.bookmarks.list();
    const next = new Set(list.map(bookmark => bookmark.id));
    const active = bookmarksList.ownerDocument.activeElement;
    let lostFocus = false;
    for (const [id, view] of Array.from(bRows)) {
      if (next.has(id)) continue;
      if (view.el.contains(active)) lostFocus = true;
      // If deleted elsewhere during editing, release the edit permission subscription too.
      view.offGate?.();
      view.el.remove();
      bRows.delete(id);
      bBusy.delete(id);
    }
    const ordered = list.map(bookmark => {
      let view = bRows.get(bookmark.id);
      if (!view) {
        view = createBookmarkRow(bookmark.id);
        bRows.set(bookmark.id, view);
      }
      patchBookmarkRow(view, bookmark);
      return view.el;
    });
    if (ordered.some((element, index) => bookmarksList.children[index] !== element) || bookmarksList.children.length !== ordered.length) {
      bookmarksList.replaceChildren(...ordered);
      if (active && !lostFocus && active !== bookmarksList.ownerDocument.activeElement && bookmarksList.contains(active)) elementOf(active)?.focus();
    }
    if (lostFocus) (elementOf(bookmarksList.firstElementChild) ?? tabButtons.get('bookmarks') ?? closeButton).focus();
    const failure = deps.bookmarks.failure();
    bookmarksEmpty.hidden = list.length > 0;
    bookmarksEmpty.textContent = failure ? t('browser.bookmarks.loadFailed', { reason: failure }) : t('browser.bookmarks.empty');
  }

  function stopEdit(id: string, restore: boolean): void {
    const view = bRows.get(id);
    if (!view?.editor) return;
    view.offGate?.();
    delete view.offGate;
    delete view.editSave;
    view.editor.remove();
    view.editor = null;
    view.main.hidden = false;
    view.actions.hidden = false;
    if (restore) view.el.focus();
  }

  /** Edit name and URL inline. Enter saves and Esc cancels. */
  function startEdit(id: string): void {
    const view = bRows.get(id);
    const bookmark = deps.bookmarks.byId(id);
    if (!view || !bookmark || view.editor || bBusy.has(id)) return;
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    const editor = node('div', 'browser-bookmark-editor');
    const nameInput = node('input', 'browser-history-search');
    nameInput.type = 'text';
    nameInput.value = bookmark.title;
    nameInput.maxLength = 300;
    nameInput.placeholder = t('browser.bookmarks.name');
    nameInput.setAttribute('aria-label', t('browser.bookmarks.name'));
    const urlInput = node('input', 'browser-history-search');
    urlInput.type = 'text';
    urlInput.value = bookmark.url;
    urlInput.spellcheck = false;
    urlInput.placeholder = t('browser.bookmarks.url');
    urlInput.setAttribute('aria-label', t('browser.bookmarks.url'));
    const save = node('button', 'btn btn-ghost browser-library-act', t('browser.bookmarks.save'));
    save.type = 'button';
    const cancel = node('button', 'btn btn-ghost browser-library-act', t('browser.bookmarks.cancel'));
    cancel.type = 'button';
    const buttons = node('div', 'browser-library-actions');
    buttons.append(save, cancel);
    editor.append(nameInput, urlInput, buttons);
    view.editor = editor;
    view.editSave = save;
    // If access becomes view-only, preserve input and disable only Save. stopEdit unsubscribes.
    const syncSave = (): void => { const reason = webChangeBlock(); save.disabled = Boolean(reason); save.title = reason; };
    syncSave();
    view.offGate = onInputOpenChange(syncSave);
    view.main.hidden = true;
    view.actions.hidden = true;
    view.el.append(editor);
    const commit = (): void => { if (save.disabled) return; void saveEdit(id, nameInput.value.trim(), urlInput.value.trim()); };
    for (const input of [nameInput, urlInput]) {
      input.addEventListener('keydown', event => {
        if (deps.composingKey(event)) return;
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); commit(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stopEdit(id, true); }
      });
    }
    save.addEventListener('click', commit);
    cancel.addEventListener('click', () => stopEdit(id, true));
    nameInput.focus();
    nameInput.select();
  }

  async function saveEdit(id: string, title: string, url: string): Promise<void> {
    const bookmark = deps.bookmarks.byId(id);
    if (!bookmark || bBusy.has(id)) return;
    const patch = { ...(title !== bookmark.title ? { title } : {}), ...(url && url !== bookmark.url ? { url } : {}) };
    if (!Object.keys(patch).length) { stopEdit(id, true); return; }
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    bBusy.add(id);
    try {
      const result = await deps.bookmarks.control({ action: 'update', id, ...patch });
      if (disposed) return;
      if (result.ok) { setNotice(''); stopEdit(id, true); } else setNotice(bookmarkReasonText(result.reason));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.bookmarks.failed', { reason: messageOf(reason) }));
    } finally {
      bBusy.delete(id);
      const current = deps.bookmarks.byId(id);
      const view = bRows.get(id);
      if (!disposed && current && view) patchBookmarkRow(view, current);
    }
  }

  async function removeBookmark(id: string): Promise<void> {
    if (bBusy.has(id) || !deps.bookmarks.byId(id)) return;
    const block = webChangeBlock();
    if (block) { setNotice(block); return; }
    bBusy.add(id);
    const view = bRows.get(id);
    if (view) { view.editButton.disabled = true; view.removeButton.disabled = true; }
    try {
      const result = await deps.bookmarks.control({ action: 'remove', id });
      if (disposed) return;
      setNotice(result.ok ? '' : bookmarkReasonText(result.reason));
    } catch (reason) {
      if (!disposed) setNotice(t('browser.bookmarks.failed', { reason: messageOf(reason) }));
    } finally {
      bBusy.delete(id);
      const current = deps.bookmarks.byId(id);
      const row = bRows.get(id);
      if (!disposed && current && row) patchBookmarkRow(row, current);
    }
  }

  // Tabs

  function tabAvailable(name: LibraryTab): boolean {
    if (name === 'downloads') return Boolean(deps.source());
    if (name === 'history') return Boolean(deps.history());
    if (name === 'logins') return Boolean(deps.logins?.());
    if (name === 'profiles') return Boolean(deps.logins?.()) && profilesAvailable();
    return deps.bookmarks.available();
  }

  function paintTabs(): void {
    for (const [name, tabButton] of tabButtons) {
      const available = tabAvailable(name);
      tabButton.hidden = !available;
      tabButton.setAttribute('aria-selected', String(name === tab));
      tabButton.tabIndex = name === tab ? 0 : -1;
      tabButton.classList.toggle('is-selected', name === tab);
      panes[name].hidden = name !== tab;
    }
    clearButton.hidden = tab !== 'downloads';
  }

  function selectTab(next: LibraryTab, focusTab = false): void {
    if (!tabAvailable(next)) return;
    const changed = next !== tab;
    tab = next;
    paintTabs();
    if (changed) { setNotice(''); closeContextMenuIn(sheet); }
    syncHistoryWatch();
    if (next === 'history') requestHistory(hLoaded ? 'keep' : 'fresh');
    else if (next === 'bookmarks') { deps.bookmarks.retry(); renderBookmarks(); }
    else if (next === 'logins' && changed) logins.load();
    else if (next === 'profiles' && changed) profiles.load();
    if (focusTab) tabButtons.get(next)?.focus();
    deps.schedule();
  }

  function moveTab(step: 1 | -1): void {
    const available = TABS.filter(tabAvailable);
    const at = available.indexOf(tab);
    const next = available[(at + step + available.length) % available.length];
    if (next) selectTab(next, true);
  }

  // Opening and closing

  function place(): void {
    const stage = deps.stage();
    if (!stage || sheet.hidden) return;
    const next = `${stage.offsetTop}px`;
    if (next !== top) { top = next; sheet.style.top = next; }
  }

  function focusFirst(): void {
    if (tab === 'history') { searchInput.focus(); return; }
    if (tab === 'logins') { (logins.firstRow() ?? tabButtons.get(tab) ?? closeButton).focus(); return; }
    if (tab === 'profiles') { (profiles.firstRow() ?? tabButtons.get(tab) ?? closeButton).focus(); return; }
    const first = elementOf((tab === 'bookmarks' ? bookmarksList : listEl).firstElementChild);
    if (first) first.focus(); else (tabButtons.get(tab) ?? closeButton).focus();
  }

  function open(from?: HTMLElement, wanted: LibraryTab = 'downloads'): void {
    if (disposed) return;
    const first = tabAvailable(wanted) ? wanted : TABS.find(tabAvailable);
    if (!first) return;
    opener = from ?? null;
    shown = true;
    sheetGen += 1;
    unseen.clear();
    // Reset history search and filters on every opening and fetch from the start.
    resetHistory();
    tab = first;
    sheet.hidden = false;
    place();
    setNotice('');
    paintButton();
    paintTabs();
    if (deps.source()) load(true);
    syncHistoryWatch();
    if (tab === 'history') requestHistory('fresh');
    else if (tab === 'bookmarks') { deps.bookmarks.retry(); renderBookmarks(); }
    else if (tab === 'logins') logins.load();
    else if (tab === 'profiles') profiles.load();
    deps.schedule();
    focusFirst();
  }

  function close(restore = true): void {
    if (sheet.hidden) return;
    shown = false;
    sheetGen += 1;
    hSeq += 1;
    sheet.hidden = true;
    closeContextMenuIn(sheet);
    // Clear vault entries on close, discard late replies and fetch once on reopening.
    logins.reset();
    profiles.reset();
    syncHistoryWatch();
    for (const id of Array.from(bRows.keys())) stopEdit(id, false);
    hideCard(false);
    deps.schedule();
    const target = opener;
    opener = null;
    if (!restore) return;
    // Use the panel focus fallback if viewing new completions hid the toolbar opener.
    const usable = target?.isConnected && target.getClientRects().length > 0 ? target : deps.fallbackFocus();
    usable?.focus();
  }

  /** Compare view-only reasons and update visible buttons and rows on change. */
  function syncGate(): void {
    const next = webChangeBlock();
    if (next === gate) return;
    gate = next;
    for (const id of rows.keys()) refreshRow(id);
    for (const [id, view] of bRows) {
      const bookmark = deps.bookmarks.byId(id);
      if (bookmark) patchBookmarkRow(view, bookmark);
    }
    for (const view of bRows.values()) {
      if (!view.editSave) continue;
      view.editSave.disabled = Boolean(gate);
      view.editSave.title = gate;
    }
    if (gate) hideCard(false);
    recount();
    updatePickUi();
  }

  /** Refresh the open library, bookmark store and storage mode cache once on reconnect. Each sequence check rejects stale replies. */
  function resync(): void {
    if (disposed) return;
    deps.bookmarks.reload();
    void loadStorageMode();
    if (deps.source()) load(shown);
    if (shown && tab === 'history') requestHistory(hLoaded ? 'keep' : 'fresh');
  }

  /** Subscribe to reconnect and download events only while the web library is open, including late bridge capability announcements. */
  function syncWatches(): void {
    if (!unsubscribeDownloads && supported) unsubscribeDownloads = previewBridge()?.onDownloadsChanged?.(onChange);
    const want = !disposed && webLibrary();
    if (want && !unsubscribeResync) unsubscribeResync = onWebResync(resync);
    else if (!want && unsubscribeResync) { unsubscribeResync(); unsubscribeResync = undefined; }
  }

  function update(): void {
    const source = deps.source();
    supported = Boolean(source);
    syncWatches();
    syncGate();
    const key = source?.projectKey ?? '';
    if (key !== loadedKey) {
      loadedKey = key;
      reset();
      if (key) load(shown);
    }
    const historyNow = deps.history();
    const nextHistory = historyNow?.projectKey ?? '';
    if (nextHistory !== historyKey) {
      historyKey = nextHistory;
      resetHistory();
      if (nextHistory && shown && tab === 'history') requestHistory('fresh');
    }
    const loginsNow = deps.logins?.();
    const nextLogins = loginsNow?.projectKey ?? '';
    if (nextLogins !== loginsKey) {
      loginsKey = nextLogins;
      logins.reset();
      profiles.reset();
      if (nextLogins && shown && tab === 'logins') logins.load();
      if (nextLogins && shown && tab === 'profiles') profiles.load();
    }
    anyAvailable = supported || Boolean(historyNow) || Boolean(loginsNow) || deps.bookmarks.available();
    if (!anyAvailable) { close(false); paintButton(); return; }
    // While open, switch from an unavailable tab to the first available one and update the tab bar.
    if (shown) {
      if (!tabAvailable(tab)) {
        const fallback = TABS.find(tabAvailable);
        if (fallback) selectTab(fallback);
      }
      paintTabs();
    }
    paintButton();
  }

  // Event handlers

  button.addEventListener('click', () => open(button, 'downloads'));
  closeButton.addEventListener('click', () => close());
  clearButton.addEventListener('click', () => { void clearFinished(); });
  for (const [name, tabButton] of tabButtons) tabButton.addEventListener('click', () => selectTab(name));
  tablist.addEventListener('keydown', event => {
    // Leave Ctrl, Meta and Alt shortcuts such as chat navigation untouched. Handle Shift alone normally.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'ArrowRight') { event.preventDefault(); moveTab(1); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); moveTab(-1); }
  });
  sheet.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !deps.composingKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      // Close only the history deletion card if open.
      if (cardOpen()) { hideCard(true); return; }
      close();
    }
  });
  listEl.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = elementOf(event.target);
    if (!row || row.parentElement !== listEl) return;
    const next = elementOf(event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling);
    event.preventDefault();
    if (next) {
      setActive(next.dataset.id ?? '');
      next.focus();
    }
  });
  /** Move focus between adjacent rows, skipping date headers. */
  const stepRow = (list: HTMLElement, row: HTMLElement, down: boolean): HTMLElement | null => {
    let next = elementOf(down ? row.nextElementSibling : row.previousElementSibling);
    while (next && !next.dataset.id) next = elementOf(down ? next.nextElementSibling : next.previousElementSibling);
    return next && next.parentElement === list ? next : null;
  };
  historyList.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = elementOf(event.target);
    if (!row || row.parentElement !== historyList) return;
    event.preventDefault();
    const next = stepRow(historyList, row, event.key === 'ArrowDown');
    if (next) next.focus(); else if (event.key === 'ArrowUp') searchInput.focus();
  });
  bookmarksList.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = elementOf(event.target);
    if (!row || row.parentElement !== bookmarksList) return;
    event.preventDefault();
    stepRow(bookmarksList, row, event.key === 'ArrowDown')?.focus();
  });
  searchInput.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchTimer = undefined; applySearch(); }, SEARCH_DELAY_MS);
  });
  searchInput.addEventListener('keydown', event => {
    if (deps.composingKey(event)) return;
    if (event.key === 'Enter') { event.preventDefault(); applySearch(); }
    else if (event.key === 'ArrowDown') {
      const first = elementOf(historyList.querySelector('.browser-history-row'));
      if (first) { event.preventDefault(); first.focus(); }
    } else if (event.key === 'Escape' && searchInput.value) {
      // With search text, Esc clears only the query and leaves the sheet open.
      event.preventDefault();
      event.stopPropagation();
      searchInput.value = '';
      applySearch();
    }
  });
  for (const [who, whoButton] of whoButtons) whoButton.addEventListener('click', () => setWho(who));
  deleteSelectedButton.addEventListener('click', () => { if (hPicked.size) void removeHistory({ ids: Array.from(hPicked) }); });
  clearOpenButton.addEventListener('click', () => { if (cardOpen()) hideCard(true); else showCard(); });
  cardConfirm.addEventListener('click', clearByRange);
  cardCancel.addEventListener('click', () => hideCard(true));
  moreButton.addEventListener('click', () => { if (!hLoading) requestHistory('more'); });

  // Redraw on bookmark changes only while the bookmarks tab is visible.
  const unsubscribeStore = deps.bookmarks.subscribe(() => { if (!disposed && shown && tab === 'bookmarks') renderBookmarks(); });

  // Refresh visible login or profile lists once after external vault or profile deletion in shared storage (vault) or storage mode changes (storage).
  // Ignore clear, site and origins events since they leave the library unchanged. Ignore local sheet events already handled by the tab.
  const unsubscribeManaged = onBrowserManaged((change, from) => {
    if (disposed || !shown || (tab !== 'logins' && tab !== 'profiles')) return;
    if (change.kind !== 'vault' && change.kind !== 'storage') return;
    if (from instanceof Node && sheet.contains(from)) return;
    if (change.kind === 'vault' && (!loginsKey || !sameStore(change, loginsKey, storageModeNow()))) return;
    if (tab === 'logins') logins.load();
    else profiles.load();
  });

  // Scope each sheet by its root data attribute so components sharing selectors, including library settings, cannot intercept each other's menus.
  const scope = String(++sheetScopeSeq);
  sheet.dataset.librarySheet = scope;
  const unregister = registerContextMenu({
    selector: `[data-library-sheet="${scope}"] .browser-library-row`,
    longPress: true,
    build: row => {
      const element = elementOf(row);
      if (!element || !sheet.contains(element)) return null;
      const id = element.dataset.id ?? '';
      if (element.classList.contains('browser-history-row')) return historyMenu(id);
      if (element.classList.contains('browser-bookmark-row')) return bookmarkMenu(id);
      if (element.classList.contains('browser-login-row') || element.classList.contains('browser-never-row')) return logins.menu(element);
      if (element.classList.contains('browser-profile-row')) return profiles.menu(element);
      const entry = entries.get(id);
      if (!entry) return null;
      // Disable edits with a reason on view-only web connections using memory only.
      const blocked = busy.has(id) ? contextText('contextMenu.blocked.busy') : webChangeBlock() || undefined;
      const item = (action: RowButton, danger?: true): MenuItem => ({ label: t(`browser.library.action.${action}`), danger, disabled: blocked, run: () => { void run(id, action); } });
      const control: MenuItem[] = [];
      if (downloadActionAllowed(entry, 'pause')) control.push(item('pause'));
      if (downloadActionAllowed(entry, 'resume')) control.push(item('resume'));
      if (downloadActionAllowed(entry, 'cancel')) control.push(item('cancel'));
      const reveal: MenuItem[] = [];
      for (const action of rowButtons(entry)) if (action === 'show' || action === 'receive') reveal.push(item(action));
      const url = entry.url;
      if (url) reveal.push({ label: t('browser.library.copyUrl'), run: () => deps.copyText(url) });
      const remove: MenuItem[] = [];
      if (downloadActionAllowed(entry, 'remove')) remove.push(item('remove', true));
      const groups: MenuGroup[] = [control, reveal, remove].filter(group => group.length > 0);
      return groups.length ? groups : null;
    },
  });

  /** Menu providers use memory only without IPC or disk access. */
  function historyMenu(id: string): MenuGroup[] | null {
    const entry = hById.get(id);
    const url = entry?.url;
    if (!entry || !url) return null;
    const view = webChangeBlock() || undefined;
    const blocked = hBusy ? contextText('contextMenu.blocked.busy') : view;
    const open: MenuItem[] = [
      { label: t('browser.history.menuOpen'), run: () => openEntry(url, false) },
      { label: t('browser.history.menuOpenNew'), run: () => openEntry(url, true) },
      { label: t('browser.history.menuCopy'), run: () => deps.copyText(url) },
    ];
    const manage: MenuItem[] = [];
    if (deps.bookmarks.available() && !deps.bookmarks.has(url)) manage.push({ label: t('browser.history.menuBookmark'), disabled: view, run: () => { void addBookmark(id, url, entry.title ?? ''); } });
    manage.push({ label: t('browser.history.menuRemove'), danger: true, disabled: blocked, run: () => { void removeHistory({ ids: [id] }); } });
    return [open, manage];
  }

  function bookmarkMenu(id: string): MenuGroup[] | null {
    const bookmark = deps.bookmarks.byId(id);
    if (!bookmark) return null;
    const blocked = bBusy.has(id) ? contextText('contextMenu.blocked.busy') : webChangeBlock() || undefined;
    const url = bookmark.url;
    const open: MenuItem[] = [
      { label: t('browser.bookmarks.menuOpen'), run: () => openEntry(url, false) },
      { label: t('browser.bookmarks.menuOpenNew'), run: () => openEntry(url, true) },
      { label: t('browser.bookmarks.menuCopy'), run: () => deps.copyText(url) },
    ];
    const manage: MenuItem[] = [
      { label: t('browser.bookmarks.edit'), disabled: blocked, run: () => startEdit(id) },
      { label: t('browser.bookmarks.remove'), danger: true, disabled: blocked, run: () => { void removeBookmark(id); } },
    ];
    return [open, manage];
  }

  paintTabs();

  // When the library source changes clear fetched keys and use update to reload in place even while open. Unsubscribe on dispose.
  const unsubscribeSide = onLibrarySide(() => {
    if (disposed) return;
    loadedKey = '';
    historyKey = '';
    reset();
    resetHistory();
    update();
  });

  return {
    sheet,
    button,
    available: () => anyAvailable,
    isOpen: () => !sheet.hidden,
    open,
    close: () => close(),
    place,
    update,
    dispose() {
      if (disposed) return;
      disposed = true;
      seq += 1;
      hSeq += 1;
      if (changeTimer) clearTimeout(changeTimer);
      if (searchTimer) clearTimeout(searchTimer);
      unsubscribeHistory?.();
      unsubscribeDownloads?.();
      unsubscribeResync?.();
      unsubscribeSide();
      for (const view of bRows.values()) view.offGate?.();
      unsubscribeStore();
      unsubscribeManaged();
      unregister();
      logins.dispose();
      profiles.dispose();
      closeContextMenuIn(sheet);
      sheet.hidden = true;
    },
  };
}
