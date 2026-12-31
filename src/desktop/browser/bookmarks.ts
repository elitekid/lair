import { randomUUID } from 'node:crypto';
import { StoredFileUnreadableError } from '../../backend/stored-file';
import { browserNative, fileError } from './library-native';
import type { PreviewBookmark, PreviewBookmarkControlResult, PreviewBookmarksChange } from '../../shared/preview-tab';

/**
 * Per-project bookmarks.
 * Read each project file synchronously on first use. Write only that file synchronously and atomically on changes given the 500-item limit and interactive frequency.
 * Block edits after read failures or damaged contents to protect originals. Roll back memory changes on write failure.
 */

export const BOOKMARK_URL_LIMIT = 8192;
export const BOOKMARK_TITLE_LIMIT = 300;

export interface BookmarkStoreDeps {
  /** Bookmark directory. */
  directory: string;
  log(line: string): void;
  /** Notify the UI with the full changed project list (up to 500 items). */
  send(change: PreviewBookmarksChange): void;
  now?(): number;
}

export interface BookmarkStore {
  list(scope: string, projectKey: string): PreviewBookmark[];
  add(scope: string, projectKey: string, url: string, title: string): PreviewBookmarkControlResult;
  update(scope: string, projectKey: string, id: string, change: { title?: string; url?: string }): PreviewBookmarkControlResult;
  remove(scope: string, projectKey: string, id: string): PreviewBookmarkControlResult;
  dispose(): void;
}

interface BookmarkReply {
  status: number; file: string; key: string; needsStamp: boolean; changed: boolean; index: number; items: PreviewBookmark[];
  reason: Extract<PreviewBookmarkControlResult, { ok: false }>['reason'] | ''; error: string;
}

interface BookmarkEntries {
  bmNew(directory: string, scope: string, urlLimit: number, titleLimit: number): object;
  bmRun(state: object, directory: string, scope: string, key: string, action: string, id: string,
    url: string, title: string, hasUrl: boolean, hasTitle: boolean, now: number): BookmarkReply;
}

export function createBookmarkStore(deps: BookmarkStoreDeps): BookmarkStore {
  const now = deps.now ?? Date.now;
  const scopes = new Map<string, object>();
  let disposed = false;

  function run(scope: string, key: string, action: string, id = '', url?: string, title?: string): BookmarkReply {
    const native = browserNative<BookmarkEntries>();
    let state = scopes.get(scope);
    if (!state) {
      state = native.bmNew(deps.directory, scope, BOOKMARK_URL_LIMIT, BOOKMARK_TITLE_LIMIT);
      scopes.set(scope, state);
    }
    const call = (itemId: string, at: number) => native.bmRun(state, deps.directory, scope, key, action,
      itemId, url ?? '', title ?? '', url !== undefined, title !== undefined, at);
    let result = call(id, 0);
    if (result.needsStamp) result = call(randomUUID(), now());
    if (result.status) {
      if (result.status === 3) deps.log('북마크 파일의 일부가 올바르지 않아 원본을 지키려고 바꾸기를 막았어');
      if (result.status === 2) deps.log('북마크 파일의 모양을 알 수 없어 원본을 지키려고 바꾸기를 막았어');
      const { message } = new StoredFileUnreadableError(result.file);
      deps.log(result.status === 1 ? `북마크를 읽지 못해 원본을 지키려고 바꾸기를 막았어 · ${message}` : message);
    }
    if (result.error) deps.log(`북마크를 쓰지 못했어 · ${fileError(result.error)}`);
    return result;
  }

  function edit(scope: string, key: string, action: string, id: string, url?: string, title?: string): PreviewBookmarkControlResult {
    if (disposed) return { ok: false, reason: 'failed' };
    const { reason, index, items, key: projectKey, changed } = run(scope, key, action, id, url, title);
    if (reason) return { ok: false, reason };
    const bookmark = items[index];
    const result = bookmark ? { ok: true as const, bookmark: { ...bookmark } } : { ok: true as const };
    if (changed) deps.send({ projectKey, bookmarks: items });
    return result;
  }

  return {
    list: (scope, key) => disposed ? [] : run(scope, key, 'list').items,
    add: (scope, key, url, title) => edit(scope, key, 'add', '', url, title),
    update: (scope, key, id, change) => edit(scope, key, 'update', id, change.url, change.title),
    remove: (scope, key, id) => edit(scope, key, 'remove', id),
    dispose() { disposed = true; scopes.clear(); },
  };
}
