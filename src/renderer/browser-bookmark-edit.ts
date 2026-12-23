// Bookmark editor popover below the star.
// Name, URL, AI disclosure, Delete and Done. Enter saves. Esc discards edits but keeps new bookmarks.
// Edit only the original project and bookmark ID. Close on tab or project changes. Attach document handlers only while open.
import type { PreviewBookmark } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { bookmarkReasonText, type BookmarkStore } from './browser-library.js';
import { webChangeBlock } from './browser-web-library.js';
import { messageOf, node } from './util.js';
import { onInputOpenChange } from './view-only.js';

export interface BookmarkBubbleDeps {
  store: BookmarkStore;
  /** Mount inside the address bar wrapper below the star. */
  host(): HTMLElement | undefined;
  /** Restore focus to the star on close. */
  star(): HTMLElement | undefined;
  /** Close if the current project or tab differs from the initial one. */
  projectKey(): string;
  tabId(): string;
  composingKey(event: KeyboardEvent): boolean;
  schedule(): void;
  /** Message for rejected or failed saves and deletions. */
  notify(message: string): void;
}

export interface BookmarkBubble {
  /** An optional anchor such as a history row replaces the star for positioning and focus restoration. */
  open(bookmark: PreviewBookmark, anchor?: HTMLElement): void;
  close(restore?: boolean): void;
  isOpen(): boolean;
  /** Called by paint. Compare values only and close on tab or project changes or bookmark removal. */
  update(): void;
  dispose(): void;
}

