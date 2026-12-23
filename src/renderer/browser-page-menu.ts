// Wire the page context menu, More menu actions (zoom, find and print) and zoom badge.
// Open the shared context menu (context-menu.ts) at the position reported by the desktop via onPageMenu. While open, .lair-ctx-host[data-open]
// matches OVERLAYS in browser-cover.ts so a snapshot covers the live view. Selection calls only pageAction(tabId, token, item). The desktop retrieves URLs and text from its own table.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import { PREVIEW_PAGE_MENU_ITEMS, PREVIEW_WIDTHS, type PreviewPageMenu, type PreviewPageMenuItem, type PreviewZoomStep } from '../shared/preview-tab.js';
import { t } from '../shared/i18n/browser.js';
import { closeContextMenuIn, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { browserMenuKey, type BrowserMenuKey } from './browser-shortcuts.js';

/** Width choices (full, 1280, 768, 390). Pair label keys with shared PREVIEW_WIDTHS. Call set(width) with null for full width. Disable with the reason in block if present. */
const WIDTHS = [[null, 'browser.panel.widthFull'], [PREVIEW_WIDTHS.desktop, 'browser.panel.widthDesktop'], [PREVIEW_WIDTHS.tablet, 'browser.panel.widthTablet'], [PREVIEW_WIDTHS.phone, 'browser.panel.widthPhone']] as const;
/** Strip the legacy submenu marker because the shared menu draws its own. */
export const plainLabel = (label: string): string => label.replace(/\s*▸\s*$/, '');

export function widthMenuItem(label: string, current: number | null, block: string, set: (width: number | null) => void): MenuItem {
  return {
    label,
    submenu: WIDTHS.map(([width, key]): MenuItem => ({ label: t(key), checked: current === width, disabled: block || undefined, run: () => set(width) })),
  };
}

export interface PageMenuDeps {
  tab(): PreviewTab | undefined;
  /** Tab bridge or undefined if the tab or bridge is missing. The combined bridge strips remote tab prefixes before forwarding to the host. */
  bridge(tab: PreviewTab | undefined): PreviewBrowserBridge | undefined;
  /** Bridge for onPageMenu subscriptions. */
  events(): PreviewBrowserBridge | undefined;
  /** Panel root for the menu target and document. */
  root(): HTMLElement | undefined;
  /** Last surface generation reported by the desktop, or undefined if unknown. */
  gen(): number | undefined;
  /** Whether the browser view is visible (false if hidden, elsewhere or covered). */
  visible(): boolean;
  schedule(): void;
  openFind(): void;
  /** Insert selected text into the current conversation input via the panel's edit preview. */
  toChat(text: string, source?: { url: string; title: string }): void;
  /** Copy to this device's clipboard (browser clipboard on web). The caller reports failures in the notification bar. */
  copy(text: string): void;
  fail(reason: unknown): void;
}

const KNOWN: ReadonlySet<string> = new Set(PREVIEW_PAGE_MENU_ITEMS);

const ICONS: Partial<Record<PreviewPageMenuItem, string>> = {
  'link-new-tab': 'arrow-square-out', 'link-copy': 'copy', 'image-copy': 'copy', 'selection-copy': 'copy', back: 'caret-left', forward: 'caret-right', reload: 'arrows-clockwise', find: 'magnifying-glass',
};

/** Items with right-aligned shortcut hints. browser-shortcuts.ts supplies platform-specific labels. */
const KEYS: Partial<Record<PreviewPageMenuItem, BrowserMenuKey>> = { back: 'back', forward: 'forward', reload: 'reload', find: 'find', inspect: 'devtools' };

/** Group items by link, image, selection, navigation, find and inspect. */
const GROUPS: readonly (readonly PreviewPageMenuItem[])[] = [
  ['link-new-tab', 'link-copy'], ['image-save', 'image-copy'], ['selection-copy', 'selection-to-chat'], ['back', 'forward', 'reload'], ['find'], ['inspect'],
];

/** Open menus on page notifications. Return the cleanup function called when the panel tears down its rendering. */
export function wirePageMenu(deps: PageMenuDeps): () => void {
  const stop = deps.events()?.onPageMenu?.(event => open(event));
  function open(event: PreviewPageMenu): void {
    const tab = deps.tab();
    const root = deps.root();
    const bridge = deps.bridge(tab);
    if (!tab || !root?.isConnected || !bridge?.pageAction || tab.id !== event.tabId || !deps.visible()) return;
    // Reject stale documents if surface generations differ. Skip comparison if the current generation is unknown or the event has none (0 for remote notifications).
    const gen = deps.gen();
    if (gen !== undefined && event.gen !== 0 && event.gen !== gen) return;
    const wanted = new Set(event.items.filter(item => KNOWN.has(item)));
    const groups: MenuGroup[] = GROUPS.map(group => group.filter(item => wanted.has(item)).map((item): MenuItem => ({
      label: t(`browser.pageMenu.${item}`),
      icon: ICONS[item],
      shortcut: KEYS[item] ? browserMenuKey(KEYS[item]) : undefined,
      run: () => perform(event, item),
    }))).filter(group => group.length > 0);
    if (!groups.length) return;
    openContextMenu(groups, { x: event.x, y: event.y }, { source: 'mouse', doc: root.ownerDocument, target: root, label: t('browser.pageMenu.label') });
    // Notify immediately so the cover logic can overlay a snapshot on the next frame if the menu covers the view.
    deps.schedule();
  }
  function perform(event: PreviewPageMenu, item: PreviewPageMenuItem): void {
    const tab = deps.tab();
    const bridge = deps.bridge(tab);
    if (!tab || tab.id !== event.tabId || !bridge?.pageAction) return;
    // Copy event text directly to this device's clipboard during the click gesture without going through the bridge.
    // Only remote tabs carry text (all web tabs and remote tabs in a connected window). Local tabs omit it and use pageAction below.
    const text = item === 'link-copy' ? event.copy?.link : item === 'selection-copy' ? event.copy?.selection : undefined;
    if (text) { deps.copy(text); return; }
    void bridge.pageAction(tab.id, event.token, item).then(result => {
      if (result.find) deps.openFind();
      if (result.text) deps.toChat(result.text, result.source);
    }).catch(deps.fail);
  }
  return () => {
    stop?.();
    const root = deps.root();
    if (root) closeContextMenuIn(root);
  };
}

/** Panel inputs for menu wiring. Combine separate native view and remote image visibility checks here. */
export interface PagePanelMenuParts extends Omit<PageMenuDeps, 'visible' | 'copy'> {
  /** Whether the native browser view is visible. */
  viewShown(): boolean;
  /** Whether the current tab's remote image view is active. */
  relayShown(): boolean;
}

/** Wire the panel menu. Either visibility check suffices. Copy locally and show failures in the notification bar. Return a cleanup function. */
export function wirePagePanelMenu(parts: PagePanelMenuParts): () => void {
  const { viewShown, relayShown, ...rest } = parts;
  return wirePageMenu({
    ...rest,
    visible: () => viewShown() || relayShown(),
    copy: text => { void window.lair.copyText(text).catch(parts.fail); },
  });
}

/** Do nothing without bridge zoom support. If block is set (read-only device), show the reason without sending a request. Report failures via fail. */
export async function zoomPage(tab: PreviewTab, bridge: PreviewBrowserBridge | undefined, step: PreviewZoomStep, block: string, fail: (reason: unknown) => void): Promise<void> {
  if (!bridge?.zoom) return;
  if (block) { fail(block); return; }
  try { await bridge.zoom(tab.id, step); } catch (reason) { fail(reason); }
}

export async function printPage(tab: PreviewTab, bridge: PreviewBrowserBridge | undefined, fail: (reason: unknown) => void): Promise<void> {
  if (!bridge?.print) return;
  try { await bridge.print(tab.id); } catch (reason) { fail(reason); }
}

/** The desktop shows the saved PDF name in the tab notification bar. No extra UI notice on cancellation or failure (null). */
export async function savePdfPage(tab: PreviewTab, bridge: PreviewBrowserBridge | undefined, fail: (reason: unknown) => void): Promise<void> {
  if (!bridge?.savePdf) return;
  try { await bridge.savePdf(tab.id); } catch (reason) { fail(reason); }
}

/** Show the zoom button only away from 100% and with bridge zoom support. If blocked (read-only device), disable it and use the reason as its title. */
export function paintZoomBadge(badge: HTMLButtonElement, tab: PreviewTab | undefined, bridge: PreviewBrowserBridge | undefined, blocked = ''): void {
  const zoom = bridge && typeof bridge.zoom === 'function' ? tab?.zoom : undefined;
  const show = typeof zoom === 'number' && zoom !== 1;
  if (badge.hidden === show) badge.hidden = !show;
  if (!show) return;
  const percent = Math.round(zoom * 100);
  const text = `${percent}%`;
  const title = blocked || t('browser.zoom.badgeTitle', { percent });
  if (badge.textContent !== text) badge.textContent = text;
  if (badge.title !== title) { badge.title = title; badge.setAttribute('aria-label', title); }
  if (badge.disabled !== Boolean(blocked)) badge.disabled = Boolean(blocked);
}

/**
 * More menu page actions include find, zoom in, zoom out, reset to 100%, print and PDF. Omit unsupported bridge actions.
 * The panel sets canFind when the find bar is available. If blocked (e.g. read-only device), disable all three zoom actions and PDF with the reason, leaving find unchanged.
 */
export function pageMoreGroups(tab: PreviewTab, bridge: PreviewBrowserBridge | undefined, canFind: boolean, run: {
  zoom(step: PreviewZoomStep): void; find(): void; print(): void; pdf(): void;
}, blocked?: string): MenuGroup[] {
  if (!bridge) return [];
  const view: MenuItem[] = [];
  if (canFind) view.push({ label: t('browser.find.menu'), icon: 'magnifying-glass', shortcut: browserMenuKey('find'), run: () => run.find() });
  if (typeof bridge.zoom === 'function') {
    view.push({ label: t('browser.zoom.in'), shortcut: browserMenuKey('zoom-in'), disabled: blocked || undefined, run: () => run.zoom('in') });
    view.push({ label: t('browser.zoom.out'), shortcut: browserMenuKey('zoom-out'), disabled: blocked || undefined, run: () => run.zoom('out') });
    view.push({ label: t('browser.zoom.reset'), shortcut: browserMenuKey('zoom-reset'), disabled: blocked || (!tab.zoom || tab.zoom === 1 ? t('browser.zoom.already') : undefined), run: () => run.zoom('reset') });
  }
  const output: MenuItem[] = [];
  if (typeof bridge.print === 'function') output.push({ label: t('browser.page.print'), run: () => run.print() });
  if (typeof bridge.savePdf === 'function') output.push({ label: t('browser.page.pdf'), disabled: blocked || undefined, run: () => run.pdf() });
  return [view, output].filter(group => group.length > 0);
}
