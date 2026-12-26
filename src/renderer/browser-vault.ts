// Login vault UI for the library sheet login tab, save row below tabs and address bar key button.
// Keep browser-panel.ts small. Render vault controls only for local desktop tabs with bridge support such as vaultList. Skip web windows and other computers' tabs.
// The panel subscribes to onLogin once and retains the unsubscribe function to receive events even before opening.
// Remote tabs and web windows can also display and answer save offers only. Other tabs' offers in this project follow in one row with tab chip badges.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import type { PreviewLoginState, PreviewVaultList } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { isHostTabId, previewBridge } from './browser-bridge.js';
import { browserImportAvailable, openBrowserImport } from './browser-import.js';
import { openCodeForm, openFillPreview, originOfUrl } from './browser-profiles.js';
import { settingsListRow } from './browser-site-permission.js';
import { notifyBrowserManaged } from './browser-manage-sync.js';
import { closeContextMenuIn, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { icon } from './icon-render.js';
import { confirmDialog } from './modals.js';
import { messageOf, node } from './util.js';

/** Vault bridge only for supported local tabs in local desktop windows. Undefined for web windows and connected computers' tabs. */
function ownBridge(tab: Pick<PreviewTab, 'id'> | undefined): PreviewBrowserBridge | undefined {
  const bridge = previewBridge();
  return tab && bridge && !bridge.relay && !isHostTabId(tab.id) ? bridge : undefined;
}

/** Use the local or remote bridge for save offers only when loginAnswer exists. Connected tabs and web use remote. Listing and filling still use ownBridge. */
function offerBridge(tab: Pick<PreviewTab, 'id'> | undefined): PreviewBrowserBridge | undefined {
  const bridge = previewBridge();
  return tab && bridge && typeof bridge.loginAnswer === 'function' ? bridge : undefined;
}

/** Whether the offer is remote (connected tab or web). Hide the "Never ask" option for remote offers. */
const remoteOffer = (tab: Pick<PreviewTab, 'id'>): boolean => Boolean(previewBridge()?.relay) || isHostTabId(tab.id);

const originOf = (url: string): string => {
  try { return new URL(url).origin; } catch { return ''; }
};

const webOrigin = (origin: string): boolean => origin.startsWith('https://') || origin.startsWith('http://');

/** Local desktop bridge for project key operations, excluding web relay. */
function localBridge(): PreviewBrowserBridge | undefined {
  const bridge = previewBridge();
  return bridge && !bridge.relay ? bridge : undefined;
}

// ---- Library sheet vault list ----

/** Read and delete entries in this project's vault */
export interface VaultSource {
  projectKey: string;
  list(): Promise<PreviewVaultList>;
  remove(ids: string[]): Promise<void>;
  forget(origins: string[]): Promise<void>;
}

/** Hide the login tab by returning undefined for web windows, missing bridge functions or no project. Otherwise return list access. */
export function vaultSource(projectKey: string): VaultSource | undefined {
  const bridge = previewBridge();
  if (!projectKey || !bridge || bridge.relay || typeof bridge.vaultList !== 'function' || typeof bridge.vaultDelete !== 'function' || typeof bridge.vaultForget !== 'function') return undefined;
  return {
    projectKey,
    list: () => bridge.vaultList!(projectKey),
    remove: ids => bridge.vaultDelete!(projectKey, ids),
    forget: origins => bridge.vaultForget!(projectKey, origins),
  };
}

// ---- Library sheet login tab ----

export interface LoginsPaneDeps {
  source(): VaultSource | undefined;
  /** Close the sheet and let the panel open the site */
  openUrl(url: string, newTab: boolean): void;
  copyText(text: string): void;
  /** Show a sheet notification or clear it with empty text */
  notice(text: string): void;
  /** Focus fallback when the focused row disappears */
  fallbackFocus(): HTMLElement | undefined;
  /** Current local panel tab for two-factor code registration by origin, or null for absent or connected tabs */
  activeTab?(): { id: string; url: string; projectKey: string } | null;
  /** Defaults to true. False is the settings layout: two named rows (logins, never-ask sites) without registration, site opening, code copying or code setup, leaving view and delete. */
  manage?: boolean;
}

export interface LoginsPane {
  el: HTMLElement;
  /** Fetch once when this tab becomes visible */
  load(): void;
  /** Clear and discard late responses on sheet close or project change */
  reset(): void;
  firstRow(): HTMLElement | null;
  /** Context menu for .browser-login-row and .browser-never-row using only the last in-memory list. Return null outside this tab's rows. */
  menu(row: HTMLElement): MenuGroup[] | null;
  dispose(): void;
}

/** Above this count enable search and Show more, rendering this many at once */
const PAGE = 300;

const timeText = (ms: number): string => new Date(ms).toLocaleString(uiLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function createLoginsPane(deps: LoginsPaneDeps): LoginsPane {
  const el = node('div', 'browser-library-pane browser-vault-pane');
  el.setAttribute('role', 'tabpanel');
  el.setAttribute('aria-label', t('browser.library.tab.logins'));
  el.hidden = true;
  const stateLine = node('p', 'browser-vault-state');
  stateLine.setAttribute('role', 'status');
  const bar = node('div', 'browser-autofill-bar');
  const registerButton = node('button', 'btn btn-ghost browser-library-clear', t('browser.vault.codeRegister'));
  registerButton.type = 'button';
  const importButton = node('button', 'btn btn-ghost browser-library-clear browser-import-open', t('browser.import.button'));
  importButton.type = 'button';
  bar.append(registerButton, importButton);
  // Show search only for large lists. Match partial addresses or usernames in memory.
  const searchBar = node('div', 'browser-history-bar browser-import-search-bar');
  searchBar.hidden = true;
  const searchInput = node('input', 'browser-history-search');
  searchInput.type = 'search';
  searchInput.placeholder = t('browser.import.search');
  searchInput.setAttribute('aria-label', t('browser.import.searchAria'));
  searchBar.append(searchInput);
  const body = node('div', 'browser-vault-body');
  const manage = deps.manage !== false;
  // Settings show never-ask sites in their own row. The sheet keeps both lists in one body.
  const loginsRow = manage ? null : settingsListRow(t('browser.library.tab.logins'));
  const neverSitesRow = manage ? null : settingsListRow(t('browser.vault.neverTitle'));
  const neverBody = neverSitesRow ? node('div', 'browser-vault-body') : body;
  if (loginsRow && neverSitesRow) {
    // The body takes focus when no row is left to hold it.
    body.tabIndex = -1;
    loginsRow.desc.setAttribute('role', 'status');
    loginsRow.side.append(importButton);
    loginsRow.below.append(searchBar, body);
    neverSitesRow.below.append(neverBody);
    el.append(loginsRow.el, neverSitesRow.el);
  } else el.append(stateLine, bar, searchBar, body);

  let data: PreviewVaultList | null = null;
  /** Index received items by ID and collect never-ask origins. Context menus use only these lookups without scanning the list. */
  let itemsById = new Map<string, PreviewVaultList['items'][number]>();
  let neverSet = new Set<string>();
  let loading = false;
  let failure = '';
  let seq = 0;
  let disposed = false;
  /** Large list rendering limit, lowercase query and search debounce timer */
  let shown = PAGE;
  let query = '';
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** Item IDs and origins being deleted */
  const busy = new Set<string>();

  const stateText = (list: PreviewVaultList): string => {
    if (list.state === 'ready') return t(`browser.vault.state.${list.backend}`);
    // If the Linux keyring was locked at startup, restart the app to unlock access because Electron caches key retrieval failure.
    if (list.state === 'unavailable' && (list.backend === 'libsecret' || list.backend === 'kwallet')) return t('browser.vault.state.unavailable-keyring');
    return t(`browser.vault.state.${list.state}`);
  };

  function removeButton(label: string, aria: string, run: () => void, key: string): HTMLButtonElement {
    const element = node('button', 'btn btn-ghost browser-library-act', label);
    element.type = 'button';
    element.setAttribute('aria-label', aria);
    element.disabled = busy.has(key);
    element.addEventListener('click', event => { event.stopPropagation(); run(); });
    return element;
  }

  function loginRow(item: PreviewVaultList['items'][number]): HTMLElement {
    const row = node('div', 'browser-library-row browser-login-row');
    row.setAttribute('role', 'listitem');
    row.tabIndex = -1;
    row.dataset.id = item.id;
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name', item.origin);
    name.title = item.origin;
    const used = item.lastUsedAt === null ? t('browser.vault.neverUsed') : t('browser.vault.lastUsed', { time: timeText(item.lastUsedAt) });
    const meta = node('span', 'browser-library-meta', [item.username, item.password ? '' : t('browser.vault.noPassword'), used].filter(Boolean).join(' · '));
    if (item.code) {
      const line = node('span', 'browser-vault-nameline');
      line.append(name, node('span', 'browser-vault-badge', t('browser.vault.codeBadge')));
      main.append(line, meta);
    } else main.append(name, meta);
    const aria = t('browser.vault.rowAria', { site: item.origin, user: item.username, used });
    row.setAttribute('aria-label', item.code ? `${aria}, ${t('browser.vault.codeBadge')}` : aria);
    const actions = node('div', 'browser-library-actions');
    actions.append(removeButton(t('browser.vault.remove'), t('browser.vault.removeAria', { site: item.origin, user: item.username }), () => { void removeItem(item.id); }, item.id));
    row.append(main, actions);
    return row;
  }

  function neverRow(origin: string): HTMLElement {
    const row = node('div', 'browser-library-row browser-never-row');
    row.setAttribute('role', 'listitem');
    row.tabIndex = -1;
    row.dataset.origin = origin;
    const main = node('div', 'browser-library-main');
    const name = node('span', 'browser-library-name', origin);
    name.title = origin;
    main.append(name);
    const actions = node('div', 'browser-library-actions');
    actions.append(removeButton(t('browser.vault.forget'), t('browser.vault.forgetAria', { site: origin }), () => { void forgetOrigin(origin); }, origin));
    row.append(main, actions);
    return row;
  }

  const allRows = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('.browser-library-row'));

  /** Row descriptions and values in settings. "None" only after a successful read of an open vault. */
  function paintSettingsRows(): void {
    if (!loginsRow || !neverSitesRow) return;
    const readable = Boolean(data) && data!.state === 'ready' && !failure;
    // Keep the DPAPI limit visible. Other ready backends need no line.
    const status = failure ? t('browser.vault.loadFailed', { reason: failure })
      : !data ? (loading ? t('browser.vault.loading') : '')
        : data.state !== 'ready' || data.backend === 'dpapi' ? stateText(data) : '';
    const empty = readable && !data!.items.length ? t('browser.settings.vault.loginsEmpty') : '';
    loginsRow.set([empty, status].filter(Boolean).join(' · '), '');
    neverSitesRow.set('', data?.never.length ? '' : t(readable ? 'browser.settings.value.none' : loading && !data ? 'browser.settings.value.reading' : 'browser.settings.value.unknown'));
    loginsRow.below.hidden = searchBar.hidden && !body.childElementCount;
    neverSitesRow.below.hidden = !neverBody.childElementCount;
  }

  function render(): void {
    closeContextMenuIn(body);
    if (neverBody !== body) closeContextMenuIn(neverBody);
    const active = el.ownerDocument.activeElement;
    const hadFocus = body.contains(active) || neverBody.contains(active);
    const focusedKey = hadFocus ? (active as HTMLElement).closest<HTMLElement>('.browser-library-row')?.dataset : undefined;
    stateLine.textContent = failure ? t('browser.vault.loadFailed', { reason: failure }) : data ? stateText(data) : loading ? t('browser.vault.loading') : '';
    const canImport = Boolean(deps.source()) && browserImportAvailable();
    importButton.hidden = !canImport;
    const big = Boolean(data && data.items.length > PAGE);
    searchBar.hidden = !big;
    if (!big && (query || searchInput.value)) { query = ''; searchInput.value = ''; }
    const parts: HTMLElement[] = [];
    const neverParts: HTMLElement[] = [];
    if (data) {
      if (!data.items.length) { if (manage) parts.push(node('p', 'browser-library-empty', t('browser.vault.empty'))); }
      else {
        // For 301 or more entries filter by query and render up to the visible limit. Render all entries unchanged for 300 or fewer.
        const matched = big && query ? data.items.filter(item => item.origin.toLowerCase().includes(query) || item.username.toLowerCase().includes(query)) : data.items;
        const visible = big ? matched.slice(0, shown) : matched;
        let list: HTMLElement | null = null;
        if (!visible.length) parts.push(node('p', 'browser-library-empty', t('browser.import.noMatch')));
        else {
          list = node('div', 'browser-vault-list');
          list.setAttribute('role', 'list');
          list.setAttribute('aria-label', t('browser.vault.listAria'));
          list.append(...visible.map(loginRow));
          parts.push(list);
        }
        if (big && list && matched.length > visible.length) {
          const rows = list;
          const more = node('div', 'browser-import-more');
          const count = node('span', 'browser-library-meta', t('browser.import.shown', { shown: visible.length, total: matched.length }));
          const moreButton = node('button', 'btn btn-ghost browser-library-act', t('browser.import.more'));
          moreButton.type = 'button';
          moreButton.addEventListener('click', () => {
            // Append only the next PAGE rows and update only the count and button
            const from = shown;
            shown += PAGE;
            const added = matched.slice(from, shown).map(loginRow);
            rows.append(...added);
            count.textContent = t('browser.import.shown', { shown: Math.min(shown, matched.length), total: matched.length });
            if (shown >= matched.length) more.remove();
            // Focus the first appended row because the clicked button may disappear
            added[0]?.focus();
          });
          more.append(count, moreButton);
          parts.push(more);
        }
      }
      if (manage) neverParts.push(node('div', 'browser-vault-title', t('browser.vault.neverTitle')), node('p', 'browser-vault-note', t('browser.vault.neverNote')));
      if (!data.never.length) { if (manage) neverParts.push(node('p', 'browser-library-empty', t('browser.vault.neverEmpty'))); }
      else {
        const never = node('div', 'browser-vault-list');
        never.setAttribute('role', 'list');
        never.setAttribute('aria-label', t('browser.vault.neverListAria'));
        never.append(...data.never.map(neverRow));
        neverParts.push(never);
      }
    }
    if (neverBody === body) body.replaceChildren(...parts, ...neverParts);
    else { body.replaceChildren(...parts); neverBody.replaceChildren(...neverParts); }
    paintSettingsRows();
    const first = firstRow();
    if (first) first.tabIndex = 0;
    if (!hadFocus) return;
    // Restore focus to the same item, falling back to the first row and then the sheet's target.
    const same = focusedKey
      ? allRows().find(row => (focusedKey.id ? row.dataset.id === focusedKey.id : row.dataset.origin === focusedKey.origin))
      : undefined;
    (same ?? first ?? deps.fallbackFocus() ?? (manage ? undefined : body))?.focus();
  }

  function firstRow(): HTMLElement | null {
    return el.querySelector<HTMLElement>('.browser-library-row');
  }

  function load(): void {
    const source = deps.source();
    if (!source || disposed) return;
    const mine = ++seq;
    loading = true;
    render();
    void source.list()
      .then(next => {
        if (mine !== seq || disposed) return;
        data = next;
        itemsById = new Map(next.items.map(each => [each.id, each]));
        neverSet = new Set(next.never);
        failure = '';
      })
      .catch((reason: unknown) => { if (mine === seq && !disposed) failure = messageOf(reason); })
      .finally(() => {
        if (mine !== seq || disposed) return;
        loading = false;
        render();
      });
  }

  /** Refetch after deletion even on failure to reflect actual state */
  async function change(key: string, run: (source: VaultSource) => Promise<void>, codePart = false): Promise<boolean> {
    const source = deps.source();
    if (!source || busy.has(key) || disposed) return false;
    busy.add(key);
    render();
    let ok = false;
    try {
      await run(source);
      ok = true;
      notifyBrowserManaged({ kind: 'vault', key: source.projectKey }, el);
      if (!disposed) deps.notice('');
    } catch (reason) {
      if (!disposed) deps.notice(t(codePart ? 'browser.vault.codeFailed' : 'browser.vault.failed', { reason: messageOf(reason) }));
    } finally {
      busy.delete(key);
      if (!disposed) load();
    }
    return ok;
  }

  type Item = PreviewVaultList['items'][number];

  /** Open two-factor setup for an existing item or create a code-only item for the current tab origin */
  function openCode(item?: Item): void {
    const source = deps.source();
    if (!source || disposed) return;
    const tab = deps.activeTab?.() ?? null;
    if (!item && !tab) { deps.notice(t('browser.vault.codeRegisterNoTab')); return; }
    openCodeForm({
      doc: el.ownerDocument,
      projectKey: source.projectKey,
      origin: item ? item.origin : originOfUrl(tab!.url),
      itemId: item?.id,
      tab: tab ? { id: tab.id, url: tab.url } : null,
      notify: text => deps.notice(text),
      done: () => { if (!disposed) load(); },
    });
  }

  /** The main process generates and copies the code to the clipboard. Its value never reaches the renderer. */
  async function copyCode(item: Item): Promise<void> {
    const source = deps.source();
    const bridge = localBridge();
    if (!source || !bridge?.vaultCodeCopy || busy.has(item.id) || disposed) return;
    busy.add(item.id);
    try {
      const result = await bridge.vaultCodeCopy(source.projectKey, item.id);
      if (!disposed) deps.notice(result.ok ? t('browser.vault.codeCopied') : t('browser.vault.codeCopyFailed'));
    } catch (reason) {
      if (!disposed) deps.notice(t('browser.vault.codeFailed', { reason: messageOf(reason) }));
    } finally {
      busy.delete(item.id);
    }
  }

  async function removeCode(item: Item): Promise<void> {
    const bridge = localBridge();
    if (!bridge?.vaultCodeRemove || busy.has(item.id) || disposed) return;
    const ok = await confirmDialog({ title: t('browser.vault.menuCodeRemove'), body: t('browser.vault.codeRemoveBody'), confirmLabel: t('browser.vault.menuCodeRemove'), danger: true, defaultCancel: true, doc: el.ownerDocument });
    if (!ok || disposed) return;
    if (await change(item.id, source => bridge.vaultCodeRemove!(source.projectKey, item.id), true) && !disposed) deps.notice(t('browser.vault.codeRemoved'));
  }

  registerButton.addEventListener('click', () => openCode());

  // Refresh the list once after import
  importButton.addEventListener('click', () => {
    const source = deps.source();
    if (!source || disposed) return;
    openBrowserImport(source.projectKey, () => {
      if (disposed) return;
      notifyBrowserManaged({ kind: 'vault', key: source.projectKey }, el);
      load();
    }, el.ownerDocument);
  });

  // Debounce search by 150 ms and filter only in memory
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (disposed) return;
      query = searchInput.value.trim().toLowerCase();
      shown = PAGE;
      render();
    }, 150);
  });

  const removeItem = async (id: string): Promise<void> => { await change(id, source => source.remove([id])); };
  const forgetOrigin = async (origin: string): Promise<void> => { await change(origin, source => source.forget([origin])); };

  const onArrow = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = (event.target as HTMLElement).closest<HTMLElement>('.browser-library-row');
    if (!row || event.target !== row) return;
    const rows = allRows();
    const next = rows[rows.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)];
    event.preventDefault();
    if (next) next.focus();
  };
  body.addEventListener('keydown', onArrow);
  if (neverBody !== body) neverBody.addEventListener('keydown', onArrow);

  return {
    el,
    load,
    reset() {
      seq += 1;
      loading = false;
      data = null;
      itemsById = new Map();
      neverSet = new Set();
      failure = '';
      busy.clear();
      clearTimeout(searchTimer);
      shown = PAGE;
      query = '';
      searchInput.value = '';
      render();
    },
    firstRow,
    menu(row) {
      if (!el.contains(row)) return null;
      const blocked = (key: string): string | undefined => (busy.has(key) ? contextText('contextMenu.blocked.busy') : undefined);
      if (row.classList.contains('browser-login-row')) {
        const item = itemsById.get(row.dataset.id ?? '');
        if (!item) return null;
        const bridge = localBridge();
        const code: MenuItem[] = [];
        if (manage && bridge?.vaultCode) code.push({ label: item.code ? t('browser.vault.menuCodeChange') : t('browser.vault.menuCodeAdd'), disabled: blocked(item.id), run: () => openCode(item) });
        if (manage && item.code && bridge?.vaultCodeCopy) code.push({ label: t('browser.vault.menuCodeCopy'), disabled: blocked(item.id), run: () => { void copyCode(item); } });
        const danger: MenuItem[] = [];
        if (item.code && bridge?.vaultCodeRemove) danger.push({ label: t('browser.vault.menuCodeRemove'), danger: true, disabled: blocked(item.id), run: () => { void removeCode(item); } });
        danger.push({ label: t('browser.vault.remove'), danger: true, disabled: blocked(item.id), run: () => { void removeItem(item.id); } });
        const view: MenuItem[] = [{ label: t('browser.vault.menuCopyUser'), run: () => deps.copyText(item.username) }];
        if (manage) view.unshift({ label: t('browser.vault.menuOpenNew'), run: () => deps.openUrl(item.origin, true) });
        return [view, ...(code.length ? [code] : []), danger];
      }
      if (row.classList.contains('browser-never-row')) {
        const origin = row.dataset.origin ?? '';
        if (!origin || !neverSet.has(origin)) return null;
        const forget: MenuGroup = [{ label: t('browser.vault.forget'), danger: true, disabled: blocked(origin), run: () => { void forgetOrigin(origin); } }];
        return manage ? [[{ label: t('browser.vault.menuOpenNew'), run: () => deps.openUrl(origin, true) }], forget] : [forget];
      }
      return null;
    },
    dispose() {
      disposed = true;
      seq += 1;
      clearTimeout(searchTimer);
      closeContextMenuIn(el);
    },
  };
}

