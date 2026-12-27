// Site device permissions have two parts. (1) A prompt atop the panel shows which origin requests which devices and action buttons when tab info includes permission.
// (2) The site device permissions section in browser-origins-view.ts lists saved permissions and lets users clear them.
// Skip redrawing unchanged prompts on tab updates. Fetch permissions only on section open and after clearing, without polling.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import type { PreviewPermissionAnswer, PreviewSitePermission, PreviewSitePermissionKind } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { previewBridge } from './browser-bridge.js';
import { notifyBrowserManaged, onBrowserManaged, sameStore } from './browser-manage-sync.js';
import { storageModeNow } from './browser-storage.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { icon } from './icon-render.js';
import { messageOf, node } from './util.js';

// Prompt bar

export interface AskDeps {
  tab(): PreviewTab | undefined;
  /** Response bridge for this tab. Image-based tabs (web or remote computer) have no bridge and show only guidance without buttons. */
  bridge(tab: PreviewTab): PreviewBrowserBridge | undefined;
  /** Resend bounds when the bar appears or disappears. */
  schedule(): void;
  fail(reason: unknown): void;
}

export interface PermissionAsk {
  el: HTMLElement;
  update(): void;
}

/** Site permission type labels joined with ', ' for multiple types. */
export function kindsText(kinds: readonly PreviewSitePermissionKind[]): string {
  return kinds.map(kind => t(`browser.permission.kind.${kind}`)).join(', ');
}

export function createPermissionAsk(deps: AskDeps): PermissionAsk {
  const el = node('div', 'browser-line browser-permission');
  el.hidden = true;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', t('browser.permission.aria'));
  let signature = '';

  function update(): void {
    const tab = deps.tab();
    const permission = tab?.permission;
    const bridge = tab && permission ? deps.bridge(tab) : undefined;
    const canAnswer = Boolean(bridge && typeof bridge.answerPermission === 'function');
    const next = tab && permission ? JSON.stringify([tab.id, permission, canAnswer]) : '';
    if (next === signature) return;
    signature = next;
    const visible = Boolean(tab && permission);
    if (el.hidden === visible) { el.hidden = !visible; deps.schedule(); }
    if (!tab || !permission) { el.replaceChildren(); return; }
    const text = node('span', 'browser-line-text', t('browser.permission.ask', { origin: permission.origin, kinds: kindsText(permission.kinds) }));
    text.title = permission.origin;
    if (!canAnswer || !bridge?.answerPermission) {
      el.replaceChildren(text, node('span', 'browser-permission-remote', t('browser.permission.remote')));
      return;
    }
    const answerPermission = bridge.answerPermission.bind(bridge);
    const buttons: HTMLButtonElement[] = [];
    const answer = (value: PreviewPermissionAnswer): void => {
      for (const item of buttons) item.disabled = true;
      void answerPermission(tab.id, permission.id, value).catch(reason => {
        for (const item of buttons) item.disabled = false;
        deps.fail(reason);
      });
    };
    for (const [value, label] of [['once', t('browser.permission.once')], ['allow', t('browser.permission.allow')], ['block', t('browser.permission.block')]] as const) {
      const action = node('button', 'lair-handoff-open', label);
      action.type = 'button';
      action.addEventListener('click', () => answer(value));
      buttons.push(action);
    }
    const dismiss = node('button', 'browser-tab-close');
    dismiss.innerHTML = icon('x', 11);
    dismiss.type = 'button';
    dismiss.title = t('browser.permission.dismissHint');
    dismiss.setAttribute('aria-label', t('browser.permission.dismiss'));
    dismiss.addEventListener('click', () => answer('dismiss'));
    buttons.push(dismiss);
    el.replaceChildren(text, ...buttons);
  }

  return { el, update };
}

// Site device permissions in the permissions dialog

export interface SettingsListRow {
  el: HTMLElement;
  side: HTMLElement;
  /** Full-width area under the name. The caller hides it while empty. */
  below: HTMLElement;
  desc: HTMLElement;
  /** Set the description and the muted value on the right. Empty text hides each. */
  set(desc: string, value: string): void;
}

/** One settings row for a saved list, used by the Browser settings page. */
export function settingsListRow(name: string): SettingsListRow {
  const el = node('div', 'sp-row');
  const label = node('div', 'sp-label');
  const desc = node('span', 'cv-desc');
  desc.hidden = true;
  label.append(node('span', 'cv-name', name), desc);
  const side = node('div', 'cv-side');
  const value = node('span', 'cv-value');
  value.hidden = true;
  side.append(value);
  const below = node('div', 'cv-below');
  below.hidden = true;
  el.append(label, side, below);
  return {
    el, side, below, desc,
    set(descText, valueText) {
      desc.textContent = descText;
      desc.hidden = !descText;
      value.textContent = valueText;
      value.hidden = !valueText;
    },
  };
}

/** Read and clear saved site permissions in this project's storage. */
export interface SitePermissionSource {
  projectKey: string;
  list(): Promise<PreviewSitePermission[]>;
  remove(origin: string, kind: PreviewSitePermissionKind): Promise<void>;
}

/** Return access if this window supports the table. Hide the section on undefined for web, remote windows without bridge methods or no project. */
export function siteSource(projectKey: string): SitePermissionSource | undefined {
  const bridge = previewBridge();
  if (!projectKey || !bridge || bridge.relay || typeof bridge.sitePermissions !== 'function' || typeof bridge.removeSitePermission !== 'function') return undefined;
  return {
    projectKey,
    list: () => bridge.sitePermissions!(projectKey),
    remove: (origin, kind) => bridge.removeSitePermission!(projectKey, origin, kind),
  };
}

