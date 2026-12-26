// Normalize shortcuts, convert key events, merge overrides with defaults, validate on save and load, and classify web shortcuts.
// Pure functions shared by desktop main, renderer and web bridge, free of Node, Electron and DOM dependencies. Data lives in src/shared/keybindings.ts.
import { COMMAND_INFO, COMMAND_TABLE, type CommandId } from '../shared/commands';
import {
  KEYBINDING_KEYS, KEYBINDING_MAX_PER_COMMAND, KEYBINDING_MODIFIERS, KEY_PROTECTED, MODIFIER_ONLY_KEYS, KEY_PROTECTED_MAC, KEY_PROTECTED_OTHER, WEB_BROWSER_KEYS, WEB_UNCATCHABLE, WEB_UNCATCHABLE_MAC,
  LEADER_ALLOWED_CODE, LEADER_FIXED_CODES, LEADER_SET_COMMANDS, LEADER_SET_DEFAULTS,
  type KeybindingOverrides, type KeybindingRejectCode, type KeybindingSetResult, type LeaderSetCommand,
} from '../shared/keybindings';

/** mac indicates macOS and web indicates the web workspace. */
export interface KeybindingPlatform { mac: boolean; web: boolean }

/** Renderer keydown fields. altGraph comes from getModifierState('AltGraph'). */
export interface KeyEventLike { key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; altGraph: boolean }

const COMMAND_IDS: readonly CommandId[] = COMMAND_TABLE.map(item => item.id);
const COMMAND_ID_SET: ReadonlySet<string> = new Set(COMMAND_IDS);

const MODIFIER_NAMES = new Map<string, string>([
  ...KEYBINDING_MODIFIERS.map((name): [string, string] => [name.toLowerCase(), name]),
  ['commandorcontrol', 'CmdOrCtrl'], ['commandorctrl', 'CmdOrCtrl'], ['cmdorcontrol', 'CmdOrCtrl'], ['control', 'Ctrl'], ['option', 'Alt'],
]);

const KEY_NAMES = new Map<string, string>([
  ...KEYBINDING_KEYS.map((name): [string, string] => [name.toLowerCase(), name]),
  ['esc', 'Escape'], ['return', 'Enter'], ['del', 'Delete'], ['ins', 'Insert'], ['pgup', 'PageUp'], ['pgdn', 'PageDown'],
  ['arrowup', 'Up'], ['arrowdown', 'Down'], ['arrowleft', 'Left'], ['arrowright', 'Right'],
]);

const FUNCTION_KEY = /^F([1-9]|1\d|2[0-4])$/;

/** Map event code or key to a key name for named keys only. */
const EVENT_NAMES: Readonly<Record<string, string>> = {
  Space: 'Space', ' ': 'Space', Tab: 'Tab', Enter: 'Enter', NumpadEnter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Escape',
};

/** Map event code to a symbol key. */
const EVENT_SYMBOLS: Readonly<Record<string, string>> = {
  Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Backquote: '`',
};

const MODIFIER_ONLY_SET: ReadonlySet<string> = new Set(MODIFIER_ONLY_KEYS);

/** Modifier and lock keys alone cannot serve as a shortcut key. */
export function isModifierOnlyKey(key: string): boolean {
  return MODIFIER_ONLY_SET.has(key);
}

function parseKey(text: unknown): { mods: ReadonlySet<string>; key: string } | null {
  if (typeof text !== 'string') return null;
  const parts = text.split('+').map(part => part.trim());
  const key = KEY_NAMES.get((parts.pop() ?? '').toLowerCase());
  if (!key) return null;
  const mods = new Set<string>();
  for (const part of parts) {
    const mod = MODIFIER_NAMES.get(part.toLowerCase());
    if (!mod) return null;
    mods.add(mod);
  }
  return { mods, key };
}

const joinKey = (mods: ReadonlySet<string>, key: string): string => [...KEYBINDING_MODIFIERS.filter(name => mods.has(name)), key].join('+');

