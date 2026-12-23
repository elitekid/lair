// Theme contrast checks rely on hidden computed styles in this view because CSS defines the defaults.
// Measure only the receiving window's current brightness here. Main process and web service validate format and ranges only. Warnings and rejections cannot guarantee readability.
// Run only on changes. Measure offscreen probes without modifying the document root to keep costs independent of DOM size.
import { compositeOver, luminance, parseColor, roundBgOpacity, themeToken, type Rgba } from '../logic/theme-values.js';
import { THEME_BG_OPACITY, THEME_TOKENS, type ThemeBgArea } from '../shared/theme-catalog.js';

/** Reject text.primary below this ratio (contrast-low) and warn below the second threshold (contrast-weak). */
export const CONTRAST_REJECT = 3;
export const CONTRAST_WEAK = 4.5;

/**
 * Text background keys cover sidebar, chat, composer, right panel, paper and selected tabs. Read variables from THEME_TOKENS. Selected tabs use --text-primary (02-fileview.css).
 * Selected file tabs sit on the right panel header while note and board tabs sit on its body. Composite the tab over the panel both with the header (theme value or style default)
 * and without it, then use the lower contrast in areaSurfaces.
 */
const TEXT_AREA_KEYS = ['area.sidebar.bg', 'area.chat.bg', 'area.input.bg', 'area.panel.bg', 'surface.paper', 'tab.activeBg', 'input.bg'] as const;
/** Area background key under each image scope. Window images underlie all text areas and use null. */
const AREA_OF_SCOPE: Record<ThemeBgArea, string | null> = { window: null, sidebar: 'area.sidebar.bg', chat: 'area.chat.bg', panel: 'area.panel.bg' };
/** Elements carrying each text surface. Count outer layers via ancestors since overlapping #workspace and #view-container backgrounds vary by area. */
const AREA_ELEMENT: Record<string, string> = {
  'area.sidebar.bg': '#sidebar', 'area.chat.bg': '#view-container', 'surface.paper': '#view-container', 'area.input.bg': '#input-area', 'input.bg': '#sidebar', 'area.panel.bg': '#file-panel', 'tab.activeBg': '#file-panel',
};
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

let probe: CanvasRenderingContext2D | null | undefined;
/** Computed color-mix() format (color(srgb r g b / a)). */
const SRGB_COLOR = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/;
const CANVAS_COLOR = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/;

/** Parse CSS colors (#hex, rgb() or names). Return null to skip checks for unparseable colors. */
export function resolveCssColor(text: string): Rgba | null {
  const value = text.trim();
  if (!value) return null;
  const hex = parseColor(value);
  if (hex) return hex;
  const srgb = SRGB_COLOR.exec(value);
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] === undefined ? 1 : Number(srgb[4]) };
  if (probe === undefined) probe = document.createElement('canvas').getContext('2d');
  if (!probe) return null;
  // Invalid colors leave fillStyle unchanged so the two starting values remain distinct.
  probe.fillStyle = '#000000'; probe.fillStyle = value; const onBlack = String(probe.fillStyle);
  probe.fillStyle = '#ffffff'; probe.fillStyle = value; const onWhite = String(probe.fillStyle);
  if (onBlack !== onWhite) return null;
  const direct = parseColor(onBlack);
  if (direct) return direct;
  const match = CANVAS_COLOR.exec(onBlack);
  return match ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4]) } : null;
}

let probeNode: HTMLElement | null = null;

/**
 * Read from style rules the variable referenced by each area background via var(), the outer #app variable
 * and the default .file-panel-header variable when the theme omits a panel header background (line uses --ui-paper, transparent main uses null).
 * tabFace stores per-brightness selected file tab declarations without a theme tab background. Main mixes --ui-fill-paper and line leaves transparent values empty.
 */
