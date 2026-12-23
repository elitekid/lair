import { screen, type BrowserWindow } from 'electron';

/** Tab fields provided by Tab in preview-browser.ts. */
export interface ZoomTargetTab {
  closed: boolean;
  suspended: boolean;
  remoteLease: unknown;
  shown: boolean;
  /** A popover or similar overlay hides the view behind a snapshot. Pointer input there belongs to the app. */
  covered: boolean;
  /** View bounds in window content DIPs, retained under snapshot overlays. */
  lastBounds: { x: number; y: number; width: number; height: number } | null;
  view: { webContents: { isDestroyed(): boolean; isFocused(): boolean } };
  info: { lastUsed: number };
}

/**
 * Route menu zoom (Cmd/Ctrl with =, - or 0) and Ctrl/Cmd+wheel to a tab.
 * Consider the most recently used visible tab excluding suspended and remotely leased tabs. Select it if active (panel signal or foreground separate window),
 * focused for keyboard input or under the pointer. Otherwise return undefined for app zoom. Read cursor position once per key or wheel event.
 * With null host (detached window), rely on keyboard focus alone because another window may cover the view.
 */
export function zoomTargetTab<T extends ZoomTargetTab>(tabs: Iterable<T>, active: boolean, host: BrowserWindow | null): T | undefined {
  let shown: T | undefined;
  for (const tab of tabs) {
    if (tab.closed || tab.suspended || tab.remoteLease || tab.view.webContents.isDestroyed() || !tab.shown) continue;
    if (!shown || tab.info.lastUsed > shown.info.lastUsed) shown = tab;
  }
  if (!shown || active || shown.view.webContents.isFocused()) return shown;
  // Hover suffices even before a panel click, such as after startup restoration.
  const box = shown.lastBounds;
  if (!box || shown.covered || !host || host.isDestroyed()) return undefined;
  const content = host.getContentBounds();
  const point = screen.getCursorScreenPoint();
  const x = point.x - content.x;
  const y = point.y - content.y;
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height ? shown : undefined;
}
