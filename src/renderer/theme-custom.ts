// Apply the custom theme to this view.
// Apply the main process's validated variable map to html from window argument theme.custom.initial and lair:theme-custom snapshots.
// Use supplied values directly after checking variable names against THEME_TOKENS. Call setProperty only for changes and removeProperty for omissions.
// Skip unchanged styles to avoid recalculation. Switch maps when the color scheme (html[data-theme]) changes.
// Build file @font-face rules only from hash IDs, keeping user text out of CSS. Use lair-theme: in CSS URLs and fetch only imported icon packs (icon-render.ts applyIconPack) under CSP connect-src.
// Set area image variables (--bg-{area}-*) inline on AREA_HOLDERS below. Inherited variable changes recalculate the entire subtree,
// so scoping prevents sidebar image changes from recalculating long chat panes. Keep shared colors and fonts on html.
// Pass snapshot targets for set and conversation backgrounds to theme-targets.ts to apply to panes without another subscription.
import { buildThemeApply, THEME_APPLY_VAR_NAMES } from '../logic/theme-apply.js';
import { isFontId, isFontName, isThemeId, themeAssetUrl } from '../logic/theme-values.js';
import { type ThemeApplyList, type ThemeFile, type ThemeSnapshot } from '../shared/theme-catalog.js';
import type { UiThemeBridge } from '../shared/ui-theme-types.js';
import { applyFileIcons, applyIconPack, applyIconScale, applyIconSet } from './icon-render.js';
import { setThemeTerminalFont } from './terminal.js';
import { applyThemeScene, disposeThemeMotion, themeSceneColorsChanged } from './theme-motion.js';
import { receiveTargets } from './theme-targets.js';
import { isWebClient } from './web-notify.js';

type CustomBridge = NonNullable<UiThemeBridge['custom']>;
const customBridge = (): CustomBridge | undefined => window.lair?.theme?.custom;

const ALLOWED = THEME_APPLY_VAR_NAMES;

// Command search uses only startup and broadcast choices without rereading remote themes.
export let themeChoices: (Pick<ThemeSnapshot, 'active' | 'themes' | 'historyCount'> & { canUndo: boolean }) | null = null;

/** One html dataset attribute per attrs field. setImage, sidebarImage and panelImage are true only for areas with images. */
const ATTRIBUTES = { layers: 'themeLayers', windowImage: 'themeWindowImage', title: 'themeTitle', text: 'themeText', setImage: 'themeSetImage', sidebarImage: 'themeSidebarImage', panelImage: 'themePanelImage' } as const;

const root = (): HTMLElement => document.documentElement;
const schemeNow = (): 'light' | 'dark' => (root().dataset.theme === 'light' ? 'light' : 'dark');

/** Last accepted map used to discard older broadcasts for the same theme. */
let last: ThemeApplyList | null = null;
/** Track variables applied to html so omitted ones can be removed. */
let applied: Record<string, string> = {};
let appliedTerminalFont: string | null = null;
/** Theme variables used by settings (styles/settings-v2-theme.css). Settings follows the theme when any is customized for the current scheme. */
const SETTINGS_COLOR_VARS: ReadonlySet<string> = new Set(['--area-chat-bg', '--text-primary', '--text-secondary', '--text-tertiary', '--border', '--bg-sunken', '--action', '--link', '--text-on-accent']);
let appliedColorKey = '';
/** One <style> per font with ID lair-theme-font-<font ID>. Leave identical rules untouched and remove only missing fonts. */
const fontStyles = new Map<string, { css: string; el: HTMLStyleElement }>();
/** Currently rendered icon set. Initial icons use regular (icons.ts). */
let appliedIconSet = 'regular';
/** Latest applyIconSet promise used by themeIconsReady before first paint. */
let iconLoad: Promise<void> | null = null;
/** Current imported icon pack URL or null and latest applyIconPack promise. */
let appliedIconPack: string | null = null;
let iconPackLoad: Promise<void> | null = null;
/** One startup snapshot read promise awaited by themeIconsReady. */
let firstRead: Promise<void> | null = null;
/** Whether the first snapshot synced @font-face. Returning web users may already have the same cached theme revision, but fonts still need one registration. */
let fontsSynced = false;
/** Bound icon waiting before first paint so failed or slow loads cannot stall startup. */
const ICON_WAIT_MS = 300;