interface StyleFacts { derived: Array<[string, string]>; outerVar: string | null; outerParts: string[]; headVar: string | null; tabFace: Map<string, string>; layersOf: Map<string, { base: number; middle: number }> }
const factsCache = new Map<string, StyleFacts>();
const VAR_NAME = /var\(\s*(--[\w-]+)/;

/**
 * Area var() references differ by style in styles/theme-areas.css as do #app backgrounds in ui-style-*.css.
 * Read declarations directly from CSSOM. Cache even empty results by style name alone. Invalidate if stylesheet switching is introduced.
 */
function styleFacts(styleKey: string): StyleFacts {
  const cached = factsCache.get(styleKey);
  if (cached) return cached;
  const facts: StyleFacts = { derived: [], outerVar: null, outerParts: [], headVar: null, tabFace: new Map(), layersOf: new Map() };
  const rootSelector = `html[data-ui-style="${styleKey}"]`;
  const appSelector = `[data-ui-style="${styleKey}"] #app`;
  const headSelector = `[data-ui-style="${styleKey}"] .file-panel-header`;
  const tabSelector = `[data-ui-style="${styleKey}"] .right-split-panel .file-tab.active`;
  const themed = `[data-ui-style="${styleKey}"][data-theme="`;
  const themedRules: Array<[string, CSSStyleDeclaration]> = [];
  let tabVar: string | null = null;
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSStyleRule)) continue;
      if (rule.selectorText.startsWith(themed) && rule.selectorText.endsWith('"]')) themedRules.push([rule.selectorText.slice(themed.length, -2), rule.style]);
      if (rule.selectorText.split(',').some(part => part.trim() === tabSelector)) {
        tabVar = VAR_NAME.exec(rule.style.getPropertyValue('background') || rule.style.getPropertyValue('background-color'))?.[1] ?? tabVar;
      }
      if (rule.selectorText === rootSelector) {
        for (const name of Array.from(rule.style)) {
          const text = rule.style.getPropertyValue(name).trim();
          if (name.startsWith('--area-') && name.endsWith('-bg') && text.includes('var(')) facts.derived.push([name, text]);
        }
      } else if (rule.selectorText.split(',').some(part => part.trim() === appSelector)) {
        const outer = VAR_NAME.exec(rule.style.getPropertyValue('background') || rule.style.getPropertyValue('background-color'));
        if (outer) {
          facts.outerVar = outer[1];
          // Overlapping layer selectors. Count only matching ancestors per area in outerLayers.
          facts.outerParts = rule.selectorText.split(',').map(part => part.trim());
        }
      } else if (rule.selectorText.split(',').some(part => part.trim() === headSelector)) {
        // Default panel header background uses var(--ui-paper) in ui-style-line.css and transparent without a variable in ui-style-main.css.
        const head = VAR_NAME.exec(rule.style.getPropertyValue('background') || rule.style.getPropertyValue('background-color'));
        if (head) facts.headVar = head[1];
      }
    }
  }
  if (tabVar) for (const [theme, style] of themedRules) {
    const text = style.getPropertyValue(tabVar).trim();
    if (text) facts.tabFace.set(theme, text);
  }
  factsCache.set(styleKey, facts);
  return facts;
}

const currentFacts = (): StyleFacts => styleFacts(document.documentElement.getAttribute('data-ui-style') ?? '');
/** Default selected file tab declaration for current style and brightness, or undefined. */
const tabFaceText = (): string | undefined => currentFacts().tabFace.get(document.documentElement.getAttribute('data-theme') ?? '');
/** Storage for readColors' patched default selected tab color, separate from token keys. */
const STYLE_TAB_FACE = 'style.tabFace';
/** Look up the variable's token key in the table to identify the source patch key behind derived area backgrounds. */
const keyOfVar = (name: string | undefined): string | null => (name ? THEME_TOKENS.find(row => row.vars.includes(name))?.key ?? null : null);

/**
 * For inactive themes use their current brightness variables (light or dark from buildThemeApply) as the measurement base.
 * Otherwise measure over the active inline html theme.
 */
export interface ThemeBase { vars: Readonly<Record<string, string>> }

/** Probe defaults include variables declared by matching brightness and style attribute rules and final declarations from html-only rules. */
interface BaseFacts { own: Set<string>; rootOnly: Map<string, string> }
const baseFactsCache = new Map<string, BaseFacts>();

/**
 * Scan CSSOM once with data-theme and data-ui-style on the probe. Cache defaults by style and brightness.
 * Brightness tokens from [data-theme="…"] rules directly match the probe and mask current inline html values. Variables from html-only rules (:root and html[…])
 * are inherited, so restore any active theme overrides to their rule declarations.
 */
function baseFacts(probe: HTMLElement, key: string): BaseFacts {
  const cached = baseFactsCache.get(key);
  if (cached) return cached;
  const facts: BaseFacts = { own: new Set(), rootOnly: new Map() };
  const root = document.documentElement;
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSStyleRule)) continue;
      let onProbe = false;
      let onRoot = false;
      try { onProbe = probe.matches(rule.selectorText); onRoot = !onProbe && root.matches(rule.selectorText); } catch { continue; }
      if (!onProbe && !onRoot) continue;
      for (const name of Array.from(rule.style)) {
        if (!name.startsWith('--')) continue;
        if (onProbe) facts.own.add(name);
        else facts.rootOnly.set(name, rule.style.getPropertyValue(name).trim());
      }
    }
  }
  baseFactsCache.set(key, facts);
  return facts;
}

