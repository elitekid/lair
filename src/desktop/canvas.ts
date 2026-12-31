import { protocol, type CustomScheme, type Session, type WebContents, type WebFrameMain } from 'electron';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { PassThrough, Readable, pipeline } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { IncomingMessage } from 'node:http';
import type { ThumbnailSource } from '../shared/contracts';
import { DESKTOP_CANVAS_SANDBOX } from '../shared/desktop-canvas';
import { isPlainPath, withinPath } from '../backend/path-compare';
import { sensitivePath } from '../backend/sensitive-paths';
import { CANVAS_STYLE_SCAN, canvasStyleFor, canvasStyleOffset } from '../backend/canvas-scrollbar';
import type { IpcRegister } from './ipc-register';
import type { GuestConnection } from './remote-guest';
import { headerRecord, requireAssets } from './assets-native';

// The HTML canvas viewer runs HTML files in a frame isolated from the app.
// Give the renderer a random ID URL. The main process serves only web resources under the file's directory.
// Track internet access per ID here, outside the URL, so frame scripts cannot enable it through navigation.
const SCHEME = 'lair-canvas';
/** Scheme privileges. Opaque frames need fetch and CORS for sibling files and streaming for video ranges. */
export const CANVAS_SCHEME: CustomScheme = {
  scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
};
/** Maximum tracked IDs. Evict least recently used first. */
const TOKEN_LIMIT = 32;
interface CanvasDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown): Promise<unknown>;
  isQuitting(): boolean;
  /** App data directory for sensitive location checks (engine-homes, secrets and remote). */
  dataDir: string;
}

/** Set by registerCanvas and reused by canvasSource for remote resources. */
let canvasDataDir: string | undefined;

/** In guest mode remote holds the host-issued canvas ID. Fetch files through the host's remote endpoint. */
interface CanvasEntry { root: string; internet: boolean; remote?: string }

const entries = new Map<string, CanvasEntry>();

/** Evict least recently used entries first. Reinsertion moves entries to the end of the Map. */
function touch(token: string, entry: CanvasEntry): void {
  entries.delete(token);
  entries.set(token, entry);
  while (entries.size > TOKEN_LIMIT) entries.delete(entries.keys().next().value!);
}

/** Extract the canvas ID or return null for other URLs. */
function tokenOf(address: string): string | null {
  if (!address.startsWith(`${SCHEME}://`)) return null;
  try { return new URL(address).hostname || null; } catch { return null; }
}

const within = (root: string, path: string): boolean => withinPath(root, path, false);

function reply(status: number, headers: Record<string, string>): Response {
  return new Response(null, { status, headers });
}

/**
 * Headers of every response, decided in native/assets/preview.pruv. CSP also sandboxes nested frames loading sibling HTML.
 * allow-same-origin enables nested iframe access and storage for HTML.
 * Every opening gets a unique origin separate from the app (file:) and other canvases. Never share the app origin.
 * Offline the connection allowlist (enabled by default in Chromium 152) is restricted to self. Nested about, srcdoc and blob frames inherit it.
 */
function baseHeaders(entry: CanvasEntry): Record<string, string> {
  return headerRecord(requireAssets().previewCanvasHeaders(entry.internet, SCHEME, DESKTOP_CANVAS_SANDBOX));
}

/** Parse path segments and type without file access. Return null for empty, dot, parent, hidden or separator-containing names and unsupported extensions. */
function requestParts(pathname: string): { parts: string[]; type: string } | null {
  const request = requireAssets().previewCanvasParts(pathname, process.platform === 'win32');
  return request.ok ? { parts: request.parts, type: request.mime } : null;
}

/** Resolve a file under the ID directory. Return null for escapes or symbolic links. */
async function canvasPath(root: string, pathname: string): Promise<{ path: string; type: string } | null> {
  const request = requestParts(pathname);
  if (!request) return null;
  const path = join(root, ...request.parts);
  if (!within(root, path)) return null;
  if (!await isPlainPath(path)) return null;
  // Exclude sensitive locations from canvas subresources too. The path is already free of symlinks.
  if (sensitivePath(path, { dataDir: canvasDataDir })) return null;
  return { path, type: request.type };
}

/**
 * Resolve remote canvas files only under the ID directory assigned to that device by the host.
 * The remote endpoint opens without following symlinks only if size and modification time still match.
 */
export async function canvasSource(root: string, pathname: string): Promise<{ path: string; type: string; size: number; modified: string } | null> {
  const resolved = await canvasPath(root, pathname);
  if (!resolved) return null;
  const info = await stat(resolved.path, { bigint: true }).catch(() => null);
  if (!info?.isFile()) return null;
  return { ...resolved, size: Number(info.size), modified: String(info.mtimeNs) };
}