function isList(value: unknown): value is ThemeApplyList {
  const list = value as ThemeApplyList | null;
  return typeof list === 'object' && list !== null && typeof list.revision === 'number' && typeof list.light === 'object' && list.light !== null
    && typeof list.dark === 'object' && list.dark !== null && typeof list.attrs === 'object' && list.attrs !== null;
}

/** Keep only listed variable names with string values. */
function allowedOnly(source: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) if (ALLOWED.has(name) && typeof value === 'string') kept[name] = value;
  return kept;
}

const AREA_VAR = /^--bg-(window|sidebar|chat|panel)-/;
/**
 * Area image variable holders exist in index.html for the app lifetime. Replacing them during render would lose values.
 * - window uses #app containing the #app::before image layer.
 * - sidebar uses #sidebar containing its image layer. Only the list inside rerenders.
 * - chat uses stable #view-container around .pane-grid because panes.ts buildGrid recreates the image-bearing grid on layout changes.
 * - panel uses each .right-split-panel. Their shared ancestor #workspace includes chat DOM and would fail to narrow scope.
 *   Each panel shell is fixed in index.html. renderShell in file-library.ts and work-materials.ts changes only className, so apply to each shell.
 * Fall back to html when a holder is missing, such as in tests.
 */
function holders(name: string): HTMLElement[] {
  const area = AREA_VAR.exec(name)?.[1];
  let found: HTMLElement[] = [];
  if (area === 'window') found = [document.getElementById('app')].filter((item): item is HTMLElement => item !== null);
  else if (area === 'sidebar') found = [document.getElementById('sidebar')].filter((item): item is HTMLElement => item !== null);
  else if (area === 'chat') found = [document.getElementById('view-container')].filter((item): item is HTMLElement => item !== null);
  else if (area === 'panel') found = Array.from(document.querySelectorAll<HTMLElement>('.right-split-panel'));
  // On the web also set on body because its data-theme token declarations mask html values.
  return found.length ? found : isWebClient() ? [root(), document.body] : [root()];
}

/** Apply only changed variables and remove omissions. Return true if anything changed. */
function putVariables(next: Record<string, string>): boolean {
  let changed = false;
  for (const name of Object.keys(applied)) {
    if (Object.hasOwn(next, name)) continue;
    for (const holder of holders(name)) holder.style.removeProperty(name);
    changed = true;
  }
  for (const [name, value] of Object.entries(next)) {
    if (applied[name] === value) continue;
    for (const holder of holders(name)) holder.style.setProperty(name, value);
    changed = true;
  }
  applied = next;
  return changed;
}

/** Sync html attributes with attrs, skipping matches. */
function putAttributes(attrs: ThemeApplyList['attrs']): boolean {
  const target = root();
  let changed = false;
  for (const key of Object.keys(ATTRIBUTES) as Array<keyof typeof ATTRIBUTES>) {
    const name = ATTRIBUTES[key];
    const want = attrs[key] === true;
    if (want === (name in target.dataset)) continue;
    if (want) target.dataset[name] = ''; else delete target.dataset[name];
    changed = true;
  }
  return changed;
}

/** Terminal and code views watch data-theme-rev to reread colors. */
function bumpRevision(): void {
  const target = root();
  target.dataset.themeRev = String((Number(target.dataset.themeRev) || 0) + 1);
}