function probeElement(): HTMLElement {
  if (!probeNode || !probeNode.isConnected) {
    probeNode = document.createElement('span');
    probeNode.setAttribute('aria-hidden', 'true');
    probeNode.hidden = true;
    document.documentElement.append(probeNode);
  }
  return probeNode;
}

/**
 * Without base, apply var() declarations for area backgrounds the active theme leaves untouched on root so derived values follow the patch.
 * With base, attach current brightness and style attributes for CSS defaults and restore inherited active html overrides to defaults.
 * Reapply html-only var() defaults for probe recomputation, then overlay target theme variables. Apply patch values last in both cases.
 */
function prepareProbe(patch: Record<string, string>, base: ThemeBase | undefined): HTMLElement {
  const root = document.documentElement;
  const probe = probeElement();
  probe.removeAttribute('style');
  const scheme = root.getAttribute('data-theme');
  const uiStyle = root.getAttribute('data-ui-style');
  if (base && scheme) probe.setAttribute('data-theme', scheme); else probe.removeAttribute('data-theme');
  if (base && uiStyle) probe.setAttribute('data-ui-style', uiStyle); else probe.removeAttribute('data-ui-style');
  const overridden = (name: string): boolean => (base ? Object.hasOwn(base.vars, name) : Boolean(root.style.getPropertyValue(name)));
  const derived = currentFacts().derived;
  for (const [name, text] of derived) {
    if (!overridden(name)) probe.style.setProperty(name, text);
  }
  if (base) {
    const facts = baseFacts(probe, `${uiStyle ?? ''}|${scheme ?? ''}`);
    const derivedNames = new Set(derived.map(([name]) => name));
    for (const name of Array.from(root.style)) {
      if (!name.startsWith('--') || Object.hasOwn(base.vars, name) || derivedNames.has(name) || facts.own.has(name)) continue;
      // Set variables lacking defaults to initial (unset) so var() fallbacks apply.
      probe.style.setProperty(name, facts.rootOnly.get(name) || 'initial');
    }
    // HTML-only defaults referencing other variables via var(), such as --title-sidebar-fg: var(--text-primary) on :root, inherit values computed on html
    // using the current theme. Reapply declarations untouched by the target theme on the probe to recompute with target values.
    for (const [name, text] of facts.rootOnly) {
      if (!text.includes('var(') || Object.hasOwn(base.vars, name) || derivedNames.has(name) || facts.own.has(name)) continue;
      probe.style.setProperty(name, text);
    }
    for (const [name, value] of Object.entries(base.vars)) if (name.startsWith('--')) probe.style.setProperty(name, value);
  }
  for (const [key, value] of Object.entries(patch)) for (const name of themeToken(key)?.vars ?? []) probe.style.setProperty(name, value);
  return probe;
}

/**
 * Computed variable text for the theme-read part catalog. Use current html values without base and the themed probe otherwise.
 * Compute only on read.
 */
export function readVariables(names: readonly string[], base?: ThemeBase): Map<string, string> {
  const style = getComputedStyle(base ? prepareProbe({}, base) : document.documentElement);
  return new Map(names.map(name => [name, style.getPropertyValue(name).trim()]));
}

/**
 * Measure patched colors on one offscreen element via prepareProbe. Leave document root untouched to avoid full-view style recalculation.
 * With base, measure over the supplied inactive theme.
 */
function readColors(patch: Record<string, string>, keys: readonly string[], base?: ThemeBase): Map<string, Rgba | null> {
  const root = document.documentElement;
  let source: HTMLElement = root;
  const face = keys.includes('tab.activeBg') ? tabFaceText() : undefined;
  if (Object.keys(patch).length || face || base) source = prepareProbe(patch, base);
  const style = getComputedStyle(source);
  const colors = new Map<string, Rgba | null>();
  for (const key of keys) {
    const variable = key.startsWith('--') ? key : themeToken(key)?.vars[0];
    colors.set(key, variable ? resolveCssColor(style.getPropertyValue(variable)) : null);
  }
  // Apply the default tab color-mix declaration to the probe background to evaluate patched text and paper colors.
  if (face) {
    source.style.setProperty('background-color', face);
    colors.set(STYLE_TAB_FACE, resolveCssColor(getComputedStyle(source).backgroundColor));
  }
  return colors;
}

