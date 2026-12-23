// Centralize effective UI shortcuts and key dispatch.
// Combine defaults and overrides (logic/keybindings.ts). Each keydown generates one key string for a concrete key-to-command lookup.
// Rebuild only on changes. Exclude app menu shortcuts (primary desktop keys) and F6 region cycling.
import { COMMAND_INFO, COMMAND_TABLE, menuCommandIds, type CommandId } from '../shared/commands.js';
import type { KeybindingOverrides, KeybindingSetResult, LeaderSetCommand } from '../shared/keybindings.js';
import { concreteKey, effectiveKeys, keyFromEvent, leaderCommandFor, leaderKeys, menuTakesKey, normalizeKey, numpadAliasKey, sessionNavTypingKey, webKeyClass, type KeyEventLike } from '../logic/keybindings.js';
import { formatKey } from './accelerator.js';
import { runBrowserCommand, setPaneSetKeyCheck, setWindowKeyHandler } from './browser-shortcuts.js';
import { MAC_KEYS } from './mac-keys.js';
import { isWebClient } from './web-notify.js';

/** Numbered pane set commands (pane-set-1…9). The View menu handles keys. Connected and detached windows identify commands by these names. */
const PANE_SET_NUMBER = /^pane-set-[1-9]$/;

/** Commands delegated to existing handlers (F6 and Shift+F6 in shortcuts.ts). */
const REGION_COMMANDS: ReadonlySet<CommandId> = new Set<CommandId>(['focus-next-region', 'focus-previous-region']);

/** wireKeybindings takes only UI checks and actions. Avoid importing service or settings objects to prevent cycles. */
export interface KeybindingDeps {
  /** Is a blocking dialog open, such as confirmation, rename or folder selection? */
  overlayOpen(): boolean;
  paletteOpen(): boolean;
  /** Is the remote host screen in front? */
  remoteScreenOpen(): boolean;
  /** Does this key belong to a remote screen with keyboard capture enabled? Such keys go to the host. */
  remoteTakesKey(event: KeyboardEvent): boolean;
  startGateClosed(): boolean;
  /** Does the target accept text (input, terminal or code editor)? */
  isTyping(target: Element | null): boolean;
  /** Use the same execution path as the command palette. */
  run(id: CommandId): void;
}

let current: KeybindingOverrides = { v: 1, overrides: {} };
/** Effective keys by command, built on first read after window.lair is ready. */
let keys: Record<CommandId, string[]> | null = null;
let table = new Map<string, CommandId>();
/** Primary keys handled by app menu accelerators, excluded from dispatch. Look up only keys the menu misses (keypad aliases and detached windows outside macOS). */
let menuTable = new Map<string, CommandId>();
const labels = new Map<CommandId, string>();
const listeners = new Set<() => void>();
let recording = false;

const platform = () => ({ mac: MAC_KEYS, web: isWebClient() });

/**
 * Check command availability in this window via commandUsableHere. Because command-handlers.ts imports this file,
 * it registers the check on load to prevent circular imports. Apply no filtering until registration.
 */
let usableCheck: ((id: CommandId) => boolean) | null = null;
export function setUsableCheck(check: (id: CommandId) => boolean): void {
  usableCheck = check;
}

/**
 * Forward keydown to the unified microphone dictation handler registered by dictation-anywhere.ts before discarding events for dialogs or overlays. Return true if handled.
 * Accept a setter because dictation-anywhere imports this file and a reverse import would create a cycle.
 */
let dictationKeyHandler: ((event: KeyboardEvent) => boolean) | null = null;
export function setDictationKeyHandler(handler: ((event: KeyboardEvent) => boolean) | null): void {
  dictationKeyHandler = handler;
}

