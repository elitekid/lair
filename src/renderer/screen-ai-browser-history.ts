// AI screen handlers for history and bookmarks. browser-history and browser-bookmarks read, browser-history-delete and browser-bookmark-control modify.
// See src/shared/screen-ai-commands.ts. Pass the calling chat ID as viewer. The desktop already omits hidden titles and URLs from history.
// Expose all bookmark names and URLs to the calling chat because the user explicitly added them to this project. Validate mutation targets in preview before approval and again at execution.
import {
  PREVIEW_BOOKMARK_ACTIONS, PREVIEW_HISTORY_PAGE_LIMIT, PREVIEW_HISTORY_RANGES, PREVIEW_HISTORY_WHO,
  type PreviewBookmark, type PreviewBookmarkAction, type PreviewHistoryDeleteTarget, type PreviewHistoryEntry, type PreviewHistoryRange, type PreviewHistoryWho,
} from '../shared/preview-tab.js';
import { t as appText } from '../shared/i18n/app-actions.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { bookmarkReasonText, bookmarkSource, historyReasonText, historySource } from './browser-library.js';
import { browserFailed, callerOf, originText } from './screen-ai-browser.js';
import { bytes, cut, done, edgeOrigin, fail, invalid, isFailure, isPreview, num, pageOffset, pagedData, previewDone, shown, str, type Handler, st, sk } from './screen-ai-result.js';
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_CUT_MARK } from '../shared/app-action-wire.js';

/** Beyond this length, list only the URL prefix and total length. Read the full URL via id and urlOffset. */
const URL_LIST_MAX = 500;
const URL_START = 200;
const URL_CHUNK = 2_000;
const TITLE_MAX = 100;
/** History rows per desktop request, sharing the desktop limit constant. */
const HISTORY_PAGE = PREVIEW_HISTORY_PAGE_LIMIT;
const IDS_MAX = 200;

const isWho = (value: string | undefined): value is PreviewHistoryWho => (PREVIEW_HISTORY_WHO as readonly string[]).includes(value ?? '');
const isRange = (value: string | undefined): value is PreviewHistoryRange => (PREVIEW_HISTORY_RANGES as readonly string[]).includes(value ?? '');
const isBookmarkAction = (value: string | undefined): value is PreviewBookmarkAction['action'] => (PREVIEW_BOOKMARK_ACTIONS as readonly string[]).includes(value ?? '');

/** Return a nonnegative integer urlOffset, zero if absent or undefined if invalid. */
function urlOffsetOf(args: Parameters<Handler>[0]): number | undefined {
  const offset = num(args, 'urlOffset');
  if (offset === undefined) return 0;
  return Number.isInteger(offset) && offset >= 0 ? offset : undefined;
}

/** List url for short addresses. Above 500 characters provide urlStart (first 200 characters, never for navigation) and urlLength. */
function urlFields(url: string): Record<string, unknown> {
  return url.length > URL_LIST_MAX ? { urlStart: url.slice(0, URL_START) + SCREEN_CUT_MARK, urlLength: url.length } : { url };
}

/** Read URLs in 2,000-character chunks, shrinking to fit limits. Mark truncated ends. The backend strips markers so AI reassembly preserves the URL. */
function urlChunk(id: string, url: string, urlOffset: number) {
  let size = URL_CHUNK;
  for (;;) {
    const end = Math.min(url.length, urlOffset + size);
    const chunk = (urlOffset > 0 ? SCREEN_CUT_MARK : '') + url.slice(urlOffset, end) + (end < url.length ? SCREEN_CUT_MARK : '');
    const data: Record<string, unknown> = { id, url: chunk, urlOffset, ...(end < url.length ? { nextUrlOffset: end } : {}) };
    if (bytes(data) <= SCREEN_COMMAND_DATA_MAX_BYTES || size <= 100) return data;
    size = Math.floor(size / 2);
  }
}

/** AI-visible history row. Include the title (100 characters) and URL for visible rows. */
function historyLine(entry: PreviewHistoryEntry) {
  const base = { id: cut(entry.id, 100), who: entry.who, at: entry.at, origin: shown(edgeOrigin(entry.origin), 200) };
  if (entry.url === undefined) return base;
  return { ...base, ...(entry.title ? { title: shown(entry.title, TITLE_MAX) } : {}), ...urlFields(entry.url) };
}

/** Read project history newest first. Use desktop list offset and limit rows to the byte budget. */
export const browserHistory: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const who = str(args, 'who');
  if (who !== undefined && !isWho(who)) return invalid('who');
  const urlOffset = urlOffsetOf(args);
  if (urlOffset === undefined) return invalid('urlOffset');
  const id = str(args, 'id');
  const query = str(args, 'query')?.trim();
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = historySource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  const base = { ...(query ? { query } : {}), ...(who ? { who } : {}), viewer: caller.sessionId };
  try {
    if (id) {
      // For URL continuation request a single row directly from the desktop. It applies viewer visibility rules and returns URLs only for visible rows.
      const page = await source.list({ id, viewer: caller.sessionId, limit: 1 });
      const found = page.entries.find(entry => entry.id === id);
      if (!found || found.url === undefined || urlOffset > found.url.length) return fail('failed', sk('browser.library.reason.gone'));
      return done(urlChunk(found.id, found.url, urlOffset));
    }
    const page = await source.list({ ...base, offset, limit: HISTORY_PAGE });
    const lines = page.entries.map(historyLine);
    const data = pagedData('history', lines, 0, {});
    if (!data) return fail('failed', st('appActions.screen.readFailed'));
    // Convert pagedData's page-relative nextOffset to a desktop list offset.
    delete data.nextOffset;
    const kept = (data.history as unknown[]).length;
    if (kept < lines.length) data.nextOffset = offset + kept;
    else if (page.nextOffset !== undefined) data.nextOffset = page.nextOffset;
    return done(data);
  } catch (reason) { return browserFailed(reason); }
};

