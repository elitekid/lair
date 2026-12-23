// Rows below tabs for dialogs, certificates, blocked navigation, tunnels, notices, handoffs, downloads and cleanup, extracted from browser-panel.ts.
// paintLineRows tracks signatures by type so download updates rebuild only changed rows and preserve dialog input.
// Build individual rows and track pending handbacks in answering.
// Access panel notices, signatures and repainting only through callbacks supplied once via setLineRowsDeps.
import type { PreviewTab } from '../shared/contracts.js';
import { hostTabId, localUrl, previewBridge, relayFor } from './browser-bridge.js';
import { googleSiteBlockKind, siteBlockKind, siteBlockRow, type GoogleSiteBlockKind, type SiteBlockActions } from './browser-site-block.js';
import { giveBackCountdown, setGiveBackTabs } from './browser-give-back.js';
import type { BrowserLibrary } from './browser-library.js';
import { closeContextMenuIn, type MenuGroup, type MenuItem } from './context-menu.js';
import { messageOf, node } from './util.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as panelsContextText } from '../shared/i18n/context-menu-panels.js';
import { chatRefDisplay } from './chat-ref-display.js';

/** Panel access and actions use lazy callbacks to read current values. */
export interface LineRowsDeps {
  /** Update the panel's localNotice. */
  setNotice: (text: string) => void;
  /** Clear linesSignature so the next paintLines rebuilds rows. */
  invalidateLines: () => void;
  paint: () => void;
  paintLines: (tab: PreviewTab | undefined) => void;
  button: (label: string, className?: string) => HTMLButtonElement;
  /** Return the panel vault sheet only if a downloads button is supported. Missing panels or list support yield undefined. */
  libraryHandle: () => BrowserLibrary | undefined;
  refused: (tab: PreviewTab) => boolean;
  relayTab: (tab: PreviewTab | undefined) => boolean;
  relayBlock: (tab?: PreviewTab) => string;
  toast: (message: string, duration?: number) => void;
  tunnelTab: (tab: PreviewTab | undefined) => boolean;
  /** Look up current tab data by ID for the countdown. */
  findTab: (tabId: string) => PreviewTab | undefined;
}

let rowDeps: LineRowsDeps | null = null;

export function setLineRowsDeps(deps: LineRowsDeps): void {
  rowDeps = deps;
  // Conversation history omits the host: prefix used in a connected computer window.
  setGiveBackTabs(id => deps.findTab(id) ?? deps.findTab(hostTabId(id)));
}

function rows(): LineRowsDeps {
  if (!rowDeps) throw new Error('line rows deps not set');
  return rowDeps;
}

const setNotice = (text: string) => rows().setNotice(text);
const invalidateLines = () => rows().invalidateLines();
const paint = () => rows().paint();
const paintLines = (tab: PreviewTab | undefined) => rows().paintLines(tab);
const button = (label: string, className?: string) => rows().button(label, className);
const refused = (tab: PreviewTab) => rows().refused(tab);
const relayTab = (tab: PreviewTab | undefined) => rows().relayTab(tab);
const relayBlock = (tab?: PreviewTab) => rows().relayBlock(tab);
const toast = (message: string, duration?: number) => rows().toast(message, duration);
const bridge = () => previewBridge()!;

/** Tab IDs awaiting handback completion. Disable buttons until settled. */
const answering = new Set<string>();

/** Row signatures check whether handback is pending for this tab. */
function handoffAnswering(tabId: string): boolean {
  return answering.has(tabId);
}

/**
 * Use relay takeover for remote tabs in web or connected windows and bridge takeover for local tabs.
 * Return undefined on unsupported older or web clients to hide buttons and menu items.
 */
export function takeoverAction(tab: PreviewTab): ((tabId: string, on: boolean) => Promise<void>) | undefined {
  const relay = relayFor(tab.id);
  if (relay) return relay.takeover?.bind(relay);
  if (relayTab(tab) || rows().tunnelTab(tab)) return undefined;
  const lair = bridge();
  return lair.takeover?.bind(lair);
}

/** Take over (on) or hand back (off). Report failures like toolbar stop failures. */
export async function setTabTakeover(tab: PreviewTab, on: boolean) {
  const run = takeoverAction(tab);
  if (!run || refused(tab)) return;
  try { await run(tab.id, on); } catch (reason) { toast(t(on ? 'browser.panel.takeoverFailed' : 'browser.panel.giveBackFailed', { reason: messageOf(reason) }), 4000); }
}

