/**
 * Pure custom theme functions for format and range checks, normalization, CSS values, contrast, parsing and migration.
 * Shared by the main process before saving, the renderer for contrast and remote filtering before web delivery. No file I/O or Electron dependencies.
 */
import {
  THEME_BG_AREAS, THEME_BG_BLUR, THEME_BG_DEFAULT, THEME_BG_FITS, THEME_BG_OPACITY, THEME_BG_POSITIONS, THEME_FILE_FORMAT, THEME_FORMAT_VERSION,
  THEME_FILE_MAP_LIMITS, THEME_FONT_EXTENSIONS, THEME_IMAGE_EXTENSIONS, THEME_LIMITS, THEME_TARGETS_FORMAT, THEME_TARGET_KINDS, THEME_TOKENS,
  type ThemeBackground, type ThemeBgArea, type ThemeFile, type ThemeFontEntry, type ThemeFontFile, type ThemeRejectCode, type ThemeState,
  type ThemeTargetItem, type ThemeTargetsFile, type ThemeTokenRow, type ThemeValue, type ThemeValueMap, type ThemeIconsRef, type ThemeIconSource,
  THEME_VIDEO_TYPES, type ThemeVideoExtension, type ThemeWindowVideo,
} from '../shared/theme-catalog';
import { checkIconSource, HEX_COLOR, isIconCount, isIconName, isIconPackName } from './icon-pack';
import { themeFileVersion } from './theme-version';
import { readThemeScene, type ScenePlan } from './theme-scene';

// Generated Pruv table. native/build.mjs checks every combination.
const themeImport = '0021';
const themeChannel = '00001000';
const themeList = '1000';
const themeName = '10000000';
const themeNumber = '00000000311131110000000000002111';
const themePaint = '0021';
const themeFont = '0023002300001111';
const themeArea = '0611';
const themePosition = '0000000000003211';
const themeIdentity = '00000000000000000001000100000001';
const themeFontInfo = '00000000000000000000000000000001';
const themeIcons = '00000001';
const themeVideoHead = '0211';
const themeText = '00001112';
const themeRgb = '00110000002200000212000000000000';
const themeRange = '00000100';
const themeKey = '00001001';

const TOKENS = new Map<string, ThemeTokenRow>(THEME_TOKENS.map(row => [row.key, row]));
export const themeToken = (key: string): ThemeTokenRow | undefined => TOKENS.get(key);

// ---- Name and ID formats ----
export const isThemeId = (value: unknown): value is string => typeof value === 'string' && /^t-[0-9a-z]{12}$/.test(value);
export const isHashName = (value: unknown, extensions: readonly string[]): value is string =>
  typeof value === 'string' && new RegExp(`^[0-9a-f]{16}\\.(?:${extensions.join('|')})$`).test(value);
export const isImageName = (value: unknown): value is string => isHashName(value, THEME_IMAGE_EXTENSIONS);
export const isFontName = (value: unknown): value is string => isHashName(value, THEME_FONT_EXTENSIONS);
export const isFontId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
/** Stored video names use a 16-character hash with .mp4 or .webm. In theme.json, video.file includes the videos/ prefix. */
export const isVideoName = (value: unknown): value is string => isHashName(value, Object.keys(THEME_VIDEO_TYPES));
export const isVideoFile = (value: unknown): value is string => typeof value === 'string' && value.startsWith('videos/') && isVideoName(value.slice('videos/'.length));
export const videoExtensionOf = (file: string): ThemeVideoExtension => (file.endsWith('.webm') ? 'webm' : 'mp4');

/** Strip directories and control characters from the original filename. Return null if nothing remains. */
export function cleanVideoName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, THEME_LIMITS.videoNameMax).replace(/[\uD800-\uDBFF]$/, '').trim();
  return name || null;
}

// Generated from Pruv. The UI and storage share file references and warning order.
const videoRef = '00000000000000000000000000000010';
const backgroundMedia = '0000000000001112';
const backgroundSource = '00000000000000000000000011111112';

/** Window background video field in theme.json and packages, or null if malformed. */
export function readThemeWindowVideo(raw: unknown): ThemeWindowVideo | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { file, name, bytes } = raw as Record<string, unknown>;
  const clean = cleanVideoName(name);
  const size = typeof bytes === 'number' ? bytes : NaN;
  const slot = Number(isVideoFile(file)) * 16 + Number(!!clean) * 8 + Number(Number.isInteger(size)) * 4
    + Number(size > 0) * 2 + Number(size > THEME_LIMITS.videoFileBytes);
  return videoRef[slot] === '1' ? { file: file as string, name: clean!, bytes: size } : null;
}

