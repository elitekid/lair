// Pane shortcuts handle directional focus, swapping, maximizing, previous and numbered panes, and a leader mode that waits for one key.
// Use existing state.ts and panes.ts functions (focusPane, swapPanes, setPaneSolo, toggleSoloPane) for all state changes. Handle only direction and leader input here.
// Use visible pane getBoundingClientRect values except in solo mode, where hidden panes lack rectangles. Derive normalized rectangles from app.tree ratios there.
// Attach window keydown and pointerdown capture handlers plus blur and pagehide only while waiting. On completion or cancellation cancelLeader removes all handlers and hides hints.
// Build the hint bar lazily once and toggle visibility thereafter, rebuilding for language changes.
import { t } from '../shared/i18n/keyboard.js';
import { concreteKey, isModifierOnlyKey, keyFromEvent } from '../logic/keybindings.js';
import { keysOf, leaderSetCommandAt } from './keybindings.js';
import { MAC_KEYS } from './mac-keys.js';
import { MODALS, toast } from './modals.js';
import type { TreeNode } from '../logic/pane-layout-tree.js';
import { app, focusedPane, focusPane, isSplit, peekPane, swapPanes, paneVisible, type Pane } from './state.js';
import { node } from './util.js';
import { leaderRows } from './pane-leader-rows.js';
import type { ScreenCommandId } from '../shared/commands.js';

export type PaneDir = 'left' | 'right' | 'up' | 'down';

// Direction calculation

export interface PaneBox { id: string; left: number; top: number; right: number; bottom: number }
/** Gap and rounding tolerance in pixels or 0.4% of the normalized rectangle. */
const EDGE_TOLERANCE = 4;
const TIE = 2;

/**
 * Pure lookup of the nearest pane in the given direction from the source. Require a center in that direction and no inward edge overlap.
 * Prefer perpendicular overlap, then shorter distance, breaking ties by perpendicular center proximity.
 */
export function nearestPane(boxes: readonly PaneBox[], fromId: string, dir: PaneDir, tolerance = EDGE_TOLERANCE): string | null {
  const from = boxes.find(box => box.id === fromId);
  if (!from) return null;
  const horizontal = dir === 'left' || dir === 'right';
  const forward = dir === 'right' || dir === 'down' ? 1 : -1;
  const along = (box: PaneBox) => (horizontal ? box.left + box.right : box.top + box.bottom) / 2;
  const across = (box: PaneBox) => (horizontal ? box.top + box.bottom : box.left + box.right) / 2;
  let best: { id: string; overlap: boolean; gap: number; offset: number } | null = null;
  for (const box of boxes) {
    if (box.id === from.id || forward * (along(box) - along(from)) <= 0) continue;
    const gap = horizontal ? (forward > 0 ? box.left - from.right : from.left - box.right) : (forward > 0 ? box.top - from.bottom : from.top - box.bottom);
    if (gap < -tolerance) continue;
    const overlap = (horizontal ? Math.min(box.bottom, from.bottom) - Math.max(box.top, from.top) : Math.min(box.right, from.right) - Math.max(box.left, from.left)) > 0;
    const candidate = { id: box.id, overlap, gap: Math.max(0, gap), offset: Math.abs(across(box) - across(from)) };
    if (!best) { best = candidate; continue; }
    if (candidate.overlap !== best.overlap) { if (candidate.overlap) best = candidate; continue; }
    if (Math.abs(candidate.gap - best.gap) > tolerance / TIE) { if (candidate.gap < best.gap) best = candidate; continue; }
    if (candidate.offset < best.offset) best = candidate;
  }
  return best?.id ?? null;
}

const UNIT = 1000;

/** Normalize layout tree ratios to 0–1000 rectangles ignoring pane gaps and minimum width corrections. */
export function treeBoxes(tree: TreeNode, box: Omit<PaneBox, 'id'> = { left: 0, top: 0, right: UNIT, bottom: UNIT }): PaneBox[] {
  if (tree.type === 'leaf') return [{ id: tree.paneId, ...box }];
  if (tree.dir === 'h') {
    const mid = box.left + (box.right - box.left) * tree.sizeA;
    return [...treeBoxes(tree.a, { ...box, right: mid }), ...treeBoxes(tree.b, { ...box, left: mid })];
  }
  const mid = box.top + (box.bottom - box.top) * tree.sizeA;
  return [...treeBoxes(tree.a, { ...box, bottom: mid }), ...treeBoxes(tree.b, { ...box, top: mid })];
}