/** Map concrete keys handled directly here to commands. Keep the first command for each key. */
function buildTable(effective: Record<CommandId, string[]>): { found: Map<string, CommandId>; menu: Map<string, CommandId> } {
  const web = isWebClient();
  // On desktop exclude primary keys handled by the current mode's app menu to prevent duplicate execution.
  const menuIds = web ? null : menuCommandIds(window.lair?.remote?.mode === 'remote' ? 'remote' : 'local');
  const found = new Map<string, CommandId>();
  const menu = new Map<string, CommandId>();
  for (const { id } of COMMAND_TABLE) {
    if (REGION_COMMANDS.has(id)) continue;
    if (web && !COMMAND_INFO[id].web) continue;
    // Omit unavailable commands found only in another mode's menu so they cannot consume keys.
    if (usableCheck && !usableCheck(id)) continue;
    effective[id].forEach((key, index) => {
      // Exclude only primary keys with menuTakesKey accelerators. The UI handles other primary keys such as function keys.
      // The UI handles commands with UI keyOwner since the menu registers no shortcuts for them.
      if (index === 0 && menuIds?.has(id) && menuTakesKey(key) && COMMAND_INFO[id].keyOwner !== 'renderer') {
        // Keep primary menu keys separately for keypad aliases and detached windows outside macOS where the menu cannot handle them.
        const menuConcrete = concreteKey(key, MAC_KEYS);
        if (!menu.has(menuConcrete)) menu.set(menuConcrete, id);
        return;
      }
      if (web && webKeyClass(key, MAC_KEYS) === 'uncatchable') return;
      const concrete = concreteKey(key, MAC_KEYS);
      if (!found.has(concrete)) found.set(concrete, id);
    });
  }
  return { found, menu };
}

/** Effective keys following the leader for five multi-chat window set actions. Exclude from normal keydown dispatch. */
let leaderEffective: Record<LeaderSetCommand, string> = leaderKeys(current);

/** Set command token following the leader ('KeyW' or 'Shift+KeyW'). */
export function leaderKeyOf(id: LeaderSetCommand): string {
  return leaderEffective[id];
}

/** Set command matching code and Shift after the leader, or null. */
export function leaderSetCommandAt(code: string, shift: boolean): LeaderSetCommand | null {
  return leaderCommandFor(leaderEffective, code, shift);
}

function rebuild(): void {
  leaderEffective = leaderKeys(current);
  keys = effectiveKeys(current, platform());
  labels.clear();
  const built = buildTable(keys);
  table = built.found;
  menuTable = built.menu;
}

function effective(): Record<CommandId, string[]> {
  if (!keys) rebuild();
  return keys as Record<CommandId, string[]>;
}

