// Address bar of a small page window, with the page's alert, confirm and prompt as the same popup the browser panel uses.
import type { PreviewTab } from '../shared/contracts.js';
import { setUiLanguage, type UiLanguage } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/browser.js';
import { createDialogPopup } from '../renderer/browser-dialog-popup.js';

interface State { url: string; notice: string; dialog: PreviewTab['dialog'] | null; lang: UiLanguage; theme: string; uiStyle: string }
type Act = { kind: 'ready' } | { kind: 'join' } | { kind: 'answer'; accept: boolean; text?: string; seq?: number };
const bridge = (window as unknown as { lairPopup: { onState(listener: (state: State) => void): void; act(value: Act): void } }).lairPopup;

const host = document.getElementById('host') as HTMLElement;
const rest = document.getElementById('rest') as HTMLElement;
const notice = document.getElementById('notice') as HTMLElement;
const join = document.getElementById('join') as HTMLButtonElement;
const popup = createDialogPopup();
document.getElementById('stage')!.append(popup.el);

/** Host and the rest of the address. A page without a host, such as about:blank, has only the rest. */
function split(url: string): [string, string] {
  try {
    const { host: name, protocol, pathname, search, hash } = new URL(url);
    return name ? [protocol === 'https:' ? name : `${protocol}//${name}`, pathname + search + hash] : ['', url];
  } catch { return ['', url]; }
}

join.addEventListener('click', () => bridge.act({ kind: 'join' }));

bridge.onState(state => {
  setUiLanguage(state.lang);
  Object.assign(document.documentElement.dataset, { theme: state.theme, uiStyle: state.uiStyle });
  document.documentElement.lang = state.lang;
  [host.firstElementChild!.textContent, rest.textContent] = split(state.url);
  host.title = rest.title = state.url;
  notice.textContent = notice.title = state.notice;
  join.textContent = t('browser.popupWindow.toTab');
  popup.set(state.dialog ? {
    key: JSON.stringify(state.dialog), dialog: state.dialog, url: state.url,
    answer: (accept, text) => bridge.act({ kind: 'answer', accept, ...(text === undefined ? {} : { text }), seq: state.dialog?.seq }),
  } : null);
});
bridge.act({ kind: 'ready' });
