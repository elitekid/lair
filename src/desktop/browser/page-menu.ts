import { Menu, type BrowserWindow, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { t } from '../../shared/i18n/desktop';
import type { PreviewPageMenuItem } from '../../shared/preview-tab';

/**
 * Page context menu helpers independent of Electron state.
 * Handle manual opening evidence, menu records (token, document generation, layout and scroll), item selection and native text editing menus.
 * preview-browser.ts owns tab state and handles event wiring and execution.
 */

/** Maximum selected text length retained in characters. */
export const MENU_TEXT_LIMIT = 10_000;
/** Lifetime of manual right-click evidence. */
export const HUMAN_BASIS_MS = 1000;
/** Maximum link URL length retained in characters. */
const LINK_LIMIT = 4096;
/** Read scroll once in isolation without exposing anything to the main page world. */
export const MENU_SCROLL_EXPRESSION = '({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })';

/** Record external right-clicks, menu keys or Shift+F10 with the current intervention generation in humanGen. */
export interface HumanBasis { kind: 'mouse' | 'key'; doc: number; humanGen: number; at: number }

/** Require matching document and intervention generation within 1 second. */
export const humanBasisValid = (basis: HumanBasis | null, doc: number, humanGen: number, now: number): basis is HumanBasis =>
  basis !== null && basis.doc === doc && basis.humanGen === humanGen && now - basis.at <= HUMAN_BASIS_MS;

/** Window DIP layout and effective zoom must match menu opening for coordinate actions. */
export interface MenuLayout { x: number; y: number; width: number; height: number; factor: number }
export const layoutKey = (bounds: { x: number; y: number; width: number; height: number }, factor: number): MenuLayout => ({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, factor });
export const sameMenuLayout = (a: MenuLayout, b: MenuLayout): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && Math.abs(a.factor - b.factor) <= 0.001;

/** Main keeps the menu record on the tab. Use only stored URLs and text, ignoring UI-supplied values. */
export interface PageMenuRecord {
  token: string;
  doc: number;
  surfaceGen: number;
  layout: MenuLayout;
  /** Menu scroll or null if unavailable or layout changed during reading. Null disables coordinate actions. */
  scroll: { x: number; y: number } | null;
  /** Preserve original params.x and params.y as view DIP for page APIs separately from app menu coordinates. */
  page: { x: number; y: number };
  link?: string;
  image?: string;
  selection?: string;
  items: PreviewPageMenuItem[];
}

const webUrl = (value: string): boolean => /^https?:\/\//i.test(value);

export interface PageMenuFacts { link?: string; image?: string; hasImage: boolean; selection?: string }

/**
 * Extract only stored facts. Copy any nonempty link but require web URLs for new tabs and image saving.
 */
export function pageMenuFacts(params: Pick<Electron.ContextMenuParams, 'linkURL' | 'srcURL' | 'mediaType' | 'selectionText'>): PageMenuFacts {
  const link = params.linkURL && params.linkURL.length <= LINK_LIMIT ? params.linkURL : undefined;
  const hasImage = params.mediaType === 'image';
  const image = hasImage && webUrl(params.srcURL) ? params.srcURL : undefined;
  // Trim trailing newlines from triple-clicked paragraphs and surrounding whitespace for both copy and conversation insertion.
  const trimmed = params.selectionText.trim();
  const selection = trimmed ? trimmed.slice(0, MENU_TEXT_LIMIT).replace(/[\uD800-\uDBFF]$/, '') : undefined;
  return { ...(link ? { link } : {}), ...(image ? { image } : {}), hasImage, ...(selection ? { selection } : {}) };
}

/** List available actions in order. Include image saving only for tabs qualifying for humanDownload. */
export function pageMenuItems(facts: PageMenuFacts, state: { canGoBack: boolean; canGoForward: boolean; humanDownload: boolean }): PreviewPageMenuItem[] {
  const items: PreviewPageMenuItem[] = [];
  if (facts.link) {
    if (webUrl(facts.link)) items.push('link-new-tab');
    items.push('link-copy');
  }
  if (facts.image && state.humanDownload) items.push('image-save');
  if (facts.hasImage) items.push('image-copy');
  if (facts.selection) items.push('selection-copy', 'selection-to-chat');
  if (state.canGoBack) items.push('back');
  if (state.canGoForward) items.push('forward');
  items.push('reload', 'find', 'inspect');
  return items;
}

/** Native text editing calls the view's contents directly because roles may target the app UI. */
export function popupEditMenu(contents: WebContents, params: Electron.ContextMenuParams, window: BrowserWindow | null): void {
  const flags = params.editFlags;
  const act = (run: (target: WebContents) => void) => (): void => { if (!contents.isDestroyed()) run(contents); };
  const template: MenuItemConstructorOptions[] = [
    { label: t('desktop.menu.role.undo'), enabled: flags.canUndo, click: act(target => target.undo()) },
    { label: t('desktop.menu.role.redo'), enabled: flags.canRedo, click: act(target => target.redo()) },
    { type: 'separator' },
    { label: t('desktop.menu.role.cut'), enabled: flags.canCut, click: act(target => target.cut()) },
    { label: t('desktop.menu.role.copy'), enabled: flags.canCopy, click: act(target => target.copy()) },
    { label: t('desktop.menu.role.paste'), enabled: flags.canPaste, click: act(target => target.paste()) },
    { label: t('desktop.contextMenu.pasteAsPlain'), enabled: flags.canPaste, click: act(target => target.pasteAndMatchStyle()) },
    { type: 'separator' },
    { label: t('desktop.menu.role.selectAll'), enabled: flags.canSelectAll, click: act(target => target.selectAll()) },
  ];
  const menu = Menu.buildFromTemplate(template);
  // Pass frame on macOS for Writing Tools, autocomplete and Services. Preserve sourceType on Windows and Linux as in app editing menus.
  const place = process.platform === 'darwin' ? (params.frame ? { frame: params.frame } : {}) : { sourceType: params.menuSourceType };
  menu.popup({ ...place, ...(window && !window.isDestroyed() ? { window } : {}) });
}