/** Validate and normalize shortcut text. Return null for unknown tokens. */
export function normalizeKey(text: string): string | null {
  const parsed = parseKey(text);
  return parsed ? joinKey(parsed.mods, parsed.key) : null;
}

/** Resolve shortcuts for matching and conflict checks in Ctrl, Alt, Shift, Cmd, key order. Outside macOS, CmdOrCtrl and Ctrl both resolve to Ctrl. Preserve invalid input verbatim. */
export function concreteKey(key: string, mac: boolean): string {
  const parsed = parseKey(key);
  if (!parsed) return key;
  const { mods } = parsed;
  const parts: string[] = [];
  if (mods.has('Ctrl') || (!mac && mods.has('CmdOrCtrl'))) parts.push('Ctrl');
  if (mods.has('Alt')) parts.push('Alt');
  if (mods.has('Shift')) parts.push('Shift');
  if (mac && mods.has('CmdOrCtrl')) parts.push('Cmd');
  parts.push(parsed.key);
  return parts.join('+');
}

/**
 * Register menu accelerators only for shortcuts containing CmdOrCtrl or Ctrl. The renderer uses the same rule for text inputs.
 * Menus fire even in text fields, so the renderer handles function keys, Alt-only combinations and Shift+function keys after checking focus.
 */
export function menuTakesKey(key: string): boolean {
  const parsed = parseKey(key);
  return parsed !== null && (parsed.mods.has('CmdOrCtrl') || parsed.mods.has('Ctrl'));
}

/**
 * Outside macOS, allow only Alt+Left and Alt+Right for conversation back and forward in text fields.
 * Exclude remapped keys and other Alt+arrow commands. The renderer filters code editors and terminals separately.
 */
export function sessionNavTypingKey(id: CommandId, pressedKey: string, mac: boolean): boolean {
  if (mac) return false;
  return (id === 'session-back' && pressedKey === 'Alt+Left') || (id === 'session-forward' && pressedKey === 'Alt+Right');
}

