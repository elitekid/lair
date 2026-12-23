/** Node-only file access shared by lair-theme (protocol.ts) and the remote gateway's /lair/web/theme/ route. Requires no Electron APIs. */
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ICON_PACK_EXTENSIONS } from '../logic/icon-pack';
import { requireAssets } from './assets-native';
import { THEME_VIDEO_TYPES, THEME_FONT_EXTENSIONS, THEME_IMAGE_EXTENSIONS } from '../shared/theme-catalog';

export const THEME_FILE_TYPES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', ttf: 'font/ttf', otf: 'font/otf', woff2: 'font/woff2', json: 'application/json', ...THEME_VIDEO_TYPES };

export interface ThemeFileTarget { path: string[]; name: string }

/** The caller must close the open file. */
export interface ThemeFileOpen { handle: FileHandle; size: number; type: string }

const videoExtensions = Object.keys(THEME_VIDEO_TYPES);

function validTarget(parts: string[], extensions: readonly string[], global = false): boolean {
  if (parts.length !== (global ? 1 : 2)) return false;
  const id = global ? '' : parts[0];
  const name = parts[parts.length - 1];
  if (typeof id !== 'string' || typeof name !== 'string') return false;
  return requireAssets().themeTarget(id, global, name, extensions);
}

/**
 * Map the kind and path segments to a relative path under the data directory's themes folder. Return null for invalid input.
 * img, font and icons take [theme ID, name]. target takes only [name].
 */
export function themeFileTarget(kind: string, parts: string[]): ThemeFileTarget | null {
  if (kind === 'target' && validTarget(parts, THEME_IMAGE_EXTENSIONS, true)) return { path: ['targets', 'images'], name: parts[0] };
  if (kind === 'img' && validTarget(parts, THEME_IMAGE_EXTENSIONS)) return { path: [parts[0], 'images'], name: parts[1] };
  if (kind === 'font' && validTarget(parts, THEME_FONT_EXTENSIONS)) return { path: [parts[0], 'fonts'], name: parts[1] };
  if (kind === 'icons' && validTarget(parts, ICON_PACK_EXTENSIONS)) return { path: [parts[0], 'icons'], name: parts[1] };
  return null;
}

/** Background videos take [theme ID, name] and are served only via local lair-theme URLs. Keep them out of themeFileTarget, which also serves HTTP. */
export function themeVideoTarget(parts: string[]): ThemeFileTarget | null {
  return validTarget(parts, videoExtensions) ? { path: [parts[0], 'videos'], name: parts[1] } : null;
}

/** Open once per request without scanning directories. Return null on failure, symlinks or non-regular files. */
export async function openThemeFile(root: string, target: ThemeFileTarget): Promise<ThemeFileOpen | null> {
  let handle: FileHandle | null = null;
  try {
    // Check the root and intermediate directories with lstat on every request to reject symlinks.
    let at = root;
    for (const part of ['', ...target.path]) {
      at = part ? join(at, part) : at;
      const info = await lstat(at);
      if (!info.isDirectory() || info.isSymbolicLink()) return null;
    }
    // Reject a final symlink too and check that the real path stays inside the theme folder before opening. Windows lacks O_NOFOLLOW.
    const file = join(at, target.name);
    if ((await lstat(file)).isSymbolicLink()) return null;
    if (!(await realpath(file)).startsWith(`${await realpath(root)}${sep}`)) return null;
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const opened: ThemeFileOpen = { handle, size: info.size, type: THEME_FILE_TYPES[target.name.slice(target.name.lastIndexOf('.') + 1)] ?? 'application/octet-stream' };
    handle = null;
    return opened;
  } catch { return null; } finally { await handle?.close().catch(() => undefined); }
}
