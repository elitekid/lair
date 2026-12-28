import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** AppImage variables also reach terminals and other apps launched from Lair. */
export function appImagePath(): string | null {
  const { APPIMAGE, APPDIR } = process.env;
  if (process.platform !== 'linux' || !APPIMAGE || !isAbsolute(APPIMAGE) || !APPDIR) return null;
  try {
    // Keep the update helper and process utilities importable in plain Node.
    const { app } = require('electron') as typeof import('electron');
    if (!app?.isPackaged || !realpathSync(process.execPath).startsWith(realpathSync(APPDIR) + '/')) return null;
    const image = realpathSync(APPIMAGE);
    return statSync(image).isFile() ? image : null;
  } catch { return null; }
}

export function appExecutable(): string {
  return appImagePath() ?? process.execPath;
}

/**
 * Mount points of running AppImages with this file name, from /proc/mounts. The runtime mounts each launch as fuse.<file name>.
 * Chromium overwrites /proc/<pid>/environ, so APPIMAGE cannot identify another process. Keep self-contained for embedding in the Linux helper.
 */
export function appImageMounts(image: string, table: string): string[] {
  const type = 'fuse.' + image.slice(image.lastIndexOf('/') + 1);
  const found: string[] = [];
  for (const line of table.split('\n')) {
    // The table writes spaces, tabs and backslashes as three-digit octal escapes.
    const fields = line.split(' ').map(field => field.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))));
    if (fields[2] === type) found.push(fields[1]!);
  }
  return found;
}
