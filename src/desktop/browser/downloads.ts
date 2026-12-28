import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DownloadItem } from 'electron';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';
import { PREVIEW_DOWNLOAD_STATES, type PreviewDownloadAction, type PreviewDownloadControlResult, type PreviewDownloadEntry, type PreviewDownloadsChange, type PreviewDownloadState } from '../../shared/preview-tab';

/**
 * Manual download history.
 * Update each entry directly from DownloadItem events independently of the last status line below the tab.
 * Resolve paths only from this module's table using IDs from the UI. Save the small list in one synchronous atomic write.
 */

const VERSION = 1;
const SAVE_MS = 250;
const SCOPE_LIMIT = 100;
const TOTAL_LIMIT = 2000;
/** Omit longer URLs entirely because truncation could point to another page. */
const URL_LIMIT = 8192;

export interface DownloadListDeps {
  filePath: string;
  log(line: string): void;
  /** Notify the UI of list changes. */
  send(change: PreviewDownloadsChange): void;
  /** Reveal the completed file in its folder. */
  showItem(path: string): void;
  /** Minimum interval for byte-only updates. */
  progressMs: number;
  now?(): number;
}

export interface DownloadBeginInfo { name: string; path: string; url: string; tabId: string; sessionId?: string }

export interface DownloadList {
  /** Call onState on status, paused or canResume changes, excluding byte-only updates. */
  begin(scope: string, projectKey: string, item: DownloadItem, info: DownloadBeginInfo, onState?: (entry: PreviewDownloadEntry) => void): void;
  /** Check completed files for existence only when check is true on sheet opening. */
  list(scope: string, check: boolean): Promise<PreviewDownloadEntry[]>;
  control(scope: string, id: string, action: PreviewDownloadAction): Promise<PreviewDownloadControlResult>;
  /** Resolve an exact in-scope done ID without disk access. Return null for incomplete entries or missing paths. */
  file(scope: string, id: string): { path: string; name: string } | null;
  dispose(): void;
}

interface ScopeRecord { projectKey: string; entries: PreviewDownloadEntry[] }
interface LiveRecord {
  scope: string; entry: PreviewDownloadEntry; item: DownloadItem; lastSentAt: number;
  onState?: (entry: PreviewDownloadEntry) => void;
  /** Detach only handlers registered by this module. */
  updated?: () => void;
  done?: (event: unknown, state: string) => void;
}

const isState = (value: unknown): value is PreviewDownloadState => typeof value === 'string' && (PREVIEW_DOWNLOAD_STATES as readonly string[]).includes(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** URL origin or empty text for unreadable or opaque origins. */
function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin;
  } catch { return ''; }
}

/** Restore saved active, paused or interrupted entries as interrupted since they cannot survive a restart. */
function readEntry(value: unknown): PreviewDownloadEntry | null {
  const row = value as Partial<PreviewDownloadEntry> | null;
  if (!row || typeof row.id !== 'string' || typeof row.name !== 'string' || !isState(row.state) || !isCount(row.received) || !isCount(row.startedAt)) return null;
  const unfinished = row.state === 'progress' || row.state === 'paused' || row.state === 'interrupted';
  const entry: PreviewDownloadEntry = {
    id: row.id, name: row.name, origin: typeof row.origin === 'string' ? row.origin : '',
    state: unfinished ? 'interrupted' : row.state, live: false, canResume: false, received: row.received, startedAt: row.startedAt,
  };
  if (typeof row.url === 'string' && row.url.length <= URL_LIMIT) entry.url = row.url;
  if (typeof row.path === 'string') entry.path = row.path;
  if (isCount(row.total)) entry.total = row.total;
  if (isCount(row.endedAt)) entry.endedAt = row.endedAt;
  if (typeof row.sessionId === 'string') entry.sessionId = row.sessionId;
  if (typeof row.tabId === 'string') entry.tabId = row.tabId;
  return entry;
}