// ---- Vault events for save offers and login counts ----

/** Keep latest vault state per tab at module scope to receive events before panel opening. */
const states = new Map<string, PreviewLoginState>();
/** Track tabs where users dismissed the storage unavailable notice. Clear when the notice disappears so it can recur. */
const dismissed = new Set<string>();
/** Track answered offer IDs to disable buttons until a response or state change. */
const answering = new Set<string>();

/**
 * Subscribe to local window onLogin when available and call changed per event. The returned function unsubscribes and clears held state.
 * Register nothing without bridge onLogin.
 */
export function watchLogins(changed: () => void): () => void {
  const bridge = previewBridge();
  if (!bridge || typeof bridge.onLogin !== 'function') return () => undefined;
  let stopped = false;
  const stop = bridge.onLogin(state => {
    // Drop empty remote states (no offer, notice or saved logins) to avoid accumulating close and disconnect notifications
    if (!state.offer && !state.unavailable && !state.logins && (isHostTabId(state.tabId) || bridge.relay)) states.delete(state.tabId);
    else states.set(state.tabId, state);
    answering.clear();
    if (!state.unavailable) dismissed.delete(state.tabId);
    changed();
  });
  // Fetch current state once immediately after subscribing to fill gaps. Apply only to tabs without events because intervening events are newer.
  states.clear();
  if (typeof bridge.loginStates === 'function') {
    void bridge.loginStates()
      .then(list => {
        if (stopped) return;
        let filled = false;
        for (const state of list) if (!states.has(state.tabId)) { states.set(state.tabId, state); filled = true; }
        if (filled) changed();
      })
      .catch(() => undefined);
  }
  return () => {
    stopped = true;
    stop();
    states.clear();
    dismissed.clear();
    answering.clear();
  };
}

