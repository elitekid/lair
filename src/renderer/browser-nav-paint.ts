// Paint back, forward and reload buttons and the address field's lock and value. The caller computes the lock once.
import type { PreviewTab } from '../shared/contracts.js';
import { paintAddressValue } from './browser-address.js';
import { icon } from './icon-render.js';
import { t } from '../shared/i18n/browser.js';

export interface NavPaintUi {
  back: HTMLButtonElement;
  forward: HTMLButtonElement;
  reload: HTMLButtonElement;
  address: HTMLInputElement;
}

/** block explains restrictions such as remote viewing. lock explains why AI activity locks the address. Use empty strings when unrestricted. */
export function paintNavigation(ui: NavPaintUi, tab: PreviewTab | undefined, block: string, lock: string, editing: boolean): void {
  ui.back.disabled = !tab?.canGoBack || Boolean(block);
  ui.forward.disabled = !tab?.canGoForward || Boolean(block);
  ui.reload.disabled = !tab || Boolean(block);
  ui.address.readOnly = Boolean(block || lock);
  ui.address.title = block || lock;
  ui.reload.innerHTML = icon(tab?.loading ? 'x' : 'arrows-clockwise', 16);
  ui.reload.title = block || (tab?.loading ? t('browser.panel.stopLoading') : t('browser.panel.reload'));
  ui.reload.setAttribute('aria-label', ui.reload.title);
  if (!editing) paintAddressValue(ui.address, tab ? (tab.url === 'about:blank' ? '' : tab.url) : ui.address.dataset.chromeUrl ?? '');
}