/** Return control via the toolbar's setTabTakeover path, which reports failures. */
async function giveBack(tab: PreviewTab) {
  // Older hosts wait for approval included in tab data. Answer it as before when present.
  const old = tab.handoff?.approval;
  const run = old ? async () => {
    await window.lair.request({ kind: 'respond-approval', sessionId: tab.handoff!.sessionId, turnId: old.turnId, attemptId: old.attemptId, approvalId: old.id, decision: 'accept' });
  } : (takeoverAction(tab) ? () => setTabTakeover(tab, false) : undefined);
  if (!run || answering.has(tab.id) || rows().refused(tab)) return;
  answering.add(tab.id); paintLines(tab);
  try { await run(); } catch (reason) { if (!old) throw reason; setNotice(messageOf(reason)); } finally { answering.delete(tab.id); invalidateLines(); paint(); }
}

/** Single row above a tab handed to the user by the agent, with only a handback button. */
export function handoffRow(tab: PreviewTab, handoff: NonNullable<PreviewTab['handoff']>): HTMLElement {
  const row = node('div', 'browser-line browser-handoff');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('browser.panel.handoffRow'));
  const reason = chatRefDisplay(handoff.reason);
  const text = node('span', 'browser-line-text', t('browser.panel.handoffTitle', { reason }));
  text.title = reason;
  row.append(text, giveBackCountdown(tab.id));
  const busy = answering.has(tab.id);
  const action = button(t(busy ? 'browser.wait.returning' : 'browser.wait.return'), 'lair-handoff-open primary');
  action.title = t('browser.wait.panelReturnTitle');
  action.disabled = busy || !(tab.handoff?.approval || (takeoverAction(tab) ? () => setTabTakeover(tab, false) : undefined));
  action.addEventListener('click', () => { if (!action.disabled) void giveBack(tab); });
  row.append(action);
  return row;
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return t('browser.panel.bytes', { n: bytes });
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB`;
}

/** Notice-style download row below tabs. Omit buttons on older desktops lacking downloadCancel or downloadShow. */
export function downloadRow(tab: PreviewTab, download: NonNullable<PreviewTab['download']>): HTMLElement {
  const { name, received, total, state } = download;
  const who = download.agent ? 'agent' : 'user';
  const label = state === 'progress' && download.halted ? t(`browser.panel.download.${download.halted}`, { name })
    : state === 'progress' ? t(`browser.panel.download.progress.${who}`, { name, size: `${sizeText(received)}${total ? `/${sizeText(total)}` : ''}` })
    : state === 'done' ? t(`browser.panel.download.done.${who}`, { name, size: sizeText(total ?? received) })
    : state === 'limit' ? t('browser.panel.download.limit', { name })
    : state === 'failed' ? t(`browser.panel.download.failed.${who}`, { name }) : t(`browser.panel.download.cancelled.${who}`, { name });
  const row = node('div', 'browser-line browser-notice browser-download');
  const text = node('span', 'browser-line-text', label);
  text.title = download.path || name;
  row.append(text);
  const fail = (reason: unknown) => { setNotice(messageOf(reason)); paint(); };
  // Only user downloads appear here. Append the list button after the existing stop and show buttons.
  const listButton = (): void => {
    if (download.agent) return;
    const library = rows().libraryHandle();
    if (!library) return;
    const list = button(t('browser.library.listButton'));
    list.title = t('browser.library.listButtonHint');
    list.addEventListener('click', () => { library.open(list); });
    row.append(list);
  };
  if (state === 'progress' && typeof window.lair.browser?.downloadCancel === 'function') {
    const stop = button(t('browser.panel.downloadStop'));
    stop.addEventListener('click', () => { if (refused(tab)) return; void bridge().downloadCancel(tab.id).catch(fail); });
    row.append(stop);
  } else if (state === 'done' && !relayTab(tab) && typeof window.lair.browser?.downloadShow === 'function') {
    const show = button(t('browser.panel.downloadShow'));
    show.addEventListener('click', () => { void bridge().downloadShow(tab.id).catch(fail); });
    row.append(show);
  } else if (state === 'done' && relayTab(tab)) {
    // Fetch the connected computer's file via browser download on web or into Downloads in connected desktop windows.
    const fetch = button(t('browser.remote.fetchDownload'));
    const block = relayBlock(tab);
    fetch.title = block || t('browser.remote.fetchDownloadHint');
    fetch.disabled = Boolean(block);
    fetch.addEventListener('click', () => {
      if (fetch.disabled) return;
      fetch.disabled = true;
      void relayFor(tab.id)?.fetchDownload(tab.id, download.id).then(got => {
        toast(got.path ? t('browser.remote.fetchSaved', { name: got.name }) : t('browser.remote.fetchStarted', { name: got.name }), 4000);
      }, fail).finally(() => { fetch.disabled = Boolean(relayBlock(tab)); });
    });
    row.append(fetch);
  }
  listButton();
  return row;
}

/**
 * PreviewTab.blocked warns below tabs when AI tries navigating to an unauthorized external origin.
 * Show both allow actions only with canAllow and bridge allowBlockedOrigin, and close only with dismissBlocked. Desktop handles authorization.
 */
function blockedRow(tab: PreviewTab, blocked: NonNullable<PreviewTab['blocked']>): HTMLElement {
  const row = node('div', 'browser-line is-warn browser-blocked');
  row.setAttribute('role', 'group');
  const isFile = blocked.file !== undefined;
  const text = node('span', 'browser-line-text', isFile
    ? t(blocked.file === 'popup' ? 'browser.panel.blockedFilePopup' : 'browser.panel.blockedFileOutside')
    : t('browser.panel.blockedLine', { origin: blocked.origin }));
  // Blocked file URLs have no origin, so omit the badge and tooltip.
  if (!isFile) {
    row.dataset.blockedOrigin = blocked.origin;
    text.title = blocked.origin;
  }
  const actions = node('div', 'browser-line-actions');
  const lair = bridge();
  const add = (label: string, run: () => unknown) => {
    const action = button(label);
    action.addEventListener('click', () => {
      if (action.disabled || refused(tab)) return;
      action.disabled = true;
      void Promise.resolve().then(run).catch(reason => { action.disabled = false; setNotice(messageOf(reason)); paint(); });
    });
    actions.append(action);
  };
  if (blocked.canAllow && typeof lair.allowBlockedOrigin === 'function') {
    add(t('browser.panel.blockedAllowOnce'), () => lair.allowBlockedOrigin!(tab.id, blocked.id, 'once'));
    add(t('browser.panel.blockedAllowProject'), () => lair.allowBlockedOrigin!(tab.id, blocked.id, 'project'));
  }
  const takeover = tab.takeover ? undefined : (takeoverAction(tab) ? () => { void setTabTakeover(tab, true); } : undefined);
  if (takeover && !isFile) add(t('browser.panel.blockedTakeover'), takeover);
  if (typeof lair.dismissBlocked === 'function') add(t('browser.panel.blockedDismiss'), () => lair.dismissBlocked!(tab.id, blocked.id));
  row.append(text);
  if (actions.childElementCount) row.append(actions);
  return row;
}

/** The site block card in browser-site-block.ts reuses takeover for manual control and openExternal for the default browser. */
function siteBlockActions(tab: PreviewTab): SiteBlockActions {
  const remote = relayTab(tab);
  const fail = (reason: unknown) => toast(t('browser.panel.openFailed', { reason: messageOf(reason) }), 5000);
  const open = () => { void bridge().openExternal(tab.id).catch(fail); };
  return {
    button,
    takeover: tab.takeover || !takeoverAction(tab) ? undefined : () => { void setTabTakeover(tab, true); },
    external: !remote || !localUrl(tab.url) ? { label: t(remote ? 'browser.remote.menuExternal' : 'browser.panel.menuExternal'), run: open } : undefined,
  };
}

function googleSiteBlockActions(kind: GoogleSiteBlockKind): SiteBlockActions {
  if (kind === 'googleOAuth' || typeof window.lair.terminal?.openLink !== 'function') return { button };

  const url = kind === 'googleSignup' ? 'https://accounts.google.com/signup' : 'https://accounts.google.com/ServiceLogin';
  const open = () => {
    void window.lair.terminal.openLink(url).catch((reason: unknown) => {
      toast(t('browser.panel.openFailed', { reason: messageOf(reason) }), 5000);
    });
  };
  return { button, external: { label: t('browser.panel.menuExternal'), run: open } };
}

/** Per-type signatures preserve the same dialog's prompt input, value and focus. */
function dialogRow(tab: PreviewTab, dialog: NonNullable<PreviewTab['dialog']>): HTMLElement {
  const { type, message, defaultPrompt } = dialog;
  const row = node('div', 'browser-line browser-dialog');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('browser.panel.dialogAria'));
  row.append(node('span', 'browser-line-kind', t(`browser.panel.dialog.${type}`)), node('span', 'browser-line-text', message));
  let field: HTMLInputElement | null = null;
  if (type === 'prompt') {
    field = node('input', 'browser-line-input');
    field.type = 'text';
    field.value = defaultPrompt ?? '';
    row.append(field);
  }
  const answer = (accept: boolean) => { if (refused(tab)) return; void bridge().answerDialog(tab.id, accept, accept && field ? field.value : undefined).catch(reason => { setNotice(messageOf(reason)); paint(); }); };
  const ok = button(commonText('common.confirm'), 'lair-handoff-open primary');
  ok.addEventListener('click', () => answer(true));
  row.append(ok);
  if (type !== 'alert') {
    const cancel = button(commonText('common.cancel'));
    cancel.addEventListener('click', () => answer(false));
    row.append(cancel);
  }
  return row;
}

/** Certificate error row for deciding whether to proceed. */
function certificateRow(tab: PreviewTab, certificate: NonNullable<PreviewTab['certificate']>): HTMLElement {
  const row = node('div', 'browser-line is-warn');
  const text = node('span', 'browser-line-text', t('browser.panel.certUntrusted'));
  text.title = `${certificate.url}\n${certificate.error}`;
  const go = button(t('browser.panel.certContinue'));
  go.addEventListener('click', () => { if (refused(tab)) return; void bridge().continueCertificate(tab.id).catch(reason => { setNotice(messageOf(reason)); paint(); }); });
  row.append(text, go);
  return row;
}

/** For guest tabs forwarding local addresses to the host, show the listener and any tunnel rejection reason. */
function tunnelRow(tunnel: NonNullable<PreviewTab['tunnel']>): HTMLElement {
  const { port, process, refused } = tunnel;
  const row = node('p', `browser-line browser-tunnel${refused ? ' is-warn' : ''}`, refused ? t('browser.panel.tunnelRefused', { port, reason: refused }) : `${t('browser.panel.tunnel', { port })}${process ? ` · ${process}` : ''}`);
  row.title = t('browser.panel.tunnelHint');
  return row;
}

/** Announce AI tab closure after request completion. Offer Reopen if reopen exists. */
function tidiedRow(count: number, limit: boolean, reopen: (() => void) | undefined): HTMLElement {
  const row = node('div', 'browser-line browser-notice browser-tidied');
  row.setAttribute('role', 'status');
  row.append(node('span', 'browser-line-text', t(limit ? 'browser.panel.tidiedLimit' : 'browser.panel.tidied', { n: count })));
  if (reopen) {
    const again = button(t('browser.panel.tidiedReopen'));
    again.addEventListener('click', reopen);
    row.append(again);
  }
  return row;
}

/** Inputs to paintLineRows. Call vaultRows only when vaultSig changes. */
export interface LinesInput {
  list: HTMLElement;
  tab: PreviewTab | undefined;
  notice: string;
  vaultSig: string;
  vaultRows: () => HTMLElement[];
  /** Cleanup notice for this project or null. */
  tidied: { count: number; limit: boolean; reopen: (() => void) | undefined } | null;
}

export function lineRowsSignature(tab: PreviewTab | undefined, notice: string, tidied: unknown, vaultSig: string): string {
  return JSON.stringify([
    tab?.id, tab?.dialog, tab?.certificate, tab?.blocked, tab?.pageAccess, googleSiteBlockKind(tab?.url), tab?.takeover,
    notice, tab?.tunnel, tab?.handoff, tab?.download, tab ? handoffAnswering(tab.id) : false, tidied, vaultSig,
  ]);
}

/** Last element and signature per row type. Reuse elements while signatures match. */
const drawnKinds = new Map<string, { sig: string; els: HTMLElement[] }>();
let drawnList: HTMLElement | null = null;

/**
 * Track separate signatures for dialogs, certificates, blocked navigation, tunnels, notices, downloads, handoffs and cleanup below tabs.
 * Rebuild only changed types. Leave unchanged DOM in place to preserve prompt value, focus and selection across download updates about every 500 ms.
 */
export function paintLineRows(input: LinesInput): void {
  const { list, tab, notice } = input;
  if (drawnList !== list) { drawnKinds.clear(); drawnList = list; }
  const next: HTMLElement[] = [];
  const used = new Set<string>();
  const put = (kind: string, sig: unknown, make: () => HTMLElement[]) => {
    used.add(kind);
    const key = JSON.stringify([tab?.id, sig]);
    let hit = drawnKinds.get(kind);
    if (!hit || hit.sig !== key) {
      closeContextMenuIn(list);
      hit?.els.forEach(el => el.remove());
      hit = { sig: key, els: make() };
      drawnKinds.set(kind, hit);
    }
    next.push(...hit.els);
  };
  const handoff = tab?.handoff;
  if (tab && handoff) put('handoff', [handoff, handoffAnswering(tab.id)], () => [handoffRow(tab, handoff)]);
  const dialog = tab?.dialog;
  if (tab && dialog) put('dialog', dialog, () => [dialogRow(tab, dialog)]);
  const certificate = tab?.certificate;
  if (tab && certificate) put('certificate', certificate, () => [certificateRow(tab, certificate)]);
  const blocked = tab?.blocked;
  if (tab && blocked) put('blocked', [blocked, Boolean(tab.takeover)], () => [blockedRow(tab, blocked)]);
  const googleKind = googleSiteBlockKind(tab?.url);
  if (googleKind) {
    put('siteBlock', googleKind, () => [siteBlockRow(googleKind, googleSiteBlockActions(googleKind))]);
  } else {
    const siteKind = siteBlockKind(tab);
    if (tab && siteKind) put('siteBlock', [siteKind, Boolean(tab.takeover)], () => [siteBlockRow(siteKind, siteBlockActions(tab))]);
  }
  const tunnel = tab?.tunnel;
  if (tunnel) put('tunnel', tunnel, () => [tunnelRow(tunnel)]);
  if (notice && notice !== tunnel?.refused) put('notice', notice, () => [node('p', 'browser-line browser-notice', notice)]);
  const download = tab?.download;
  if (tab && download) put('download', download, () => [downloadRow(tab, download)]);
  put('vault', input.vaultSig, input.vaultRows);
  const { tidied } = input;
  if (tidied) put('tidied', [tidied.count, tidied.limit, Boolean(tidied.reopen)], () => [tidiedRow(tidied.count, tidied.limit, tidied.reopen)]);
  for (const [kind, drawn] of drawnKinds) {
    if (used.has(kind)) continue;
    closeContextMenuIn(list);
    drawn.els.forEach(el => el.remove());
    drawnKinds.delete(kind);
  }
  // Keep ordered elements in place to preserve focus. Remove only missing ones.
  next.forEach((el, index) => { if (list.children[index] !== el) list.insertBefore(el, list.children[index] ?? null); });
  list.hidden = !next.length;
}

/**
 * Context menu groups for .browser-blocked, .browser-download, .browser-permission and .browser-handoff.
 * Read only row DOM. Trigger existing buttons and respect disabled states. Add Copy URL for blocked navigation.
 */
export function lineRowMenuGroups(row: Element, copyText: (text: string) => unknown): MenuGroup[] | null {
  const busy = contextText('contextMenu.blocked.busy');
  const items: MenuItem[] = [];
  for (const action of Array.from(row.querySelectorAll<HTMLButtonElement>('button'))) {
    const label = action.getAttribute('aria-label') || action.textContent?.trim() || '';
    if (label) items.push({ label, disabled: action.disabled ? busy : undefined, run: () => action.click() });
  }
  const origin = (row as HTMLElement).dataset.blockedOrigin;
  const copy: MenuItem[] = origin ? [{ label: panelsContextText('contextMenu.panels.browser.copyAddress'), icon: 'copy', run: () => copyText(origin) }] : [];
  return items.length || copy.length ? [items, copy] : null;
}

/** Console row (.browser-console-row) context menu uses the row checkbox and the same list header's insert-selected-rows button. */
export function consoleRowMenuGroups(row: Element): MenuGroup[] | null {
  const box = row.querySelector<HTMLInputElement>('input.browser-console-pick');
  const insert = row.parentElement?.querySelector<HTMLButtonElement>(':scope > .browser-console-head .browser-console-insert');
  const pick: MenuItem[] = box ? [{ label: t('browser.panel.consolePickLine'), checked: box.checked, run: () => box.click() }] : [];
  const put: MenuItem[] = insert ? [{ label: insert.textContent?.trim() || '', disabled: insert.disabled ? insert.title || contextText('contextMenu.blocked.busy') : undefined, run: () => insert.click() }] : [];
  return pick.length || put.length ? [pick, put] : null;
}
