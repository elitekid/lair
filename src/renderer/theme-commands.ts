// Run theme-* AI screen commands. src/shared/screen-ai-commands.ts defines commands. Map IDs to handlers here.
// The main process saves, validates and broadcasts through one theme.custom bridge request. Check arguments, targetId and contrast (theme-contrast.ts, hidden computation at current brightness)
// and cap results at 3000 bytes. The public request checks installed fonts. Report partial execution as ok:false per screen command rules.
// Include applied and rejected items in text and failure data (applied, rejected:[{key,code}], warnings, revision).
// Pass temporary image assetId unchanged. The main process resolves bytes. theme-image.ts converts user selections to WebP.
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_COMMAND_WAIT_MS, type ScreenCommandArgs, type ScreenCommandResult } from '../shared/app-action-wire.js';
import { SCREEN_AI_COMMANDS } from '../shared/screen-ai-commands.js';
import { t as actionText } from '../shared/i18n/app-actions.js';
import { t } from '../shared/i18n/settings.js';
import { checkThemePatch, themeToken } from '../logic/theme-values.js';
import { PALETTE_SLOTS } from './palette-items.js';
import { ICON_NAMES } from '../shared/icon-names.js';
import {
  THEME_BG_AREAS, THEME_FILE_MAP_LIMITS, THEME_FONT_LICENSES, THEME_ICON_LICENSES, THEME_LIMITS, THEME_SCENE_LAYERS, THEME_SCENE_LIMITS, THEME_TARGET_KINDS, THEME_TOKENS,
  type ThemeBgArea, type ThemeBgPatch, type ThemeIconsRequest, type ThemeRequest, type ThemeResult, type ThemeScene, type ThemeSnapshot, type ThemeTargetKind,
} from '../shared/theme-catalog.js';
import { hasInstalledFont, localFontFamilies } from '../logic/local-fonts.js';
import { currentSetId } from './pane-sets.js';
import { bytes, done, fail, invalid, isFailure, isPreview, num, pageOffset, pagedData, previewDone, shown, str, type Failure, type Handler, st, sk } from './screen-ai-result.js';
import type { UiLanguage } from '../shared/i18n/core.js';
import { bilingual } from './keyed-text.js';
import { checkVideoOpacity, imageLayers, isPartialFit, readThemeAs, readThemes, sendTheme, themeApi, themeErrorKey, themeErrorText } from './theme-actions.js';
import { checkBackgroundOpacity, checkPatchContrast, CONTRAST_REJECT, checkTargetBackgroundOpacity, readVariables, type TargetLayer, type ThemeBase } from './theme-contrast.js';
import { buildThemeApply } from '../logic/theme-apply.js';
import { targetHost } from './theme-targets.js';
import { themeMotionSettings, themeMotionState, themeVideoState } from './theme-motion.js';

/** Screen command IDs handled here are defined in src/shared/screen-ai-commands.ts. */
export type ThemeCommandId = 'theme-read' | 'theme-set' | 'theme-scene' | 'theme-background' | 'theme-target-background' | 'theme-icons' | 'theme-undo' | 'theme-reset' | 'theme-create' | 'theme-switch' | 'theme-rename' | 'theme-delete';

// Derive valid read parts and brightness values from the shared command table in src/shared/screen-ai-commands.ts so checks follow table changes.
const READ_PARTS = SCREEN_AI_COMMANDS['theme-read'].args.part.values;
// theme-background accepts only theme windows and areas. Use theme-target-background for individual pane sets and conversations.
const SCOPES = THEME_BG_AREAS;
const SCHEMES = SCREEN_AI_COMMANDS['theme-set'].args.scheme.values;
/** Limit names in results to fit 3000 bytes. */
const NAMES_MAX = 30;

const schemeNow = (): 'light' | 'dark' => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/** Self-contained AI scene instructions for theme-read part scene. Derive limits from THEME_SCENE_LIMITS and fit within 3000 bytes including summary. */
const SCENE_GUIDE: readonly string[] = [
  '1. Write one HTML file inside the work folder (inline CSS/JS is fine).',
  '2. app.theme-asset-stage {"path":"/absolute/path/scene.html","files":["img/a.png"]} -> assetId. files is optional: bundled files, relative to the HTML folder.',
  '3. screen.theme-scene {"targetId":"...","assetId":"...","layer":"back"}. back = behind app text (default choice), front = above text, below dialogs.',
  '4. screen.theme-read {"part":"scene"} -> check playback.state is running (loading: read again; failed: the entry file did not load).',
  "Colors: must be visible in both light and dark mode. Use m.colors from the 'theme' event, or a contrasting color per m.scheme (white snow vanishes on light). Limit animation to about 30 fps.",
  'Works: CSS animation, canvas, WebGL, bundled video/images/fonts by relative URL. Does not work: any external URL (CDN, web fonts), localStorage, clicks.',
  'Keep the page background transparent (html,body{margin:0;background:transparent}). It covers the whole window; resize the canvas on resize.',
  "Events: addEventListener('message',e=>{const m=e.data;if(m?.type!=='lair')return;if(m.event==='pointer'){/* m.x,m.y 0..1 */}if(m.event==='done'){/* one reply finished */}})",
  "'done' only says one reply finished. Never stop or clear the scene on it; react to it only if the user explicitly asks.",
  "Other events: 'typing', 'send', 'theme' (m.scheme light|dark, m.colors.background/text/accent/brand/frame).",
  `Limits: ${THEME_SCENE_LIMITS.files} files, ${Math.floor(THEME_SCENE_LIMITS.totalBytes / 1024 / 1024)} MB total, ASCII file names.`,
  'Remove: screen.theme-scene {"targetId":"...","remove":true}. Undo: screen.theme-undo.',
];

/** Current theme scene summary or null. */
function sceneSummary(scene: ThemeScene | undefined): { entry: string; layer: string; files: number } | null {
  return scene ? { entry: shown(scene.entry, 60), layer: scene.layer, files: scene.files.length } : null;
}