/**
 * Active theme background images with scope, opacity and pixel channel ranges for contrast compositing.
 * Use stored import ranges without decoding. Assume full 0–255 when missing for older records, transparent images or pending imports.
 * partial means contain or center may leave portions of the underlying background visible.
 */
export type ImageLayer = { scope: ThemeBgArea; opacity: number; range?: readonly [number, number]; partial?: boolean };

/**
 * Read the actual outer surface beneath text from the style's #app background declaration (main uses --ui-frame and line uses --ui-face).
 * Assume white if the declaration is missing or the color cannot be parsed.
 */
const outerVarName = (): string | null => currentFacts().outerVar;
/** Count base and intermediate outer layers by matching #app background selectors against the area element and its ancestors without reading layout. */
function outerLayers(areaKey: string): { base: number; middle: number } {
  const facts = currentFacts();
  const known = facts.layersOf.get(areaKey);
  if (known) return known;
  const element = AREA_ELEMENT[areaKey] ? document.querySelector(AREA_ELEMENT[areaKey]) : null;
  const over = facts.outerParts.filter(part => !element || element.closest(part));
  const middle = over.filter(part => /#(workspace|view-container)$/.test(part)).length;
  const layers = { base: over.length - middle, middle };
  if (element) facts.layersOf.set(areaKey, layers);
  return layers;
}
function outerFace(colors: Map<string, Rgba | null>, hasWindowImage: boolean, areaKey: string): Rgba {
  const name = outerVarName();
  const color = name ? colors.get(name) ?? null : null;
  if (!color) return WHITE;
  // Translucent outer layers accumulate opacity. Window images make intermediate layers transparent via styles/theme-areas.css, leaving only the base.
  const layers = outerLayers(areaKey);
  let face = WHITE;
  for (let index = 0; index < Math.max(1, layers.base + (hasWindowImage ? 0 : layers.middle)); index += 1) face = compositeOver(color, face);
  return face;
}

/** Per-channel bounds (lo ≤ hi) of possible area surfaces. Compositing increases monotonically in both inputs, so combining endpoints covers every case. */
interface Surface { lo: Rgba; hi: Rgba }

/** Overlay one image allowing any channel value in range. Include the uncovered underlying surface for partial images. */
function overImage(under: Surface, image: ImageLayer): Surface {
  const [min, max] = image.range ?? [0, 255];
  const mix = (base: Rgba, value: number): Rgba => compositeOver({ r: value, g: value, b: value, a: image.opacity }, base);
  const lo = mix(under.lo, min);
  const hi = mix(under.hi, max);
  if (!image.partial) return { lo, hi };
  return {
    lo: { r: Math.min(lo.r, under.lo.r), g: Math.min(lo.g, under.lo.g), b: Math.min(lo.b, under.lo.b), a: 1 },
    hi: { r: Math.max(hi.r, under.hi.r), g: Math.max(hi.g, under.hi.g), b: Math.max(hi.b, under.hi.b), a: 1 },
  };
}

/**
 * A targeted set or chat image sits above an opaque chat background (--area-chat-bg with alpha removed)
 * that masks broader window, chat and set images via styles/theme-areas.css. Only this image remains behind text here.
 */
export type TargetLayer = Pick<ImageLayer, 'opacity' | 'range' | 'partial'>;
/**
 * For the narrowest applicable scope, layer one image over the area's opaque background color with alpha removed.
 * The opaque base masks the outer surface and wider window, chat and set images. Avoid double counting per styles/theme-areas.css.
 */
function singleImageSurface(area: Rgba, image: ImageLayer): Surface {
  const opaque: Rgba = { ...area, a: 1 };
  return overImage({ lo: opaque, hi: opaque }, image);
}
/** Targeted background surface with one image over the opaque chat area. */
function targetSurface(chatArea: Rgba, image: TargetLayer): Surface {
  return singleImageSurface(chatArea, { scope: 'chat', ...image });
}

/**
 * An area with its own image displays only that image over its opaque background, masking window images.
 * Otherwise stack outer surface, window image and area background from bottom to top per styles/theme-areas.css.
 */
function surfaceOf(areaKey: string, area: Rgba, outer: Rgba, images: readonly ImageLayer[]): Surface {
  const ownImage = images.find(item => AREA_OF_SCOPE[item.scope] === areaKey);
  if (ownImage) return singleImageSurface(area, ownImage);
  const windowImage = images.find(item => item.scope === 'window');
  let surface: Surface = { lo: outer, hi: outer };
  if (windowImage) surface = overImage(surface, windowImage);
  return { lo: compositeOver(area, surface.lo), hi: compositeOver(area, surface.hi) };
}

/** Prefer theme area.panelHead.bg from styles/theme-controls.css, then style default (line uses --ui-paper), then transparent (null). */
function panelHeadColor(colors: Map<string, Rgba | null>): Rgba | null {
  const headVar = currentFacts().headVar;
  return colors.get('area.panelHead.bg') ?? (headVar ? colors.get(headVar) ?? null : null);
}

/**
 * Most text areas have one surface. Selected tabs (tab.activeBg) appear in two locations per styles/theme-controls.css.
 * File tabs in .file-panel-header layer the right panel surface (including panel image, window image and outer surface), panelHeadColor and tab background.
 * Note and board tabs (.np-tab and .bd-tab in notepad-panel.ts and board-panel.ts) sit directly on the panel body. Layer tab background over panel and use the lower contrast of both locations.
 * Return one surface when a transparent header makes both identical. Composite directly over the outer surface as before if the panel background cannot be parsed.
 */
function areaSurfaces(key: string, color: Rgba, colors: Map<string, Rgba | null>, hasWindow: boolean, images: readonly ImageLayer[]): Surface[] {
  const panel = key === 'tab.activeBg' ? colors.get('area.panel.bg') ?? null : null;
  if (!panel) return [surfaceOf(key, color, outerFace(colors, hasWindow, key), images)];
  const body = surfaceOf('area.panel.bg', panel, outerFace(colors, hasWindow, 'area.panel.bg'), images);
  const onBody: Surface = { lo: compositeOver(color, body.lo), hi: compositeOver(color, body.hi) };
  const head = panelHeadColor(colors);
  if (!head) return [onBody];
  const headSurface: Surface = { lo: compositeOver(head, body.lo), hi: compositeOver(head, body.hi) };
  return [{ lo: compositeOver(color, headSurface.lo), hi: compositeOver(color, headSurface.hi) }, onBody];
}

/**
 * Header titles (.fl-title-text, memo and schedule headings, line style selected tab names) use --text-primary. Icon buttons (.icon-btn and .rs-close) and unselected tabs use --text-secondary.
 * Measure those colors over the header surface formed by layering panelHeadColor over the right panel.
 * keys lists visible rejection candidates including header, panel background through translucent headers and outer color through translucent panels too. Composite images on the panel. Return null for unparseable colors.
 */
function headInk(colors: Map<string, Rgba | null>, ink: Rgba, images: readonly ImageLayer[]): { ratio: number; keys: string[] } | null {
  const panel = colors.get('area.panel.bg') ?? null;
  if (!panel) return null;
  const body = surfaceOf('area.panel.bg', panel, outerFace(colors, images.some(item => item.scope === 'window'), 'area.panel.bg'), images);
  const head = panelHeadColor(colors);
  const surface: Surface = head ? { lo: compositeOver(head, body.lo), hi: compositeOver(head, body.hi) } : body;
  const keys = ['area.panelHead.bg'];
  if (!head || head.a < 1) keys.push('area.panel.bg', ...(panel.a < 1 ? [keyOfVar(outerVarName() ?? undefined) ?? ''] : []));
  return { ratio: worstRatio(ink, surface), keys };
}

/** Lowest text contrast across surfaces (minimum worstRatio). */
const worstOf = (text: Rgba, surfaces: readonly Surface[]): number => Math.min(...surfaces.map(surface => worstRatio(text, surface)));

/**
 * Lower bound for text contrast across this entire surface color box.
 * Luminance increases monotonically with channels and compositing with background channels. Background luminance lies in [L(lo), L(hi)] and composited text (a × text + (1-a) × background) luminance lies in
 * [L(composite(text, lo)), L(composite(text, hi))]. Overlapping intervals allow equal luminance, giving a bound of 1. Otherwise use the ratio of nearest endpoints.
 * Contrast increases as luminances diverge, so no pair falls below that bound. Ignoring dependence between text and background luminance can overconstrain translucent text.
 * Opaque text (a=1) has one luminance, yielding exact contrast on solid surfaces and at most the previous diagonal sample result for boxes.
 */
function worstRatio(text: Rgba, surface: Surface): number {
  const base = { lo: luminance(surface.lo), hi: luminance(surface.hi) };
  const ink = { lo: luminance(compositeOver(text, surface.lo)), hi: luminance(compositeOver(text, surface.hi)) };
  if (ink.lo <= base.hi && base.lo <= ink.hi) return 1;
  return ink.lo > base.hi ? (ink.lo + 0.05) / (base.hi + 0.05) : (base.lo + 0.05) / (ink.hi + 0.05);
}

export interface PatchContrast {
  /** Rejected patch key (text or underlying background) and measured ratio. */
  rejected: Array<{ key: string; ratio: number }>;
  /** Applied but weak contrast ratio (at least 3 and below 4.5, or below 3 for secondary text), or null. */
  weak: number | null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Measure text.primary over composited images at current brightness with the entire normalized color patch. Skip patches that do not change any text, background or outer surface color.
 * Below 3:1 reject both text and background keys present in the patch. From 3 to below 4.5 apply with warning. Warn below 3:1 for text.secondary.
 * For header titles and icon buttons (headInk) below 3:1 reject the failing color and header background when present in the patch.
 */
function checkPatchOnce(patch: Record<string, string>, images: readonly ImageLayer[], targets: readonly TargetLayer[], base?: ThemeBase): PatchContrast {
  const touched = (key: string): boolean => patch[key] !== undefined;
  if (!['text.primary', 'text.secondary', keyOfVar(currentFacts().outerVar ?? undefined) ?? '', ...TEXT_AREA_KEYS, 'area.panelHead.bg'].some(touched)) return { rejected: [], weak: null };
  const headVar = currentFacts().headVar;
  const colors = readColors(patch, [...(outerVarName() ? [outerVarName() as string] : []), ...(headVar ? [headVar] : []), 'text.primary', 'text.secondary', ...TEXT_AREA_KEYS, 'area.panelHead.bg'], base);
  const hasWindow = images.some(item => item.scope === 'window');
  const primary = colors.get('text.primary') ?? null;
  const secondary = colors.get('text.secondary') ?? null;
  if (!primary) return { rejected: [], weak: null };
  // parts lists surface color inputs eligible for rejection. headLow means the selected tab over the header (first areaSurfaces result) fails and header color shows through.
  const measured: Array<{ key: string; ratio: number; secondary: number | null; parts: string[]; headLow: boolean }> = [];
  for (const key of TEXT_AREA_KEYS) {
    const themeBg = colors.get(key) ?? null;
    // Without a theme tab background measure the style's default selected file tab surface applied only over the header.
    const styleFace = !themeBg && key === 'tab.activeBg' ? colors.get(STYLE_TAB_FACE) ?? null : null;
    const bg = themeBg ?? styleFace;
    if (!bg) continue;
    const all = areaSurfaces(key, bg, colors, hasWindow, images);
    const surfaces = styleFace ? all.slice(0, 1) : all;
    const ratio = worstOf(primary, surfaces);
    let parts: string[] = [key];
    let headLow = false;
    if (key === 'tab.activeBg') {
      if (styleFace) parts = Array.from((tabFaceText() ?? '').matchAll(new RegExp(VAR_NAME, 'g')), found => keyOfVar(found[1]) ?? '');
      // Underlying panel and header show through only translucent tabs. Never reject values hidden by opaque tabs.
      if (bg.a < 1) {
        // The default surface appears only over the header, so opaque headers hide panel backgrounds.
        const head = panelHeadColor(colors);
        if (!styleFace || !head || head.a < 1) parts.push('area.panel.bg');
        headLow = all.length > 1 && worstRatio(primary, all[0]) < CONTRAST_REJECT;
        if (headLow) parts.push('area.panelHead.bg');
      }
    }
    if (Number.isFinite(ratio)) measured.push({ key, ratio, secondary: secondary ? worstOf(secondary, surfaces) : null, parts, headLow });
  }
  // Measure targeted set and chat backgrounds separately as one image over opaque chat background. Consider the chat background and its source for rejection.
  const chat = colors.get('area.chat.bg') ?? null;
  if (chat) for (const target of targets) {
    const surface = targetSurface(chat, target);
    const ratio = worstRatio(primary, surface);
    if (Number.isFinite(ratio)) measured.push({ key: 'area.chat.bg', ratio, secondary: secondary ? worstRatio(secondary, surface) : null, parts: ['area.chat.bg'], headLow: false });
  }
  if (!measured.length) return { rejected: [], weak: null };
  const low = Math.min(...measured.map(area => area.ratio));
  // Failing header title and icon colors.
  const headLows = ([['text.primary', primary], ['text.secondary', secondary]] as const).flatMap(([key, ink]) => {
    const found = ink ? headInk(colors, ink, images) : null;
    return found && found.ratio < CONTRAST_REJECT ? [{ key, ...found }] : [];
  });
  if (low < CONTRAST_REJECT || headLows.length) {
    const culprits = new Map<string, number>();
    const facts = currentFacts();
    // Check html inline overrides for area background colors since theme-custom.ts moves only --bg-{area}-* image variables to area elements.
    // For inactive themes (base) check their variable lists.
    const rootStyle = { getPropertyValue: (name: string): string => (base ? base.vars[name] ?? '' : document.documentElement.style.getPropertyValue(name)) };
    // Keep the lowest contrast when multiple checks identify one value.
    const put = (key: string, ratio: number): void => { culprits.set(key, Math.min(ratio, culprits.get(key) ?? ratio)); };
    const blame = (key: string, ratio: number): void => {
      if (touched(key)) put(key, ratio);
      // Include source keys of derived area backgrounds without overrides. Changing surface.paper alone can lower chat contrast.
      const areaVar = themeToken(key)?.vars[0];
      if (!areaVar || rootStyle.getPropertyValue(areaVar) || touched(key)) return;
      const source = keyOfVar(VAR_NAME.exec(facts.derived.find(([name]) => name === areaVar)?.[1] ?? '')?.[1]);
      if (source && touched(source)) put(source, ratio);
    };
    // Include the style header source key (line uses --ui-paper) when no theme header background overrides it.
    const blameHeadSource = (ratio: number): void => {
      const headKey = colors.get('area.panelHead.bg') ? null : keyOfVar(facts.headVar ?? undefined);
      if (headKey && touched(headKey)) put(headKey, ratio);
    };
    if (low < CONTRAST_REJECT) {
      if (touched('text.primary')) culprits.set('text.primary', low);
      for (const area of measured) {
        if (area.ratio >= CONTRAST_REJECT) continue;
        // Selected tabs composite panel, header and tab background via areaSurfaces. Consider all visible patched inputs since panel changes alone can lower translucent tab contrast.
        // Include header inputs (theme background or default style source) only if the header surface fails. Apply header changes if only body note or board tabs fail.
        for (const key of area.parts) blame(key, low);
        if (area.headLow) blameHeadSource(low);
      }
      const outerKey = keyOfVar(facts.outerVar ?? undefined);
      if (!culprits.size && outerKey && touched(outerKey)) culprits.set(outerKey, low);
    }
    // Reject only the failing header foreground and surface inputs. Title failure spares icon color and icon failure spares title color.
    for (const found of headLows) {
      for (const key of [found.key, ...found.keys]) blame(key, found.ratio);
      blameHeadSource(found.ratio);
    }
    if (culprits.size || low < CONTRAST_REJECT) return { rejected: [...culprits].map(([key, ratio]) => ({ key, ratio: round2(ratio) })), weak: null };
  }
  const secondaryLow = Math.min(...measured.map(area => area.secondary ?? Infinity));
  if (low < CONTRAST_WEAK) return { rejected: [], weak: round2(low) };
  return { rejected: [], weak: secondaryLow < CONTRAST_REJECT ? round2(secondaryLow) : null };
}

/**
 * Remove rejected values and remeasure until no further rejections. Remaining colors combined with current values may introduce new failures.
 * Remove at least one per rejection round, limiting rounds to the color count and the 80-key patch cap regardless of input size.
 * With base measure the inactive theme's CSS defaults plus overrides at current brightness. Supply that theme's images too.
 */
export function checkPatchContrast(patch: Record<string, string>, images: readonly ImageLayer[] = [], targets: readonly TargetLayer[] = [], base?: ThemeBase): PatchContrast {
  const pending = { ...patch };
  const rejected: PatchContrast['rejected'] = [];
  for (let pass = 0; pass <= Object.keys(patch).length; pass += 1) {
    const verdict = checkPatchOnce(pending, images, targets, base);
    if (!verdict.rejected.length) return { rejected, weak: verdict.weak };
    for (const item of verdict.rejected) { rejected.push(item); delete pending[item.key]; }
  }
  return { rejected, weak: null };
}

export type OpacityLimit = { ok: true } | { ok: false; max: number | null };

/**
 * Check image opacity without decoding using stored own and others channel ranges (unknown defaults to 0–255). Require text.primary at least 3:1 across the full luminance interval after compositing with other current theme images.
 * Normalize as for storage by rounding to two decimals before measuring. If excessive, return the highest allowed two-decimal opacity.
 * Set max to null if even minimum opacity fails. Skip and pass when colors cannot be parsed.
 */
export function checkBackgroundOpacity(scope: ThemeBgArea, requestedRaw: number, others: readonly ImageLayer[] = [], own: Pick<ImageLayer, 'range' | 'partial'> & { chatAlpha?: number } = {}): OpacityLimit {
  // Storage validation rejects nonnumeric and out-of-range values. Clamp here first to cap searches at 100 attempts and prevent freezes from values like 1e20.
  if (!Number.isFinite(requestedRaw)) return { ok: true };
  const requested = Math.min(Math.max(roundBgOpacity(requestedRaw), THEME_BG_OPACITY.min), scope === 'window' ? THEME_BG_OPACITY.windowMax : THEME_BG_OPACITY.otherMax);
  // Measure selected tab surfaces over both header and body as panel images also underlie these right panel surfaces via areaSurfaces.
  const areaKeys: readonly string[] = scope === 'window' ? TEXT_AREA_KEYS : scope === 'panel' ? ['area.panel.bg', 'tab.activeBg'] : [AREA_OF_SCOPE[scope] ?? 'area.chat.bg'];
  const headVar = currentFacts().headVar;
  const colors = readColors({}, ['text.primary', ...(outerVarName() ? [outerVarName() as string] : []), ...(headVar ? [headVar] : []), ...areaKeys, 'area.panel.bg', 'area.panelHead.bg']);
  const text = colors.get('text.primary') ?? null;
  if (!text) return { ok: true };
  // With chatAlpha, chat panes paint area backgrounds only at that opacity for window background video.
  const areas = areaKeys.flatMap(key => {
    const color = colors.get(key) ?? null;
    if (!color) return [];
    return [{ key, color: key === 'area.chat.bg' && own.chatAlpha !== undefined ? { ...color, a: own.chatAlpha } : color }];
  });
  if (!areas.length) return { ok: true };
  // Measure translucent theme headers and default selected tabs too since panel images show through. Opaque surfaces are unaffected.
  // Skip window images masked by a panel image or opaque panel background as in surfaceOf.
  const reachesPanel = scope === 'panel' || (scope === 'window' && !others.some(item => item.scope === 'panel') && (colors.get('area.panel.bg')?.a ?? 0) < 1);
  const head = panelHeadColor(colors);
  const headShows = reachesPanel && head !== null && head.a < 1;
  const face = colors.get('tab.activeBg') ? null : colors.get(STYLE_TAB_FACE) ?? null;
  const faceShows = reachesPanel && face !== null && face.a < 1 && (!head || head.a < 1);
  const worst = (alpha: number): number => {
    const images = [...others.filter(item => item.scope !== scope), { scope, opacity: alpha, ...own }];
    const hasWindow = images.some(item => item.scope === 'window');
    const onHead = headShows ? headInk(colors, text, images)?.ratio ?? Infinity : Infinity;
    const onFace = faceShows ? worstRatio(text, areaSurfaces('tab.activeBg', face, colors, hasWindow, images)[0]) : Infinity;
    return Math.min(onHead, onFace, ...areas.map(area => worstOf(text, areaSurfaces(area.key, area.color, colors, hasWindow, images))));
  };
  return opacityLimit(requested, worst);
}

/** Accept requested opacity at 3:1 or better. Otherwise decrease by 0.01 to find the highest passing opacity in at most 100 attempts. */
function opacityLimit(requested: number, worst: (alpha: number) => number): OpacityLimit {
  if (worst(requested) >= CONTRAST_REJECT) return { ok: true };
  for (let alpha = Math.round(requested * 100) - 1; alpha >= Math.round(THEME_BG_OPACITY.min * 100); alpha -= 1) {
    if (worst(alpha / 100) >= CONTRAST_REJECT) return { ok: false, max: alpha / 100 };
  }
  return { ok: false, max: null };
}

/**
 * Check targeted set or chat opacity using one image over opaque chat background per targetSurface. Exclude other theme images.
 * Match checkBackgroundOpacity for ranges, normalization and result shape. Use the text area cap (otherMax).
 */
export function checkTargetBackgroundOpacity(requestedRaw: number, own: Pick<ImageLayer, 'range' | 'partial'> = {}): OpacityLimit {
  if (!Number.isFinite(requestedRaw)) return { ok: true };
  const requested = Math.min(Math.max(roundBgOpacity(requestedRaw), THEME_BG_OPACITY.min), THEME_BG_OPACITY.otherMax);
  const colors = readColors({}, ['text.primary', 'area.chat.bg']);
  const text = colors.get('text.primary') ?? null;
  const chat = colors.get('area.chat.bg') ?? null;
  if (!text || !chat) return { ok: true };
  return opacityLimit(requested, alpha => worstRatio(text, targetSurface(chat, { opacity: alpha, ...own })));
}
