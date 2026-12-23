// Shared wiring for seven right panels. Manage resize handles, close shortcuts, composition Esc, focus return and pressed states
// in one table. Call existing public panel APIs and leave individual open, close and render implementations intact.
import { t as shellText } from '../shared/i18n/shell.js';
import { boardPanelOpen, closeBoardPanel } from './board-panel.js';
import { closeNotepadPanel, notepadPanelOpen } from './notepad-panel.js';
import { closePanels, setPanel } from './panels.js';
import { wireRightSplitResize } from './right-split.js';
import { closeSchedulePanel, scheduleBack, schedulePanelOpen } from './schedule-panel.js';
import { app, focusedPane } from './state.js';

export interface RightPanel {
  key: 'file' | 'browser' | 'library' | 'materials' | 'schedule' | 'notepad' | 'board';
  /** Panel element ID. Library and work materials may be absent until first open. */
  id: string;
  /** Check close eligibility using only module variables and app.panel without reading layout or styles. */
  isOpen(): boolean;
  /** Existing panel close function. */
  close(): void;
  /** Return true after stepping back within details or a form, false if unavailable. Only Esc calls this. Command-W skips it. */
  back?(): boolean;
  /** Header button pressed state defaults to isOpen. Library and work materials stay pressed even when covered. */
  pressed?(): boolean;
  /** Header opener ID for pressed state and focus return. */
  button?: string;
  /** File preview manages focus via preview.opener and skips shared restoration. */
  ownFocus?: true;
  /** Buttons already managing aria-pressed via git-panel.ts for browser or pane header for work materials. */
  ownPressed?: true;
}

/** Close priority order. One entry adds resizing, shortcuts, focus and pressed state for a new panel. */
const PANELS: readonly RightPanel[] = [
  { key: 'file', id: 'file-panel', isOpen: () => app.panel === 'file', close: () => closePanels(), ownFocus: true },
  { key: 'browser', id: 'browser-panel', isOpen: () => app.panel === 'browser', close: () => setPanel(null), button: 'browser-btn', ownPressed: true },
  {
    key: 'library', id: 'file-library-panel', isOpen: () => app.panel === 'library', close: () => setPanel(null),
    pressed: () => app.panel === 'library' || app.libraryOpen, button: 'file-btn',
  },
  {
    key: 'materials', id: 'work-materials-panel', isOpen: () => app.panel === 'materials', close: () => setPanel(null),
    pressed: () => app.panel === 'materials' || app.materialsOpen, ownPressed: true,
  },
  // Resolve functions at call time because panel modules import each other.
  { key: 'schedule', id: 'schedule-panel', isOpen: () => schedulePanelOpen(), close: () => closeSchedulePanel(), back: () => scheduleBack(), button: 'schedule-btn' },
  { key: 'notepad', id: 'notepad-panel', isOpen: () => notepadPanelOpen(), close: () => closeNotepadPanel(), button: 'notepad-btn' },
  { key: 'board', id: 'board-panel', isOpen: () => boardPanelOpen(), close: () => closeBoardPanel(), button: 'board-btn' },
];

interface Slot {
  panel: HTMLElement | null;
  button: HTMLElement | null;
  /** Last written or initially read aria-pressed value. */
  written: string | null;
  was: boolean;
  /** Weakly reference the opener to avoid retaining elements detached by pane closure. */
  opener: WeakRef<HTMLElement> | null;
  /** Pane and chat at opening. Switching chats in the same pane counts as a change. */
  openerView: string;
}
const slots: Slot[] = PANELS.map(() => ({ panel: null, button: null, written: null, was: false, opener: null, openerView: '' }));
const wiredPanels = new WeakSet<HTMLElement>();

/** First open right panel because only one opens at a time. */
export function frontRightPanel(): RightPanel | null {
  for (const panel of PANELS) if (panel.isOpen()) return panel;
  return null;
}

/** Close the open panel and return true, or false if absent. Only Esc sets viaEscape to try back from details or forms first. */
export function closeFrontRightPanel(viaEscape = false): boolean {
  const front = frontRightPanel();
  if (!front) return false;
  if (viaEscape && front.back?.()) return true;
  front.close();
  return true;
}

/** Detect Korean composition. Esc only cancels composition and leaves panels and editing active. */
export function composingKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

