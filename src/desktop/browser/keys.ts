// Parse named and single-character agent keys.

export interface KeySpec { key: string; code: string; vk: number; text?: string }

export const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

export const STEP_KEYS = new Set(Object.keys(NAMED_KEYS));
export const STEP_KEY_NAME: Record<string, string> = Object.fromEntries(Object.entries(NAMED_KEYS).map(([name, spec]) => [name, spec.key === ' ' ? 'Space' : spec.key]));

export function keySpec(key: string): KeySpec | null {
  const named = NAMED_KEYS[key.toLowerCase()];
  if (named) return named;
  const chars = Array.from(key);
  if (chars.length !== 1) return null;
  const char = chars[0]!;
  const upper = char.toUpperCase();
  const letter = /^[a-z]$/i.test(char);
  const digit = /^[0-9]$/.test(char);
  return { key: char, code: letter ? `Key${upper}` : digit ? `Digit${char}` : '', vk: letter || digit ? upper.charCodeAt(0) : 0, text: char };
}

/** CDP Input.dispatchKeyEvent modifier bits. */
const MOD_BITS = { alt: 1, control: 2, meta: 4, shift: 8 };
const MOD_WORDS: Record<string, keyof typeof MOD_BITS | 'mod'> = {
  shift: 'shift', control: 'control', ctrl: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta', mod: 'mod',
};
const INSERT_KEY: KeySpec = { key: 'Insert', code: 'Insert', vk: 45 };
/** macOS Meta navigation commands by base key. Left and right target line boundaries, up, down, Home and End target document boundaries. */
const MOVE_COMMANDS: Record<string, string> = {
  arrowleft: 'moveToBeginningOfLine', arrowright: 'moveToEndOfLine',
  arrowup: 'moveToBeginningOfDocument', arrowdown: 'moveToEndOfDocument', home: 'moveToBeginningOfDocument', end: 'moveToEndOfDocument',
};

export interface ParsedKey extends KeySpec {
  modifiers: number;
  commands?: string[];
  /** Block combinations using the OS clipboard when true. */
  clipboard: boolean;
  /** Lowercase base key name for risk checks distinguishing Enter and Space. */
  base: string;
  /** Step label such as 'Control+A' or null to hide printable single keys. */
  label: string | null;
}

/** Parse combinations such as 'Mod+A', 'Shift+Tab' and 'Control+Enter' with case-insensitive modifiers. Return null on failure. */
export function parseKey(key: string, mac: boolean): ParsedKey | null {
  let baseText: string;
  let words: string[];
  if (key === '+') { baseText = '+'; words = []; }
  else if (key.endsWith('++')) { baseText = '+'; words = key.slice(0, -2).split('+'); }
  else { words = key.split('+'); baseText = words.pop() ?? ''; }
  let modifiers = 0;
  for (const word of words) {
    const found = MOD_WORDS[word.trim().toLowerCase()];
    if (!found) return null;
    modifiers |= MOD_BITS[found === 'mod' ? (mac ? 'meta' : 'control') : found];
  }
  const shift = (modifiers & MOD_BITS.shift) !== 0;
  const control = (modifiers & MOD_BITS.control) !== 0;
  const meta = (modifiers & MOD_BITS.meta) !== 0;
  const alt = (modifiers & MOD_BITS.alt) !== 0;
  const lower = baseText.toLowerCase();
  const insert = lower === 'insert';
  const named = baseText === ' ' ? NAMED_KEYS.space : NAMED_KEYS[lower];
  const single = !named && !insert && Array.from(baseText).length === 1;
  const spec = insert ? INSERT_KEY : named ?? (single ? keySpec(baseText) : null);
  if (!spec) return null;
  const base = named ? spec.key.trim().toLowerCase() || 'space' : lower;
  const clipboard = ((control || meta) && single && (base === 'v' || base === 'c' || base === 'x'))
    || (insert && (shift || control)) || (base === 'delete' && shift);
  if (insert && !clipboard) return null;
  const plain = !control && !meta && !alt;
  const text = plain ? (single && shift ? spec.text?.toUpperCase() : spec.text) : undefined;
  const moves = MOVE_COMMANDS[base];
  const commands = mac && meta && !control && !alt
    ? base === 'a' && !shift ? ['selectAll'] : base === 'z' ? [shift ? 'redo' : 'undo']
      : moves ? [shift ? `${moves}AndModifySelection` : moves] : undefined
    : undefined;
  const shown = single ? spec.key.toUpperCase() : STEP_KEY_NAME[base] ?? spec.key;
  const parts = [control && 'Control', alt && 'Alt', meta && 'Meta', shift && 'Shift'].filter((part): part is string => Boolean(part));
  // Browsers send Cmd+A with key 'a'. Use lowercase for nonprinting combinations and uppercase for Shift alone.
  const eventKey = single && !plain ? spec.key.toLowerCase() : single && shift ? spec.key.toUpperCase() : spec.key;
  return {
    key: eventKey, code: spec.code, vk: spec.vk, ...(text ? { text } : {}),
    modifiers, ...(commands ? { commands } : {}), clipboard, base, label: single && text ? null : [...parts, shown].join('+'),
  };
}