/** Check solo mode including narrow screens, matching displayTree in panes.ts. */
export const soloOn = (): boolean => Boolean(app.soloId);

function visibleBoxes(): PaneBox[] {
  const found: PaneBox[] = [];
  for (const pane of app.panes) {
    const host = pane.host;
    if (!host?.isConnected || !paneVisible(pane)) continue;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    found.push({ id: pane.id, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
  }
  return found;
}

/** Measure positions once for all four directions in the palette. */
export function paneNeighbors() {
  const solo = soloOn();
  const boxes = solo ? (app.tree ? treeBoxes(app.tree) : []) : visibleBoxes();
  return (dir: PaneDir) => nearestPane(boxes, app.focusedId, dir, solo ? 1 : EDGE_TOLERANCE);
}

function neighborOf(dir: PaneDir): Pane | null {
  if (app.panes.length < 2) return null;
  const id = paneNeighbors()(dir);
  return id ? app.panes.find(pane => pane.id === id) ?? null : null;
}

// Moving and swapping panes

/** Focus the target pane, keeping it maximized in solo mode, then send keyboard focus to its input. */
function goToPane(pane: Pane): void {
  if (soloOn()) ops?.setPaneSolo(pane, true);
  else focusPane(pane);
  // Focus the input or terminal after panes rerender on the next frame.
  requestAnimationFrame(() => ops?.focusCurrentPane());
}

export function focusDirection(dir: PaneDir): boolean {
  const pane = neighborOf(dir);
  if (!pane) return false;
  goToPane(pane);
  return true;
}

/** Swap with a neighbor outside solo mode. Focus follows the moved conversation as in drag and drop. */
export function swapDirection(dir: PaneDir): boolean {
  if (soloOn()) { toast(t('keyboard.leader.soloSwap'), 3000); return false; }
  const pane = neighborOf(dir);
  if (!pane) return false;
  swapPanes(app.focusedId, pane.id);
  requestAnimationFrame(() => ops?.focusCurrentPane());
  return true;
}

/** Toggle the focused pane's maximized state as on title double-click. */
export function zoomFocusedPane(): boolean {
  return ops?.toggleSoloPane(focusedPane()) ?? false;
}

/** Return to the previously focused pane unless gone or already current. */
export function focusLastPane(): boolean {
  const pane = app.previousFocusedId ? app.panes.find(other => other.id === app.previousFocusedId) : undefined;
  if (!pane || pane.id === app.focusedId) return false;
  goToPane(pane);
  return true;
}

/** Go to pane n in one-based reading order, top to bottom and left to right within rows. Use layout ratios in solo mode. */
export function focusNthPane(n: number): boolean {
  const boxes = soloOn() && app.tree ? treeBoxes(app.tree) : visibleBoxes();
  const ordered = [...boxes].sort((a, b) => (Math.abs(a.top - b.top) > 1 ? a.top - b.top : a.left - b.left));
  const id = ordered[n - 1]?.id;
  const pane = id ? app.panes.find(other => other.id === id) : undefined;
  if (!pane) return false;
  if (pane.id !== app.focusedId) goToPane(pane);
  return true;
}

/** During a peek, app.focusedId points to the underlying layout pane. */
export const hasLayoutFocus = (): boolean => !peekPane;
export const hasSplitFocus = (): boolean => hasLayoutFocus() && isSplit();

// Pane leader

/** app.ts supplies pane functions at startup to avoid a command registry cycle through panes.ts. */
export interface PaneOps { focusCurrentPane(): void; setPaneSolo(pane: Pane, on: boolean): unknown; toggleSoloPane(pane: Pane): boolean }
let ops: PaneOps | null = null;
export function wirePaneKeys(next: PaneOps): void { ops = next; }

let leaderOn = false;
/** startLeader receives the command runner for the next key to avoid importing the registry back. */
let runCommand: (id: ScreenCommandId) => void = () => undefined;
let hint: HTMLElement | null = null;
let hintSignature = '';

export const leaderActive = (): boolean => leaderOn;

function buildHint(rows: ReturnType<typeof leaderRows>): HTMLElement {
  const bar = node('div', 'pane-leader-hint');
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-label', t('keyboard.leader.hintAria'));
  bar.append(node('span', 'pane-leader-name', t('keyboard.leader.name')));
  for (const row of rows) {
    const item = node('span', 'pane-leader-item');
    row.keys.forEach(key => item.append(node('kbd', 'bd-sc-key', key)));
    item.append(node('span', 'pane-leader-label', row.label));
    bar.append(item);
  }
  return bar;
}

function showHint(): void {
  // Rebuild hints on language, set leader key or peek state changes.
  const rows = leaderRows(hasLayoutFocus());
  const signature = `${t('keyboard.leader.name')}|${rows.map(row => row.keys.join(',')).join(';')}`;
  if (!hint || hintSignature !== signature) {
    hint?.remove();
    hint = buildHint(rows);
    hintSignature = signature;
    document.body.append(hint);
  }
  hint.hidden = false;
}

const DIR_BY_CODE: Readonly<Record<string, PaneDir>> = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', KeyH: 'left', KeyL: 'right', KeyK: 'up', KeyJ: 'down',
};
const NTH_BY_LETTER: Readonly<Record<string, number>> = { KeyA: 10, KeyB: 11, KeyC: 12, KeyD: 13, KeyE: 14, KeyF: 15, KeyG: 16 };

function isLeaderKey(event: KeyboardEvent): boolean {
  const pressed = keyFromEvent({
    key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
    altGraph: event.getModifierState?.('AltGraph') ?? false,
  }, MAC_KEYS);
  return Boolean(pressed) && keysOf('pane-leader').some(key => concreteKey(key, MAC_KEYS) === pressed!.concrete);
}

/** Action for the key following the leader. Unknown keys cancel with an empty action instead of null. */
function leaderAction(event: KeyboardEvent): () => void {
  // Check repeated leader presses before modifiers since the leader itself uses modifiers.
  if (isLeaderKey(event)) return () => { focusLastPane(); };
  // Otherwise allow only unmodified keys or Shift. Cancel on Ctrl, Meta or Alt.
  if (event.ctrlKey || event.metaKey || event.altKey) return () => undefined;
  const code = event.code;
  const dir = DIR_BY_CODE[code];
  if (dir) return () => {
    if (!hasSplitFocus()) return;
    if (event.shiftKey) swapDirection(dir);
    else focusDirection(dir);
  };
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(code);
  if (digit) return () => { focusNthPane(Number(digit[1])); };
  const letterNth = NTH_BY_LETTER[code];
  if (letterNth) return () => { focusNthPane(letterNth); };
  // Semicolon returns to the previous pane. Repeated leader presses are handled above.
  if (code === 'Semicolon') return () => { focusLastPane(); };
  if (code === 'KeyZ') return () => { if (hasSplitFocus()) zoomFocusedPane(); };
  if (code === 'KeyX') return () => runCommand('close-pane');
  if (code === 'KeyS') return () => runCommand(event.shiftKey ? 'split-down' : 'split');
  if (code === 'Equal') return () => runCommand('equalize-panes');
  // Pane set defaults are W for overview, ] next, [ previous, Tab last and T new. Honor remaps and skip commands failing registry visibility conditions.
  const setCommand = leaderSetCommandAt(code, event.shiftKey);
  if (setCommand) return () => runCommand(setCommand);
  if (code === 'Slash') return () => runCommand('keyboard-cheatsheet');
  return () => undefined;
}

function onLeaderKey(event: KeyboardEvent): void {
  // Cancel the leader without consuming the key if a modal appears while waiting.
  // Include the command palette dialog.
  if (document.querySelector(`${MODALS}, dialog[open]`)) { cancelLeader(); return; }
  // Wait through lone modifiers so Shift before Shift+Arrow does not cancel.
  if (isModifierOnlyKey(event.key)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  // Swallow auto-repeat from holding the initiating leader key.
  if (event.repeat) return;
  const act = event.key === 'Escape' ? () => undefined : leaderAction(event);
  cancelLeader();
  act();
}

/** End leader mode by removing all handlers and hiding hints. Do nothing when inactive. */
export function cancelLeader(): void {
  if (!leaderOn) return;
  leaderOn = false;
  window.removeEventListener('keydown', onLeaderKey, true);
  window.removeEventListener('pointerdown', cancelLeader, true);
  window.removeEventListener('blur', cancelLeader);
  window.removeEventListener('pagehide', cancelLeader);
  if (hint) hint.hidden = true;
}

/** Start waiting even with one pane so S can perform the first split. keybindings.ts already filters composition and repeats. */
export function startLeader(run: (id: ScreenCommandId) => void): void {
  if (leaderOn) return;
  runCommand = run;
  leaderOn = true;
  showHint();
  window.addEventListener('keydown', onLeaderKey, true);
  window.addEventListener('pointerdown', cancelLeader, true);
  window.addEventListener('blur', cancelLeader);
  window.addEventListener('pagehide', cancelLeader);
}