function eventKeyName(e: KeyEventLike): string | null {
  if (isModifierOnlyKey(e.key)) return null;
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toUpperCase();
  const letter = /^Key([A-Z])$/.exec(e.code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(e.code);
  if (digit) return digit[1];
  const symbol = EVENT_SYMBOLS[e.code];
  if (symbol) return symbol;
  if (FUNCTION_KEY.test(e.code)) return e.code;
  const named = EVENT_NAMES[e.code] ?? EVENT_NAMES[e.key];
  if (named) return named;
  if (FUNCTION_KEY.test(e.key)) return e.key;
  if (/^[0-9]$/.test(e.key) && !e.code) return e.key;
  return null;
}

/**
 * Convert keydown to shortcut text and a resolved key. Return null for modifiers alone, AltGr or the Windows key (metaKey) outside macOS.
 * Use e.key for Latin letters and KeyX from e.code for other letters. Use e.code for digits and symbols because Shift changes their characters.
 */
export function keyFromEvent(e: KeyEventLike, mac: boolean): { key: string; concrete: string } | null {
  if (e.altGraph) return null;
  if (!mac && e.metaKey) return null;
  const name = eventKeyName(e);
  if (!name) return null;
  const mods = new Set<string>();
  if (mac ? e.metaKey : e.ctrlKey) mods.add('CmdOrCtrl');
  if (mac && e.ctrlKey) mods.add('Ctrl');
  if (e.altKey) mods.add('Alt');
  if (e.shiftKey) mods.add('Shift');
  const key = joinKey(mods, name);
  return { key, concrete: concreteKey(key, mac) };
}

/**
 * Alias numpad + and − to main-row = and − for Chrome-style Ctrl+numpad zoom.
 * Menu accelerators miss numpad keys. Apply aliases only during renderer matching, never when recording, displaying or saving shortcuts.
 */
const NUMPAD_ALIASES: Readonly<Record<string, string>> = { NumpadAdd: 'Equal', NumpadSubtract: 'Minus' };
export function numpadAliasKey(e: KeyEventLike, mac: boolean): { key: string; concrete: string } | null {
  const code = NUMPAD_ALIASES[e.code];
  return code ? keyFromEvent({ ...e, code }, mac) : null;
}

const inList = (list: readonly string[], concrete: string, mac: boolean): boolean => list.some(item => concreteKey(item, mac) === concrete);

/**
 * Return invalid-key for malformed shortcuts or those with no modifier or only Shift (except F1–F24).
 * Use protected for copy, paste and OS-reserved keys. On macOS only Quit can use CmdOrCtrl+Q.
 */
export function bindingIssue(key: string, opts: { mac: boolean; command: CommandId }): 'invalid-key' | 'protected' | null {
  const parsed = parseKey(key);
  if (!parsed) return 'invalid-key';
  const functionKey = FUNCTION_KEY.test(parsed.key);
  const hasStrongModifier = parsed.mods.has('CmdOrCtrl') || parsed.mods.has('Ctrl') || parsed.mods.has('Alt');
  if (!hasStrongModifier && !functionKey) return 'invalid-key';
  const concrete = concreteKey(key, opts.mac);
  if (inList(KEY_PROTECTED, concrete, opts.mac)) return 'protected';
  if (opts.mac && inList(KEY_PROTECTED_MAC, concrete, opts.mac) && !(opts.command === 'quit' && concrete === concreteKey('CmdOrCtrl+Q', true))) return 'protected';
  if (!opts.mac && inList(KEY_PROTECTED_OTHER, concrete, opts.mac)) return 'protected';
  return null;
}

/** In the web workspace, uncatchable keys never reach the page. Handling browser keys overrides browser behavior. */
export function webKeyClass(key: string, mac: boolean): 'uncatchable' | 'browser' | null {
  const concrete = concreteKey(key, mac);
  if (inList(WEB_UNCATCHABLE, concrete, mac) || (mac && inList(WEB_UNCATCHABLE_MAC, concrete, mac))) return 'uncatchable';
  if (inList(WEB_BROWSER_KEYS, concrete, mac)) return 'browser';
  return null;
}

/** On the web, prefer bind.web or fall back to command defaults excluding keys with a web classification. */
export function defaultKeys(id: CommandId, opts: KeybindingPlatform): string[] {
  const bind = COMMAND_INFO[id].bind;
  if (!bind) return [];
  const base = 'mac' in bind.default ? (opts.mac ? bind.default.mac : bind.default.other) : bind.default;
  if (!opts.web) return [...base];
  if (bind.web !== undefined) return !bind.web ? [] : 'mac' in bind.web ? [...(opts.mac ? bind.web.mac : bind.web.other)] : [...bind.web];
  return base.filter(key => webKeyClass(key, opts.mac) === null);
}

/** Compute effective bindings only on changes. Apply overrides to defaults and keep defaults for fixed commands. */
export function effectiveKeys(overrides: KeybindingOverrides, opts: KeybindingPlatform): Record<CommandId, string[]> {
  const result = {} as Record<CommandId, string[]>;
  for (const id of COMMAND_IDS) {
    const changed = overrides.overrides[id];
    result[id] = changed && !COMMAND_INFO[id].bind?.fixed ? [...changed] : defaultKeys(id, opts);
  }
  return result;
}

type CleanedEntry = { ok: true; keys: string[] } | { ok: false; code: KeybindingRejectCode; key?: string };

/** Validate and normalize one command's overrides, keeping one shortcut per resolved key. */
function cleanEntry(id: CommandId, keys: unknown, mac: boolean): CleanedEntry {
  if (COMMAND_INFO[id].bind?.fixed) return { ok: false, code: 'fixed' };
  if (!Array.isArray(keys) || keys.some(item => typeof item !== 'string')) return { ok: false, code: 'invalid-key' };
  if (keys.length > KEYBINDING_MAX_PER_COMMAND) return { ok: false, code: 'too-many' };
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of keys as string[]) {
    const issue = bindingIssue(raw, { mac, command: id });
    const key = normalizeKey(raw);
    if (issue || !key) return { ok: false, code: issue ?? 'invalid-key', key: raw };
    const concrete = concreteKey(key, mac);
    if (seen.has(concrete)) continue;
    seen.add(concrete);
    cleaned.push(key);
  }
  return { ok: true, keys: cleaned };
}

