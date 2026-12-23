import { openPopover, type PopoverHandle } from './popover.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { icon } from './icon-render.js';
import { escapeHtml, node } from './util.js';

// The pane header split button opens side-by-side and stacked tiles. popover.ts manages lifetime.
// Handle only DOM creation, arrow navigation and execution here without pane or service objects.


export interface PaneSplitPickerOptions {
  anchor: HTMLButtonElement;
  runH: () => void;
  runV: () => void;
  keyH: string;
  keyV: string;
  /** Caller disables side-by-side splitting on narrow screens. */
  hDisabled: boolean;
}

/** Current popover and trigger. Clicking the same trigger again only closes it. */
let opened: { handle: PopoverHandle; anchor: HTMLButtonElement } | null = null;

function tile(picture: string, name: string, ariaLabel: string, shortcut: string, disabled: boolean, run: () => void, close: () => void, anchor: HTMLButtonElement): HTMLButtonElement {
  const button = node('button', 'pane-split-tile') as HTMLButtonElement;
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.setAttribute('aria-label', ariaLabel);
  button.disabled = disabled;
  button.innerHTML = `${picture}<span class="pane-split-name">${escapeHtml(name)}</span>`
    + (shortcut ? `<span class="pane-split-key">${escapeHtml(shortcut)}</span>` : '');
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    // Restore trigger focus before closing removes the focused tile without restoring focus.
    anchor.focus({ preventScroll: true });
    close();
    run();
  });
  return button;
}

/** Open below the trigger and synchronize aria-expanded. Return true only for a new opening, false on toggle-close or failure. */
export function openPaneSplitPicker(options: PaneSplitPickerOptions): boolean {
  const { anchor, runH, runV, keyH, keyV, hDisabled } = options;
  if (opened?.handle.open && opened.anchor === anchor) {
    opened.handle.close();
    return false;
  }
  let closeFn: () => void = () => {};
  const el = node('div', 'pane-split-picker');
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', panesText('panes.host.splitPickAria'));
  const tiles = [
    tile(icon('panes', 28, 'pane-split-pic'), panesText('panes.host.splitPickH'), panesText('panes.host.splitH'), keyH, hDisabled, runH, () => closeFn(), anchor),
    tile(icon('panes-rows', 28, 'pane-split-pic'), panesText('panes.host.splitPickV'), panesText('panes.host.splitV'), keyV, false, runV, () => closeFn(), anchor),
  ];
  el.append(...tiles);
  el.addEventListener('keydown', event => {
    const enabled = tiles.filter(item => !item.disabled);
    if (!enabled.length) return;
    const at = enabled.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = enabled[(at + 1) % enabled.length];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = enabled[at <= 0 ? enabled.length - 1 : at - 1];
    else if (event.key === 'Home') next = enabled[0];
    else if (event.key === 'End') next = enabled[enabled.length - 1];
    else return;
    event.preventDefault();
    next.focus();
  });
  // Close when Tab moves focus outside. Keep open on window switches with null relatedTarget.
  // Let click handle focus returning to the trigger. Closing here would reopen on that click.
  el.addEventListener('focusout', event => {
    const to = event.relatedTarget as Node | null;
    if (to && to !== anchor && !el.contains(to)) closeFn();
  });
  el.style.position = 'fixed';
  document.body.append(el);
  let handle: PopoverHandle | null = null;
  const place = () => {
    const rect = anchor.getBoundingClientRect();
    if (anchor.disabled || rect.width === 0 || rect.height === 0) {
      // Share closure handling before and after the handle becomes available.
      closeFn();
      return;
    }
    const width = el.offsetWidth;
    const left = Math.max(4, Math.min(rect.right - width, window.innerWidth - width - 4));
    el.style.left = `${left}px`;
    el.style.top = `${rect.bottom + 4}px`;
  };
  handle = openPopover({
    anchor, content: el, place, observe: [el, anchor],
    onClose: () => {
      el.remove();
      anchor.setAttribute('aria-expanded', 'false');
      if (opened?.handle === handle) opened = null;
    },
  });
  if (!handle) { el.remove(); return false; }
  const own = handle;
  closeFn = () => own.close('external');
  if (!own.open) return false;
  opened = { handle: own, anchor };
  anchor.setAttribute('aria-expanded', 'true');
  // Recheck hidden or disabled triggers because closeFn was empty during initial placement.
  own.reposition();
  if (!own.open) return false;
  const first = tiles.find(item => !item.disabled);
  first?.focus({ preventScroll: true });
  return true;
}
