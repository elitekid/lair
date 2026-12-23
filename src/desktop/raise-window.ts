import { app, type BrowserWindow } from 'electron';
import { testHidden } from './test-hidden';

/**
 * Raise the work window receiving a card after successful capture or recording. Skip cancellations and failures.
 * Restore minimized windows. On macOS activate the app to switch across Spaces or full-screen apps.
 * On Windows focus alone may only flash the taskbar behind another app. Temporarily enable always-on-top while preserving existing pins.
 * Linux window managers, especially Wayland compositors, can block focus stealing and leave the window visible in the background.
 */
export function raiseWindow(window: BrowserWindow): void {
  if (testHidden() || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  // Windows isFocused checks only in-app activation and can be true after focus() behind another app. Always perform the temporary raise.
  if (process.platform === 'win32' && !window.isAlwaysOnTop()) {
    window.setAlwaysOnTop(true);
    window.focus();
    window.setAlwaysOnTop(false);
    return;
  }
  window.focus();
}
