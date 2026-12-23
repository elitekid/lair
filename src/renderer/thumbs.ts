import type { FileTarget, SessionFileItem } from '../shared/contracts.js';

/**
 * Cache thumbnail URLs or null for unavailable results up to the limit.
 * Share in-flight requests for the same key. Callers own request and concurrency limits, observers and display conditions.
 * Both screens also share showThumb for card images.
 */
export interface ThumbCache {
  /** Return undefined on a miss and null for a cached failure. Promote hits in recency mode. */
  get(key: string): string | null | undefined;
  /** Check membership without promoting the entry. */
  has(key: string): boolean;
  /** Cache a result and evict the oldest on overflow. */
  set(key: string, url: string | null): void;
  /** Await the pending request for this key or call read. Cache on completion unless cleared in the meantime. */
  load(key: string, read: () => Promise<string | null>): Promise<string | null>;
  /** Evict one entry without affecting pending requests. */
  delete(key: string): void;
  /** Evict all entries matching a broken image URL without affecting pending requests. */
  forgetUrl(url: string): void;
  /** Clear cached results and pending markers. Previously started requests cannot cache their results on completion. */
  clear(): void;
}

/**
 * With recent enabled, reads promote entries for least-recently-used eviction. Otherwise evict in insertion order.
 * With keepNull disabled, load skips caching null so the next call retries. Cache null by default.
 */
export function createThumbCache(limit: number, recent: boolean, keepNull = true): ThumbCache {
  const urls = new Map<string, string | null>();
  const pending = new Map<string, Promise<string | null>>();
  let generation = 0;
  const set = (key: string, url: string | null) => {
    urls.delete(key);
    urls.set(key, url);
    if (urls.size > limit) urls.delete(urls.keys().next().value!);
  };
  return {
    get(key) {
      if (!urls.has(key)) return undefined;
      const url = urls.get(key)!;
      if (recent) set(key, url);
      return url;
    },
    has: key => urls.has(key),
    set,
    load(key, read) {
      const waiting = pending.get(key);
      if (waiting) return waiting;
      const started = generation;
      const loading = read().catch(() => null);
      pending.set(key, loading);
      void loading.then(url => {
        // After a clear, discard stale results without removing any newer request for the same key.
        if (started !== generation) return;
        pending.delete(key);
        if (url || keepNull) set(key, url);
      });
      return loading;
    },
    delete: key => { urls.delete(key); },
    forgetUrl(url) {
      for (const [key, value] of urls) {
        if (value === url) urls.delete(key);
      }
    },
    clear() {
      urls.clear();
      pending.clear();
      generation += 1;
    },
  };
}

/**
 * File thumbnail key for task materials and the file browser. Refetch on size changes. Keep separate caches per screen
 * to prevent mutual eviction and extra requests when switching screens.
 */
export const fileThumbKey = (item: SessionFileItem) => [item.kind, item.sessionId, item.turnId ?? '', item.attachmentId ?? item.path, item.size ?? ''].join('\n');

const FAILED_THUMB_MS = 5 * 60_000;
/** Cache missing result images for only one minute, matching whenThumb refresh, since result files unlike sent attachments can be recreated at the same path. */
const FAILED_RESULT_THUMB_MS = 60_000;
const FAILED_THUMB_LIMIT = 2000;
const failedThumbs = new Map<string, number>();

/**
 * Fetch answer and result card thumbnails. Suppress repeat calls for five minutes when the host reports no image (null or empty).
 * Avoid repeated requests and host rejection logs when reopening conversations with old references to deleted images. Allow retries after five minutes
 * or one minute for result files in case files reappear. Never cache successes or rejected calls such as temporary disconnections.
 * Return null on rejection and retry next time. Compare times only on invocation without timers or subscriptions.
 */
export async function fileThumbnailRemembered(target: FileTarget, live = false): Promise<string | null> {
  const key = JSON.stringify(target);
  const failedAt = failedThumbs.get(key);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < ('attachmentId' in target && !live ? FAILED_THUMB_MS : FAILED_RESULT_THUMB_MS)) return null;
    failedThumbs.delete(key);
  }
  let url: string | null;
  try {
    url = await window.lair.fileThumbnail(target);
  } catch {
    return null;
  }
  if (!url) {
    failedThumbs.delete(key);
    failedThumbs.set(key, Date.now());
    if (failedThumbs.size > FAILED_THUMB_LIMIT) failedThumbs.delete(failedThumbs.keys().next().value!);
    return null;
  }
  failedThumbs.delete(key);
  return url;
}

/**
 * Fill task material and file browser cards with thumbnails. On missing or broken images retain the type icon and hide the play marker (thumb-failed).
 * Optional onFail lets the caller restore a removed icon for a broken image. Otherwise preserve existing behavior.
 */
export function showThumb(box: HTMLElement, url: string | null, video: boolean, onFail?: () => void) {
  if (!url) { box.classList.add('thumb-failed'); return; }
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.addEventListener('error', () => {
    img.remove();
    box.classList.remove('has-thumb', 'has-play');
    box.classList.add('thumb-failed');
    onFail?.();
  }, { once: true });
  img.src = url;
  box.append(img);
  box.classList.add('has-thumb');
  if (video) box.classList.add('has-play');
}
