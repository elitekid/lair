// Append Chrome extension tabs to the browser pane's tab bar with a one-word connection status at the far right.
// Mount beside the untouched Lair strip (browser-tab-strip.ts). Update only changed Chrome tabs because rebuilding the list closes its context menu.
// browser-chrome-view.ts handles display, input and streaming. Render nothing without bridge.chrome (phones). Hide Chrome on unavailable (web hosts without the capability flag).
import { BRIDGE_DEV_INSTALL_PAGE, BRIDGE_STORE_PAGE, type ChromeBridgeApi, type ChromeBridgeState, type ChromeBridgeTab } from '../shared/browser-chrome.js';
import { t } from '../shared/i18n/browser.js';
import { paintAddressValue } from './browser-address.js';
import { paintChromeAgentBar, stopAgentClocksIn } from './browser-agent-bar.js';
import { button } from './browser-buttons.js';
import { browserName } from './browser-chrome-names.js';
import { createChromeView } from './browser-chrome-view.js';
import { siteBlockKind } from './browser-site-block.js';
import { closeContextMenuIfDetached, closeContextMenuIn, openContextMenu, registerContextMenu, type MenuGroup } from './context-menu.js';
import { toast } from './modals.js';
import { node } from './util.js';

/** Extension setup page. Use development install instructions until the store listing goes live, then link to the store. */
const INSTALL_URL = BRIDGE_STORE_PAGE ?? BRIDGE_DEV_INSTALL_PAGE;
/** Delay before rechecking a missing viewed tab */
const MISS_RECHECK_MS = 1200;
const TAB_SELECTOR = '.browser-chrome-tab[data-chrome-id]';

export interface ChromeTabsDeps {
  /** Chrome bridge for this screen (bridge.chrome). Render nothing without it. */
  chrome: ChromeBridgeApi | undefined;
  /** Append Chrome tabs after this Lair tab strip. */
  strip: HTMLElement;
  /** Hide the pane body placeholder for the Lair page view while Chrome or its guide covers it. */
  stage: HTMLElement;
  address: HTMLInputElement;
  editing(): boolean;
  /** Open the setup URL in a new Lair tab */
  openUrl(url: string): void;
  /** Request a new placeholder report when the body is covered or uncovered */
  repaint(): void;
}

/** Whether Chrome or its guide covers the pane body. The panel checks this to hide the native page view. */
let covering = false;
export const chromeCovering = (): boolean => covering;

/** Mounted Chrome strip, or null if absent. */
let mounted: { apply(): void; shown(): string | null; chosen(): string | null; leave(): void } | null = null;

/** Discard pending Chrome tab display requests after this interval to prevent late switches. */
const SHOW_WAIT_MS = 10_000;
type ReloadSelection = { direct: boolean; at: number };
let pending: { id: string; reload?: ReloadSelection; timer: ReturnType<typeof setTimeout> } | null = null;

function cancelChromeShow(): void {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending = null;
}

/** Select this Chrome tab, deferring until the list renders if the strip or list is missing. The returned function cancels the pending selection. */
export function requestChromeShow(id: string, waitMs = SHOW_WAIT_MS, reload?: ReloadSelection): () => void {
  cancelChromeShow();
  const request = { id, reload, timer: setTimeout(() => { if (pending !== request) return; pending = null; if (heldId === id) heldId = null; }, waitMs) };
  pending = request;
  mounted?.apply();
  return () => { if (pending === request) cancelChromeShow(); };
}

/** ID of the tab visible in Chrome view, or null outside Chrome view. */
export const shownChromeTab = (): string | null => mounted?.shown() ?? null;
/** Selected Chrome tab, even while opening or after failure */
export const chosenChromeTab = (): string | null => mounted?.chosen() ?? null;

/** Chrome tab pinned by AI via hold (screen.browser-tab-show). Suppress automatic display of other AI-opened Chrome tabs until leaving Chrome view (including removal or opening the guide), manual selection of another tab or pending display timeout. */
let heldId: string | null = null;
export const heldChromeTab = (): string | null => heldId;
/** Pin this Chrome tab. The caller handles display via requestChromeShow. */
export function holdChromeTab(id: string): void { heldId = id; }
/** Browser disconnects already reported (tab ID, shared across Chrome strips in this window). Connected windows can switch providers, so ID alone cannot identify duplicates there. */
const canceledShown = new Set<string>();
export function releaseChromeHold(): void { heldId = null; }

