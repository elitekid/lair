import type { BrowserWindow, WebContents } from 'electron';

/**
 * Map each BrowserWindow frame to its renderer page (the WebContentsView's webContents).
 * The frame's default webContents is empty. Preview browsers, update notifications and remote screen settings use the frame to find the page here.
 * Only main-window.ts writes on frame creation or active page changes within a window. WeakMap releases entries with their frames.
 */
const screens = new WeakMap<BrowserWindow, WebContents>();

/** Record the active renderer page for this frame. */
export function bindScreenPage(window: BrowserWindow, contents: WebContents): void {
  screens.set(window, contents);
}

/** Return the frame's renderer page. Unregistered auxiliary windows such as standalone browsers use their own webContents. */
export function screenContentsOf(window: BrowserWindow): WebContents {
  return screens.get(window) ?? window.webContents;
}

/** Minimal interface for focus and zoom so preview browser input can operate without knowing the window. */
export function screenHostOf(window: BrowserWindow): { isDestroyed(): boolean; isFocused(): boolean; webContents: WebContents } {
  return { isDestroyed: () => window.isDestroyed(), isFocused: () => window.isFocused(), webContents: screenContentsOf(window) };
}
