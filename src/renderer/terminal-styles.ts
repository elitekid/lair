// Terminal appearance controls fonts, line spacing, cursor, pane padding and cards. UI styling unifies active pane indicators.
// app.css applies padding and cards via html[data-terminal-look]. Choose colors independently or use the appearance preset's default palette.
// After the Latin font, Lair Hangul scales D2Coding to two Latin cells. xterm.js measures cells using W in the first font
// and leaves wide glyphs unstretched, creating gaps to the right of undersized Korean glyphs.
import type { ITheme } from '@xterm/xterm';
import { t } from '../shared/i18n/settings.js';
import type { TERMINAL_LOOKS as PhoneLooks, TERMINAL_THEMES as PhoneThemes } from '../remote/phone-contract.js';

// The phone contract defines the canonical list. Use import type to exclude the contract from the bundle.
export type TerminalLookId = (typeof PhoneLooks)[number];
/** auto selects the appearance default. */
export type TerminalThemeId = (typeof PhoneThemes)[number];
export type TerminalColorId = Exclude<TerminalThemeId, 'auto'>;

/** Check coverage of every contract ID at compile time. Missing IDs cause type errors. */
type MustCover<T extends never> = T;

export interface TerminalLook {
  id: TerminalLookId;
  /** Getter looks up the localized name on each read. Descriptions use shell.terminalLookNote.*. */
  label: string;
  font(windows: boolean): string;
  /** Bundled fonts to preload before cell measurement with font names and probe characters. */
  webFonts: [family: string, sample: string][];
  lineHeight: number;
  /** Offset added to configured font size. */
  sizeOffset: number;
  cursor: 'block' | 'bar' | 'underline';
  /** Palette used for the default appearance colors. */
  colors: TerminalColorId;
}

export interface TerminalColorTheme {
  id: TerminalColorId;
  label: string;
  /** Dark palette. app uses GitHub Primer app colors. Always light if absent. */
  dark?: ITheme | 'app';
  /** Light palette. Always dark if absent. Follow app theme if both exist. */
  light?: ITheme | 'app';
}

/** Probe font readiness with Hangul syllable GA constructed by character code to avoid literal Hangul in source. */
const HANGUL_SAMPLE = String.fromCharCode(0xac00);
const JETBRAINS: TerminalLook['webFonts'] = [['JetBrains Mono', 'W'], ['Lair Hangul', HANGUL_SAMPLE]];
const JETBRAINS_FONT = () => "'JetBrains Mono', 'Lair Hangul', monospace";
const SYSTEM_HANGUL: TerminalLook['webFonts'] = [['Lair Hangul', HANGUL_SAMPLE], ['Lair Hangul Narrow', HANGUL_SAMPLE]];
/** System monospace fonts. Consolas Latin width is 0.55em so use less Hangul enlargement. */
const MENLO_OR_CONSOLAS = (windows: boolean) => windows ? "Consolas, 'Lair Hangul Narrow', monospace" : "Menlo, Monaco, 'Lair Hangul', monospace";

const lookRows = [
  { id: 'lair', label: 'Lair',
    font: JETBRAINS_FONT, webFonts: JETBRAINS, lineHeight: 1, sizeOffset: 0, cursor: 'block', colors: 'app' },
  { id: 'editor', get label() { return t('settings.terminal.look.editor'); },
    font: MENLO_OR_CONSOLAS, webFonts: SYSTEM_HANGUL, lineHeight: 1, sizeOffset: 0, cursor: 'block', colors: 'vscode' },
  { id: 'card', get label() { return t('settings.terminal.look.card'); },
    font: JETBRAINS_FONT, webFonts: JETBRAINS, lineHeight: 1, sizeOffset: 1, cursor: 'bar', colors: 'tokyo' },
  { id: 'minimal', get label() { return t('settings.terminal.look.minimal'); },
    font: JETBRAINS_FONT, webFonts: JETBRAINS, lineHeight: 1, sizeOffset: 0, cursor: 'block', colors: 'catppuccin' },
  { id: 'wt', get label() { return t('settings.terminal.look.wt'); },
    font: windows => windows ? "'Cascadia Mono', Consolas, 'Lair Hangul Narrow', monospace" : "Menlo, Monaco, 'Lair Hangul', monospace",
    webFonts: SYSTEM_HANGUL, lineHeight: 1, sizeOffset: 0, cursor: 'bar', colors: 'campbell' },
  { id: 'd2coding', get label() { return t('settings.terminal.look.d2coding'); },
    font: () => "'D2Coding', monospace", webFonts: [['D2Coding', `W${HANGUL_SAMPLE}`]], lineHeight: 1.1, sizeOffset: 0, cursor: 'block', colors: 'app' },
] satisfies TerminalLook[];
type LookCoverage = MustCover<Exclude<TerminalLookId, (typeof lookRows)[number]['id']>>;
export const TERMINAL_LOOKS: TerminalLook[] = lookRows;