/**
 * Collect up to CANVAS_STYLE_SCAN initial bytes or EOF using read() and one-shot readable, end and error listeners.
 * Detach all listeners after waiting. ended indicates a drained upstream. Throw on error or disconnection.
 */
async function collectLead(upstream: IncomingMessage): Promise<{ lead: Buffer; ended: boolean }> {
  const chunks: Buffer[] = [];
  let got = 0;
  let ended = upstream.readableEnded;
  while (got < CANVAS_STYLE_SCAN && !ended) {
    const chunk = upstream.read() as Buffer | string | null;
    if (chunk !== null) {
      const piece = Buffer.from(chunk);
      chunks.push(piece);
      got += piece.length;
      continue;
    }
    if (upstream.destroyed) throw new Error('upstream closed');
    await new Promise<void>((resolve, reject) => {
      const release = (): void => {
        upstream.off('readable', onReadable);
        upstream.off('end', onEnd);
        upstream.off('error', onError);
        upstream.off('close', onClose);
      };
      const onReadable = (): void => { release(); resolve(); };
      const onEnd = (): void => { release(); ended = true; resolve(); };
      const onError = (error: Error): void => { release(); reject(error); };
      const onClose = (): void => { release(); reject(new Error('upstream closed')); };
      upstream.on('readable', onReadable);
      upstream.on('end', onEnd);
      upstream.on('error', onError);
      upstream.on('close', onClose);
    });
  }
  return { lead: Buffer.concat(chunks), ended };
}

/**
 * Decode once and serve under the ID directory. Return 404 for empty, dot, parent, hidden or separator-containing names, symlinks and unsupported extensions.
 * Open read-only only when real and requested paths match. Recheck file identity after opening.
 */
async function serve(entry: CanvasEntry, url: URL, method: string, range: string | null): Promise<Response> {
  const base = baseHeaders(entry);
  const resolved = await canvasPath(entry.root, url.pathname);
  if (!resolved) return reply(404, base);
  const { path, type } = resolved;
  let handle: FileHandle;
  // Windows lacks O_NOFOLLOW.
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return reply(404, base); }
  let streaming = false;
  try {
    const assets = requireAssets();
    const opened = await handle.stat({ bigint: true });
    const current = await stat(path, { bigint: true }).catch(() => null);
    if (!assets.previewSameFile(opened.isFile(), !!current, `${opened.dev}:${opened.ino}`, current ? `${current.dev}:${current.ino}` : '')
      || !await isPlainPath(path)) return reply(404, base);
    const size = Number(opened.size);
    const span = assets.previewCanvasSpan(range ?? '', size, CANVAS_STYLE_SCAN);
    const status = span.status;
    const answer = (added: number): Record<string, string> =>
      ({ ...base, ...headerRecord(assets.previewCanvasHead(type, size, status, span.first, span.last, added)) });
    if (status === 416) return reply(status, answer(0));
    let style = span.scan ? canvasStyleFor(type) : null;
    let head: Buffer = Buffer.alloc(0);
    let offset = 0;
    if (style) {
      // At EOF (offset == size), send just the prefix and style to match the actual byte length.
      // Read the prefix to locate the insertion point. Skip insertion on short reads or missing matches.
      const want = span.scan;
      head = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await handle.read(head, got, want - got, got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      const found = got === want ? canvasStyleOffset(head, want === size) : null;
      if (found === null) style = null;
      else offset = found;
    }
    const headers = answer(style?.length ?? 0);
    if (method === 'HEAD' || size === 0) return reply(status, headers);
    let source: Readable;
    if (style) {
      const out = new PassThrough();
      if (offset > 0) out.write(head.subarray(0, offset));
      out.write(style);
      if (offset < size) {
        // Destroying the outer out stream makes pipeline destroy the file stream immediately.
        const file = handle.createReadStream({ start: offset, end: span.last });
        streaming = true;
        pipeline(file, out, () => undefined);
      } else out.end();
      source = out;
    } else {
      source = handle.createReadStream({ start: span.first, end: span.last });
      streaming = true;
    }
    const body = Readable.toWeb(source) as WebReadableStream<Uint8Array>;
    return new Response(body as unknown as ReadableStream<Uint8Array>, { status, headers });
  } catch { return reply(404, base); }
  finally { if (!streaming) await handle.close().catch(() => undefined); }
}