const sameKeys = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((key, index) => key === b[index]);

/** Return the overrides object only when v is 1 and overrides is an object, otherwise null. */
function overridesRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || (value as { v?: unknown }).v !== 1) return null;
  const overrides = (value as { overrides?: unknown }).overrides;
  return typeof overrides === 'object' && overrides !== null && !Array.isArray(overrides) ? overrides as Record<string, unknown> : null;
}

/** Edit parsed v1 data before sanitizing so migration preserves unrelated and newer overrides. */
export function removeStyleOverrides(value: unknown): boolean {
  const overrides = overridesRecord(value);
  if (!overrides || (!Object.hasOwn(overrides, 'style-main') && !Object.hasOwn(overrides, 'style-line'))) return false;
  delete overrides['style-main'];
  delete overrides['style-line'];
  return true;
}

/**
 * Find the first resolved key shared by two effective bindings (overrides or defaults). command identifies the override
 * (the later one if both changed) and conflictWith identifies its peer. The defaults table handles conflicts between defaults.
 */
function findConflict(entries: ReadonlyMap<CommandId, string[]>, opts: KeybindingPlatform): { command: CommandId; conflictWith: CommandId; key: string } | null {
  const owners = new Map<string, CommandId>();
  for (const id of COMMAND_IDS) {
    if (entries.has(id)) continue;
    for (const key of defaultKeys(id, opts)) {
      const concrete = concreteKey(key, opts.mac);
      if (!owners.has(concrete)) owners.set(concrete, id);
    }
  }
  for (const [id, keys] of entries) {
    for (const key of keys) {
      const concrete = concreteKey(key, opts.mac);
      const owner = owners.get(concrete);
      if (owner && owner !== id) return { command: id, conflictWith: owner, key };
      owners.set(concrete, id);
    }
  }
  return null;
}

const overridesOf = (entries: ReadonlyMap<CommandId, string[]>): KeybindingOverrides['overrides'] => Object.fromEntries(entries) as KeybindingOverrides['overrides'];

// ---- Keys following the leader for the five multi-chat window set actions ----

const LEADER_FIXED_SET: ReadonlySet<string> = new Set(LEADER_FIXED_CODES);

const isLeaderCommand = (name: string): name is LeaderSetCommand => Object.hasOwn(LEADER_SET_DEFAULTS, name);

/** Split a token such as 'KeyW' or 'Shift+KeyW' into code and Shift state. Return null for unsupported forms. */
function parseLeaderToken(token: unknown): { code: string; shift: boolean } | null {
  if (typeof token !== 'string') return null;
  const shift = token.startsWith('Shift+');
  const code = shift ? token.slice(6) : token;
  return LEADER_ALLOWED_CODE.test(code) ? { code, shift } : null;
}

/** Tokenize the key after the leader. Return null for Ctrl, Meta, Alt or unsupported keys such as arrows, function keys and Enter. */
export function leaderTokenFromEvent(e: { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey || !LEADER_ALLOWED_CODE.test(e.code)) return null;
  return e.shiftKey ? `Shift+${e.code}` : e.code;
}

/** Format a token for display ('W', ']', 'Tab', 'Shift+W'). Preserve unknown tokens verbatim. */
export function leaderTokenLabel(token: string): string {
  const parsed = parseLeaderToken(token);
  if (!parsed) return token;
  const base = /^Key([A-Z])$/.exec(parsed.code)?.[1] ?? /^Digit([0-9])$/.exec(parsed.code)?.[1] ?? EVENT_SYMBOLS[parsed.code] ?? parsed.code;
  return parsed.shift ? `Shift+${base}` : base;
}

