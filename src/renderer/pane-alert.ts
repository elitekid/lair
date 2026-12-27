// Conversation alert shown inside the title bar of the pane being read, so it covers neither the replies nor the composer.
// It is absolutely positioned, so nothing below it moves. One alert at a time, like the toast it stands in for.
import { t as commonText } from '../shared/i18n/common.js';
import { peekPane, type Pane } from './state.js';
import { node } from './util.js';

let shown: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

/** The preview drawer hides its pane bar and has its own header. */
function titleBar(pane: Pane): HTMLElement | null {
  if (pane === peekPane) return pane.host?.parentElement?.querySelector<HTMLElement>(':scope > .set-peek-header') ?? null;
  return pane.host?.querySelector<HTMLElement>('[data-role="pane-bar"]') ?? null;
}

/** Return false when the title bar is hidden or covered (settings, dialogs, an enlarged side panel), so the caller can fall back to the toast. */
export function showPaneAlert(pane: Pane | undefined, message: string, duration: number, onClick: () => void): boolean {
  const bar = pane ? titleBar(pane) : null;
  if (!bar) return false;
  const box = bar.getBoundingClientRect();
  if (!box.width || !bar.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) return false;
  // Sit left of the title bar buttons. A bar too narrow for that is covered up to its right edge for the few seconds it shows.
  const buttons = bar.querySelector<HTMLElement>(':scope > [data-role="pane-actions"], :scope > .set-peek-action');
  const beside = buttons ? box.right - buttons.getBoundingClientRect().left + 4 : 4;
  const right = box.width - beside - 8 >= 160 ? beside : 4;
  clearTimeout(timer);
  shown?.remove();
  const holder = node('div', 'pane-alert');
  holder.setAttribute('role', 'status');
  holder.style.right = `${Math.round(right)}px`;
  // Wide bars keep part of the conversation title readable.
  holder.style.maxWidth = `${Math.round(Math.min(box.width - right - 4, Math.max(320, box.width * 0.6)))}px`;
  const button = node('button', 'pane-alert-btn', message);
  button.type = 'button';
  button.title = `${message}\n${commonText('common.toast.clickToMove')}`;
  // Keep focus where the user is typing. The pane still sees pointerdown so it can reset a click left over from an earlier drag.
  // The bar's drag and double-click handling already skip buttons.
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', event => {
    event.stopPropagation();
    clearTimeout(timer);
    holder.remove();
    onClick();
  });
  holder.append(button);
  bar.append(holder);
  shown = holder;
  timer = setTimeout(() => { holder.remove(); shown = null; }, duration);
  return true;
}
