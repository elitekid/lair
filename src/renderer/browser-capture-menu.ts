/**
 * Lair browser address bar capture menu items for the viewport and a selected area, extracted from browser-panel.ts.
 * Match the row icons in the board capture menu (board-panel.ts). Omit shortcuts because
 * both actions attach to chat, while board-capture-browser and board-capture-browser-area add board cards.
 * Pass panel state (disabled reasons and actions) as arguments to avoid importing browser-panel.ts.
 */
import { openContextMenu, type MenuGroup } from './context-menu.js';
import { t } from '../shared/i18n/browser.js';

export interface BrowserCaptureMenuArgs {
  /** Reason viewport capture is disabled, or undefined */
  visibleBlock: string | undefined;
  /** Reason area capture is disabled, or undefined */
  areaBlock: string | undefined;
  visible: () => void;
  area: () => void;
}

export function browserCaptureMenuGroups(args: BrowserCaptureMenuArgs): MenuGroup[] {
  return [[
    { label: t('browser.panel.captureVisible'), icon: 'globe', disabled: args.visibleBlock, run: args.visible },
    { label: t('browser.panel.captureArea'), icon: 'crop', disabled: args.areaBlock, run: args.area },
  ]];
}

/** Open below the capture dropdown button. The shared menu leaves aria-expanded unset on its anchor, so set it to "true" for CSS highlighting while open and restore "false" on close. */
export function openBrowserCaptureMenu(args: BrowserCaptureMenuArgs, anchor: HTMLElement): void {
  const opened = openContextMenu(browserCaptureMenuGroups(args), anchor, { onClose: () => anchor.setAttribute('aria-expanded', 'false') });
  if (opened) anchor.setAttribute('aria-expanded', 'true');
}
