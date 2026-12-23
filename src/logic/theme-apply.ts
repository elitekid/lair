/**
 * Convert a custom theme file to CSS variables for both main process window arguments and renderer broadcasts.
 * Validation runs before saving. Convert only listed names, skip unknown values and let CSS supply defaults for missing variables.
 */
import { THEME_BG_AREAS, THEME_ICON_SETS, THEME_TOKENS, type ThemeApplyList, type ThemeBackground, type ThemeFile } from '../shared/theme-catalog';
import { MONO_FALLBACK, SANS_FALLBACK } from './theme-fonts';
import { cssValueOf, parseColor, parseFileIconMap, themeAssetUrl } from './theme-values';

// Generated from native/assets/theme.pruv. The browser shares the key order and brightness selection table.
const styleDerived = ["status.warn --warn-rgb","accent.action --action-rgb --accent-rgb --focus-rgb"] as const;
const styleFits = ["cover cover no-repeat","contain contain no-repeat","tile auto repeat","center auto no-repeat"] as const;
const styleKeys = ["font.ui","font.body","font.mono","font.terminal","title.sidebar","title.pane","text.scale","text.bodyScale","text.monoScale","icons.set","icons.scale","icons.files","icons.fileLabel","regular","off","terminal.","code.","--term-{scheme}"] as const;
const [ui, body, mono, terminal, sidebar, pane, scale, bodyScale, monoScale,
  setKey, scaleKey, filesKey, labelKey, DEFAULT_ICON_SET, labelOff, terminalPrefix, codePrefix, termVariable] = styleKeys;
const styleBackground = '0021';
const stylePair = '02684578';
const styleMarks = '02222222133333331333333313333333';
const terminalRow = THEME_TOKENS.find(row => row.key === terminal);

/** Append slot defaults generated from --font-sans and --font-mono in 00-tokens.css to font.* values. Body text falls back to the current UI font (--font-sans) for missing glyphs. */
const FONT_FALLBACK: Record<string, string> = { [ui]: SANS_FALLBACK, [body]: 'var(--font-sans)', [mono]: MONO_FALLBACK, [terminal]: MONO_FALLBACK };

/** Map fit to CSS size and repeat for both region images here and target backgrounds in renderer/theme-targets.ts. */
const fits = styleFits.map(row => row.split(' '));
const defaultFit = fits[0][0] as ThemeBackground['fit'];
export const THEME_BG_FIT: Readonly<Record<ThemeBackground['fit'], { size: string; repeat: string }>> =
  Object.fromEntries(fits.map(([key, size, repeat]) => [key, { size, repeat }])) as Record<ThemeBackground['fit'], { size: string; repeat: string }>;

// Compute names by brightness and derived color targets once. The table stays fixed as values change.
const derived = new Map(styleDerived.map(row => {
  const [key, ...names] = row.split(' ');
  return [key, names] as const;
}));
const paletteRows = THEME_TOKENS.filter(row => row.vars.length).map(row => ({
  row,
  rgbNames: derived.get(row.key),
  vars: row.vars.map(name => ({
    light: name.replace('{scheme}', 'light'), dark: name.replace('{scheme}', 'dark'),
    terminal: name.startsWith(termVariable),
  })),
}));

/** The renderer filters incoming lists to table vars for both brightness modes plus --warn-rgb and background layer variables generated here. */
export const THEME_APPLY_VAR_NAMES: ReadonlySet<string> = (() => {
  const names = new Set<string>([...derived.values()].flat());
  for (const { vars } of paletteRows) for (const { light, dark } of vars) { names.add(light); names.add(dark); }
  for (const area of THEME_BG_AREAS) for (const field of ['image', 'opacity', 'size', 'repeat', 'pos', 'blur']) names.add(`--bg-${area}-${field}`);
  return names;
})();

function backgroundVars(file: ThemeFile, out: Record<string, string>, web: boolean): boolean {
  let any = false;
  for (const area of THEME_BG_AREAS) {
    const bg = file.backgrounds[area];
    const candidate = bg?.image ? THEME_BG_FIT[bg.fit] : undefined;
    const step = styleBackground[Number(!!bg?.image) * 2 + Number(!!candidate)];
    if (step === '0') continue;
    any = true;
    const fit = step === '1' ? candidate! : THEME_BG_FIT[defaultFit];
    out[`--bg-${area}-image`] = `url("${themeAssetUrl('img', bg!.image!, file.id, web)}")`;
    out[`--bg-${area}-opacity`] = String(bg!.opacity);
    out[`--bg-${area}-size`] = fit.size;
    out[`--bg-${area}-repeat`] = fit.repeat;
    out[`--bg-${area}-pos`] = bg!.position;
    out[`--bg-${area}-blur`] = `${bg!.blur}px`;
  }
  return any;
}

