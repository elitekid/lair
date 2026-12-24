import { protocol, type CustomScheme, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Origin } from '../host/request-gate';
import { BOARD_THUMB_MAX_BYTES, type BoardCard, type BoardChange, type BoardImageInput, type BoardSummary } from '../shared/contracts';
import { boardChanges } from '../logic/board-changes';
import { t } from '../shared/i18n/desktop';
import { uiLanguage } from '../shared/i18n/core';
import { BOARD_CHANNELS, BOARD_THUMB_CHANNELS } from '../shared/requests/boards';
import { BOARD_FILE_VARIANTS, type BoardFileVariant } from '../shared/board-video';
import type { IpcChannel } from '../shared/ipc-channels';
import { CARD_ID, registerBoardCapture, VERSION_MAX, type BoardCaptureShortcut, type CaptureRoute } from './board-capture-ipc';
import { readBoardImageFile } from './board-image-file';
import { createGuestBoardCapture } from './guest-board-capture';
import type { IpcRegister } from './ipc-register';
import { type BoardBrowserShot, type PreviewBrowser } from './preview-browser';
import type { GuestConnection } from './remote-guest';
import type { Send } from './targets/send';
import type { PageContext } from './targets/window-registry';

// Desktop board integration. Startup registers only the scheme and IPC without timers, watchers or disk reads.
// The main process streams images asynchronously from fixed paths without backend round trips.
const SCHEME = 'lair-board';
/** Pass originals at or above this size as files instead of bytes. */
const INCOMING_MIN_BYTES = 8 * 1024 * 1024;

/** The main process registers scheme privileges alongside other schemes once before app readiness. */
export const BOARD_SCHEME: CustomScheme = { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } };

/** Fetch host images over the pinned target connection. Video variants carry range, if-range and cancellation. */
type RemoteFetcher = (path: string, headers?: { range?: string; ifRange?: string }, signal?: AbortSignal) => Promise<Response>;
/** Shared memory limit across remote image handlers. Map insertion order tracks LRU. */
const REMOTE_IMAGE_CACHE_MAX = 64 * 1024 * 1024;
const REMOTE_IMAGE_ITEM_MAX = 8 * 1024 * 1024;
/** Prefix keys with handler ownership tokens to isolate identical card IDs across targets and recreated handlers. */
const remoteImages = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>();
let remoteTotal = 0;
/** clear evicts this handler's entries only. dispose also prevents future caching. */
type RemoteBoardHandler = ((request: Request) => Promise<Response>) & { clear(): void; dispose(): void };

