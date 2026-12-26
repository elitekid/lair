// The external address permissions dialog and settings share lists of allowed sites and actions and the device permissions section.
// Use the shared modal (modals.ts) and expose row removal through the shared context menu (context-menu.ts) too.
import type { BrowserOriginsRequest, BrowserOriginsResult } from '../shared/browser-origins.js';
import { notifyBrowserManaged, onBrowserManaged } from './browser-manage-sync.js';
import { createSiteSection, settingsListRow, type SitePermissionSource } from './browser-site-permission.js';
import { webChangeBlock, webLibrary } from './browser-web-library.js';
import { createBusyGroup } from './busy.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { dismissModal, onModalDismiss, openModal } from './modals.js';
import { onInputOpenChange } from './view-only.js';
import { messageOf, node } from './util.js';
import { t } from '../shared/i18n/browser.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

const OVERLAY = '.modal-overlay[data-browser-origins]';

const send = (request: BrowserOriginsRequest): Promise<BrowserOriginsResult> => window.lair.request(request);

/** Action a row exposes to the shared menu. */
interface RowActions { origin: string; remove(): void; blocked(): string | undefined }
const rowActions = new WeakMap<Element, RowActions>();

/** Scope context menu selectors by section instance ID because the shared menu uses only the first matching registration. */
let scopeSeq = 0;

export interface OriginsSection {
  el: HTMLElement;
  /** Fetch the list once when showing the section, including device permissions. */
  load(): void;
  /** Called when read-only web access changes (also subscribes directly). Show the reason instead of the list when blocked and reload once when allowed. */
  refresh(): void;
  dispose(): void;
}

/**
 * One permissions section. folder targets the browser panel folder, projectKey groups its browser notifications and doc hosts the section (the separate browser window's document if detached).
 * When site is available (local desktop only), append site device permissions and fetch them only on load and after removal.
 * On user edits or removals, notify other permissions sections with the same project key to reload once.
 * asRows lays the lists out as settings rows. The dialog keeps headed lists.
 */
