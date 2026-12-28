import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StoredFileUnreadableError } from '../../backend/stored-file';
import { redactUrlQuery } from './net-redact';
import { PREVIEW_HISTORY_PAGE_LIMIT, PREVIEW_HISTORY_ROW_LIMIT } from '../../shared/preview-tab';
import type { PreviewHistoryChange, PreviewHistoryDeleteTarget, PreviewHistoryEntry, PreviewHistoryPage, PreviewHistoryQuery, PreviewHistorySuggestion } from '../../shared/preview-tab';

/**
 * Browsing history.
 * Lazily read one file per project storage scope asynchronously. Write synchronously, batching appends for 500 ms and renaming temporary files for rewrites.
 * Queue changes during loading and replay them in arrival order.
 * Keep broken scopes in memory only to protect existing unreadable or damaged files.
 */

const VERSION = 1;
const FLUSH_MS = 500;
const TITLE_MS = 2000;
const URL_LIMIT = 8192;
const TITLE_LIMIT = 300;
const MAX_ROWS = PREVIEW_HISTORY_ROW_LIMIT;
const TARGET_ROWS = Math.floor(MAX_ROWS * 0.9);
const MAX_BYTES = 8 * 1024 * 1024;
const TARGET_BYTES = 7 * 1024 * 1024;
const EXPIRE_MS = 90 * 24 * 3600_000;
const PAGE_LIMIT = PREVIEW_HISTORY_PAGE_LIMIT;
const SUGGEST_LIMIT = 5;
const COUNT_CAP = 20;
const RANGE_MS = { hour: 3600_000, day: 24 * 3600_000, week: 7 * 24 * 3600_000, month: 28 * 24 * 3600_000 } as const;

export interface HistoryStoreDeps {
  /** Directory for history files. */
  directory: string;
  log(line: string): void;
  /** Notify the UI once per scope per append timer for visits and titles. The caller batches removal notices. */
  send(change: PreviewHistoryChange): void;
  now?(): number;
}

export interface HistoryVisit { url: string; title: string; who: 'user' | 'agent'; sid?: string }
export interface HistoryRemoveResult {
  ok: boolean;
  removed: number;
  /** Whether this URL remains in the manual visit index after deletion. */
  has(url: string): boolean;
}

export interface HistoryStore {
  visit(scope: string, projectKey: string, tabId: string, visit: HistoryVisit): void;
  /** Attach only if currentUrl matches the tab's last visit. */
  title(scope: string, tabId: string, title: string, currentUrl: string): void;
  tabClosed(scope: string, tabId: string): void;
  list(scope: string, projectKey: string, query: PreviewHistoryQuery): Promise<PreviewHistoryPage>;
  suggest(scope: string, projectKey: string, text: string): Promise<PreviewHistorySuggestion[]>;
  remove(scope: string, projectKey: string, target: PreviewHistoryDeleteTarget): Promise<HistoryRemoveResult>;
  has(scope: string, url: string): boolean;
  dispose(): void;
}

interface Row { id: string; url: string; title: string; at: number; who: 'user' | 'agent'; sid?: string; origin: string; search?: string }
interface IndexEntry {
  title: string; count: number; lastAt: number;
  bare: string; host: string; lowerTitle: string;
}
interface ScopeState {
  scope: string; projectKey: string; file: string;
  status: 'unloaded' | 'loading' | 'loaded';
  ready: Promise<void> | null;
  /** Oldest first. */
  rows: Row[];
  bytes: number;
  index: Map<string, IndexEntry>;
  /** Lines awaiting disk writes. */
  buffer: string[];
  /** Written and buffered line count excluding metadata. */
  fileLines: number;
  /** A valid file with a metadata line exists. */
  fileReady: boolean;
  needRewrite: boolean;
  /** Existing file is unreadable or damaged. Keep this scope in memory only. */
  broken: boolean;
  queue: Array<() => void>;
}
interface LastVisit { state: ScopeState; row: Row }

/** Origin for a recordable URL or null. */
function originIfKeepable(url: string): string | null {
  if (url.length > URL_LIMIT) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin === 'null' ? '' : parsed.origin;
  } catch { return null; }
}

