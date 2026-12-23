// Choose system, light or dark theme and main or line style for this device. Main handles persistence and window colors.
// Preload marks the document root with the theme. Render only button state and the current selection here.
import type { UiStyle, UiThemePreference, UiThemeState } from '../shared/contracts.js';
import { CONVERSATION_COLOR_STYLES, DEFAULT_CONVERSATION_COLOR_STRENGTH, type ConversationColorStrength, type ConversationColorStyle } from '../shared/conversation-color.js';
import { t } from '../shared/i18n/settings.js';
import type { ThemeMotionMode, ThemeMotionSettings } from '../shared/theme-catalog.js';
import { saveThemeMotionSettings, THEME_MOTION_STORAGE_KEY, themeMotionSettings } from './theme-motion.js';

const modeLabel = (mode: 'light' | 'dark') => t(mode === 'light' ? 'settings.theme.light' : 'settings.theme.dark');

function show(theme: UiThemeState): void {
  document.querySelectorAll<HTMLButtonElement>('[data-ui-theme]').forEach(button => {
    const on = button.dataset.uiTheme === theme.preference;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-ui-style-choice]').forEach(button => {
    const on = button.dataset.uiStyleChoice === (theme.style ?? 'main');
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  // Update conversation color mode and intensity buttons. Show intensity only in background color mode.
  const display = theme.convColor ?? { style: CONVERSATION_COLOR_STYLES[0], strength: DEFAULT_CONVERSATION_COLOR_STRENGTH };
  document.querySelectorAll<HTMLButtonElement>('button[data-conv-color-style]').forEach(button => {
    const on = button.dataset.convColorStyle === display.style;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll<HTMLButtonElement>('button[data-conv-color-strength]').forEach(button => {
    const on = button.dataset.convColorStrength === display.strength;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  const strengthRow = document.getElementById('row-conv-color-strength');
  if (strengthRow) strengthRow.hidden = display.style !== 'background';
  const note = document.getElementById('ui-theme-state');
  if (note) note.textContent = theme.preference === 'system' ? t('settings.theme.followNote', { mode: modeLabel(theme.effective) }) : '';
}

let stopMotionFollow: (() => void) | null = null;

/** Render playback rows and follow other windows' changes while General is visible. Unsubscribe when hidden. */
export function followThemeMotionSettings(visible: boolean): void {
  if (!visible) { stopMotionFollow?.(); stopMotionFollow = null; return; }
  showThemeMotion();
  if (stopMotionFollow) return;
  const onStorage = (event: StorageEvent): void => { if (event.key === THEME_MOTION_STORAGE_KEY) showThemeMotion(); };
  window.addEventListener('storage', onStorage);
  stopMotionFollow = () => window.removeEventListener('storage', onStorage);
}

/** Render scene playback mode and battery rows from current values without reading storage at startup. */
function showThemeMotion(): void {
  const { mode, pauseOnBattery } = themeMotionSettings();
  document.querySelectorAll<HTMLButtonElement>('button[data-theme-motion-mode]').forEach(button => {
    const on = button.dataset.themeMotionMode === mode;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  const battery = document.getElementById('theme-motion-battery') as HTMLInputElement | null;
  if (battery) battery.checked = pauseOnBattery;
}

/** Update playback preferences and settings UI for both buttons and AI commands. Return false on save failure. */
export function changeThemeMotion(patch: Partial<ThemeMotionSettings>): boolean {
  const saved = saveThemeMotionSettings(patch);
  showThemeMotion();
  return saved;
}

export function wireThemePicker(): void {
  document.querySelectorAll<HTMLButtonElement>('button[data-theme-motion-mode]').forEach(button => button.addEventListener('click', () => {
    changeThemeMotion({ mode: button.dataset.themeMotionMode as ThemeMotionMode });
  }));
  const battery = document.getElementById('theme-motion-battery') as HTMLInputElement | null;
  battery?.addEventListener('change', () => { changeThemeMotion({ pauseOnBattery: battery.checked }); });
  document.querySelectorAll<HTMLButtonElement>('[data-ui-theme]').forEach(button => button.addEventListener('click', () => {
    const preference = button.dataset.uiTheme as UiThemePreference;
    void window.lair.theme.set(preference).then(show, () => undefined);
  }));
  document.querySelectorAll<HTMLButtonElement>('[data-ui-style-choice]').forEach(button => button.addEventListener('click', () => {
    const style = button.dataset.uiStyleChoice as UiStyle;
    void window.lair.theme.setStyle(style).then(show, () => undefined);
  }));
  // When changing one button, send the other current value unchanged from active button states.
  const chosen = <T extends string>(attribute: 'convColorStyle' | 'convColorStrength', fallback: T): T => {
    const on = Array.from(document.querySelectorAll<HTMLButtonElement>(attribute === 'convColorStyle' ? 'button[data-conv-color-style]' : 'button[data-conv-color-strength]'))
      .find(button => button.classList.contains('active'));
    return (on?.dataset[attribute] as T | undefined) ?? fallback;
  };
  document.querySelectorAll<HTMLButtonElement>('button[data-conv-color-style]').forEach(button => button.addEventListener('click', () => {
    const style = button.dataset.convColorStyle as ConversationColorStyle;
    void window.lair.theme.setConvColor({ style, strength: chosen<ConversationColorStrength>('convColorStrength', DEFAULT_CONVERSATION_COLOR_STRENGTH) }).then(show, () => undefined);
  }));
  document.querySelectorAll<HTMLButtonElement>('button[data-conv-color-strength]').forEach(button => button.addEventListener('click', () => {
    const strength = button.dataset.convColorStrength as ConversationColorStrength;
    void window.lair.theme.setConvColor({ style: chosen<ConversationColorStyle>('convColorStyle', CONVERSATION_COLOR_STYLES[0]), strength }).then(show, () => undefined);
  }));
  window.lair.theme.onChange(show);
  void window.lair.theme.get().then(show, () => undefined);
}