/** Convert #rrggbb to rgba with alpha a. Preserve other formats. */
function rgba(hex: string, alpha: number): string {
  const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim());
  return match ? `rgba(${parseInt(match[1], 16)}, ${parseInt(match[2], 16)}, ${parseInt(match[3], 16)}, ${alpha})` : hex;
}

type Ansi = [string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string];
function palette(base: Pick<ITheme, 'background' | 'foreground' | 'cursor' | 'selectionBackground'> & { cursorAccent?: string }, ansi: Ansi): ITheme {
  const [black, red, green, yellow, blue, magenta, cyan, white, brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = ansi;
  // Tint xterm 6 scrollbars with translucent foreground using rgba since xterm reads colors directly.
  const slider = (alpha: number) => rgba(base.foreground ?? '#888888', alpha);
  return { cursorAccent: base.background, ...base, black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
    scrollbarSliderBackground: slider(0.22), scrollbarSliderHoverBackground: slider(0.38), scrollbarSliderActiveBackground: slider(0.5) };
}

// Palette values come from official repositories and canonical configurations.
const colorRows = [
  { id: 'app', get label() { return t('settings.terminal.color.app'); }, dark: 'app', light: 'app' },
  { id: 'vscode', label: 'VS Code',
    dark: palette({ background: '#181818', foreground: '#cccccc', cursor: '#aeafad', selectionBackground: '#264f78' },
      ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5', '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#e5e5e5']),
    light: palette({ background: '#f8f8f8', foreground: '#3b3b3b', cursor: '#3b3b3b', selectionBackground: '#add6ff' },
      ['#000000', '#cd3131', '#00bc00', '#949800', '#0451a5', '#bc05bc', '#0598bc', '#555555', '#666666', '#cd3131', '#14ce14', '#b5ba00', '#0451a5', '#bc05bc', '#0598bc', '#a5a5a5']) },
  { id: 'tokyo', label: 'Tokyo Night',
    dark: palette({ background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', selectionBackground: '#283457' },
      ['#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6', '#414868', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#c0caf5']),
    light: palette({ background: '#e1e2e7', foreground: '#3760bf', cursor: '#3760bf', selectionBackground: '#b7c1e3' },
      ['#e9e9ed', '#f52a65', '#587539', '#8c6c3e', '#2e7de9', '#9854f1', '#007197', '#6172b0', '#a1a6c5', '#f52a65', '#587539', '#8c6c3e', '#2e7de9', '#9854f1', '#007197', '#3760bf']) },
  { id: 'catppuccin', label: 'Catppuccin',
    dark: palette({ background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', selectionBackground: '#585b70' },
      ['#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de', '#585b70', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#a6adc8']),
    light: palette({ background: '#eff1f5', foreground: '#4c4f69', cursor: '#dc8a78', selectionBackground: '#acb0be' },
      ['#5c5f77', '#d20f39', '#40a02b', '#df8e1d', '#1e66f5', '#ea76cb', '#179299', '#acb0be', '#6c6f85', '#d20f39', '#40a02b', '#df8e1d', '#1e66f5', '#ea76cb', '#179299', '#bcc0cc']) },
  { id: 'campbell', label: 'Windows Terminal(Campbell)',
    dark: palette({ background: '#0c0c0c', foreground: '#cccccc', cursor: '#ffffff', selectionBackground: 'rgba(255, 255, 255, 0.25)' },
      ['#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc', '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2']),
    light: palette({ background: '#fafafa', foreground: '#383a42', cursor: '#4f525e', selectionBackground: '#bfceff' },
      ['#383a42', '#e45649', '#50a14f', '#c18301', '#0184bc', '#a626a4', '#0997b3', '#fafafa', '#4f525e', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff']) },
  { id: 'one', label: 'One Dark · One Light',
    dark: palette({ background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', selectionBackground: '#3e4451' },
      ['#282c34', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf', '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff']),
    light: palette({ background: '#fafafa', foreground: '#383a42', cursor: '#526fff', selectionBackground: '#e5e5e6' },
      ['#383a42', '#e45649', '#50a14f', '#c18401', '#4078f2', '#a626a4', '#0184bc', '#a0a1a7', '#4f525e', '#e45649', '#50a14f', '#c18401', '#4078f2', '#a626a4', '#0184bc', '#fafafa']) },
  { id: 'gruvbox', label: 'Gruvbox',
    dark: palette({ background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', selectionBackground: '#665c54' },
      ['#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984', '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2']),
    light: palette({ background: '#fbf1c7', foreground: '#3c3836', cursor: '#3c3836', selectionBackground: '#d5c4a1' },
      ['#fdf4c1', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#7c6f64', '#928374', '#9d0006', '#79740e', '#b57614', '#076678', '#8f3f71', '#427b58', '#3c3836']) },
  { id: 'solarized', label: 'Solarized',
    dark: palette({ background: '#002b36', foreground: '#839496', cursor: '#93a1a1', selectionBackground: '#073642' },
      ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']),
    light: palette({ background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83', selectionBackground: '#eee8d5' },
      ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']) },
  { id: 'rosepine', label: 'Rosé Pine',
    dark: palette({ background: '#191724', foreground: '#e0def4', cursor: '#524f67', cursorAccent: '#e0def4', selectionBackground: '#403d52' },
      ['#26233a', '#eb6f92', '#31748f', '#f6c177', '#9ccfd8', '#c4a7e7', '#ebbcba', '#e0def4', '#6e6a86', '#eb6f92', '#31748f', '#f6c177', '#9ccfd8', '#c4a7e7', '#ebbcba', '#e0def4']),
    light: palette({ background: '#faf4ed', foreground: '#575279', cursor: '#cecacd', cursorAccent: '#575279', selectionBackground: '#dfdad9' },
      ['#f2e9e1', '#b4637a', '#286983', '#ea9d34', '#56949f', '#907aa9', '#d7827e', '#575279', '#9893a5', '#b4637a', '#286983', '#ea9d34', '#56949f', '#907aa9', '#d7827e', '#575279']) },
  { id: 'dracula', get label() { return t('settings.terminal.color.dracula'); },
    dark: palette({ background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', selectionBackground: '#44475a' },
      ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff']) },
  { id: 'nord', get label() { return t('settings.terminal.color.nord'); },
    dark: palette({ background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', selectionBackground: '#4c566a' },
      ['#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0', '#4c566a', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#8fbcbb', '#eceff4']) },
  { id: 'paper', get label() { return t('settings.terminal.color.paper'); },
    light: palette({ background: '#fdf6e3', foreground: '#586e75', cursor: '#586e75', selectionBackground: '#eee8d5' },
      ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#002b36', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']) },
] satisfies TerminalColorTheme[];
type ColorCoverage = MustCover<Exclude<TerminalColorId, (typeof colorRows)[number]['id']>>;
export const TERMINAL_COLOR_THEMES: TerminalColorTheme[] = colorRows;

export const DEFAULT_TERMINAL_LOOK: TerminalLookId = 'lair';

export function terminalLook(id: string | undefined): TerminalLook {
  return TERMINAL_LOOKS.find(look => look.id === id) ?? TERMINAL_LOOKS.find(look => look.id === DEFAULT_TERMINAL_LOOK)!;
}

export function colorTheme(id: string | undefined): TerminalColorTheme | undefined {
  return TERMINAL_COLOR_THEMES.find(theme => theme.id === id);
}

/** Resolve the color setting and appearance, using preset colors for the default. */
export function effectiveColorTheme(lookId: string | undefined, themeId: string | undefined): TerminalColorTheme {
  return colorTheme(themeId) ?? colorTheme(terminalLook(lookId).colors)!;
}

/**
 * GitHub Primer app terminal reads 16 ANSI colors and selection from --term-{light|dark}-ansi-N and -selection in styles/theme-areas.css.
 * Custom --term-{light|dark}-bg, fg and cursor values take precedence over app UI colors.
 */
export function primerColors(light: boolean, background: string, foreground: string, token: (name: string) => string = () => '', appLight = light): ITheme {
  const mode = light ? 'light' : 'dark';
  // Prioritize current app brightness overrides. Main styling uses a dark palette even in light mode and stale dark values must never mask current overrides.
  const user = (name: string): string => token(`--term-${appLight ? 'light' : 'dark'}-${name}`) || token(`--term-${mode}-${name}`);
  const ansi = Array.from({ length: 16 }, (_, i) => token(`--term-${mode}-ansi-${i}`)) as Ansi;
  const text = user('fg') || foreground;
  return palette({ background: user('bg') || background, foreground: text, cursor: user('cursor') || text, selectionBackground: token(`--term-${mode}-selection`) }, ansi);
}

/**
 * Prefer light if available for light appTheme, otherwise prefer dark when available. Build app colors from app variables.
 * When --ui-term-scheme specifies dark use dark app foreground, cursor, selection and ANSI even in light mode. Leave other color themes unchanged.
 */
export function resolveColors(theme: TerminalColorTheme, light: boolean, app: { background: string; foreground: string; scheme?: 'light' | 'dark'; token?: (name: string) => string }): ITheme {
  const pick = light ? theme.light ?? theme.dark! : theme.dark ?? theme.light!;
  return pick === 'app' ? primerColors(app.scheme ? app.scheme === 'light' : light, app.background, app.foreground, app.token, light) : pick;
}
