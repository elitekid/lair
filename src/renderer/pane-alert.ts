// Conversation alert floating just above the composer, over the pane being read.
// It is positioned absolutely inside #input-area, so nothing moves and it rises with a growing input.
// One alert at a time, like the toast it stands in for.
import { t as commonText } from '../shared/i18n/common.js';
import { focusedPane } from './state.js';
import { node } from './util.js';

const GAP = 8;
/** Rows that hang above the input box: queues, floated attachments, pane and terminal notices and the Escape hint. */
const STACKED = '.pane-host > .att-zone, .pane-host > [data-role="held-queue-bar"], .pane-host > [data-role="folder-wait-bar"], '
  + '.pane-host > [data-role="message-queue"], .pane-note-slot > *, .terminal-notice, .lair-esc-hint';

let drop: () => void = () => undefined;

function place(holder: HTMLElement, area: HTMLElement): void {
  const pane = focusedPane();
  const box = area.getBoundingClientRect();
  // The composer spans every split pane, so keep the alert inside the column being read.
  // The preview drawer takes the composer with it and leaves the grid panes outside.
  const host = area.parentElement?.contains(pane.host ?? null) ? pane.host!.getBoundingClientRect() : undefined;
  const column = host?.width ? host : box;
  // Wide columns keep room on both sides for the scroll-to-bottom button.
  const side = column.width >= 400 ? 64 : 8;
  const left = column.left + side;
  const right = column.right - side;
  // Climb every row that reaches into the band the alert would take. Rows of panes further up stay below that reach.
  let top = box.top;
  const reach = GAP + holder.offsetHeight;
  [...area.parentElement!.querySelectorAll<HTMLElement>(STACKED)]
    .map(item => item.getBoundingClientRect())
    .filter(row => row.height && row.left < right && row.right > left)
    .sort((a, b) => b.bottom - a.bottom)
    .forEach(row => { if (row.bottom > top - reach) top = Math.min(top, row.top); });
  holder.style.left = `${Math.round(left - box.left - area.clientLeft)}px`;
  holder.style.width = `${Math.round(right - left)}px`;
  holder.style.bottom = `calc(100% + ${Math.round(box.top + area.clientTop - top + GAP)}px)`;
}

/** Return false when the composer is hidden or covered (settings, dialogs, an enlarged side panel), so the caller can fall back to the toast. */
export function showPaneAlert(message: string, duration: number, onClick: () => void): boolean {
  const area = document.getElementById('input-area');
  const box = area?.querySelector(':scope > .input-wrapper')?.getBoundingClientRect();
  if (!area || !box?.width || !area.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) return false;
  drop();
  const holder = node('div', 'pane-alert');
  holder.setAttribute('role', 'status');
  const button = node('button', 'pane-alert-btn', message);
  button.type = 'button';
  button.title = `${message}\n${commonText('common.toast.clickToMove')}`;
  // Keep focus where the user is typing.
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', event => {
    event.stopPropagation();
    drop();
    onClick();
  });
  holder.append(button);
  area.append(holder);
  place(holder, area);
  // An enlarged side panel leaves the composer visible but covers everything above it.
  const spot = button.getBoundingClientRect();
  if (document.elementFromPoint(spot.left + spot.width / 2, spot.top + spot.height / 2) !== button) {
    holder.remove();
    return false;
  }
  // The pane being read, the rows above the input and the layout can change while the alert is up. This lasts only as long as the alert.
  const follow = setInterval(() => place(holder, area), 200);
  const timer = setTimeout(() => drop(), duration);
  drop = () => {
    clearInterval(follow);
    clearTimeout(timer);
    holder.remove();
    drop = () => undefined;
  };
  return true;
}