export function createDownloadList(deps: DownloadListDeps): DownloadList {
  const now = deps.now ?? Date.now;
  const scopes = new Map<string, ScopeRecord>();
  const live = new Map<string, LiveRecord>();
  let loaded = false;
  let disposed = false;
  let dirty = false;
  let lastWriteError = '';
  let timer: NodeJS.Timeout | null = null;
  /** The existing file is unreadable or damaged. Keep changes in memory and never replace it. */
  let broken = false;

  /** Read synchronously once on first use. Start empty for missing files. Unreadable or damaged files also block writes. */
  function load(): void {
    if (loaded) return;
    loaded = true;
    try {
      const stored = readStoredJson(deps.filePath);
      if (stored === undefined) return;
      const raw = stored as { version?: unknown; scopes?: unknown } | null;
      if (raw?.version !== VERSION || !raw.scopes || typeof raw.scopes !== 'object' || Array.isArray(raw.scopes)) {
        broken = true;
      } else {
        for (const [scope, value] of Object.entries(raw.scopes as Record<string, { projectKey?: unknown; entries?: unknown } | null>)) {
          if (!value || typeof value.projectKey !== 'string' || !Array.isArray(value.entries)) { broken = true; continue; }
          const entries = value.entries.map(readEntry).filter((entry): entry is PreviewDownloadEntry => entry !== null);
          if (entries.length !== value.entries.length) broken = true;
          if (entries.length) scopes.set(scope, { projectKey: value.projectKey, entries });
        }
      }
      if (broken) deps.log(new StoredFileUnreadableError(deps.filePath).message);
    } catch (error) {
      broken = true;
      deps.log(`내려받기 목록을 읽지 못해 원본을 지키려고 저장하지 않아 · ${(error as Error)?.message ?? error}`);
    }
  }

  /** Write once 250 ms after the last change. */
  function scheduleSave(): void {
    dirty = true;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; flush(); }, SAVE_MS);
    timer.unref();
  }
  function flush(): void {
    if (!dirty || broken) return;
    try {
      const data: Record<string, ScopeRecord> = {};
      for (const [scope, record] of scopes) data[scope] = { projectKey: record.projectKey, entries: record.entries };
      mkdirSync(dirname(deps.filePath), { recursive: true, mode: 0o700 });
      const temporary = `${deps.filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: VERSION, scopes: data }), { mode: 0o600 });
      renameSync(temporary, deps.filePath);
      dirty = false;
      lastWriteError = '';
    } catch (error) {
      // Keep dirty on failure to retry on change or disposal. Log each repeated error only once.
      const message = String((error as Error)?.message ?? error);
      if (message !== lastWriteError) deps.log(`내려받기 목록을 쓰지 못했어 · ${message}`);
      lastWriteError = message;
    }
  }

  function notifyEntry(scope: string, entry: PreviewDownloadEntry): void {
    const record = scopes.get(scope);
    if (!record) return;
    deps.send({ projectKey: record.projectKey, entry: { ...entry } });
  }
  function notifyRemoved(projectKey: string, removed: string[]): void {
    if (removed.length) deps.send({ projectKey, removed });
  }

  /** Remove deleted entries from the table and notify. The caller already excluded live items. */
  function drop(scope: string, ids: ReadonlySet<string>): string[] {
    const record = scopes.get(scope);
    if (!record || !ids.size) return [];
    const removed = record.entries.filter(entry => ids.has(entry.id)).map(entry => entry.id);
    if (!removed.length) return [];
    record.entries = record.entries.filter(entry => !ids.has(entry.id));
    if (!record.entries.length) scopes.delete(scope);
    scheduleSave();
    notifyRemoved(record.projectKey, removed);
    return removed;
  }

  /** Above 100 per scope or 2,000 total, evict oldest non-live entries first. Never evict live items. */
  function enforceLimits(scope: string): void {
    const record = scopes.get(scope);
    if (record && record.entries.length > SCOPE_LIMIT) {
      const excess = record.entries.length - SCOPE_LIMIT;
      const victims = record.entries.filter(entry => !entry.live).slice(0, excess);
      drop(scope, new Set(victims.map(entry => entry.id)));
    }
    let total = 0;
    for (const each of scopes.values()) total += each.entries.length;
    if (total <= TOTAL_LIMIT) return;
    const candidates: Array<{ scope: string; entry: PreviewDownloadEntry }> = [];
    for (const [key, each] of scopes) for (const entry of each.entries) if (!entry.live) candidates.push({ scope: key, entry });
    candidates.sort((a, b) => a.entry.startedAt - b.entry.startedAt);
    const byScope = new Map<string, Set<string>>();
    for (const candidate of candidates.slice(0, total - TOTAL_LIMIT)) {
      const ids = byScope.get(candidate.scope) ?? new Set<string>();
      byScope.set(candidate.scope, ids);
      ids.add(candidate.entry.id);
    }
    for (const [key, ids] of byScope) drop(key, ids);
  }

  const totalOf = (item: DownloadItem): number | undefined => item.getTotalBytes() > 0 ? item.getTotalBytes() : undefined;

  /** Copy item state on updated events and immediately after actions. Notify state changes immediately and throttle byte-only updates. */
  function refresh(record: LiveRecord): void {
    const { entry, item } = record;
    const state: PreviewDownloadState = item.getState() === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progress';
    const canResume = item.canResume();
    const changed = entry.state !== state || entry.canResume !== canResume;
    const received = item.getReceivedBytes();
    const moved = entry.received !== received;
    entry.state = state;
    entry.canResume = canResume;
    entry.received = received;
    const total = totalOf(item);
    if (total === undefined) delete entry.total; else entry.total = total;
    const at = now();
    if (changed) {
      scheduleSave();
      record.lastSentAt = at;
      notifyEntry(record.scope, entry);
      record.onState?.({ ...entry });
    } else if (moved && at - record.lastSentAt >= deps.progressMs) {
      record.lastSentAt = at;
      notifyEntry(record.scope, entry);
    }
  }

  /** Remove only handlers installed here. */
  function detach(record: LiveRecord): void {
    if (record.updated) record.item.removeListener('updated', record.updated);
    if (record.done) record.item.removeListener('done', record.done);
    record.updated = undefined;
    record.done = undefined;
  }

  function finish(record: LiveRecord, state: string): void {
    const { entry, item } = record;
    detach(record);
    live.delete(entry.id);
    entry.state = state === 'completed' ? 'done' : state === 'cancelled' ? 'cancelled' : 'failed';
    entry.live = false;
    entry.canResume = false;
    entry.endedAt = now();
    // Preserve progress because item may report zero bytes after cancellation or failure.
    entry.received = state === 'completed' ? item.getReceivedBytes() : Math.max(entry.received, item.getReceivedBytes());
    const total = totalOf(item);
    if (total === undefined) delete entry.total; else entry.total = total;
    scheduleSave();
    notifyEntry(record.scope, entry);
    record.onState?.({ ...entry });
    enforceLimits(record.scope);
  }

  function find(scope: string, id: string): PreviewDownloadEntry | undefined {
    return scopes.get(scope)?.entries.find(entry => entry.id === id);
  }

  return {
    begin(scope, projectKey, item, info, onState) {
      if (disposed) return;
      load();
      const url = info.url.length <= URL_LIMIT ? info.url : undefined;
      const entry: PreviewDownloadEntry = {
        id: randomUUID(), name: info.name, origin: originOf(info.url), path: info.path, state: 'progress', live: true, canResume: false,
        received: 0, startedAt: now(), tabId: info.tabId,
      };
      if (url !== undefined) entry.url = url;
      const total = totalOf(item);
      if (total !== undefined) entry.total = total;
      if (info.sessionId) entry.sessionId = info.sessionId;
      const record = scopes.get(scope) ?? { projectKey, entries: [] };
      scopes.set(scope, record);
      record.entries.push(entry);
      const tracked: LiveRecord = { scope, entry, item, lastSentAt: entry.startedAt, onState };
      live.set(entry.id, tracked);
      scheduleSave();
      notifyEntry(scope, entry);
      enforceLimits(scope);
      tracked.updated = () => { if (!disposed && live.has(entry.id)) refresh(tracked); };
      tracked.done = (_event, state) => { if (!disposed && live.has(entry.id)) finish(tracked, state); };
      item.on('updated', tracked.updated);
      item.once('done', tracked.done);
    },

    async list(scope, check) {
      if (disposed) return [];
      load();
      const entries = [...(scopes.get(scope)?.entries ?? [])].reverse();
      return Promise.all(entries.map(async entry => {
        if (!check || entry.state !== 'done' || !entry.path) return { ...entry };
        try {
          await access(entry.path);
          return { ...entry };
        } catch { return { ...entry, missing: true as const }; }
      }));
    },

    async control(scope, id, action) {
      if (disposed) return { ok: false, reason: 'gone' };
      load();
      // Removals cannot be saved over a damaged file, so refuse them.
      if (broken && (action === 'remove' || action === 'clear-finished')) return { ok: false, reason: 'not-allowed' };
      if (action === 'clear-finished') {
        const ids = new Set((scopes.get(scope)?.entries ?? []).filter(entry => !entry.live).map(entry => entry.id));
        drop(scope, ids);
        return { ok: true };
      }
      const entry = find(scope, id);
      if (!entry) return { ok: false, reason: 'gone' };
      const record = live.get(entry.id);
      if (action === 'remove') {
        if (entry.live) return { ok: false, reason: 'busy' };
        drop(scope, new Set([entry.id]));
        return { ok: true };
      }
      if (action === 'show') {
        if (entry.state !== 'done' || !entry.path) return { ok: false, reason: 'not-allowed' };
        try { await access(entry.path); } catch { return { ok: false, reason: 'missing' }; }
        if (disposed) return { ok: false, reason: 'gone' };
        deps.showItem(entry.path);
        return { ok: true };
      }
      if (!record || !entry.live) return { ok: false, reason: 'not-allowed' };
      try {
        if (action === 'pause') {
          if (entry.state !== 'progress') return { ok: false, reason: 'not-allowed' };
          record.item.pause();
        } else if (action === 'resume') {
          if ((entry.state !== 'paused' && entry.state !== 'interrupted') || !record.item.canResume()) return { ok: false, reason: 'not-allowed' };
          record.item.resume();
        } else {
          // The done event records the final state after cancellation.
          record.item.cancel();
          return { ok: true };
        }
      } catch (error) {
        deps.log(`내려받기 동작을 하지 못했어 · ${action} · ${(error as Error)?.message ?? error}`);
        return { ok: false, reason: 'not-allowed' };
      }
      refresh(record);
      return { ok: true };
    },

    file(scope, id) {
      if (disposed) return null;
      load();
      const entry = find(scope, id);
      if (!entry || entry.state !== 'done' || !entry.path) return null;
      return { path: entry.path, name: entry.name };
    },

    dispose() {
      if (disposed) return;
      if (timer) { clearTimeout(timer); timer = null; }
      flush();
      disposed = true;
      for (const record of live.values()) detach(record);
      live.clear();
    },
  };
}
