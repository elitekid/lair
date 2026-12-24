// Page dialogs (alert, confirm, prompt) as a popup at the top center of the dimmed page, shared by Lair tabs, Chrome tabs and small page windows.
// The caller mounts el over the page area. role="dialog" makes browser-cover.ts swap the native view for its image while the popup is up.
import type { PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { button } from './browser-buttons.js';
import { node } from './util.js';

/** The next dialog can replace an answered one under the pointer. Do not let a double click answer both. */
const REPEAT_MS = 500;
let answeredAt = 0;

export interface DialogRequest {
  /** Identifies this dialog. The popup is redrawn only when it changes to preserve prompt input and focus. */
  key: string;
  dialog: NonNullable<PreviewTab['dialog']>;
  url: string;
  /** text is the prompt input on accept. */
  answer(accept: boolean, text?: string): void;
  /** Show only the tab badge until released, for a dialog that arrives while AI works on the tab. */
  held?: boolean;
  /** Show without letting this screen answer. */
  locked?: boolean;
}

export interface DialogPopup {
  el: HTMLElement;
  /** Update to the visible tab's pending dialog, or remove the popup. */
  set(request: DialogRequest | null): void;
  /** The person opened the tab, so show its held dialog on the next set. */
  release(key: string): void;
}

const tabKey = (tab: PreviewTab): string => JSON.stringify([tab.id, tab.dialog]);

/** Popup of the selected Lair tab over the stage. held keeps it back while AI works on the tab. */
export function createTabDialog(deps: { held(tab: PreviewTab): boolean; answer(tab: PreviewTab, accept: boolean, text?: string): void }): { el: HTMLElement; paint(tab: PreviewTab | undefined): void; open(tab: PreviewTab): void } {
  const popup = createDialogPopup();
  return {
    el: popup.el,
    paint: tab => popup.set(tab?.dialog ? { key: tabKey(tab), dialog: tab.dialog, url: tab.url, held: deps.held(tab), answer: (accept, text) => deps.answer(tab, accept, text) } : null),
    open: tab => popup.release(tabKey(tab)),
  };
}

/** Who is asking: the host of a web page, the name of a file, or the address itself. */
function siteOf(url: string): string {
  try {
    const { host, protocol, pathname } = new URL(url);
    return host || (protocol === 'file:' ? decodeURIComponent(pathname.split('/').pop() ?? '') : '') || url;
  } catch { return url; }
}

export function createDialogPopup(): DialogPopup {
  const el = node('div', 'browser-dialog-layer');
  el.hidden = true;
  let drawn = '';
  /** Was the drawn popup on screen? A Chrome tab can cover the panel. */
  let seen = false;
  let released = '';
  let first: HTMLElement | null = null;
  let before: HTMLElement | null = null;

  const focusFirst = (): void => { if (first && el.getClientRects().length) first.focus({ preventScroll: true }); };

  /** Take focus from the whole panel, header included. Focus elsewhere, such as the composer, stays where it is. */
  function takeFocus(): void {
    const doc = el.ownerDocument;
    const at = doc.activeElement as HTMLElement | null;
    const area = el.closest('.browser-side-panel, .browser-window-shell') ?? doc.body;
    if (doc.hasFocus() && at && at !== doc.body && !area.contains(at)) return;
    before = at && at !== doc.body ? at : null;
    focusFirst();
  }

  function clear(): void {
    if (!drawn) return;
    drawn = '';
    const focused = el.contains(el.ownerDocument.activeElement);
    el.hidden = true;
    el.replaceChildren();
    first = null;
    if (focused && before?.isConnected) before.focus({ preventScroll: true });
    before = null;
  }

  function draw({ dialog, url, answer }: DialogRequest): void {
    const { type, message, defaultPrompt } = dialog;
    const box = node('div', 'browser-dialog');
    box.setAttribute('role', 'dialog');
    // Pressing the text keeps focus, and so Enter and Esc, in the popup.
    box.tabIndex = -1;
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', t('browser.panel.dialogAria'));
    const head = node('div', 'browser-dialog-head');
    const site = node('span', 'browser-dialog-site');
    const host = node('bdi', '', siteOf(url));
    host.dir = 'ltr';
    site.append(host);
    site.title = url;
    head.append(site, node('span', 'browser-dialog-kind', t(`browser.panel.dialog.${type}`)));
    box.append(head);
    if (message) box.append(node('div', 'browser-dialog-text', message));
    let field: HTMLInputElement | null = null;
    if (type === 'prompt') {
      field = node('input', 'modal-input');
      field.type = 'text';
      field.value = defaultPrompt ?? '';
      field.setAttribute('aria-label', message || t('browser.panel.dialog.prompt'));
      box.append(field);
    }
    const reply = (accept: boolean): void => {
      if (ok.disabled || Date.now() - answeredAt < REPEAT_MS) return;
      answeredAt = Date.now();
      const text = accept ? field?.value : undefined;
      // Older hosts do not number dialogs, so an identical prompt can follow without a redraw. Do not carry the previous answer over.
      if (field) field.value = defaultPrompt ?? '';
      answer(accept, text);
    };
    const buttons = node('div', 'modal-buttons');
    const ok = button(commonText('common.confirm'), 'btn btn-primary');
    ok.addEventListener('click', () => reply(true));
    if (type !== 'alert') {
      const cancel = button(commonText('common.cancel'), 'btn btn-ghost');
      cancel.addEventListener('click', () => reply(false));
      buttons.append(cancel);
    }
    buttons.append(ok);
    box.append(buttons);
    box.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Tab') {
        const stops = Array.from(box.querySelectorAll<HTMLElement>('input, button'));
        const next = stops.indexOf(event.target as HTMLElement) + (event.shiftKey ? -1 : 1);
        event.preventDefault();
        stops[(next + stops.length) % stops.length]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        reply(type === 'alert');
      } else if (event.key === 'Enter') {
        event.stopPropagation();
        // A key still held from the page must not answer. A focused button handles its own press.
        if (event.repeat) event.preventDefault();
        else if (event.target === field || event.target === box) { event.preventDefault(); reply(true); }
      }
    });
    el.replaceChildren(box);
    el.hidden = false;
    first = field ?? ok;
    takeFocus();
    field?.select();
  }

  // The dimmed page takes no clicks. Return focus to the popup instead of dropping it.
  el.addEventListener('mousedown', event => {
    if (event.target !== el) return;
    event.preventDefault();
    focusFirst();
  });

  return {
    el,
    set(request) {
      if (!request) { released = ''; clear(); return; }
      const { key, held, locked } = request;
      if (held && released !== key) { clear(); return; }
      released = key;
      const fresh = drawn !== key;
      if (fresh) { clear(); drawn = key; draw(request); }
      const visible = el.getClientRects().length > 0;
      if (visible && !seen && !fresh) takeFocus();
      seen = visible;
      for (const item of el.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) if (item.disabled !== Boolean(locked)) item.disabled = Boolean(locked);
    },
    release(key) { released = key; },
  };
}
