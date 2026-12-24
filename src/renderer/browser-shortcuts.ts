// Browser panel shortcuts, activation tracking and toolbar and address bar focus.
// With page focus the desktop handles R, L, Cmd+brackets, F5, Alt+arrows, Esc, zoom and developer tools. It forwards tab creation, closure and switching here. Handle tab strip, toolbar and address bar keys here.
// Preserve panel-local reopen tab (Cmd+Shift+T) and bookmark (Cmd+D) behavior from browser-panel.ts.
// Avoid heavy UI imports because keybindings.ts and browser-relay-input.ts import this module.
import type { PreviewBrowserBridge, PreviewTab } from '../shared/contracts.js';
import { PREVIEW_BROWSER_KEYS, PREVIEW_BROWSER_MENU_KEYS, type PreviewBrowserKey, type PreviewBrowserKeyAction, type PreviewBrowserTabNumber } from '../shared/preview-tab.js';
import { formatKey } from './accelerator.js';
import { MAC_KEYS } from './mac-keys.js';
import { isWebClient } from './web-notify.js';

/** Encode tab positions 1 through 8 or last in the action name so string channels such as remote image input can forward it unchanged. */
export type BrowserSelectTabAction = `select-tab:${PreviewBrowserTabNumber}`;
/** All browser key table actions for the toolbar, address bar and remote image, including numbered tab actions. */
export type BrowserKeyAction = Exclude<PreviewBrowserKeyAction, 'select-tab'> | BrowserSelectTabAction;

/** Panel inputs and callbacks. Read state only through getters. */
export interface BrowserShortcutDeps {
  root: HTMLElement;
  /** Document containing the panel root, including a detached window's own document. */
  doc: Document;
  address: HTMLInputElement;
  /** Bridge for activation notifications and address bar focus requests. */
  bridge(): PreviewBrowserBridge | undefined;
  /** Visible tab. */
  tab(): PreviewTab | undefined;
  /** Send back, forward, reload, force reload or stop to the visible tab. The panel reports rejection or failure. */
  act(action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop'): void;
  /** Whether Escape can stop loading while neither picking nor finding. */
  stoppable(): boolean;
  /** Check availability and reopen a closed tab. */
  canReopen(): boolean;
  reopen(): void;
  /** Check star visibility and toggle the bookmark. */
  canBookmark(): boolean;
  bookmark(): void;
  /** Tabs in strip order for next and previous navigation, and a callback to select the visible tab. */
  tabs(): PreviewTab[];
  select(tab: PreviewTab): void;
  /** Open and close tabs just like the plus and close buttons. */
  newTab(): void;
  closeTab(tab: PreviewTab): void;
  /** Check and open developer tools for local tabs only. Web and remote tabs are ineligible. */
  canDevtools(tab: PreviewTab): boolean;
  devtools(tab: PreviewTab): void;
}

let active = false;
let wired: BrowserShortcutDeps | null = null;
/** Keep the last wired bridge to report deactivation after teardown. */
let lastBridge: (() => PreviewBrowserBridge | undefined) | null = null;

/**
 * keybindings.ts registers the app key handler at startup. Forward detached document keydown events because they cannot bubble to the main window.
 * Registration avoids a circular import because keybindings.ts imports this module.
 */
let windowKeyHandler: ((event: KeyboardEvent) => void) | null = null;
export function setWindowKeyHandler(handler: ((event: KeyboardEvent) => void) | null): void {
  windowKeyHandler = handler;
}

/**
 * At startup keybindings.ts registers a check for pane-set-1 through pane-set-9 in the effective keymap, likewise avoiding a circular import.
 * Remote image input in connected windows leaves matching keys to UI keydown handling instead of forwarding them to the page. False before registration.
 */
let paneSetKeyCheck: ((event: KeyboardEvent) => boolean) | null = null;
export function setPaneSetKeyCheck(check: ((event: KeyboardEvent) => boolean) | null): void {
  paneSetKeyCheck = check;
}
export function isPaneSetKey(event: KeyboardEvent): boolean {
  return paneSetKeyCheck?.(event) ?? false;
}

const composing = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;

/** In text inputs including the address bar, reserve Alt+Left/Right for text navigation. */
function typingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.tagName !== 'string') return false;
  return element.tagName === 'TEXTAREA' || element.tagName === 'INPUT' || element.isContentEditable;
}

