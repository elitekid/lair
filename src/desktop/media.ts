import { protocol, type CustomScheme } from 'electron';
import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { ThumbnailSource } from '../shared/contracts';
import type { IpcRegister } from './ipc-register';

// For library video previews and viewer playback, give the renderer random ID URLs and keep paths private.
// The main process serves requested ranges of backend-verified files without leaving anything on disk.
// Viewer PDFs use this route too.
const SCHEME = 'lair-media';
/** Maximum cached URLs. Evict least recently used first. */
const TOKEN_LIMIT = 64;
/** File prefix read to determine the content type. */
const HEAD = 64;
/** Maximum whole audio file size sent to the renderer for waveform display. */
const AUDIO_DATA_LIMIT = 64 * 1024 * 1024;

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

/** Parse one range for a positive size. Serve the whole file for multiple or malformed ranges. Return null (416) for out-of-bounds ranges. */
export function byteRange(range: string | null, size: number): { start: number; end: number; partial: boolean } | null {
  let start = 0;
  let end = size - 1;
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (!match || (!match[1] && !match[2])) return { start, end, partial: false };
  if (!match[1]) start = Math.max(0, size - Number(match[2]));
  else {
    start = Number(match[1]);
    if (match[2]) end = Math.min(Number(match[2]), size - 1);
  }
  return start > end || start >= size ? null : { start, end, partial: true };
}

/** Detect the container from the header and let Chromium sniff unknown types. */
function containerType(bytes: Buffer, media: MediaEntry['media']): string {
  // The backend verified the PDF header. Chromium requires this type for its built-in PDF viewer.
  if (media === 'pdf') return 'application/pdf';
  const box = bytes.toString('latin1', 4, 8);
  if (media === 'audio') {
    const tag = bytes.toString('latin1', 0, 4);
    // The layer field is nonzero for MPEG audio frames and zero for ADTS AAC.
    if (tag.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)) return 'audio/mpeg';
    if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return 'audio/aac';
    if (tag === 'RIFF') return 'audio/wav';
    if (tag === 'fLaC') return 'audio/flac';
    if (tag === 'OggS') return 'audio/ogg';
    if (box === 'ftyp') return 'audio/mp4';
    if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
    return 'application/octet-stream';
  }
  if (box === 'ftyp') return bytes.toString('latin1', 8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(box)) return 'video/quicktime';
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return bytes.includes('webm') ? 'video/webm' : 'video/x-matroska';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'AVI ') return 'video/x-msvideo';
  return 'application/octet-stream';
}

/** Check for a regular file with the size and modification time recorded at ID issuance. */
function unchanged(stat: BigIntStats, entry: MediaEntry): boolean {
  return stat.isFile() && stat.size === BigInt(entry.size) && String(stat.mtimeNs) === entry.modified;
}

function reply(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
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
    if (!unchanged(await handle.stat({ bigint: true }), entry)) return reply(404);
    if (!entry.type) {
      const head = Buffer.alloc(Math.min(HEAD, entry.size));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      entry.type = containerType(head.subarray(0, bytesRead), entry.media);
    }
    const size = entry.size;
    // Serve the whole file for multiple or malformed ranges.
    const span = byteRange(range, size);
    if (!span) return reply(416, { 'Content-Range': `bytes */${size}` });
    const { start, end } = span;
    const status = span.partial ? 206 : 200;
    const headers: Record<string, string> = { 'Cache-Control': 'no-store', 'Content-Type': entry.type, 'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1) };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    // Renderer cancellation on seek or cleanup closes the stream and file.
    const body = Readable.toWeb(handle.createReadStream({ start, end })) as WebReadableStream<Uint8Array>;
    streaming = true;
    return new Response(body as unknown as ReadableStream<Uint8Array>, { status, headers });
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
    const media = source?.media;
    if ((media !== 'video' && media !== 'audio' && media !== 'pdf') || typeof source!.path !== 'string' || !isAbsolute(source!.path)
      || !Number.isSafeInteger(source!.size) || source!.size <= 0 || typeof source!.modified !== 'string' || !/^\d+$/.test(source!.modified)) return null;
    const { path, size, modified } = source!;
    const key = `${path}\n${size}\n${modified}\n${media}`;
    let token = tokens.get(key);
    const entry = token ? entries.get(token) : undefined;
    if (!token || !entry) {
      token = randomUUID();
      tokens.set(key, token);
      touch(token, { key, path, size, modified, media });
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
    if (!entry || entry.media !== 'audio' || entry.size > AUDIO_DATA_LIMIT) return null;
    touch(token, entry);
    let handle: FileHandle;
    try { handle = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch { return null; }
    try {
      if (!unchanged(await handle.stat({ bigint: true }), entry)) return null;
      const data = Buffer.alloc(entry.size);
      let filled = 0;
      while (filled < data.length) {
        const { bytesRead } = await handle.read(data, filled, data.length - filled, filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      return filled === data.length && unchanged(await handle.stat({ bigint: true }), entry) ? data : null;
    } catch { return null; }
    finally { await handle.close().catch(() => undefined); }
  });
}
