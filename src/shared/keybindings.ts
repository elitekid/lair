// Shortcut types and data only. src/logic/keybindings.ts handles decisions.

/** Store only overridden commands. [] unbinds a command. Use Electron accelerator syntax (KEYBINDING_MODIFIERS and KEYBINDING_KEYS below). */
/** Command IDs correspond to CommandId in commands.ts. Use strings here to avoid a cycle through contracts.ts. */
/**
 * leader overrides only the single key following the leader for five pane set commands. If absent, all defaults apply and v remains 1.
 * Each value is one event.code token ('KeyW', 'BracketRight' or 'Tab'), optionally combined with Shift as in 'Shift+KeyW'.
 */
export interface KeybindingOverrides { v: 1; overrides: Partial<Record<string, string[]>>; leader?: Record<string, string> }
export type KeybindingRejectCode = 'unknown-command' | 'fixed' | 'invalid-key' | 'protected' | 'conflict' | 'too-many' | 'write-failed' | 'changed-meanwhile' | 'leader-invalid' | 'leader-conflict' | 'leader-duplicate';
export type KeybindingSetResult = { ok: true; value: KeybindingOverrides } | { ok: false; code: KeybindingRejectCode; command?: string; key?: string; conflictWith?: string };

export interface KeybindingsBridge {
  get(): Promise<KeybindingOverrides>;
  /** Save changes based on the existing base value in one operation. */
  set(next: KeybindingOverrides, base?: KeybindingOverrides): Promise<KeybindingSetResult>;
  subscribe(listener: (value: KeybindingOverrides) => void): () => void;
}

/** Default keys after the leader for five configurable pane set commands, matching pane-keys.ts. See logic/keybindings.ts for resolution. */
export const LEADER_SET_DEFAULTS = {
  'pane-sets': 'KeyW',
  'pane-set-next': 'BracketRight',
  'pane-set-prev': 'BracketLeft',
  'pane-set-last': 'Tab',
  'pane-set-new': 'KeyT',
  // Shift combinations move the current set left or right. Exact tokens take priority so Shift+[ moves the set instead of switching to the previous one.
  'pane-set-move-left': 'Shift+BracketLeft',
  'pane-set-move-right': 'Shift+BracketRight',
} as const;
export type LeaderSetCommand = keyof typeof LEADER_SET_DEFAULTS;
export const LEADER_SET_COMMANDS: readonly LeaderSetCommand[] = ['pane-sets', 'pane-set-next', 'pane-set-prev', 'pane-set-last', 'pane-set-new', 'pane-set-move-left', 'pane-set-move-right'];

/** Fixed keys after the leader regardless of Shift (event.code) include arrows, H J K L, 1–9 including numpad, A–G for panes 10–16, semicolon, Z X S, = and / for help. Esc always cancels. */
export const LEADER_FIXED_CODES: readonly string[] = [
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'KeyH', 'KeyJ', 'KeyK', 'KeyL',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG',
  'Semicolon', 'KeyZ', 'KeyX', 'KeyS', 'Equal', 'Slash', 'Escape',
];

/** Allowed event.code values following the leader include letters, digits, symbols and Tab. Reject all others. */
export const LEADER_ALLOWED_CODE = /^(?:Key[A-Z]|Digit[0-9]|Minus|Equal|Comma|Period|Slash|Semicolon|Quote|BracketLeft|BracketRight|Backslash|Backquote|Tab)$/;

/** Default region capture and recording shortcuts shared by global bindings (desktop/capture-overlay.ts) and the command table (commands.ts). */
export const CAPTURE_DEFAULT_KEYS = { capture: 'CmdOrCtrl+Shift+2', record: 'CmdOrCtrl+Shift+6' } as const;

/** Maximum shortcuts per command. */
export const KEYBINDING_MAX_PER_COMMAND = 2;

/** List modifiers in this order. CmdOrCtrl means Command on macOS and Control elsewhere. Ctrl always means Control. */
export const KEYBINDING_MODIFIERS = ['CmdOrCtrl', 'Ctrl', 'Alt', 'Shift'] as const;

/** Modifier and lock keys that cannot stand alone (keydown key values). See isModifierOnlyKey in logic/keybindings.ts. */
export const MODIFIER_ONLY_KEYS: readonly string[] = ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'Hyper', 'Super'];

/** Final key names in accelerator strings. */
export const KEYBINDING_KEYS: readonly string[] = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'F13', 'F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20', 'F21', 'F22', 'F23', 'F24',
  'Space', 'Tab', 'Enter', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'Up', 'Down', 'Left', 'Right', 'Escape',
  '-', '=', ',', '.', '/', ';', "'", '[', ']', '\\', '`',
];

