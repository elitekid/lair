import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { StoredFileUnreadableError } from '../../backend/stored-file';
import { browserNative, fileError } from './library-native';
import { PREVIEW_HISTORY_PAGE_LIMIT, PREVIEW_HISTORY_ROW_LIMIT } from '../../shared/preview-tab';
import type { PreviewHistoryChange, PreviewHistoryDeleteTarget, PreviewHistoryPage, PreviewHistoryQuery, PreviewHistorySuggestion } from '../../shared/preview-tab';

const FLUSH_MS = 500;
const TITLE_MS = 2000;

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

type NativeState = object;
interface NativeWrite { ok: boolean; removed: number; append: string; error: string; rewrite: boolean }
interface NativePage { json: string; expired: boolean }
interface HistoryEntries {
  hsLoad(dir: string, scope: string, project: string, limit: number, now: number): Promise<NativeState>;
  hsLoadSync(dir: string, scope: string, project: string, limit: number, now: number): NativeState;
  hsLoaded(state: NativeState): { file: string; error: string; broken: boolean; rewrite: boolean; evicted: boolean };
  hsKeepable(url: string): boolean;
  hsSearchable(text: string): boolean;
  hsVisit(state: NativeState, tab: string, url: string, title: string, who: string, sid: string, supplied: boolean, id: string, now: number): 0 | 1 | 2;
  hsTitle(state: NativeState, tab: string, title: string, url: string): boolean;
  hsTabClosed(state: NativeState, tab: string): boolean;
  hsFlushTitles(state: NativeState): void;
  hsFlush(state: NativeState, titles: boolean): NativeWrite;
  hsAppendResult(state: NativeState, failed: boolean): void;
  hsList(state: NativeState, query: Required<PreviewHistoryQuery> & { scoped: boolean; direct: boolean }, cap: number, now: number): NativePage;
  hsSuggest(state: NativeState, text: string, now: number): NativePage;
  hsRemove(state: NativeState, ids: string[], range: string, who: string, now: number): NativeWrite;
  hsHas(state: NativeState, url: string): boolean;
}

const native = (): HistoryEntries => browserNative<HistoryEntries>();
interface ScopeState {
  scope: string;
  projectKey: string;
  file: string;
  data: NativeState | null;
  ready: Promise<void> | null;
  queue: Array<(data: NativeState) => void>;
}