export function createBookmarkBubble(deps: BookmarkBubbleDeps): BookmarkBubble {
  const el = node('div', 'browser-bookmark-bubble');
  el.hidden = true;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', t('browser.bookmarks.bubbleTitle'));
  const nameInput = node('input', 'browser-bookmark-input');
  nameInput.type = 'text';
  nameInput.maxLength = 300;
  nameInput.placeholder = t('browser.bookmarks.name');
  nameInput.setAttribute('aria-label', t('browser.bookmarks.name'));
  const urlInput = node('input', 'browser-bookmark-input');
  urlInput.type = 'text';
  urlInput.spellcheck = false;
  urlInput.placeholder = t('browser.bookmarks.url');
  urlInput.setAttribute('aria-label', t('browser.bookmarks.url'));
  const note = node('p', 'browser-bookmark-note', t('browser.bookmarks.aiNote'));
  const removeButton = node('button', 'btn btn-ghost browser-bookmark-remove', t('browser.bookmarks.remove'));
  removeButton.type = 'button';
  const doneButton = node('button', 'btn btn-primary browser-bookmark-done', t('browser.bookmarks.done'));
  doneButton.type = 'button';
  const actions = node('div', 'browser-bookmark-actions');
  actions.append(removeButton, doneButton);
  el.append(nameInput, urlInput, note, actions);

  /** Do not edit if the project, tab or bookmark differs from this initial snapshot. */
  let opened: { key: string; tabId: string; id: string; bookmark: PreviewBookmark; anchor?: HTMLElement } | null = null;
  let busy = false;
  let doc: Document | null = null;
  let disposed = false;
  let offGate: (() => void) | null = null;

  /** In read-only web windows, disable Delete and Done with explanatory tooltips and preserve input. */
  function syncGate(): void {
    const reason = webChangeBlock();
    removeButton.disabled = Boolean(reason);
    doneButton.disabled = Boolean(reason);
    removeButton.title = reason;
    doneButton.title = reason;
  }

  const onOutsideDown = (event: Event): void => {
    const target = event.target as Node | null;
    if (!target || el.contains(target) || deps.star()?.contains(target)) return;
    close(false);
  };

  /** Fit below the anchor or above if needed, within the window. Fall back to the star without an anchor. */
  function place(anchor: HTMLElement | undefined): void {
    if (!anchor) {
      for (const name of ['position', 'top', 'left', 'right', 'width'] as const) el.style[name] = '';
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const view = anchor.ownerDocument.defaultView;
    const innerWidth = view?.innerWidth ?? rect.right;
    const innerHeight = view?.innerHeight ?? rect.bottom;
    el.style.position = 'fixed';
    el.style.right = 'auto';
    el.style.width = `${Math.round(Math.min(320, innerWidth - 16))}px`;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const below = rect.bottom + 4;
    const top = below + height <= innerHeight - 8 ? below : rect.top - 4 - height;
    el.style.top = `${Math.round(Math.max(8, Math.min(top, innerHeight - height - 8)))}px`;
    el.style.left = `${Math.round(Math.max(8, Math.min(rect.left, innerWidth - width - 8)))}px`;
  }

  function close(restore = true): void {
    if (!opened) return;
    const anchor = opened.anchor;
    opened = null;
    busy = false;
    el.hidden = true;
    place(undefined);
    doc?.removeEventListener('pointerdown', onOutsideDown, true);
    doc = null;
    offGate?.();
    offGate = null;
    deps.schedule();
    if (restore) {
      if (anchor) { if (anchor.isConnected) anchor.focus(); } else deps.star()?.focus();
    }
  }

  function open(bookmark: PreviewBookmark, anchor?: HTMLElement): void {
    const host = deps.host();
    if (disposed || !host) return;
    if (opened) close(false);
    if (!el.isConnected || el.parentElement !== host) host.append(el);
    opened = { key: deps.projectKey(), tabId: deps.tabId(), id: bookmark.id, bookmark, ...(anchor ? { anchor } : {}) };
    nameInput.value = bookmark.title;
    urlInput.value = bookmark.url;
    el.hidden = false;
    place(anchor);
    doc = host.ownerDocument;
    doc.addEventListener('pointerdown', onOutsideDown, true);
    syncGate();
    offGate = onInputOpenChange(syncGate);
    deps.schedule();
    nameInput.focus();
    nameInput.select();
  }

  /** Done sends only changed fields to update and closes. On rejection, stay open and explain why. */
  async function finish(): Promise<void> {
    const current = opened;
    if (!current || busy || doneButton.disabled) return;
    const title = nameInput.value.trim();
    const url = urlInput.value.trim();
    const patch = { ...(title !== current.bookmark.title ? { title } : {}), ...(url && url !== current.bookmark.url ? { url } : {}) };
    if (!Object.keys(patch).length) { close(); return; }
    busy = true;
    try {
      const result = await deps.store.control({ action: 'update', id: current.id, ...patch }, current.key);
      if (disposed || opened !== current) return;
      if (result.ok) close(); else deps.notify(bookmarkReasonText(result.reason));
    } catch (reason) {
      if (!disposed && opened === current) deps.notify(t('browser.bookmarks.failed', { reason: messageOf(reason) }));
    } finally {
      if (opened === current) busy = false;
    }
  }

  async function remove(): Promise<void> {
    const current = opened;
    if (!current || busy || removeButton.disabled) return;
    busy = true;
    try {
      const result = await deps.store.control({ action: 'remove', id: current.id }, current.key);
      if (disposed || opened !== current) return;
      if (result.ok) close(); else deps.notify(bookmarkReasonText(result.reason));
    } catch (reason) {
      if (!disposed && opened === current) deps.notify(t('browser.bookmarks.failed', { reason: messageOf(reason) }));
    } finally {
      if (opened === current) busy = false;
    }
  }

  el.addEventListener('keydown', event => {
    if (deps.composingKey(event)) return;
    if (event.key === 'Escape') {
      // Discard only edits and close. Keep Esc from reaching the address bar or panel.
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && (event.target === nameInput || event.target === urlInput)) {
      event.preventDefault();
      event.stopPropagation();
      void finish();
    }
  });
  doneButton.addEventListener('click', () => { void finish(); });
  removeButton.addEventListener('click', () => { void remove(); });

  return {
    open,
    close,
    isOpen: () => opened !== null,
    update() {
      if (!opened) return;
      // During deletion, let remove close and restore focus even if the bookmark leaves the table first.
      if (deps.projectKey() !== opened.key || deps.tabId() !== opened.tabId || (!busy && !deps.store.byId(opened.id))) close(false);
      // Close if the anchor disappeared or its sheet closed and hid it.
      else if (opened.anchor && (!opened.anchor.isConnected || opened.anchor.getClientRects().length === 0)) close(false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      close(false);
      el.remove();
    },
  };
}
