// Resume update downloads, report progress, abort after 30 seconds without progress and verify size and SHA-256 as in runDownload in src/desktop/speech.ts.
import { addAbortListener } from 'node:events';
import { close, open as openPart, write, writev, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { get as httpGet, type ClientRequest, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { finished } from 'node:stream';
import { getSystemErrorMap } from 'node:util';
import { requireAssets, responseCodes, withVerifier } from '../assets-native';
import { allowedUrl, redirectAction } from './feed';
import type { UpdateAsset } from './types';
import { t } from '../../shared/i18n/desktop-system';
import { uiLocale } from '../../shared/i18n/core';

const STALL_MS = 30_000;
const SPACE_COPIES = 3;
const PART_SUFFIX = '.part';
const TAR_SUFFIX = '.tar.gz';

/** Close unused responses and requests together without consuming the body. */
function discard(response: IncomingMessage): void {
  response.destroy();
  (response as IncomingMessage & { req?: ClientRequest }).req?.destroy();
}

// The private response has no consumers after the file write. Return a whole
// backing store immediately. Slab slices and buffers needed for a retry stay live.
function releaseChunk(chunk: Buffer): void {
  const bytes = chunk.buffer;
  if (!chunk.length || chunk.byteOffset || chunk.length !== bytes.byteLength || !(bytes instanceof ArrayBuffer)) return;
  try {
    (bytes as ArrayBuffer & { transfer?(size: number): ArrayBuffer }).transfer?.(0);
  } catch {
    // Some runtimes mark their own backing stores as non-transferable.
  }
}

/** Follow up to five redirects manually, validating each URL. Return the final response and abort requests on cancellation. */
function openChecked(url: string, offset: number, signal: AbortSignal, api: ReturnType<typeof requireAssets>, hop = 0): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (!allowedUrl(url)) { reject(new Error(t('desktopSystem.update.urlNotAllowed', { url }))); return; }
    if (signal.aborted) { reject(new Error(t('desktopSystem.update.downloadStopped'))); return; }
    const getter = url.startsWith('https:') ? httpsGet : httpGet;
    const cleanup = () => subscription[Symbol.dispose]();
    const options = {
      headers: { 'Accept-Encoding': 'identity', ...(offset ? { Range: `bytes=${offset}-` } : {}) },
    };
    const request = getter(url, options, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      let action: number;
      try {
        action = redirectAction(status, location, hop, api);
      } catch (error) {
        discard(response);
        cleanup();
        reject(error);
        return;
      }
      if (action !== 0) {
        // Close redirect responses without reading unused bodies.
        discard(response);
        cleanup();
        if (!location) { reject(new Error(t('desktopSystem.update.redirectNoLocation', { status }))); return; }
        if (action === 3) { reject(new Error(t('desktopSystem.update.redirectTooMany'))); return; }
        let next: string;
        try { next = new URL(location, url).toString(); } catch { reject(new Error(t('desktopSystem.update.redirectBad'))); return; }
        openChecked(next, offset, signal, api, hop + 1).then(resolve, reject);
        return;
      }
      // After headers, file writing takes over the same abort signal.
      cleanup();
      resolve(response);
    });
    const onAbort = () => request.destroy(new Error(t('desktopSystem.update.downloadStopped')));
    const subscription = addAbortListener(signal, onAbort);
    request.on('error', (error) => { cleanup(); reject(error); });
  });
}

export async function sha256File(path: string, signal?: AbortSignal, compact = false): Promise<string> {
  signal?.throwIfAborted();
  requireAssets();
  const value = await withVerifier(path, signal, (reader, stop) =>
    reader.digestFile(stop, path, compact));
  if (value?.code === 0) return value.digest;
  if (value?.code === 3) throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
  throw fileError(value ?? { error: 0, os: 0 }, value?.code === 1 ? 'open' : 'read', path);
}

/** Map Pruv failure types and OS error numbers to Node file errors. Pruv determines names. */
export function fileError(failure: { error: number; os: number }, syscall: string, path: string): NodeJS.ErrnoException {
  const named = requireAssets().osErrorName(process.platform === 'win32', failure.os, failure.error);
  const map = getSystemErrorMap();
  const errno = named ? [...map].find(([, [name]]) => name === named)?.[0] : -failure.os;
  const [code, text] = (errno === undefined ? undefined : map.get(errno)) ?? [named || 'UNKNOWN', 'unknown error'];
  return Object.assign(new Error(`${code}: ${text}, ${syscall} '${path}'`), { errno, code, syscall, path });
}