/** Whether this tab has a visible save offer, read from memory by the tab badge */
export const hasOffer = (tabId: string): boolean => Boolean(states.get(tabId)?.offer && typeof previewBridge()?.loginAnswer === 'function');

/** Forget vault state for closed tabs */
export function forgetLogin(tabId: string): void {
  states.delete(tabId);
  dismissed.delete(tabId);
}

// ---- Panel save row and key button ----

export interface VaultUiDeps {
  tab(): PreviewTab | undefined;
  /** Open tabs in current project order */
  tabs(): readonly PreviewTab[];
  /** Same display name as the tab chip */
  name(tab: PreviewTab): string;
  /** Select that tab for display */
  select(tab: PreviewTab): void;
  /** Clear the row signature and repaint */
  repaint(): void;
  /** Update the panel notification or clear it with empty text */
  notice(text: string): void;
  /** Notify about fill and registration results */
  notify(text: string): void;
  /** Document for code setup and fill preview dialogs. Use the separate window's document when applicable */
  doc(): Document;
}

export interface VaultUi {
  /** Show the address bar key button only for saved logins on the current tab. */
  key: HTMLButtonElement;
  /** Sync the key button with the current tab */
  paint(tab: PreviewTab | undefined): void;
  /** Row signature component determining whether to rebuild the save row. */
  signature(tab: PreviewTab | undefined): string;
  /** Save offer rows below tabs, or an empty array */
  rows(tab: PreviewTab | undefined): HTMLElement[];
  dispose(): void;
}