function imageResponse(bytes: Uint8Array<ArrayBuffer>, type: string): Response {
  return new Response(bytes, { status: 200, headers: {
    'Content-Type': type, 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*' } });
}

function notFound(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

/** Stream video variants marked stream via range requests outside the remote image cache. */
const streamed = (variant: BoardFileVariant): boolean => 'stream' in BOARD_FILE_VARIANTS[variant];

type BoardFileTarget = { id: string; version: number; variant: BoardFileVariant };

/** Validate card ID, version and BOARD_FILE_VARIANTS membership. Return null for malformed input. */
function parts(url: URL): BoardFileTarget | null {
  if (url.hostname !== 'c') return null;
  const [, id, version, variant, extra] = url.pathname.split('/');
  if (extra !== undefined || !id || !CARD_ID.test(id) || !version || !/^\d{1,7}$/.test(version)) return null;
  const number = Number(version);
  if (number < 1 || number > VERSION_MAX || !variant || !Object.hasOwn(BOARD_FILE_VARIANTS, variant)) return null;
  return { id, version: number, variant: variant as BoardFileVariant };
}

async function serveLocal(root: string, target: BoardFileTarget, request: Request): Promise<Response> {
  const file = BOARD_FILE_VARIANTS[target.variant];
  let handle: FileHandle;
  // Reject symlinks at the boards root or card directory.
  try {
    // Recheck the root on every request against runtime symlink swaps. Each image requires two lstat calls.
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) return notFound();
    const folder = await lstat(join(root, target.id));
    if (!folder.isDirectory() || folder.isSymbolicLink()) return notFound();
  } catch { return notFound(); }
  // Windows lacks O_NOFOLLOW.
  try { handle = await open(join(root, target.id, `${target.version}-${file.suffix}`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return notFound(); }
  let streaming = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return notFound();
    if (streamed(target.variant)) {
      // Handle video Range and If-Range like remote streamFile in src/remote/runtime.ts.
      const size = stat.size;
      const tag = `"${size}-${Math.trunc(stat.mtimeMs)}"`;
      const header = request.headers.get('range')?.trim() ?? '';
      const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header) : null;
      const ifRange = request.headers.get('if-range');
      // Send the full file on If-Range mismatch. Ignore malformed Range.
      const ranged = Boolean(match) && (ifRange === null || ifRange === tag);
      let start = 0;
      let end = size - 1;
      if (ranged && match) {
        if (match[1] === '') start = Math.max(0, size - Number(match[2] || 0));
        else { start = Number(match[1]); if (match[2] !== '') end = Math.min(Number(match[2]), size - 1); }
        if ((match[1] === '' && !Number(match[2] || 0)) || !(start <= end) || start >= size) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
        }
      }
      const headers: Record<string, string> = { 'Content-Type': file.type, 'Content-Length': String(size ? end - start + 1 : 0), 'Accept-Ranges': 'bytes',
        'Cache-Control': 'max-age=31536000, immutable', ETag: tag, 'Access-Control-Allow-Origin': '*' };
      if (ranged) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      if (!size) return new Response(null, { status: 200, headers });
      const part = Readable.toWeb(handle.createReadStream({ start, end })) as WebReadableStream<Uint8Array>;
      streaming = true;
      return new Response(part as unknown as ReadableStream<Uint8Array>, { status: ranged ? 206 : 200, headers });
    }
    // Renderer cancellation closes the stream and its file.
    const body = Readable.toWeb(handle.createReadStream()) as WebReadableStream<Uint8Array>;
    streaming = true;
    return new Response(body as unknown as ReadableStream<Uint8Array>, { status: 200, headers: {
      // Allow * because only the default app session exposes this scheme, browser tabs use another partition and card UUIDs are unpredictable.
      'Content-Type': file.type, 'Content-Length': String(stat.size), 'Cache-Control': 'max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*' } });
  } catch { return notFound(); }
  finally { if (!streaming) await handle.close().catch(() => undefined); }
}

let protocolReady = false;

/**
 * Register local-only lair-board URLs on the default app session. Browser tabs in other partitions cannot read them.
 * targets/target-sessions.ts installs createRemoteBoardHandler handlers on connected target sessions.
 */
export function registerBoardProtocol(dataDirectory: string): void {
  if (protocolReady) return;
  protocolReady = true;
  const root = join(dataDirectory, 'boards');
  protocol.handle(SCHEME, async request => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { 'Cache-Control': 'no-store' } });
    let target: ReturnType<typeof parts>;
    try { target = parts(new URL(request.url)); } catch { return notFound(); }
    if (!target) return notFound();
    return serveLocal(root, target, request);
  });
}

/**
 * Connected lair-board handlers use a target-bound fetcher and tag images with ownership tokens in a module cache capped across all remote targets.
 * Create one per target without global configuration. Register via session.protocol.handle and fail on disconnection without local fallback.
 */
