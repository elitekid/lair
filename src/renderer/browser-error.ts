// Render PreviewTab.loadError on the panel background in .browser-stage.
// The DOM cannot cover native pages. While loadError is set, panel sync hides the view via hide() as for the library sheet.
// Restore it the same way when cleared. Classify by Chromium error code, never message text.
import type { PreviewTab } from '../shared/contracts.js';
import { button } from './browser-buttons.js';
import { previewBridge } from './browser-bridge.js';
import { messageOf, node } from './util.js';
import { t } from '../shared/i18n/browser.js';

/** URL host including port. Return unparseable URLs unchanged. */
export function hostOfUrl(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

export type LoadErrorKind = 'dns' | 'offline' | 'refused' | 'cert' | 'timeout' | 'generic';

/** Classify negative Chromium codes including all certificate errors from -200 through -299. */
export function loadErrorKind(code: number): LoadErrorKind {
  if (code === -105 || code === -137) return 'dns';
  if (code === -106) return 'offline';
  if (code === -102 || code === -101 || code === -100 || code === -104 || code === -109) return 'refused';
  if (code <= -200 && code >= -299) return 'cert';
  if (code === -118 || code === -7) return 'timeout';
  return 'generic';
}

/**
 * Use existing panel button rules. block explains why changes are unavailable (e.g. view-only), empty if editable.
 * external controls opening in the default browser. Hide for unreachable local addresses on another computer.
 */
export interface LoadErrorActions { block: string; external: boolean }

/** Error screen with Chromium's original description and number such as ERR_NAME_NOT_RESOLVED (-105). */
function errorView(tab: PreviewTab, error: NonNullable<PreviewTab['loadError']>, can: LoadErrorActions, fail: (message: string) => void): HTMLElement {
  const kind = loadErrorKind(error.code);
  const view = node('div', 'browser-error');
  view.setAttribute('role', 'alert');
  view.setAttribute('aria-label', t('browser.error.aria'));
  const host = tab.url && tab.url !== 'about:blank' ? hostOfUrl(tab.url) : '';
  const name = error.description.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
  const hostLine = node('p', 'browser-error-host', host);
  hostLine.title = host;
  const actions = node('div', 'browser-error-actions');
  const retry = button(t('browser.error.retry'), 'btn btn-primary');
  retry.addEventListener('click', () => { void previewBridge()?.navigate(tab.id, { action: 'reload' }).catch(reason => fail(messageOf(reason))); });
  if (can.block) { retry.disabled = true; retry.title = can.block; }
  const outside = button(t('browser.panel.menuExternal'), 'btn');
  outside.addEventListener('click', () => { void previewBridge()?.openExternal(tab.id).catch(reason => fail(t('browser.panel.openFailed', { reason: messageOf(reason) }))); });
  // The default browser accepts only HTTP and HTTPS here. Omit the button for file: and similar URLs.
  actions.append(retry);
  if (can.external && /^https?:/i.test(tab.url)) actions.append(outside);
  view.append(node('p', 'browser-error-title', t(`browser.error.${kind}.title`)), node('p', 'browser-error-body', t(`browser.error.${kind}.body`)));
  if (host) view.append(hostLine);
  view.append(node('p', 'browser-error-code', name ? `${name} (${error.code})` : String(error.code)), actions);
  return view;
}

/**
 * Fit the error screen to the stage or clear it if absent. Reuse identical errors.
 * Return true on appearance, disappearance or change so the caller schedules sync to hide or restore the native view.
 */
export function paintLoadError(stage: HTMLElement, tab: PreviewTab, can: LoadErrorActions, fail: (message: string) => void): boolean {
  const first = stage.firstElementChild;
  // Avoid instanceof because elements in separate windows have different constructors.
  const shown = first?.classList.contains('browser-error') ? (first as HTMLElement) : null;
  const error = tab.loadError;
  if (!error) {
    if (stage.childElementCount) stage.replaceChildren();
    return shown !== null;
  }
  const signature = `${tab.id}|${tab.url}|${error.code}|${error.description}|${can.block}|${can.external}`;
  if (shown && shown.dataset.signature === signature) return false;
  const view = errorView(tab, error, can, fail);
  view.dataset.signature = signature;
  stage.replaceChildren(view);
  return true;
}
