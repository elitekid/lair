// List installed fonts through Chromium's window.queryLocalFonts in the renderer.
// The main process grants local-fonts to the workspace. On denial, return an empty list with permission-denied without throwing.
// Deduplicate and sort by family name. Paginate hundreds or thousands of families with offset and nextOffset.

import { normalizeLocalFontName } from './theme-values.js';

export type LocalFontsReason = 'permission-denied' | 'unsupported' | 'failed';
export interface LocalFontsPage {
  fonts: string[];
  /** Total number of font families. */
  total: number;
  offset: number;
  /** Next offset if more families remain. */
  nextOffset?: number;
  /** Reason the query failed. When present, fonts is empty. */
  reason?: LocalFontsReason;
}

interface LocalFontData { family?: unknown }
type QueryLocalFonts = () => Promise<LocalFontData[]>;

/** Display cache with expiry checked on read, without a timer. Font save approvals always use a fresh query. */
const CACHE_MS = 30_000;
let cache: { at: number; families: string[] } | null = null;
/** Keep one queryLocalFonts call alive until completion even if a caller times out. Later callers reuse it to avoid overlapping queries. */
let query: Promise<string[] | LocalFontsReason> | null = null;
/** Fresh callers share the next query scheduled after the current one finishes. */
let nextFresh: Promise<string[] | LocalFontsReason> | null = null;

function reasonOf(error: unknown): LocalFontsReason {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError' ? 'permission-denied' : 'failed';
}

/** Default wait limit. Fail before the renderer command times out if queryLocalFonts is slow in an unfocused window. */
const READ_LIMIT_MS = 6_000;

async function readFamiliesNow(): Promise<string[] | LocalFontsReason> {
  const read = (window as unknown as { queryLocalFonts?: QueryLocalFonts }).queryLocalFonts;
  if (typeof read !== 'function') return 'unsupported';
  try {
    const found = await read.call(window);
    const families = new Set<string>();
    for (const font of found) {
      if (typeof font.family !== 'string') continue;
      const name = normalizeLocalFontName(font.family);
      if (name) families.add(name);
    }
    return [...families].sort((a, b) => a.localeCompare(b));
  } catch (error) {
    return reasonOf(error);
  }
}

function startQuery(): Promise<string[] | LocalFontsReason> {
  if (!query) {
    query = readFamiliesNow().then(result => {
      if (Array.isArray(result)) cache = { at: Date.now(), families: result };
      return result;
    }).finally(() => { query = null; });
  }
  return query;
}

/** Earlier queries may miss intervening installs or removals. Wait for any pending query to finish, then query once more. */
function freshQuery(): Promise<string[] | LocalFontsReason> {
  if (!query) return startQuery();
  nextFresh ??= query.then(() => { nextFresh = null; return startQuery(); });
  return nextFresh;
}

export interface LocalFontsReadOptions {
  /** Bypass the cache for a fresh read when approving writes. */
  fresh?: boolean;
  /** Wait until this deadline (epoch ms), then return failed while the query continues. The caller (preload themeRequest) rechecks the deadline to identify timeouts. */
  deadline?: number;
}

/** Return all installed family names in NFC form or a failure code. Concurrent callers share one query. */
export async function localFontFamilies(options: LocalFontsReadOptions = {}): Promise<string[] | LocalFontsReason> {
  if (!options.fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.families;
  const wait = Math.min(READ_LIMIT_MS, options.deadline === undefined ? READ_LIMIT_MS : options.deadline - Date.now());
  if (wait <= 0) return 'failed';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([options.fresh ? freshQuery() : startQuery(), new Promise<LocalFontsReason>(resolve => { timer = setTimeout(() => resolve('failed'), wait); })]);
  } finally { clearTimeout(timer); }
}

/** Normalize family names for comparison across case, Unicode normalization forms and surrounding whitespace. */
export const fontNameKey = (name: string): string => normalizeLocalFontName(name).toLocaleLowerCase();
export const hasInstalledFont = (installed: string[], name: string): boolean => { const key = fontNameKey(name); return installed.some(family => fontNameKey(family) === key); };

/** Both names are trimmed and NFC-normalized. Scan a response up to the match and resume there on the next search. */
export function installedFontLookup(installed: string[]): (name: string) => boolean {
  const seen = new Set<string>();
  let next = 0;
  return name => {
    const key = name.toLocaleLowerCase();
    if (seen.has(key)) return true;
    while (next < installed.length) {
      const family = installed[next++].toLocaleLowerCase();
      seen.add(family);
      if (family === key) return true;
    }
    return false;
  };
}

/** Return one page with a limit of 1–500 families (default 100). */
export async function localFontsPage(offset = 0, limit = 100): Promise<LocalFontsPage> {
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const size = Math.min(500, Math.max(1, Number.isInteger(limit) ? limit : 100));
  const families = await localFontFamilies();
  if (!Array.isArray(families)) return { fonts: [], total: 0, offset: start, reason: families };
  const fonts = families.slice(start, start + size);
  const next = start + fonts.length;
  return { fonts, total: families.length, offset: start, ...(next < families.length ? { nextOffset: next } : {}) };
}
