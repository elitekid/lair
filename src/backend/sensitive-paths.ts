// Sensitive locations excluded from file previews both inside and outside the workspace.
// Check resolved paths after realpath. Compare lowercase paths on case-insensitive filesystems (macOS and Windows).
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { insideKey, withinKey, type PathPlatform } from './path-compare';

export const SENSITIVE_MESSAGE = '민감한 위치라 열지 않았어.';

/** Home-relative locations for macOS, Windows and Linux on all platforms. Missing locations simply never match. */
const HOME_RELATIVE = [
  '.ssh', '.gnupg', '.aws', '.docker', '.netrc', '.npmrc', '.config/gh',
  'Library/Keychains', '.claude', '.codex', '.grok', '.lair',
  'Library/Safari', 'Library/Cookies',
  // Cloud and engine login data.
  '.kube', '.config/gcloud', 'AppData/Roaming/gcloud', '.gemini', '.qwen', '.kiro', '.config/opencode',
];
const BROWSERS = ['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware', 'Arc', 'Firefox'];
/** Windows browser defaults differ from macOS (Edge under Microsoft/Edge and Firefox under Mozilla). */
const WINDOWS_BROWSERS = ['AppData/Local/Microsoft/Edge', 'AppData/Roaming/Mozilla', 'AppData/Local/Mozilla'];
const APP_DATA_PARENTS = ['Library/Application Support', 'AppData/Local', 'AppData/Roaming'];
const WINDOWS_SECRETS = ['AppData/Local/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Credentials',
  'AppData/Local/Microsoft/Protect', 'AppData/Roaming/Microsoft/Protect'];
const LINUX_BROWSERS = ['.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge', '.mozilla'];
const DATA_RELATIVE = ['engine-homes', 'secrets', 'remote'];

function realOr(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** True only when nothing is at the path. A link limit or permission error is not absence. */
function absent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) === undefined; } catch { return false; }
}

/** Lowercase paths on case-insensitive platforms. */
function folded(path: string, platform: PathPlatform): string {
  return platform === 'darwin' || platform === 'win32' ? path.toLowerCase() : path;
}

/** Resolving sensitive locations requires dozens of synchronous disk calls. To avoid stalling startup during bulk file listings,
 * briefly reuse lists for the same home, data directory and platform. New links take effect after this interval. */
const TARGETS_TTL_MS = 30_000;
// Reuse only for listing checks. Always recheck before opening files to catch recently changed links.
// keys holds precomputed containment keys for case-folded targets, excluding nulls.
const targetCache = new Map<string, { at: number; folded: string[]; keys: string[] }>();

interface SensitiveOptions { home?: string; dataDir?: string; platform?: PathPlatform; reuse?: boolean }

/** Case-normalized sensitive paths and keys. Rebuild on every call unless reuse is set. */
function sensitiveTargets(options: SensitiveOptions, platform: PathPlatform): { folded: string[]; keys: string[] } {
  const home = options.home ?? homedir();
  const key = `${platform}\0${home}\0${options.dataDir ?? ''}`;
  const cached = options.reuse ? targetCache.get(key) : undefined;
  if (cached && Date.now() - cached.at < TARGETS_TTL_MS) return cached;
  const targets = new Set<string>();
  const homes = new Set([home, realOr(home)]);
  for (const base of homes) {
    for (const rel of [...HOME_RELATIVE, ...WINDOWS_SECRETS, ...WINDOWS_BROWSERS, ...LINUX_BROWSERS]) targets.add(join(base, rel));
    for (const parent of APP_DATA_PARENTS) for (const name of BROWSERS) targets.add(join(base, parent, name));
  }
  if (options.dataDir) for (const base of new Set([options.dataDir, realOr(options.dataDir)])) {
    for (const rel of DATA_RELATIVE) targets.add(join(base, rel));
  }
  // If a sensitive location is a link, block its resolved destination too. Most listed locations are absent and
  // already in the set, and asking first costs far less than a thrown realpath error.
  for (const target of [...targets]) if (!absent(target)) targets.add(realOr(target));
  const list = [...targets].map(target => folded(target, platform));
  const keys = list.map(target => insideKey(target, platform)).filter((value): value is string => value !== null);
  const entry = { at: Date.now(), folded: list, keys };
  targetCache.set(key, entry);
  return entry;
}

/**
 * Identify tool result images (png, jpg, gif, webp) such as browser captures in the app data directory under engine-homes/<engine home>/…/tool-results/.
 * Exempt only these images from sensitive file-open checks. Inline reply images also undergo header checks. Keep text results and other engine home locations containing login files blocked.
 */
export function isToolResultFile(realPath: string, dataDir: string | undefined): boolean {
  if (!dataDir || !/\.(?:png|jpe?g|gif|webp)$/i.test(realPath)) return false;
  for (const base of new Set([dataDir, realOr(dataDir)])) {
    const parts = relative(base, realPath).split(sep);
    if (parts[0] === 'engine-homes' && parts.length >= 4 && parts.slice(2, -1).includes('tool-results') && !parts.includes('..')) return true;
  }
  return false;
}

/** Containment keys of the sensitive locations, for checks that run natively (native/checkpoints). */
export function sensitiveKeys(options: SensitiveOptions = {}): string[] {
  return sensitiveTargets(options, options.platform ?? process.platform).keys;
}

/** Is this resolved path at or inside a sensitive location? home is the user home and dataDir is the app data directory. */
export function sensitivePath(realPath: string, options: SensitiveOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const subject = folded(realPath, platform);
  const subjectKey = insideKey(subject, platform);
  if (subjectKey === null) return false;
  return sensitiveTargets(options, platform).keys.some(target => withinKey(target, subjectKey, true, platform));
}

/**
 * Folder picker check covering sensitive locations, descendants and ancestors (e.g. ~/.config contains ~/.config/gcloud).
 * Resolve the list once at construction, refreshing unless reuse is set. The returned function performs no per-folder disk checks.
 * Use reuse only for listing scans. Share the list for the same home and data directory for 30 seconds.
 */
export function sensitiveFolderCheck(options: SensitiveOptions = {}): (realPath: string) => boolean {
  const platform = options.platform ?? process.platform;
  const { keys } = sensitiveTargets(options, platform);
  return realPath => {
    const subjectKey = insideKey(folded(realPath, platform), platform);
    if (subjectKey === null) return false;
    return keys.some(target => withinKey(target, subjectKey, true, platform) || withinKey(subjectKey, target, true, platform));
  };
}