// Generate both brightness modes and opposite-brightness terminal variables in one pass.
// Skip rebuilding CSS and derived colors when there are no overrides.
function palettes(file: ThemeFile, web: boolean) {
  const light: Record<string, string> = {}, dark: Record<string, string> = {};
  const lightTerm: Record<string, string> = {}, darkTerm: Record<string, string> = {};
  for (const { row, vars, rgbNames } of paletteRows) {
    const key = row.key;
    const common = file.values[key];
    const slot = Number(common !== undefined) * 4 + Number(Object.hasOwn(file.light, key)) * 2 + Number(Object.hasOwn(file.dark, key));
    const pair = Number(stylePair[slot]);
    if (!pair) continue;
    let css: string | undefined, rgb: string | undefined;
    for (const scheme of ['light', 'dark'] as const) {
      const source = scheme === 'light' ? Math.floor(pair / 3) : pair % 3;
      if (!source) continue;
      const value = source === 2 ? file[scheme][key] : common;
      if (value === undefined) continue;
      if (css === undefined || pair !== 4) {
        css = cssValueOf(row, value);
        if (row.kind === 'font') css += `, ${FONT_FALLBACK[key] ?? SANS_FALLBACK}`;
        if (rgbNames) {
          const color = parseColor(value);
          rgb = color ? `${color.r}, ${color.g}, ${color.b}` : undefined;
        }
      }
      const out = scheme === 'light' ? light : dark;
      for (const variable of vars) {
        const name = variable[scheme];
        out[name] = css;
        if (variable.terminal) (scheme === 'light' ? lightTerm : darkTerm)[name] = css;
      }
      if (rgbNames && rgb) for (const name of rgbNames) out[name] = rgb;
    }
  }
  const backgrounds: Record<string, string> = {};
  const layers = backgroundVars(file, backgrounds, web);
  Object.assign(light, backgrounds, darkTerm);
  Object.assign(dark, backgrounds, lightTerm);
  return { light, dark, layers };
}

// Check only shared icon settings. Preserve separate scaling and per-file overrides even for invalid names.
const styleIcons = '10325476';
/** Use web host URLs for images and imported icons when web is true. Default to desktop-only URLs. */
export function buildThemeApply(file: ThemeFile | null, web = false): ThemeApplyList {
  if (!file) return { revision: 0, themeId: null, light: {}, dark: {}, attrs: { layers: false, windowImage: false, title: false, text: false, setImage: false, sidebarImage: false, panelImage: false }, terminalFont: null, iconSet: DEFAULT_ICON_SET, iconPack: null, iconScale: null, fileIcons: {}, fileLabel: true, colorKey: '' };
  const colors = new Set<string>();
  let present = 0;
  for (const map of [file.values, file.light, file.dark]) {
    for (const key of Object.keys(map)) {
      if (key === sidebar) present |= 16;
      else if (key === pane) present |= 8;
      else if (key === scale) present |= 4;
      else if (key === bodyScale) present |= 2;
      else if (key === monoScale) present |= 1;
      else if (key.startsWith(terminalPrefix) || key.startsWith(codePrefix)) colors.add(key);
    }
  }
  const marks = Number(styleMarks[present]);
  const { light, dark, layers } = palettes(file, web);
  const font = file.values[terminal];
  const set = file.values[setKey];
  const ratio = file.values[scaleKey];
  const files = file.values[filesKey];
  const known = typeof set === 'string' && (THEME_ICON_SETS as readonly string[]).includes(set);
  const finite = typeof ratio === 'number' && Number.isFinite(ratio);
  const icons = Number(styleIcons[Number(known) * 4 + Number(finite) * 2 + Number(file.values[labelKey] === labelOff)]);
  const colorKey = [...colors].sort()
    .map(key => `${key}=${JSON.stringify([file.values[key], file.light[key], file.dark[key]])}`).join(';');
  return {
    revision: file.revision, themeId: file.id,
    light, dark,
    attrs: {
      layers,
      windowImage: !!file.backgrounds.window?.image,
      title: !!(marks & 1),
      text: !!(marks & 2),
      setImage: !!file.backgrounds.chat?.image,
      sidebarImage: !!file.backgrounds.sidebar?.image,
      panelImage: !!file.backgrounds.panel?.image,
    },
    terminalFont: terminalRow && Array.isArray(font) ? cssValueOf(terminalRow, font) : null,
    iconSet: icons & 4 ? set as string : DEFAULT_ICON_SET,
    iconPack: file.icons ? { url: themeAssetUrl('icons', file.icons.file, file.id, web), count: file.icons.count } : null,
    iconScale: icons & 2 ? ratio as number : null,
    fileIcons: typeof files === 'string' ? parseFileIconMap(files).map : {},
    fileLabel: !!(icons & 1),
    colorKey,
  };
}
