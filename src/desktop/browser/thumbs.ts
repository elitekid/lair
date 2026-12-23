import type { NativeImage } from 'electron';

/**
 * Conversation chip thumbnails for preview tabs.
 * Cache 320 px wide JPEGs by key for 2 s and limit each tab to one capture per second. This module owns thumbs.
 * Use structural tab fields and inject grab and suspension checks via deps.
 */

/** Chip thumbnails use 320 px wide JPEGs, 2 s reuse per key and one capture per second per tab. */
const THUMB_WIDTH = 320;
const THUMB_QUALITY = 70;
const THUMB_REUSE_MS = 2000;
const THUMB_GAP_MS = 1000;

/** Thumbnail fields. Pass Tab from preview-browser.ts directly. */
export interface ThumbTab {
  closed: boolean;
  suspended: boolean;
  starting: boolean;
  userTurn: boolean;
  human: object | null;
  doc: number;
  shareGen: number;
  humanGen: number;
  capturing: number;
  parked: boolean;
  emuSize: { width: number; height: number } | null;
  info: { id: string; takeover?: unknown; dialog?: unknown; agentOp?: { seq: number } };
  view: { getBounds(): { width: number; height: number }; webContents: { isDestroyed(): boolean } };
}

export interface ThumbsDeps<T extends ThumbTab> {
  /** Look up a tab by ID via tabs.get in preview-browser.ts. */
  tab(tabId: string): T | undefined;
  /** Capture the tab using the existing screenshot path. */
  grab(tab: T): Promise<NativeImage>;
  /** Request a suspension check (suspender.request). */
  requestSuspend(): void;
}

export function createThumbs<T extends ThumbTab>(deps: ThumbsDeps<T>) {
  const { tab: tabOf, grab, requestSuspend } = deps;
  /** Cache the latest key and value, pending request and one-second throttle timer per tab. */
  interface ThumbEntry {
    key: string; value: { image: string; seq: number } | null; at: number; startedAt: number;
    pending: Promise<{ image: string; seq: number } | null> | null; pendingKey: string;
    timer: NodeJS.Timeout | null; wake: (() => void) | null;
  }
  const thumbs = new Map<string, ThumbEntry>();

  /** Exclude suspended, taken over, human-controlled, handed-off or closed tabs and tabs with dialogs. */
  const thumbAllowed = (tab: T): boolean =>
    !tab.closed && !tab.suspended && !tab.starting && !tab.info.takeover && !tab.userTurn && !tab.human && !tab.info.dialog && !tab.view.webContents.isDestroyed();
  /** Key: document generation | agentOp sequence | view size | sharing generation | human generation. */
  function thumbKey(tab: T): string {
    const size: { width: number; height: number } = tab.parked && tab.emuSize ? tab.emuSize : tab.view.getBounds();
    return `${tab.doc}|${tab.info.agentOp?.seq ?? 0}|${size.width}x${size.height}|${tab.shareGen}|${tab.humanGen}`;
  }
  /**
   * Use grab and resize to a 320 px wide JPEG. Wait for previous requests and space captures one second apart per tab. Closing cancels the timer.
   * Return null for empty hidden views without parking. Recheck key and state before returning and discard stale results.
   */
  async function captureThumb(tab: T, entry: ThumbEntry, key: string, before: Promise<unknown> | null): Promise<{ image: string; seq: number } | null> {
    if (before) await before.catch(() => undefined);
    const wait = entry.startedAt + THUMB_GAP_MS - Date.now();
    if (wait > 0) {
      await new Promise<void>(done => {
        entry.wake = done;
        entry.timer = setTimeout(() => { entry.timer = null; done(); }, wait);
      });
      entry.wake = null;
      if (thumbs.get(tab.info.id) !== entry) return null;
    }
    if (!thumbAllowed(tab) || thumbKey(tab) !== key) return null;
    entry.startedAt = Date.now();
    const seq = tab.info.agentOp?.seq ?? 0;
    let value: { image: string; seq: number } | null = null;
    tab.capturing++;
    try {
      const image = await grab(tab);
      if (!image.isEmpty()) {
        const scaled = image.getSize().width > THUMB_WIDTH ? image.resize({ width: THUMB_WIDTH, quality: 'good' }) : image;
        value = { image: `data:image/jpeg;base64,${scaled.toJPEG(THUMB_QUALITY).toString('base64')}`, seq };
      }
    } catch { value = null; } finally { tab.capturing--; requestSuspend(); }
    if (thumbs.get(tab.info.id) !== entry || !thumbAllowed(tab) || thumbKey(tab) !== key) return null;
    entry.key = key;
    entry.value = value;
    entry.at = Date.now();
    return value;
  }
  /** Reuse matching keys for 2 s and coalesce pending requests. */
  function thumbOf(tabId: string): Promise<{ image: string; seq: number } | null> {
    const tab = tabOf(tabId);
    if (!tab || !thumbAllowed(tab)) return Promise.resolve(null);
    const key = thumbKey(tab);
    let entry = thumbs.get(tabId);
    if (!entry) {
      entry = { key: '', value: null, at: 0, startedAt: 0, pending: null, pendingKey: '', timer: null, wake: null };
      thumbs.set(tabId, entry);
    }
    if (entry.pending && entry.pendingKey === key) return entry.pending;
    if (!entry.pending && entry.key === key && Date.now() - entry.at < THUMB_REUSE_MS) return Promise.resolve(entry.value);
    const mine = entry;
    const run = captureThumb(tab, mine, key, mine.pending);
    mine.pending = run;
    mine.pendingKey = key;
    void run.then(() => { if (mine.pending === run) mine.pending = null; }, () => { if (mine.pending === run) mine.pending = null; });
    return run;
  }
  /** On tab closure, clear the cache, cancel the timer and resolve waiting requests with null. */
  function dropThumb(tabId: string): void {
    const entry = thumbs.get(tabId);
    if (!entry) return;
    thumbs.delete(tabId);
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    entry.wake?.();
  }

  return { thumbOf, drop: dropThumb };
}