/** Desktop or web playback URL for the window background video. Pass video.file as file. */
export const themeVideoUrl = (themeId: string, file: string, web = false): string => `${web ? '/lair/web/theme/' : 'lair-theme://'}video/${themeId}/${file.slice('videos/'.length)}`;
const HOST_LIMIT = 64;
const TARGET_LIMIT = 128;
const HOST = new RegExp(`^(?:local|h-[0-9A-Za-z_-]{1,${HOST_LIMIT}})$`);
const TARGET_ID = new RegExp(`^[0-9A-Za-z_.:-]{1,${TARGET_LIMIT}}$`);
export const isTargetHost = (value: unknown): value is string => typeof value === 'string' && HOST.test(value);
export const isTargetRef = (value: unknown): value is string => typeof value === 'string' && TARGET_ID.test(value);

/** Return the trimmed name if it contains 1–40 characters and no control characters, otherwise null. */
export function cleanThemeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  const large = name.length > THEME_LIMITS.nameMax;
  const slot = Number(!name) * 4 + Number(large) * 2 + Number(!large && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name));
  return themeName[slot] === '1' ? name : null;
}

export function importNameStem(base: string, suffixLength: number): string {
  return base.slice(0, THEME_LIMITS.nameMax - suffixLength).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/** For case-insensitive import name collisions, append " (2)", " (3)", etc. and shorten the base to fit 40 characters. Shared by storage imports and UI suggestions. */
export function themeImportName(base: string, names: readonly string[]): string {
  const taken = new Set(names.map(name => name.toLocaleLowerCase()));
  let name = base;
  let index = 0;
  for (;;) {
    const step = Number(themeImport[Number(taken.has(name.toLocaleLowerCase())) * 2 + Number(index > 0)]);
    if (!step) return name;
    index += step;
    const suffix = ` (${index})`;
    name = importNameStem(base, suffix.length) + suffix;
  }
}

// ---- Colors ----
export interface Rgba { r: number; g: number; b: number; a: number }
const LOWER_RGB = /^#[0-9a-f]{6}$/;

// Centralize conversion of common AI-generated CSS forms (rgb()/rgba(), "8px", "0.5", "bottom right") to accepted values here.
// Split regexes so each separator is consumed once to limit backtracking.
const RGB_FN = /^rgba?\(([^()]{1,60})\)$/i;
const NUM = /^\d{1,3}(?:\.\d{1,6})?$|^\.\d{1,6}$/;
function rgbFunctionToHex(value: string): string | null {
  const m = RGB_FN.exec(value.trim());
  if (!m) return null;
  const inner = m[1].trim();
  // Keep comma syntax (r, g, b[, a]) separate from space syntax (r g b [/ a]). A slash separates three channels from one alpha value.
  const comma = inner.includes(',');
  const slash = inner.indexOf('/');
  const head = slash < 0 ? inner : inner.slice(0, slash).trimEnd();
  const channels = comma ? inner.split(',').map(t => t.trim()) : head.split(/\s+/);
  const rule = themeRgb[Number(comma) * 16 + Number(slash >= 0) * 8 + Number(slash !== inner.lastIndexOf('/')) * 4 +
    Number(channels.length === 3) * 2 + Number(channels.length === 4)];
  if (rule === '0') return null;
  const [r, g, b] = channels.slice(0, 3).map(t => (NUM.test(t) ? Number(t) : NaN));
  if ([r, g, b].some(n => themeChannel[Number(Number.isFinite(n)) * 4 + Number(n < 0) * 2 + Number(n > 255)] === '0')) return null;
  let a = 1;
  if (rule === '2') {
    const alpha = comma ? channels[3] : inner.slice(slash + 1).trim();
    const pct = alpha.endsWith('%');
    const t = pct ? alpha.slice(0, -1) : alpha;
    if (!NUM.test(t)) return null;
    a = Math.max(0, Math.min(1, Number(t) / (pct ? 100 : 1)));
  }
  return formatColor({ r, g, b, a });
}
/** Parse numeric strings such as "8px", "0.5" and " 12 ". Strip px only with allowPx for lengths and blur. Leave other strings unchanged. */
export function coerceNumberText(value: unknown, allowPx = false): unknown {
  if (typeof value !== 'string') return value;
  const bounded = value.length <= 24;
  const t = bounded ? value.trim() : '';
  const rule = themeText[Number(bounded) * 4 + Number(allowPx) * 2 + Number(allowPx && t.toLowerCase().endsWith('px'))];
  if (rule === '0') return value;
  const body = rule === '2' ? t.slice(0, -2).trimEnd() : t;
  return /^-?\d+(?:\.\d+)?$/.test(body) ? Number(body) : value;
}
/** Reduce positions such as "bottom right" or "center top" to the single keyword the app accepts. Regardless of order, prefer top/bottom, then left/right, then center alone. */
export function coercePositionText(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const words = value.trim().toLowerCase().split(/\s+/);
  let vertical: string | undefined;
  let edge: string | undefined;
  let known = true;
  for (const word of words) {
    if (!(THEME_BG_POSITIONS as readonly string[]).includes(word)) { known = false; break; }
    if (word === 'top' || word === 'bottom') vertical ??= word;
    if (word !== 'center') edge ??= word;
  }
  const rule = themePosition[Number(words.length >= 2) * 8 + Number(known) * 4 + Number(!!vertical) * 2 + Number(!!edge)];
  return rule === '1' ? vertical : rule === '2' ? edge : rule === '3' ? 'center' : value;
}

/** Accept only #rgb, #rgba, #rrggbb, #rrggbbaa and rgb()/rgba() expressions. Otherwise return null. */
export function parseColor(value: unknown): Rgba | null {
  if (typeof value !== 'string') return null;
  if (!HEX_COLOR.test(value)) {
    const hex = rgbFunctionToHex(value);
    return hex ? parseColor(hex) : null;
  }
  if (value.length === 7) {
    const rgb = parseInt(value.slice(1), 16);
    return { r: rgb >> 16, g: (rgb >> 8) & 255, b: rgb & 255, a: 1 };
  }
  let hex = value.slice(1).toLowerCase();
  if (hex.length <= 4) hex = [...hex].map(ch => ch + ch).join('');
  if (hex.length === 6) hex += 'ff';
  const n = (at: number): number => parseInt(hex.slice(at, at + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: n(6) / 255 };
}

const two = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
export const formatColor = (c: Rgba): string => `#${two(c.r)}${two(c.g)}${two(c.b)}${two(c.a * 255)}`;
/** Normalize to lowercase #rrggbbaa or return null for invalid formats. */
export function normalizeColor(value: unknown): string | null {
  if (typeof value === 'string' && LOWER_RGB.test(value)) return value + 'ff';
  const c = parseColor(value);
  return c ? formatColor(c) : null;
}

/** Composite the foreground over an assumed opaque background. */
export function compositeOver(top: Rgba, base: Rgba): Rgba {
  const a = top.a;
  return { r: top.r * a + base.r * (1 - a), g: top.g * a + base.g * (1 - a), b: top.b * a + base.b * (1 - a), a: 1 };
}

export function luminance(c: Rgba): number {
  const lin = (v: number): number => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}
/** Compute the WCAG text contrast ratio after alpha compositing over the background. Return null for invalid colors. */
export function contrastRatio(foreground: string, background: string): number | null {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (!fg || !bg) return null;
  return contrastOfRgba(fg, compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 }));
}
/** Measure WCAG contrast on an opaque background after compositing the text color with its alpha. */
function contrastOfRgba(foreground: Rgba, base: Rgba): number {
  const a = luminance(compositeOver(foreground, base));
  const b = luminance(base);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// ---- Value validation ----
export type ThemeCheck = { ok: true; value: ThemeValue } | { ok: false; code: ThemeRejectCode };
const bad = (code: ThemeRejectCode): ThemeCheck => ({ ok: false, code });
const FONT_LOCAL = /^[\p{L}\p{N} _.-]+$/u;
/** Trim local font names and normalize to NFC for installation checks, character and length validation, and storage. */
export const normalizeLocalFontName = (name: string): string => name.trim().normalize('NFC');

function checkFont(value: unknown, fontFiles: Record<string, ThemeFontFile>): ThemeCheck {
  if (!Array.isArray(value) || themeList[Number(!value.length) * 2 + Number(value.length > THEME_LIMITS.fontListMax)] === '0') return bad('bad-format');
  const out: ThemeFontEntry[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return bad('bad-format');
    const keys = Object.keys(entry);
    if (keys.length !== 1) return bad('bad-format');
    const item = entry as Record<string, unknown>;
    const local = keys[0] === 'local';
    const name = local && typeof item.local === 'string' ? normalizeLocalFontName(item.local) : '';
    const valid = !!name && name.length <= THEME_LIMITS.fontLocalNameMax && FONT_LOCAL.test(name);
    const file = keys[0] === 'file' && isFontId(item.file) ? item.file : undefined;
    const step = themeFont[Number(local) * 8 + Number(valid) * 4 + Number(!!file) * 2 + Number(!!file && Object.hasOwn(fontFiles, file))];
    if (step === '0') return bad('bad-format');
    if (step === '2') return bad('font-missing');
    out.push(step === '1' ? { local: name } : { file: file! });
  }
  return { ok: true, value: out };
}

const fileIconPair = '0000000000000012';
const fileIconMap = '0322222211111111';
const mapErrors = [null, 'unknown-icon', 'bad-format', 'out-of-range'] as const;
/** Parse "hwp=file-doc, .abc=star" into an extension-to-icon map. Collect malformed pairs in bad and unrecognized icon names in unknown. */
export function parseFileIconMap(text: string): { map: Record<string, string>; bad: boolean; unknown: boolean } {
  const map: Record<string, string> = {};
  let bad = false;
  let unknown = false;
  for (const part of text.split(',')) {
    if (!part.trim()) continue;
    const at = part.indexOf('=');
    const pair = at >= 0 && part.indexOf('=', at + 1) < 0;
    const ext = pair ? part.slice(0, at).trim().toLowerCase().replace(/^\./, '') : '';
    const name = pair ? part.slice(at + 1).trim() : '';
    const valid = ext.length <= THEME_FILE_MAP_LIMITS.extMax && /^[a-z0-9][a-z0-9_-]*$/.test(ext);
    const action = fileIconPair[Number(pair) * 8 + Number(valid) * 4 + Number(!!name) * 2 + Number(isIconName(name))];
    if (action === '0') bad = true;
    else if (action === '1') unknown = true;
    else map[ext] = name;
  }
  return { map, bad, unknown };
}

/** Normalize text or an extension-to-icon object to a single string sorted by extension. */
function checkFileMap(value: unknown): ThemeCheck {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    if (!isObject(value)) return bad('bad-format');
    const parts: string[] = [];
    for (const [key, name] of Object.entries(value)) {
      if (typeof name !== 'string' || /[,=]/.test(key) || /[,=]/.test(name)) return bad('bad-format');
      parts.push(key + '=' + name);
    }
    text = parts.join(',');
  }
  const parsed = parseFileIconMap(text);
  const entries = parsed.unknown || parsed.bad ? [] : Object.entries(parsed.map);
  const slot = Number(parsed.unknown) * 8 + Number(parsed.bad) * 4 + Number(!entries.length) * 2
    + Number(entries.length > THEME_FILE_MAP_LIMITS.pairs);
  const error = mapErrors[Number(fileIconMap[slot])];
  if (error) return bad(error);
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return { ok: true, value: entries.map(([ext, name]) => `${ext}=${name}`).join(',') };
}