export function createHistoryStore(deps: HistoryStoreDeps): HistoryStore {
  const now = deps.now ?? Date.now;
  const states = new Map<string, ScopeState>();
  const changed = new Map<ScopeState, 'visit' | 'remove'>();
  let closed = false;
  let flushTimer: NodeJS.Timeout | null = null;
  let titleTimer: NodeJS.Timeout | null = null;

  function stateOf(scope: string, projectKey: string): ScopeState {
    let state = states.get(scope);
    if (!state) {
      state = { scope, projectKey, file: '', data: null, ready: null, queue: [] };
      states.set(scope, state);
    }
    return state;
  }

  function markChanged(state: ScopeState, kind: 'visit' | 'remove'): void {
    if (changed.get(state) !== 'remove') changed.set(state, kind);
  }

  // Pruv writes replacements atomically. Only the append syscall needs Node.
  function finishWrite(state: ScopeState, data: NativeState, write: NativeWrite): boolean {
    if (write.error) {
      deps.log(write.rewrite ? `방문 기록을 다시 쓰지 못했어 · ${fileError(write.error)}` : `방문 기록을 덧붙이지 못했어 · ${fileError(write.error)}`);
    }
    if (!write.append) return write.ok;
    try {
      appendFileSync(state.file, write.append, { mode: 0o600 });
    } catch (error) {
      native().hsAppendResult(data, true);
      deps.log(`방문 기록을 덧붙이지 못했어 · ${(error as Error)?.message ?? error}`);
      return false;
    }
    native().hsAppendResult(data, false);
    return true;
  }

  function persist(state: ScopeState, titles: boolean): void {
    if (state.data) finishWrite(state, state.data, native().hsFlush(state.data, titles));
  }

  function scheduleFlush(): void {
    if (closed || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      for (const state of states.values()) persist(state, false);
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
      for (const state of states.values()) if (state.data) native().hsFlushTitles(state.data);
      scheduleFlush();
    }, TITLE_MS);
    titleTimer.unref();
  }

  function finishLoad(state: ScopeState, data: NativeState): void {
    const loaded = native().hsLoaded(data);
    state.file = loaded.file;
    if (loaded.error) deps.log(`방문 기록을 읽지 못해 원본을 지키려고 이 범위는 파일에 쓰지 않아 · ${fileError(loaded.error)}`);
    if (loaded.broken) deps.log(new StoredFileUnreadableError(state.file).message);
    if (loaded.evicted) markChanged(state, 'remove');
    state.data = data;
    const queue = state.queue;
    state.queue = [];
    for (const op of queue) {
      try { op(data); } catch (error) { deps.log(`방문 기록 변경을 적용하지 못했어 · ${(error as Error)?.message ?? error}`); }
    }
    if (loaded.rewrite) scheduleFlush();
  }

  function begin(state: ScopeState): Promise<void> {
    return state.ready ??= native().hsLoad(deps.directory, state.scope, state.projectKey, PREVIEW_HISTORY_ROW_LIMIT, now()).then(data => {
      if (!closed) finishLoad(state, data);
    });
  }

  function run(state: ScopeState, op: (data: NativeState) => void): void {
    if (state.data) { op(state.data); return; }
    state.queue.push(op);
    void begin(state);
  }

  function page<T>(state: ScopeState, result: NativePage): T {
    if (result.expired) {
      markChanged(state, 'remove');
      scheduleFlush();
    }
    return JSON.parse(result.json) as T;
  }

  return {
    visit(scope, projectKey, tabId, visit) {
      if (closed || (!states.has(scope) && !native().hsKeepable(visit.url))) return;
      const state = stateOf(scope, projectKey);
      const { url, title, who, sid } = visit;
      run(state, data => {
        const change = native().hsVisit(data, tabId, url, title, who, sid ?? '', sid !== undefined, randomUUID(), now());
        if (!change) return;
        markChanged(state, change === 2 ? 'remove' : 'visit');
        scheduleFlush();
      });
    },

    title(scope, tabId, title, currentUrl) {
      if (closed) return;
      const state = states.get(scope);
      if (!state) return;
      run(state, data => {
        if (!native().hsTitle(data, tabId, title, currentUrl)) return;
        markChanged(state, 'visit');
        scheduleTitles();
      });
    },

    tabClosed(scope, tabId) {
      if (closed) return;
      const state = states.get(scope);
      if (state) run(state, data => {
        if (native().hsTabClosed(data, tabId)) scheduleFlush();
      });
    },

    async list(scope, projectKey, query) {
      if (closed) return { entries: [] };
      const state = stateOf(scope, projectKey);
      await begin(state);
      if (closed || !state.data) return { entries: [] };
      return page<PreviewHistoryPage>(state, native().hsList(state.data, {
        query: query.query ?? '', who: query.who ?? 'all', offset: query.offset ?? 0, limit: query.limit ?? PREVIEW_HISTORY_PAGE_LIMIT,
        viewer: query.viewer ?? '', scoped: query.viewer !== undefined, id: query.id ?? '', direct: query.id !== undefined,
      }, PREVIEW_HISTORY_PAGE_LIMIT, now()));
    },

    async suggest(scope, projectKey, text) {
      if (closed || (!states.has(scope) && !native().hsSearchable(text))) return [];
      const state = stateOf(scope, projectKey);
      await begin(state);
      if (closed || !state.data) return [];
      return page<PreviewHistorySuggestion[]>(state, native().hsSuggest(state.data, text, now()));
    },

    remove(scope, projectKey, target) {
      if (closed) return Promise.resolve({ ok: false, removed: 0, has: () => false });
      const state = stateOf(scope, projectKey);
      return new Promise<HistoryRemoveResult>(resolve => run(state, data => {
        const write = 'ids' in target
          ? native().hsRemove(data, target.ids, '', '', now())
          : native().hsRemove(data, [], target.range, target.who, now());
        const ok = finishWrite(state, data, write);
        if (!ok && (write.error || write.append)) scheduleFlush();
        resolve({ ok, removed: write.removed, has: url => native().hsHas(data, url) });
      }));
    },

    has(scope, url) {
      const data = states.get(scope)?.data;
      return !!data && native().hsHas(data, url);
    },

    dispose() {
      if (closed) return;
      closed = true;
      if (titleTimer) clearTimeout(titleTimer);
      if (flushTimer) clearTimeout(flushTimer);
      // Replay pending changes now and discard late worker results.
      for (const state of states.values()) {
        if (!state.data) finishLoad(state, native().hsLoadSync(deps.directory, state.scope, state.projectKey, PREVIEW_HISTORY_ROW_LIMIT, now()));
      }
      for (const state of states.values()) persist(state, true);
    },
  };
}