// Capture the opener immediately before opening because rendering can move focus before it ends.
let pending: { element: HTMLElement; view: string } | null = null;

/** Current pane and its chat. */
function viewKey(): string {
  const pane = focusedPane();
  return `${pane.id}:${pane.terminal?.sessionId ?? (pane.showingNew ? '' : pane.sessionId ?? '')}`;
}

/** Call before changing state on panel open to remember focus outside right panels. */
export function noteOpener(): void {
  const active = document.activeElement;
  pending = active instanceof HTMLElement && active !== document.body && !active.closest('.right-split-panel')
    ? { element: active, view: viewKey() }
    : null;
}

const usable = (target: HTMLElement | null): target is HTMLElement =>
  target !== null && target.isConnected && !target.closest('[hidden], .hidden, .fl-stashed, .wm-stashed');

function panelOf(index: number): HTMLElement | null {
  const slot = slots[index];
  if (!slot.panel || !slot.panel.isConnected) slot.panel = document.getElementById(PANELS[index].id);
  return slot.panel;
}

function buttonOf(index: number): HTMLElement | null {
  const id = PANELS[index].button;
  if (!id) return null;
  const slot = slots[index];
  if (!slot.button || !slot.button.isConnected) {
    slot.button = document.getElementById(id);
    slot.written = slot.button?.getAttribute('aria-pressed') ?? null;
  }
  return slot.button;
}

/** Ensure a resize handle and wire it once, reusing existing HTML or template handles. */
function wireHandle(panel: HTMLElement) {
  let handle = panel.querySelector<HTMLElement>(':scope > .resize-handle');
  if (!handle) {
    handle = document.createElement('div');
    handle.className = 'resize-handle ux-resize-handle';
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', shellText('shell.resizeHandle.title'));
    panel.prepend(handle);
  }
  wireRightSplitResize(handle, panel);
  wiredPanels.add(panel);
}

function restoreFocus(index: number) {
  const slot = slots[index];
  const active = document.activeElement;
  // Respect focus already moved by user clicks elsewhere.
  if (active && active !== document.body && !(slot.panel && slot.panel.contains(active))) return;
  if (slot.openerView !== viewKey()) return;
  const options: FocusOptions = { preventScroll: true };
  const opener = slot.opener?.deref() ?? null;
  if (usable(opener)) {
    opener.focus(options);
    if (document.activeElement === opener) return;
  }
  const button = buttonOf(index);
  if (usable(button)) {
    button.focus(options);
    if (document.activeElement === button) return;
  }
  // Hidden openers (display:none) cannot take focus. Try command search then composer, checking actual focus each time.
  const palette = document.getElementById('palette-btn');
  if (palette) {
    palette.focus(options);
    if (document.activeElement === palette) return;
  }
  document.getElementById('prompt-input')?.focus(options);
}

const now: boolean[] = PANELS.map(() => false);

/** Call once after render(). Iterate seven panels comparing booleans. Use activeElement, contains and closest only on transitions. */
export function syncRightPanels(): void {
  let opened = false;
  for (let i = 0; i < PANELS.length; i += 1) {
    const def = PANELS[i];
    const slot = slots[i];
    const panel = panelOf(i);
    if (panel && !wiredPanels.has(panel)) wireHandle(panel);
    const pressed = def.pressed ? def.pressed() : def.isOpen();
    now[i] = pressed;
    if (def.button && !def.ownPressed) {
      const button = buttonOf(i);
      const value = pressed ? 'true' : 'false';
      if (button && slot.written !== value) { button.setAttribute('aria-pressed', value); slot.written = value; }
    }
    if (pressed && !slot.was) opened = true;
  }
  for (let i = 0; i < PANELS.length; i += 1) {
    const slot = slots[i];
    const pressed = now[i];
    if (pressed === slot.was) continue;
    slot.was = pressed;
    if (PANELS[i].ownFocus) continue;
    if (pressed) {
      const active = document.activeElement;
      const element = pending?.element ?? (active instanceof HTMLElement && active !== document.body && !active.closest('.right-split-panel') ? active : null);
      slot.opener = element ? new WeakRef(element) : null;
      slot.openerView = pending?.view ?? viewKey();
    } else {
      // Give focus to any newly opened replacement panel.
      if (!opened) restoreFocus(i);
      slot.opener = null;
    }
  }
  pending = null;
}