/** Supply canvas URLs and receive internet settings. Use real paths verified by the same runtime boundary checks as viewers and thumbnails. */
export function registerCanvas(deps: CanvasDependencies): void {
  canvasDataDir = deps.dataDir;
  protocol.handle(SCHEME, request => {
    const url = new URL(request.url);
    const entry = entries.get(url.hostname);
    // Reject host-bound IDs on the local server. The target session handler serves remote IDs (targets/target-sessions.ts).
    if (!entry || entry.remote) return reply(404, { 'Cache-Control': 'no-store' });
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, { 'Cache-Control': 'no-store' });
    touch(url.hostname, entry);
    return serve(entry, url, request.method, request.headers.get('range'));
  });

  deps.handle('lair:file-canvas', async (_event, target: unknown): Promise<string | null> => {
    if (deps.isQuitting()) return null;
    let source: ThumbnailSource | null;
    try { source = await deps.callBackend({ kind: 'thumbnail-source', target }) as ThumbnailSource | null; }
    catch { return null; }
    const path = source?.path;
    if (typeof path !== 'string' || !requireAssets().previewCanvasSource(path, process.platform === 'win32')) return null;
    // Allocate a new ID with internet disabled on every open.
    const token = randomUUID();
    touch(token, { root: dirname(path), internet: false });
    return `${SCHEME}://${token}/${encodeURIComponent(basename(path))}`;
  });

  deps.handle('lair:canvas-internet', (_event, address: unknown, on: unknown): boolean => {
    const token = typeof address === 'string' ? tokenOf(address) : null;
    const entry = token ? entries.get(token) : undefined;
    if (!token || !entry || typeof on !== 'boolean') return false;
    entry.internet = on;
    touch(token, entry);
    return true;
  });
}

interface GuestCanvasDependencies {
  remote: IpcRegister['remote'];
  /** Request a canvas ID over the page target's connection. The host grants IDs only for HTML passing viewer boundary checks. */
  open(connection: GuestConnection, target: unknown): Promise<{ canvasId?: unknown; entry?: unknown } | null>;
  internet(connection: GuestConnection, canvasId: string, on: boolean): Promise<unknown>;
}

/**
 * Fetch host files for the connected computer window's canvas handler.
 * Use the target connection to GET /lair/canvas/<id>/<path> from the host remote endpoint.
 */
interface GuestCanvasFetch {
  fetch(canvasId: string, pathname: string, range: string | null): Promise<IncomingMessage>;
}

/**
 * Create a guest lair-canvas handler. Bind fresh guest IDs to host IDs and fetch files from the host endpoint.
 * Apply local isolation rules (CSP and connection allowlist) and guardCanvas in the guest window.
 * targets/target-sessions.ts installs session.protocol.handle(SCHEME, ...) on remote target sessions. registerCanvas uses the default session locally.
 */
export function createGuestCanvasHandler(deps: GuestCanvasFetch): (request: Request) => Promise<Response> {
  return async request => {
    const url = new URL(request.url);
    const entry = entries.get(url.hostname);
    if (!entry?.remote) return reply(404, { 'Cache-Control': 'no-store' });
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, { 'Cache-Control': 'no-store' });
    touch(url.hostname, entry);
    const base = baseHeaders(entry);
    const parts = requestParts(url.pathname);
    if (!parts) return reply(404, base);
    try {
      const upstream = await deps.fetch(entry.remote, url.pathname, request.headers.get('range'));
      const assets = requireAssets();
      const range = upstream.headers['content-range'];
      const length = upstream.headers['content-length'];
      const styleType = canvasStyleFor(parts.type);
      const answer = assets.previewGuestHead(upstream.statusCode ?? 502, parts.type, request.method === 'HEAD',
        typeof range === 'string', typeof range === 'string' ? range : '',
        typeof length === 'string', typeof length === 'string' ? length : '', styleType !== null);
      const status = answer.status;
      const headers: Record<string, string> = { ...base, ...headerRecord(answer.headers) };
      if (!answer.relay) { upstream.resume(); return reply(status, headers); }
      const style = answer.styled ? styleType : null;
      if (request.method === 'HEAD') { upstream.resume(); return reply(status, headers); }
      if (!style) return new Response(Readable.toWeb(upstream) as unknown as ReadableStream<Uint8Array>, { status, headers });
      // Buffer the prefix to locate the insertion point.
      let lead: Buffer;
      let ended: boolean;
      try { ({ lead, ended } = await collectLead(upstream)); }
      catch { upstream.destroy(); return reply(502, base); }
      const offset = canvasStyleOffset(lead.subarray(0, CANVAS_STYLE_SCAN), ended && lead.length <= CANVAS_STYLE_SCAN);
      const out = new PassThrough();
      if (offset !== null) {
        if (offset > 0) out.write(lead.subarray(0, offset));
        out.write(style);
        if (lead.length > offset) out.write(lead.subarray(offset));
        const styled = typeof length === 'string' ? assets.previewStyledLength(Number(length), style.length) : '';
        if (styled) headers['Content-Length'] = styled;
      } else if (lead.length) out.write(lead);
      if (ended) out.end();
      else pipeline(upstream, out, () => undefined);
      return new Response(Readable.toWeb(out) as unknown as ReadableStream<Uint8Array>, { status, headers });
    } catch { return reply(502, base); }
  };
}