/** Resolve the five commands' keys after the leader, falling back to defaults for malformed overrides. */
export function leaderKeys(overrides: KeybindingOverrides): Record<LeaderSetCommand, string> {
  const result = { ...LEADER_SET_DEFAULTS } as Record<LeaderSetCommand, string>;
  for (const id of LEADER_SET_COMMANDS) {
    const changed = overrides.leader?.[id];
    if (parseLeaderToken(changed)) result[id] = changed as string;
  }
  return result;
}

/**
 * Match the set command by exact code and Shift state first. If unmatched with Shift held, retry without Shift so Shift+W still triggers the default W action.
 */
export function leaderCommandFor(keys: Readonly<Record<LeaderSetCommand, string>>, code: string, shift: boolean): LeaderSetCommand | null {
  const exact = shift ? `Shift+${code}` : code;
  const hit = LEADER_SET_COMMANDS.find(id => keys[id] === exact) ?? (shift ? LEADER_SET_COMMANDS.find(id => keys[id] === code) : undefined);
  return hit ?? null;
}

type LeaderCheck = { ok: true } | { ok: false; code: KeybindingRejectCode; key?: string };

/** Report malformed tokens as leader-invalid and clashes with fixed leader keys as leader-conflict regardless of Shift. */
function leaderTokenIssue(token: unknown): LeaderCheck {
  const parsed = parseLeaderToken(token);
  if (!parsed) return { ok: false, code: 'leader-invalid', ...(typeof token === 'string' ? { key: token } : {}) };
  if (LEADER_FIXED_SET.has(parsed.code)) return { ok: false, code: 'leader-conflict', key: token as string };
  return { ok: true };
}

/** Validate leader before saving. Omit unchanged defaults and report leader-duplicate for repeated tokens across all five effective keys, including defaults. */
function validateLeader(raw: unknown): { ok: true; leader: Record<string, string> } | { ok: false; code: KeybindingRejectCode; command?: string; key?: string; conflictWith?: string } {
  if (raw === undefined || raw === null) return { ok: true, leader: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: 'leader-invalid' };
  const entries = Object.entries(raw as Record<string, unknown>);
  for (const [name, token] of entries) {
    if (!isLeaderCommand(name)) return { ok: false, code: 'unknown-command' };
    const issue = leaderTokenIssue(token);
    if (!issue.ok) return { ...issue, command: name };
  }
  const changed: Record<string, string> = {};
  for (const id of LEADER_SET_COMMANDS) {
    const token = (raw as Record<string, string | undefined>)[id];
    if (token !== undefined && token !== LEADER_SET_DEFAULTS[id]) changed[id] = token;
  }
  const effective = leaderKeys({ v: 1, overrides: {}, leader: changed });
  for (const id of LEADER_SET_COMMANDS) {
    const other = LEADER_SET_COMMANDS.find(candidate => candidate !== id && effective[candidate] === effective[id]);
    if (other && (id in changed || other in changed)) return { ok: false, code: 'leader-duplicate', command: id, key: effective[id], conflictWith: other };
  }
  return { ok: true, leader: changed };
}

/** On load, discard only malformed leader entries, conflicts with fixed keys and duplicates of earlier entries. */
function sanitizeLeader(raw: unknown): Record<string, string> {
  const source = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const result: Record<string, string> = {};
  for (const id of LEADER_SET_COMMANDS) {
    const token = source[id];
    if (typeof token === 'string' && token !== LEADER_SET_DEFAULTS[id] && leaderTokenIssue(token).ok) result[id] = token;
  }
  // Drop later conflicting overrides first. Repeat if restoring defaults causes further conflicts.
  for (let again = true; again;) {
    again = false;
    const effective = leaderKeys({ v: 1, overrides: {}, leader: result });
    for (const id of [...LEADER_SET_COMMANDS].reverse()) {
      if (id in result && LEADER_SET_COMMANDS.some(other => other !== id && effective[other] === effective[id])) { delete result[id]; again = true; break; }
    }
  }
  return result;
}

