// Store pane map collapse state separately for conversation and project tabs
// in UI storage, using one value across projects. Persist history collapse too. Never persist expansion of active work cards.
// The sidebar.ts callback rerenders on changes. Context menus use the same setter.
import { hostScoped } from './storage-scope.js';

export type DockScope = 'chat' | 'project';

const CHAT_DOCK_COLLAPSED_KEY = hostScoped('lair-sidebar-chat-dock-collapsed');
const PROJECT_DOCK_COLLAPSED_KEY = hostScoped('lair-sidebar-project-dock-collapsed');
const HISTORY_COLLAPSED_KEY = hostScoped('lair-sidebar-history-collapsed');

function readFlag(key: string): boolean { try { return localStorage.getItem(key) === 'true'; } catch { return false; } }

let chatDockCollapsed = readFlag(CHAT_DOCK_COLLAPSED_KEY);
let projectDockCollapsed = readFlag(PROJECT_DOCK_COLLAPSED_KEY);
/** Collapse history by default only without a saved value. Preserve explicit 'false' as expanded. */
let historyCollapsed = (() => { try { return localStorage.getItem(HISTORY_COLLAPSED_KEY) !== 'false'; } catch { return true; } })();
let currentScope: () => DockScope = () => 'chat';
let workingExpanded = false;
let changed: (() => void) | null = null;

/** Register the current tab getter once at sidebar.ts initialization. Resolve on every read and write to stay current even while the closed sidebar skips rendering. */
export function bindDockScope(fn: () => DockScope): void { currentScope = fn; }

export function isDockCollapsed(): boolean { return currentScope() === 'chat' ? chatDockCollapsed : projectDockCollapsed; }

export function setDockCollapsed(value: boolean): void {
  if (value === isDockCollapsed()) return;
  const chat = currentScope() === 'chat';
  const key = chat ? CHAT_DOCK_COLLAPSED_KEY : PROJECT_DOCK_COLLAPSED_KEY;
  if (chat) chatDockCollapsed = value; else projectDockCollapsed = value;
  try { localStorage.setItem(key, String(value)); } catch { /* Persistence failure affects display only */ }
  changed?.();
}

export function isHistoryCollapsed(): boolean { return historyCollapsed; }

export function setHistoryCollapsed(value: boolean): void {
  if (value === historyCollapsed) return;
  historyCollapsed = value;
  try { localStorage.setItem(HISTORY_COLLAPSED_KEY, String(value)); } catch { /* Persistence failure affects display only */ }
  changed?.();
}

export function isWorkingExpanded(): boolean { return workingExpanded; }

export function setWorkingExpanded(value: boolean): void {
  if (value === workingExpanded) return;
  workingExpanded = value;
  changed?.();
}

/** Register a single collapse change callback once at sidebar.ts initialization. */
export function bindFoldChanged(fn: () => void): void { changed = fn; }