/**
 * Match browser actions using Cmd on Mac and Ctrl elsewhere (R, Shift+R, L, F5, Shift+F5, Mac Cmd+brackets or Alt+Left/Right elsewhere, T, W, Shift+brackets and developer tools).
 * Ctrl+Tab and Ctrl+Shift+Tab always use Ctrl, even on Mac. Exclude Alt+Left/Right when typing and ignore composition events.
 */
export function browserKeyAction(event: KeyboardEvent, typing: boolean): BrowserKeyAction | null {
  if (composing(event)) return null;
  const key = event.key.toLowerCase();
  const platform = MAC_KEYS ? 'mac' : 'other';
  const command = MAC_KEYS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  // Match shared/preview-tab.ts entries directly by BrowserKeyAction name.
  for (const action of Object.keys(PREVIEW_BROWSER_KEYS) as PreviewBrowserKeyAction[]) {
    // Enable numbered tabs (Mac Ctrl+1–9, otherwise Ctrl+Alt+1–9) only in desktop and connected windows, never on web.
    if (action === 'select-tab' && isWebClient()) continue;
    for (const row of PREVIEW_BROWSER_KEYS[action] as readonly PreviewBrowserKey[]) {
      if (row.platform && row.platform !== platform) continue;
      if ((row.code ? row.code !== event.code : row.key.toLowerCase() !== key) || Boolean(row.shift) !== event.shiftKey) continue;
      const modOk = row.mod === 'primary' ? command && !event.altKey
        : row.mod === 'primary-alt' ? command && event.altKey
        : row.mod === 'ctrl' ? event.ctrlKey && !event.metaKey && !event.altKey
        // Exclude Ctrl+Alt character input (Windows AltGr), matching keyFromEvent in logic/keybindings.ts.
        : row.mod === 'ctrl-alt' ? event.ctrlKey && event.altKey && !event.metaKey && !event.getModifierState?.('AltGraph')
        : row.mod === 'none' ? !event.ctrlKey && !event.metaKey && !event.altKey
        : event.altKey && !event.ctrlKey && !event.metaKey && !typing;
      if (!modOk) continue;
      if (action === 'select-tab') return row.tab === undefined ? null : `select-tab:${row.tab}`;
      return action;
    }
  }
  return null;
}

/** Right-aligned platform shortcut label (Mac Cmd+R, elsewhere Ctrl+R) matching browserKeyAction. */
export type BrowserMenuKey = keyof typeof PREVIEW_BROWSER_MENU_KEYS;
export function browserMenuKey(name: BrowserMenuKey): string {
  const keys = PREVIEW_BROWSER_MENU_KEYS[name];
  return formatKey(MAC_KEYS ? keys.mac : keys.other, MAC_KEYS);
}

function setActive(value: boolean): void {
  // Page focus can activate the desktop panel without notifying the UI. Resend deactivation on every outside press even if unchanged. User clicks are infrequent.
  if (value === active && value) return;
  active = value;
  try { void Promise.resolve(lastBridge?.()?.setPanelActive?.(value)).catch(() => undefined); } catch { /* Notification failure only limits shortcut handling. */ }
}

/** Route app keys to the browser if the last press or focus was inside the panel. */
export function browserPanelActive(): boolean {
  return active && wired !== null;
}

function focusAddress(deps: BrowserShortcutDeps): void {
  deps.address.focus();
  deps.address.select();
}