/** Window background video summary or null. Omit paths and content. Include playback or pause state for the live theme in this window. */
function videoSummary(file: ThemeSnapshot['current'], live: boolean): Record<string, unknown> | null {
  const bg = file?.backgrounds.window;
  return bg?.video ? { name: shown(bg.video.name, 60), bytes: bg.video.bytes, opacity: bg.opacity, ...(live ? { state: themeVideoState() } : {}) } : null;
}

/** Playback settings and current state (none, loading, running, failed, paused-hidden, paused-reduced, paused-battery, off, unsupported, disabled). */
const playback = (): Record<string, unknown> => ({ ...themeMotionSettings(), state: themeMotionState() });

/** Return data only within 3000 bytes. Fail on overflow and paginate reads with pagedData. */
function finish(data: Record<string, unknown>): ScreenCommandResult {
  return bytes(data) > SCREEN_COMMAND_DATA_MAX_BYTES ? fail('failed', st('appActions.screen.readFailed')) : done(data);
}

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function parseStrings(text: string | undefined): string[] | null {
  if (text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : null;
  } catch { return null; }
}

/** Check channel, snapshot and target first. Reject with target-changed if the current computer differs from the targetId returned by read. */
async function guarded(args: ScreenCommandArgs): Promise<{ snapshot: ThemeSnapshot } | Failure> {
  if (!themeApi()) return fail('failed', sk('settings.themeAi.unavailable'));
  const snapshot = await readThemes();
  if (!snapshot) return fail('failed', sk('settings.themeAi.unavailable'));
  const target = str(args, 'targetId');
  if (target === undefined) return invalid('targetId');
  if (target !== snapshot.deviceId) return fail('failed', sk('settings.themeAi.targetChanged'));
  return { snapshot };
}

/** Convert writes to AI results. Explain failures in plain language and return only small success values like revision or created theme. */
function written(result: ThemeResult, extra: Record<string, unknown> = {}): ScreenCommandResult {
  if (!result.ok) return fail('failed', themeErrorKey(result.code, result.limit));
  return finish({
    ...(result.revision !== undefined ? { revision: result.revision } : {}),
    ...(result.created ? { created: result.created } : {}),
    ...(result.themeId !== undefined ? { themeId: result.themeId } : {}),
    ...(result.restoredFromRevision !== undefined ? { restoredFromRevision: result.restoredFromRevision } : {}),
    ...(result.historyDropped ? { historyDropped: result.historyDropped } : {}),
    ...(result.targetsDropped ? { targetsDropped: result.targetsDropped } : {}),
    ...(result.image ? { image: result.image } : {}),
    ...extra,
  });
}

// ---- Reading ----

interface ReadItems { base: Record<string, unknown>; key: string; items: unknown[] }

function summaryData(snapshot: ThemeSnapshot): Record<string, unknown> {
  const current = snapshot.current;
  return {
    targetId: snapshot.deviceId, status: snapshot.status,
    active: snapshot.active, name: current?.name ?? null, revision: current?.revision ?? null, themeCount: snapshot.themes.length,
    historyCount: snapshot.historyCount, targetsHistoryCount: snapshot.targetsHistoryCount,
    ...(snapshot.warnings.length ? { warnings: snapshot.warnings.length } : {}),
    changed: current ? Object.keys({ ...current.values, ...current.light, ...current.dark }).filter(key => key !== 'icons.set').length : 0,
    backgrounds: current ? THEME_BG_AREAS.filter(area => current.backgrounds[area]?.image) : [],
    fontFiles: current ? Object.keys(current.fonts).length : 0,
    targetBackgrounds: snapshot.targets.items.length,
    scene: sceneSummary(current?.scene),
    video: videoSummary(current, true),
    playback: playback(),
    // Read instructions for animated themes such as snowfall here.
    sceneGuide: 'screen.theme-read part=scene',
    paletteGuide: 'screen.theme-read part=palette',
  };
}

/** Flatten current theme overrides, backgrounds and font files into individual rows for pagination. */
function currentItems(snapshot: ThemeSnapshot, live: boolean): ReadItems {
  const file = snapshot.current;
  const items: unknown[] = [];
  if (file) {
    for (const [key, value] of Object.entries(file.values)) if (key !== 'icons.set') items.push({ key, value });
    for (const scheme of ['light', 'dark'] as const) for (const [key, value] of Object.entries(file[scheme])) items.push({ key, scheme, value });
    for (const area of THEME_BG_AREAS) {
      const bg = file.backgrounds[area];
      if (bg) items.push({ background: area, image: Boolean(bg.image), opacity: bg.opacity, fit: bg.fit, position: bg.position, blur: bg.blur });
    }
    for (const [id, font] of Object.entries(file.fonts)) items.push({ fontFile: id, family: font.family });
    const scene = sceneSummary(file.scene);
    if (scene) items.push({ scene });
    const video = videoSummary(file, live);
    if (video) items.push({ video });
  }
  return { key: 'current', items, base: { targetId: snapshot.deviceId, themeId: file?.id ?? null, name: file?.name ?? null, revision: file?.revision ?? null, total: items.length } };
}

/** One target background on this window's host, or undefined. */
const targetBg = (snapshot: ThemeSnapshot, host: string | null, kind: ThemeTargetKind, id: string | undefined) =>
  (id && host ? snapshot.targets.items.find(item => item.host === host && item.kind === kind && item.id === id)?.bg : undefined);

function targetsData(snapshot: ThemeSnapshot, sessionId: string | undefined): Record<string, unknown> {
  const host = targetHost();
  const setId = currentSetId();
  return { targetId: snapshot.deviceId, host, setId: setId || null, sessionId: sessionId ?? null, setBackground: targetBg(snapshot, host, 'set', setId) ?? null, sessionBackground: targetBg(snapshot, host, 'session', sessionId) ?? null };
}

