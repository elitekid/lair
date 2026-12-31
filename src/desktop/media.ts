import { protocol, type CustomScheme } from 'electron';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { ThumbnailSource } from '../shared/contracts';
import { headerRecord, requireAssets } from './assets-native';
import type { IpcRegister } from './ipc-register';

// For library video previews and viewer playback, give the renderer random ID URLs and keep paths private.
// The main process serves requested ranges of backend-verified files without leaving anything on disk.
// Viewer PDFs use this route too.
const SCHEME = 'lair-media';
/** Maximum cached URLs. Evict least recently used first. */
const TOKEN_LIMIT = 64;
/** File prefix read to determine the content type. */
const HEAD = 64;

interface MediaDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown): Promise<unknown>;
  isQuitting(): boolean;
}

interface MediaEntry {
  key: string;
  path: string;
  size: number;
  modified: string;
  media: 'video' | 'audio' | 'pdf';
  type?: string;
}

/**
 * Register media and canvas scheme privileges together in the single call allowed before app readiness.
 * Streaming privileges enable range reads. Otherwise Chromium downloads the whole file first.
 */
export const MEDIA_SCHEME: CustomScheme = { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } };

function reply(status: number): Response {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Serve a single range by ID. Open read-only without following a final symlink and require a regular file
 * with the original size and modification time. Return 404 to block access to changed files via old URLs.
 */
async function serve(entry: MediaEntry, range: string | null): Promise<Response> {
  let handle: FileHandle;
  // Windows lacks O_NOFOLLOW.
  try { handle = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch { return reply(404); }
  let streaming = false;
  try {
    const assets = requireAssets();
    const stat = await handle.stat({ bigint: true });
    if (!assets.previewUnchanged(stat.isFile(), Number(stat.size), entry.size, String(stat.mtimeNs), entry.modified)) return reply(404);
    if (!entry.type) {
      const head = Buffer.alloc(Math.min(HEAD, entry.size));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      entry.type = assets.previewContainer(head.subarray(0, bytesRead), entry.media);
    }
    const answer = assets.previewMediaHead(range ?? '', entry.size, entry.type);
    const init = { status: answer.status, headers: headerRecord(answer.headers) };
    if (!answer.body) return new Response(null, init);
    // Renderer cancellation on seek or cleanup closes the stream and file.
    const body = Readable.toWeb(handle.createReadStream({ start: answer.first, end: answer.last })) as WebReadableStream<Uint8Array>;
    streaming = true;
    return new Response(body as unknown as ReadableStream<Uint8Array>, init);
  } catch { return reply(404); }
  finally { if (!streaming) await handle.close().catch(() => undefined); }
}

/**
 * Issue video, audio and PDF URLs only after backend thumbnail checks verify file boundaries and headers.
 * Return null on failure, other types or shutdown. Reuse URLs for matching paths, sizes, modification times and types.
 */
export function registerMedia(deps: MediaDependencies): void {
  const entries = new Map<string, MediaEntry>();
  const tokens = new Map<string, string>();

  /** Evict least recently used first. Reinsertion moves an entry to the end of the Map. */
  function touch(token: string, entry: MediaEntry): void {
    entries.delete(token);
    entries.set(token, entry);
    while (entries.size > TOKEN_LIMIT) {
      const [oldest, dropped] = entries.entries().next().value!;
      entries.delete(oldest);
      tokens.delete(dropped.key);
    }
  }

  protocol.handle(SCHEME, request => {
    const url = new URL(request.url);
    const token = url.hostname === 'v' ? url.pathname.slice(1) : '';
    const entry = entries.get(token);
    if (!entry) return reply(404);
    if (request.method !== 'GET') return reply(405);
    touch(token, entry);
    return serve(entry, request.headers.get('range'));
  });

  deps.handle('lair:file-media', async (_event, target: unknown): Promise<string | null> => {
    if (deps.isQuitting()) return null;
    let source: ThumbnailSource | null;
    try { source = await deps.callBackend({ kind: 'thumbnail-source', target }) as ThumbnailSource | null; }
    catch { return null; }
    if (!source?.media || typeof source.path !== 'string' || typeof source.size !== 'number' || typeof source.modified !== 'string') return null;
    const { path, size, modified } = source;
    const facts = requireAssets().previewMediaSource(source.media, path, size, modified, process.platform === 'win32');
    if (!facts) return null;
    // Native strings replace unpaired surrogates, so the original path keeps two such files apart.
    const key = `${path}\n${facts}`;
    let token = tokens.get(key);
    const entry = token ? entries.get(token) : undefined;
    if (!token || !entry) {
      token = randomUUID();
      tokens.set(key, token);
      touch(token, { key, path, size, modified, media: source.media as MediaEntry['media'] });
    } else touch(token, entry);
    return `${SCHEME}://v/${token}`;
  });

  // For waveform data, accept only previously issued audio URLs up to 64 MiB and verify that the file
  // matches its original metadata before and after reading.
  deps.handle('lair:file-audio-data', async (_event, address: unknown): Promise<Buffer | null> => {
    const prefix = `${SCHEME}://v/`;
    if (deps.isQuitting() || typeof address !== 'string' || !address.startsWith(prefix)) return null;
    const token = address.slice(prefix.length);
    const entry = entries.get(token);
    const assets = requireAssets();
    if (!entry || !assets.previewAudioReadable(entry.media, entry.size)) return null;
    touch(token, entry);
    // Read straight into a Buffer here: bytes returned by a native call are copied into one, doubling up to 64 MiB.
    let handle: FileHandle;
    try { handle = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch { return null; }
    const same = async (): Promise<boolean> => {
      const stat = await handle.stat({ bigint: true });
      return assets.previewUnchanged(stat.isFile(), Number(stat.size), entry.size, String(stat.mtimeNs), entry.modified);
    };
    try {
      if (!await same()) return null;
      const data = Buffer.alloc(entry.size);
      let filled = 0;
      while (filled < data.length) {
        const { bytesRead } = await handle.read(data, filled, data.length - filled, filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      return filled === data.length && await same() ? data : null;
    } catch { return null; }
    finally { await handle.close().catch(() => undefined); }
  });
}