/** Shortcuts prohibited for every command. The logic layer handles unmodified keys. */
export const KEY_PROTECTED: readonly string[] = [
  'CmdOrCtrl+C', 'CmdOrCtrl+V', 'CmdOrCtrl+X', 'CmdOrCtrl+Z', 'CmdOrCtrl+Shift+Z', 'CmdOrCtrl+Y', 'CmdOrCtrl+A', 'Shift+F10', 'Alt+F4',
];

/** macOS-only restrictions. The quit command may still use CmdOrCtrl+Q. */
export const KEY_PROTECTED_MAC: readonly string[] = ['CmdOrCtrl+Q', 'CmdOrCtrl+H', 'CmdOrCtrl+M', 'CmdOrCtrl+Alt+H', 'CmdOrCtrl+Space', 'CmdOrCtrl+Ctrl+F', 'CmdOrCtrl+Alt+Escape', 'CmdOrCtrl+`'];

/** Union of shortcuts reserved by Windows and Linux. Apply only outside macOS. */
export const KEY_PROTECTED_OTHER: readonly string[] = ['Ctrl+Alt+Delete', 'Ctrl+Shift+Escape', 'Alt+Tab', 'Alt+F2'];

/** The browser intercepts these shortcuts on the web. CmdOrCtrl+1–9 selects browser tabs, so numbered pane sets retain only macOS Ctrl+digit on the web (pane-set-N bind.web in commands.ts). */
export const WEB_UNCATCHABLE: readonly string[] = [
  'CmdOrCtrl+N', 'CmdOrCtrl+T', 'CmdOrCtrl+W', 'CmdOrCtrl+Shift+N', 'CmdOrCtrl+Shift+T', 'CmdOrCtrl+Shift+W', 'Ctrl+Tab', 'Ctrl+Shift+Tab',
  'CmdOrCtrl+1', 'CmdOrCtrl+2', 'CmdOrCtrl+3', 'CmdOrCtrl+4', 'CmdOrCtrl+5', 'CmdOrCtrl+6', 'CmdOrCtrl+7', 'CmdOrCtrl+8', 'CmdOrCtrl+9',
];

/** Shortcuts intercepted only on macOS web pages. */
export const WEB_UNCATCHABLE_MAC: readonly string[] = ['CmdOrCtrl+Q'];

/** Shortcuts available to web pages that override browser functions. */
export const WEB_BROWSER_KEYS: readonly string[] = [
  'CmdOrCtrl+Shift+B', 'CmdOrCtrl+Shift+M', 'CmdOrCtrl+Shift+J', 'CmdOrCtrl+Shift+I', 'CmdOrCtrl+Shift+C', 'CmdOrCtrl+Shift+A', 'CmdOrCtrl+,',
  'CmdOrCtrl+D', 'CmdOrCtrl+B', 'CmdOrCtrl+L', 'CmdOrCtrl+R', 'CmdOrCtrl+Shift+R', 'CmdOrCtrl+H', 'CmdOrCtrl+J', 'CmdOrCtrl+S', 'CmdOrCtrl+O',
  'CmdOrCtrl+U', 'CmdOrCtrl+E', 'CmdOrCtrl+=', 'CmdOrCtrl+-', 'CmdOrCtrl+0', 'F5', 'F11', 'F12',
  // Chrome tab switching on macOS. The macOS web UI uses the pane leader in place of default directional shortcuts.
  'CmdOrCtrl+Alt+Left', 'CmdOrCtrl+Alt+Right',
];

/**
 * Global capture shortcut. accelerator uses Electron syntax such as 'CommandOrControl+Shift+2'. defaultAccelerator is Shift+Command+2 on macOS and Ctrl+Shift+2 elsewhere.
 * registered tracks OS registration. problem can be in-use (another app), unavailable (e.g. no Wayland portal) or invalid (malformed shortcut).
 */
export interface CaptureKeyState { enabled: boolean; accelerator: string; defaultAccelerator: string; registered: boolean; problem: null | 'in-use' | 'unavailable' | 'invalid' }
/** record starts region selection for video recording or stops an active recording. */
export interface CaptureShortcutState extends CaptureKeyState {
  record: CaptureKeyState;
  /** Capture and recording keys claimed globally by another app. Use accelerator strings for global keys and app syntax for local keys. Empty when detection is unavailable. */
  taken: string[];
}

export interface CaptureShortcutBridge {
  get(): Promise<CaptureShortcutState>;
  set(input: { enabled: boolean; accelerator: string; record?: { enabled: boolean; accelerator: string } }): Promise<CaptureShortcutState>;
}