/** Resolve a selected set or conversation background (theme-read part targets, target and id) using the same host, kind and id as theme-target-background. */
function targetData(snapshot: ThemeSnapshot, kind: ThemeTargetKind, id: string): Record<string, unknown> {
  const host = targetHost();
  return { targetId: snapshot.deviceId, host, target: kind, id: shown(id, 200), background: targetBg(snapshot, host, kind, id) ?? null };
}

/** Variable list for measuring an inactive theme at current brightness. Return undefined for the active theme to use screen values. */
function themeBaseOf(viewed: ThemeSnapshot, shownSnapshot: ThemeSnapshot): ThemeBase | undefined {
  if (viewed === shownSnapshot || !viewed.current) return undefined;
  const list = buildThemeApply(viewed.current);
  return { vars: schemeNow() === 'light' ? list.light : list.dark };
}

/**
 * Read the themeId snapshot via storage viewer without switching themes. Reuse the live snapshot for the active theme.
 * Fail for unreadable or unknown IDs, including fallback to the active theme.
 */
async function themeSnapshotOf(themeId: string, active: ThemeSnapshot): Promise<ThemeSnapshot | Failure> {
  if (themeId === active.active) return active;
  const other = await readThemeAs(themeId);
  if (!other) return fail('failed', sk('settings.themeAi.unavailable'));
  if (other === 'unknown') return fail('failed', themeErrorKey('unknown-theme'));
  if (!other.current) return fail('failed', themeErrorKey(other.status === 'ok' ? 'load-failed' : other.status));
  return other;
}

/** Cap imported icon source counts and text lengths since each page includes them in base. */
const ICON_SOURCES_MAX = 5;
const ICON_SOURCE_SHOWN = 120;

/** Hide obsolete command slots while retaining their names for legacy file validation. */
const activeIconName = (name: string) => !name.startsWith('cmd-') || Object.hasOwn(PALETTE_SLOTS, name);
const replaceableIcons = ICON_NAMES.filter(activeIconName);

function iconsItems(snapshot: ThemeSnapshot): ReadItems {
  const ref = snapshot.current?.icons;
  const sources = ref ? ref.sources.slice(0, ICON_SOURCES_MAX).map(item => ({ license: item.license, ...(item.source ? { source: shown(item.source, ICON_SOURCE_SHOWN) } : {}) })) : [];
  const imported = ref
    ? { count: ref.count, sources, ...(ref.sources.length > ICON_SOURCES_MAX ? { sourcesTotal: ref.sources.length } : {}) }
    : null;
  return {
    key: 'names', items: replaceableIcons,
    base: { targetId: snapshot.deviceId, imported, total: replaceableIcons.length },
  };
}

/**
 * Public name catalog with the first variable's computed screen value when available. Restrict to keysJson if supplied.
 * Read inline theme colors, type, radii and fonts from html. Area image variables (--bg-{area}-*) moved to area elements are outside this catalog (theme-custom.ts holders).
 * With base for an inactive theme, use an offscreen probe layering its variables over default CSS (readVariables in theme-contrast.ts).
 */
function catalogItems(snapshot: ThemeSnapshot, keys: string[] | null, base?: ThemeBase): ReadItems {
  const rows = THEME_TOKENS.filter(row => row.key !== 'icons.set' && (!keys || keys.includes(row.key)));
  const variables = rows.flatMap(row => { const variable = row.vars[0]?.replace('{scheme}', schemeNow()); return variable ? [variable] : []; });
  const values = readVariables(variables, base);
  const items = rows.map(row => {
    const variable = row.vars[0]?.replace('{scheme}', schemeNow());
    const now = variable ? values.get(variable) ?? '' : '';
    return {
      key: row.key, kind: row.kind, ...(row.scheme === 'per' ? { per: true } : {}),
      ...(row.min !== undefined ? { min: row.min, max: row.max, step: row.step } : {}), ...(row.options ? { options: row.options } : {}),
      ...(row.kind === 'filemap' ? { format: 'ext=icon-name,ext=icon-name' } : {}),
      ...(now ? { now: shown(now, 60) } : {}),
    };
  });
  return { key: 'tokens', items, base: { targetId: snapshot.deviceId, ...(base ? { themeId: snapshot.active } : {}), total: items.length } };
}

/** Only theme-specific read parts accept themeId. Others use the active theme or local computer. */
const THEME_ID_PARTS: readonly string[] = ['themes', 'current', 'catalog'];