export function createRemoteBoardHandler(fetcher: RemoteFetcher): RemoteBoardHandler {
  const owner = randomUUID();
  let generation = 0;
  let disposed = false;
  const handler = async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { 'Cache-Control': 'no-store' } });
    let target: ReturnType<typeof parts>;
    try { target = parts(new URL(request.url)); } catch { return notFound(); }
    if (!target) return notFound();
    const key = `${owner}/${target.id}/${target.version}/${target.variant}`;
    const cacheable = !streamed(target.variant);
    const started = generation;
    const hit = cacheable ? remoteImages.get(key) : undefined;
    if (hit) {
      remoteImages.delete(key);
      remoteImages.set(key, hit);
      return imageResponse(hit.bytes, hit.type);
    }
    try {
      const path = `/lair/board/${target.id}/${target.version}/${target.variant}`;
      if (!cacheable) {
        // Forward video range headers and preserve host 200, 206 or 416 responses and range and cache headers. Cancelling a started body cancels the host request.
        // Forward the signal, though Electron 44 omits protocol cancellation propagation. Before headers arrive, cancelled requests still await host response as with Blob downloads.
        const range = request.headers.get('range');
        const ifRange = request.headers.get('if-range');
        const upstream = await fetcher(path, { ...(range ? { range } : {}), ...(ifRange ? { ifRange } : {}) }, request.signal);
        if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) { await upstream.body?.cancel().catch(() => undefined); return notFound(); }
        const headers = new Headers({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        for (const name of ['content-range', 'accept-ranges', 'content-length', 'content-type', 'etag', 'cache-control']) {
          const value = upstream.headers.get(name);
          if (value !== null) headers.set(name, value);
        }
        if (upstream.status === 416) { headers.set('Cache-Control', 'no-store'); await upstream.body?.cancel().catch(() => undefined); headers.delete('content-length'); return new Response(null, { status: 416, headers }); }
        return new Response(upstream.body, { status: upstream.status, headers });
      }
      const upstream = await fetcher(path);
      if (!upstream.ok) return notFound();
      const length = Number(upstream.headers.get('content-length'));
      if (cacheable && upstream.headers.has('content-length') && length <= REMOTE_IMAGE_ITEM_MAX) {
        const bytes = new Uint8Array(await upstream.arrayBuffer());
        const type = upstream.headers.get('content-type') ?? 'application/octet-stream';
        // Skip caching if cleared or disposed during fetch.
        if (bytes.byteLength <= REMOTE_IMAGE_ITEM_MAX && !disposed && generation === started) {
          const same = remoteImages.get(key);
          if (same) { remoteImages.delete(key); remoteTotal -= same.bytes.byteLength; }
          remoteImages.set(key, { bytes, type });
          remoteTotal += bytes.byteLength;
          for (const [oldest, value] of remoteImages) {
            if (remoteTotal <= REMOTE_IMAGE_CACHE_MAX) break;
            remoteImages.delete(oldest);
            remoteTotal -= value.bytes.byteLength;
          }
        }
        return imageResponse(bytes, type);
      }
      const headers = new Headers(upstream.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch { return notFound(); }
  };
  /** Remove owned entries only and advance the generation so earlier requests cannot repopulate the shared cache. */
  const clear = (): void => {
    generation += 1;
    const prefix = `${owner}/`;
    for (const [key, value] of remoteImages) {
      if (!key.startsWith(prefix)) continue;
      remoteImages.delete(key);
      remoteTotal -= value.bytes.byteLength;
    }
  };
  const dispose = (): void => { disposed = true; clear(); };
  return Object.assign(handler, { clear, dispose });
}

// ---- IPC ----

/** Map channels to backend requests. Existing import-image uses paste validation. */
const REQUESTS: Record<string, (args: unknown[]) => unknown> = {
  'lair:boards-list': ([language]) => ({ kind: 'boards-list', ...(language === undefined ? {} : { language }) }),
  'lair:board-read': ([boardId]) => ({ kind: 'board-read', boardId }),
  'lair:board-create': ([name, language]) => ({ kind: 'board-create', name, ...(language === undefined ? {} : { language }) }),
  'lair:board-rename': ([boardId, name]) => ({ kind: 'board-rename', boardId, name }),
  'lair:board-duplicate': ([boardId, language]) => ({ kind: 'board-duplicate', boardId, ...(language === undefined ? {} : { language }) }),
  'lair:board-delete': ([boardId]) => ({ kind: 'board-delete', boardId }),
  'lair:board-add-text': ([boardId, input]) => ({ kind: 'board-add-text', boardId, input }),
  'lair:board-add-image': ([boardId, input]) => ({ kind: 'board-add-image', boardId, input }),
  'lair:board-move': ([boardId, cards]) => ({ kind: 'board-move', boardId, cards }),
  'lair:board-save-text': ([cardId, text]) => ({ kind: 'board-save-text', cardId, text }),
  'lair:board-delete-cards': ([boardId, cardIds]) => ({ kind: 'board-delete-cards', boardId, cardIds }),
  'lair:board-restore-cards': ([boardId, cardIds]) => ({ kind: 'board-restore-cards', boardId, cardIds }),
  'lair:board-transfer': ([fromBoardId, toBoardId, cardIds]) => ({ kind: 'board-transfer', fromBoardId, toBoardId, cardIds }),
  'lair:board-attach': ([sessionId, cardIds]) => ({ kind: 'board-attach', sessionId, cardIds }),
  'lair:board-set-thumb': ([cardId, version, thumb]) => ({ kind: 'board-set-thumb', cardId, version, thumb }),
  'lair:board-attach-image': ([sessionId, bytes, name]) => ({ kind: 'import-image', sessionId, bytes, ...(typeof name === 'string' && name ? { name } : {}) }),
};

/** Remote channels exclude local image insertion, capture, region selection and drag. Remote images use uploads and thumbnails arrive as base64. */
export const BOARD_REMOTE_CHANNELS: readonly string[] = Object.keys({ ...BOARD_CHANNELS, ...BOARD_THUMB_CHANNELS });

/** Base64 length for BOARD_THUMB_MAX_BYTES at four characters per three bytes, rounded up. */
const THUMB_BASE64_MAX = Math.ceil(BOARD_THUMB_MAX_BYTES / 3) * 4;

/** Decode remote thumbnails. Return null on invalid length, size or strict re-encoding mismatch. */
function thumbFromBase64(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !value.length || value.length > THUMB_BASE64_MAX) return null;
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.byteLength || bytes.byteLength > BOARD_THUMB_MAX_BYTES || bytes.toString('base64') !== value) return null;
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Requests using language for default or duplicate names. */
const LANGUAGE_KINDS: ReadonlySet<string> = new Set(['boards-list', 'board-create', 'board-duplicate']);

