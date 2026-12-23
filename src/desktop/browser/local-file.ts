// Preview browser file:// access permits only regular files inside the working directory.
// Check containment with realpath and path.relative, avoiding string prefix comparisons.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const isFileUrl = (url: string): boolean => /^file:/i.test(url);

const DRIVE_PATH = /^[a-z]:[\\/]/i;
const UNC_PATH = /^\\\\[^\\]+\\[^\\]+/;
// Use 127.0.0.1 for win32 UNC localhost servers because WHATWG file URLs strip localhost on round trips.
const UNC_LOCALHOST = /^([\\/]{2})localhost(?=[\\/])/i;
const uncSafe = (path: string): string => (process.platform === 'win32' ? path.replace(UNC_LOCALHOST, '$1127.0.0.1') : path);

/**
 * Return a file URL for file addresses and absolute paths or null to continue with web URL handling.
 * On other systems, Windows drive and UNC paths resolve to nonexistent local files and fileInside rejects them.
 */
export function fileAddressOf(input: string): string | null {
  const text = input.trim();
  if (isFileUrl(text)) return text;
  const drive = DRIVE_PATH.test(text);
  const unc = UNC_PATH.test(text);
  if (!drive && !unc && !text.startsWith('/')) return null;
  try {
    if (process.platform === 'win32' || (!drive && !unc)) return pathToFileURL(uncSafe(text)).href;
    if (drive) return pathToFileURL(`/${text.replace(/\\/g, '/')}`).href;
    return new URL(`file:${text.replace(/\\/g, '/')}`).href;
  } catch { return null; }
}

/** Return the real file URL for regular files under folder, preserving query and hash. Otherwise return null. */
export function fileInside(fileUrl: string, folder: string): string | null {
  if (!folder) return null;
  try {
    const parsed = new URL(fileUrl);
    if (parsed.protocol !== 'file:') return null;
    const realTarget = realpathSync.native(fileURLToPath(parsed));
    const realFolder = realpathSync.native(uncSafe(folder));
    if (!statSync(realTarget).isFile()) return null;
    const rel = relative(realFolder, realTarget);
    if (rel === '' || /^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel)) return null;
    const opened = pathToFileURL(realTarget);
    opened.search = parsed.search;
    opened.hash = parsed.hash;
    return opened.href;
  } catch { return null; }
}

/** Allow file requests for documents, frames, images and scripts only inside the tab's working folder in non-guest windows. */
export const fileRequestAllowed = (url: string, folder: string | undefined, guest: boolean): boolean =>
  !guest && folder !== undefined && fileInside(url, folder) !== null;