const themeRead: Handler = async (args, _pane, context) => {
  if (!themeApi()) return fail('failed', sk('settings.themeAi.unavailable'));
  const snapshot = await readThemes();
  if (!snapshot) return fail('failed', sk('settings.themeAi.unavailable'));
  const part = str(args, 'part') ?? 'summary';
  if (!(READ_PARTS as readonly string[]).includes(part)) return invalid('part', READ_PARTS);
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const keysText = str(args, 'keysJson');
  const keys = keysText === undefined ? null : parseStrings(keysText);
  if (keysText !== undefined && !keys) return invalid('keysJson');
  // Allow target and id only for targets, and themeId only for themes, current and catalog.
  const targetText = str(args, 'target');
  const targetId = str(args, 'id');
  if (part !== 'targets' && (targetText !== undefined || targetId !== undefined)) return invalid('target');
  const themeId = str(args, 'themeId');
  if (themeId !== undefined && !THEME_ID_PARTS.includes(part)) return invalid('themeId');
  if (part === 'summary') return finish(summaryData(snapshot));
  if (part === 'scene') return finish({ targetId: snapshot.deviceId, scene: sceneSummary(snapshot.current?.scene), playback: playback(), guide: SCENE_GUIDE });
  if (part === 'targets') {
    if (targetText === undefined && targetId === undefined) return finish(targetsData(snapshot, context?.sessionId));
    if (targetText === undefined || !(THEME_TARGET_KINDS as readonly string[]).includes(targetText)) return invalid('target', THEME_TARGET_KINDS);
    // Without id, read both current set and caller conversation backgrounds.
    return finish(targetId ? targetData(snapshot, targetText as ThemeTargetKind, targetId) : targetsData(snapshot, context?.sessionId));
  }
  // One-time themeId read without activation. Default to the active theme.
  const viewed = themeId ? await themeSnapshotOf(themeId, snapshot) : snapshot;
  if (isFailure(viewed)) return viewed;
  let read: ReadItems;
  if (part === 'icons') read = iconsItems(snapshot);
  else if (part === 'palette') {
    const slots = Object.entries(PALETTE_SLOTS).map(([name, fallback]) => ({ name, fallback }));
    const tokens = THEME_TOKENS.filter(row => row.key.startsWith('palette.')).map(row => row.key);
    read = { key: 'slots', items: slots, base: { targetId: snapshot.deviceId, total: slots.length, tokens } };
  } else if (part === 'themes') {
    read = {
      key: 'themes', items: snapshot.themes.map(({ id, name, revision, bytes: size }) => ({ id, name, revision, bytes: size })),
      base: { targetId: snapshot.deviceId, active: snapshot.active, ...(viewed !== snapshot ? { themeId: viewed.active } : {}), total: snapshot.themes.length },
    };
  } else if (part === 'current') read = currentItems(viewed, viewed === snapshot);
  else if (part === 'catalog') read = catalogItems(viewed, keys, themeBaseOf(viewed, snapshot));
  else {
    const installed = await localFontFamilies();
    if (!Array.isArray(installed)) return finish({ targetId: snapshot.deviceId, fonts: [], total: 0, reason: installed });
    const used = new Set<string>();
    for (const value of Object.values(snapshot.current?.values ?? {})) {
      if (Array.isArray(value)) for (const entry of value) if ('local' in entry) used.add(entry.local);
    }
    const missing = [...used].filter(name => !hasInstalledFont(installed, name)).slice(0, NAMES_MAX);
    read = { key: 'fonts', items: installed, base: { targetId: snapshot.deviceId, total: installed.length, ...(missing.length ? { missingFonts: missing } : {}) } };
  }
  const data = pagedData(read.key, read.items, offset, read.base);
  return data ? done(data) : fail('failed', st('appActions.screen.readFailed'));
};

// ---- Changing values ----

interface Rejection { key: string; code: string; note?: string; limit?: string }
/**
 * Format one rejection. For font-missing and font-unchecked, show readable text with the key, branching solely on code.
 * Append the exceeded size limit (font-file, fonts, theme or themes) beside the code so AI can identify it.
 */
const rejectionItem = (item: Rejection, language?: UiLanguage): string => (item.code === 'font-missing' || item.code === 'font-unchecked'
  ? `${item.key}: ${themeErrorText(item.code, undefined, language)}`
  : `${item.key}:${item.code}${item.limit ? `/${item.limit}` : ''}${item.note ? `(${item.note})` : ''}`);

/** Look up accepted values for rejected keys in THEME_TOKENS. Use allowed for enumerations and expected for formats and ranges. Leave unknown keys empty. */
function acceptedOf(item: Rejection): { allowed?: readonly string[]; expected?: string } {
  if (item.key === 'icons.set') return {};
  const row = themeToken(item.key);
  if (!row) return {};
  if (row.options) return { allowed: row.options };
  if (row.kind === 'color') return { expected: `#rgb, #rrggbb, #rrggbbaa, rgb(), rgba()${row.minAlpha !== undefined ? `; alpha>=${row.minAlpha}` : ''}${item.code === 'contrast-low' ? `; contrast>=${CONTRAST_REJECT}` : ''}` };
  if (row.kind === 'font') return { expected: `[{"local":"name"}] or [{"file":"assetId","license":"${THEME_FONT_LICENSES.join('|')}","source":"https://..."}] (source and a notice file are required unless license is user), 1~${THEME_LIMITS.fontListMax} items` };
  if (row.kind === 'filemap') return { expected: `"ext=icon-name,ext=icon-name", 1~${THEME_FILE_MAP_LIMITS.pairs} pairs, icon-name from theme-read part icons` };
  return { expected: `${row.kind === 'length' ? 'integer' : 'number'} ${row.min}~${row.max}, step ${row.step}` };
}

/** Lead with accepted values for the first rejected key or theme-read guidance for unknown keys. */
function firstGuide(item: Rejection, language: UiLanguage): string {
  const { allowed, expected } = acceptedOf(item);
  const values = allowed?.join(', ') ?? expected;
  if (values !== undefined) return ` [${t.in(language, 'settings.themeAi.allowed', { values })}]`;
  return item.code === 'unknown-key' ? ` [${t.in(language, 'settings.themeAi.unknownKey')}]` : '';
}
const rejectionText = (list: Rejection[]): Record<string, string | number> => bilingual('rejected', language => shown(
  list.map((item, index) => `${rejectionItem(item, language)}${index === 0 ? firstGuide(item, language) : ''}`).join(', '), 600,
));

/**
 * Structured AI data on rejected or partially applied theme-set requests (applied, rejected:[{key,code}], warnings, revision).
 * Above 3000 bytes (SCREEN_COMMAND_DATA_MAX_BYTES), repeatedly halve the rejection list while retaining rejectedTotal.
 * code explains request-wide save failure (unknown-theme, timed-out, etc.) separately from key rejections. limit identifies the size constraint.
 */
