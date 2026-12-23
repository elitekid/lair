// Handle ten remote:browser library, history suggestion and storage actions delegated before the default in remote-browser.ts.
import { constants as fsConstants } from 'node:fs';
import { copyFile, stat as statAsync } from 'node:fs/promises';
import { wire } from '../../shared/i18n/wire';
import {
  PREVIEW_DOWNLOAD_ACTIONS, PREVIEW_HISTORY_PAGE_LIMIT, PREVIEW_HISTORY_RANGES, PREVIEW_HISTORY_ROW_LIMIT, PREVIEW_HISTORY_WHO,
  type PreviewBookmarkAction, type PreviewDownloadAction, type PreviewHistoryDeleteTarget, type PreviewHistoryQuery,
} from '../../shared/preview-tab';
import type { Origin } from '../../host/request-gate';
import { wireRefusal as doorRefusal } from '../../host/remote-channels/common';
import { makeDownload } from '../../host/remote-channels/downloads';
import type { PreviewBrowser } from '../preview-browser';
import { BOOKMARK_TITLE_LIMIT, BOOKMARK_URL_LIMIT } from './bookmarks';
import { remoteDownloadEntry } from './library-stores';

/** Required manager subset. Reject unavailable optional methods with browserInvalid. */
export type RemoteLibraryManager = Pick<PreviewBrowser, 'storageMode' | 'setStorageMode'>
  & Partial<Pick<PreviewBrowser, 'downloads' | 'downloadControl' | 'libraryDownloadFile' | 'history' | 'historyDelete' | 'historySuggest' | 'bookmarks' | 'bookmarkControl'>>;

export interface RemoteLibraryDependencies {
  /** App data directory for downloaded files. */
  dataDirectory: string;
  manager: RemoteLibraryManager;
}

const DOWNLOAD_MAX_BYTES = 2 * 1024 ** 3;
/** Conversation ID UUID format shared with remote-browser.ts. */
export const SESSION_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/** Reject invalid remote browser arguments. Also used by remote-login-offers.ts. */
export const invalid = () => doorRefusal('invalid-args', wire('wireRemote.refuse.browserInvalid'), '브라우저 요청 값이 올바르지 않아.');
const gone = () => doorRefusal('invalid-args', wire('wireRemote.refuse.browserDownloadGone'), '받은 파일을 찾을 수 없어.');

/** Match str in remote-browser.ts. */
function str(item: unknown, max = 4096, empty = false): string {
  if (typeof item !== 'string' || item.length > max || (!empty && !item)) throw invalid();
  return item;
}

function count(item: unknown): number {
  if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) throw invalid();
  return item;
}

function object(item: unknown): Record<string, unknown> {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid();
  return item as Record<string, unknown>;
}

function oneOf<T extends string>(item: unknown, allowed: readonly T[]): T {
  if (typeof item !== 'string' || !(allowed as readonly string[]).includes(item)) throw invalid();
  return item as T;
}

/** Copy only allowed fields into a new object. Include viewer only for valid conversation IDs because it can only narrow results. */
function historyQueryOf(item: unknown): PreviewHistoryQuery {
  const raw = object(item);
  const query: PreviewHistoryQuery = {};
  if (raw.viewer !== undefined) {
    if (typeof raw.viewer !== 'string' || !SESSION_ID.test(raw.viewer)) throw invalid();
    query.viewer = raw.viewer;
  }
  if (raw.query !== undefined) query.query = str(raw.query, 4096, true);
  if (raw.who !== undefined) query.who = oneOf(raw.who, PREVIEW_HISTORY_WHO);
  if (raw.offset !== undefined) query.offset = count(raw.offset);
  if (raw.limit !== undefined) {
    query.limit = count(raw.limit);
    if (query.limit > PREVIEW_HISTORY_PAGE_LIMIT) throw invalid();
  }
  if (raw.id !== undefined) query.id = str(raw.id, 200, true);
  return query;
}

