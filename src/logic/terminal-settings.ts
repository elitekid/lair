// Shared rules for reading saved terminal settings in renderer/terminal and desktop/remote-pc.
export const TERMINAL_SETTINGS_KEY = 'lair-next.terminal.v1';

export const TERMINAL_SETTINGS_DEFAULTS = { shellId: '', fontSize: 13, composer: true, theme: 'auto' } as const;
/** Font size range. ScreenTerminalArgs in src/remote/phone-contract.ts repeats these bounds to keep the fixed mobile app contract separate. */
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 24;

/** Is the font size an integer within range? */
export function validTerminalFontSize(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= TERMINAL_FONT_SIZE_MIN && Number(value) <= TERMINAL_FONT_SIZE_MAX;
}

/** The old single style combined a look and its default palette. Paper alone had an explicit color. */
const LOOK_COLORS = new Map<string, string>([
  ['editor', 'vscode'], ['card', 'tokyo'], ['minimal', 'catppuccin'], ['wt', 'campbell'], ['d2coding', 'app'],
]);

/** Resolve automatic colors before dropping the look. Older phones may still send a look. */
export function readTerminalSettings(saved: Record<string, unknown>, themes: readonly string[]) {
  const defaults = TERMINAL_SETTINGS_DEFAULTS;
  const legacy = saved.look === undefined ? saved.style : undefined;
  const look = saved.look ?? (legacy === 'campbell' ? 'wt' : legacy === 'paper' ? 'card' : legacy);
  const theme = typeof saved.theme === 'string' && themes.includes(saved.theme) ? saved.theme : legacy === 'paper' ? 'paper' : defaults.theme;
  return {
    shellId: typeof saved.shellId === 'string' ? saved.shellId : defaults.shellId,
    fontSize: validTerminalFontSize(saved.fontSize) ? saved.fontSize : defaults.fontSize,
    composer: typeof saved.composer === 'boolean' ? saved.composer : defaults.composer,
    theme: theme === 'auto' && typeof look === 'string' ? LOOK_COLORS.get(look) ?? theme : theme,
  };
}