function refusalData(rejected: Rejection[], applied: string[], extra: { warnings: string[]; result?: ThemeResult; code?: string; limit?: string }): Record<string, unknown> {
  let take = Math.min(rejected.length, NAMES_MAX);
  for (;;) {
    const data: Record<string, unknown> = {
      ...(extra.code ? { code: extra.code, ...(extra.limit ? { limit: extra.limit } : {}) } : {}),
      applied: applied.slice(0, NAMES_MAX),
      ...(applied.length > NAMES_MAX ? { appliedTotal: applied.length } : {}),
      rejected: rejected.slice(0, take).map(item => ({ key: shown(item.key, 40), code: item.code, ...(item.limit ? { limit: item.limit } : {}), ...(item.note ? { note: shown(item.note, 40) } : {}), ...acceptedOf(item) })),
      ...(rejected.length > take ? { rejectedTotal: rejected.length } : {}),
      ...(rejected.some(item => item.code === 'unknown-key') ? { lookupAction: 'screen.theme-read' } : {}),
      ...(extra.warnings.length ? { warnings: extra.warnings } : {}),
      ...(extra.result?.revision !== undefined ? { revision: extra.result.revision } : {}),
      ...(extra.result?.created ? { created: extra.result.created } : {}),
    };
    if (take === 0 || bytes(data) <= SCREEN_COMMAND_DATA_MAX_BYTES) return data;
    take = Math.floor(take / 2);
  }
}

/**
 * Only fit determines uncovered areas for set and conversation backgrounds. Blur is baked at save time without CSS filters,
 * extending edge pixels via clampIndex in src/logic/image-blur.ts to avoid bleeding into transparency.
 */
const isPartialTargetFit = (fit: string | undefined): boolean => fit === 'contain' || fit === 'center';

/**
 * Measure this host's set and conversation backgrounds separately from theme images because only one image appears there (theme-areas.css).
 * Measure identical opacity, range and fit combinations once across up to 200 entries.
 */
function targetLayers(snapshot: ThemeSnapshot): TargetLayer[] {
  const host = targetHost();
  if (!host) return [];
  const seen = new Map<string, TargetLayer>();
  for (const item of snapshot.targets.items) {
    if (item.host !== host || !item.bg?.image) continue;
    const layer: TargetLayer = { opacity: item.bg.opacity, ...(item.bg.range ? { range: item.bg.range } : {}), partial: isPartialTargetFit(item.bg.fit) };
    seen.set(JSON.stringify(layer), layer);
  }
  return [...seen.values()];
}

/** Milliseconds reserved before the absolute screen command deadline to return results. */
const COMMAND_MARGIN_MS = 2_000;

const themeSet: Handler = async (args, _pane, context) => {
  // Use the deadline set before dispatch by the main process waiter and established on receipt in screen-commands.ts. Direct calls default to the standard timeout from now.
  const replyBy = context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS;
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const values = parseObject(str(args, 'valuesJson'));
  const count = values ? Object.keys(values).length : 0;
  if (!values || count < 1 || count > THEME_LIMITS.patchKeys) return invalid('valuesJson');
  const asked = str(args, 'scheme');
  if (asked !== undefined && !(SCHEMES as readonly string[]).includes(asked)) return invalid('scheme', SCHEMES);
  const now = schemeNow();
  // Default to current brightness except for all-terminal.* requests, which use both. Main style always reads the dark terminal palette (terminal-styles.ts), preventing separate dark settings in light mode.
  const terminalOnly = Object.keys(values).every(key => key.startsWith('terminal.'));
  const scheme: 'light' | 'dark' | 'both' = asked === 'light' || asked === 'dark' || asked === 'both' ? asked : asked === undefined && terminalOnly ? 'both' : now;
  const send: Record<string, unknown> = { ...values };
  const rejected: Rejection[] = [];
  if (Object.hasOwn(send, 'icons.set')) {
    delete send['icons.set'];
    rejected.push({ key: 'icons.set', code: 'unknown-key' });
  }
  const warnings: string[] = [];

  // Complete listing and saving within the screen command wait period. Never save unverified keys after timeout.
  // Only the public theme.custom.request checks installed fonts and retains rejected values (preRejected), once. The sendTheme deadline in theme-actions.ts covers both checks and saving.
  // Subtract only the reply margin from the wait deadline so hidden window sync and forwarding time are counted once.
  const deadline = replyBy - COMMAND_MARGIN_MS;

  // Measure normalized patch colors over current brightness computed values. For other brightness settings, validate format only and warn.
  // Run storage validation including minimum opacity first. Only persistable values may contribute to passing contrast checks.
  // For inactive themes, measure default CSS, overrides and background images from the stored viewer file on an offscreen probe at current brightness.
  // Keep the active theme unchanged and save via set(themeId) below. Fail before saving for unknown or unreadable themes without a measurement baseline.
  const themeId = str(args, 'themeId');
  let measured = checked.snapshot;
  let base: ThemeBase | undefined;
  const hasColor = Object.keys(send).some(key => themeToken(key)?.kind === 'color');
  if (themeId && themeId !== checked.snapshot.active && hasColor) {
    const other = await themeSnapshotOf(themeId, checked.snapshot);
    if (isFailure(other)) return other;
    measured = other;
    base = themeBaseOf(other, checked.snapshot);
  }
  const colorKeys = Object.keys(send).filter(key => themeToken(key)?.kind === 'color');
  const valueCheck = checkThemePatch(Object.fromEntries(colorKeys.map(key => [key, send[key]])));
  for (const item of valueCheck.rejected) { rejected.push({ key: item.key, code: item.code }); delete send[item.key]; }
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(valueCheck.applied)) { colors[key] = String(value); send[key] = value; }
  if (Object.keys(colors).length) {
    // Even for both, measure only current brightness. Warn that the same colors saved for the other brightness remain unchecked.
    if (scheme === now || scheme === 'both') {
      // Include background images and reject text contrast below 3:1 over them. For inactive themes use their own file images and variables (base).
      const images = imageLayers(measured);
      const verdict = checkPatchContrast(colors, images, targetLayers(measured), base);
      for (const item of verdict.rejected) { rejected.push({ key: item.key, code: 'contrast-low', note: String(item.ratio) }); delete send[item.key]; }
      if (verdict.weak !== null) warnings.push('contrast-weak');
      if (scheme === 'both') warnings.push('unchecked-scheme');
    } else warnings.push('unchecked-scheme');
  }
  if (!Object.keys(send).length) return fail('failed', sk('settings.themeAi.rejectedAll', rejectionText(rejected)), refusalData(rejected, [], { warnings }));

  // Return request-wide save failure codes with prior key rejections, or just the reason without rejections.
  const refused = (code: string, limit?: ThemeResult['limit']): ScreenCommandResult => (rejected.length
    ? fail('failed', sk('settings.themeAi.failedRejected', { ...bilingual('reason', language => themeErrorText(code, limit, language)), ...rejectionText(rejected) }), refusalData(rejected, [], { warnings, code, limit }))
    : fail('failed', themeErrorKey(code, limit)));

  // Check the deadline before sending to prevent late saves after the caller has returned unconfirmed.
  // Report deadline expiry as timed-out, distinct from font-unchecked. The main process checks the same deadline at queue entry and just before commit.
  if (Date.now() > deadline) return refused('timed-out');
  const result = await sendTheme({ op: 'set', values: send, scheme, ...(themeId ? { themeId } : {}), ...(context?.sessionId ? { sessionId: context.sessionId } : {}) }, { deadline });
  if (!result.ok) {
    // Keep all storage and font rejection codes per key (font-missing, bad-font, bad-license, too-large, etc.) alongside earlier UI rejections like inactive-theme and contrast-low.
    rejected.push(...(result.rejected ?? []));
    // For bad-value all remaining keys failed, so the list explains why. Lead with other codes such as unknown-theme and timed-out before listing rejections.
    if (result.code === 'bad-value' && rejected.length) return fail('failed', sk('settings.themeAi.rejectedAll', rejectionText(rejected)), refusalData(rejected, [], { warnings, result }));
    return refused(result.code ?? 'internal', result.limit);
  }
  rejected.push(...(result.rejected ?? []));
  const applied = result.applied ?? [];
  if (rejected.length) {
    const appliedText = `${shown(applied.slice(0, NAMES_MAX).join(', '), 300)}${result.created ? ` +created ${result.created.id}` : ''}`;
    const warned = warnings.length ? ` · warnings=${warnings.join(',')}` : '';
    return fail('failed', applied.length || result.created
      ? sk('settings.themeAi.partial', { applied: `${appliedText || '-'}${warned}`, ...rejectionText(rejected) })
      : sk('settings.themeAi.rejectedAll', rejectionText(rejected)), refusalData(rejected, applied, { warnings, result }));
  }
  return written(result, { applied: applied.slice(0, NAMES_MAX), ...(applied.length > NAMES_MAX ? { appliedTotal: applied.length } : {}), ...(warnings.length ? { warnings } : {}) });
};

