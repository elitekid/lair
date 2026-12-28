import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';
import type { PreviewBookmark, PreviewBookmarkControlResult, PreviewBookmarksChange } from '../../shared/preview-tab';

/**
 * Per-project bookmarks.
 * Read each project file synchronously on first use. Write only that file synchronously and atomically on changes given the 500-item limit and interactive frequency.
 * Block edits after read failures or damaged contents to protect originals. Roll back memory changes on write failure.
 */

const VERSION = 1;
const LIMIT = 500;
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

/** broken protects an existing unreadable or damaged file by rejecting edits. */
interface ScopeRecord { projectKey: string; items: PreviewBookmark[]; broken: boolean }

/** Return normalized href for eligible URLs or a refusal reason. */
function normalize(raw: string): { href: string } | { reason: 'too-long' | 'unsupported' } {
  if (raw.length > BOOKMARK_URL_LIMIT) return { reason: 'too-long' };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { reason: 'unsupported' };
    if (parsed.username || parsed.password) return { reason: 'unsupported' };
    if (parsed.href.length > BOOKMARK_URL_LIMIT) return { reason: 'too-long' };
    return { href: parsed.href };
  } catch { return { reason: 'unsupported' }; }
}

const clipTitle = (title: string): string => title.length > BOOKMARK_TITLE_LIMIT ? title.slice(0, BOOKMARK_TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '') : title;

function readItem(value: unknown): PreviewBookmark | null {
  const row = value as Partial<PreviewBookmark> | null;
  if (!row || typeof row.id !== 'string' || typeof row.url !== 'string' || row.url.length > BOOKMARK_URL_LIMIT || typeof row.title !== 'string'
    || typeof row.addedAt !== 'number' || !Number.isFinite(row.addedAt)) return null;
  return { id: row.id, url: row.url, title: clipTitle(row.title), addedAt: row.addedAt };
}

export function createBookmarkStore(deps: BookmarkStoreDeps): BookmarkStore {
  const now = deps.now ?? Date.now;
  const scopes = new Map<string, ScopeRecord>();
  let disposed = false;

  const fileOf = (scope: string): string => join(deps.directory, `${createHash('sha256').update(scope).digest('hex').slice(0, 32)}.json`);

  /** Read synchronously once on first use. Start empty for missing files. For unreadable, unknown or partly damaged files also block edits. */
  function open(scope: string, projectKey: string): ScopeRecord {
    const known = scopes.get(scope);
    if (known) return known;
    const record: ScopeRecord = { projectKey, items: [], broken: false };
    try {
      const stored = readStoredJson(fileOf(scope));
      if (stored !== undefined) {
        const raw = stored as { v?: unknown; items?: unknown } | null;
        if (raw && raw.v === VERSION && Array.isArray(raw.items)) {
          const seen = new Set<string>();
          for (const value of raw.items) {
            const item = readItem(value);
            if (!item || seen.has(item.url) || record.items.length >= LIMIT) { record.broken = true; continue; }
            seen.add(item.url);
            record.items.push(item);
          }
          if (record.broken) deps.log('북마크 파일의 일부가 올바르지 않아 원본을 지키려고 바꾸기를 막았어');
        } else {
          record.broken = true;
          deps.log('북마크 파일의 모양을 알 수 없어 원본을 지키려고 바꾸기를 막았어');
        }
        if (record.broken) deps.log(new StoredFileUnreadableError(fileOf(scope)).message);
      }
    } catch (error) {
      record.broken = true;
      deps.log(`북마크를 읽지 못해 원본을 지키려고 바꾸기를 막았어 · ${(error as Error)?.message ?? error}`);
    }
    scopes.set(scope, record);
    return record;
  }

  /** Write the project file immediately via temporary file and rename. */
  function save(scope: string, record: ScopeRecord): boolean {
    const file = fileOf(scope);
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(deps.directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ v: VERSION, scope, projectKey: record.projectKey, items: record.items }), { mode: 0o600 });
      renameSync(temporary, file);
      return true;
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* Ignore missing temporary files. */ }
      deps.log(`북마크를 쓰지 못했어 · ${(error as Error)?.message ?? error}`);
      return false;
    }
  }

  /** Persist changes before notifying. Restore the previous list on failure. */
  function commit(scope: string, record: ScopeRecord, before: PreviewBookmark[]): boolean {
    if (!save(scope, record)) {
      record.items = before;
      return false;
    }
    deps.send({ projectKey: record.projectKey, bookmarks: record.items.map(item => ({ ...item })) });
    return true;
  }
  const snapshot = (record: ScopeRecord): PreviewBookmark[] => record.items.map(item => ({ ...item }));

  return {
    list(scope, projectKey) {
      if (disposed) return [];
      return open(scope, projectKey).items.map(item => ({ ...item }));
    },

    add(scope, projectKey, url, title) {
      if (disposed) return { ok: false, reason: 'failed' };
      const target = normalize(url);
      if ('reason' in target) return { ok: false, reason: target.reason };
      const record = open(scope, projectKey);
      const same = record.items.find(item => item.url === target.href);
      if (same) return { ok: true, bookmark: { ...same } };
      if (record.broken) return { ok: false, reason: 'unavailable' };
      if (record.items.length >= LIMIT) return { ok: false, reason: 'full' };
      const before = snapshot(record);
      const item: PreviewBookmark = { id: randomUUID(), url: target.href, title: clipTitle(title), addedAt: now() };
      record.items.push(item);
      if (!commit(scope, record, before)) return { ok: false, reason: 'save-failed' };
      return { ok: true, bookmark: { ...item } };
    },

    update(scope, projectKey, id, change) {
      if (disposed) return { ok: false, reason: 'failed' };
      const record = open(scope, projectKey);
      const item = record.items.find(each => each.id === id);
      if (!item) return { ok: false, reason: 'gone' };
      let href = item.url;
      if (change.url !== undefined) {
        const target = normalize(change.url);
        if ('reason' in target) return { ok: false, reason: target.reason };
        if (record.items.some(each => each !== item && each.url === target.href)) return { ok: false, reason: 'duplicate' };
        href = target.href;
      }
      const title = change.title === undefined ? item.title : clipTitle(change.title);
      if (href !== item.url || title !== item.title) {
        if (record.broken) return { ok: false, reason: 'unavailable' };
        const before = snapshot(record);
        item.url = href;
        item.title = title;
        if (!commit(scope, record, before)) return { ok: false, reason: 'save-failed' };
        const saved = record.items.find(each => each.id === id);
        return { ok: true, bookmark: { ...(saved ?? item) } };
      }
      return { ok: true, bookmark: { ...item } };
    },

    remove(scope, projectKey, id) {
      if (disposed) return { ok: false, reason: 'failed' };
      const record = open(scope, projectKey);
      const index = record.items.findIndex(each => each.id === id);
      if (index < 0) return { ok: false, reason: 'gone' };
      if (record.broken) return { ok: false, reason: 'unavailable' };
      const before = snapshot(record);
      record.items.splice(index, 1);
      if (!commit(scope, record, before)) return { ok: false, reason: 'save-failed' };
      return { ok: true };
    },

    // Immediate writes leave no pending writes or timers.
    dispose() {
      disposed = true;
    },
  };
}