/** Rebuild effective shortcuts and dispatch tables and notify only when overrides change. */
function apply(next: KeybindingOverrides): void {
  if (keys && JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  rebuild();
  for (const listener of [...listeners]) listener();
}

/** Effective shortcut strings in primary-first order, or an empty array. */
export function keysOf(id: CommandId): readonly string[] {
  return effective()[id];
}

/** Primary shortcut label (⌘K or Ctrl+K), or an empty string. */
export function keyLabel(id: CommandId): string {
  const cached = labels.get(id);
  if (cached !== undefined) return cached;
  const first = keysOf(id)[0];
  const label = first ? formatKey(first, MAC_KEYS) : '';
  labels.set(id, label);
  return label;
}

/** Equivalent actions in commands.ts intentionally share default global capture keys. Exclude them from capture conflicts. */
export const CAPTURE_SAME_COMMAND = { photo: 'board-capture-area', record: 'board-record-area' } as const satisfies Record<string, CommandId>;

/** Find app commands handling an Electron accelerator ('CommandOrControl+Shift+E') using only the two tables without scanning commands. Exclude same and return [] if none. */
export function commandsOnAccelerator(accelerator: string, same?: CommandId): CommandId[] {
  if (!table.size && !menuTable.size) effective();
  // Map capture Command and Cmd to CmdOrCtrl only on macOS. Super and Meta cannot form app shortcuts.
  const words = accelerator.split('+');
  if (words.some(word => /^(super|meta)$/i.test(word.trim()))) return [];
  const mapped = words.map(word => (MAC_KEYS && /^(command|cmd)$/i.test(word.trim()) ? 'CmdOrCtrl' : word)).join('+');
  const normal = normalizeKey(mapped);
  if (!normal) return [];
  const concrete = concreteKey(normal, MAC_KEYS);
  const found = new Set<CommandId>();
  const direct = table.get(concrete);
  if (direct) found.add(direct);
  const viaMenu = menuTable.get(concrete);
  if (viaMenu) found.add(viaMenu);
  if (same) found.delete(same);
  return [...found];
}

/** Current overrides used as the settings save baseline. */
export function overrides(): KeybindingOverrides {
  return current;
}

/**
 * Save all overrides for settings and AI UI commands. Return rejection and failure codes unchanged from the bridge.
 * On success the bridge signals changes to rebuild effective keys. Missing or throwing bridges yield write-failed.
 */
export async function saveOverrides(next: KeybindingOverrides, base = current): Promise<KeybindingSetResult> {
  const bridge = window.lair?.keybindings;
  if (!bridge) return { ok: false, code: 'write-failed' };
  try { return await bridge.set(next, base); } catch { return { ok: false, code: 'write-failed' }; }
}

/** Subscribe to effective shortcut changes. Return an unsubscribe function. */
export function onKeysChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Suspend both dispatch and F6 handling while recording a shortcut. */
export function setRecording(on: boolean): void {
  recording = on;
}

export function isRecording(): boolean {
  return recording;
}

function eventLike(event: KeyboardEvent): KeyEventLike {
  return {
    key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
    altGraph: event.getModifierState?.('AltGraph') ?? false,
  };
}

function pressedKey(event: KeyboardEvent): ReturnType<typeof keyFromEvent> {
  return keyFromEvent(eventLike(event), MAC_KEYS);
}

/** Treat keypad plus and minus as aliases for equals and minus only when direct lookup misses. */
function numpadKey(event: KeyboardEvent): ReturnType<typeof keyFromEvent> {
  return numpadAliasKey(eventLike(event), MAC_KEYS);
}

/** Only the app palette shortcut escapes to the app while remote capture is off.
 *  Only shortcuts accepted in inputs (menuTakesKey) qualify. Unmodified keys like F8 are rejected and reach the host. */
export function isPaletteKey(event: KeyboardEvent): boolean {
  const pressed = pressedKey(event);
  return !!pressed && table.get(pressed.concrete) === 'command-palette' && menuTakesKey(pressed.key);
}

/** Build defaults on startup and rebuild on receiving saved overrides. Remove subscriptions and keydown handlers on pagehide. */
export function wireKeybindings(deps: KeybindingDeps): void {
  rebuild();
  const bridge = window.lair?.keybindings;
  let pushed = false;
  const unsubscribe = bridge?.subscribe(value => { pushed = true; apply(value); });
  void bridge?.get().then(value => { if (!pushed) apply(value); }).catch(() => undefined);
  const onKeydown = (event: KeyboardEvent): void => {
    // Skip keys already prevented locally by the code editor, browser panel, file row or xterm.
    if (event.defaultPrevented || recording || event.isComposing || event.keyCode === 229 || event.repeat) return;
    const direct = pressedKey(event);
    const numpad = direct ? null : numpadKey(event);
    const pressed = direct ?? numpad;
    if (!pressed) return;
    // Keypad aliases bypass app menu accelerators, so check primary menu keys too.
    const id = table.get(pressed.concrete) ?? (numpad ? menuTable.get(pressed.concrete) : undefined);
    if (!id) return;
    // Unified microphone shortcuts also work in modal fields including the topmost open palette input. Skip remotely captured keys. Composition and repeats were filtered above.
    if (id === 'dictation' && dictationKeyHandler && !(deps.remoteScreenOpen() && deps.remoteTakesKey(event))) {
      if (dictationKeyHandler(event)) return;
    }
    if (deps.overlayOpen()) return;
    // Over remote screens accept only palette opening. Captured keys go to the host. runAppCommand enforces the startup gate per command.
    if (deps.remoteScreenOpen() && (id !== 'command-palette' || deps.remoteTakesKey(event))) return;
    if (deps.paletteOpen() && id !== 'command-palette') return;
    // When the browser panel is active, redirect composer focus and macOS chat history navigation to address focus and tab history.
    // Outside macOS, preserve Alt+Left/Right for text movement in inputs including the address bar. Still redirect Cmd/Ctrl+L.
    // Redirect menu accelerators for close, next and previous tabs to active browser panels even in the address bar. Consume redirected pinned-tab closes.
    const typing = deps.isTyping(event.target instanceof Element ? event.target : document.activeElement);
    const browserFirst = id === 'focus-composer' || id === 'close-tab' || id === 'next-tab' || id === 'previous-tab' || ((id === 'session-back' || id === 'session-forward') && !typing);
    if (browserFirst && runBrowserCommand(id)) { event.preventDefault(); return; }
    // Leave UI-owned chat history keys, including Cmd combinations, to code editors, terminals and browser panels.
    // Handle all pane-* shortcuts in terminal panes. Continue skipping browser panels.
    // Accept only leader and maximize in code editors. Directional pane shortcuts overlap cursor addition, line duplication and selection and could leak into pane navigation at editor boundaries.
    const paneKey = id.startsWith('pane-');
    const editorTakesPaneKey = id === 'pane-leader' || id === 'pane-zoom';
    const skipSelector = paneKey
      ? (editorTakesPaneKey ? '#browser-panel, .browser-window-shell' : '.cm-editor, #browser-panel, .browser-window-shell')
      : '.cm-editor, .xterm, #browser-panel, .browser-window-shell';
    if (COMMAND_INFO[id].keyOwner === 'renderer' && (event.target instanceof Element ? event.target : document.activeElement)?.closest(skipSelector)) return;
    // In text inputs accept only shortcuts containing CmdOrCtrl or Ctrl, matching menuTakesKey.
    // Also accept non-Mac Alt+arrow history and pane shortcuts like Alt+Shift+arrow in inputs. Reserve line and word movement in editors and terminals except pane shortcuts, including leader and maximize in editors.
    if (typing && !menuTakesKey(pressed.key) && !paneKey) {
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (!sessionNavTypingKey(id, pressed.key, MAC_KEYS) || target?.closest('.cm-editor, .xterm')) return;
    }
    // Reference copying always leaves copy shortcuts alone in text inputs and silently skips the startup gate.
    if (id === 'copy-chat-ref' && (typing || deps.startGateClosed())) return;
    event.preventDefault();
    deps.run(id);
  };
  window.addEventListener('keydown', onKeydown);
  // Register a check in browser-relay-input.ts so connected windows never forward effective pane set shortcuts remotely. Check primary menu keys with the same table.
  setPaneSetKeyCheck(event => {
    const pressed = pressedKey(event);
    const id = pressed ? table.get(pressed.concrete) ?? menuTable.get(pressed.concrete) : undefined;
    return id !== undefined && PANE_SET_NUMBER.test(id);
  });
  // Detached browser documents handle only zoom in, zoom out, reset and pane-set-1…9. Outside macOS, adopt in preview-browser.ts removes the menu,
  // so handle primary Ctrl+=, Ctrl+minus, Ctrl+0 and Ctrl+digit here. The macOS global menu handles primary keys (consult menuTable only when menuless). Always handle secondary Cmd/Ctrl++ here.
  // Always handle keypad aliases here because menus miss them. Keep all other app shortcuts exclusive to the main window.
  setWindowKeyHandler(event => {
    if (event.defaultPrevented || recording || event.isComposing || event.keyCode === 229 || event.repeat) return;
    const direct = pressedKey(event);
    const numpad = direct ? null : numpadKey(event);
    const pressed = direct ?? numpad;
    const menuless = window.lair?.platform !== 'darwin';
    const id = pressed ? table.get(pressed.concrete) ?? (numpad || menuless ? menuTable.get(pressed.concrete) : undefined) : undefined;
    if (id !== 'zoom-in' && id !== 'zoom-out' && id !== 'zoom-reset' && !(id && PANE_SET_NUMBER.test(id))) return;
    event.preventDefault();
    deps.run(id);
  });
  window.addEventListener('pagehide', () => {
    window.removeEventListener('keydown', onKeydown);
    setWindowKeyHandler(null);
    setPaneSetKeyCheck(null);
    unsubscribe?.();
  }, { once: true });
}
