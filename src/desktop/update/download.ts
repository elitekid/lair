import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { requireAssets, responseCodes, updateRequest, withVerifier } from '../assets-native';
import type { UpdateAsset } from './types';
import { t } from '../../shared/i18n/desktop-system';
import { uiLocale } from '../../shared/i18n/core';

const STALL_MS = 30_000;
const SPACE_COPIES = 3;
const PART_SUFFIX = '.part';
const TAR_SUFFIX = '.tar.gz';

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
  const startPlan = api.downloadStart(existing, asset.size);
  const { offset } = startPlan;
  if (startPlan.remove) rmSync(partPath, { force: true });
  // Complete files require no more bytes, so skip free space checks and receive timers.
  if (startPlan.receive) {
    const space = await statfs(directory);
    const free = Number(space.bavail) * Number(space.bsize);
    const fits = api.downloadSpace(asset.size, offset, free, SPACE_COPIES);
    if (!fits) {
      throw new Error(t('desktopSystem.update.noSpace', { mb: Math.ceil(asset.size * SPACE_COPIES / 1048576).toLocaleString(uiLocale()) }));
    }
    signal.throwIfAborted();
    options.onProgress(offset, asset.size);
    const reply = await updateRequest(signal, 'asset', async (stop, net) => {
      let failure: { reason: unknown } | undefined;
      const timer = setInterval(() => {
        if (failure || signal.aborted) return;
        try {
          const received = statSync(partPath, { throwIfNoEntry: false })?.size ?? 0;
          options.onProgress(received, asset.size);
        } catch (reason) {
          failure = { reason };
          stop.cancel();
        }
      }, 250);
      try {
        const result = await api.updateDownload(stop, net, asset.url, partPath, offset, asset.size, options.stallMs ?? STALL_MS, responseCodes);
        if (failure) throw failure.reason;
        return result;
      } finally {
        clearInterval(timer);
      }
    });
    if (reply.code !== 0) {
      const syscall = ({ 14: 'unlink', 15: 'open', 16: 'write', 17: 'close' } as Record<number, string>)[reply.code];
      throw fileError(reply, syscall, partPath);
    }
  }
  signal.throwIfAborted();
  const size = statSync(partPath, { throwIfNoEntry: false })?.size ?? 0;
  if (startPlan.receive) options.onProgress(size, asset.size);
  if (!api.downloadComplete(size, asset.size)) {
    throw new Error(t('desktopSystem.update.receivedSize', { size: size.toLocaleString(uiLocale()), total: asset.size.toLocaleString(uiLocale()) }));
  }
  options.onVerifying();
  const hash = await sha256File(partPath, signal, startPlan.cached);
  signal.throwIfAborted();
  if (!api.transferDone(asset.size, size, hash, asset.sha256)) {
    rmSync(partPath, { force: true });
    throw new Error(t('desktopSystem.update.shaMismatch'));
  }
  const zipPath = join(directory, `${jobId}${archiveExtension(archiveUrl)}`);
  renameSync(partPath, zipPath);
  return zipPath;
}