/** Close Chrome view and cancel pending display to return to Lair tabs. */
export function leaveChromeView(): void {
  cancelChromeShow();
  heldId = null;
  mounted?.leave();
}

interface Row { el: HTMLElement; mark: HTMLElement; label: HTMLElement; dialog: HTMLElement; text: string; tip: string }

/** Window storage key for carrying the viewed Chrome tab across reloads such as language changes */
const RELOAD_KEY = 'lair.chromeReloadTab';
/** Discard older entries to prevent delayed switches */
const RELOAD_MAX_AGE_MS = 30_000;

function keepForReload(id: string, direct: boolean, at = Date.now()): void {
  try { window.sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ id, direct, at })); } catch { /* Storage blocked */ }
}

/** Read the pre-reload Chrome tab and remaining wait until RELOAD_MAX_AGE_MS from storage time. Remove on first read. */
function takeReloadTab(): { id: string; direct: boolean; left: number; at: number } | null {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(RELOAD_KEY);
    const saved = JSON.parse(raw) as { id?: unknown; direct?: unknown; at?: unknown };
    const left = typeof saved.at === 'number' ? RELOAD_MAX_AGE_MS - (Date.now() - saved.at) : 0;
    return typeof saved.id === 'string' && typeof saved.at === 'number' && left > 0
      ? { id: saved.id, direct: saved.direct === true, left, at: saved.at } : null;
  } catch { return null; }
}

/** Mount the Chrome strip and return cleanup. Mount nothing without a bridge. */
/** Query extension state once when the strip and automatic display read the same change. Share only reads started in the same tick so later changes never get earlier results. */
const sameTick = new WeakMap<ChromeBridgeApi, Promise<ChromeBridgeState>>();
export function sharedChromeState(chrome: ChromeBridgeApi): Promise<ChromeBridgeState> {
  const running = sameTick.get(chrome);
  if (running) return running;
  const next = chrome.state();
  sameTick.set(chrome, next);
  queueMicrotask(() => { if (sameTick.get(chrome) === next) sameTick.delete(chrome); });
  return next;
}

