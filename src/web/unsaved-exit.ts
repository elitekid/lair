/**
 * On logout, let users copy, discard or return to text that read-only mode prevented them from saving.
 * A failed copy never counts as discarding. Closing a tab or window uses only the browser's native warning.
 */
import { t } from '../shared/i18n/web';
import { plainWebError } from './util';

export type UnsavedChoice = 'discard' | 'back';

/** Style buttons inline because the registration page lacks the shared CSS. */
const BUTTON_STYLE = 'font:inherit;font-size:0.85rem;line-height:1.2;padding:6px 16px;border-radius:8px;border:1px solid var(--border,#444);background:transparent;color:inherit;cursor:pointer';

/** The renderer supplies unsaved text through this event. Without a listener the list stays empty. */
export function collectUnsavedTexts(): string[] {
  const texts: string[] = [];
  window.dispatchEvent(new CustomEvent('lair-collect-unsaved', { detail: { add: (text: string) => { if (text) texts.push(text); } } }));
  return texts;
}

export function askUnsavedExit(texts: string[], canSave = false, released = false): Promise<UnsavedChoice> {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'lair-web-unsaved';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5)';
    const box = document.createElement('div');
    box.style.cssText = 'max-width:440px;margin:16px;padding:18px;border-radius:12px;background:var(--surface,#222);color:var(--text,#eee);box-shadow:var(--shadow-hard-box,0 8px 32px rgb(from var(--shadow-user-color,#000) r g b / calc(.4 * alpha * var(--shadow-k,1))))';
    const message = document.createElement('p');
    message.textContent = released ? t('web.unsaved.released') : canSave ? t('web.unsaved.canSave') : t('web.unsaved.viewOnly');
    const status = document.createElement('p');
    status.style.minHeight = '1.2em';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap';
    const button = (label: string, run: () => void) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = label;
      item.style.cssText = BUTTON_STYLE;
      item.addEventListener('click', run);
      row.append(item);
      return item;
    };
    const close = (choice: UnsavedChoice) => { overlay.remove(); resolve(choice); };
    button(t('web.unsaved.copy'), () => {
      const text = texts.join('\n\n---\n\n');
      navigator.clipboard.writeText(text).then(
        () => { status.textContent = t('web.unsaved.copied'); },
        reason => { status.textContent = t('web.unsaved.copyFailedKept', { reason: plainWebError(reason, t('web.unsaved.copyBlocked')) }); });
    });
    button(t('web.unsaved.discard'), () => close('discard'));
    const back = button(t('web.unsaved.back'), () => close('back'));
    back.style.fontWeight = '600';
    box.append(message, status, row);
    overlay.append(box);
    document.body.append(overlay);
    back.focus();
  });
}

/** If the user goes back after logout succeeds, keep the text available to copy without restoring the session. */
export function showLoggedOutNotice(texts: string[]): void {
  document.querySelector('.lair-web-logged-out')?.remove();
  const bar = document.createElement('div');
  bar.className = 'lair-web-logged-out';
  bar.setAttribute('role', 'alert');
  bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px 16px;background:var(--surface,#222);color:var(--text,#eee);box-shadow:0 -4px 20px rgba(0,0,0,.4)';
  const message = document.createElement('span');
  message.textContent = t('web.unsaved.loggedOut');
  bar.append(message);
  if (texts.length) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = t('web.unsaved.copy');
    copy.style.cssText = BUTTON_STYLE;
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(texts.join('\n\n---\n\n')).then(
        () => { message.textContent = t('web.unsaved.copiedLoggedOut'); },
        reason => { message.textContent = t('web.unsaved.copyFailed', { reason: plainWebError(reason, t('web.unsaved.copyBlocked')) }); });
    });
    bar.append(copy);
  }
  document.body.append(bar);
}

const RELEASED_KEY = 'lair-web-released';

/** The host revoked this device. Flag the registration page to show a notice once after reload. */
export function markReleasedNotice(): void {
  try { sessionStorage.setItem(RELEASED_KEY, '1'); } catch { /* Only the notice is lost if storage is blocked. */ }
}

/** Clear the flag if present and show one notice in the same place and style as the logout notice. */
export function showReleasedNoticeOnce(): void {
  let flagged = false;
  try { flagged = sessionStorage.getItem(RELEASED_KEY) === '1'; sessionStorage.removeItem(RELEASED_KEY); } catch { /* Assume no flag. */ }
  if (!flagged) return;
  const bar = document.createElement('div');
  bar.className = 'lair-web-logged-out';
  bar.setAttribute('role', 'alert');
  bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px 16px;background:var(--surface,#222);color:var(--text,#eee);box-shadow:0 -4px 20px rgba(0,0,0,.4)';
  const message = document.createElement('span');
  message.textContent = t('web.unsaved.releasedNotice');
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = t('web.unsaved.close');
  close.style.cssText = BUTTON_STYLE;
  close.addEventListener('click', () => bar.remove());
  bar.append(message, close);
  document.body.append(bar);
}
