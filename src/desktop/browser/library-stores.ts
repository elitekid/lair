// Create stores for manual downloads, browsing history and bookmarks.
import { join } from 'node:path';
import type { IpcEventChannel } from '../../shared/ipc-channels';
import type { PreviewBookmark, PreviewBookmarkAction, PreviewBookmarkControlResult, PreviewBookmarksChange, PreviewDownloadAction, PreviewDownloadControlResult, PreviewDownloadEntry, PreviewDownloadsChange, PreviewHistoryDeleteResult, PreviewHistoryDeleteTarget, PreviewHistoryPage, PreviewHistoryQuery, PreviewHistorySuggestion } from '../../shared/preview-tab';
import { createDownloadList } from './downloads';
import { createBookmarkStore } from './bookmarks';
import { createHistoryStore } from './history';

/** Omit file paths from remote download entries for both list responses and change notifications. */
export function remoteDownloadEntry(entry: PreviewDownloadEntry): PreviewDownloadEntry {
  const copy = { ...entry };
  delete copy.path;
  return copy;
}

export interface LibraryRemoteOptions {
  /** Forward library changes to remote devices only from local windows. Exclude guest windows. */
  libraryEvent?: (channel: IpcEventChannel, payload: unknown) => void;
}

/** Preserve send and mirror only three library change channels when remote exists. Send only projectKey for bookmarks and path-free download copies. */
export function withLibraryRemote(send: (channel: IpcEventChannel, payload: unknown) => void, remote?: LibraryRemoteOptions['libraryEvent']): (channel: IpcEventChannel, payload: unknown) => void {
  if (!remote) return send;
  return (channel, payload) => {
    send(channel, payload);
    if (channel === 'lair:browser-downloads-changed') {
      const change = payload as PreviewDownloadsChange;
      remote(channel, 'entry' in change ? { ...change, entry: remoteDownloadEntry(change.entry) } : change);
    } else if (channel === 'lair:browser-history-changed') {
      remote(channel, payload);
    } else if (channel === 'lair:browser-bookmarks-changed') {
      remote(channel, { projectKey: (payload as PreviewBookmarksChange).projectKey });
    }
  };
}

/** Announce terminal-detected development server URLs locally and to web or connected PCs. Only local windows with remote forward notifications. */
export function relayDetected(send: (channel: IpcEventChannel, payload: unknown) => void, remote: LibraryRemoteOptions['libraryEvent'],
  payload: { terminalId: string; folder: string; url: string }): void {
  send('lair:browser-detected', payload);
  remote?.('lair:browser-detected', payload);
}

export function createLibraryStores(deps: {
  dataDirectory: string;
  log: (line: string) => void;
  send: (channel: IpcEventChannel, payload: unknown) => void;
  showItem: (path: string) => void;
  progressMs: number;
}) {
  const { dataDirectory, log, send, showItem, progressMs } = deps;
  /** Track every manual download independently of the last status line below the tab. */
  const downloadList = createDownloadList({
    filePath: join(dataDirectory, 'browser-download-list.json'),
    log,
    send: change => send('lair:browser-downloads-changed', change),
    showItem,
    progressMs,
  });
  /** History and project bookmarks use one file per scope under app data. */
  const historyStore = createHistoryStore({
    directory: join(dataDirectory, 'browser-history'),
    log,
    send: change => send('lair:browser-history-changed', change),
  });
  const bookmarkStore = createBookmarkStore({
    directory: join(dataDirectory, 'browser-bookmarks'),
    log,
    send: change => send('lair:browser-bookmarks-changed', change),
  });
  return { downloadList, historyStore, bookmarkStore, send };
}

type LibraryStores = ReturnType<typeof createLibraryStores>;

// Seven library methods inherited by PreviewBrowser.
export interface PreviewLibraryMethods {
  /** Manual download list and actions. The UI sends IDs only and this table supplies paths. */
  downloads?(projectKey: string, check?: boolean): Promise<PreviewDownloadEntry[]>;
  downloadControl?(projectKey: string, id: string, action: PreviewDownloadAction): Promise<PreviewDownloadControlResult>;
  /** Resolve a completed file by scope and ID for remote download. Use a distinct name from tab-based downloadFile(tabId, id). */
  libraryDownloadFile?(projectKey: string, id: string): { path: string; name: string } | null;
  /** For history and bookmarks, expose only origins for rows hidden from the viewer conversation. */
  history?(projectKey: string, query: PreviewHistoryQuery): Promise<PreviewHistoryPage>;
  historyDelete?(projectKey: string, target: PreviewHistoryDeleteTarget): Promise<PreviewHistoryDeleteResult>;
  historySuggest?(projectKey: string, text: string): Promise<PreviewHistorySuggestion[]>;
  bookmarks?(projectKey: string): Promise<PreviewBookmark[]>;
  bookmarkControl?(projectKey: string, action: PreviewBookmarkAction): Promise<PreviewBookmarkControlResult>;
}

// Seven download, history and bookmark methods for the preview browser manager.
export function createLibraryMethods(deps: {
  downloadList: LibraryStores['downloadList'];
  historyStore: LibraryStores['historyStore'];
  bookmarkStore: LibraryStores['bookmarkStore'];
  scopeKey: (projectKey: string) => string;
  pruneRecent: (projectKey: string, keep: (url: string) => boolean) => boolean;
  send: (channel: IpcEventChannel, payload: unknown) => void;
  isDisposed: () => boolean;
}): Required<PreviewLibraryMethods> {
  const { downloadList, historyStore, bookmarkStore, scopeKey, pruneRecent, send, isDisposed } = deps;
  return {
    downloads: (projectKey, check) => downloadList.list(scopeKey(projectKey), check === true),
    downloadControl: (projectKey, id, action) => downloadList.control(scopeKey(projectKey), id, action),
    libraryDownloadFile: (projectKey, id) => downloadList.file(scopeKey(projectKey), id),
    history: (projectKey, query) => historyStore.list(scopeKey(projectKey), projectKey, query),
    async historyDelete(projectKey, target) {
      const removed = await historyStore.remove(scopeKey(projectKey), projectKey, target);
      // Remove recent URLs missing from history after deletion, clearing all for a full deletion. Both stores must save successfully.
      const everything = !('ids' in target) && target.range === 'all' && target.who === 'all';
      // A failed deletion leaves the history incomplete, so recent URLs are not pruned against it.
      const pruned = removed.ok && pruneRecent(projectKey, everything ? () => false : url => removed.has(url));
      // Notify removal once regardless of outcome because history in memory may change even if deletion fails.
      if (!isDisposed()) send('lair:browser-history-changed', { projectKey, kind: 'remove' });
      return pruned ? { ok: true, removed: removed.removed } : { ok: false, reason: 'failed' };
    },
    historySuggest: (projectKey, text) => historyStore.suggest(scopeKey(projectKey), projectKey, text),
    async bookmarks(projectKey) { return bookmarkStore.list(scopeKey(projectKey), projectKey); },
    async bookmarkControl(projectKey, action) {
      const scope = scopeKey(projectKey);
      if (action.action === 'add') return bookmarkStore.add(scope, projectKey, action.url, action.title);
      if (action.action === 'update') return bookmarkStore.update(scope, projectKey, action.id, { ...(action.title !== undefined ? { title: action.title } : {}), ...(action.url !== undefined ? { url: action.url } : {}) });
      return bookmarkStore.remove(scope, projectKey, action.id);
    },
  };
}