/** App action kinds are BOARD_CHANNELS keys without 'lair:'. */
const REQUEST_KINDS: ReadonlySet<string> = new Set(Object.keys(BOARD_CHANNELS).map(channel => channel.slice('lair:'.length)));

interface BoardDependencies {
  handle: IpcRegister['handle'];
  on: IpcRegister['on'];
  callBackend(request: unknown, origin: Origin): Promise<unknown>;
  /** Notify windows and remote peers except the sender. toSender includes the requesting window and notifyAll also includes the remote sender. */
  publish(origin: Origin, change: BoardChange, toSender: boolean, notifyAll: boolean, source?: PageContext | null): void;
  isClosing(): boolean;
  /** Whether the backend is closing or closed. Final renderer text and position saves check only this during quit preparation. */
  isBackendClosing(): boolean;
  /** Resolve the sender's fixed page context from the registry once at request entry. */
  sourceOf(event: IpcMainInvokeEvent | IpcMainEvent): PageContext | null;
  /** Front workspace page when the global capture key fires, or null. */
  frontPage(): PageContext | null;
  /** Connection for hostId used to upload captures and recordings to its board. */
  connectionOf(hostId: string): GuestConnection | null;
  /** toOwner sends only to the requesting page if still present. raise focuses the window receiving a capture or recording card. */
  send: Pick<Send, 'toOwner' | 'raise'>;
  /** Requesting page's preview browser. */
  browserOf(event: IpcMainInvokeEvent): PreviewBrowser | undefined;
  /** Preview browsers of all work windows. */
  previewBrowsers(): PreviewBrowser[];
  dataDirectory: string;
  /** OS capture picker files (dist/capture). */
  captureFiles: { page: string; preload: string };
  log(line: string): void;
  /** Current app bindings for capture and recording key checks. */
  appKeys(): Readonly<Record<string, readonly string[]>>;
  showCaptureShortcuts(outside: boolean): void;
}

