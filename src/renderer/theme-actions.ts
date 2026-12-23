// Manual custom theme actions shared by settings and the command palette.
// Listing, switching, renaming, deleting and reverting each use one theme.custom bridge request. The main process validates, saves and broadcasts.
// Leave DOM untouched. Callers in settings-theme-list.ts and command-handlers.ts handle notifications.
import { THEME_BG_AREAS, THEME_BG_DEFAULT, THEME_LIMITS, type ThemeBgArea, type ThemeErrorCode, type ThemeLimitKind, type ThemeRequest, type ThemeResult, type ThemeSnapshot } from '../shared/theme-catalog.js';
import { checkBackgroundOpacity, type ImageLayer } from './theme-contrast.js';
import type { ThemeWriteBridge, UiThemeBridge } from '../shared/ui-theme-types.js';
import { t } from '../shared/i18n/settings.js';
import type { WireText } from '../shared/i18n/wire.js';
import type { UiLanguage } from '../shared/i18n/core.js';
import { keyed, keyedText } from './keyed-text.js';

type CustomApi = NonNullable<UiThemeBridge['custom']>;

/** Theme writing helper exposed on window.lair by preload with a single shared ThemeWriteBridge type. */
const writeBridge = (): ThemeWriteBridge | undefined => (window.lair as unknown as { themeWrite?: ThemeWriteBridge } | undefined)?.themeWrite;

/**
 * Desktop and web share window.lair.theme.custom. Web uses one host store and remembers only the active theme per browser in src/web/bridge-theme.ts.
 * theme-custom.ts reads the same bridge directly to apply themes.
 * Desktop preload and web bridge requests check for missing {local} fonts via logic/theme-font-check.ts sendWithFontCheck without renderer registration.
 * Every write through this bridge from UI, AI commands or console passes the same check exactly once.
 */
export const themeApi = (): CustomApi | undefined => window.lair?.theme?.custom;

/** Current snapshot or null on missing bridge or read failure. */
export async function readThemes(): Promise<ThemeSnapshot | null> {
  try { return (await themeApi()?.read()) ?? null; } catch { return null; }
}

/**
 * One-time snapshot treating a theme as current without changing active theme or saved web selection. Return null on missing bridge or read failure.
 * Unknown IDs and older bridges ignoring the argument return the active snapshot. Report unknown when active differs.
 */
export async function readThemeAs(themeId: string): Promise<ThemeSnapshot | 'unknown' | null> {
  try {
    const snapshot = (await themeApi()?.read({ themeId })) ?? null;
    if (!snapshot) return null;
    return snapshot.active === themeId ? snapshot : 'unknown';
  } catch { return null; }
}

/**
 * Send one request. Convert missing bridge or exceptions to { ok:false, code:'internal' } so callers need no try block.
 * An optional epoch millisecond deadline bounds font checks for timely screen command replies. The same public request always checks with no bypass.
 */
export async function sendTheme(request: ThemeRequest, options: { deadline?: number } = {}): Promise<ThemeResult> {
  const api = themeApi();
  if (!api) return { ok: false, code: 'internal' };
  try { return await (options.deadline === undefined ? api.request(request) : writeBridge()?.request(request, options.deadline) ?? api.request(request)); } catch { return { ok: false, code: 'internal' }; }
}

/** Include exposed backgrounds in contrast checks for incomplete image coverage or blur. Blur fades edges toward transparency, revealing the background in testing. */
export const isPartialFit = (fit: string | undefined, blur?: number): boolean => fit === 'contain' || fit === 'center' || (blur ?? 0) > 0;

/** Current theme image regions and intensities for layered contrast calculations. except identifies the region being reset. */
export function imageLayers(snapshot: ThemeSnapshot, except?: ThemeBgArea): ImageLayer[] {
  return THEME_BG_AREAS.flatMap(area => { const bg = snapshot.current?.backgrounds[area]; return bg?.image && area !== except ? [{ scope: area, opacity: bg.opacity, ...(bg.range ? { range: bg.range } : {}), partial: isPartialFit(bg.fit, bg.blur) }] : []; });
}

/** Conversation background intensity painted by panes over video, matching theme-video-set in styles/theme-areas.css. */
const VIDEO_CHAT_ALPHA = 0.4;

/** Settings and AI commands check window video intensity across the full unknown luminance range. Omit asked for the value to save. For fresh files saving caps intensity at default and uses cover without blur. */
export function checkVideoOpacity(snapshot: ThemeSnapshot, asked?: number, fresh = false): ReturnType<typeof checkBackgroundOpacity> {
  const current = snapshot.current?.backgrounds.window;
  const kept = current?.opacity ?? THEME_BG_DEFAULT.opacity;
  const saved = fresh ? Math.min(kept, THEME_BG_DEFAULT.opacity) : kept;
  return checkBackgroundOpacity('window', asked ?? saved, imageLayers(snapshot, 'window'), { partial: !fresh && isPartialFit(current?.fit, current?.blur), chatAlpha: VIDEO_CHAT_ALPHA });
}

/** Translate main process errors by code only without comparing messages. */
const MIB = 1024 * 1024;
/** Message key and MiB limit by exceeded capacity type. Use a generic message without numbers for unknown types. */
const LIMIT_TEXT: Record<ThemeLimitKind, { key: string; bytes: number }> = {
  'font-file': { key: 'settings.themeList.err.tooLargeFontFile', bytes: THEME_LIMITS.fontFileBytes },
  fonts: { key: 'settings.themeList.err.tooLargeFonts', bytes: THEME_LIMITS.themeFontsBytes },
  theme: { key: 'settings.themeList.err.tooLargeTheme', bytes: THEME_LIMITS.themeImagesBytes },
  themes: { key: 'settings.themeList.err.tooLargeThemes', bytes: THEME_LIMITS.themesTotalBytes },
};