/** Apply the current scheme's map. A 'scheme' reason indicates a scheme change. */
function render(list: ThemeApplyList, reason: 'list' | 'scheme'): void {
  const variablesChanged = putVariables(allowedOnly(schemeNow() === 'light' ? list.light : list.dark));
  putAttributes(list.attrs);
  // Notify any playing scene of color changes. Do nothing without a scene.
  if (variablesChanged || reason === 'scheme') themeSceneColorsChanged();
  const colorKey = typeof list.colorKey === 'string' ? list.colorKey : '';
  const colorsChanged = colorKey !== appliedColorKey;
  appliedColorKey = colorKey;
  // Set html[data-settings-colored] (styles/settings-v2-theme.css) only for schemes containing settings colors. Evaluate separately from terminal and code color fingerprints.
  const settingsColored = Object.keys(allowedOnly(schemeNow() === 'light' ? list.light : list.dark)).some(name => SETTINGS_COLOR_VARS.has(name));
  if (settingsColored !== ('settingsColored' in root().dataset)) { if (settingsColored) root().dataset.settingsColored = ''; else delete root().dataset.settingsColored; }
  // Repaint on color fingerprint changes or scheme changes replacing terminal or code color variables, even if terminal observers already read them.
  if (colorsChanged || (reason === 'scheme' && variablesChanged && colorKey)) bumpRevision();
  const font = typeof list.terminalFont === 'string' ? list.terminalFont : null;
  if (font !== appliedTerminalFont) {
    appliedTerminalFont = font;
    setThemeTerminalFont(font);
  }
  // Switch icon sets only on weight changes from the initial regular set. icon-render.ts retains the current set on load failure.
  const iconSet = typeof list.iconSet === 'string' ? list.iconSet : 'regular';
  if (iconSet !== appliedIconSet) {
    appliedIconSet = iconSet;
    iconLoad = applyIconSet(list.iconSet).catch(() => undefined);
  }
  // Track theme icon overrides to cut out overlaps with header number badges in app.css.
  root().toggleAttribute('data-theme-icons', iconSet !== 'regular' || typeof list.iconPack?.url === 'string');
  applyIconScale(typeof list.iconScale === 'number' ? list.iconScale : null);
  applyFileIcons(list.fileIcons ?? {}, list.fileLabel !== false);
  // Load imported icons only on pack URL changes. Older maps lack this field. Skip pack reads for themes without imports.
  const pack = list.iconPack;
  const iconPack = pack && typeof pack.url === 'string' ? pack.url : null;
  if (iconPack !== appliedIconPack) {
    appliedIconPack = iconPack;
    // Restore the recorded URL on load or validation failure so the next application retries the same URL.
    iconPackLoad = applyIconPack(iconPack).then(ok => { if (!ok && appliedIconPack === iconPack) appliedIconPack = null; }, () => undefined);
  }
}

/**
 * Wait up to 300 ms for the initial window argument or first read's selected icon set and imported pack to load and apply. Resolve even on failure and clear the timer.
 * app.ts waits before openFirstScreen. Resolve immediately for regular icons without imports.
 */
export function themeIconsReady(): Promise<void> {
  if (!firstRead && !iconLoad && !iconPackLoad) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, ICON_WAIT_MS); });
  // Wait first for the initial read applying target backgrounds and font faces, then for icon loads it starts. Share one 300 ms limit.
  const work = (async () => {
    await firstRead;
    await Promise.all([iconLoad, iconPackLoad].filter((item): item is Promise<void> => item !== null));
  })().catch(() => undefined);
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Current theme file @font-face rules keyed by font ID, built only from app-validated hash IDs, hash names and theme IDs. */
function fontFaceRules(file: ThemeFile | null): Map<string, string> {
  const rules = new Map<string, string>();
  if (!file || !isThemeId(file.id)) return rules;
  for (const [id, info] of Object.entries(file.fonts ?? {})) {
    if (!isFontId(id) || !info || !isFontName(info.file)) continue;
    const weight = Number.isInteger(info.weight) && info.weight >= 1 && info.weight <= 1000 ? info.weight : 400;
    const style = info.style === 'italic' ? 'italic' : 'normal';
    rules.set(id, `@font-face { font-family: "lair-f-${id}"; src: url("${themeAssetUrl('font', info.file, file.id, isWebClient())}"); font-weight: ${weight}; font-style: ${style}; font-display: swap; }`);
  }
  return rules;
}

/** Add, remove or replace only changed @font-face rules. Return changed IDs so terminals using those fonts can reload and remeasure. */
function syncFontFaces(file: ThemeFile | null): string[] {
  const want = fontFaceRules(file);
  const changed: string[] = [];
  for (const [id, entry] of fontStyles) {
    if (want.has(id)) continue;
    entry.el.remove();
    fontStyles.delete(id);
    changed.push(id);
  }
  for (const [id, css] of want) {
    const have = fontStyles.get(id);
    if (have?.css === css) continue;
    if (have) { have.el.textContent = css; have.css = css; } else {
      const el = document.createElement('style');
      el.id = `lair-theme-font-${id}`;
      el.textContent = css;
      document.head.append(el);
      fontStyles.set(id, { css, el });
    }
    changed.push(id);
  }
  return changed;
}

