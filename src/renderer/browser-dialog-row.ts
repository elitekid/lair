// Row showing a page dialog with its answer buttons, shared by Lair tabs and Chrome tabs.
import type { PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { button } from './browser-buttons.js';
import { node } from './util.js';

/** The next dialog can replace an answered one under the pointer. Do not let a double click answer both. */
const REPEAT_MS = 500;
let answeredAt = 0;

/** Redraw only for another dialog to preserve prompt input, value and focus. text is the prompt input on accept. */
export function dialogRow(dialog: NonNullable<PreviewTab['dialog']>, answer: (accept: boolean, text?: string) => void): HTMLElement {
  const { type, message, defaultPrompt } = dialog;
  const reply = (accept: boolean, text?: string): void => {
    if (Date.now() - answeredAt < REPEAT_MS) return;
    answeredAt = Date.now();
    answer(accept, text);
  };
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
  const ok = button(commonText('common.confirm'), 'lair-handoff-open primary');
  ok.addEventListener('click', () => reply(true, field?.value));
  row.append(ok);
  if (type !== 'alert') {
    const cancel = button(commonText('common.cancel'));
    cancel.addEventListener('click', () => reply(false));
    row.append(cancel);
  }
  return row;
}
