// Shared rules for reading saved terminal settings in renderer/terminal and desktop/remote-pc.
export const TERMINAL_SETTINGS_KEY = 'lair-next.terminal.v1';

export const TERMINAL_SETTINGS_DEFAULTS = { shellId: '', fontSize: 13, composer: true, look: 'lair', theme: 'auto' } as const;
/** Font size range. ScreenTerminalArgs in src/remote/phone-contract.ts repeats these bounds to keep the fixed mobile app contract separate. */
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 24;

/** Is the font size an integer within range? */
export function validTerminalFontSize(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= TERMINAL_FONT_SIZE_MIN && Number(value) <= TERMINAL_FONT_SIZE_MAX;
}

/** Split the legacy combined style setting into [appearance, color]. */
const LEGACY_STYLE: Record<string, readonly [string, string]> = {
  lair: ['lair', 'auto'], editor: ['editor', 'auto'], card: ['card', 'auto'], minimal: ['minimal', 'auto'],
  campbell: ['wt', 'auto'], paper: ['card', 'paper'], d2coding: ['d2coding', 'auto'],
};

/** Use valid saved fields and default each invalid field. The caller catches the exception when saved is null. */
export function readTerminalSettings(saved: Record<string, unknown>, looks: readonly string[], themes: readonly string[]): { shellId: string; fontSize: number; composer: boolean; look: string; theme: string } {
  const defaults = TERMINAL_SETTINGS_DEFAULTS;
  const legacy = saved.look === undefined && typeof saved.style === 'string' ? LEGACY_STYLE[saved.style] : undefined;
  return {
    shellId: typeof saved.shellId === 'string' ? saved.shellId : defaults.shellId,
    fontSize: validTerminalFontSize(saved.fontSize) ? saved.fontSize : defaults.fontSize,
    composer: typeof saved.composer === 'boolean' ? saved.composer : defaults.composer,
    look: typeof saved.look === 'string' && looks.includes(saved.look) ? saved.look : legacy?.[0] ?? defaults.look,
    theme: typeof saved.theme === 'string' && themes.includes(saved.theme) ? saved.theme : legacy?.[1] ?? defaults.theme,
  };
}