// ---- Backgrounds ----

/** Image arguments shared by theme-background and theme-target-background. Return null without changes. */
function backgroundPatch(args: ScreenCommandArgs): { patch: ThemeBgPatch; assetId?: string; remove: boolean; opacity?: number; fit?: string; blur?: number } | null {
  const assetId = str(args, 'assetId');
  const remove = args.remove === true;
  const opacity = num(args, 'opacity');
  const fit = str(args, 'fit');
  const position = str(args, 'position');
  const blur = num(args, 'blur');
  if (!assetId && !remove && opacity === undefined && fit === undefined && position === undefined && blur === undefined) return null;
  const patch: ThemeBgPatch = {
    ...(assetId ? { assetId } : {}), ...(remove ? { remove: true } : {}),
    ...(opacity !== undefined ? { opacity } : {}), ...(fit !== undefined ? { fit } : {}), ...(position !== undefined ? { position } : {}), ...(blur !== undefined ? { blur } : {}),
  };
  return { patch, assetId, remove, opacity, fit, blur };
}

/**
 * Window video accepts assetId with optional opacity, remove or opacity alone. The main process checks and saves files.
 * Apply the same opacity contrast check as settings (checkVideoOpacity in theme-actions.ts).
 */
async function videoBackground(args: ScreenCommandArgs, snapshot: ThemeSnapshot, context: Parameters<Handler>[2]): Promise<ScreenCommandResult> {
  if (str(args, 'scope') !== 'window') return invalid('scope', ['window']);
  const extra = (['fit', 'position', 'blur'] as const).find(name => args[name] !== undefined);
  if (extra) return invalid(extra);
  const assetId = str(args, 'assetId');
  const remove = args.remove === true;
  const opacity = num(args, 'opacity');
  if (remove && (assetId || opacity !== undefined)) return invalid('remove');
  if (!assetId && !remove && opacity === undefined) return invalid('assetId');
  if (!remove && (assetId || snapshot.current?.backgrounds.window?.video)) {
    const verdict = checkVideoOpacity(snapshot, opacity, Boolean(assetId));
    if (!verdict.ok) return fail('failed', verdict.max === null ? sk('settings.themeAi.bgContrastNone') : sk('settings.themeAi.bgContrast', { max: verdict.max.toFixed(2) }));
  }
  const result = await sendTheme({
    op: 'background', scope: 'window', media: 'video',
    ...(assetId ? { assetId } : {}), ...(remove ? { remove: true } : {}), ...(opacity !== undefined ? { opacity } : {}),
    ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
  }, { deadline: (context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS) - COMMAND_MARGIN_MS });
  return written(result, {
    ...(result.video ? { video: { name: shown(result.video.name, 60), bytes: result.video.bytes } } : {}),
    ...(remove ? { removed: true } : { next: 'screen.theme-read part=summary' }),
  });
}

