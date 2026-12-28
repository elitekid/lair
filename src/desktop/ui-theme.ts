/**
 * Save this device's system, light or dark preference in ui-theme.json under the data directory.
 * Remote windows also store this device preference on the client computer.
 * Default existing installations to dark and new installations to system. A missing preference alone cannot distinguish them,
 * so check once for existing app data and persist the result.
 * Match window background, Windows title bar and UI theme. Apply before first paint via window arguments and preload without relaxing CSP.
 */
import { nativeTheme, type BrowserWindow } from 'electron';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { t } from '../shared/i18n/desktop';
import { t as settingsText } from '../shared/i18n/settings';
import { CONVERSATION_COLOR_STRENGTHS, CONVERSATION_COLOR_STYLES, DEFAULT_CONVERSATION_COLOR_STRENGTH, type ConversationColorStrength, type ConversationColorStyle } from '../shared/conversation-color';
import type { ThemeApplyList } from '../shared/theme-catalog';
import type { ConvColorDisplay, UiStyle } from '../shared/ui-theme-types';

export type UiThemePreference = 'system' | 'light' | 'dark';
export interface UiTheme { preference: UiThemePreference; effective: 'light' | 'dark'; style: UiStyle; convColor: ConvColorDisplay }
const DEFAULT_CONV_COLOR: ConvColorDisplay = { style: CONVERSATION_COLOR_STYLES[0], strength: DEFAULT_CONVERSATION_COLOR_STRENGTH };

const BACKGROUNDS = { light: '#f2f2f0', dark: '#0d1117' } as const;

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

/** Accept only known stored conversation color settings. Use defaults otherwise. */
function readConvColor(style: unknown, strength: unknown): ConvColorDisplay {
  return {
    style: (CONVERSATION_COLOR_STYLES as readonly unknown[]).includes(style) ? style as ConversationColorStyle : DEFAULT_CONV_COLOR.style,
    strength: (CONVERSATION_COLOR_STRENGTHS as readonly unknown[]).includes(strength) ? strength as ConversationColorStrength : DEFAULT_CONV_COLOR.strength,
  };
}

/** Theme files that could not be read during this run. They are never written again until restart. */
const unreadableThemes = new Set<string>();

/** Save brightness, style and conversation colors together to preserve unchanged preferences. */
function writeTheme(dataDirectory: string, theme: UiThemePreference, reason: string, convColor: ConvColorDisplay, previous?: Record<string, unknown>): void {
  const path = join(dataDirectory, 'ui-theme.json');
  if (unreadableThemes.has(path)) return;
  const temp = `${path}.tmp`;
  try {
    // This may create the records directory before mkdirSync in main.ts, so use the same 0700 mode.
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ ...previous, theme, style: 'main', convColorStyle: convColor.style, convColorStrength: convColor.strength, reason, at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(temp, path);
  } catch { /* Retry initialization on next launch if saving fails. */ }
}

/**
 * Initialize early in the main process before backend or remote setup creates data files that would disguise a new installation.
 */
export function decideUiTheme(dataDirectory: string): Pick<UiTheme, 'preference' | 'convColor'> {
  let convColor = DEFAULT_CONV_COLOR;
  const path = join(dataDirectory, 'ui-theme.json');
  try {
    const saved = readStoredJson(path) as {
      theme?: unknown; style?: unknown; convColorStyle?: unknown; convColorStrength?: unknown;
    } | null | undefined;
    if (saved !== undefined) {
      convColor = readConvColor(saved?.convColorStyle, saved?.convColorStrength);
      if (saved && isPreference(saved.theme)) {
        if (saved.style === 'line' || saved.convColorStyle === 'accent' || saved.convColorStyle === 'gradient') {
          writeTheme(dataDirectory, saved.theme, 'display-migration', convColor, saved);
        }
        return { preference: saved.theme, convColor };
      }
      // Every saved theme file has a known preference, so this one must not be replaced.
      new StoredFileUnreadableError(path);
      unreadableThemes.add(path);
    }
  } catch { unreadableThemes.add(path); }
  const existing = EXISTING_MARKS.some(name => existsSync(join(dataDirectory, name)));
  const preference = existing ? 'dark' : 'system';
  writeTheme(dataDirectory, preference, existing ? 'existing-install' : 'new-install', convColor);
  return { preference, convColor };
}

export class UiThemeStore {
  private preference: UiThemePreference;
  private convColor: ConvColorDisplay;
  private readonly listeners = new Set<(theme: UiTheme) => void>();

  /** toAll broadcasts to workspace pages via targets/send.ts. Pass customList, the active custom theme variables or null, at window creation. */
  constructor(private readonly dataDirectory: string, private readonly toAll: (channel: 'lair:ui-theme', theme: UiTheme) => void,
    private readonly customList: () => ThemeApplyList | null = () => null) {
    const saved = decideUiTheme(dataDirectory);
    this.preference = saved.preference;
    this.convColor = saved.convColor;
    nativeTheme.themeSource = this.preference;
    // Notify on preference changes and OS theme changes when following the system.
    nativeTheme.on('updated', () => { const theme = this.get(); for (const listener of this.listeners) listener(theme); });
  }

  get(): UiTheme { return { preference: this.preference, effective: nativeTheme.shouldUseDarkColors ? 'dark' : 'light', style: 'main', convColor: this.convColor }; }

  /** Reject user changes that could not be saved because the theme file was unreadable. */
  private requireWritable(): void {
    const path = join(this.dataDirectory, 'ui-theme.json');
    if (unreadableThemes.has(path)) throw new StoredFileUnreadableError(path);
  }

  set(value: unknown): UiTheme {
    if (!isPreference(value)) throw new Error(t('desktop.theme.invalid'));
    this.requireWritable();
    this.preference = value;
    writeTheme(this.dataDirectory, value, 'chosen', this.convColor);
    // Changing themeSource triggers 'updated' for windows and pages. Return immediately even if an unchanged value emits no event.
    nativeTheme.themeSource = value;
    return this.get();
  }

  /** Save conversation colors while preserving brightness and style. apply sends the same event. Throw for unknown values. */
  setConvColor(value: unknown): UiTheme {
    const candidate = value as Partial<ConvColorDisplay> | null | undefined;
    if (!candidate || !(CONVERSATION_COLOR_STYLES as readonly unknown[]).includes(candidate.style) || !(CONVERSATION_COLOR_STRENGTHS as readonly unknown[]).includes(candidate.strength)) throw new Error(settingsText('settings.themeList.err.badValue'));
    this.requireWritable();
    this.convColor = { style: candidate.style as ConversationColorStyle, strength: candidate.strength as ConversationColorStrength };
    writeTheme(this.dataDirectory, this.preference, 'chosen-conv-color', this.convColor);
    return this.get();
  }

  onChange(listener: (theme: UiTheme) => void): void { this.listeners.add(listener); }

  /** Background color and pre-paint theme arguments for new windows. */
  windowOptions(): { backgroundColor: string; argument: string; convColorArguments: string[]; customArguments: string[] } {
    const { effective, convColor } = this.get();
    return { backgroundColor: BACKGROUNDS[effective],
      argument: `--lair-theme=${effective}`,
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