// Length and blur require integers. Opacity and scale allow fractions. Read error precedence from the same generated table.
function numberStep(value: unknown, integer: boolean, min: number, max: number): string {
  const n = typeof value === 'number' ? value : NaN;
  const epsilon = integer ? 0 : 1e-9;
  return themeNumber[Number(integer) * 16 + Number(Number.isFinite(n)) * 8 + Number(Number.isInteger(n)) * 4
    + Number(n < min - epsilon) * 2 + Number(n > max + epsilon)];
}

/** Validate and normalize a value against one row. Font files must appear in the theme's fonts table. */
export function checkThemeValue(row: ThemeTokenRow, value: unknown, fontFiles: Record<string, ThemeFontFile> = {}, color?: string): ThemeCheck {
  switch (row.kind) {
    case 'color': {
      const normalized = color === undefined ? normalizeColor(value) : color;
      const faint = !!normalized && row.minAlpha !== undefined && parseInt(normalized.slice(7), 16) / 255 < row.minAlpha - 1e-9;
      const action = themePaint[Number(!!normalized) * 2 + Number(faint)];
      if (action === '0') return bad('bad-format');
      return action === '1' ? bad('contrast-low') : { ok: true, value: normalized! };
    }
    case 'length':
    case 'number': {
      const integer = row.kind === 'length';
      const n = coerceNumberText(value, integer) as number;
      const action = numberStep(n, integer, row.min ?? 0, row.max ?? 0);
      if (action === '0') return bad('bad-format');
      if (action === '1') return bad('out-of-range');
      if (action === '2') return { ok: true, value: n };
      const step = row.step ?? 0.01;
      const snapped = Math.round(Math.round(n / step) * step * 1e6) / 1e6;
      return { ok: true, value: Math.min(row.max ?? snapped, Math.max(row.min ?? snapped, snapped)) };
    }
    case 'enum':
      return typeof value === 'string' && (row.options ?? []).includes(value) ? { ok: true, value } : bad('bad-format');
    case 'font':
      return checkFont(value, fontFiles);
    case 'filemap':
      return checkFileMap(value);
  }
}