/** Move one tab with wraparound. Do nothing with only one tab or no visible tab. */
function stepTab(deps: BrowserShortcutDeps, step: 1 | -1): void {
  const list = deps.tabs();
  const shown = deps.tab()?.id;
  const at = list.findIndex(tab => tab.id === shown);
  if (list.length < 2 || at < 0) return;
  const next = list[(at + step + list.length) % list.length];
  if (next) deps.select(next);
}

const isSelectTab = (action: BrowserKeyAction): action is BrowserSelectTabAction => action.startsWith('select-tab:');

/** Select position 1–8 or last in strip order including pinned tabs. Consume the key even if the requested position is absent. */
function selectTabAt(deps: BrowserShortcutDeps, number: PreviewBrowserTabNumber): void {
  const list = deps.tabs();
  const target = number === 'last' ? list[list.length - 1] : list[number - 1];
  if (target && target.id !== deps.tab()?.id) deps.select(target);
}

/** Return true if the browser handled the key so the caller consumes it. False preserves the key or app command. */
function perform(deps: BrowserShortcutDeps, action: BrowserKeyAction): boolean {
  if (isSelectTab(action)) {
    // Leave reserved web shortcuts alone for both remote image input and notifications.
    if (isWebClient()) return false;
    const picked = action.slice('select-tab:'.length);
    selectTabAt(deps, picked === 'last' ? 'last' : Number(picked) as PreviewBrowserTabNumber);
    return true;
  }
  switch (action) {
    case 'address': focusAddress(deps); return true;
    case 'new-tab': deps.newTab(); return true;
    case 'close-tab': {
      // Defer to app close when no tab is visible. Consume close on pinned tabs without closing anything.
      const tab = deps.tab();
      if (!tab) return false;
      if (!tab.pinned) deps.closeTab(tab);
      return true;
    }
    case 'next-tab': stepTab(deps, 1); return true;
    case 'previous-tab': stepTab(deps, -1); return true;
    case 'devtools': {
      // Remote developer tools would open on the host. Leave the key untouched on web and remote tabs so the user's browser can handle F12.
      const tab = deps.tab();
      if (!tab || !deps.canDevtools(tab)) return false;
      deps.devtools(tab);
      return true;
    }
    default: deps.act(action); return true;
  }
}

/** browser-relay-input.ts shares these shortcuts. Return true only if wired and handled. Remote input excludes developer tools. */
export function runBrowserKeyAction(action: BrowserKeyAction): boolean {
  return wired ? perform(wired, action) : false;
}

/** Map app commands to active panel actions. Menu accelerators deliver close, next and previous tab as commands even with panel focus. */
const COMMAND_ACTIONS: ReadonlyMap<string, BrowserKeyAction> = new Map<string, BrowserKeyAction>([
  ['focus-composer', 'address'], ['session-back', 'back'], ['session-forward', 'forward'],
  ['close-tab', 'close-tab'], ['next-tab', 'next-tab'], ['previous-tab', 'previous-tab'],
]);

/**
 * While active, redirect input focus to the address bar, Mac conversation navigation to tab history,
 * and close, next and previous tab to browser tabs. Return true on redirection or false for inactive or unhandled commands so the caller runs the app command.
 */
export function runBrowserCommand(id: string): boolean {
  if (!wired || !active) return false;
  const action = COMMAND_ACTIONS.get(id);
  return action ? perform(wired, action) : false;
}

