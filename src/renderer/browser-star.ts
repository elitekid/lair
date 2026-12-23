// Render and handle the star at the right end of the address bar. Moved intact from browser-panel.ts with unchanged behavior.
// The panel creates ui.star and the popover. Access a subset of current panel UI through readers supplied once via setStarDeps.
import type { PreviewTab } from '../shared/contracts.js';
import type { BookmarkBubble } from './browser-bookmark-edit.js';
import { bookmarkReasonText, type BookmarkStore } from './browser-library.js';
import { webChangeBlock } from './browser-web-library.js';
import { icon } from './icon-render.js';
import { messageOf } from './util.js';
import { t } from '../shared/i18n/browser.js';

/** Subset of panel UI read by the star button. */
export interface StarUi {
  key: string;
  star: HTMLButtonElement;
  bookmarks: BookmarkStore;
  bubble: BookmarkBubble;
}

/** Deferred panel getters read current values. Read again after awaiting. */
export interface StarDeps {
  /** Current panel UI or null when absent. */
  panelUi: () => StarUi | null;
  currentTab: () => PreviewTab | undefined;
  /** Project key for bookmark lookup, or '' for web windows, remote computer tabs or missing bridge methods. */
  bookmarkKey: (tab: PreviewTab | undefined) => string;
  toast: (message: string, duration?: number) => void;
}

let starDeps: StarDeps | null = null;

export function setStarDeps(deps: StarDeps): void {
  starDeps = deps;
}

function star(): StarDeps {
  if (!starDeps) throw new Error('star deps not set');
  return starDeps;
}

const currentTab = () => star().currentTab();
const bookmarkKey = (tab: PreviewTab | undefined) => star().bookmarkKey(tab);
const toast = (message: string, duration?: number) => star().toast(message, duration);

/** True while adding via the star to prevent duplicate additions. */
let starBusy = false;

const webUrl = (url: string): boolean => url.startsWith('http://') || url.startsWith('https://');

/** Show the star only on local HTTP(S) tabs and fill it for bookmarked URLs. Tab notification paint adds just one URL lookup. */
export function paintStar(tab: PreviewTab | undefined) {
  const ui = star().panelUi();
  if (!ui) return;
  ui.bookmarks.watch(bookmarkKey(tab));
  const url = tab?.url ?? '';
  const usable = ui.bookmarks.available() && webUrl(url);
  const on = usable && ui.bookmarks.has(url);
  if (ui.star.hidden === usable) {
    ui.star.hidden = !usable;
    ui.star.parentElement?.classList.toggle('has-star', usable);
  }
  const label = t(on ? 'browser.bookmarks.starOn' : 'browser.bookmarks.star');
  if (ui.star.classList.contains('is-on') !== on) {
    ui.star.classList.toggle('is-on', on);
    ui.star.setAttribute('aria-label', label);
    ui.star.innerHTML = icon(on ? 'star-fill' : 'star', 14);
  }
  // Disable the star in read-only web mode and explain in a tooltip because bookmarks cannot be changed.
  const viewOnly = webChangeBlock();
  const off = Boolean(viewOnly);
  if (ui.star.disabled !== off) ui.star.disabled = off;
  const title = viewOnly || label;
  if (ui.star.title !== title) ui.star.title = title;
  ui.bubble.update();
}

/**
 * Star button or ⌘D / Ctrl+D. Add the current URL and title if absent, fill the star only after save confirmation and open the edit popover.
 * For existing bookmarks just open the popover without deleting. On rejection (full, too-long, unsupported, etc.), show the reason in a notification instead.
 */
export async function toggleBookmark() {
  const ui = star().panelUi();
  if (!ui || starBusy) return;
  const tab = currentTab();
  const store = ui.bookmarks;
  if (!tab || !store.available() || !webUrl(tab.url)) return;
  const viewOnly = webChangeBlock();
  if (viewOnly) { toast(viewOnly, 4000); return; }
  const existing = store.find(tab.url);
  if (existing) { ui.bubble.open(existing); return; }
  const key = ui.key;
  const url = tab.url;
  const tabId = tab.id;
  starBusy = true;
  try {
    const result = await store.control({ action: 'add', url, title: (tab.title && tab.title !== 'about:blank' ? tab.title : url).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') }, key);
    if (!result.ok) { toast(bookmarkReasonText(result.reason), 5000); return; }
    // Skip opening the popover if the tab or project changed while waiting. The bookmark is already saved.
    const live = star().panelUi();
    if (!live || live.key !== key || currentTab()?.id !== tabId) return;
    const saved = result.bookmark ?? store.find(url);
    if (saved) live.bubble.open(saved);
  } catch (reason) {
    toast(t('browser.bookmarks.failed', { reason: messageOf(reason) }), 5000);
  } finally {
    starBusy = false;
  }
}