const clipTitle = (title: string): string => redactUrlQuery(title).slice(0, TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '');
const rowBytes = (row: Row): number => row.url.length + row.title.length + 64;
const visitLine = (row: Row): string => `${JSON.stringify({ k: 'v', id: row.id, url: row.url, title: row.title, at: row.at, who: row.who, ...(row.sid ? { sid: row.sid } : {}) })}\n`;
const titleLine = (id: string, title: string): string => `${JSON.stringify({ k: 't', id, title })}\n`;
/** Lowercase and strip the scheme and www for scoring. */
const bareOf = (text: string): string => text.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '');

export function createHistoryStore(deps: HistoryStoreDeps): HistoryStore {
  const now = deps.now ?? Date.now;
  const states = new Map<string, ScopeState>();
  /** Last visit per tab keyed by `${scope}\n${tabId}`. */
  const last = new Map<string, LastVisit>();
  /** Pending title by visit ID. */
  const pending = new Map<string, { state: ScopeState; title: string }>();
  let closed = false;
  let flushTimer: NodeJS.Timeout | null = null;
  let titleTimer: NodeJS.Timeout | null = null;
  /** Scopes to notify on the next append timer. remove overrides visit. */
  const changed = new Map<ScopeState, 'visit' | 'remove'>();

  const keyOf = (scope: string, tabId: string): string => `${scope}\n${tabId}`;

  function stateOf(scope: string, projectKey: string): ScopeState {
    let state = states.get(scope);
    if (!state) {
      state = {
        scope, projectKey, file: join(deps.directory, `${createHash('sha256').update(scope).digest('hex').slice(0, 32)}.jsonl`),
        status: 'unloaded', ready: null, rows: [], bytes: 0, index: new Map(), buffer: [], fileLines: 0, fileReady: false, needRewrite: false, broken: false, queue: [],
      };
      states.set(scope, state);
    }
    return state;
  }

  // Index manual visit URLs by title, visit count and last visit.
  function indexAdd(state: ScopeState, row: Row): void {
    const entry = state.index.get(row.url);
    if (!entry) {
      const bare = bareOf(row.url);
      state.index.set(row.url, {
        title: row.title, count: 1, lastAt: row.at,
        bare, host: bare.split('/')[0] ?? '', lowerTitle: row.title.toLowerCase(),
      });
      return;
    }
    entry.count++;
    if (row.at >= entry.lastAt) {
      entry.lastAt = row.at;
      entry.title = row.title;
      entry.lowerTitle = row.title.toLowerCase();
    }
  }
  function rebuildIndex(state: ScopeState): void {
    state.index.clear();
    for (const row of state.rows) if (row.who === 'user') indexAdd(state, row);
  }

  function markChanged(state: ScopeState, kind: 'visit' | 'remove'): void {
    if (changed.get(state) !== 'remove') changed.set(state, kind);
  }

  function scheduleFlush(): void {
    if (closed || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      for (const state of states.values()) persist(state);
      // Notify once per changed scope, including memory changes when writes are blocked.
      const notices = [...changed];
      changed.clear();
      for (const [state, kind] of notices) deps.send({ projectKey: state.projectKey, kind });
    }, FLUSH_MS);
    flushTimer.unref();
  }
  function scheduleTitles(): void {
    if (closed || titleTimer) return;
    titleTimer = setTimeout(() => {
      titleTimer = null;
      flushPending();
      scheduleFlush();
    }, TITLE_MS);
    titleTimer.unref();
  }

  /** Move pending titles to the buffer, restricting to the given state if supplied. */
  function flushPending(state?: ScopeState): void {
    for (const [id, item] of pending) {
      if (state && item.state !== state) continue;
      item.state.buffer.push(titleLine(id, item.title));
      item.state.fileLines++;
      pending.delete(id);
    }
  }
  function flushPendingRow(id: string): void {
    const item = pending.get(id);
    if (!item) return;
    item.state.buffer.push(titleLine(id, item.title));
    item.state.fileLines++;
    pending.delete(id);
    scheduleFlush();
  }

  /** Write all in-memory data. Clear the buffer and rewrite flag on success. */
  function rewrite(state: ScopeState): boolean {
    const temporary = `${state.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(deps.directory, { recursive: true, mode: 0o700 });
      const meta = `${JSON.stringify({ k: 'm', v: VERSION, scope: state.scope, projectKey: state.projectKey })}\n`;
      writeFileSync(temporary, meta + state.rows.map(visitLine).join(''), { mode: 0o600 });
      renameSync(temporary, state.file);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* Ignore missing temporary files. */ }
      deps.log(`방문 기록을 다시 쓰지 못했어 · ${(error as Error)?.message ?? error}`);
      return false;
    }
    state.buffer = [];
    state.needRewrite = false;
    state.fileReady = true;
    state.fileLines = state.rows.length;
    // The rewritten file already includes titles from memory.
    for (const [id, item] of pending) if (item.state === state) pending.delete(id);
    return true;
  }

  /** Rewrite synchronously when needed, otherwise append only the buffer. */
  function persist(state: ScopeState): boolean {
    if (state.status !== 'loaded') return true;
    if (state.broken) {
      // Preserve unreadable or damaged originals. Keep new lines in memory and clear the buffer to prevent accumulation.
      state.buffer = [];
      state.needRewrite = false;
      return true;
    }
    if (!state.needRewrite && state.buffer.length && state.fileLines > state.rows.length * 2) state.needRewrite = true;
    if (!state.fileReady && (state.rows.length || state.buffer.length)) state.needRewrite = true;
    if (state.needRewrite) return rewrite(state);
    if (!state.buffer.length) return true;
    try {
      mkdirSync(deps.directory, { recursive: true, mode: 0o700 });
      appendFileSync(state.file, state.buffer.join(''), { mode: 0o600 });
      state.buffer = [];
      return true;
    } catch (error) {
      deps.log(`방문 기록을 덧붙이지 못했어 · ${(error as Error)?.message ?? error}`);
      // A failed append may leave part of a line. Appending after it would damage the middle of the file.
      state.needRewrite = true;
      return false;
    }
  }

  /** Remove rows and reconcile pending titles, last visits and the index. A rewrite is required. */
  function dropRows(state: ScopeState, ids: ReadonlySet<string>): void {
    state.rows = state.rows.filter(row => !ids.has(row.id));
    state.bytes = state.rows.reduce((sum, row) => sum + rowBytes(row), 0);
    for (const id of ids) pending.delete(id);
    for (const [key, item] of last) if (ids.has(item.row.id)) last.delete(key);
    rebuildIndex(state);
    state.needRewrite = true;
  }

  /** Drop leading entries older than 90 days. */
  function expire(state: ScopeState): void {
    const cutoff = now() - EXPIRE_MS;
    let count = 0;
    while (count < state.rows.length && (state.rows[count]?.at ?? cutoff) < cutoff) count++;
    if (!count) return;
    dropRows(state, new Set(state.rows.slice(0, count).map(row => row.id)));
    markChanged(state, 'remove');
    scheduleFlush();
  }

  /** If count or total size exceeds limits, evict oldest entries until below 9,000 lines and 7 MB. */
  function enforceLimits(state: ScopeState): void {
    if (state.rows.length <= MAX_ROWS && state.bytes <= MAX_BYTES) return;
    let rows = state.rows.length;
    let bytes = state.bytes;
    const ids = new Set<string>();
    for (const row of state.rows) {
      if (rows <= TARGET_ROWS && bytes <= TARGET_BYTES) break;
      ids.add(row.id);
      rows--;
      bytes -= rowBytes(row);
    }
    dropRows(state, ids);
    markChanged(state, 'remove');
  }

  function addRow(state: ScopeState, row: Row): void {
    state.rows.push(row);
    state.bytes += rowBytes(row);
    state.buffer.push(visitLine(row));
    state.fileLines++;
    if (row.who === 'user') indexAdd(state, row);
    markChanged(state, 'visit');
    enforceLimits(state);
    scheduleFlush();
  }

  /** Load into memory. Null text means missing or unreadable. Return true when the file is damaged, not merely due for cleanup. */
  function parse(state: ScopeState, text: string | null): boolean {
    state.rows = [];
    state.fileLines = 0;
    state.fileReady = false;
    state.needRewrite = false;
    let damaged = false;
    if (text !== null) {
      const cutoff = now() - EXPIRE_MS;
      const byId = new Map<string, Row>();
      let header = false;
      /** The file is sound but should be rewritten. */
      let stale = !text.endsWith('\n');
      let count = 0;
      const lines = text.split('\n');
      for (const [index, line] of lines.entries()) {
        if (!line) continue;
        let value: Record<string, unknown> | null = null;
        try { value = JSON.parse(line) as Record<string, unknown> | null; } catch {
          // An interrupted append can only cut the final line, which then has no line end. The header is never appended.
          if (!header || index !== lines.length - 1) damaged = true;
          continue;
        }
        if (!value || typeof value !== 'object') { damaged = true; continue; }
        if (!header) {
          // The first line must be this scope's metadata.
          if (value.k === 'm' && value.v === VERSION && value.scope === state.scope) { header = true; continue; }
          break;
        }
        count++;
        if (value.k === 'v') {
          const { id, url, title, at, who, sid } = value;
          // Masking can lengthen an accepted URL past the limit. Drop that row as cleanup.
          if (typeof url === 'string' && url.length > URL_LIMIT) { stale = true; continue; }
          const origin = typeof url === 'string' ? originIfKeepable(url) : null;
          if (typeof id !== 'string' || origin === null || typeof url !== 'string' || typeof title !== 'string' || typeof at !== 'number' || !Number.isFinite(at)
            || (who !== 'user' && who !== 'agent') || byId.has(id)) { damaged = true; continue; }
          if (at < cutoff) { stale = true; continue; }
          const row: Row = { id, url: redactUrlQuery(url), title: clipTitle(title), at, who, origin };
          if (row.url !== url || row.title !== title) stale = true;
          if (typeof sid === 'string') row.sid = sid;
          byId.set(id, row);
          state.rows.push(row);
        } else if (value.k === 't') {
          if (typeof value.id !== 'string' || typeof value.title !== 'string') { damaged = true; continue; }
          // The row may be gone through expiry, so an unmatched title is not damage.
          const row = byId.get(value.id);
          if (row) {
            row.title = clipTitle(value.title);
            if (row.title !== value.title) stale = true;
          }
        } else damaged = true;
      }
      if (!header) damaged = true;
      state.fileReady = header;
      state.fileLines = header ? count : 0;
      state.needRewrite = stale || state.fileLines > state.rows.length * 2;
    }
    state.bytes = state.rows.reduce((sum, row) => sum + rowBytes(row), 0);
    rebuildIndex(state);
    enforceLimits(state);
    return damaged;
  }

  /** Install loaded data and apply queued changes in order. */
  function finishLoad(state: ScopeState, text: string | null, unreadable = false): void {
    const damaged = parse(state, text);
    state.broken = unreadable || damaged;
    if (state.broken) {
      state.needRewrite = false;
      deps.log(new StoredFileUnreadableError(state.file).message);
    }
    state.status = 'loaded';
    const queue = state.queue;
    state.queue = [];
    for (const op of queue) {
      try { op(); } catch (error) { deps.log(`방문 기록 변경을 적용하지 못했어 · ${(error as Error)?.message ?? error}`); }
    }
    if (state.needRewrite || state.buffer.length) scheduleFlush();
  }

  function begin(state: ScopeState): void {
    if (state.status !== 'unloaded') return;
    state.status = 'loading';
    state.ready = readFile(state.file, 'utf8').then(
      text => { if (!closed && state.status === 'loading') finishLoad(state, text); },
      (error: NodeJS.ErrnoException) => {
        const broken = error?.code !== 'ENOENT';
        if (broken) deps.log(`방문 기록을 읽지 못해 원본을 지키려고 이 범위는 파일에 쓰지 않아 · ${error?.message ?? error}`);
        if (!closed && state.status === 'loading') finishLoad(state, null, broken);
      },
    );
  }

  /** Run immediately after loading or enqueue for ordered replay. */
  function run(state: ScopeState, op: () => void): void {
    if (state.status === 'loaded') { op(); return; }
    state.queue.push(op);
    begin(state);
  }
  async function ready(state: ScopeState): Promise<void> {
    if (state.status !== 'loaded') begin(state);
    if (state.status === 'loading' && state.ready) await state.ready;
  }

  function matches(row: Row, terms: string[], viewer: string | undefined): boolean {
    if (!terms.length) return true;
    const visible = viewer === undefined || row.sid === viewer;
    // Skip the full search index when sharing only origins with other conversations.
    const haystack = visible ? (row.search ??= `${row.title}\n${row.url}`.toLowerCase()) : row.origin.toLowerCase();
    return terms.every(term => haystack.includes(term));
  }
  function entryOf(row: Row, viewer: string | undefined): PreviewHistoryEntry {
    if (viewer !== undefined && row.sid !== viewer) return { id: row.id, at: row.at, who: row.who, origin: row.origin };
    const entry: PreviewHistoryEntry = { id: row.id, at: row.at, who: row.who, origin: row.origin, url: row.url, title: row.title };
    if (viewer === undefined && row.sid) entry.sid = row.sid;
    return entry;
  }

  function applyRemove(state: ScopeState, target: PreviewHistoryDeleteTarget): HistoryRemoveResult {
    const has = (url: string): boolean => state.index.has(redactUrlQuery(url));
    const ids = new Set<string>();
    if ('ids' in target) {
      const wanted = new Set(target.ids);
      for (const row of state.rows) if (wanted.has(row.id)) ids.add(row.id);
    } else {
      const from = target.range === 'all' ? -Infinity : now() - RANGE_MS[target.range];
      for (const row of state.rows) if ((target.who === 'all' || row.who === target.who) && row.at >= from) ids.add(row.id);
    }
    // Broken scopes allow only in-memory deletion. Report failure because the original cannot change.
    if (state.broken) {
      if (ids.size) dropRows(state, ids);
      return { ok: false, removed: ids.size, has };
    }
    if (!ids.size) {
      // Even without matches, commit pending buffers or failed rewrites first so retries cannot falsely report success.
      if (!state.needRewrite && !state.buffer.length) return { ok: true, removed: 0, has };
      flushPending(state);
      const settled = persist(state);
      if (!settled) scheduleFlush();
      return { ok: settled, removed: 0, has };
    }
    dropRows(state, ids);
    // Rewrite synchronously now to clear the buffer and prevent deleted entries from resurfacing.
    const ok = rewrite(state);
    if (!ok) scheduleFlush();
    return { ok, removed: ids.size, has };
  }

  return {
    visit(scope, projectKey, tabId, visit) {
      if (closed) return;
      const origin = originIfKeepable(visit.url);
      if (origin === null) return;
      const state = stateOf(scope, projectKey);
      const title = clipTitle(visit.title);
      const url = redactUrlQuery(visit.url);
      run(state, () => {
        const key = keyOf(scope, tabId);
        const previous = last.get(key);
        if (previous && previous.state === state && previous.row.url === url && previous.row.who === visit.who && previous.row.sid === visit.sid) return;
        if (previous) flushPendingRow(previous.row.id);
        const row: Row = { id: randomUUID(), url, title, at: now(), who: visit.who, origin };
        if (visit.sid) row.sid = visit.sid;
        addRow(state, row);
        last.set(key, { state, row });
      });
    },

    title(scope, tabId, title, currentUrl) {
      if (closed) return;
      const state = states.get(scope);
      if (!state) return;
      const text = clipTitle(title);
      run(state, () => {
        const item = last.get(keyOf(scope, tabId));
        if (!item || item.state !== state || item.row.url !== redactUrlQuery(currentUrl) || item.row.title === text) return;
        const row = item.row;
        state.bytes += text.length - row.title.length;
        row.title = text;
        row.search = undefined;
        const entry = row.who === 'user' ? state.index.get(row.url) : undefined;
        if (entry && row.at >= entry.lastAt) {
          entry.title = text;
          entry.lowerTitle = text.toLowerCase();
        }
        pending.set(row.id, { state, title: text });
        markChanged(state, 'visit');
        scheduleTitles();
      });
    },

    tabClosed(scope, tabId) {
      if (closed) return;
      const state = states.get(scope);
      if (!state) return;
      run(state, () => {
        const key = keyOf(scope, tabId);
        const item = last.get(key);
        if (!item) return;
        flushPendingRow(item.row.id);
        last.delete(key);
      });
    },

    async list(scope, projectKey, query) {
      if (closed) return { entries: [] };
      const state = stateOf(scope, projectKey);
      await ready(state);
      if (closed) return { entries: [] };
      expire(state);
      if (query.id !== undefined) {
        // Apply the same visibility rules to direct single-entry lookups.
        const found = state.rows.find(row => row.id === query.id);
        return { entries: found ? [entryOf(found, query.viewer)] : [] };
      }
      const limit = Math.min(Math.max(Math.trunc(query.limit ?? PAGE_LIMIT), 1), PAGE_LIMIT);
      const offset = Math.max(Math.trunc(query.offset ?? 0), 0);
      const terms = (query.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const who = query.who ?? 'all';
      const entries: PreviewHistoryEntry[] = [];
      let seen = 0;
      // Scan newest first and check one extra entry after filling the page to detect a next page.
      for (let index = state.rows.length - 1; index >= 0; index--) {
        const row = state.rows[index];
        if (!row || (who !== 'all' && row.who !== who) || !matches(row, terms, query.viewer)) continue;
        if (seen >= offset + limit) return { entries, nextOffset: offset + limit };
        if (seen >= offset) entries.push(entryOf(row, query.viewer));
        seen++;
      }
      return { entries };
    },

    async suggest(scope, projectKey, text) {
      if (closed) return [];
      const needle = bareOf(text.trim());
      if (!needle) return [];
      const state = stateOf(scope, projectKey);
      await ready(state);
      if (closed) return [];
      expire(state);
      const cutoff = now() - EXPIRE_MS;
      const best: Array<{ url: string; title: string; tier: number; count: number; lastAt: number }> = [];
      const better = (a: (typeof best)[number], b: (typeof best)[number]): boolean =>
        a.tier !== b.tier ? a.tier > b.tier : a.count !== b.count ? a.count > b.count : a.lastAt > b.lastAt;
      // Keep only the top five during one index pass.
      for (const [url, entry] of state.index) {
        if (entry.lastAt < cutoff) continue;
        const { bare, host, lowerTitle } = entry;
        const tier = bare.startsWith(needle) ? 3 : host.includes(needle) ? 2 : bare.includes(needle) || lowerTitle.includes(needle) ? 1 : 0;
        if (!tier) continue;
        const item = { url, title: entry.title, tier, count: Math.min(entry.count, COUNT_CAP), lastAt: entry.lastAt };
        let at = best.length;
        while (at > 0 && better(item, best[at - 1]!)) at--;
        if (at >= SUGGEST_LIMIT) continue;
        best.splice(at, 0, item);
        if (best.length > SUGGEST_LIMIT) best.pop();
      }
      return best.map(item => ({ url: item.url, title: item.title }));
    },

    remove(scope, projectKey, target) {
      if (closed) return Promise.resolve({ ok: false, removed: 0, has: () => false });
      const state = stateOf(scope, projectKey);
      return new Promise<HistoryRemoveResult>(resolve => run(state, () => resolve(applyRemove(state, target))));
    },

    has: (scope, url) => states.get(scope)?.index.has(redactUrlQuery(url)) === true,

    dispose() {
      if (closed) return;
      closed = true;
      if (titleTimer) { clearTimeout(titleTimer); titleTimer = null; }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      // Finish pending loads synchronously and replay queues. Late asynchronous results see closed and are discarded.
      for (const state of states.values()) {
        if (state.status !== 'loading') continue;
        let text: string | null = null;
        let broken = false;
        try { text = readFileSync(state.file, 'utf8'); } catch (error) {
          broken = (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
          if (broken) deps.log(`방문 기록을 읽지 못해 원본을 지키려고 이 범위는 파일에 쓰지 않아 · ${(error as Error)?.message ?? error}`);
        }
        finishLoad(state, text, broken);
      }
      for (const state of states.values()) {
        flushPending(state);
        persist(state);
      }
    },
  };
}