/** Wire once on render. Cleanup removes all listeners and subscriptions. */
export function wireBrowserShortcuts(deps: BrowserShortcutDeps): () => void {
  const { root, doc, address } = deps;
  wired = deps;
  lastBridge = deps.bridge;
  const mainDoc = doc !== document ? document : null;
  // Activate on press or focus inside and deactivate on outside elements. Avoid focusout because page view presses bypass the DOM.
  const track = (event: Event): void => {
    // Avoid instanceof because detached document nodes belong to a different realm than the main window's Node.
    const target = event.target as Node | null;
    if (!target || typeof target.nodeType !== 'number' || target === doc) return;
    // The entire detached window counts as active, including the header and blank body. The root is just one pane.
    setActive(root.contains(target) || (mainDoc !== null && target.ownerDocument === doc));
  };
  // For a detached panel, main document presses and focus are outside (contains returns false across documents).
  doc.addEventListener('pointerdown', track, true);
  doc.addEventListener('focusin', track, true);
  mainDoc?.addEventListener('pointerdown', track, true);
  mainDoc?.addEventListener('focusin', track, true);
  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    // Leave confirmation dialog keys to the modal when listening across the detached document.
    if (mainDoc && (event.target as Element | null)?.closest?.('.modal-overlay')) return;
    const action = browserKeyAction(event, typingTarget(event.target));
    if (action && perform(deps, action)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // Address bar Escape ends editing (browser-panel.ts handles it first). Mark it handled to prevent panels/viewer.ts from closing the panel.
    if (event.key === 'Escape' && event.target === address && !composing(event)) {
      event.preventDefault();
      return;
    }
    // Escape stops loading outside text fields only. Inputs handle Escape themselves (address bar cancels composition, then suggestions, then editing).
    if (event.key === 'Escape' && !composing(event) && !typingTarget(event.target) && deps.stoppable()) {
      event.preventDefault();
      deps.act('stop');
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    // Reopen a closed tab (Cmd+Shift+T or Ctrl+Shift+T) only with focus inside the panel.
    if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === 't' && !composing(event)) {
      if (!deps.canReopen()) return;
      event.preventDefault();
      event.stopPropagation();
      deps.reopen();
      return;
    }
    // Intercept bookmark (Cmd+D or Ctrl+D) only when the star is visible. With page focus the main process sends onBookmarkShortcut.
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'd' && !composing(event) && deps.canBookmark()) {
      event.preventDefault();
      event.stopPropagation();
      deps.bookmark();
    }
  };
  // Listen across the detached document for tab keys even with header or body focus, but only on the panel root in the main window. Register before forwarding at the same document level.
  const keyScope: Node = mainDoc ? doc : root;
  keyScope.addEventListener('keydown', onKey as EventListener);
  // Forward detached document keydown to app shortcuts such as Cmd/Ctrl++ for zoom after panel onKey runs.
  const forwardWindowKey = (event: KeyboardEvent): void => { if (!event.defaultPrevented) windowKeyHandler?.(event); };
  if (mainDoc) doc.addEventListener('keydown', forwardWindowKey);
  // Honor desktop address bar focus requests (Cmd/Ctrl+L with page focus) only for the visible tab.
  const stopFocus = deps.bridge()?.onFocusAddress?.(tabId => { if (deps.tab()?.id === tabId) focusAddress(deps); });
  // Handle desktop new, close, next and previous tab notifications only for the visible tab. Restore panel activation since the page had focus.
  const stopTabKey = deps.bridge()?.onTabKey?.(event => { if (event.action !== 'show-tab' && deps.tab()?.id === event.tabId) {
    setActive(true);
    if (event.action === 'select-tab') { if (event.tab !== undefined) perform(deps, `select-tab:${event.tab}`); return; }
    perform(deps, event.action);
  } });
  return () => {
    doc.removeEventListener('pointerdown', track, true);
    doc.removeEventListener('focusin', track, true);
    mainDoc?.removeEventListener('pointerdown', track, true);
    mainDoc?.removeEventListener('focusin', track, true);
    if (mainDoc) doc.removeEventListener('keydown', forwardWindowKey);
    keyScope.removeEventListener('keydown', onKey as EventListener);
    stopFocus?.();
    stopTabKey?.();
    if (wired === deps) wired = null;
    // Let new wiring inherit activation during redraw. Deactivate if nothing reconnects in the same frame.
    queueMicrotask(() => { if (!wired) setActive(false); });
  };
}