type ColorBatch = (values: string[]) => string[];

// Keep renderer use independent of the desktop module. Only send bounded
// hex candidates, in one call per map, preserving row and warning order.
function colorBatch(entries: Array<[string, unknown]>, convert?: ColorBatch): string[] | undefined {
  if (!convert || !entries.length) return;
  const candidates = entries.map(([, value]) => typeof value === 'string' && value.length <= 9 && value[0] === '#' ? value : '');
  const colors = candidates.some(Boolean) ? convert(candidates) : [];
  // Native hex conversion excludes rgb()/rgba() inputs.
  return entries.map(([, value], i) => candidates[i] ? colors[i] ?? ''
    : typeof value === 'string' ? rgbFunctionToHex(value) ?? '' : '');
}

export interface ThemePatchResult { applied: ThemeValueMap; rejected: Array<{ key: string; code: ThemeRejectCode }> }
/** Validate each patch entry by public name and put only normalized, accepted values in applied. */
export function checkThemePatch(patch: Record<string, unknown>, fontFiles: Record<string, ThemeFontFile> = {}, convert?: ColorBatch): ThemePatchResult {
  const applied: ThemeValueMap = {};
  const rejected: ThemePatchResult['rejected'] = [];
  const entries = Object.entries(patch);
  const colors = colorBatch(entries, convert);
  for (const [i, [key, value]] of entries.entries()) {
    const row = themeToken(key);
    if (!row) { rejected.push({ key, code: 'unknown-key' }); continue; }
    const checked = checkThemeValue(row, value, fontFiles, colors?.[i]);
    if (checked.ok) applied[key] = checked.value; else rejected.push({ key, code: checked.code });
  }
  return { applied, rejected };
}