export function createOriginsSection(folder: string, projectKey: string, doc: Document, site?: SitePermissionSource, asRows = false): OriginsSection {
  const body = node('div', `browser-origins-body${asRows ? ' is-rows' : ''}`);
  const scope = String(++scopeSeq);
  body.dataset.originsScope = scope;

  let data: BrowserOriginsResult | null = null;
  let failure = '';
  let closed = false;
  /** Serialize requests because each returns the full list and a stale response could overwrite newer data. */
  let working = false;
  const busy = createBusyGroup({ root: () => doc });
  /** On read-only web clients, show the reason without reading or changing permissions. Empty elsewhere. */
  const viewOnly = (): string => webChangeBlock();
  const idle = (): boolean => !working && !closed && !viewOnly();
  /** Send a request and redraw from the response. key and role identify the button to lock while showing progress. */
  const run = (key: string, role: string, request: BrowserOriginsRequest): void => {
    if (!idle()) return;
    working = true;
    void busy.run(key, role, async () => {
      failure = '';
      render();
      try {
        data = await send(request);
        notifyBrowserManaged({ kind: 'origins', key: projectKey }, body);
      }
      catch (reason) { failure = t('browser.origins.failed', { reason: messageOf(reason) }); }
      finally { working = false; if (!closed) render(); }
    });
  };

  const button = (label: string, className: string, key: string, role: string, request: BrowserOriginsRequest, aria?: string): HTMLButtonElement => {
    const control = node('button', className, label);
    control.type = 'button';
    if (aria) control.setAttribute('aria-label', aria);
    control.disabled = !idle();
    control.addEventListener('click', () => run(key, role, request));
    busy.paint(key, role, control, idle);
    return control;
  };

  function originList(origins: BrowserOriginsResult['origins']): HTMLElement {
    const list = node('ul', 'browser-origins-list');
    list.setAttribute('aria-label', t('browser.origins.listAria'));
    for (const origin of origins) {
      const row = node('li', 'browser-origins-row');
      const name = node('span', 'browser-origins-name', origin);
      name.title = origin;
      const request: BrowserOriginsRequest = { kind: 'browser-origins', folder, action: 'remove', origin };
      row.append(name, button(t('browser.origins.remove'), 'btn btn-ghost browser-origins-remove', `origin:${origin}`, 'remove', request, t('browser.origins.removeAria', { origin })));
      rowActions.set(row, { origin, remove: () => run(`origin:${origin}`, 'remove', request), blocked: () => (idle() ? undefined : contextText('contextMenu.blocked.busy')) });
      list.append(row);
    }
    return list;
  }

  function grantList(items: NonNullable<BrowserOriginsResult['grants']>): HTMLElement {
    const grants = node('ul', 'browser-origins-list');
    grants.setAttribute('aria-label', t('browser.origins.grantsAria'));
    for (const { origin, risk } of items) {
      const row = node('li', 'browser-origins-row browser-origins-grant');
      const name = node('span', 'browser-origins-name', origin);
      name.title = origin;
      const kind = node('span', 'browser-origins-risk', t(`browser.approval.action.risk.${risk}`));
      const request: BrowserOriginsRequest = { kind: 'browser-origins', folder, action: 'remove-grant', origin, risk };
      const key = `grant:${origin}|${risk}`;
      row.append(name, kind, button(t('browser.origins.remove'), 'btn btn-ghost browser-origins-remove', key, 'remove', request, t('browser.origins.grantRemoveAria', { origin, risk: kind.textContent ?? risk })));
      // Reuse the site row class so the same remove context menu registration below handles these rows.
      rowActions.set(row, { origin, remove: () => run(key, 'remove', request), blocked: () => (idle() ? undefined : contextText('contextMenu.blocked.busy')) });
      grants.append(row);
    }
    return grants;
  }

  function failureNotice(): HTMLElement {
    const notice = node('p', 'lair-inline-error', failure);
    notice.setAttribute('role', 'alert');
    return notice;
  }

  /** Settings layout: one row per list, with the list under its name. */
  function renderRows(why: string): void {
    const allowed = settingsListRow(t('browser.origins.listTitle'));
    if (why) { allowed.set(why, ''); body.replaceChildren(allowed.el); return; }
    // "None" only after a successful read of an empty list.
    allowed.set('', data ? (data.origins.length || failure ? '' : t('browser.settings.value.none'))
      : t(failure ? 'browser.settings.value.unknown' : 'browser.settings.value.reading'));
    if (data?.origins.length) { allowed.below.append(originList(data.origins)); allowed.below.hidden = false; }
    const parts: HTMLElement[] = [allowed.el];
    if (data?.grants?.length) {
      const granted = settingsListRow(t('browser.origins.grantsTitle'));
      granted.set(t('browser.origins.grantsNote'), '');
      granted.below.append(grantList(data.grants));
      granted.below.hidden = false;
      parts.push(granted.el);
    }
    if (siteSection) parts.push(siteSection.el);
    if (failure) parts.push(failureNotice());
    body.replaceChildren(...parts);
  }

  function render(): void {
    // Close any context menu opened from these rows before redrawing the entire list.
    closeContextMenuIn(body);
    const why = viewOnly();
    if (asRows) { renderRows(why); return; }
    if (why) { body.replaceChildren(node('p', 'browser-origins-note', why)); return; }
    const parts: HTMLElement[] = [];
    if (!data && !failure) parts.push(node('p', 'browser-origins-note', t('browser.origins.loading')));
    if (data) {
      parts.push(node('div', 'browser-origins-list-title', t('browser.origins.listTitle')));
      if (!data.origins.length) parts.push(node('p', 'browser-origins-note', t('browser.origins.empty')));
      else parts.push(originList(data.origins));
      // Risky actions allowed without further prompts. Hide the section if grants is absent or empty, including on older peers.
      if (data.grants?.length) {
        parts.push(node('div', 'browser-origins-list-title', t('browser.origins.grantsTitle')), node('p', 'browser-origins-note', t('browser.origins.grantsNote')), grantList(data.grants));
      }
    }
    if (siteSection) parts.push(siteSection.el);
    if (failure) parts.push(failureNotice());
    body.replaceChildren(...parts);
  }

  // The device permissions section manages its own .browser-site-row context menu and loading. Dispose of it with this section.
  const siteSection = site ? createSiteSection(site, asRows) : null;

  // Scope selectors by a root data attribute per instance so the modal and settings cannot intercept each other's menus.
  const unregister = registerContextMenu({
    selector: `[data-origins-scope="${scope}"] .browser-origins-row`,
    longPress: true,
    build: el => {
      const actions = rowActions.get(el);
      if (!actions || !body.contains(el)) return null;
      return [[{ label: t('browser.origins.remove'), danger: true, disabled: actions.blocked(), run: () => actions.remove() }]];
    },
  });

  /** Fetch once. Subsequent removal results replace the list. */
  const fetchList = (): void => {
    if (viewOnly()) { render(); return; }
    working = true;
    void send({ kind: 'browser-origins', folder, action: 'list' })
      .then(result => { data = result; failure = ''; })
      .catch((reason: unknown) => { failure = t('browser.origins.failed', { reason: messageOf(reason) }); })
      .finally(() => { working = false; if (!closed) render(); });
  };

  // Reload once for user changes to origins elsewhere in this project. Ignore our own updates and let any pending request supply the latest full list.
  const unsubscribe = onBrowserManaged((change, from) => {
    if (change.kind === 'origins' && change.key === projectKey && !(from instanceof Node && body.contains(from)) && idle()) fetchList();
  });

  /** When read-only web access changes, show the reason if blocked or fetch once if allowed and no request is pending. */
  const refresh = (): void => {
    if (closed || !webLibrary()) return;
    if (viewOnly() || !working) fetchList();
    render();
  };
  const unsubscribeGate = onInputOpenChange(refresh);

  render();
  return {
    el: body,
    load() {
      if (closed) return;
      siteSection?.load();
      fetchList();
      render();
    },
    refresh,
    dispose() {
      if (closed) return;
      closed = true;
      unsubscribeGate();
      unsubscribe();
      unregister();
      siteSection?.dispose();
      closeContextMenuIn(body);
    },
  };
}

