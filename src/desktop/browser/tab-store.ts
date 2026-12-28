import { WireError, wire } from '../../shared/i18n/wire';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';
import type { PreviewConsoleEntry, PreviewTab } from '../../shared/preview-tab';
import { redactPasswordQuery } from './net-redact';
import { createActiveTabs, readActive } from './tab-active';

export { restoreOrder } from './tab-active';

// Manage preview tabs, ordering, pinning, persistence and closed tab history.
// Keep the roughly 100-field tab type generic. Only info is required here.
export const MAX_TABS_PER_PROJECT = 8;
export const MAX_TABS = 24;

export function countConsoleErrors(entries: readonly PreviewConsoleEntry[]): number {
  let count = 0;
  for (const entry of entries) if (entry.level !== 'warning') count++;
  return count;
}

const RECENT_LIMIT = 10;
const SAVE_MS = 500;
/** In-memory closed tab limit per project. */
const CLOSED_LIMIT = 10;

/** Project entry in preview-browser.json v1. tabs gives logical order, pins indexes pinned tabs and optional active indexes this window's last active user tab. */
export interface ProjectRecord { recent: string[]; tabs: string[]; pins?: number[]; active?: number }
/** User-closed tab with URL, pin, position and workspace. Fall back to the renderer's folder on reopen. */
export interface ClosedTab { url: string; pinned: boolean; index: number; folder?: string }
/** Limit reason translated into a user-facing error by the caller. */
export interface TabLimit { kind: 'projectTabLimit' | 'tabLimit'; max: number }

/**
 * Single app-wide preview-browser.json writer shared by per-window tab stores.
 * All windows update one in-memory table so stale copies cannot overwrite another window's records.
 */