export interface SiteSection {
  el: HTMLElement;
  /** Fetch once on opening and once after clearing. */
  load(): void;
  dispose(): void;
}

/** Section instance ID scopes context menu selectors because the shared menu picks only the first matching registration. */
let siteScopeSeq = 0;

export function createSiteSection(source: SitePermissionSource, asRows = false): SiteSection {
  const el = node('div', 'browser-site-section');
  const scope = String(++siteScopeSeq);
  el.dataset.siteScope = scope;
  const list = node('div', 'browser-site-body');
  const listRow = asRows ? settingsListRow(t('browser.sitePerm.title')) : null;
  if (listRow) {
    listRow.below.append(list);
    el.append(listRow.el);
  } else el.append(node('div', 'browser-origins-list-title', t('browser.sitePerm.title')), node('p', 'browser-origins-note', t('browser.sitePerm.note')), list);
  const removeKey = (item: PreviewSitePermission): string => `${item.origin}|${item.kind}`;
  /** Actions a row contributes to the shared menu. */
  const actions = new WeakMap<Element, { remove(): void; blocked(): string | undefined }>();
  const removing = new Set<string>();
  let items: PreviewSitePermission[] | null = null;
  let failure = '';
  let loading = false;
  let seq = 0;
  let disposed = false;

  function render(): void {
    // Before rebuilding the list, close any context menu opened from its rows.
    closeContextMenuIn(list);
    const parts: HTMLElement[] = [];
    if (!listRow && !items && !failure) parts.push(node('p', 'browser-origins-note', t('browser.sitePerm.loading')));
    if (!listRow && items && !items.length) parts.push(node('p', 'browser-origins-note', t('browser.sitePerm.empty')));
    if (items?.length) {
      const ul = node('ul', 'browser-origins-list');
      ul.setAttribute('aria-label', t('browser.sitePerm.listAria'));
      for (const item of items) {
        const row = node('li', 'browser-site-row');
        const name = node('span', 'browser-origins-name', item.origin);
        name.title = item.origin;
        const kind = node('span', 'browser-origins-risk', t(`browser.permission.kind.${item.kind}`));
        const value = node('span', 'browser-origins-risk', t(item.value === 'allow' ? 'browser.permission.allow' : 'browser.permission.block'));
        const key = removeKey(item);
        const remove = node('button', 'btn btn-ghost browser-origins-remove', t('browser.origins.remove'));
        remove.type = 'button';
        remove.setAttribute('aria-label', t('browser.sitePerm.removeAria', { origin: item.origin, kind: kind.textContent ?? item.kind }));
        remove.disabled = removing.has(key);
        const run = (): void => removeRow(item);
        remove.addEventListener('click', run);
        actions.set(row, { remove: run, blocked: () => (removing.has(key) ? contextText('contextMenu.blocked.busy') : undefined) });
        row.append(name, kind, value, remove);
        ul.append(row);
      }
      parts.push(ul);
    }
    if (failure) {
      const notice = node('p', 'lair-inline-error', failure);
      notice.setAttribute('role', 'alert');
      parts.push(notice);
    }
    list.replaceChildren(...parts);
    if (!listRow) return;
    // "None" only after a successful read of an empty list.
    listRow.set(t('browser.settings.sitePerm.desc'), items?.length ? '' : failure ? t('browser.settings.value.unknown')
      : t(items ? 'browser.settings.value.none' : 'browser.settings.value.reading'));
    listRow.below.hidden = !parts.length;
  }

  function load(): void {
    if (disposed) return;
    const mine = ++seq;
    loading = true;
    void source.list()
      .then(result => { if (mine === seq) { items = result; failure = ''; } })
      .catch((reason: unknown) => { if (mine === seq) failure = t('browser.sitePerm.failed', { reason: messageOf(reason) }); })
      .finally(() => { if (mine === seq) { loading = false; if (!disposed) render(); } });
  }

  function removeRow(item: PreviewSitePermission): void {
    const key = removeKey(item);
    if (disposed || removing.has(key) || loading) return;
    removing.add(key);
    render();
    void source.remove(item.origin, item.kind)
      .then(() => { removing.delete(key); notifyBrowserManaged({ kind: 'site', key: source.projectKey }, el); load(); })
      .catch((reason: unknown) => { removing.delete(key); failure = t('browser.sitePerm.failed', { reason: messageOf(reason) }); if (!disposed) render(); });
  }

  const unregister = registerContextMenu({
    selector: `[data-site-scope="${scope}"] .browser-site-row`,
    longPress: true,
    build: row => {
      const found = actions.get(row);
      if (!found || !el.contains(row)) return null;
      return [[{ label: t('browser.origins.remove'), danger: true, disabled: found.blocked(), run: () => found.remove() }]];
    },
  });

  // Device permissions belong to storage. Refetch once when another view clears permissions (site) or site data (clear) in the same storage, or changes storage mode (storage).
  // Skip allowlist and risky action changes (origins) since permissions stay unchanged. Ignore our own notifications after refreshing.
  const unsubscribe = onBrowserManaged((change, from) => {
    if (change.kind !== 'site' && change.kind !== 'clear' && change.kind !== 'storage') return;
    if (change.kind === 'site' && from instanceof Node && from.contains(el)) return;
    if (!sameStore(change, source.projectKey, storageModeNow())) return;
    load();
  });

  render();
  return {
    el,
    load,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      unregister();
      closeContextMenuIn(el);
    },
  };
}
