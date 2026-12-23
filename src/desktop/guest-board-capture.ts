import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { BOARD_IMAGE_MAX_BYTES, BOARD_THUMB_MAX_BYTES, type BoardCard, type BoardChange, type BoardImageInput, type BoardSummary } from '../shared/contracts';
import { BOARD_WEB_UPLOAD_SOURCES, type BoardDragItem } from '../shared/board-types';
import { uiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { dragItemsOf, type CaptureRoute } from './board-capture-ipc';
import type { BoardBrowserShot } from './preview-browser';
import type { GuestConnection } from './remote-guest';
import type { Send } from './targets/send';
import type { PageContext } from './targets/window-registry';

// Guest windows capture or record local displays, windows and browser tabs and upload to the connected host's board.
// Share the board-capture-ipc.ts handler (channel target 'app') with local windows. Use this route for nonlocal requesting pages.
// Upload with purpose 'board'. Keep separate drag copy directories and download queues per hostId.
const BOARD_ID = /^[0-9a-f-]{36}$/i;
const CLIP_FILE = /^[0-9a-f-]{36}\.clip$/i;
/** Concurrent original downloads for drag operations per host. */
const DRAG_WORKERS = 3;

export interface GuestBoardCaptureDependencies {
  dataDirectory: string;
  /** Connection for hostId, or null if absent. */
  connection(hostId: string): GuestConnection | null;
  /** Notify only the requesting page of uploaded cards. Skip vanished or re-registered pages. */
  send: Pick<Send, 'toOwner' | 'raise'>;
  /** Is the app closing? */
  isClosing(): boolean;
  log(line: string): void;
}

export interface GuestBoardCapture {
  /** Bind uploads to the requesting page's host connection once at capture or recording start. */
  route(ctx: PageContext): CaptureRoute;
  /** Prefetch selected originals into the host directory. Return whether all are ready. */
  prepareDrag(ctx: PageContext, items: unknown): Promise<boolean>;
  /** Return only drag-ready paths without reading disk. */
  dragFiles(ctx: PageContext, items: BoardDragItem[]): string[];
  /** Check image or video uploads for a given initiating page, or all pages during shutdown. */
  busy(ctx?: PageContext): boolean;
  /** On shutdown release download queues and asynchronously remove drag copies. */
  dispose(): void;
}

const bytesOf = (value: Uint8Array): Buffer => Buffer.from(value.buffer, value.byteOffset, value.byteLength);

/** Drag copy directory and download queue for one host. */
interface DragCache {
  prepare(items: BoardDragItem[]): Promise<boolean>;
  files(items: BoardDragItem[]): string[];
  /** Release the queue and remove the directory. */
  close(): Promise<void>;
}

export function createGuestBoardCapture(deps: GuestBoardCaptureDependencies): GuestBoardCapture {
  const guard = (): void => { if (deps.isClosing()) throw new Error(t('desktop.quitting')); };
  const connect = (hostId: string): GuestConnection => {
    const connection = deps.connection(hostId);
    if (!connection) throw new Error(t('desktop.remote.notConnected'));
    return connection;
  };

  /** Notify the requesting renderer immediately as in local publish toSender. Skip vanished pages. The host notifies other windows and devices. */
  const announce = (ctx: PageContext, card: BoardCard, viaShortcut?: boolean): void => {
    const change: BoardChange = { boardId: card.boardId, revision: 0, cardIds: [card.id],
      ...(card.kind === 'image' && !card.hasThumb ? { needThumb: { version: card.version, pxW: card.pxW, pxH: card.pxH } } : {}), ...(viaShortcut ? { viaShortcut: true as const } : {}) };
    deps.send.toOwner(ctx, 'lair:boards-changed', change);
    if (viaShortcut) deps.send.raise(ctx);
  };
  const cardOf = (value: unknown): BoardCard => {
    const card = value as BoardCard | null;
    if (!card || typeof card.id !== 'string' || typeof card.boardId !== 'string') throw new Error(t('desktop.screen.untrusted'));
    return card;
  };

  /** Count active image and video uploads by initiating pageId. Shutdown waits for all uploads. Window closure and switching wait only for that page. */
  const uploading = new Map<number, number>();
  const counted = async <T>(ctx: PageContext, run: () => Promise<T>): Promise<T> => {
    uploading.set(ctx.pageId, (uploading.get(ctx.pageId) ?? 0) + 1);
    try { return await run(); } finally {
      const left = (uploading.get(ctx.pageId) ?? 1) - 1;
      if (left > 0) uploading.set(ctx.pageId, left); else uploading.delete(ctx.pageId);
    }
  };

  const uploadImage = (ctx: PageContext, boardId: unknown, input: BoardImageInput, viaShortcut?: boolean): Promise<BoardCard> => counted(ctx, () => uploadImageNow(ctx, boardId, input, viaShortcut));
  const uploadImageNow = async (ctx: PageContext, boardId: unknown, input: BoardImageInput, viaShortcut?: boolean): Promise<BoardCard> => {
    guard();
    const source = BOARD_WEB_UPLOAD_SOURCES.find(candidate => candidate === input.source);
    if (typeof boardId !== 'string' || !BOARD_ID.test(boardId) || !source
      || input.original.byteLength < 1 || input.original.byteLength > BOARD_IMAGE_MAX_BYTES) throw new Error(t('desktop.screen.untrusted'));
    const thumb = input.thumb && input.thumb.byteLength > 0 && input.thumb.byteLength <= BOARD_THUMB_MAX_BYTES ? bytesOf(input.thumb) : null;
    const place: { x?: number; y?: number; w?: number; h?: number } = {};
    for (const name of ['x', 'y', 'w', 'h'] as const) {
      const value = input[name];
      if (typeof value === 'number' && Number.isFinite(value)) place[name] = value;
    }
    const card = cardOf(await connect(ctx.targetId).uploadBoardImage(boardId, { original: bytesOf(input.original), thumb, pxW: input.pxW, pxH: input.pxH, source, ...place }));
    announce(ctx, card, viaShortcut);
    return card;
  };

  // Upload the entire recorder .clip from <data>/boards/.incoming and remove the local file even on failure.
  const uploadClip = (ctx: PageContext, boardId: string, file: string, viaShortcut?: boolean): Promise<BoardCard> => counted(ctx, () => uploadClipNow(ctx, boardId, file, viaShortcut));
  const uploadClipNow = async (ctx: PageContext, boardId: string, file: string, viaShortcut?: boolean): Promise<BoardCard> => {
    guard();
    if (!BOARD_ID.test(boardId) || !CLIP_FILE.test(file)) throw new Error(t('desktop.screen.untrusted'));
    const path = join(deps.dataDirectory, 'boards', '.incoming', file);
    try {
      const info = await stat(path);
      const card = cardOf(await connect(ctx.targetId).uploadBoardClip(boardId, path, info.size));
      announce(ctx, card, viaShortcut);
      return card;
    } finally {
      await unlink(path).catch(failure => { if ((failure as NodeJS.ErrnoException)?.code !== 'ENOENT') deps.log(`board clip cleanup failed · ${(failure as Error)?.message ?? failure}`); });
    }
  };

  // Asynchronously clear only .clip files left by interrupted runs. finally cleans up failed uploads.
  const incoming = join(deps.dataDirectory, 'boards', '.incoming');
  // Restrict cleanup to earlier mtimes to protect recordings saved during this run.
  const startedAt = Date.now();
  void readdir(incoming).then(names => Promise.all(names.filter(name => /\.clip$/i.test(name)).map(async name => {
    const file = join(incoming, name);
    try {
      const info = await stat(file);
      if (info.mtimeMs < startedAt) await unlink(file);
    } catch { /* Ignore missing or unreadable files. */ }
  })))
    .catch(failure => { if ((failure as NodeJS.ErrnoException)?.code !== 'ENOENT') deps.log(`board clip startup cleanup failed · ${(failure as Error)?.message ?? failure}`); });

  let closed = false;
  const caches = new Map<string, DragCache>();

  // Prefetch selected host originals into <data>/board-drag/<hostId>/<cardId>-<version>.png. Drag only ready files.
  const dragCacheOf = (hostId: string): DragCache => {
    const existing = caches.get(hostId);
    if (existing) return existing;
    const dragRoot = join(deps.dataDirectory, 'board-drag', hostId.replace(/[^0-9a-f-]/gi, '') || 'host');
    const fileOf = (item: BoardDragItem): string => join(dragRoot, `${item.cardId}-${item.version}.png`);
    const ready = new Set<string>();
    const inflight = new Map<string, Promise<void>>();
    const clearDragFolder = (): Promise<void> => rm(dragRoot, { recursive: true, force: true })
      .catch(failure => deps.log(`board drag cleanup failed · ${(failure as Error)?.message ?? failure}`));
    // On first host use remove stale copies from previous runs before starting downloads.
    const startupClear = clearDragFolder();

    // Track only successfully placed files in ready. Retry failures on the next request.
    const download = async (item: BoardDragItem): Promise<void> => {
      const path = fileOf(item);
      await startupClear;
      if (closed) return;
      if (await stat(path).then(info => info.isFile(), () => false)) { ready.add(path); return; }
      // Versions are immutable. The same card ID and version always identify the same bytes.
      const upstream = await connect(hostId).fetchBoardImage(`/lair/board/${item.cardId}/${item.version}/original`);
      if (upstream.statusCode !== 200) { upstream.resume(); throw new Error(`HTTP ${upstream.statusCode}`); }
      await mkdir(dragRoot, { recursive: true, mode: 0o700 });
      const part = `${path}.${randomUUID()}.part`;
      try {
        await pipeline(upstream, createWriteStream(part, { flags: 'wx', mode: 0o600 }));
        await rename(part, path);
        ready.add(path);
      } catch (error) {
        await rm(part, { force: true }).catch(() => undefined);
        throw error;
      }
    };

    // Use one download queue per host. Replace pending items with the latest selection and let active downloads finish.
    interface Waiting { item: BoardDragItem; path: string; done: Promise<void>; release(): void }
    let waiting: Waiting[] = [];
    let active = 0;
    const pump = (): void => {
      while (active < DRAG_WORKERS && waiting.length) {
        const next = waiting.shift()!;
        active++;
        const job = download(next.item)
          .catch(failure => deps.log(`board drag prepare failed · ${(failure as Error)?.message ?? failure}`))
          .finally(() => { active--; inflight.delete(next.path); next.release(); pump(); });
        inflight.set(next.path, job);
      }
    };
    const settle = (): void => { for (const entry of waiting) entry.release(); waiting = []; };

    const cache: DragCache = {
      // Return whether all requested cards are ready. Otherwise the renderer retries later.
      prepare: async valid => {
        const wanted = new Map<string, BoardDragItem>();
        for (const item of valid) wanted.set(fileOf(item), item);
        const kept: Waiting[] = [];
        const waits: Promise<void>[] = [];
        for (const [path, item] of wanted) {
          if (ready.has(path)) continue;
          const running = inflight.get(path);
          if (running) { waits.push(running); continue; }
          const old = waiting.find(entry => entry.path === path);
          if (old) { kept.push(old); waits.push(old.done); continue; }
          let release = (): void => undefined;
          const done = new Promise<void>(resolve => { release = resolve; });
          kept.push({ item, path, done, release });
          waits.push(done);
        }
        for (const entry of waiting) if (!kept.includes(entry)) entry.release();
        waiting = kept;
        pump();
        await Promise.all(waits);
        return [...wanted.keys()].every(path => ready.has(path));
      },
      files: items => items.map(fileOf).filter(path => ready.has(path)),
      close: () => { settle(); return clearDragFolder(); },
    };
    caches.set(hostId, cache);
    return cache;
  };

  return {
    route: ctx => ({
      targetId: ctx.targetId,
      listBoards: async () => await connect(ctx.targetId).call('lair:boards-list', [uiLanguage()], { mutate: false }) as BoardSummary[],
      addImage: (boardId, input, viaShortcut) => uploadImage(ctx, boardId, input, viaShortcut),
      addBrowserShot: (boardId, shot: BoardBrowserShot) => uploadImage(ctx, boardId, { original: shot.original, thumb: shot.thumb, pxW: shot.pxW, pxH: shot.pxH, source: 'browser' }),
      addClip: (boardId, file, viaShortcut) => uploadClip(ctx, boardId, file, viaShortcut),
    }),
    prepareDrag: async (ctx, items) => {
      const valid = dragItemsOf(items);
      if (!valid || closed) return false;
      return dragCacheOf(ctx.targetId).prepare(valid);
    },
    dragFiles: (ctx, items) => caches.get(ctx.targetId)?.files(items) ?? [],
    busy: ctx => ctx ? (uploading.get(ctx.pageId) ?? 0) > 0 : uploading.size > 0,
    dispose: () => { closed = true; for (const cache of caches.values()) void cache.close(); caches.clear(); },
  };
}