/** Format CSS values by preserving colors and keywords, adding px to lengths, stringifying numbers and quoting font names. The UI appends fallback fonts. */
export function cssValueOf(row: ThemeTokenRow, value: ThemeValue): string {
  if (row.kind === 'length') return `${value}px`;
  if (row.kind === 'font') return (value as ThemeFontEntry[]).map(entry => ('local' in entry ? `"${entry.local}"` : `"lair-f-${entry.file}"`)).join(', ');
  return String(value);
}

// ---- Backgrounds ----
const areaPolicy = (area: ThemeBgArea | 'target'): number => Number(themeArea[Number(area === 'target') * 2 + Number(area === 'window')]);
const opacityLimit = (policy: number): number => (policy & 4 ? THEME_BG_OPACITY.windowMax : THEME_BG_OPACITY.otherMax);
export const bgOpacityMax = (area: ThemeBgArea | 'target'): number => opacityLimit(areaPolicy(area));

/** Round background image opacity to two decimal places for both storage and contrast checks. */
export const roundBgOpacity = (value: number): number => Math.round(value * 100) / 100;

/**
 * Validate one background against defaults and return rejected field names. The caller supplies image and source.
 * Only target backgrounds keep an unblurred source. Remove it from window and region backgrounds even when present in base.
 */
export function checkBackgroundFields(patch: { opacity?: unknown; fit?: unknown; position?: unknown; blur?: unknown }, area: ThemeBgArea | 'target', base: ThemeBackground = THEME_BG_DEFAULT)
  : { ok: true; bg: ThemeBackground } | { ok: false; field: string; code: ThemeRejectCode } {
  const bg: ThemeBackground = { ...base };
  const media = areaPolicy(area);
  if (!(media & 1)) delete bg.source;
  if (!(media & 2)) delete bg.video;
  patch = { ...patch, opacity: coerceNumberText(patch.opacity), blur: coerceNumberText(patch.blur, true), position: coercePositionText(patch.position) };
  if (patch.opacity !== undefined) {
    const action = numberStep(patch.opacity, false, THEME_BG_OPACITY.min, opacityLimit(media));
    if (action === '0' || action === '1') return { ok: false, field: 'opacity', code: action === '0' ? 'bad-format' : 'out-of-range' };
    bg.opacity = roundBgOpacity(patch.opacity as number);
  }
  if (patch.fit !== undefined) {
    if (typeof patch.fit !== 'string' || !(THEME_BG_FITS as readonly string[]).includes(patch.fit)) return { ok: false, field: 'fit', code: 'bad-format' };
    bg.fit = patch.fit as ThemeBackground['fit'];
  }
  if (patch.position !== undefined) {
    if (typeof patch.position !== 'string' || !(THEME_BG_POSITIONS as readonly string[]).includes(patch.position)) return { ok: false, field: 'position', code: 'bad-format' };
    bg.position = patch.position as ThemeBackground['position'];
  }
  if (patch.blur !== undefined) {
    const action = numberStep(patch.blur, true, THEME_BG_BLUR.min, THEME_BG_BLUR.max);
    if (action === '0' || action === '1') return { ok: false, field: 'blur', code: action === '0' ? 'bad-format' : 'out-of-range' };
    bg.blur = patch.blur as number;
  }
  return { ok: true, bg };
}

// ---- File parsing and migration (warn and discard unknown keys) ----
/**
 * lossy is set when saving value again would lose stored data, so callers must not rewrite the source file.
 * 'files' means references to asset files were lost, so those files must not be cleaned up either. 'values' covers everything else.
 */
export type ThemeParse<T> = { status: 'ok'; value: T; warnings: string[]; lossy?: 'values' | 'files' } | { status: 'format-newer' } | { status: 'load-failed' };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether parsing lost any entry of a stored map. An absent map loses nothing. */
const droppedEntries = (raw: unknown, kept: object): boolean => raw != null && (!isObject(raw) || Object.keys(raw).length !== Object.keys(kept).length);

