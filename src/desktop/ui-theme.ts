/**
 * Save this device's system, light or dark preference in ui-theme.json under the data directory.
 * Remote windows also store this device preference on the client computer.
 * Default existing installations to dark and new installations to system. A missing preference alone cannot distinguish them,
 * so check once for existing app data and persist the result.
 * Match window background, Windows title bar and UI theme. Apply before first paint via window arguments and preload without relaxing CSP.
 */
import { nativeTheme, type BrowserWindow } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../shared/i18n/desktop';
import { CONVERSATION_COLOR_STRENGTHS, CONVERSATION_COLOR_STYLES, DEFAULT_CONVERSATION_COLOR_STRENGTH, type ConversationColorStrength, type ConversationColorStyle } from '../shared/conversation-color';
import type { ThemeApplyList } from '../shared/theme-catalog';
import type { ConvColorDisplay } from '../shared/ui-theme-types';

export type UiThemePreference = 'system' | 'light' | 'dark';
/** UI style is independent of brightness. Default missing or unknown styles to main. */
export type UiStyle = 'main' | 'line';
export interface UiTheme { preference: UiThemePreference; effective: 'light' | 'dark'; style: UiStyle; convColor: ConvColorDisplay }
const DEFAULT_CONV_COLOR: ConvColorDisplay = { style: CONVERSATION_COLOR_STYLES[0], strength: DEFAULT_CONVERSATION_COLOR_STRENGTH };

/** Window backgrounds by style. Main uses the outer frame (--tm-frame) and line uses a uniform canvas (--bg-canvas). */
const STYLE_BACKGROUNDS = {
  main: { light: '#f2f2f0', dark: '#0d1117' },
  line: { light: '#f9f9f7', dark: '#0d1117' },
} as const;

/** Detect existing installations by backend records on hosts or connection settings on client-only machines. */
const EXISTING_MARKS = ['lair.sqlite', 'remote-client.json', 'remote'];

/** Character limit for custom theme variables alongside other arguments (32767 characters on Windows). Omit oversized arguments and rely on broadcasts or reads. */
const THEME_CUSTOM_ARGUMENT_MAX = 24 * 1024;

/**
 * Encode variable list JSON with encodeURIComponent for --lair-theme-custom so quotes and spaces survive command-line parsing.
 * Preload decodes it into theme.custom.initial before first paint. Omit the argument for the default appearance.
 * If oversized, include only current brightness variables and leave the other set empty. Set revision to -1 so the first UI read replaces it with the full newer revision.
 * If still oversized, omit the argument and rely on the UI read.
 */
export function themeCustomArgument(list: ThemeApplyList | null, scheme: 'light' | 'dark' = 'dark'): string[] {
  if (!list || list.themeId === null) return [];
  const encode = (value: ThemeApplyList): string => `--lair-theme-custom=${encodeURIComponent(JSON.stringify(value))}`;
  const full = encode(list);
  if (full.length <= THEME_CUSTOM_ARGUMENT_MAX) return [full];
  const reduced = encode({ ...list, revision: -1, [scheme === 'light' ? 'dark' : 'light']: {} });
  return reduced.length > THEME_CUSTOM_ARGUMENT_MAX ? [] : [reduced];
}

function isPreference(value: unknown): value is UiThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

function readStyle(value: unknown): UiStyle { return value === 'line' ? 'line' : 'main'; }

/** Accept only known stored conversation color settings. Use defaults otherwise. */
function readConvColor(style: unknown, strength: unknown): ConvColorDisplay {
  return {
    style: (CONVERSATION_COLOR_STYLES as readonly unknown[]).includes(style) ? style as ConversationColorStyle : DEFAULT_CONV_COLOR.style,
    strength: (CONVERSATION_COLOR_STRENGTHS as readonly unknown[]).includes(strength) ? strength as ConversationColorStrength : DEFAULT_CONV_COLOR.strength,
  };
}

/** Save brightness, style and conversation colors together to preserve unchanged preferences. */
function writeTheme(dataDirectory: string, theme: UiThemePreference, reason: string, style: UiStyle = 'main', convColor: ConvColorDisplay = DEFAULT_CONV_COLOR): void {
  const path = join(dataDirectory, 'ui-theme.json');
  const temp = `${path}.tmp`;
  try {
    // This may create the records directory before mkdirSync in main.ts, so use the same 0700 mode.
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ theme, style, convColorStyle: convColor.style, convColorStrength: convColor.strength, reason, at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(temp, path);
  } catch { /* Retry initialization on next launch if saving fails. */ }
}

/**
 * Initialize early in the main process before backend or remote setup creates data files that would disguise a new installation.
 */