function historyTargetOf(item: unknown): PreviewHistoryDeleteTarget {
  const raw = object(item);
  if (raw.ids !== undefined) {
    if (!Array.isArray(raw.ids) || raw.ids.length > PREVIEW_HISTORY_ROW_LIMIT) throw invalid();
    return { ids: raw.ids.map(id => str(id, 200)) };
  }
  return { range: oneOf(raw.range, PREVIEW_HISTORY_RANGES), who: oneOf(raw.who, PREVIEW_HISTORY_WHO) };
}

function bookmarkActionOf(item: unknown): PreviewBookmarkAction {
  const raw = object(item);
  if (raw.action === 'add') return { action: 'add', url: str(raw.url, BOOKMARK_URL_LIMIT), title: str(raw.title, BOOKMARK_TITLE_LIMIT, true) };
  if (raw.action === 'update') {
    return {
      action: 'update', id: str(raw.id, 200),
      ...(raw.title === undefined ? {} : { title: str(raw.title, BOOKMARK_TITLE_LIMIT, true) }),
      ...(raw.url === undefined ? {} : { url: str(raw.url, BOOKMARK_URL_LIMIT) }),
    };
  }
  if (raw.action === 'remove') return { action: 'remove', id: str(raw.id, 200) };
  throw invalid();
}

/** Copy to a local temporary destination and create a download ID for download-fetch and download-receive. Check size with asynchronous stat. */
export async function sendDownloadFile(dataDirectory: string, origin: Origin, file: { path: string; name: string }): Promise<Awaited<ReturnType<typeof makeDownload>>> {
  if (origin.kind !== 'remote') throw invalid();
  let size: number;
  try { size = (await statAsync(file.path)).size; } catch { throw gone(); }
  if (size > DOWNLOAD_MAX_BYTES) throw doorRefusal('invalid-args', wire('wireRemote.refuse.browserDownloadTooBig'), '파일이 너무 커(2GB 이하).');
  try {
    return await makeDownload(dataDirectory, origin.deviceId, file.name, 'download', destination => copyFile(file.path, destination, fsConstants.COPYFILE_FICLONE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw gone();
    throw error;
  }
}

/** Return undefined for unrelated actions to let the caller continue normal handling. */
export async function runRemoteLibrary(action: string, request: Record<string, unknown>, origin: Origin, deps: RemoteLibraryDependencies): Promise<unknown> {
  const { manager } = deps;
  switch (action) {
    case 'storage-mode': return manager.storageMode();
    case 'set-storage-mode':
      // Reject nonstrings here and delegate value validation to manager.setStorageMode.
      if (typeof request.mode !== 'string') throw invalid();
      return await manager.setStorageMode(request.mode);
    case 'downloads': {
      if (request.check !== undefined && typeof request.check !== 'boolean') throw invalid();
      if (!manager.downloads) throw invalid();
      return (await manager.downloads(str(request.projectKey), request.check)).map(remoteDownloadEntry);
    }
    case 'download-control': {
      const control = oneOf<PreviewDownloadAction>(request.control, PREVIEW_DOWNLOAD_ACTIONS);
      if (control === 'show' || !manager.downloadControl) throw invalid();
      return await manager.downloadControl(str(request.projectKey), str(request.id, 200, true), control);
    }
    case 'download-receive': {
      if (origin.kind !== 'remote' || !manager.libraryDownloadFile) throw invalid();
      const file = manager.libraryDownloadFile(str(request.projectKey), str(request.id, 200));
      if (!file) throw gone();
      return await sendDownloadFile(deps.dataDirectory, origin, file);
    }
    case 'history': {
      if (!manager.history) throw invalid();
      return await manager.history(str(request.projectKey), historyQueryOf(request.query));
    }
    case 'history-suggest': {
      if (!manager.historySuggest) throw invalid();
      return await manager.historySuggest(str(request.projectKey), str(request.text, 4096, true));
    }
    case 'history-delete': {
      if (!manager.historyDelete) throw invalid();
      return await manager.historyDelete(str(request.projectKey), historyTargetOf(request.target));
    }
    case 'bookmarks': {
      if (!manager.bookmarks) throw invalid();
      return await manager.bookmarks(str(request.projectKey));
    }
    case 'bookmark-control': {
      if (!manager.bookmarkControl) throw invalid();
      return await manager.bookmarkControl(str(request.projectKey), bookmarkActionOf(request.control));
    }
    default: return undefined;
  }
}