/** MIGRATIONS[n] converts raw version n to version n+1. The table is empty while only version 1 exists. */
const MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {};
function upgrade(raw: Record<string, unknown>, from: number): Record<string, unknown> | null {
  let current = raw;
  for (let version = from; version < THEME_FORMAT_VERSION; version += 1) {
    const step = MIGRATIONS[version];
    if (!step) return null;
    current = step(current);
  }
  return current;
}
function readEnvelope(raw: unknown, format?: string): { source: Record<string, unknown> } | { status: 'load-failed' | 'format-newer' } {
  if (!isObject(raw)) return { status: 'load-failed' };
  const shaped = (format === undefined || raw.format === format)
    && (format !== THEME_TARGETS_FORMAT || (typeof raw.revision === 'number' && Array.isArray(raw.items)));
  const action = themeFileVersion(raw.formatVersion, THEME_FORMAT_VERSION, shaped);
  if (action === 0) return { status: 'load-failed' };
  if (action === 1) return { status: 'format-newer' };
  const source = action === 2 ? upgrade(raw, raw.formatVersion as number) : raw;
  return source ? { source } : { status: 'load-failed' };
}

export function themeKeyMatches(row: ThemeTokenRow | undefined, scheme: 'both' | 'per'): row is ThemeTokenRow {
  return themeKey[Number(!!row) * 4 + Number(row?.scheme === 'both') * 2 + Number(scheme === 'both')] === '1';
}

function readValues(raw: unknown, scheme: 'both' | 'per', where: string, fonts: Record<string, ThemeFontFile>, warnings: string[], convert: ColorBatch): ThemeValueMap {
  const out: ThemeValueMap = {};
  if (!isObject(raw)) return out;
  const entries = Object.entries(raw);
  const colors = colorBatch(entries, convert);
  for (const [i, [key, value]] of entries.entries()) {
    const row = themeToken(key);
    if (!themeKeyMatches(row, scheme)) { warnings.push(`unknown-key:${where}.${key}`); continue; }
    const checked = checkThemeValue(row, value, fonts, colors?.[i]);
    if (checked.ok) out[key] = checked.value; else warnings.push(`bad-value:${where}.${key}`);
  }
  return out;
}

const isImageRange = (value: unknown): value is readonly [number, number] =>
  Array.isArray(value) && value.length === 2 && value.every(item => Number.isInteger(item) && item >= 0 && item <= 255) && value[0] <= value[1];

function readBackground(raw: unknown, area: ThemeBgArea | 'target', warnings: string[], where: string): ThemeBackground | null {
  if (!isObject(raw)) return null;
  const image = raw.image === null || raw.image === undefined ? null : isImageName(raw.image) ? raw.image : undefined;
  if (image === undefined) { warnings.push(`bad-value:${where}.image`); return null; }
  const checked = checkBackgroundFields(raw, area);
  if (!checked.ok) { warnings.push(`bad-value:${where}.${checked.field}`); return null; }
  // Read video only for window backgrounds with a first-frame image.
  const candidate = area === 'window' && image && raw.video !== undefined ? readThemeWindowVideo(raw.video) : null;
  const media = backgroundMedia[Number(area === 'window') * 8 + Number(raw.video !== undefined) * 4 + Number(!!image) * 2 + Number(!!candidate)];
  if (media === '1') warnings.push(`bad-value:${where}.video`);
  const video = media === '2' ? candidate : null;
  // Older records lack image brightness ranges. Ignore malformed ranges so contrast checks use the full 0–255 range. Omit ranges for video backgrounds.
  const rangeValue = image && !video && isImageRange(raw.range) ? raw.range : undefined;
  const range = themeRange[Number(!!image) * 4 + Number(!!video) * 2 + Number(!!rangeValue)] === '1'
    ? [rangeValue![0], rangeValue![1]] as const : null;
  // Read unblurred filenames only for blurred target backgrounds. Warn and discard invalid names, using image as the source for blur changes.
  const distinct = area === 'target' && !!image && checked.bg.blur > 0 && isImageName(raw.source) && raw.source !== image;
  const original = backgroundSource[Number(area === 'target') * 16 + Number(raw.source !== undefined) * 8
    + Number(!!image) * 4 + Number(checked.bg.blur > 0) * 2 + Number(distinct)];
  if (original === '1') warnings.push(`bad-value:${where}.source`);
  const source = original === '2' ? raw.source as string : null;
  return { ...checked.bg, image, ...(range ? { range } : {}), ...(source ? { source } : {}), ...(video ? { video } : {}) };
}

/**
 * Return null if any font asset reference (ID, filename or notice field) is unreadable. Dropping a row could leave valid files unreferenced
 * and subject to garbage collection. As on import, use the ID if only family is missing. Treat an absent table as empty.
 */
