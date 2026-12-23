// File library tab values, per-conversation choices, filter chips and breadcrumbs. No module state, global app, document listeners or timers. Callers supply text and callbacks.
import { node } from './util.js';

/** Canonical tab values for types and validation. file-tree-bridge.ts uses a type-only import. */
export const LIBRARY_TABS = ['favorites', 'session', 'workspace', 'all'] as const;
export type LibraryTab = typeof LIBRARY_TABS[number];
export const isLibraryTab = (value: unknown): value is LibraryTab => (LIBRARY_TABS as readonly unknown[]).includes(value);

// Per-conversation tab choices

/** Remember only manual selections per conversation. Evict least recently selected conversations first. */
const TAB_MEMORY_KEY = 'lair-next.fl-tab-by-chat';
const TAB_MEMORY_LIMIT = 200;

function tabMemory(): [string, LibraryTab][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TAB_MEMORY_KEY) || '[]');
    return Array.isArray(value) ? value.filter((entry): entry is [string, LibraryTab] => Array.isArray(entry) && typeof entry[0] === 'string' && isLibraryTab(entry[1])) : [];
  } catch {
    return [];
  }
}

export const rememberedTabOf = (sessionId: string): LibraryTab | undefined => tabMemory().find(entry => entry[0] === sessionId)?.[1];

export function rememberTabFor(sessionId: string, tab: LibraryTab): void {
  localStorage.setItem(TAB_MEMORY_KEY, JSON.stringify([...tabMemory().filter(entry => entry[0] !== sessionId), [sessionId, tab]].slice(-TAB_MEMORY_LIMIT)));
}

// Filter chip row

export interface ChipOption { value: string; label: string; title?: string }
export interface ChipRowOptions {
  label: string;
  value: string;
  options: ChipOption[];
  onChange: (value: string) => void;
}
export interface ChipRow {
  el: HTMLElement;
  /** Sync only the selected chip without invoking callbacks. */
  set(value: string): void;
}

/** Source filters for all, attachments, results and AI changes. Exactly one chip reports aria-pressed. */
export function chipRow(options: ChipRowOptions): ChipRow {
  const group = node('div', 'fl-chips');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', options.label);
  const buttons = new Map<string, HTMLButtonElement>();
  const paint = (value: string) => {
    for (const [key, button] of buttons) {
      const on = key === value;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
  };
  for (const option of options.options) {
    const button = node('button', 'fl-chip', option.label) as HTMLButtonElement;
    button.type = 'button';
    if (option.title) button.title = option.title;
    button.addEventListener('click', () => { paint(option.value); options.onChange(option.value); });
    buttons.set(option.value, button);
    group.append(button);
  }
  paint(options.value);
  return { el: group, set: paint };
}

// Breadcrumbs

export interface Crumb {
  label: string;
  /** Hover text such as the full path */
  title?: string;
  /** Click folder to filter or file to copy its full path. The root prefix is inert. */
  kind: 'folder' | 'file' | 'root';
  /** Click payload (folder path for folder, full path for file) */
  value?: string;
  /** Whether this tab allows clicks */
  action?: boolean;
}

export interface CrumbRow {
  el: HTMLElement;
  set(crumbs: readonly Crumb[]): void;
}

export interface CrumbRowOptions {
  label: string;
  onFolder(path: string): void;
  onFile(path: string): void;
}

/**
 * Dim earlier breadcrumb segments and give them larger shrink factors so overflow truncates them first with ellipses.
 * Leave the DOM untouched when content matches.
 */
export function crumbRow(options: CrumbRowOptions): CrumbRow {
  const el = node('div', 'fl-crumb-path');
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', options.label);
  let shown = '';
  return {
    el,
    set(crumbs) {
      const signature = crumbs.map(crumb => `${crumb.kind}\u0001${crumb.label}\u0001${crumb.value ?? ''}\u0001${crumb.action ? 1 : 0}`).join('\u0002');
      if (signature === shown) return;
      shown = signature;
      const parts: HTMLElement[] = [];
      crumbs.forEach((crumb, index) => {
        const last = index === crumbs.length - 1;
        if (index > 0) parts.push(node('span', 'fl-crumb-sep', '›'));
        const clickable = crumb.action === true && crumb.value !== undefined;
        const part = clickable ? node('button', 'fl-crumb is-action', crumb.label) as HTMLButtonElement : node('span', 'fl-crumb', crumb.label);
        if (part instanceof HTMLButtonElement) part.type = 'button';
        if (crumb.title) part.title = crumb.title;
        part.classList.toggle('is-muted', !last);
        // Later segments shrink less (factors 1, 2, 4 moving backward). The last shrinks last.
        part.style.flexShrink = String(2 ** Math.min(10, crumbs.length - 1 - index));
        if (clickable) {
          const value = crumb.value!;
          part.addEventListener('click', () => { if (crumb.kind === 'file') options.onFile(value); else options.onFolder(value); });
        }
        parts.push(part);
      });
      el.replaceChildren(...parts);
    },
  };
}

// Path splitting

export interface PathParts { sep: string; parts: string[]; absolute: boolean }

/** Split Windows paths with drive letters and backslashes and Unix paths into segments. */
export function splitPath(path: string): PathParts {
  const sep = path.includes('\\') && !path.startsWith('/') ? '\\' : '/';
  return { sep, parts: path.split(/[\\/]/).filter(Boolean), absolute: path.startsWith('/') };
}

/** Path through the first count segments. */
export function joinPrefix(info: PathParts, count: number): string {
  const body = info.parts.slice(0, count).join(info.sep);
  return info.absolute ? `${info.sep}${body}` : body;
}

/** Directory portion without the final filename, or an empty string if absent. */
export function folderOfPath(path: string): string {
  const info = splitPath(path);
  if (info.parts.length < 2 && !info.absolute) return '';
  return joinPrefix(info, info.parts.length - 1);
}
