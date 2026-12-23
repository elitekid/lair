/**
 * Resolve icon paths relative to bundled dist/desktop. The build copies assets to dist/desktop/icons/ (assets/icon/SOURCE.md).
 */
import { join } from 'node:path';

const iconPath = (name: string): string => join(__dirname, 'icons', name);

/** Window icon. macOS uses the bundle or development Dock icon. */
export function windowIconPath(): string | undefined {
  if (process.platform === 'win32') return iconPath('app.ico');
  if (process.platform === 'linux') return iconPath('app.png');
  return undefined;
}

/** Notification icon. Windows and macOS use the system-provided app icon. */
export function notificationIconPath(): string | undefined {
  return process.platform === 'linux' ? iconPath('app.png') : undefined;
}

export function trayIconPath(): string {
  return iconPath('app.ico');
}

/** Dock icon for unpackaged macOS development builds. */
export function macDevDockIconPath(): string {
  return iconPath('mac-dock.png');
}