const themeBackground: Handler = async (args, _pane, context) => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const { snapshot } = checked;
  const media = str(args, 'media');
  if (media !== undefined) return media === 'video' ? videoBackground(args, snapshot, context) : invalid('media', ['video']);
  const scope = str(args, 'scope');
  if (scope === undefined || !(SCOPES as readonly string[]).includes(scope)) return invalid('scope', SCOPES);
  const area = scope as ThemeBgArea;
  const parsed = backgroundPatch(args);
  if (!parsed) return fail('failed', sk('settings.themeAi.bgNoImage'));
  const { patch, assetId, remove, opacity, fit, blur } = parsed;
  const current = snapshot.current?.backgrounds[area];
  const request: ThemeRequest = { op: 'background', scope: area, ...patch, ...(context?.sessionId ? { sessionId: context.sessionId } : {}) };
  // For existing or incoming images, measure worst-case contrast with current brightness text colors without examining image content.
  if (!remove && (assetId || current?.image)) {
    const asked = opacity ?? current?.opacity ?? 0.12;
    // Assume full range for unknown new assetId content. Use stored ranges for imported images.
    const own = { ...(!assetId && current?.range ? { range: current.range } : {}), partial: isPartialFit(fit ?? current?.fit, blur ?? current?.blur) };
    const verdict = checkBackgroundOpacity(area, asked, imageLayers(snapshot, area), own);
    if (!verdict.ok) return fail('failed', verdict.max === null ? sk('settings.themeAi.bgContrastNone') : sk('settings.themeAi.bgContrast', { max: verdict.max.toFixed(2) }));
  }
  // Use the theme-set deadline for connected window image chunk transfer and queued saves, reserving reply time from the wait deadline.
  return written(await sendTheme(request, { deadline: (context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS) - COMMAND_MARGIN_MS }));
};

/**
 * Target one pane set or conversation. Without id use the current set or calling session. host is this window's local or connected computer.
 * Measure the single image over the opaque conversation surface via checkTargetBackgroundOpacity in theme-contrast.ts. The main process never creates a missing theme.
 */
const themeTargetBackground: Handler = async (args, _pane, context) => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const { snapshot } = checked;
  const kindText = str(args, 'target');
  if (kindText === undefined || !(THEME_TARGET_KINDS as readonly string[]).includes(kindText)) return invalid('target', THEME_TARGET_KINDS);
  const kind = kindText as ThemeTargetKind;
  const host = targetHost();
  if (!host) return fail('failed', sk('settings.themeAi.unavailable'));
  const id = str(args, 'id') || (kind === 'set' ? currentSetId() : context?.sessionId);
  if (!id) return invalid('id');
  const parsed = backgroundPatch(args);
  if (!parsed) return fail('failed', sk('settings.themeAi.bgNoImage'));
  const { patch, assetId, remove, opacity, fit, blur } = parsed;
  const current = snapshot.targets.items.find(item => item.host === host && item.kind === kind && item.id === id)?.bg;
  if (!remove && (assetId || current?.image)) {
    const asked = opacity ?? current?.opacity ?? 0.12;
    // Stored ranges describe the current baked image. New images or blur changes trigger regeneration and can widen the range as blur decreases, so assume full range.
    const sameImage = !assetId && (blur === undefined || blur === current?.blur);
    const own = { ...(sameImage && current?.range ? { range: current.range } : {}), partial: isPartialTargetFit(fit ?? current?.fit) };
    const verdict = checkTargetBackgroundOpacity(asked, own);
    if (!verdict.ok) return fail('failed', verdict.max === null ? sk('settings.themeAi.bgContrastNone') : sk('settings.themeAi.bgContrast', { max: verdict.max.toFixed(2) }));
  }
  // Use the theme-set deadline for connected window image chunk transfer and queued saves.
  const deadline = (context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS) - COMMAND_MARGIN_MS;
  return written(await sendTheme({ op: 'target-background', host, kind, id, ...patch, ...(context?.sessionId ? { sessionId: context.sessionId } : {}) }, { deadline }), { target: kind, id: shown(id, 200) });
};

// ---- Scenes ----

/**
 * Add a theme scene, change its layer or remove it. Pass the .html assetId staged by app.theme-asset-stage. The main process validates and saves.
 * With layer alone and no assetId, change only the current scene layer.
 */
const themeScene: Handler = async (args, _pane, context) => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const assetId = str(args, 'assetId');
  const layer = str(args, 'layer');
  const remove = args.remove === true;
  if (layer !== undefined && !(THEME_SCENE_LAYERS as readonly string[]).includes(layer)) return invalid('layer', THEME_SCENE_LAYERS);
  if (remove ? assetId !== undefined || layer !== undefined : !assetId && !layer) return invalid('assetId');
  const themeId = str(args, 'themeId');
  // Use the theme-set deadline for connected window file chunk transfer and queued saves.
  const deadline = (context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS) - COMMAND_MARGIN_MS;
  const result = await sendTheme({
    op: 'scene', ...(themeId ? { themeId } : {}), ...(assetId ? { assetId } : {}), ...(layer ? { layer } : {}), ...(remove ? { remove: true } : {}),
    ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
  }, { deadline });
  return written(result, remove ? { removed: true } : { next: 'screen.theme-read part=scene' });
};

// ---- Imported icons ----

/**
 * Add or remove imported icons. Pass files staged by app.theme-asset-stage as assetId (.json or .svg) and notices as noticeAssetId (.txt or .md).
 * Check only argument shape here. The main process validates, rewrites and saves SVG. Report rejected and missing names alongside successful imports.
 */