/**
 * Open a dialog for the browser panel's target folder in doc (the separate window's document if detached).
 * The permissions section supplies the body. Handle only the modal title, folder row, close button, Escape and outside clicks here.
 */
export function openBrowserOrigins(folder: string, projectKey: string, doc: Document = document, site?: SitePermissionSource): void {
  dismissModal(OVERLAY, doc);
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.browserOrigins = '';
  const modal = node('div', 'modal browser-origins');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', t('browser.origins.title'));
  const where = node('p', 'browser-origins-folder', t('browser.origins.folder', { folder }));
  where.title = folder;
  const section = createOriginsSection(folder, projectKey, doc, site);
  const buttons = node('div', 'modal-buttons');
  const closeButton = node('button', 'btn btn-ghost modal-cancel', t('browser.origins.close'));
  closeButton.type = 'button';
  buttons.append(closeButton);
  modal.append(node('div', 'modal-title', t('browser.origins.title')), where, section.el, buttons);
  overlay.append(modal);
  doc.body.append(overlay);

  let closed = false;
  const release = openModal(overlay, modal, closeButton);
  const close = (): void => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKey, true);
    section.dispose();
    closeContextMenuIn(overlay);
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !event.isComposing && overlay.isConnected && overlay.contains(doc.activeElement)) { event.preventDefault(); event.stopPropagation(); close(); }
  };
  doc.addEventListener('keydown', onKey, true);
  onModalDismiss(overlay, close);
  closeButton.addEventListener('click', close);
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) close(); downOnOverlay = false; });

  // Fetch once when the dialog opens.
  section.load();
}