/** Combine overrides and leader for storage, omitting the leader field when empty. */
const withLeader = (overrides: KeybindingOverrides['overrides'], leader: Record<string, string>): KeybindingOverrides =>
  (Object.keys(leader).length ? { v: 1, overrides, leader: Object.fromEntries(LEADER_SET_COMMANDS.filter(id => id in leader).map(id => [id, leader[id]])) } : { v: 1, overrides });

/**
 * Before saving, report malformed input as invalid-key without a command. Other errors include unknown-command, fixed,
 * too-many, invalid-key for bad shortcut text, protected for blocked keys and conflict across commands. Return normalized changes excluding defaults.
 */
export function validateOverrides(next: unknown, opts: KeybindingPlatform): KeybindingSetResult {
  const record = overridesRecord(next);
  if (!record) return { ok: false, code: 'invalid-key' };
  const entries = new Map<CommandId, string[]>();
  for (const [name, keys] of Object.entries(record)) {
    if (!COMMAND_ID_SET.has(name)) return { ok: false, code: 'unknown-command' };
    const id = name as CommandId;
    const cleaned = cleanEntry(id, keys, opts.mac);
    if (!cleaned.ok) return { ok: false, code: cleaned.code, command: id, ...(cleaned.key !== undefined ? { key: cleaned.key } : {}) };
    if (!sameKeys(cleaned.keys, defaultKeys(id, opts))) entries.set(id, cleaned.keys);
  }
  const conflict = findConflict(entries, opts);
  if (conflict) return { ok: false, code: 'conflict', ...conflict };
  const leader = validateLeader((next as { leader?: unknown }).leader);
  if (!leader.ok) return leader;
  return { ok: true, value: withLeader(overridesOf(entries), leader.leader) };
}

/**
 * On load, drop only invalid entries and the later of conflicting user overrides.
 * If a user shortcut overlaps another command's defaults, keep the shortcut and remove only that key from the defaults.
 */
export function sanitizeOverrides(raw: unknown, opts: KeybindingPlatform): KeybindingOverrides {
  const entries = new Map<CommandId, string[]>();
  const record = overridesRecord(raw);
  for (const [name, keys] of Object.entries(record ?? {})) {
    if (!COMMAND_ID_SET.has(name)) continue;
    const id = name as CommandId;
    // Remove only newly protected keys from older settings. Skip empty overrides to restore defaults.
    const kept = Array.isArray(keys) ? keys.filter(item => typeof item !== 'string' || bindingIssue(item, { mac: opts.mac, command: id }) !== 'protected') : keys;
    if (Array.isArray(keys) && keys.length > 0 && (kept as unknown[]).length === 0) continue;
    const cleaned = cleanEntry(id, kept, opts.mac);
    if (cleaned.ok && !sameKeys(cleaned.keys, defaultKeys(id, opts))) entries.set(id, cleaned.keys);
  }
  // Keep user bindings over new defaults. Exclude all occupied keys from the other command's defaults to avoid new conflicts.
  // For competing overrides or fixed keys, drop the later override and recheck until restored defaults cause no further conflicts.
  for (let conflict = findConflict(entries, opts); conflict; conflict = findConflict(entries, opts)) {
    const owner = conflict.conflictWith;
    if (entries.has(owner) || COMMAND_INFO[owner].bind?.fixed) { entries.delete(conflict.command); continue; }
    const used = new Set([...entries.values()].flat().map(key => concreteKey(key, opts.mac)));
    entries.set(owner, defaultKeys(owner, opts).filter(key => !used.has(concreteKey(key, opts.mac))));
  }
  return withLeader(overridesOf(entries), sanitizeLeader(record ? (raw as { leader?: unknown }).leader : undefined));
}
