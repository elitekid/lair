// Check for missing {local} fonts on every write in the isolated desktop preload (src/desktop/preload.ts imports this directly) and web bridge (src/web/bridge-theme.ts).
// The public page cannot register or replace this check. Screen commands and UI need no separate calls. Use only the DOM (window.queryLocalFonts), without Node or Electron.
// Only the renderer can enumerate installed fonts, so main process storage cannot perform this check.
import { normalizeLocalFontName, themeToken } from './theme-values.js';
import { installedFontLookup, localFontFamilies } from './local-fonts.js';
import type { ThemeRequest, ThemeResult } from '../shared/theme-catalog.js';

/** Map font keys to their local names. */
export function localNamesByKey(values: Record<string, unknown>): Map<string, string[]> {
  const wanted = new Map<string, string[]>();
  for (const [key, value] of Object.entries(values)) {
    if (themeToken(key)?.kind !== 'font' || !Array.isArray(value)) continue;
    const names = value.flatMap(entry => (typeof entry === 'object' && entry !== null && typeof (entry as { local?: unknown }).local === 'string' ? [normalizeLocalFontName((entry as { local: string }).local)] : []));
    if (names.length) wanted.set(key, names);
  }
  return wanted;
}

/** Keys whose font lists contain imported files ({file}). Files work without installation, so local names in those lists serve only as fallbacks. */
const hasFileEntry = (value: unknown): boolean => Array.isArray(value) && value.some(entry => typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'file'));

function namesToCheck(values: Record<string, unknown>): Map<string, string[]> {
  const wanted = localNamesByKey(values);
  for (const key of wanted.keys()) if (hasFileEntry(values[key])) wanted.delete(key);
  return wanted;
}

/**
 * Map keys with no usable font to missing names. Keep missing fallbacks if any file or installed name works,
 * as in [imported file, Malgun Gothic] from another OS. Return null if enumeration fails or the deadline (epoch ms) passes so the caller marks keys unchecked.
 * Read a fresh list once per save to catch recent removals and installations. Compare names ignoring case and Unicode normalization differences.
 */
export async function missingLocalFonts(values: Record<string, unknown>, deadline?: number): Promise<Map<string, string[]> | null> {
  return missingNames(namesToCheck(values), deadline);
}

async function missingNames(wanted: Map<string, string[]>, deadline?: number): Promise<Map<string, string[]> | null> {
  if (!wanted.size) return new Map();
  const installed = await localFontFamilies({ fresh: true, deadline });
  if (!Array.isArray(installed)) return null;
  const missing = new Map<string, string[]>();
  let has: ((name: string) => boolean) | undefined;
  for (const [key, names] of wanted) {
    if (wanted.size === 1 && names.length === 1) {
      const target = names[0].toLocaleLowerCase();
      if (!installed.some(family => family.toLocaleLowerCase() === target)) missing.set(key, names);
    } else {
      has ??= installedFontLookup(installed);
      if (!names.some(has)) missing.set(key, names);
    }
  }
  return missing;
}

/**
 * The preload's public theme.custom.request withholds keys marked font-missing for absent fonts or font-unchecked for unreadable lists.
 * A missed deadline also yields font-unchecked here. The preload's themeRequest checks the deadline immediately afterward and returns timed-out first.
 */
export async function heldLocalFonts(values: Record<string, unknown>, deadline?: number): Promise<Array<{ key: string; code: 'font-missing' | 'font-unchecked' }>> {
  return heldNames(namesToCheck(values), deadline);
}

async function heldNames(wanted: Map<string, string[]>, deadline?: number) {
  const found = await missingNames(wanted, deadline);
  const code = found === null ? 'font-unchecked' as const : 'font-missing' as const;
  return [...(found ?? wanted).keys()].map(key => ({ key, code }));
}

/**
 * Send one custom theme write after checking installed fonts. Shared by the desktop preload and web bridge.
 * Skip enumeration without {local} references. Keep rejected values in the request with preRejected so storage skips them but retains their staged assets.
 * This check uses deadline in epoch ms. send attaches the deadline to the outgoing request.
 */
export async function sendWithFontCheck(request: ThemeRequest, deadline: number | undefined, send: (request: ThemeRequest) => Promise<ThemeResult>): Promise<ThemeResult> {
  if (request.op !== 'set') return send(request);
  const asked = request.values ?? {};
  let held: Array<{ key: string; code: 'font-missing' | 'font-unchecked' }> = [];
  const wanted = namesToCheck(asked);
  if (wanted.size) {
    try { held = (await heldNames(wanted, deadline)).filter(item => Object.hasOwn(asked, item.key)); }
    catch { return { ok: false, code: 'internal' }; }
    // If enumeration times out, report the timeout, drop the resulting font-unchecked entries and retain only confirmed font-missing entries.
    if (deadline !== undefined && Date.now() >= deadline) {
      const missing = held.filter(item => item.code === 'font-missing');
      return { ok: false, code: 'timed-out', ...(missing.length ? { rejected: missing } : {}) };
    }
  }
  if (!held.length) return send(request);
  if (Object.keys(asked).every(key => held.some(item => item.key === key))) return { ok: false, code: 'bad-value', rejected: held };
  const result = await send({ ...request, preRejected: held });
  // Include UI rejections even on failures such as unknown-theme or timed-out. Deduplicate font-missing entries echoed by storage from preRejected.
  const later = (result.rejected ?? []).filter(item => !held.some(own => own.key === item.key && own.code === item.code));
  return { ...result, rejected: [...held, ...later] };
}