/** Deletion IDs as JSON array text or comma-separated text. Return undefined for empty, oversized or non-string input items. */
function idsOf(text: string): string[] | undefined {
  let list: unknown;
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try { list = JSON.parse(trimmed); } catch { return undefined; }
  } else list = trimmed.split(',').map(item => item.trim());
  if (!Array.isArray(list) || !list.length || list.length > IDS_MAX) return undefined;
  const ids = list.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 100);
  return ids.length === list.length ? Array.from(new Set(ids)) : undefined;
}

/** Delete history by ids or range plus who. Preserve site data including cookies and storage. */
export const browserHistoryDelete: Handler = async (args, _pane, context) => {
  const idsText = str(args, 'ids');
  const range = str(args, 'range');
  const who = str(args, 'who');
  let target: PreviewHistoryDeleteTarget;
  if (idsText !== undefined) {
    if (range !== undefined || who !== undefined) return invalid('ids');
    const ids = idsOf(idsText);
    if (!ids) return invalid('ids');
    target = { ids };
  } else {
    if (!isRange(range)) return invalid('range');
    if (!isWho(who)) return invalid('who');
    target = { range, who };
  }
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = historySource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  if (isPreview(args)) {
    // Show only the count or period and actor on approval cards. Omit row titles and URLs.
    return previewDone('ids' in target
      ? browserText('browser.history.aiDeleteIds', { n: target.ids.length })
      : browserText('browser.history.aiDeleteRange', { range: browserText(`browser.history.range.${target.range}`), who: browserText(`browser.history.who.${target.who}`) }));
  }
  try {
    const result = await source.remove(target);
    return result.ok ? done({ removed: result.removed }) : fail('failed', sk(`browser.history.reason.${result.reason}`));
  } catch (reason) { return browserFailed(reason); }
};

/** Bookmark row with name (100 characters) and URL. For long URLs include only prefix and length. */
const bookmarkLine = (bookmark: PreviewBookmark) => ({ id: cut(bookmark.id, 100), title: shown(bookmark.title, TITLE_MAX), addedAt: bookmark.addedAt, ...urlFields(bookmark.url) });

/** Read project bookmarks from offset within the byte limit. Supply id and urlOffset to continue reading a bookmark URL. */
export const browserBookmarks: Handler = async (args, _pane, context) => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const urlOffset = urlOffsetOf(args);
  if (urlOffset === undefined) return invalid('urlOffset');
  const id = str(args, 'id');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = bookmarkSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  const list = await source.list().catch((reason: unknown) => browserFailed(reason));
  if (isFailure(list)) return list;
  if (id) {
    const found = list.find(bookmark => bookmark.id === id);
    if (!found || urlOffset > found.url.length) return fail('failed', sk('browser.bookmarks.reason.gone'));
    return done(urlChunk(found.id, found.url, urlOffset));
  }
  const data = pagedData('bookmarks', list.map(bookmarkLine), offset, { total: list.length });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

/** Add, edit or delete bookmarks. Approval summaries include only the name or fallback origin. */
export const browserBookmarkControl: Handler = async (args, _pane, context) => {
  const action = str(args, 'action');
  if (!isBookmarkAction(action)) return invalid('action');
  const id = str(args, 'id');
  const url = str(args, 'url')?.trim();
  const title = str(args, 'title');
  if (action === 'add' && !url) return invalid('url');
  if (action !== 'add' && !id) return invalid('id');
  if (action === 'update' && title === undefined && !url) return invalid('title');
  const caller = callerOf(context);
  if (isFailure(caller)) return caller;
  const source = bookmarkSource(caller.target.key);
  if (!source) return fail('failed', sk('browser.tabs.unsupported'));
  let command: PreviewBookmarkAction;
  let target = '';
  if (action === 'add') {
    command = { action, url: url!, title: cut((title ?? '').trim() || url!, 300) };
    target = shown((title ?? '').trim() || originText(url!), TITLE_MAX);
  } else {
    // For edits and deletions validate targets against the local list. Reject missing entries.
    const list = await source.list().catch((reason: unknown) => browserFailed(reason));
    if (isFailure(list)) return list;
    const found = list.find(bookmark => bookmark.id === id);
    if (!found) return fail('failed', sk('browser.bookmarks.reason.gone'));
    command = action === 'update'
      ? { action, id: id!, ...(title !== undefined ? { title: cut(title.trim(), 300) } : {}), ...(url ? { url } : {}) }
      : { action, id: id! };
    target = shown((action === 'update' && title !== undefined ? title.trim() : found.title) || originText(found.url), TITLE_MAX);
  }
  if (isPreview(args)) {
    return previewDone(action === 'add' ? browserText('browser.bookmarks.aiAdd', { target })
      : action === 'update' ? browserText('browser.bookmarks.aiUpdate', { target }) : browserText('browser.bookmarks.aiRemove', { target }));
  }
  try {
    const result = await source.control(command);
    return result.ok ? done(result.bookmark ? { id: result.bookmark.id } : undefined) : fail('failed', sk(`browser.bookmarks.reason.${result.reason}`));
  } catch (reason) { return browserFailed(reason); }
};
