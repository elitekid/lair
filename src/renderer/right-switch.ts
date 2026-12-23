// Shared library and work materials header controls for returning to chat on narrow screens and closing at the far right.
// Insert in each .rsplit-header without another row. Each panel's More menu switches between panels.
import { t } from '../shared/i18n/library.js';
import { focusComposer } from './composer.js';
import { icon } from './icon-render.js';
import { setPanel } from './panels.js';
import { escapeHtml } from './util.js';

/** CSS shows return to chat only when the right pane covers a narrow screen. Focus the active pane's composer after closing. */
export function panelHeadBack(): HTMLButtonElement {
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'rs-back';
  back.innerHTML = `${icon('caret-left')}<span>${escapeHtml(t('library.switch.toChat'))}</span>`;
  back.addEventListener('click', () => {
    setPanel(null);
    window.setTimeout(() => focusComposer(), 0);
  });
  return back;
}

/** Close button at the far right of the header. */
export function panelHeadClose(): HTMLButtonElement {
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'rs-close icon-btn';
  close.title = t('library.switch.close');
  close.setAttribute('aria-label', t('library.switch.close'));
  close.innerHTML = icon('x');
  close.addEventListener('click', () => setPanel(null));
  return close;
}