export interface TabFile {
  /** Get or create the project record for this key. */
  record(key: string): ProjectRecord;
  /** Batch writes after a delay. */
  schedule(): void;
  /** Write immediately and report success. Log failures. */
  writeNow(): boolean;
  /** Flush and stop scheduling writes when the last consumer leaves. */
  dispose(): void;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
/** A missing list is empty. An entry that reading would filter out means the file is damaged. */
const isIntactList = (value: unknown, valid: (entry: unknown) => boolean): boolean => value === undefined || (Array.isArray(value) && value.every(valid));

export function createTabFile(deps: { filePath: string; log(message: string): void }): TabFile {
  const store = new Map<string, ProjectRecord>();
  let saveTimer: NodeJS.Timeout | null = null;
  let disposed = false;
  /** The existing file is unreadable or damaged. Never replace it during this run. */
  let broken = false;
  try {
    const stored = readStoredJson(deps.filePath);
    if (stored !== undefined) {
      const raw = stored as { version?: unknown; projects?: unknown } | null;
      const projects = raw?.projects;
      let intact = raw?.version === 1 && isObject(projects);
      for (const [key, value] of Object.entries(isObject(projects) ? projects : {})) {
        const saved: Record<string, unknown> = isObject(value) ? value : {};
        if (!isObject(value) || !isIntactList(saved.recent, isText) || !isIntactList(saved.tabs, isText) || !isIntactList(saved.pins, isIndex)) intact = false;
        const list = (item: unknown) => Array.isArray(item) ? item.filter(isText) : [];
        const item: ProjectRecord = { recent: list(saved.recent).slice(0, RECENT_LIMIT), tabs: list(saved.tabs) };
        if (Array.isArray(saved.pins)) item.pins = saved.pins.filter(isIndex);
        const active = readActive(saved.active);
        if (active !== undefined) item.active = active;
        store.set(key, item);
      }
      if (!intact) {
        broken = true;
        deps.log(new StoredFileUnreadableError(deps.filePath).message);
      }
    }
  } catch (error) {
    broken = true;
    deps.log(`미리보기 브라우저 저장 파일을 읽지 못해 원본을 지키려고 저장하지 않아 · ${(error as Error)?.message ?? error}`);
  }
  function writeNow(): boolean {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (broken) return false;
    try {
      mkdirSync(dirname(deps.filePath), { recursive: true, mode: 0o700 });
      const projects: Record<string, ProjectRecord> = {};
      for (const [key, value] of store) projects[key] = value;
      const temporary = `${deps.filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, projects }), { mode: 0o600 });
      renameSync(temporary, deps.filePath);
      return true;
    } catch (error) {
      deps.log(`미리보기 브라우저 저장 실패 · ${(error as Error)?.message ?? error}`);
      return false;
    }
  }
  return {
    record(key) {
      let item = store.get(key);
      if (!item) { item = { recent: [], tabs: [] }; store.set(key, item); }
      return item;
    },
    schedule() { if (!saveTimer && !disposed) saveTimer = setTimeout(writeNow, SAVE_MS); },
    writeNow,
    dispose() {
      if (disposed) return;
      writeNow();
      disposed = true;
    },
  };
}

export interface TabStoreDeps<T> {
  /** File writer shared by all windows. */
  file: TabFile;
  /** One-based window ordinal. Window 1 keeps the original key. Later windows append their ordinal to isolate records. */
  slot: number;
  /** Storage key including the host ID for guest windows. */
  scopeKey(projectKey: string): string;
  isWebUrl(url: string): boolean;
  /** Leave saved tabs untouched during partition switches. */
  isSwitching(): boolean;
  log(message: string): void;
  /** Tabs with their own small window are neither listed nor saved. */
  hidden(tab: T): boolean;
  /** Schedule a full snapshot of one changed tab in the 100 ms notification batch. */
  notify(tab: T): void;
}

export function createTabStore<T extends { info: PreviewTab; closed: boolean }>(deps: TabStoreDeps<T>) {
  const notify = deps.notify;
  const tabs = new Map<string, T>();
  const closedByScope = new Map<string, ClosedTab[]>();
  /** Scopes whose saved tabs have already been restored. */
  const restored = new Set<string>();
  /** Retain URLs that failed to restore for the next attempt. */
  const unrestored = new Map<string, string[]>();
  let disposed = false;

  /** Window-specific key. Window 1 keeps the legacy key to restore existing records. */
  const recordKey = (projectKey: string): string => deps.slot > 1 ? `${deps.scopeKey(projectKey)}\n#window${deps.slot}` : deps.scopeKey(projectKey);
  const record = (projectKey: string): ProjectRecord => deps.file.record(recordKey(projectKey));
  const writeNow = (): boolean => deps.file.writeNow();
  const scheduleSave = (): void => { if (!disposed) deps.file.schedule(); };

  /** Project tabs in logical order, pinned first. */
  const list = (projectKey: string): T[] => {
    const found: T[] = [];
    for (const tab of tabs.values()) if (tab.info.projectKey === projectKey && !deps.hidden(tab)) found.push(tab);
    return found.sort((a, b) => (a.info.order ?? 0) - (b.info.order ?? 0));
  };
  /** Renumber positions in order. Notify only changed tabs and always notify the force tab. */
  function place(ordered: T[], force?: T): void {
    ordered.forEach((tab, index) => {
      const same = tab.info.order === index;
      tab.info.order = index;
      if (!disposed && !tab.closed && (!same || tab === force)) notify(tab);
    });
  }

  /** Persist user tab URLs, order and pins. Leave unrestored projects untouched. */
  function saveTabs(projectKey: string): void {
    // Cleanup during disposal after window departure must preserve shared records.
    if (disposed || deps.isSwitching() || !restored.has(deps.scopeKey(projectKey))) return;
    const item = record(projectKey);
    const owned = list(projectKey).filter(tab => !tab.info.ownerSessionId && deps.isWebUrl(tab.info.url));
    const next = owned.map(tab => redactPasswordQuery(tab.info.url));
    const pins = owned.flatMap((tab, index) => tab.info.pinned ? [index] : []);
    const active = activeTabs.indexIn(projectKey, owned);
    const left = unrestored.get(deps.scopeKey(projectKey));
    if (left) next.push(...left.filter(url => !next.includes(url)));
    // Skip unchanged saves to avoid synchronous writes on every agent tab navigation.
    const same = next.length === item.tabs.length && next.every((url, index) => url === item.tabs[index])
      && pins.length === (item.pins?.length ?? 0) && pins.every((pin, index) => pin === item.pins![index]) && active === item.active;
    if (same) return;
    item.tabs = next;
    if (pins.length) item.pins = pins; else delete item.pins;
    if (active !== undefined) item.active = active; else delete item.active;
    scheduleSave();
  }
  /** Last active tab per window. Resolve move and setPinned lazily from store below. */
  const activeTabs = createActiveTabs<T>({
    list, notify, save: saveTabs,
    move: (tab, toIndex) => store.move(tab, toIndex),
    setPinned: (tab, on) => store.setPinned(tab, on),
  });
  function rememberRecent(projectKey: string, url: string): void {
    if (disposed || !deps.isWebUrl(url)) return;
    const item = record(projectKey);
    const saved = redactPasswordQuery(url);
    item.recent = [saved, ...item.recent.filter(value => value !== saved)].slice(0, RECENT_LIMIT);
    scheduleSave();
  }

  const store = {
    /** After history clearing, remove recent URLs rejected by keep. Save immediately and report success. */
    pruneRecent(projectKey: string, keep: (url: string) => boolean): boolean {
      const item = record(projectKey);
      item.recent = item.recent.filter(keep);
      return writeNow();
    },
    /** Tabs in opening order. Treat as read-only and mutate via add and remove. */
    tabs: tabs as ReadonlyMap<string, T>,
    restored,
    unrestored,
    record,
    writeNow,
    saveTabs,
    /** tab-active.ts handles visible tab tracking (show), individual reopenings and restoration completion (restore). */
    shown: activeTabs.shown,
    reopened: activeTabs.reopened,
    restoreDone: activeTabs.restoreDone,
    rememberRecent,
    list,
    find(tabId: string): T {
      const tab = tabs.get(tabId);
      if (!tab) throw new WireError(wire('wireExtra.browser.staleTarget'), undefined, 'stale');
      return tab;
    },
    /** Append new tabs at the end of the project's unpinned section. */
    add(tab: T): void {
      tab.info.order = list(tab.info.projectKey).length;
      tabs.set(tab.info.id, tab);
    },
    remove(tab: T): void {
      if (!tabs.delete(tab.info.id)) return;
      place(list(tab.info.projectKey));
    },
    /** Check limits. Exclude agent tabs from the project limit while restoring. */
    limit(projectKey: string, restoring: boolean): TabLimit | null {
      let inProject = 0;
      for (const tab of tabs.values()) if (tab.info.projectKey === projectKey && !(restoring && tab.info.ownerSessionId)) inProject++;
      if (inProject >= MAX_TABS_PER_PROJECT) return { kind: 'projectTabLimit', max: MAX_TABS_PER_PROJECT };
      if (tabs.size >= MAX_TABS) return { kind: 'tabLimit', max: MAX_TABS };
      return null;
    },
    /** Pin to the end of the pinned section or unpin to the start of the unpinned section. */
    setPinned(tab: T, on: boolean): void {
      if (Boolean(tab.info.pinned) === on) return;
      const others = list(tab.info.projectKey).filter(other => other !== tab);
      const boundary = others.filter(other => other.info.pinned).length;
      if (on) tab.info.pinned = true; else delete tab.info.pinned;
      others.splice(boundary, 0, tab);
      place(others, tab);
      if (!tab.info.ownerSessionId) saveTabs(tab.info.projectKey);
    },
    /** Move within the project, clamping to the pin boundary. */
    move(tab: T, toIndex: number): void {
      const others = list(tab.info.projectKey).filter(other => other !== tab);
      const boundary = others.filter(other => other.info.pinned).length;
      const wanted = Math.trunc(toIndex);
      const index = tab.info.pinned ? Math.min(Math.max(wanted, 0), boundary) : Math.min(Math.max(wanted, boundary), others.length);
      others.splice(index, 0, tab);
      place(others);
      if (!tab.info.ownerSessionId) saveTabs(tab.info.projectKey);
    },
    /** Remember the last 10 user-closed tabs per project scope in memory. Call before closing to retain position. */
    rememberClosed(tab: T, url: string): void {
      const scope = deps.scopeKey(tab.info.projectKey);
      const closed = closedByScope.get(scope) ?? [];
      closed.unshift({ url, pinned: Boolean(tab.info.pinned), index: tab.info.order ?? 0, folder: tab.info.folder });
      closed.length = Math.min(closed.length, CLOSED_LIMIT);
      closedByScope.set(scope, closed);
    },
    /** Pop the most recently closed tab. Restore via returnClosed if reopening fails. */
    takeClosed(projectKey: string): ClosedTab | undefined { return closedByScope.get(deps.scopeKey(projectKey))?.shift(); },
    returnClosed(projectKey: string, entry: ClosedTab): void {
      const scope = deps.scopeKey(projectKey);
      const closed = closedByScope.get(scope) ?? [];
      closed.unshift(entry);
      closedByScope.set(scope, closed.slice(0, CLOSED_LIMIT));
    },
    /** Stop scheduling saves for this window. Shared TabFile flushes when the last consumer leaves. */
    dispose(): void { disposed = true; },
  };
  return store;
}

export type TabStore<T extends { info: PreviewTab; closed: boolean }> = ReturnType<typeof createTabStore<T>>;