function readFonts(raw: unknown, warnings: string[]): Record<string, ThemeFontFile> | null {
  const out: Record<string, ThemeFontFile> = {};
  if (raw === undefined) return out;
  if (!isObject(raw)) { warnings.push('bad-value:fonts'); return null; }
  for (const [id, item] of Object.entries(raw)) {
    const row = isObject(item) ? item : {};
    const notice = row.notice == null || isFontId(row.notice);
    const family = row.family === undefined || typeof row.family === 'string';
    const fields = typeof row.weight === 'number' && typeof row.style === 'string' && typeof row.license === 'string' && typeof row.source === 'string';
    const slot = Number(isFontId(id)) * 16 + Number(isFontName(row.file)) * 8 + Number(notice) * 4 + Number(family) * 2 + Number(fields);
    if (themeFontInfo[slot] !== '1') { warnings.push(`bad-value:fonts.${id}`); return null; }
    const font = row as unknown as ThemeFontFile;
    out[id] = {
      file: font.file, family: (typeof font.family === 'string' ? font.family : id).slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''), weight: font.weight, style: font.style.slice(0, 20), license: font.license.slice(0, 40).replace(/[\uD800-\uDBFF]$/, ''),
      source: font.source.slice(0, THEME_LIMITS.fontSourceMax), ...(font.notice !== undefined ? { notice: font.notice as string | null } : {}),
    };
  }
  return out;
}

/** Read imported icon metadata from theme.json. Return undefined if absent and warn before dropping malformed data. The UI rechecks the bundle itself. */
function readIconsRef(raw: unknown, warnings: string[]): ThemeIconsRef | undefined {
  if (raw === undefined) return undefined;
  const sources = isObject(raw) && Array.isArray(raw.sources) && isIconCount(raw.sources.length) ? raw.sources.map(checkIconSource) : [null];
  const slot = Number(isObject(raw) && isIconPackName(raw.file)) * 4 + Number(isObject(raw) && isIconCount(raw.count)) * 2
    + Number(sources.every(Boolean));
  if (themeIcons[slot] !== '1') {
    warnings.push('bad-value:icons');
    return undefined;
  }
  const ref = raw as ThemeIconsRef;
  return { file: ref.file, count: ref.count, sources: sources as ThemeIconSource[] };
}

/** Parse theme.json or history files. Report format-newer for newer versions and load-failed for malformed data. */
export function parseThemeFile(raw: unknown, expectedId: string | undefined, convert: ColorBatch, scenePlan: ScenePlan): ThemeParse<ThemeFile> {
  const envelope = readEnvelope(raw, THEME_FILE_FORMAT);
  if ('status' in envelope) return envelope;
  const { source } = envelope;
  const name = cleanThemeName(source.name);
  const validRevision = typeof source.revision === 'number' && Number.isInteger(source.revision) && source.revision >= 0;
  const identity = Number(isThemeId(source.id)) * 16 + Number(!!expectedId) * 8 + Number(source.id === expectedId) * 4
    + Number(!!name) * 2 + Number(validRevision);
  if (themeIdentity[identity] !== '1') return { status: 'load-failed' };
  const warnings: string[] = [];
  const fonts = readFonts(source.fonts, warnings);
  if (!fonts) return { status: 'load-failed' };
  const backgrounds: ThemeFile['backgrounds'] = {};
  if (isObject(source.backgrounds)) {
    for (const [area, value] of Object.entries(source.backgrounds)) {
      if (!(THEME_BG_AREAS as readonly string[]).includes(area)) { warnings.push(`unknown-key:backgrounds.${area}`); continue; }
      const bg = readBackground(value, area as ThemeBgArea, warnings, `backgrounds.${area}`);
      if (bg) backgrounds[area as ThemeBgArea] = bg;
    }
  }
  const theme: ThemeFile = {
    format: THEME_FILE_FORMAT, formatVersion: THEME_FORMAT_VERSION, id: source.id as string, name: name!, revision: source.revision as number,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : '',
    values: readValues(source.values, 'both', 'values', fonts, warnings, convert),
    light: readValues(source.light, 'per', 'light', fonts, warnings, convert),
    dark: readValues(source.dark, 'per', 'dark', fonts, warnings, convert),
    backgrounds, fonts,
  };
  const icons = readIconsRef(source.icons, warnings);
  if (icons) theme.icons = icons;
  if (source.scene !== undefined) {
    const scene = readThemeScene(source.scene, scenePlan);
    if (scene) theme.scene = scene; else warnings.push('bad-value:scene');
  }
  // Video and source fields that an area never supports are removed on purpose and do not count as loss.
  const windowRaw = isObject(source.backgrounds) ? source.backgrounds.window : undefined;
  const lostVideo = !!backgrounds.window && !backgrounds.window.video && isObject(windowRaw) && windowRaw.video != null;
  const lostFiles = droppedEntries(source.backgrounds, backgrounds) || lostVideo
    || (source.icons != null && !theme.icons) || (source.scene != null && !theme.scene);
  const lostValues = droppedEntries(source.values, theme.values) || droppedEntries(source.light, theme.light) || droppedEntries(source.dark, theme.dark);
  const lossy = lostFiles ? 'files' as const : lostValues ? 'values' as const : undefined;
  return { status: 'ok', value: theme, warnings, ...(lossy ? { lossy } : {}) };
}