export interface DownloadOptions {
  asset: UpdateAsset;
  /** workDir/download */
  directory: string;
  jobId: string;
  signal: AbortSignal;
  onProgress(received: number, total: number): void;
  onVerifying(): void;
  /** Allow shorter stall timeouts in tests. */
  stallMs?: number;
}

/** Use the package suffix for Linux updates and .zip by default. */
export function archiveExtension(url: string): '.tar.gz' | '.AppImage' | '.zip' {
  let path = url;
  try { path = new URL(url).pathname; } catch { /* Validate the URL during download. */ }
  const lower = path.toLowerCase();
  if (lower.endsWith('.appimage')) return '.AppImage';
  const tar = requireAssets().hasSuffix(lower, TAR_SUFFIX);
  return tar ? TAR_SUFFIX : '.zip';
}

/** Download under the job ID. Name partial files by SHA-256 to resume across job IDs. */
export async function downloadAsset(options: DownloadOptions): Promise<string> {
  const { asset, directory, jobId, signal } = options;
  signal.throwIfAborted();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const api = requireAssets();
  const partName = asset.sha256 + PART_SUFFIX;
  const partPath = join(directory, partName);
  const archiveUrl = asset.url;
  const names = readdirSync(directory);
  const stale = api.staleParts(names, partName, PART_SUFFIX);
  for (const index of stale) rmSync(join(directory, names[index]), { force: true });
  const existing = statSync(partPath, { throwIfNoEntry: false })?.size ?? 0;
  const transfer = new api.Transfer(asset.size, existing, responseCodes);
  const startPlan = api.downloadStart(existing, transfer.position(), asset.size);
  let offset = startPlan.offset;
  if (startPlan.remove) rmSync(partPath, { force: true });
  // Complete files require no more bytes, so skip free space checks and receive timers.
  if (startPlan.receive) {
    const space = await statfs(directory);
    const free = Number(space.bavail) * Number(space.bsize);
    const fits = transfer.space(free, SPACE_COPIES);
    if (!fits) {
      throw new Error(t('desktopSystem.update.noSpace', { mb: Math.ceil(asset.size * SPACE_COPIES / 1048576).toLocaleString(uiLocale()) }));
    }
  }
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  signal.throwIfAborted();
  let stall: NodeJS.Timeout | undefined;
  let stalled = false;
  let received = offset;
  let response: IncomingMessage | undefined;
  try {
    if (startPlan.receive) {
      const controller = new AbortController();
      let output: ReturnType<typeof createWriteStream> | undefined;
      const watch = () => {
        if (stall) { stall.refresh(); return; }
        stall = setTimeout(() => { stalled = true; stop(); }, options.stallMs ?? STALL_MS);
      };
      const stop = () => {
        // Use the request signal only while awaiting headers. During transfer close both ends directly.
        if (!output) controller.abort();
        else {
          output.destroy();
          response?.destroy();
        }
      };
      subscription = addAbortListener(signal, stop);
      watch();
      options.onProgress(received, asset.size);
      for (;;) {
        response = await openChecked(asset.url, offset, controller.signal, api);
        controller.signal.throwIfAborted();
        const code = response.statusCode ?? 0;
        const { start, total } = api.downloadRange(response.headers['content-range'] ?? '');
        const action = transfer.response(code, start, total);
        if (action === 1) { offset = transfer.position(); received = offset; break; }
        if (action === 2) { discard(response); throw new Error(t('desktopSystem.update.partMismatch')); }
        if (action === 3) { discard(response); throw new Error(t('desktopSystem.update.assetHttp', { status: code })); }
        if (action === 4) { discard(response); throw new Error(t('desktopSystem.update.rangeMismatch')); }
        if (action === 5) {
          discard(response);
          rmSync(partPath, { force: true });
          offset = transfer.position(); received = offset;
          continue;
        }
        break;
      }
      if (!api.downloadLength([response.headers['content-length']].flatMap(value => value ?? []), offset, asset.size)) {
        discard(response);
        throw new Error(t('desktopSystem.update.lengthMismatch'));
      }
      const queue = api.writeQueue(process.platform, offset);
      if (!queue.append) rmSync(partPath, { force: true });
      const source = response;
      let last = 0;
      // Bound writev queues separately from the buffer used to hash the closed file.
      const sink = createWriteStream(partPath, {
        flags: queue.append ? 'a' : 'w', mode: 0o600, highWaterMark: queue.capacity,
        fs: {
          open: openPart, close,
          write(fd, chunk: Buffer, start, size, position, done) {
            write(fd, chunk, start, size, position, (error, count, buffer) => {
              done(error, count, buffer);
              if (!error && count === size && size === chunk.length) releaseChunk(chunk);
            });
          },
          writev(fd, chunks: Buffer[], position, done) {
            writev(fd, chunks, position, (error, count, buffers) => {
              const complete = !error && count === chunks.reduce((total, chunk) => total + chunk.length, 0);
              done(error, count, buffers);
              if (complete) chunks.forEach(releaseChunk);
            });
          },
        },
      });
      output = sink;
      // Fail writes on premature response termination. Finish pending writes only on normal EOF.
      const stopWatching = finished(source, error => {
        if (error) sink.destroy(error);
        else if (!sink.destroyed) sink.end();
      });
      // Even if canceled during open, wait for close before the next request reopens the partial file.
      const closed = new Promise<void>((resolve, reject) => {
        let failure: Error | undefined;
        sink.once('error', error => {
          failure = error;
          source.destroy();
        });
        sink.once('close', () => {
          if (signal.aborted) reject(signal.reason);
          else if (stalled) reject(new Error(t('desktopSystem.update.stalled')));
          else if (failure) reject(failure);
          else resolve();
        });
      });
      // Give small Mac writes one millisecond to coalesce across I/O turns.
      // Flush a full batch early. Writable.end also flushes the tail.
      let flush: NodeJS.Timeout | undefined;
      const uncork = () => {
        flush = undefined;
        if (!sink.destroyed) sink.uncork();
      };
      // Handle progress and writes in one listener so cancellation during notification drops the chunk.
      const resume = () => source.resume();
      const receiveChunk = (chunk: Buffer) => {
        if (sink.destroyed) return;
        try {
          watch();
          received = api.downloadReceived(received, chunk.byteLength, asset.size);
          if (received === -1) throw new Error(t('desktopSystem.update.receivedTooBig'));
          const now = Date.now();
          if (now - last > 250) { last = now; options.onProgress(received, asset.size); }
          if (sink.destroyed) { source.destroy(); return; }
          if (queue.batch) {
            if (sink.writableLength + chunk.byteLength >= queue.batch) {
              if (flush) { clearTimeout(flush); uncork(); }
            } else if (!flush) {
              sink.cork();
              flush = setTimeout(uncork, queue.delay);
            }
          }
          if (!sink.write(chunk)) {
            source.pause();
            sink.once('drain', resume);
          }
        } catch (error) {
          sink.destroy(error as Error);
          source.destroy();
        }
      };
      source.on('data', receiveChunk);
      try {
        await closed;
      } finally {
        source.off('data', receiveChunk);
        sink.off('drain', resume);
        stopWatching();
        if (flush) clearTimeout(flush);
      }
      // Use only the original signal for subsequent hashing and leave completed transfers alone.
      subscription?.[Symbol.dispose]();
      signal.throwIfAborted();
      options.onProgress(received, asset.size);
    }
    clearTimeout(stall);
    const size = statSync(partPath, { throwIfNoEntry: false })?.size ?? 0;
    const complete = transfer.complete(size);
    if (!complete) throw new Error(t('desktopSystem.update.receivedSize', { size: size.toLocaleString(uiLocale()), total: asset.size.toLocaleString(uiLocale()) }));
    options.onVerifying();
    const hash = await sha256File(partPath, signal, startPlan.cached);
    signal.throwIfAborted();
    const accepted = transfer.done(size, hash, asset.sha256);
    if (!accepted) {
      rmSync(partPath, { force: true });
      throw new Error(t('desktopSystem.update.shaMismatch'));
    }
    const zipPath = join(directory, `${jobId}${archiveExtension(archiveUrl)}`);
    renameSync(partPath, zipPath);
    return zipPath;
  } catch (error) {
    const disconnected = api.downloadDisconnected(error instanceof Error ? error.message : '');
    const failure = api.transferFailure(stalled, signal.aborted, disconnected);
    if (failure === 1) throw new Error(t('desktopSystem.update.stalled'));
    if (failure === 2) throw new Error(t('desktopSystem.update.connectionLost'));
    throw error;
  } finally {
    // Clean up timers, abort listeners and connections on success, failure or cancellation. Completed responses are unaffected.
    clearTimeout(stall);
    subscription?.[Symbol.dispose]();
    if (response) discard(response);
  }
}
