import { app, clipboard, dialog, type BrowserWindow, type Rectangle, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { t } from '../../shared/i18n/desktop-browser';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { RemoteBrowserFound, RemoteBrowserPageMenu } from '../../shared/preview-bridge';
import { PREVIEW_BROWSER_KEYS, type PreviewBrowserKey, type PreviewBrowserKeyAction, type PreviewBrowserTabNumber, type PreviewFindOptions, type PreviewPageActionResult, type PreviewPageMenuItem, type PreviewTab, type PreviewZoomStep } from '../../shared/preview-tab';
import { humanBasisValid, layoutKey, MENU_SCROLL_EXPRESSION, pageMenuFacts, pageMenuItems, popupEditMenu, sameMenuLayout, type HumanBasis, type PageMenuRecord } from './page-menu';
import { uiLanguage } from '../../shared/i18n/core';
import { wire, WireError } from '../../shared/i18n/wire';
import { redactAgentText, redactAgentUrl } from './net-redact';
import { withSecretFreeOutput } from './secret-guard';
import { stepZoom } from './zoom';
import { screenContentsOf } from '../targets/screen-page';

/**
 * Manual page controls for shortcuts, find, context menus, printing and PDF export.
 * Accept structural tab fields and inject external window access, UI notifications and tab creation via deps.
 * Picking and capture remain in preview-browser.ts.
 */

const MENU_WORLD = 1701;
const MENU_SCROLL_MS = 300;
const FIND_TEXT_MAX = 1000;
/**
 * Maximum wait for final remote find results. Return immediately on completion or return null on replacement, stop or navigation.
 * Allow more than 2 seconds for large pages because remote windows and web AI searches cannot receive late browser-find-result events.
 * renderer/browser-find.ts returns findId after 1.5 seconds independently, preserving it even when this wait overlaps the 10-second UI command limit.
 */
const REMOTE_FIND_WAIT_MS = 10_000;
const REMOTE_MENU_WAIT_MS = 700;
/** Local find owner. Prefix remote owners with 'remote:' to avoid collisions. */
const LOCAL_OWNER = 'local';
const remoteOwner = (owner: string): string => `remote:${owner}`;
/** Exclude local clipboard and developer tools actions from remote context menus. */
const REMOTE_MENU_HIDDEN: ReadonlySet<PreviewPageMenuItem> = new Set(['image-copy', 'inspect']);

/** Match input against the shared shortcut table here and return the action or null. */
export function tableAction(input: Electron.Input, mac: boolean): { action: PreviewBrowserKeyAction; tab?: PreviewBrowserTabNumber } | null {
  const key = input.key.toLowerCase();
  const platform = mac ? 'mac' : 'other';
  const command = mac ? input.meta && !input.control : input.control && !input.meta;
  for (const action of Object.keys(PREVIEW_BROWSER_KEYS) as PreviewBrowserKeyAction[]) {
    for (const row of PREVIEW_BROWSER_KEYS[action] as readonly PreviewBrowserKey[]) {
      if (row.platform && row.platform !== platform) continue;
      if ((row.code ? row.code !== input.code : row.key.toLowerCase() !== key) || Boolean(row.shift) !== input.shift) continue;
      const modOk = row.mod === 'primary' ? command && !input.alt
        : row.mod === 'primary-alt' ? command && input.alt
        : row.mod === 'ctrl' ? input.control && !input.meta && !input.alt
        // Windows AltGr can emit Ctrl+Alt with a generated character such as { for AltGr+7. Require a matching key character as in the UI AltGraph rule.
        : row.mod === 'ctrl-alt' ? input.control && input.alt && !input.meta && input.key === row.key
        : row.mod === 'none' ? !input.control && !input.meta && !input.alt
        : input.alt && !input.control && !input.meta;
      if (modOk) return { action, tab: row.tab };
    }
  }
  return null;
}

/** Visit actor and conversation ID for visibility, matching VisitMark in preview-browser.ts. */
export interface PageVisitMark { who: 'user' | 'agent'; sid?: string }

/** Structural subset of Tab from preview-browser.ts used by these controls. */
export interface PageBasicsTab {
  closed: boolean;
  suspended: boolean;
  shown: boolean;
  covered: boolean;
  viewVisible: boolean;
  remoteLease: object | null;
  doc: number;
  humanGen: number;
  dispatching: number;
  agentInputs: number;
  userZoom: number;
  picking: boolean;
  finding: { requestId: number; doc: number; gen: number; owner: string } | null;
  humanRight: HumanBasis | null;
  menu: PageMenuRecord | null;
  loadFailed?: boolean;
  nextMark: PageVisitMark | null;
  nextMarkAt: number;
  view: { webContents: WebContents; getBounds(): Rectangle };
  info: { id: string; projectKey: string; folder: string; order?: number; notice?: string };
}

/** Page controls exposed to remote-browser.ts. The injected find resolves tabs by ID. */
export interface RemotePageApi {
  find(tabId: string, owner: string, text: string, options: PreviewFindOptions): Promise<RemoteBrowserFound | null>;
  stopFind(tabId: string, owner: string): Promise<void>;
  menu(tabId: string, press: string): Promise<RemoteBrowserPageMenu | null>;
  pdf(tabId: string, forAi?: boolean): Promise<{ name: string; data: Buffer }>;
  /** AI printing uses the default printer silently after lease, restoration and parking setup even for hidden tabs. Manual print has separate visibility rules. */
  printSilent(tabId: string): Promise<{ ok: boolean; reason?: string }>;
}

/** Cap displaced find owners per tab and evict oldest first. */
const PUSHED_OWNERS_MAX = 32;

/** Resolve once with a matching keyed result or null on timeout. */
interface Wait<V, K> { key: K; done(value: V | null): void }
/** Remote right-click ID pairing down and up with evidence at press time. */
interface RemotePress { id: string; doc: number; humanGen: number; agentInputs: number }
/** Remote context menu checked against creation state on retrieval. */
interface RemoteMenu { press: string; token: string; items: PreviewPageMenuItem[]; link?: string; selection?: string; doc: number; humanGen: number; agentInputs: number }
/** Track originating remote press and input generation by tab.menu record to keep PageMenuRecord unchanged. */
interface RemoteOrigin { press: string; humanGen: number; agentInputs: number }
/** Store per-tab state in a WeakMap to keep the tab structure unchanged. */
interface PageState {
  /** Shared find invalidation generation for all owners on navigation, suspension or close. */
  epoch: number;
  /** Count displacements by another owner's search per owner. Omit zero counts. */
  pushed: Map<string, number>;
  /** Total find owner changes for older web clients without owner support. */
  ownerChanges: number;
  /** Last document generation observed by epoch or null before observation. */
  seenDoc: number | null;
  findWait: Wait<{ active: number; matches: number }, number> | null;
  press: RemotePress | null;
  menu: RemoteMenu | null;
  menuWait: Wait<RemoteBrowserPageMenu, string> | null;
}

export interface PageBasicsDeps<T extends PageBasicsTab> {
  send(channel: IpcEventChannel, payload: unknown): void;
  notice(tab: T, text: string): void;
  changed(tab: T): void;
  touch(tab: T): void;
  setUserZoom(tab: T, value: number): Promise<void>;
  /** Should agent activity block manual controls? */
  agentBusy(tab: T): boolean;
  humanDownloads(tab: T): boolean;
  userMark(tab: T): PageVisitMark;
  createTab(projectKey: string, folder: string, url: string): Promise<T>;
  /** Only tab repositioning is needed from the tab list owner. */
  tabStore: { move(tab: T, toIndex: number): void };
  snapshot(tab: T): PreviewTab;
  /** Window hosting the tab view, from preview-browser.ts. */
  host(tab: T): BrowserWindow;
  /** The tab has its own small window, where the panel cannot draw a page menu. */
  ownWindow(tab: T): boolean;
  /** Read the surface generation before and after menu lookup. It increments on each move to a separate window. */
  surfaceGen(): number;
  openDevtools(tab: T): void;
  isWebUrl(url: string): boolean;
  safeDownloadName(name: string): string;
  originOf(url: string): string;
}

export function createPageBasics<T extends PageBasicsTab>(deps: PageBasicsDeps<T>) {
  const { send, notice, changed, touch, setUserZoom, agentBusy, humanDownloads, userMark, createTab, tabStore, snapshot, host, ownWindow, surfaceGen, openDevtools, isWebUrl, safeDownloadName, originOf } = deps;

  /** Resolve a short wait once, returning null on timeout and always clearing the timer. */
  async function readWithin(work: Promise<unknown>, ms: number): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    work.catch(() => undefined);
    try { return await Promise.race([work, new Promise<null>(done => { timer = setTimeout(done, ms, null); })]); } finally { clearTimeout(timer); }
  }

  /** Mark keyboard navigation as manual like navigate. Ignore unavailable back and forward actions. */
  function keyNavigate(tab: T, action: 'back' | 'forward' | 'reload' | 'reload-hard'): void {
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return;
    const history = contents.navigationHistory;
    if (action === 'back' && !history.canGoBack()) return;
    if (action === 'forward' && !history.canGoForward()) return;
    touch(tab);
    tab.info.notice = undefined;
    tab.loadFailed = false;
    tab.nextMark = userMark(tab);
    tab.nextMarkAt = Date.now();
    if (action === 'back') history.goBack();
    else if (action === 'forward') history.goForward();
    else if (action === 'reload') contents.reload();
    else contents.reloadIgnoringCache();
    changed(tab);
  }

  /**
   * Focused page shortcuts include find (F, G or Shift+G while searching), zoom (=, +, -, 0), print (P), reload (R, F5) and force reload (Shift+R, Shift+F5).
   * Also handle address (L), history (macOS Cmd+[ ], otherwise Alt+arrows), new/close (T/W), tab cycling (Ctrl+Tab, Shift+] or [) and DevTools (macOS Cmd+Opt+I, otherwise Ctrl+Shift+I, F12).
   * Esc stops loading outside picking and find. The caller already filtered app dispatching.
   * Ignore shortcuts during remote leases. Handled events call preventDefault to suppress app menu shortcuts and return true.
   */
  /** Focus the hosting window's webContents before shortcuts that move DOM focus in the UI. */
  function focusHost(tab: T): void {
    const contents = screenContentsOf(host(tab));
    if (!contents.isDestroyed()) contents.focus();
  }

  function pageShortcut(tab: T, event: { preventDefault(): void }, input: Electron.Input): boolean {
    if (tab.remoteLease || tab.closed || tab.suspended) return false;
    const mac = process.platform === 'darwin';
    const tabId = tab.info.id;
    // shared/preview-tab.ts covers reload (R or F5), force reload, address (L) and history (macOS Cmd+[ ], otherwise Alt+arrows).
    const matched = tableAction(input, mac);
    const keyed = matched?.action ?? null;
    if (keyed === 'address') {
      event.preventDefault();
      // Restore keyboard focus to the window UI first. DOM focus alone can leave typing routed to the page on Linux.
      focusHost(tab);
      send('lair:browser-focus-address', { tabId });
      return true;
    }
    // Toggle DevTools in main using openDevtools as in the overflow menu.
    if (keyed === 'devtools') {
      event.preventDefault();
      if (tab.view.webContents.isDevToolsOpened()) tab.view.webContents.closeDevTools();
      else openDevtools(tab);
      return true;
    }
    // Forward only new, close and tab cycling keys because the UI tracks visible tabs. Restore keyboard focus before opening a new tab's address bar.
    if (keyed === 'new-tab' || keyed === 'close-tab' || keyed === 'next-tab' || keyed === 'previous-tab') {
      event.preventDefault();
      if (keyed === 'new-tab') focusHost(tab);
      send('lair:browser-tab-key', { tabId, action: keyed });
      return true;
    }
    // Send only the number because the UI knows tab order (macOS Ctrl+1 through 8, otherwise Ctrl+Alt+1 through 8, 9 for last).
    if (keyed === 'select-tab') {
      if (matched?.tab === undefined) return false;
      event.preventDefault();
      send('lair:browser-tab-key', { tabId, action: 'select-tab', tab: matched.tab });
      return true;
    }
    if (keyed) { event.preventDefault(); keyNavigate(tab, keyed); return true; }
    if (input.key === 'Escape' && !input.alt && !input.control && !input.meta && !input.shift) {
      if (!tab.view.webContents.isLoading() || tab.picking || tab.finding) return false;
      event.preventDefault();
      tab.view.webContents.stop();
      changed(tab);
      return true;
    }
    if (input.alt) return false;
    if (!(mac ? input.meta && !input.control : input.control && !input.meta)) return false;
    const key = input.key.toLowerCase();
    // Restore window keyboard focus for the find field as for the address bar (L).
    if (key === 'f' && !input.shift) { event.preventDefault(); focusHost(tab); send('lair:browser-find-shortcut', { tabId, action: 'open' }); return true; }
    if (key === 'g' && tab.finding) { event.preventDefault(); send('lair:browser-find-shortcut', { tabId, action: input.shift ? 'previous' : 'next' }); return true; }
    if (key === 'p' && !input.shift) { event.preventDefault(); if (printable(tab)) printNow(tab); return true; }
    // For bookmark (D), send only the tab ID. The UI renders the star and popover.
    if (key === 'd' && !input.shift) {
      event.preventDefault();
      send('lair:browser-bookmark-shortcut', tabId);
      return true;
    }
    const step: PreviewZoomStep | null = key === '=' || key === '+' ? 'in' : (key === '-' || key === '_') && !input.shift ? 'out' : key === '0' && !input.shift ? 'reset' : null;
    if (!step) return false;
    event.preventDefault();
    void setUserZoom(tab, stepZoom(tab.userZoom, step));
    return true;
  }

  const states = new WeakMap<T, PageState>();
  const remoteMenus = new WeakMap<PageMenuRecord, RemoteOrigin>();
  const remoteOriginOf = (tab: T): RemoteOrigin | undefined => tab.menu ? remoteMenus.get(tab.menu) : undefined;
  /** Clear only tab.menu records from remote presses and preserve locally opened menus. */
  function dropRemoteMenu(tab: T | undefined): void {
    if (tab && remoteOriginOf(tab)) tab.menu = null;
  }
  function stateOf(tab: T): PageState {
    let state = states.get(tab);
    if (!state) { state = { epoch: 0, pushed: new Map(), ownerChanges: 0, seenDoc: null, findWait: null, press: null, menu: null, menuWait: null }; states.set(tab, state); }
    return state;
  }
  /** Start a single wait. On completion or timeout, release removes only its own wait and always clears the timer. */
  function openWait<V, K>(key: K, ms: number, release: (wait: Wait<V, K>) => void): { wait: Wait<V, K>; result: Promise<V | null> } {
    let finish: (value: V | null) => void = () => undefined;
    const result = new Promise<V | null>(resolve => {
      const timer = setTimeout(() => finish(null), ms);
      finish = value => { clearTimeout(timer); release(wait); resolve(value); };
    });
    const wait: Wait<V, K> = { key, done: value => finish(value) };
    return { wait, result };
  }
  /** Increment find invalidation once on first observing a new document generation. */
  function findEpoch(tab: T): number {
    const state = stateOf(tab);
    if (state.seenDoc !== null && state.seenDoc !== tab.doc) state.epoch++;
    state.seenDoc = tab.doc;
    return state.epoch;
  }
  /** Remote find generation combines the shared generation with owner displacements or total owner changes if owner is absent. Own searches preserve it. */
  function findEpochFor(tab: T, owner?: string): number {
    const common = findEpoch(tab);
    const state = stateOf(tab);
    return common + (owner === undefined ? state.ownerChanges : state.pushed.get(remoteOwner(owner)) ?? 0);
  }

  /**
   * Stop find. On reset for main navigation, close or suspension, tell the UI to clear counts. Suspended tabs without views only notify.
   * Restrict stopping to owner when supplied. Each reset advances invalidation. Notify only for locally started searches.
   */
  function stopFinding(tab: T, reset: boolean, owner?: string): void {
    if (reset) { findEpoch(tab); stateOf(tab).epoch++; }
    const finding = tab.finding;
    if (!finding || (owner !== undefined && finding.owner !== owner)) return;
    tab.finding = null;
    states.get(tab)?.findWait?.done(null);
    if (!tab.suspended) {
      const contents = tab.view.webContents as WebContents | undefined;
      if (contents && !contents.isDestroyed()) { try { contents.stopFindInPage('clearSelection'); } catch { /* Already closed. */ } }
    }
    if (reset && finding.owner === LOCAL_OWNER) send('lair:browser-found', { tabId: tab.info.id, gen: finding.gen, active: 0, matches: 0, reset: true });
  }
  /**
   * Local and remote web or connected windows can search hidden running tabs so AI can search shared tabs without opening the panel.
   * Leave display, selection and leases unchanged. The UI checks sharing and owner identifies callers. Reject closed, suspended or agent-busy tabs without takeover.
   * next requests the next or previous match for the same text (Electron findNext false).
   */
  function startFinding(tab: T, text: string, options: PreviewFindOptions, owner = LOCAL_OWNER): void {
    if (tab.closed || tab.suspended || tab.view.webContents.isDestroyed() || agentBusy(tab)) throw new Error(t('desktopBrowser.error.findUnavailable'));
    const query = text.slice(0, FIND_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '');
    if (!query) { stopFinding(tab, false, owner); return; }
    findEpoch(tab);
    const state = stateOf(tab);
    const pushed = tab.finding;
    if (pushed && pushed.owner !== owner) {
      // Evicting a still-active owner can reset its UI count once, which is safe because its search was already displaced.
      const count = state.pushed.get(pushed.owner) ?? 0;
      state.pushed.delete(pushed.owner); // Reinsert to mark as most recent.
      state.pushed.set(pushed.owner, count + 1);
      if (state.pushed.size > PUSHED_OWNERS_MAX) state.pushed.delete(state.pushed.keys().next().value as string);
      state.ownerChanges++;
      if (pushed.owner === LOCAL_OWNER) send('lair:browser-found', { tabId: tab.info.id, gen: pushed.gen, active: 0, matches: 0, reset: true });
    }
    state.findWait?.done(null); // A new search supersedes the previous wait immediately.
    const requestId = tab.view.webContents.findInPage(query, { forward: options.forward, findNext: !options.next });
    tab.finding = { requestId, doc: tab.doc, gen: options.gen, owner };
  }
  /** Route found-in-page to the UI for local searches or the waiting caller for remote searches. */
  function foundInPage(tab: T, found: Electron.Result): void {
    const finding = tab.finding;
    if (!found.finalUpdate || !finding || finding.requestId !== found.requestId || finding.doc !== tab.doc) return;
    if (finding.owner === LOCAL_OWNER) { send('lair:browser-found', { tabId: tab.info.id, gen: finding.gen, active: found.activeMatchOrdinal, matches: found.matches }); return; }
    const wait = states.get(tab)?.findWait;
    if (wait && wait.key === found.requestId) wait.done({ active: found.activeMatchOrdinal, matches: found.matches });
  }
  /** Wait up to REMOTE_FIND_WAIT_MS for final remote results. Return null on timeout or replacement. Empty text stops this owner's search. */
  async function remoteFind(tab: T, owner: string, text: string, options: PreviewFindOptions): Promise<RemoteBrowserFound | null> {
    const key = remoteOwner(owner);
    if (!text.slice(0, FIND_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '')) { stopFinding(tab, false, key); return { active: 0, matches: 0, epoch: findEpochFor(tab, owner) }; }
    startFinding(tab, text, options, key);
    const state = stateOf(tab);
    const requestId = tab.finding?.requestId;
    if (requestId === undefined) return null;
    const { wait, result } = openWait<{ active: number; matches: number }, number>(requestId, REMOTE_FIND_WAIT_MS, done => { if (state.findWait === done) state.findWait = null; });
    state.findWait = wait;
    const found = await result;
    if (!found) return null;
    return { ...found, epoch: findEpochFor(tab, owner) };
  }

  const printable = (tab: T): boolean => !tab.closed && !tab.suspended && tab.shown && !tab.view.webContents.isDestroyed();
  /**
   * Open the system print dialog and return {ok:true} immediately for manual printing. Ignore cancellation and show other failures in the notice line.
   * Silent app.browser-print uses the default printer without a dialog and returns the completed print job result.
   */
  function printNow(tab: T, silent = false): Promise<{ ok: boolean; reason?: string }> {
    return new Promise(resolve => {
      tab.view.webContents.print(silent ? { silent: true } : {}, (success, reason) => {
        if (!success && reason && !/cancel/i.test(reason)) notice(tab, t('desktopBrowser.notice.printFailed', { reason }));
        resolve({ ok: success, ...(reason ? { reason } : {}) });
      });
      if (!silent) resolve({ ok: true });
    });
  }
  /** Default PDF name uses title or origin plus '.pdf'. */
  const pdfName = (contents: WebContents): string => `${safeDownloadName(contents.getTitle() || originOf(contents.getURL()).replace(/^https?:\/\//, ''))}.pdf`;
  /** Capture tab, view and document generation before creating a PDF. Discard and return null if the document changes. */
  async function renderPdf(tab: T): Promise<Buffer | null> {
    const view = tab.view;
    const contents = view.webContents;
    const doc = tab.doc;
    const data = await contents.printToPDF({ printBackground: true });
    if (tab.closed || tab.suspended || tab.view !== view || tab.doc !== doc || contents.isDestroyed()) return null;
    return data;
  }
  /** Remote PDF requires visibility or a remote lease. Reject document changes during generation. */
  async function pdfData(tab: T): Promise<{ name: string; data: Buffer }> {
    if (tab.closed || tab.suspended || tab.view.webContents.isDestroyed() || !(tab.shown || tab.remoteLease)) throw new Error(t('desktopBrowser.error.printUnavailable'));
    const data = await renderPdf(tab);
    if (!data) throw new Error(t('desktopBrowser.error.pageChanged'));
    return { name: pdfName(tab.view.webContents), data };
  }
  /** Capture tab, view and document generation before PDF creation. Discard on change, then prompt to save only the captured buffer. Report success only after saving. */
  async function savePdfOf(tab: T): Promise<string | null> {
    if (!printable(tab)) throw new Error(t('desktopBrowser.error.printUnavailable'));
    const contents = tab.view.webContents;
    try {
      // Skip writing if the document changed during generation.
      const data = await renderPdf(tab);
      if (!data) return null;
      const options = {
        title: t('desktopBrowser.pdf.saveTitle'),
        defaultPath: join(app.getPath('downloads'), pdfName(contents)),
        filters: [{ name: t('desktopBrowser.pdf.filter'), extensions: ['pdf'] }],
      };
      const owner = host(tab);
      const chosen = owner.isDestroyed() ? await dialog.showSaveDialog(options) : await dialog.showSaveDialog(owner, options);
      if (chosen.canceled || !chosen.filePath) return null;
      await writeFile(chosen.filePath, data);
      notice(tab, t('desktopBrowser.notice.pdfSaved', { name: basename(chosen.filePath) }));
      return chosen.filePath;
    } catch (error) {
      notice(tab, t('desktopBrowser.notice.pdfFailed', { reason: String((error as Error)?.message ?? error) }));
      return null;
    }
  }

  /** Read scroll once in the isolated world or return null on failure. */
  async function readScroll(contents: WebContents): Promise<{ x: number; y: number } | null> {
    const raw = await readWithin(contents.executeJavaScriptInIsolatedWorld(MENU_WORLD, [{ code: MENU_SCROLL_EXPRESSION }]), MENU_SCROLL_MS) as { x?: unknown; y?: unknown } | null;
    return raw && typeof raw.x === 'number' && typeof raw.y === 'number' ? { x: raw.x, y: raw.y } : null;
  }
  /**
   * Require manual context menu evidence within 1 second in the same document and intervention generation. Open native editing for text inputs.
   * Otherwise store token, document and surface generations, view layout and scroll on the tab before notifying the UI. Treat params.x and params.y as view DIP.
   */
  async function openPageMenu(tab: T, params: Electron.ContextMenuParams): Promise<void> {
    const basis = tab.humanRight;
    tab.humanRight = null;
    if (tab.closed || tab.suspended || tab.dispatching > 0 || tab.view.webContents.isDestroyed()) return;
    if (tab.remoteLease) { await openRemoteMenu(tab, params); return; }
    if (!humanBasisValid(basis, tab.doc, tab.humanGen, Date.now())) return;
    const contents = tab.view.webContents;
    if (params.isEditable || ownWindow(tab)) { popupEditMenu(contents, params, host(tab)); return; }
    if (!tab.shown || tab.covered || !tab.viewVisible) return;
    const doc = tab.doc;
    const gen = surfaceGen();
    const inputs = tab.agentInputs;
    const before = layoutKey(tab.view.getBounds(), contents.getZoomFactor());
    const facts = pageMenuFacts(params);
    const items = pageMenuItems(facts, { canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(), humanDownload: humanDownloads(tab) });
    const scroll = await readScroll(contents);
    if (tab.closed || tab.suspended || tab.doc !== doc || surfaceGen() !== gen || tab.dispatching > 0 || tab.agentInputs !== inputs || tab.remoteLease || !tab.shown || contents.isDestroyed()) return;
    const bounds = tab.view.getBounds();
    const layout = layoutKey(bounds, contents.getZoomFactor());
    const token = randomUUID();
    tab.menu = {
      token, doc, surfaceGen: gen, layout, scroll: sameMenuLayout(before, layout) ? scroll : null, page: { x: params.x, y: params.y }, items,
      ...(facts.link ? { link: facts.link } : {}), ...(facts.image ? { image: facts.image } : {}), ...(facts.selection ? { selection: facts.selection } : {}),
    };
    // Convert window DIP to menu document CSS pixels using app window zoom. Keep original page API coordinates separately.
    const owner = host(tab);
    const appZoom = owner.isDestroyed() ? 1 : screenContentsOf(owner).getZoomFactor() || 1;
    send('lair:browser-page-menu', { tabId: tab.info.id, token, gen, x: (bounds.x + params.x) / appZoom, y: (bounds.y + params.y) / appZoom, items });
  }
  /**
   * On remote right-button down discard a different prior press and menu. Matching up updates the intervention generation.
   * Require no intervening input (before equals the press generation) whether the menu exists yet or not. macOS may create it before up, Windows and Linux after.
   * Advance press, menu and remote action record together or discard all and resolve the wait with null.
   * Call after both humanGen increments from remoteInput and starting manual control. before is the value preceding this input.
   */
  function rightPress(tab: T, id: string, phase: 'down' | 'up', before: number): void {
    const state = stateOf(tab);
    if (phase === 'up') {
      const press = state.press;
      if (press?.id !== id) return;
      const origin = remoteOriginOf(tab)?.press === id ? remoteOriginOf(tab) : undefined;
      const menu = state.menu?.press === id ? state.menu : null;
      if (press.humanGen !== before) { state.press = null; state.menu = null; dropRemoteMenu(tab); state.menuWait?.done(null); return; }
      press.humanGen = tab.humanGen;
      if (menu) menu.humanGen = tab.humanGen;
      if (origin) origin.humanGen = tab.humanGen;
      return;
    }
    if (state.press && state.press.id !== id) { state.menu = null; dropRemoteMenu(tab); state.menuWait?.done(null); }
    state.press = { id, doc: tab.doc, humanGen: tab.humanGen, agentInputs: tab.agentInputs };
  }
  /** Invalidate manual right-click evidence and all remote press, menu and action records when agent input begins. */
  function agentInput(tab: T): void {
    tab.humanRight = null;
    endPress(tab);
  }
  /** Drop remote press, menu, action record and wait when viewing ends or the lease expires. */
  function endPress(tab: T): void {
    dropRemoteMenu(tab);
    const state = states.get(tab);
    if (!state) return;
    state.press = null;
    state.menu = null;
    state.menuWait?.done(null);
  }
  /**
   * During a remote lease, require a remote press with matching document, manual and agent input generations. No time window applies.
   * Skip inputs and local clipboard or DevTools actions. Retain tab.menu without notifying the local window.
   */
  async function openRemoteMenu(tab: T, params: Electron.ContextMenuParams): Promise<void> {
    const state = stateOf(tab);
    const press = state.press;
    if (!press || params.isEditable || press.doc !== tab.doc || press.humanGen !== tab.humanGen || press.agentInputs !== tab.agentInputs) return;
    const contents = tab.view.webContents;
    const doc = tab.doc;
    const gen = surfaceGen();
    const inputs = tab.agentInputs;
    const before = layoutKey(tab.view.getBounds(), contents.getZoomFactor());
    const facts = pageMenuFacts(params);
    const items = pageMenuItems(facts, { canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(), humanDownload: humanDownloads(tab) })
      .filter(item => !REMOTE_MENU_HIDDEN.has(item));
    const scroll = await readScroll(contents);
    // Skip menu creation if the document, lease or input generation changed during reading or a new press began.
    if (tab.closed || tab.suspended || tab.doc !== doc || surfaceGen() !== gen || tab.dispatching > 0 || tab.agentInputs !== inputs || tab.humanGen !== press.humanGen || !tab.remoteLease
      || contents.isDestroyed() || state.press !== press) return;
    const layout = layoutKey(tab.view.getBounds(), contents.getZoomFactor());
    const token = randomUUID();
    const record: PageMenuRecord = {
      token, doc, surfaceGen: gen, layout, scroll: sameMenuLayout(before, layout) ? scroll : null, page: { x: params.x, y: params.y }, items,
      ...(facts.link ? { link: facts.link } : {}), ...(facts.image ? { image: facts.image } : {}), ...(facts.selection ? { selection: facts.selection } : {}),
    };
    tab.menu = record;
    remoteMenus.set(record, { press: press.id, humanGen: tab.humanGen, agentInputs: inputs });
    state.menu = {
      press: press.id, token, items, doc, humanGen: tab.humanGen, agentInputs: inputs,
      ...(facts.link ? { link: facts.link } : {}), ...(facts.selection ? { selection: facts.selection } : {}),
    };
    const wait = state.menuWait;
    if (wait && wait.key === press.id) wait.done(takeRemoteMenu(tab, press.id));
  }
  /** Consume the remote press menu once and return null if state changed since creation. */
  function takeRemoteMenu(tab: T, press: string): RemoteBrowserPageMenu | null {
    const state = stateOf(tab);
    const menu = state.menu;
    if (!menu || menu.press !== press) return null;
    state.menu = null;
    if (tab.closed || tab.suspended || tab.doc !== menu.doc || tab.humanGen !== menu.humanGen || tab.agentInputs !== menu.agentInputs) return null;
    return { token: menu.token, items: menu.items, ...(menu.link ? { link: menu.link } : {}), ...(menu.selection ? { selection: menu.selection } : {}) };
  }
  /** Return a matching remote page-menu immediately or wait up to 700 ms. Resolve any previous wait on this tab with null. */
  async function remotePageMenu(tab: T, press: string): Promise<RemoteBrowserPageMenu | null> {
    const state = stateOf(tab);
    state.menuWait?.done(null);
    if (state.menu?.press === press) return takeRemoteMenu(tab, press);
    const { wait, result } = openWait<RemoteBrowserPageMenu, string>(press, REMOTE_MENU_WAIT_MS, done => { if (state.menuWait === done) state.menuWait = null; });
    state.menuWait = wait;
    return await result;
  }
  /** Require unchanged view layout and scroll since menu opening for coordinate actions. */
  async function menuSpotHolds(tab: T, record: PageMenuRecord): Promise<boolean> {
    const contents = tab.view.webContents;
    if (!record.scroll || !sameMenuLayout(record.layout, layoutKey(tab.view.getBounds(), contents.getZoomFactor()))) return false;
    const scroll = await readScroll(contents);
    return !tab.closed && !tab.suspended && tab.doc === record.doc && scroll !== null && scroll.x === record.scroll.x && scroll.y === record.scroll.y
      && sameMenuLayout(record.layout, layoutKey(tab.view.getBounds(), contents.getZoomFactor()));
  }
  /** Execute with URLs and text only from the stored record. Reject token, document or surface generation mismatches. */
  async function runPageAction(tab: T, token: string, action: PreviewPageMenuItem): Promise<PreviewPageActionResult> {
    const record = tab.menu;
    if (!record || record.token !== token) throw new Error(t('desktopBrowser.error.pageChanged'));
    tab.menu = null;
    // Remote press records require a live lease and unchanged input generations since creation.
    const origin = remoteMenus.get(record);
    if (origin && (!tab.remoteLease || tab.humanGen !== origin.humanGen || tab.agentInputs !== origin.agentInputs)) throw new Error(t('desktopBrowser.error.pageChanged'));
    if (tab.closed || tab.suspended || tab.doc !== record.doc || surfaceGen() !== record.surfaceGen || !record.items.includes(action) || tab.view.webContents.isDestroyed()) throw new Error(t('desktopBrowser.error.pageChanged'));
    const contents = tab.view.webContents;
    const stale = (): Error => new Error(t('desktopBrowser.error.pageChanged'));
    switch (action) {
      case 'link-new-tab': {
        if (!record.link || !isWebUrl(record.link)) throw stale();
        const created = await createTab(tab.info.projectKey, tab.info.folder, record.link);
        tabStore.move(created, (tab.info.order ?? 0) + 1);
        send('lair:browser-tab', snapshot(created));
        return {};
      }
      case 'link-copy':
        if (!record.link) throw stale();
        clipboard.writeText(record.link);
        return {};
      case 'image-save':
        if (!record.image || !humanDownloads(tab)) throw stale();
        contents.downloadURL(record.image);
        return {};
      case 'image-copy':
        if (!await menuSpotHolds(tab, record)) throw stale();
        contents.copyImageAt(record.page.x, record.page.y);
        return {};
      case 'selection-copy':
        // Use the text captured when the menu opened even if the page later changes selection.
        if (!record.selection) throw stale();
        clipboard.writeText(record.selection);
        return {};
      case 'selection-to-chat':
        return { text: redactAgentText(record.selection ?? ''), source: { url: redactAgentUrl(contents.getURL()), title: redactAgentUrl(contents.getTitle()) } };
      case 'back':
      case 'forward':
      case 'reload':
        touch(tab);
        tab.info.notice = undefined;
        tab.loadFailed = false;
        tab.nextMark = userMark(tab);
        tab.nextMarkAt = Date.now();
        if (action === 'back') contents.navigationHistory.goBack();
        else if (action === 'forward') contents.navigationHistory.goForward();
        else contents.reload();
        changed(tab);
        return {};
      case 'find':
        return { find: true };
      case 'inspect':
        if (!await menuSpotHolds(tab, record)) throw stale();
        if (!contents.isDevToolsOpened()) openDevtools(tab);
        contents.inspectElement(record.page.x, record.page.y);
        return {};
    }
  }

  /** Remote controls use find to resolve tab IDs or throw. PDF calls hold first to arrange leasing, restoration and parking. */
  const protectedPrint = () => new WireError(wire('wireRemote.app.browserPrintFailed', {
    reason: uiLanguage() === 'ko'
      ? /* i18n-keep: Printing restricted documents is denied. */ 'SECRET_DOCUMENT: 페이지를 새로고침하거나 양식을 제출해 새 문서를 연 뒤 다시 시도하세요.'
      : 'SECRET_DOCUMENT: Reload the page or submit the form to open a new document before retrying.',
  }), undefined, 'SECRET_DOCUMENT');
  const remotePageOf = (find: (tabId: string) => T, hold: (tab: T) => Promise<void>): RemotePageApi => ({
    find: async (tabId, owner, text, options) => await remoteFind(find(tabId), owner, text, options),
    stopFind: async (tabId, owner) => { stopFinding(find(tabId), false, remoteOwner(owner)); },
    menu: async (tabId, press) => await remotePageMenu(find(tabId), press),
    pdf: async (tabId, forAi) => {
      const tab = find(tabId);
      await hold(tab);
      return forAi ? withSecretFreeOutput(tab, protectedPrint, () => pdfData(tab)) : pdfData(tab);
    },
    printSilent: async tabId => {
      const tab = find(tabId);
      await hold(tab);
      if (tab.closed || tab.suspended || tab.view.webContents.isDestroyed() || !(tab.shown || tab.remoteLease)) throw new Error(t('desktopBrowser.error.printUnavailable'));
      return withSecretFreeOutput(tab, protectedPrint, () => printNow(tab, true));
    },
  });
  /** remote-view.ts reads find invalidation and records or clears remote right-clicks here. */
  const pageRemote = { findEpoch: findEpochFor, rightPress, endPress };

  return { agentInput, dropRemoteMenu, pageShortcut, stopFinding, startFinding, foundInPage, printable, printNow, savePdfOf, openPageMenu, runPageAction, remotePageOf, pageRemote };
}