export function parseThemeState(raw: unknown): ThemeParse<ThemeState> {
  const envelope = readEnvelope(raw);
  if ('status' in envelope) return envelope;
  const { source } = envelope;
  if (!Array.isArray(source.order)) return { status: 'load-failed' };
  const order = [...new Set(source.order.filter(isThemeId))].slice(0, THEME_LIMITS.maxThemes);
  const active = isThemeId(source.active) ? source.active : null;
  const lossy = order.length !== source.order.length || (source.active != null && !active);
  return { status: 'ok', value: { formatVersion: THEME_FORMAT_VERSION, active, order }, warnings: [], ...(lossy ? { lossy: 'values' as const } : {}) };
}

export type TargetRows = (hosts: string[], kinds: string[], ids: string[], allowed: readonly string[], hostLimit: number, idLimit: number) => number[];

export function parseTargetsFile(raw: unknown, plan: TargetRows): ThemeParse<ThemeTargetsFile> {
  const envelope = readEnvelope(raw, THEME_TARGETS_FORMAT);
  if ('status' in envelope) return envelope;
  const { source } = envelope;
  if (!Array.isArray(source.items)) return { status: 'load-failed' };
  const warnings: string[] = [];
  const items: ThemeTargetItem[] = [];
  if (source.items.length > THEME_LIMITS.targetItems) return { status: 'load-failed' };
  let accepted: number[] = [];
  if (source.items.length) {
    const rows = source.items;
    // Pass non-string fields as empty strings so valid rows in the same batch are checked too.
    accepted = plan(rows.map(item => typeof item?.host === 'string' ? item.host : ''),
      rows.map(item => typeof item?.kind === 'string' ? item.kind : ''),
      rows.map(item => typeof item?.id === 'string' ? item.id : ''), THEME_TARGET_KINDS, HOST_LIMIT, TARGET_LIMIT);
  }
  let next = 0;
  let lostSource = false;
  for (const [index, item] of source.items.entries()) {
    if (accepted[next] !== index) {
      warnings.push(`bad-value:items.${index}`);
      continue;
    }
    next++;
    const bg = readBackground(item.bg, 'target', warnings, `items.${index}.bg`);
    if (!bg || !bg.image) { warnings.push(`bad-value:items.${index}.bg`); continue; }
    // The app can store source equal to image when blurring changes nothing. Dropping that copy loses no file.
    if (item.bg.source != null && bg.source === undefined && item.bg.source !== bg.image) lostSource = true;
    items.push({ host: item.host, kind: item.kind as ThemeTargetItem['kind'], id: item.id, bg, seenAt: typeof item.seenAt === 'string' ? item.seenAt.slice(0, 40) : '' });
  }
  const lossy = lostSource || items.length !== source.items.length;
  return { status: 'ok', value: { format: THEME_TARGETS_FORMAT, formatVersion: THEME_FORMAT_VERSION, revision: Math.max(0, Math.trunc(source.revision as number)), items: items.slice(0, THEME_LIMITS.targetItems) }, warnings, ...(lossy ? { lossy: 'files' as const } : {}) };
}

// ---- PNG, JPEG and WebP detection from leading bytes only ----
export interface ImageHeader { kind: 'png' | 'jpeg' | 'webp'; width: number; height: number }
export function imageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Keep the two existing checks only (0x89 PNG at offset 0 and IHDR at offset 12).
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return { kind: 'png', width: view.getUint32(16), height: view.getUint32(20) };
  }
  const ascii = (at: number, text: string): boolean => at + text.length <= bytes.length && [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) { at += 1; continue; }
      const marker = bytes[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const size = view.getUint16(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { kind: 'jpeg', height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
      at += 2 + size;
    }
    return null;
  }
  if (bytes.length >= 30 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    if (ascii(12, 'VP8X')) return { kind: 'webp', width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
    if (ascii(12, 'VP8 ')) return { kind: 'webp', width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (ascii(12, 'VP8L') && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return { kind: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

/**
 * Define asset URLs here. Theme images, fonts and icon bundles use the theme ID and hash filename. Target images use only the hash filename.
 * Default to desktop-only lair-theme: URLs. When web is true, use same-origin URLs under /lair/web/theme/.
 */
export const themeAssetUrl = (kind: 'img' | 'font' | 'target' | 'icons', name: string, themeId?: string, web = false): string => {
  const path = kind === 'target' ? `target/${name}` : `${kind}/${themeId}/${name}`;
  return `${web ? '/lair/web/theme/' : 'lair-theme://'}${path}`;
};