const themeIcons: Handler = async (args, _pane, context) => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const assetId = str(args, 'assetId');
  const removeText = str(args, 'remove');
  if (assetId && removeText !== undefined) return fail('failed', themeErrorKey('bad-request'));
  let request: ThemeIconsRequest;
  if (removeText !== undefined) {
    const names = removeText.trim() === 'all' ? 'all' : removeText.split(',').map(name => name.trim()).filter(Boolean);
    if (names !== 'all' && !names.length) return invalid('remove');
    request = { op: 'icons', remove: names };
  } else {
    if (!assetId) return invalid('assetId');
    const license = str(args, 'license');
    if (license === undefined || !(THEME_ICON_LICENSES as readonly string[]).includes(license)) return invalid('license', THEME_ICON_LICENSES);
    const name = str(args, 'name');
    const source = str(args, 'source');
    const noticeAssetId = str(args, 'noticeAssetId');
    const merge = str(args, 'merge');
    request = {
      op: 'icons', assetId, license,
      ...(name ? { name } : {}), ...(source ? { source } : {}), ...(noticeAssetId ? { noticeAssetId } : {}),
      ...(merge === 'true' || merge === 'false' ? { merge: merge === 'true' } : {}),
    };
  }
  // Use the theme-set deadline for connected window icon and notice chunk transfer and queued saves.
  const deadline = (context?.deadline ?? Date.now() + SCREEN_COMMAND_WAIT_MS) - COMMAND_MARGIN_MS;
  const result = await sendTheme({ ...request, ...(context?.sessionId ? { sessionId: context.sessionId } : {}) }, { deadline });
  const rejected = result.rejected ?? [];
  const refusedPart = {
    ...(rejected.length ? { rejected: rejected.slice(0, NAMES_MAX).map(item => ({ key: shown(item.key, 40), code: item.code, ...(item.limit ? { limit: item.limit } : {}), ...(item.note ? { note: shown(item.note, 40) } : {}) })) } : {}),
    ...(rejected.length > NAMES_MAX ? { rejectedTotal: rejected.length } : {}),
  };
  // Include rejections even on total failure so AI can see the reasons.
  if (!result.ok) return rejected.length ? fail('failed', sk('settings.themeAi.rejectedAll', rejectionText(rejected))) : written(result);
  const missing = result.icons?.missing.filter(activeIconName) ?? [];
  return written(result, {
    applied: result.applied?.length ?? 0,
    ...refusedPart,
    ...(result.icons ? { icons: { count: result.icons.count, missing: missing.slice(0, NAMES_MAX).map(name => shown(name, 40)), ...(missing.length > NAMES_MAX ? { missingTotal: missing.length } : {}) } } : {}),
  });
};

// ---- Undo, defaults and theme management ----

const themeUndo: Handler = async args => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const of = str(args, 'of') ?? 'theme';
  if (of !== 'theme' && of !== 'targets') return invalid('of', ['theme', 'targets']);
  const result = await sendTheme({ op: 'undo', of });
  return written(result, result.snapshot ? { historyLeft: of === 'targets' ? result.snapshot.targetsHistoryCount : result.snapshot.historyCount } : {});
};

const themeReset: Handler = async args => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const scope = str(args, 'scope');
  if (scope !== 'all' && scope !== 'keys') return invalid('scope', ['all', 'keys']);
  const keys = parseStrings(str(args, 'keysJson'));
  const areas = parseStrings(str(args, 'areasJson'));
  if (str(args, 'keysJson') !== undefined && !keys) return invalid('keysJson');
  if (str(args, 'areasJson') !== undefined && !areas) return invalid('areasJson');
  if (scope === 'keys' && (keys?.includes('icons.set') || !(keys?.length || areas?.length))) return invalid('keysJson');
  const result = await sendTheme({ op: 'reset', scope, ...(keys ? { keys } : {}), ...(areas ? { areas } : {}) });
  const refused = result.ok ? result.rejected ?? [] : [];
  if (refused.length) {
    const appliedNow = result.applied ?? [];
    return fail('failed', appliedNow.length
      ? sk('settings.themeAi.partial', { applied: shown(appliedNow.slice(0, NAMES_MAX).join(', '), 300), ...rejectionText(refused) })
      : sk('settings.themeAi.rejectedAll', rejectionText(refused)));
  }
  return written(result);
};

const themeCreate: Handler = async args => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const name = str(args, 'name');
  const from = str(args, 'from');
  return written(await sendTheme({ op: 'create', ...(name !== undefined ? { name } : {}), ...(from !== undefined ? { from } : {}) }));
};

const themeSwitch: Handler = async args => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const themeId = str(args, 'themeId');
  if (!themeId) return invalid('themeId');
  return written(await sendTheme({ op: 'switch', themeId: themeId === 'none' ? null : themeId }), { themeId: themeId === 'none' ? null : themeId });
};

const themeRename: Handler = async args => {
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  const themeId = str(args, 'themeId');
  const name = str(args, 'name');
  if (!themeId) return invalid('themeId');
  if (name === undefined) return invalid('name');
  return written(await sendTheme({ op: 'rename', themeId, name }), { name: shown(name, THEME_LIMITS.nameMax + 8) });
};

/** For change commands the backend previews once before showing the card. Summarize only the theme name to delete without side effects. */
const themeDelete: Handler = async args => {
  const themeId = str(args, 'themeId');
  if (isPreview(args)) {
    const name = themeId ? (await readThemes())?.themes.find(item => item.id === themeId)?.name : undefined;
    return name ? previewDone(t('settings.themeAi.summaryDelete', { name })) : fail('failed', sk('settings.themeAi.noTheme'));
  }
  const checked = await guarded(args);
  if (isFailure(checked)) return checked;
  if (!themeId) return invalid('themeId');
  return written(await sendTheme({ op: 'delete', themeId }), { deleted: themeId });
};

export const THEME_COMMAND_HANDLERS: Record<ThemeCommandId, Handler> = {
  'theme-read': themeRead,
  'theme-set': themeSet,
  'theme-scene': themeScene,
  'theme-background': themeBackground,
  'theme-target-background': themeTargetBackground,
  'theme-icons': themeIcons,
  'theme-undo': themeUndo,
  'theme-reset': themeReset,
  'theme-create': themeCreate,
  'theme-switch': themeSwitch,
  'theme-rename': themeRename,
  'theme-delete': themeDelete,
};