export function mountChromeTabs(deps: ChromeTabsDeps): () => void {
  const { chrome, strip, stage } = deps;
  if (!chrome || !strip.parentElement) return () => undefined;

  // Keep both strips on one row so Chrome survives when an empty Lair strip hides
  const line = node('div', 'browser-tab-line');
  strip.replaceWith(line);
  const area = node('div', 'browser-chrome-tabs');
  area.hidden = true;
  const list = node('div', 'browser-chrome-list');
  list.setAttribute('role', 'tablist');
  const status = node('button', 'browser-chrome-status');
  status.type = 'button';
  area.append(list, status);
  line.append(strip, area);

  // Chrome activation events cannot distinguish popup reactivation from manual switching. Prefer explicit Lair selections.
  let directlySelectedId: string | null = null;
  let click: { id: string; at: number } | null = null;
  /** Openers of followed popups, for extensions that do not report them. */
  const openers = new Map<string, string>();
  const view = createChromeView(chrome, id => {
    if (directlySelectedId !== null || view.current() === id) return;
    view.show(id, false);
    cover();
  }, id => { click = id ? { id, at: Date.now() } : null; });
  const agent = node('div', 'browser-agent');
  agent.hidden = true;
  view.el.prepend(agent);
  const guide = node('div', 'browser-chrome-guide');
  guide.hidden = true;
  stage.after(view.el, guide);
  /** Panel root. CSS hides the Lair-only toolbar and notice while covered. */
  const panel = stage.parentElement;
  // Only use the read-only address bar when built-in tabs exist and their toolbar is hidden.
  const origin = node('span', 'browser-chrome-origin');
  origin.hidden = true;
  deps.address.closest('.browser-address-wrap')?.before(origin);
  const location = node('div', 'browser-chrome-location');
  const source = node('span', 'browser-chrome-origin');
  const addressText = node('span', 'browser-chrome-url');
  location.append(source, addressText);
  location.hidden = true;
  stage.before(location);

  let disposed = false;
  let state: ChromeBridgeState | null = null;
  let guideOpen = false;
  /** Guide opened manually from the menu while connected. Keep it open on connection confirmation. */
  let guideAsked = false;
  /** Last rendered status button type and connection list. Close the open connections menu on changes. */
  /** Content signature of the open connections menu, empty when closed. */
  let statusSignature = '';
  let sequence = 0;
  /** Request ID of the displayed response */
  let applied = 0;
  /** Consecutive misses for the viewed tab and recheck timer */
  let missed = 0;
  let missTimer: ReturnType<typeof setTimeout> | undefined;
  const rows = new Map<string, Row>();

  // Setup guide
  const title = node('p', 'browser-empty-title', t('browser.chrome.guideTitle'));
  const steps = node('ol', 'browser-chrome-steps');
  const step1 = node('li', '', t('browser.chrome.guideStep1'));
  const step2 = node('li', '', t('browser.chrome.guideStep2'));
  steps.append(step1, step2);
  const install = button(t('browser.chrome.openInstall'), 'btn');
  const recheck = button(t('browser.chrome.recheck'), 'btn');
  const actions = node('div', 'browser-chrome-guide-actions');
  actions.append(install, recheck);
  guide.append(title, steps, actions);
  // Close the guide when opening setup so it does not cover the new page
  install.addEventListener('click', () => {
    deps.openUrl(INSTALL_URL);
    if (guideOpen) { guideOpen = false; cover(); }
  });
  recheck.addEventListener('click', () => { guideAsked = false; void load(); });

  /** Match guide text to the status code (reconnection help for app_only) */
  function paintGuide(next: ChromeBridgeState): void {
    const reconnect = next.status === 'app_only' && !next.updateNeeded;
    const texts = reconnect
      ? [t('browser.chrome.reconnectTitle'), t('browser.chrome.reconnectStep1'), t('browser.chrome.reconnectStep2')]
      : [t('browser.chrome.guideTitle'), t('browser.chrome.guideStep1'), t('browser.chrome.guideStep2')];
    if (title.textContent !== texts[0]) title.textContent = texts[0]!;
    if (step1.textContent !== texts[1]) step1.textContent = texts[1]!;
    if (step2.textContent !== texts[2]) step2.textContent = texts[2]!;
    install.hidden = reconnect;
  }

  /** Update only the body and indicators affected by overlay changes */
  function cover(): void {
    const next = guideOpen || view.current() !== null;
    guide.hidden = !guideOpen;
    // Show the same card as Lair tabs if AI encountered a block or login on the viewed tab. Redraw only on kind changes.
    const shown = view.current();
    const tab = shown ? state?.tabs.find(item => item.id === shown) : undefined;
    // The address field remains without Lair tabs. Chrome switches and navigation arrive independently of panel paint.
    const { address } = deps;
    const url = tab?.url ?? '';
    if ((address.dataset.chromeUrl ?? '') !== url) {
      if (url) address.dataset.chromeUrl = url;
      else delete address.dataset.chromeUrl;
      if (strip.hidden && !deps.editing()) paintAddressValue(address, url);
    }
    const browser = tab ? browserName(tab.id.split(':')[1]!, tab.browser) : '';
    const identity = tab && state?.computerName ? t('browser.chrome.origin', { browser, computer: state.computerName }) : browser;
    if (origin.textContent !== identity) {
      origin.textContent = source.textContent = identity;
      origin.title = source.title = identity;
      origin.hidden = location.hidden = !identity;
    }
    if (addressText.textContent !== url) addressText.title = addressText.textContent = url;
    paintChromeAgentBar(agent, tab, false, cover);
    view.setAccess(siteBlockKind(tab), tab, browser, state?.viewOnly, agent.classList.contains('is-live'));
    line.classList.toggle('is-chrome-view', view.current() !== null);
    for (const [id, row] of rows) {
      const active = id === view.current();
      if (row.el.classList.contains('active') !== active) {
        row.el.classList.toggle('active', active);
        row.el.firstElementChild?.setAttribute('aria-selected', String(active));
      }
    }
    if (next === covering && stage.classList.contains('is-chrome-covered') === next) return;
    covering = next;
    stage.classList.toggle('is-chrome-covered', next);
    panel?.classList.toggle('is-chrome-covered', next);
    deps.repaint();
  }

  /** Close Chrome view and guide to return to Lair tabs */
  function leave(): void {
    heldId = null;
    directlySelectedId = null;
    click = null;
    openers.clear();
    missed = 0;
    if (missTimer) clearTimeout(missTimer);
    missTimer = undefined;
    if (view.current() === null && !guideOpen) return;
    view.stop();
    guideOpen = false;
    cover();
  }

  function select(id: string): void {
    if (heldId !== id) heldId = null;
    cancelChromeShow();
    guideOpen = false;
    directlySelectedId = id;
    click = null;
    view.show(id);
    const tab = state?.tabs.find(item => item.id === id);
    if (tab?.dialog) view.releaseDialog(tab);
    cover();
  }

  /** Select a listed pending tab without raising it in Chrome because this was not a user click. Skip selection while state is empty awaiting a fresh list. */
  function takePending(): boolean {
    if (!pending || !state || !rows.has(pending.id) || state.status === 'unavailable') return false;
    const { id, reload } = pending;
    cancelChromeShow();
    guideOpen = false;
    missed = 0;
    // Restore the original selection mode from the pending request even if the panel was rebuilt before extension reconnection.
    if (reload) directlySelectedId = reload.direct ? id : null;
    else if (directlySelectedId !== id) directlySelectedId = null;
    // show() leaves a viewed tab alone and reopens failed or ended tabs
    view.show(id, false);
    return true;
  }

  const handle = {
    apply: (): void => { if (takePending()) cover(); else void load(); },
    shown: (): string | null => view.shown(),
    chosen: (): string | null => view.current(),
    leave,
  };
  mounted = handle;

  // Clicking a Lair tab or new tab button exits Chrome view. Remove the listener in dispose.
  const onStrip = (): void => { cancelChromeShow(); leave(); };
  strip.addEventListener('click', onStrip, true);
  // With zero Lair tabs the address bar remains over the overlay. Exit Chrome when Enter or a suggestion opens a new Lair tab so it appears immediately.
  const bar = panel?.querySelector<HTMLElement>(':scope > .browser-toolbar') ?? null;
  const onBar = (event: Event): void => {
    if (!covering) return;
    const opens = event instanceof KeyboardEvent ? event.key === 'Enter' && !event.isComposing && event.target instanceof HTMLInputElement : event.target instanceof Element && event.target.closest('.browser-suggest') !== null;
    if (opens) onStrip();
  };
  // Close the view after the address field reads the raw submission.
  bar?.addEventListener('keydown', onBar);
  bar?.addEventListener('click', onBar, true);

  // Chrome strip (update changed tabs only)
  const nameOf = (tab: ChromeBridgeTab): string => tab.title || tab.url || t('browser.chrome.untitled');

  function createRow(tab: ChromeBridgeTab): Row {
    const item = node('div', 'browser-tab browser-chrome-tab');
    item.dataset.chromeId = tab.id;
    const name = node('button', 'browser-tab-name');
    name.type = 'button';
    name.setAttribute('role', 'tab');
    name.setAttribute('aria-selected', 'false');
    const mark = node('span', 'browser-chrome-mark');
    const label = node('span', 'browser-tab-label');
    name.append(mark, label);
    const dialog = node('span', 'browser-tab-handoff browser-tab-dialog', t('browser.panel.dialogBadge'));
    dialog.title = t('browser.panel.dialogTitle');
    dialog.hidden = true;
    item.append(name, dialog);
    // Attach handlers once per row using its immutable tab ID
    name.addEventListener('click', () => select(tab.id));
    return { el: item, mark, label, dialog, text: '', tip: '' };
  }

  function patchRow(row: Row, tab: ChromeBridgeTab): void {
    const name = browserName(tab.id.split(':')[1]!, tab.browser);
    if (row.mark.textContent !== name) row.mark.textContent = name;
    if (row.dialog.hidden !== !tab.dialog) row.dialog.hidden = !tab.dialog;
    const text = nameOf(tab);
    if (row.text !== text) { row.text = text; row.label.textContent = text; }
    const tip = [state?.computerName, text, tab.url].filter(Boolean).join('\n');
    if (row.tip !== tip) { row.tip = tip; (row.el.firstElementChild as HTMLElement).title = tip; }
    // Keep the disconnect action on the row so the menu provider avoids scanning the list
    if ((row.el.dataset.chromeDrop ?? '') !== (tab.drop ?? '')) { if (tab.drop) row.el.dataset.chromeDrop = tab.drop; else delete row.el.dataset.chromeDrop; }
  }

  function paintTabs(tabs: ChromeBridgeTab[]): void {
    const live = new Set<string>();
    let removed = false;
    let ref: ChildNode | null = list.firstChild;
    for (const tab of tabs) {
      live.add(tab.id);
      let row = rows.get(tab.id);
      if (!row) { row = createRow(tab); rows.set(tab.id, row); }
      patchRow(row, tab);
      // Move only misplaced tabs
      if (row.el === ref) ref = ref.nextSibling;
      else list.insertBefore(row.el, ref);
    }
    for (const [id, row] of rows) if (!live.has(id)) { row.el.remove(); rows.delete(id); removed = true; }
    if (removed) closeContextMenuIfDetached(TAB_SELECTOR);
  }

  /** With connected browsers the status button opens the connections menu, including any extension update notices. */
  const isLinked = (next: ChromeBridgeState): boolean => next.status === 'connected';

  function paintStatus(next: ChromeBridgeState): void {
    const linked = isLinked(next);
    const outdated = linked && next.browsers.some(item => item.outdated);
    const kind = outdated ? 'update' : linked ? 'connected' : next.updateNeeded ? 'update' : next.status === 'extension_missing' ? 'missing' : 'offline';
    const count = next.browsers.length;
    const text = linked && !outdated && count >= 2
      ? t('browser.chrome.status.connectedCount', { n: count })
      : t(`browser.chrome.status.${kind}` as 'browser.chrome.status.connected');
    if (status.textContent !== text) status.textContent = text;
    status.className = `browser-chrome-status is-${kind}`;
    const tip = outdated ? t('browser.chrome.outdatedTip') : linked ? t('browser.chrome.statusTipList') : t('browser.chrome.statusTipGuide');
    if (status.title !== tip) status.title = tip;
    if (linked !== status.hasAttribute('aria-haspopup')) {
      if (linked) status.setAttribute('aria-haspopup', 'menu');
      else status.removeAttribute('aria-haspopup');
    }
    // Close an open menu if its contents changed. Compare only while open because every tab event triggers rendering.
    if (!statusSignature) return;
    if (statusSignature !== menuSignature(next)) closeContextMenuIn(status);
  }

  const menuSignature = (next: ChromeBridgeState): string =>
    [isLinked(next), next.updateNeeded ?? '', ...next.browsers.map(item => `${item.browserId}:${item.name}:${item.outdated ?? ''}`).sort()].join('|');

  /** Open the guide. asked indicates a manual menu action while connected. */
  function openGuide(asked: boolean): void {
    cancelChromeShow();
    directlySelectedId = null;
    heldId = null;
    view.stop();
    guideOpen = true;
    guideAsked = asked;
    cover();
  }

  /** Connected browsers menu. Disable noninteractive rows including extension version warnings. End with the guide action. */
  function openBrowserMenu(next: ChromeBridgeState): void {
    const browsers: MenuGroup = next.browsers.map(item => ({
      label: browserName(item.browserId, item.name),
      shortcut: t(item.outdated ? 'browser.chrome.status.update' : 'browser.chrome.status.connected'),
      tone: item.outdated ? 'var(--warn)' : 'var(--success)',
      disabled: t(item.outdated ? 'browser.chrome.outdatedTip' : 'browser.chrome.browserRowTip'),
    }));
    const update: MenuGroup = next.updateNeeded ? [{ label: t('browser.chrome.status.update'), tone: 'var(--warn)', disabled: t('browser.chrome.updateRowTip') }] : [];
    const opened = openContextMenu([browsers, [...update, { label: t('browser.chrome.openGuide'), run: () => openGuide(true) }]], status, {
      label: t('browser.chrome.statusTipList'),
      onClose: () => {
        statusSignature = '';
        status.setAttribute('aria-expanded', 'false');
      },
    });
    if (!opened) return;
    statusSignature = menuSignature(next);
    status.setAttribute('aria-expanded', 'true');
  }

  function paint(): void {
    if (!state) return;
    // Hide the strip and close Chrome view and guide when unavailable here (web host omits the capability flag)
    if (state.status === 'unavailable') {
      paintTabs(state.tabs);
      closeContextMenuIn(status);
      area.hidden = true;
      leave();
      return;
    }
    paintStatus(state);
    paintGuide(state);
    area.hidden = false;
    paintTabs(state.tabs);
    takePending();
    // Close the guide on confirmed connection. Keep manually opened guides until disconnect and reconnection.
    if (!isLinked(state)) guideAsked = false;
    else if (guideOpen && !guideAsked) guideOpen = false;
    // Close a missing viewed tab immediately if disconnected. While connected require two consecutive misses to tolerate temporary lookup failures.
    const shown = view.current();
    if (shown !== null && !rows.has(shown)) {
      missed += 1;
      if (state.status !== 'connected' || missed >= 2) { leave(); return; }
      if (missTimer) clearTimeout(missTimer);
      missTimer = setTimeout(() => { missTimer = undefined; void load(); }, MISS_RECHECK_MS);
    } else {
      missed = 0;
    }
    cover();
  }

  /** Switch to a popup the user opened or reopened from the viewed tab, and back to its opener when it closes. Keep other selections. */
  function followPopup(next: ChromeBridgeState, shown: string): void {
    const before = new Map(state?.tabs.map(tab => [tab.id, tab]));
    const parent = before.get(shown);
    const to = (id: string): void => {
      click = null;
      directlySelectedId = id;
      view.show(id, false);
    };
    if (!next.tabs.some(tab => tab.id === shown)) {
      const openerId = parent?.openerId ?? openers.get(shown);
      openers.delete(shown);
      if (openerId && next.tabs.some(tab => tab.id === openerId)) to(openerId);
      return;
    }
    if (!parent) return;
    const reopened = next.tabs.find(tab => tab.openerId === shown && (tab.raised ?? 0) > (before.get(tab.id)?.raised ?? 0));
    if (reopened) { to(reopened.id); return; }
    if (click?.id !== shown || Date.now() - click.at >= 2500) return;
    const browserId = shown.split(':')[1];
    const sameOwner = (tab: ChromeBridgeTab) => Boolean(parent.agentSessionId) && tab.id.split(':')[1] === browserId
      && tab.agentSessionId === parent.agentSessionId && tab.agentProjectHash === parent.agentProjectHash;
    // If the extension lacks opener IDs, switch automatically only with one possible parent in the conversation.
    const onlyParent = !state?.tabs.some(tab => tab.id !== shown && sameOwner(tab));
    // The opener ID can arrive after the tab itself.
    const candidates = next.tabs.filter(tab => !tab.agentSeq && (tab.openerId
      ? tab.openerId === shown && !before.get(tab.id)?.openerId
      : !before.has(tab.id) && onlyParent && sameOwner(tab) && Boolean(tab.transferred) === Boolean(parent.transferred)));
    if (candidates.length !== 1) return;
    openers.set(candidates[0]!.id, shown);
    to(candidates[0]!.id);
  }

  // Do not let stale responses undo actions taken while awaiting the list.
  const updates = new Map<string, ChromeBridgeTab['activity']>();
  async function load(): Promise<void> {
    const mine = ++sequence;
    let next: ChromeBridgeState;
    try { next = await sharedChromeState(chrome!); } catch {
      if (mine === sequence) { applied = mine; updates.clear(); }
      return;
    }
    // Discard only if a newer response was applied, even if a newer request has already started.
    if (disposed || mine < applied) return;
    applied = mine;
    if (updates.size) {
      for (const tab of next.tabs) if (updates.has(tab.id)) tab.activity = updates.get(tab.id);
      if (mine === sequence) updates.clear();
    }
    const shown = view.current();
    if (!pending && shown) followPopup(next, shown);
    state = next;
    noteCanceled(next);
    paint();
    if (view.current() !== shown) rows.get(view.current() ?? '')?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** Report each user disconnect in the browser once across panes and redraws in this window. Include disconnects within the last minute on first read. */
  function noteCanceled(next: ChromeBridgeState): void {
    const fresh = (next.canceled ?? []).filter(item => !canceledShown.has(`${item.id}:${item.seq}`));
    if (!fresh.length) return;
    for (const item of fresh) canceledShown.add(`${item.id}:${item.seq}`);
    while (canceledShown.size > 32) canceledShown.delete(canceledShown.values().next().value!);
    toast(t('browser.chrome.canceledByUser', { name: fresh.at(-1)!.title || t('browser.chrome.untitled') }), 6000, undefined, undefined, undefined, list.ownerDocument);
  }

  // Status text opens the browser list when connected and toggles the guide otherwise
  status.addEventListener('click', () => {
    if (!state) { void load(); return; }
    if (isLinked(state)) { openBrowserMenu(state); return; }
    if (guideOpen) { cancelChromeShow(); leave(); return; }
    openGuide(false);
  });

  // Register one context menu for the strip using only existing on-screen actions
  // Offer Show Chrome window only if the bridge can open it (on web it resides on the browser pane host).
  // Read on every menu open because connected windows change providers after the handshake.
  const unregister = registerContextMenu({
    selector: TAB_SELECTOR,
    longPress: true,
    build: (item): MenuGroup[] | null => {
      const { chromeId: id, chromeDrop: drop } = (item as HTMLElement).dataset;
      if (!id) return null;
      const items: MenuGroup = [{ label: t('browser.chrome.menuView'), icon: 'globe', run: () => select(id) }];
      if (chrome.canShowWindow !== false) items.push({ label: t('browser.chrome.showWindow'), icon: 'monitor', run: () => { if (chrome.canShowWindow !== false) void chrome.showWindow(id); } });
      if (chrome.canDisconnect === false || (drop !== 'detach' && drop !== 'close')) return [items];
      // Use desktop tab.drop semantics. Detach attached tabs without closing them and close tabs opened by Lair.
      const failed = (): void => { toast(t('browser.chrome.disconnectFailed'), undefined, undefined, undefined, undefined, list.ownerDocument); };
      const run = (): void => { void chrome.disconnect(id, drop).then(result => { if (!result.ok) failed(); }, failed); };
      const detach = drop === 'detach';
      return [items, [{ label: t(detach ? 'browser.chrome.disconnect' : 'browser.chrome.closeTab'), icon: detach ? 'x-circle' : 'x', run }]];
    },
  });

  const stopChanged = chrome.onChanged(change => {
    if (!change) { void load(); return; }
    if (sequence > applied) updates.set(change.id, change.activity);
    const tab = state?.tabs.find(item => item.id === change.id);
    if (!tab) return;
    tab.activity = change.activity;
    if (view.current() !== tab.id) return;
    paintChromeAgentBar(agent, tab, true, cover);
    // A dialog held back by AI work shows when that work ends.
    if (tab.dialog) cover();
  });
  // Reload loses in-memory selection. Save on unload and reselect on render.
  // Wait up to 30 seconds from saving for late extension reconnection. The pending request starts the first read, so skip a separate read.
  const reloaded = takeReloadTab();
  /** Tab viewed on entering bfcache. Reopen on return. */
  let parked: string | null = null;
  const onPageHide = (event: PageTransitionEvent): void => {
    const chosen = view.current();
    parked = event.persisted ? chosen : null;
    if (chosen) keepForReload(chosen, chosen === directlySelectedId);
    // If reloading during restoration, save the same tab with its original timestamp
    else if (pending?.reload) keepForReload(pending.id, pending.reload.direct, pending.reload.at);
    // Stop the viewed stream. The host Chrome receiver for a connected window outlives this document and would overlap the restored view.
    view.stop();
  };
  const onPageShow = (event: PageTransitionEvent): void => {
    if (!event.persisted || !parked) return;
    const id = parked;
    parked = null;
    // Clear reload data since the same document returned
    takeReloadTab();
    // The extension may have reconnected in bfcache. Clear stale tabs and queue selection until a fresh list renders, retrying on the next change if reading fails.
    // Cancel if the user selects another tab or returns to Lair in the meantime.
    state = null;
    requestChromeShow(id, SHOW_WAIT_MS, { direct: directlySelectedId === id, at: Date.now() });
  };
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  if (reloaded) requestChromeShow(reloaded.id, reloaded.left, reloaded);
  else void load();

  return () => {
    disposed = true;
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    // Keep the pin across redraws while its display request is pending for the new strip. Timeout releases the pin if the request expires.
    if (mounted === handle) { mounted = null; if (pending?.id !== heldId) heldId = null; }
    if (missTimer) clearTimeout(missTimer);
    missTimer = undefined;
    stopChanged();
    unregister();
    closeContextMenuIn(status);
    strip.removeEventListener('click', onStrip, true);
    bar?.removeEventListener('keydown', onBar);
    bar?.removeEventListener('click', onBar, true);
    stopAgentClocksIn(agent);
    view.dispose();
    view.el.remove();
    guide.remove();
    origin.remove();
    location.remove();
    stage.classList.remove('is-chrome-covered');
    panel?.classList.remove('is-chrome-covered');
    covering = false;
    line.replaceWith(strip);
    rows.clear();
  };
}