export function createVaultUi(deps: VaultUiDeps): VaultUi {
  const key = node('button', 'icon-btn browser-btn browser-key');
  key.type = 'button';
  key.hidden = true;
  key.title = t('browser.vault.key');
  key.setAttribute('aria-label', t('browser.vault.key'));
  key.setAttribute('aria-haspopup', 'menu');
  key.innerHTML = icon('user', 14);
  let disposed = false;
  let opening = false;

  /** Check fill availability in memory for the key button using candidate logins (state.logins counted via loginOrigins in main), current-origin codes and profiles in this storage. */
  const fillable = (tab: PreviewTab | undefined): number => {
    if (!tab || !ownBridge(tab) || typeof previewBridge()?.vaultFill !== 'function') return 0;
    const state = states.get(tab.id);
    return (state?.logins ?? 0) + (state?.codes ?? 0) + (state?.profiles ?? 0);
  };

  function paint(tab: PreviewTab | undefined): void {
    const on = fillable(tab) > 0;
    if (key.hidden === on) {
      key.hidden = !on;
      key.parentElement?.classList.toggle('has-key', on);
    }
  }

  /** Key menu filters by current tab origin. Fetch the list after clicking, with no IPC during menu construction. */
  async function openMenu(): Promise<void> {
    const tab = deps.tab();
    const bridge = ownBridge(tab);
    if (!tab || !bridge?.vaultList || !bridge.vaultFill || opening) return;
    opening = true;
    try {
      const list = await bridge.vaultList(tab.projectKey);
      if (disposed || deps.tab()?.id !== tab.id) return;
      const origin = originOf(tab.url);
      const same = origin ? list.items.filter(item => item.origin === origin) : [];
      const fill = bridge.vaultFill.bind(bridge);
      // Group password logins, two-factor codes, addresses and contacts (profile to preview), and code setup. Omit empty groups.
      // Use candidate origins from state (top level and same-session child frames), falling back to top level for older peers. Label entries from other origins with their origin.
      const loginOrigins = states.get(tab.id)?.loginOrigins ?? (origin ? [origin] : []);
      // Determine unencrypted connection indicators solely from origins supplied by the main process
      const insecureOrigins = states.get(tab.id)?.insecureOrigins ?? [];
      const logins = list.items.filter(item => item.password && loginOrigins.includes(item.origin))
        .map((item): MenuItem => {
          const label = item.origin === origin ? item.username : `${item.username} · ${item.origin}`;
          return { label: insecureOrigins.includes(item.origin) ? `${label}${label ? ' · ' : ''}${t('browser.vault.insecure')}` : label, run: () => { deps.notice(''); void fill(tab.id, item.id).catch(reason => deps.notice(messageOf(reason))); } };
        });
      const codes = same.filter(item => item.code).map((item): MenuItem => ({ label: `${t('browser.vault.keyFillCode', { user: item.username || item.origin })}${insecureOrigins.includes(item.origin) ? ` · ${t('browser.vault.insecure')}` : ''}`, run: () => { deps.notice(''); void fill(tab.id, item.id, 'code').catch(reason => deps.notice(messageOf(reason))); } }));
      const profiles = bridge.profileFillPreview && bridge.profileFill ? list.profiles ?? [] : [];
      const profileGroup: MenuItem[] = profiles.length
        ? [{ label: t('browser.vault.keyProfiles'), submenu: profiles.map((profile): MenuItem => ({
          label: profile.label,
          run: () => { void openFillPreview({ doc: deps.doc(), tabId: tab.id, profileId: profile.id, notify: deps.notify }); },
        })) }]
        : [];
      const register: MenuItem[] = bridge.vaultCode && origin && webOrigin(origin)
        ? [{ label: t('browser.vault.keyAddCode'), run: () => openCodeForm({ doc: deps.doc(), projectKey: tab.projectKey, origin, tab: { id: tab.id, url: tab.url }, notify: deps.notify, done: () => undefined }) }]
        : [];
      const groups: MenuGroup[] = [logins, codes, profileGroup, register].filter(group => group.length > 0);
      openContextMenu(groups.length ? groups : [[{ label: t('browser.vault.keyEmpty'), disabled: t('browser.vault.keyEmpty'), run: () => undefined }]], key, { label: t('browser.vault.keyMenuAria') });
    } catch (reason) {
      if (!disposed) deps.notice(messageOf(reason));
    } finally {
      opening = false;
    }
  }

  key.addEventListener('mousedown', event => event.preventDefault());
  key.addEventListener('click', event => { event.stopPropagation(); void openMenu(); });

  /** Show offers only when the tab bridge accepts answers */
  const liveOffer = (tab: PreviewTab) => (offerBridge(tab) ? states.get(tab.id)?.offer : undefined);

  /** Prefer the selected tab's offer, then the displayed offer, then the first in tab order. Retain the displayed offer until answered or expired. */
  let shown = '';
  /** Reuse offerTab across signature and rows calls for the same tab during one synchronous render to avoid scanning twice. Clear on the next microtask. */
  let lastFor: PreviewTab | undefined;
  let lastTarget: PreviewTab | undefined;
  let lastFresh = false;
  function offerTab(selected: PreviewTab | undefined): PreviewTab | undefined {
    const offered = deps.tabs().filter(tab => liveOffer(tab));
    const found = (selected && offered.find(tab => tab.id === selected.id)) ?? offered.find(tab => `${tab.id}|${liveOffer(tab)!.id}` === shown) ?? offered[0];
    shown = found ? `${found.id}|${liveOffer(found)!.id}` : '';
    return found;
  }

  /** With follow, show a dashed line for another tab's offer. Otherwise show the selected tab's offer or storage unavailable notice. */
  function offerRow(tab: PreviewTab, state: PreviewLoginState, follow: boolean): HTMLElement | null {
    const bridge = offerBridge(tab);
    const offer = bridge ? state.offer : undefined;
    const noKeyring = state.unavailable === 'no-keyring';
    if (!offer && !(noKeyring && !dismissed.has(tab.id) && ownBridge(tab))) return null;
    const row = node('div', `browser-line browser-notice browser-vault-offer${follow ? ' is-other' : ''}`);
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', t('browser.vault.offer.aria'));
    const mark = node('span', 'browser-vault-offer-icon');
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = icon('user', 14);
    const text = offer
      ? (noKeyring ? t('browser.vault.offer.noKeyring')
        : follow ? t('browser.vault.offer.other', { tab: deps.name(tab), origin: offer.origin, user: offer.username })
        : offer.update ? t('browser.vault.offer.update', { origin: offer.origin, user: offer.username }) : t('browser.vault.offer.save', { origin: offer.origin, user: offer.username }))
      : t('browser.vault.offer.noKeyring');
    const textNode = node('span', 'browser-line-text', text);
    if (offer?.insecure && !noKeyring) textNode.append(' ', node('span', 'browser-vault-insecure', t('browser.vault.insecure')));
    row.append(mark, textNode);
    const add = (label: string, className: string, run: () => void): void => {
      const element = node('button', className, label);
      element.type = 'button';
      element.disabled = Boolean(offer && answering.has(offer.id));
      element.addEventListener('click', run);
      row.append(element);
    };
    const answer = (decision: 'save' | 'skip' | 'never'): void => {
      if (!offer || !bridge?.loginAnswer || answering.has(offer.id)) return;
      answering.add(offer.id);
      deps.repaint();
      void bridge.loginAnswer(tab.id, offer.id, decision).catch(reason => { answering.delete(offer.id); deps.repaint(); deps.notice(messageOf(reason)); });
    };
    if (offer) {
      if (!noKeyring) add(offer.update ? t('browser.vault.offer.updateButton') : t('browser.vault.offer.saveButton'), 'lair-handoff-open primary', () => answer('save'));
      if (follow) add(t('browser.vault.offer.view'), 'lair-handoff-open', () => deps.select(tab));
      add(t('browser.vault.offer.skip'), 'lair-handoff-open', () => answer('skip'));
      if (!remoteOffer(tab)) add(t('browser.vault.offer.never'), 'lair-handoff-open', () => answer('never'));
    } else add(t('browser.vault.offer.dismiss'), 'lair-handoff-open', () => { dismissed.add(tab.id); deps.repaint(); });
    return row;
  }

  return {
    key,
    paint,
    signature(tab) {
      if (!lastFresh || lastFor !== tab) {
        lastFor = tab; lastTarget = offerTab(tab); lastFresh = true;
        queueMicrotask(() => { lastFresh = false; });
      }
      const target = lastTarget;
      const state = states.get((target ?? tab)?.id ?? '');
      if (!tab && !target) return '';
      return JSON.stringify([target?.id, target ? deps.name(target) : '', state?.offer, state?.unavailable, dismissed.has((target ?? tab)!.id), state?.offer ? answering.has(state.offer.id) : false, target ? remoteOffer(target) : false]);
    },
    rows(tab) {
      const target = lastFresh && lastFor === tab ? lastTarget : offerTab(tab);
      const rows: HTMLElement[] = [];
      const state = states.get((target ?? tab)?.id ?? '');
      const line = (target ?? tab) && state ? offerRow((target ?? tab)!, state, Boolean(target && target.id !== tab?.id)) : null;
      if (line) rows.push(line);
      return rows;
    },
    dispose() {
      disposed = true;
      closeContextMenuIn(key);
    },
  };
}