/**
 * Accept broadcast and read snapshots. Discard older revisions of the same theme. For identical revisions retain the map and sync only font rules.
 * Revision counters are per theme, so accept smaller revisions when switching themes.
 */
function receive(snapshot: ThemeSnapshot): void {
  if (snapshot) {
    const { active, themes, historyCount } = snapshot;
    themeChoices = { active, themes, historyCount, canUndo: Boolean(snapshot.current && historyCount) };
  }
  // Target backgrounds have independent revisions. Forward them before discarding by theme revision.
  receiveTargets(snapshot?.targets);
  const file = snapshot?.current ?? null;
  // On web skip rebuilding maps and fonts for equal or older revisions of the same theme (target-only reads). Allow initial desktop font registration through.
  if (isWebClient() && last !== null && last.themeId === (file?.id ?? null) && (file?.revision ?? 0) <= last.revision) {
    applyThemeScene(file?.id, file?.scene, snapshot?.effectsDisabled === true, file?.backgrounds?.window?.video);
    // Sync font rules only on the first snapshot because the cache already applied the map. Skip subsequent identical revisions.
    if (!fontsSynced) {
      fontsSynced = true;
      const changed = syncFontFaces(file);
      if (appliedTerminalFont && changed.some(id => appliedTerminalFont!.includes(`lair-f-${id}`))) setThemeTerminalFont(appliedTerminalFont, true);
    }
    return;
  }
  fontsSynced = true;
  const list = buildThemeApply(file, isWebClient());
  const sameTheme = last !== null && last.themeId === list.themeId;
  if (sameTheme && list.revision < last!.revision) return;
  // Scenes and background videos arrive only via snapshots, absent from initial window arguments. theme-motion.ts skips identical scenes and videos.
  applyThemeScene(file?.id, file?.scene, snapshot?.effectsDisabled === true, file?.backgrounds?.window?.video);
  const fontsChanged = syncFontFaces(file);
  const terminalFontBefore = appliedTerminalFont;
  if (!(sameTheme && list.revision === last!.revision)) {
    last = list;
    render(list, 'list');
  }
  // Terminals load newly registered file fonts before remeasuring cells. Skip duplicate work if applying a changed terminal font in this update already loaded and measured it.
  if (appliedTerminalFont === terminalFontBefore && appliedTerminalFont && fontsChanged.some(id => appliedTerminalFont!.includes(`lair-f-${id}`))) setThemeTerminalFont(appliedTerminalFont, true);
}

/**
 * Call once at the start of app.ts start before first paint. Apply window arguments, subscribe to broadcasts and read one snapshot for file font rules.
 * The returned function removes subscriptions and scheme observation on pagehide at window close.
 */
export function wireThemeCustom(onChoicesChange: () => void): () => void {
  const bridge = customBridge();
  if (!bridge) return () => undefined;
  const initial = bridge.initial;
  if (isList(initial)) { last = initial; render(initial, 'list'); }
  let alive = true;
  const apply = (snapshot: ThemeSnapshot) => {
    if (!alive) return;
    const before = themeChoices;
    receive(snapshot);
    if (before?.active !== themeChoices?.active || before?.canUndo !== themeChoices?.canUndo
      || before?.themes.length !== themeChoices?.themes.length) onChoicesChange();
  };
  const stopBroadcast = bridge.onChange(apply);
  // Switch to the matching map on color scheme changes (html[data-theme]).
  const watcher = new MutationObserver(() => { if (last) render(last, 'scheme'); });
  watcher.observe(root(), { attributes: true, attributeFilter: ['data-theme'] });
  // The initial map lacks the font file table. Read once for @font-face and initial values in windows without a map. Keep defaults on read failure.
  // themeIconsReady waits within its limit before the first screen so target backgrounds and fonts can reach first paint.
  firstRead = bridge.read().then(apply, () => undefined);
  const stop = () => {
    if (!alive) return;
    alive = false;
    stopBroadcast();
    watcher.disconnect();
    disposeThemeMotion();
  };
  // Register cleanup only here. Keep subscriptions on persisted pagehide for restoration from bfcache.
  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    window.removeEventListener('pagehide', onPageHide);
    stop();
  };
  window.addEventListener('pagehide', onPageHide);
  return stop;
}