export function decideUiTheme(dataDirectory: string): void {
  try {
    const saved = JSON.parse(readFileSync(join(dataDirectory, 'ui-theme.json'), 'utf8')) as { theme?: unknown };
    if (isPreference(saved.theme)) return;
  } catch { /* First launch or unreadable file. */ }
  const existing = EXISTING_MARKS.some(name => existsSync(join(dataDirectory, name)));
  writeTheme(dataDirectory, existing ? 'dark' : 'system', existing ? 'existing-install' : 'new-install');
}

export class UiThemeStore {
  private preference: UiThemePreference;
  private style: UiStyle;
  private convColor: ConvColorDisplay;
  private readonly listeners = new Set<(theme: UiTheme) => void>();

  /** toAll broadcasts to workspace pages via targets/send.ts. Pass customList, the active custom theme variables or null, at window creation. */
  constructor(private readonly dataDirectory: string, private readonly toAll: (channel: 'lair:ui-theme', theme: UiTheme) => void,
    private readonly customList: () => ThemeApplyList | null = () => null) {
    const saved = this.read();
    this.preference = saved.preference;
    this.style = saved.style;
    this.convColor = saved.convColor;
    nativeTheme.themeSource = this.preference;
    // Notify on preference changes and OS theme changes when following the system.
    nativeTheme.on('updated', () => { const theme = this.get(); for (const listener of this.listeners) listener(theme); });
  }

  private path(): string { return join(this.dataDirectory, 'ui-theme.json'); }

  private read(): { preference: UiThemePreference; style: UiStyle; convColor: ConvColorDisplay } {
    decideUiTheme(this.dataDirectory);
    try {
      const saved = JSON.parse(readFileSync(this.path(), 'utf8')) as { theme?: unknown; style?: unknown; convColorStyle?: unknown; convColorStrength?: unknown };
      if (isPreference(saved.theme)) return { preference: saved.theme, style: readStyle(saved.style), convColor: readConvColor(saved.convColorStyle, saved.convColorStrength) };
    } catch { /* Initial save failed. */ }
    return { preference: 'dark', style: 'main', convColor: DEFAULT_CONV_COLOR };
  }

  get(): UiTheme { return { preference: this.preference, effective: nativeTheme.shouldUseDarkColors ? 'dark' : 'light', style: this.style, convColor: this.convColor }; }

  set(value: unknown): UiTheme {
    if (!isPreference(value)) throw new Error(t('desktop.theme.invalid'));
    this.preference = value;
    writeTheme(this.dataDirectory, value, 'chosen', this.style, this.convColor);
    // Changing themeSource triggers 'updated' for windows and pages. Return immediately even if an unchanged value emits no event.
    nativeTheme.themeSource = value;
    return this.get();
  }

  /** Save the new style while preserving brightness. apply sends the same notification. */
  setStyle(value: unknown): UiTheme {
    if (value !== 'main' && value !== 'line') throw new Error(t('desktop.theme.invalidStyle'));
    this.style = value;
    writeTheme(this.dataDirectory, this.preference, 'chosen-style', value, this.convColor);
    return this.get();
  }

  /** Save conversation colors while preserving brightness and style. apply sends the same event. Throw for unknown values. */
  setConvColor(value: unknown): UiTheme {
    const candidate = value as Partial<ConvColorDisplay> | null | undefined;
    if (!candidate || !(CONVERSATION_COLOR_STYLES as readonly unknown[]).includes(candidate.style) || !(CONVERSATION_COLOR_STRENGTHS as readonly unknown[]).includes(candidate.strength)) throw new Error(t('desktop.theme.invalidStyle'));
    this.convColor = { style: candidate.style as ConversationColorStyle, strength: candidate.strength as ConversationColorStrength };
    writeTheme(this.dataDirectory, this.preference, 'chosen-conv-color', this.style, this.convColor);
    return this.get();
  }

  onChange(listener: (theme: UiTheme) => void): void { this.listeners.add(listener); }

  /** Background color and pre-paint theme arguments for new windows. */
  windowOptions(): { backgroundColor: string; argument: string; styleArgument: string; convColorArguments: string[]; customArguments: string[] } {
    const { effective, style, convColor } = this.get();
    return { backgroundColor: STYLE_BACKGROUNDS[style][effective],
      argument: `--lair-theme=${effective}`, styleArgument: `--lair-style=${style}`,
      convColorArguments: [`--lair-conv-color-style=${convColor.style}`, `--lair-conv-color-strength=${convColor.strength}`],
      customArguments: themeCustomArgument(this.customList(), effective) };
  }

  /** Update all open workspace window backgrounds and notify every workspace page. */
  apply(windows: readonly BrowserWindow[]): void {
    const options = this.windowOptions();
    let any = false;
    for (const window of windows) {
      if (window.isDestroyed()) continue;
      any = true;
      window.setBackgroundColor(options.backgroundColor);
    }
    if (any) this.toAll('lair:ui-theme', this.get());
  }
}