/**
 * Handle open and internet settings over the requesting page's target connection. Share local entries and bind them to host IDs.
 * The guest tracks internet settings and informs the host.
 */
export function registerGuestCanvas(deps: GuestCanvasDependencies): void {
  deps.remote('lair:file-canvas', async (_ctx, connection, _event, target: unknown): Promise<string | null> => {
    const made = await deps.open(connection, target).catch(() => null);
    const canvasId = made?.canvasId;
    const entry = made?.entry;
    if (typeof canvasId !== 'string' || typeof entry !== 'string'
      || !requireAssets().previewGuestCanvas(canvasId, entry, process.platform === 'win32')) return null;
    // Allocate a new ID with internet disabled on every open.
    const token = randomUUID();
    touch(token, { root: '', internet: false, remote: canvasId });
    return `${SCHEME}://${token}/${encodeURIComponent(entry)}`;
  });

  deps.remote('lair:canvas-internet', (_ctx, connection, _event, address: unknown, on: unknown): boolean => {
    const token = typeof address === 'string' ? tokenOf(address) : null;
    const entry = token ? entries.get(token) : undefined;
    if (!token || !entry?.remote || typeof on !== 'boolean') return false;
    entry.internet = on;
    touch(token, entry);
    void deps.internet(connection, entry.remote, on).catch(() => undefined);
    return true;
  });
}

/** Frame directly below the app main frame, or null for the main frame itself. */
function topChild(frame: WebFrameMain): WebFrameMain | null {
  let current = frame;
  for (let parent = current.parent; parent; parent = current.parent) {
    if (!parent.parent) return current;
    current = parent;
  }
  return null;
}

/** Get the ID for requests or navigation in a canvas frame or descendant. Skip vanished frames. */
function canvasToken(frame: WebFrameMain | null | undefined): string | null {
  if (!frame) return null;
  try {
    const root = topChild(frame);
    return root ? tokenOf(root.url) : null;
  } catch { return null; }
}

/**
 * Guard navigation on page contents and cancel offline HTTP(S) and WS(S) requests on the session via guardCanvasSession. Disable direct WebRTC UDP.
 * App frame CSP blocks external canvas navigation just after it starts, before the navigation event below.
 * Detect attempts to leave the canvas ID at navigation start. Notify the renderer to show a notice and reload the initial page.
 * Block CSP-permitted destinations (other canvas IDs or video routes) and nested frame navigation in the navigation event.
 */
export function guardCanvas(contents: WebContents, blocked: (token: string, url: string) => void): void {
  contents.on('did-start-navigation', details => {
    const frame = details.frame;
    if (details.isMainFrame || details.isSameDocument || !frame) return;
    try {
      // Check only self-initiated navigation by direct canvas children of the app. Exclude app URL assignments and browser reloads.
      if (!frame.parent || frame.parent.parent || !details.initiator?.parent) return;
      const token = tokenOf(frame.url);
      if (token && !details.url.startsWith(`${SCHEME}://${token}/`)) blocked(token, details.url.slice(0, 300));
    } catch { /* Skip notification for vanished frames. */ }
  });
  contents.on('will-frame-navigate', details => {
    const frame = details.frame;
    if (details.isMainFrame || !frame) return;
    try {
      const root = topChild(frame);
      if (!root) return;
      const isRoot = root.frameTreeNodeId === frame.frameTreeNodeId;
      // Allow renderer frame URL assignments subject to app CSP.
      if (isRoot && details.initiator && !details.initiator.parent) return;
      const token = tokenOf(root.url);
      if (!token) return;
      const target = details.url;
      if (target.startsWith(`${SCHEME}://${token}/`)) return;
      if (!isRoot && (/^(about|data|blob):/i.test(target) || (entries.get(token)?.internet && /^https:/i.test(target)))) return;
      details.preventDefault();
    } catch { /* Skip disappearing frames. CSP blocks external URLs. */ }
  });
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
}

/**
 * Install once per renderer session through the session manager. Cancel HTTP(S) and WS(S) requests from offline canvas frames.
 * The session manager calls the returned cleanup when the last renderer page leaves the session.
 */
export function guardCanvasSession(session: Session): () => void {
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const token = canvasToken(details.frame);
    callback({ cancel: token !== null && !entries.get(token)?.internet });
  });
  return () => { session.webRequest.onBeforeRequest(null); };
}