export interface BoardChannels {
  /** Remote requests and window IPC share backend dispatch and notification. */
  run(origin: Origin, channel: string, args: unknown[], source?: PageContext | null): Promise<unknown>;
  /** Named app actions accept only BOARD_CHANNELS kinds. */
  runRequest(origin: Origin, request: Record<string, unknown>, notifyAll: boolean): Promise<unknown>;
  /** Save AI browser_screenshot to boardId using an origin the caller revalidated against current permissions. */
  addAgentShot(origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<{ cardId: string }>;
  /** Add a remote browser screen or region (remote:browser 'board-shot') and notify all windows and devices including the requester. */
  addRemoteShot(origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<BoardCard>;
  /** AI app.board-add-image adds a local absolute PNG path with interactive format and size limits. */
  addImageFile(origin: Origin, boardId: unknown, path: unknown): Promise<{ cardId: string }>;
  /** Start global capture shortcuts once after app readiness. Release only owned keys on quit. */
  captureShortcut: BoardCaptureShortcut;
  /** Check host board uploads for one initiating page on close or switch, or all pages on quit. */
  guestBusy(ctx?: PageContext): boolean;
}

/** Register board IPC only for normal app windows. */
export function registerBoard(deps: BoardDependencies): BoardChannels {
  const guard = (): void => { if (deps.isClosing()) throw new Error(t('desktop.quitting')); };

  /**
   * Stage originals of 8 MiB or more in <data>/boards/.incoming and send only the filename to avoid one structured clone.
   * Avoid synchronous main process I/O and discard untrusted renderer originalFile values.
   */
  const callAddImage = async (boardId: unknown, input: unknown, origin: Origin): Promise<unknown> => {
    let sent = input;
    let file: string | null = null;
    if (input && typeof input === 'object') {
      const { originalFile: _ignored, ...rest } = input as Record<string, unknown>;
      sent = rest;
      const original = rest.original;
      if (original instanceof Uint8Array && original.byteLength >= INCOMING_MIN_BYTES) {
        const name = `${randomUUID()}.png`;
        const folder = join(deps.dataDirectory, 'boards', '.incoming');
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(join(folder, name), original, { flag: 'wx', mode: 0o600 });
        file = join(folder, name);
        const { original: _bytes, ...others } = rest;
        sent = { ...others, originalFile: name };
      }
    }
    try { return await deps.callBackend({ kind: 'board-add-image', boardId, input: sent }, origin); }
    catch (error) {
      if (file) await unlink(file).catch(failure => { if ((failure as NodeJS.ErrnoException)?.code !== 'ENOENT') deps.log(`board incoming cleanup failed · ${(failure as Error)?.message ?? failure}`); });
      throw error;
    }
  };

  /** Send one backend request and notify on success. Optional send overrides only dispatch for large originals. */
  const execute = async (origin: Origin, request: Record<string, unknown>, notifyAll: boolean, send?: () => Promise<unknown>, source?: PageContext | null): Promise<unknown> => {
    // Accept final text and position saves during onPrepareClose until backend shutdown begins.
    if (request.kind === 'board-save-text' || request.kind === 'board-move') { if (deps.isBackendClosing()) throw new Error(t('desktop.quitting')); }
    else guard();
    // Default missing language to the current desktop language for board naming requests. Preserve explicit values.
    if (LANGUAGE_KINDS.has(request.kind as string) && request.language === undefined) request = { ...request, language: uiLanguage() };
    const result = await (send ? send() : deps.callBackend(request, origin));
    for (const change of boardChanges(request, result)) deps.publish(origin, change, false, notifyAll, source);
    return result;
  };

  const run = async (origin: Origin, channel: string, args: unknown[], source?: PageContext | null): Promise<unknown> => {
    const build = REQUESTS[channel];
    if (!build) throw new Error(t('desktop.screen.untrusted'));
    if (origin.kind === 'remote' && Object.hasOwn(BOARD_THUMB_CHANNELS, channel)) {
      const thumb = thumbFromBase64(args[2]);
      if (!thumb) throw new Error(t('desktop.screen.untrusted'));
      args = [args[0], args[1], thumb];
    }
    const request = build(args) as Record<string, unknown>;
    return execute(origin, request, false, channel === 'lair:board-add-image' ? () => callAddImage(args[0], args[1], origin) : undefined, source);
  };

  /** Named app actions exclude image addition, thumbnails and attachments. notifyAll includes requesting windows and remote devices. */
  const runRequest = async (origin: Origin, request: Record<string, unknown>, notifyAll: boolean): Promise<unknown> => {
    if (typeof request.kind !== 'string' || !REQUEST_KINDS.has(request.kind)) throw new Error(t('desktop.screen.untrusted'));
    return execute(origin, request, notifyAll);
  };

  /** Add capture cards and notify the requesting window too. notifyAll includes the remote requester. */
  const addBrowserShot = async (origin: Origin, boardId: unknown, shot: BoardBrowserShot, notifyAll = false): Promise<BoardCard> => {
    guard();
    const card = await callAddImage(boardId, { original: shot.original, thumb: shot.thumb, pxW: shot.pxW, pxH: shot.pxH, source: 'browser' }, origin) as BoardCard;
    deps.publish(origin, { boardId: card.boardId, revision: 0, cardIds: [card.id], ...(card.hasThumb ? {} : { needThumb: { version: card.version, pxW: card.pxW, pxH: card.pxH } }) }, true, notifyAll);
    return card;
  };
  // AI browser_screenshot with boardId uses the same path for validated tab PNGs and notifies all local windows and remote devices.
  // The caller (main.ts) revalidates origin immediately before saving.
  const addAgentShot = async (origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<{ cardId: string }> => ({ cardId: (await addBrowserShot(origin, boardId, shot, true)).id });

  for (const channel of Object.keys(REQUESTS)) {
    // Pin the source page at entry through notification after await.
    deps.handle(channel as IpcChannel, async (event, ...args: unknown[]) => run({ kind: 'window' }, channel, args, deps.sourceOf(event)));
  }

  // board-capture-ipc.ts registers capture, recording, global keys and drag IPC once (target 'app'). Pin the sender context at start or the front workspace for shortcuts.
  // Use the local route below for 'local' and the host upload connection in guest-board-capture.ts otherwise.
  const guestCapture = createGuestBoardCapture({ dataDirectory: deps.dataDirectory, connection: deps.connectionOf, send: deps.send, isClosing: deps.isClosing, log: deps.log });
  // Send the panel-open flag only to the front window at shortcut time. Other windows and devices receive ordinary changes.
  // Keep the pinned window even if focus changes during recording.
  const announceLocal = (card: BoardCard, viaShortcut?: boolean, pinned?: PageContext | null): void => {
    const change: BoardChange = { boardId: card.boardId, revision: 0, cardIds: [card.id] };
    const front = viaShortcut ? (pinned ?? deps.frontPage()) : null;
    if (!front || front.targetId !== 'local') { deps.publish({ kind: 'window' }, change, true, false); return; }
    deps.publish({ kind: 'window' }, change, false, false, front);
    deps.send.toOwner(front, 'lair:boards-changed', { ...change, viaShortcut: true });
    deps.send.raise(front);
  };
  const localRouteFor = (pinned: PageContext | null): CaptureRoute => ({
    targetId: 'local',
    listBoards: async () => await deps.callBackend({ kind: 'boards-list', language: uiLanguage() }, { kind: 'window' }) as BoardSummary[],
    addImage: async (boardId: string, input: BoardImageInput, viaShortcut?: boolean): Promise<BoardCard> => {
      guard();
      const card = await callAddImage(boardId, input, { kind: 'window' }) as BoardCard;
      announceLocal(card, viaShortcut, pinned);
      return card;
    },
    addBrowserShot: (boardId, shot) => addBrowserShot({ kind: 'window' }, boardId, shot),
    addClip: async (boardId, file, viaShortcut) => {
      guard();
      const card = await deps.callBackend({ kind: 'board-add-clip', boardId, file }, { kind: 'window' }) as BoardCard;
      announceLocal(card, viaShortcut, pinned);
      return card;
    },
  });
  const remoteCtx = (ctx: PageContext | null): PageContext | null => (ctx && ctx.targetId !== 'local' ? ctx : null);
  const captureShortcut = registerBoardCapture({
    handle: deps.handle,
    on: deps.on,
    dataDirectory: deps.dataDirectory,
    captureFiles: deps.captureFiles,
    log: line => deps.log(line),
    guard,
    browserOf: event => deps.browserOf(event),
    previewAreas: key => deps.previewBrowsers().flatMap(browser => browser.shownArea(key) ?? []),
    sourceOf: event => deps.sourceOf(event),
    frontPage: () => deps.frontPage(), raise: ctx => deps.send.raise(ctx),
    appKeys: () => deps.appKeys(),
    showCaptureShortcuts: deps.showCaptureShortcuts,
    routeOf: ctx => { const remote = remoteCtx(ctx); return remote ? guestCapture.route(remote) : localRouteFor(ctx); },
    // Local paths derive from card ID and version. Connected windows use only files cached in that host's directory.
    dragFiles: (ctx, items) => { const remote = remoteCtx(ctx); return remote ? guestCapture.dragFiles(remote, items) : items.map(item => join(deps.dataDirectory, 'boards', item.cardId, `${item.version}-original.png`)); },
  });
  // Prepare drag-out only for connected windows. Local originals already occupy the required paths.
  deps.handle('lair:board-prepare-drag', async (event, items: unknown) => { const remote = remoteCtx(deps.sourceOf(event)); return remote ? guestCapture.prepareDrag(remote, items) : true; });

  const addRemoteShot = (origin: Origin, boardId: string, shot: BoardBrowserShot): Promise<BoardCard> => addBrowserShot(origin, boardId, shot, true);

  // AI app.board-add-image inserts one local PNG via callAddImage (.incoming for large originals) and notifies all windows and devices including the requester.
  const addImageFile = async (origin: Origin, boardId: unknown, path: unknown): Promise<{ cardId: string }> => {
    guard();
    const image = await readBoardImageFile(path);
    const card = await callAddImage(boardId, { original: image.original, thumb: null, pxW: image.pxW, pxH: image.pxH, source: 'file' }, origin) as BoardCard;
    deps.publish(origin, { boardId: card.boardId, revision: 0, cardIds: [card.id], ...(card.hasThumb ? {} : { needThumb: { version: card.version, pxW: card.pxW, pxH: card.pxH } }) }, true, true);
    return { cardId: card.id };
  };

  // Release shortcuts and recording on quit and clean connected drag copies and download queues.
  const shortcutWithGuest: BoardCaptureShortcut = { ...captureShortcut, dispose: () => { captureShortcut.dispose(); guestCapture.dispose(); } };
  // guestBusy includes ongoing host board capture and recording uploads in quit checks.
  return { run, runRequest, addAgentShot, addRemoteShot, addImageFile, captureShortcut: shortcutWithGuest, guestBusy: guestCapture.busy };
}