export function themeErrorKey(code: ThemeErrorCode | string | undefined, limit?: ThemeLimitKind): WireText {
  switch (code) {
    case 'name-taken': return keyed('settings.themeList.err.nameTaken');
    case 'bad-name': return keyed('settings.themeList.err.badName');
    case 'format-newer': return keyed('settings.themeList.err.newer');
    case 'load-failed': return keyed('settings.themeList.err.loadFailed');
    case 'host-unreachable': return keyed('settings.themeList.err.hostUnreachable');
    case 'timed-out': return keyed('settings.themeList.err.timedOut');
    case 'too-many': return keyed('settings.themeList.err.tooMany');
    case 'bad-svg': return keyed('settings.themeList.err.badSvg');
    case 'bad-license': return keyed('settings.themeList.err.badLicense');
    case 'bad-font': return keyed('settings.themeList.err.badFont');
    case 'font-missing': return keyed('settings.themeList.err.fontMissing');
    case 'font-unchecked': return keyed('settings.themeList.err.fontUnchecked');
    case 'too-large': { const row = limit ? LIMIT_TEXT[limit] : undefined; return row ? keyed(row.key, { mib: String(row.bytes / MIB) }) : keyed('settings.themeList.err.tooLarge'); }
    case 'unknown-icon': return keyed('settings.themeList.err.unknownIcon');
    case 'not-imported': return keyed('settings.themeList.err.notImported');
    case 'too-many-targets': return keyed('settings.themeList.err.tooManyTargets', { count: String(THEME_LIMITS.targetItems) });
    case 'not-image': return keyed('settings.themeList.err.notImage');
    case 'not-video': return keyed('settings.themeList.err.notVideo');
    case 'video-too-large': return keyed('settings.themeList.err.videoTooLarge', { mib: String(THEME_LIMITS.videoFileBytes / MIB) });
    case 'no-video': return keyed('settings.themeList.err.noVideo');
    case 'theme-changed': return keyed('settings.themeList.err.themeChanged');
    case 'cancelled': return keyed('settings.themeList.err.cancelled');
    case 'unavailable': return keyed('settings.themeList.err.unavailable');
    case 'unknown-theme': return keyed('settings.themeList.err.unknownTheme');
    case 'unknown-target': return keyed('settings.themeList.err.unknownTarget');
    case 'asset-expired': return keyed('settings.themeList.err.assetExpired');
    case 'bad-value': return keyed('settings.themeList.err.badValue');
    case 'nothing-to-undo': return keyed('settings.themeList.toast.nothingToUndo');
    default: return keyed('settings.themeList.err.generic', { code: code ?? 'unknown' });
  }
}

export const themeErrorText = (code: ThemeErrorCode | string | undefined, limit?: ThemeLimitKind, language?: UiLanguage): string => keyedText(themeErrorKey(code, limit), language) ?? '';

/** On success return the theme name for notifications or null for no customization. Otherwise return a readable message. */
export type ThemeOutcome = { ok: true; name: string | null } | { ok: false; message: string };
const failed = (message: string): ThemeOutcome => ({ ok: false, message });
const resultOutcome = (result: ThemeResult, name: string | null): ThemeOutcome => (result.ok ? { ok: true, name } : failed(themeErrorText(result.code, result.limit)));

/** Activate a theme by ID or clear customization with null. */
export async function switchTheme(themeId: string | null): Promise<ThemeOutcome> {
  return resultOutcome(await sendTheme({ op: 'switch', themeId }), null);
}

/** Activate the next custom theme in list order. Start at the first from no customization and wrap after the last. */
export function nextTheme({ themes, active }: Pick<ThemeSnapshot, 'themes' | 'active'>) {
  const at = themes.findIndex(item => item.id === active);
  return themes.length && (themes.length !== 1 || at < 0) ? themes[(at + 1) % themes.length] : undefined;
}

export async function switchToNextTheme(): Promise<ThemeOutcome> {
  const snapshot = await readThemes();
  if (!snapshot) return failed(t('settings.themeList.toast.unavailable'));
  const next = nextTheme(snapshot);
  if (!next) return failed(t(snapshot.themes.length ? 'settings.themeList.toast.onlyOne' : 'settings.themeList.toast.noThemes'));
  return resultOutcome(await sendTheme({ op: 'switch', themeId: next.id }), next.name);
}

/** Restore the current custom theme from its latest history entry. Without customization there is nothing to restore. */
export async function undoTheme(): Promise<ThemeOutcome> {
  const snapshot = await readThemes();
  if (!snapshot) return failed(t('settings.themeList.toast.unavailable'));
  if (!snapshot.current || snapshot.historyCount < 1) return failed(t('settings.themeList.toast.nothingToUndo'));
  return resultOutcome(await sendTheme({ op: 'undo', of: 'theme' }), snapshot.current.name);
}

export const renameTheme = async (themeId: string, name: string): Promise<ThemeOutcome> => resultOutcome(await sendTheme({ op: 'rename', themeId, name }), name);
export const deleteTheme = async (themeId: string, name: string): Promise<ThemeOutcome> => resultOutcome(await sendTheme({ op: 'delete', themeId }), name);
