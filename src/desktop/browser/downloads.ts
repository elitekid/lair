import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DownloadItem } from 'electron';
import { StoredFileUnreadableError } from '../../backend/stored-file';
import { PREVIEW_DOWNLOAD_STATES, type PreviewDownloadAction, type PreviewDownloadControlResult, type PreviewDownloadEntry, type PreviewDownloadsChange } from '../../shared/preview-tab';
import { browserNative, fileError } from './library-native';

/**
 * Manual download history.
 * Update each entry directly from DownloadItem events independently of the last status line below the tab.
 * Resolve paths only from this module's table using IDs from the UI. Save the small list in one synchronous atomic write.
 */

const SAVE_MS = 250;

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

interface LiveRecord {
  scope: string; id: string; item: DownloadItem;
  onState?: (entry: PreviewDownloadEntry) => void;
  updated(): void;
  done(event: unknown, state: string): void;
}

interface DownloadEvent { key: string; entry: string; changed: boolean }
interface Drop { projectKey: string; removed: string[] }
interface Control {
  reason: Extract<PreviewDownloadControlResult, { ok: false }>['reason'] | '';
  command: PreviewDownloadAction | ''; path: string; drops: Drop[];
}

interface DownloadEntries {
  dlOpen(path: string, states: readonly string[], interval: number): object;
  dlStatus(table: object): number;
  dlFlush(table: object, dir: string, path: string): string;
  dlList(table: object, scope: string, check: boolean): { entries: string; checks: number[] };
  dlFile(table: object, scope: string, id: string): { path: string; name: string } | null;
  dlBegin(table: object, scope: string, key: string, id: string, name: string, path: string, url: string,
    tab: string, session: string, total: number, now: number): DownloadEvent;
  dlRefresh(table: object, scope: string, id: string, done: boolean, state: string, paused: boolean,
    resume: boolean, received: number, total: number, now: number): DownloadEvent;
  dlLimit(table: object, scope: string): Drop[];
  dlControl(table: object, scope: string, id: string, action: PreviewDownloadAction, tracked: boolean, resume: boolean): Control;
}

export function createDownloadList(deps: DownloadListDeps): DownloadList {
  const now = deps.now ?? Date.now;
  const live = new Map<string, LiveRecord>();
  const native = () => browserNative<DownloadEntries>();
  let table: object | undefined;
  let disposed = false;
  let timer: NodeJS.Timeout | null = null;

  function load(): object {
    if (table) return table;
    table = native().dlOpen(deps.filePath, PREVIEW_DOWNLOAD_STATES, deps.progressMs);
    const status = native().dlStatus(table);
    if (status) {
      const { message } = new StoredFileUnreadableError(deps.filePath);
      deps.log(status === 1 ? `내려받기 목록을 읽지 못해 원본을 지키려고 저장하지 않아 · ${message}` : message);
    }
    return table;
  }

  function flush(): void {
    if (!table) return;
    const error = native().dlFlush(table, dirname(deps.filePath), deps.filePath);
    if (error) deps.log(`내려받기 목록을 쓰지 못했어 · ${fileError(error)}`);
  }

  function scheduleSave(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; flush(); }, SAVE_MS);
    timer.unref();
  }

  function removed(drops: Drop[]): void {
    for (const drop of drops) {
      scheduleSave();
      deps.send(drop);
    }
  }

  function notify(event: DownloadEvent, record?: LiveRecord): void {
    if (!event.entry) return;
    if (event.changed) scheduleSave();
    const entry = JSON.parse(event.entry) as PreviewDownloadEntry;
    deps.send({ projectKey: event.key, entry: { ...entry } });
    if (event.changed) record?.onState?.(entry);
  }

  function refresh(record: LiveRecord, finished?: string): void {
    const { scope, id, item } = record;
    const done = finished !== undefined;
    const state = finished ?? item.getState();
    notify(native().dlRefresh(load(), scope, id, done, state, !done && item.isPaused(), !done && item.canResume(),
      item.getReceivedBytes(), item.getTotalBytes(), now()), record);
    if (done) removed(native().dlLimit(load(), scope));
  }

  function detach(record: LiveRecord): void {
    record.item.removeListener('updated', record.updated);
    record.item.removeListener('done', record.done);
  }

  return {
    begin(scope, projectKey, item, info, onState) {
      if (disposed) return;
      const state = load();
      const id = randomUUID();
      const event = native().dlBegin(state, scope, projectKey, id, info.name, info.path, info.url,
        info.tabId, info.sessionId ?? '', item.getTotalBytes(), now());
      const record: LiveRecord = {
        scope, id, item, onState,
        updated() { if (!disposed && live.has(id)) refresh(record); },
        done(_event, finalState) {
          if (disposed || !live.delete(id)) return;
          detach(record);
          refresh(record, finalState);
        },
      };
      live.set(id, record);
      notify(event);
      removed(native().dlLimit(state, scope));
      if (!live.has(id)) return;
      item.on('updated', record.updated);
      item.once('done', record.done);
    },

    async list(scope, check) {
      if (disposed) return [];
      const result = native().dlList(load(), scope, check);
      const entries = JSON.parse(result.entries) as PreviewDownloadEntry[];
      await Promise.all(result.checks.map(async index => {
        const entry = entries[index];
        try { await access(entry.path!); }
        catch { entry.missing = true; }
      }));
      return entries;
    },

    async control(scope, id, action) {
      if (disposed) return { ok: false, reason: 'gone' };
      const state = load();
      const record = live.get(id);
      let result: Control;
      try {
        const resume = action === 'resume' && !!record && record.scope === scope && record.item.canResume();
        result = native().dlControl(state, scope, id, action, !!record, resume);
        if (result.reason) return { ok: false, reason: result.reason };
        if (result.command === 'pause') record!.item.pause();
        if (result.command === 'resume') record!.item.resume();
        if (result.command === 'cancel') record!.item.cancel();
      } catch (error) {
        deps.log(`내려받기 동작을 하지 못했어 · ${action} · ${(error as Error)?.message ?? error}`);
        return { ok: false, reason: 'not-allowed' };
      }
      removed(result.drops);
      if (result.command === 'show') {
        try { await access(result.path); } catch { return { ok: false, reason: 'missing' }; }
        if (disposed) return { ok: false, reason: 'gone' };
        deps.showItem(result.path);
      }
      if ((result.command === 'pause' || result.command === 'resume') && live.has(id)) refresh(record!);
      return { ok: true };
    },

    file: (scope, id) => disposed ? null : native().dlFile(load(), scope, id),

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
