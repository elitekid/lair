/**
 * Save this device's system, light or dark preference in ui-theme.json under the data directory.
 * Remote windows also store this device preference on the client computer.
 * Default existing installations to dark and new installations to system. A missing preference alone cannot distinguish them,
 * so check once for existing app data and persist the result.
 * Match window background, Windows title bar and UI theme. Apply before first paint via window arguments and preload without relaxing CSP.
 */
import { nativeTheme, type BrowserWindow } from 'electron';
import { processes } from '../backend/process-native';
import { join } from 'node:path';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { t } from '../shared/i18n/desktop';
import { t as settingsText } from '../shared/i18n/settings';
import { CONVERSATION_COLOR_STRENGTHS, CONVERSATION_COLOR_STYLES, DEFAULT_CONVERSATION_COLOR_STRENGTH } from '../shared/conversation-color';
import type { ThemeApplyList } from '../shared/theme-catalog';
import type { ConvColorDisplay, UiStyle } from '../shared/ui-theme-types';

export type UiThemePreference = 'system' | 'light' | 'dark';
export interface UiTheme { preference: UiThemePreference; effective: 'light' | 'dark'; style: UiStyle; convColor: ConvColorDisplay }

const BACKGROUNDS = { light: '#f2f2f0', dark: '#0d1117' } as const;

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

type DeviceTheme = Pick<UiTheme, 'preference' | 'convColor'>;

const unreadableThemes = new Set<string>();
const asText = (value: unknown): string => typeof value === 'string' ? value : '';

function deviceTheme(directory: string, reason: string, preference: unknown, style: unknown, strength: unknown): DeviceTheme {
  const path = join(directory, 'ui-theme.json');
  const result = processes().deviceTheme(path, reason, asText(preference), asText(style), asText(strength),
    CONVERSATION_COLOR_STYLES, CONVERSATION_COLOR_STRENGTHS, unreadableThemes.has(path), Date.now());
  if (result.problem) throw new Error(reason === 'chosen' ? t('desktop.theme.invalid') : settingsText('settings.themeList.err.badValue'));
  if (result.unreadable) {
    unreadableThemes.add(path);
    const error = new StoredFileUnreadableError(path);
    if (reason) throw error;
  }
  return JSON.parse(result.json) as DeviceTheme;
}

/** Initialize before startup creates files that would disguise a new installation. */
export function decideUiTheme(dataDirectory: string): Pick<UiTheme, 'preference' | 'convColor'> {
  return deviceTheme(dataDirectory, '', '', CONVERSATION_COLOR_STYLES[0], DEFAULT_CONVERSATION_COLOR_STRENGTH);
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

  set(value: unknown): UiTheme {
    this.preference = deviceTheme(this.dataDirectory, 'chosen', value, this.convColor.style, this.convColor.strength).preference;
    // Changing themeSource triggers 'updated' for windows and pages. Return immediately even if an unchanged value emits no event.
    nativeTheme.themeSource = this.preference;
    return this.get();
  }

  /** Save conversation colors while preserving brightness and style. apply sends the same event. Throw for unknown values. */
  setConvColor(value: unknown): UiTheme {
    const candidate = value as Partial<ConvColorDisplay> | null | undefined;
    this.convColor = deviceTheme(this.dataDirectory, 'chosen-conv-color', this.preference, candidate?.style, candidate?.strength).convColor;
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
