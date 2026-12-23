/**
 * Stream the source video to a per-attempt temporary directory to keep up to 64 MiB out of memory and IPC.
 * Check the container (H.264 sample description for MP4, EBML DocType for WebM), then return a first-frame image for the store to commit.
 * On failure remove only this attempt's directory. Serve lair-theme://video/probe/<random name> via protocol.ts only during hidden-window rendering.
 * The caller supplies render to keep this module independent of Electron.
 */
import { assetDigest, assetHasher, requireAssets } from '../assets-native';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ThemeFileOpen } from '../../host/theme-file';
import { cleanVideoName } from '../../logic/theme-values';
import { THEME_LIMITS, THEME_VIDEO_TYPES, type ThemeVideoExtension } from '../../shared/theme-catalog';

const CHUNK = 1024 * 1024;
// Pruv-generated header length, box count, moov size and import decision table.
const videoLimits = [4096,10000,16777216] as const;
// native/build.mjs checks these against Pruv output.
const videoBox = '1120112000001120';
const videoSource = '11112203';
const videoPoster = '0000000000010000';
const sourceErrors = [null, 'not-found', 'not-video', 'video-too-large'] as const;
const containers = [null, 'mp4', 'webm'] as const;

export interface VideoPosterImage { bytes: Uint8Array; width: number; height: number }
/** Encode the URL's first video frame as JPEG. Return null on load failure, timeout or zero size. */
export type VideoPosterRender = (url: string) => Promise<VideoPosterImage | null>;

export type ThemeVideoSource = { path: string } | { bytes: Uint8Array; name: string };
export type ThemeVideoFailure = { ok: false; code: 'not-found' | 'not-video' | 'video-too-large' | 'internal' };
/** Video ready for commit. The store moves path into the theme directory and calls discard to clean up even if the move fails. */
export interface PreparedThemeVideo {
  path: string;
  /** videos/<16-character content hash>.<extension> */
  file: string;
  name: string;
  bytes: number;
  /** First frame with its storage name in images. */
  poster: VideoPosterImage & { name: string };
  discard(): Promise<void>;
}

class VideoError extends Error {
  constructor(readonly code: ThemeVideoFailure['code']) { super(code); }
}

/** Return the container or null unless the file is H.264 MP4 or WebM. */
export async function detectVideoFile(path: string): Promise<ThemeVideoExtension | null> {
  const api = requireAssets();
  if (/[\0\uD800-\uDFFF]/u.test(path)) return null;
  const kind = await api.videoKind(new api.PruvCancel(), path, ...videoLimits);
  if (kind < 0) throw new Error('not-found');
  return containers[kind] ?? null;
}

// First frame
/** Map the final URL component to a temporary path only during frame extraction. */
const probes = new Map<string, string>();

/** protocol.ts opens active probe names here. Return null otherwise. The caller closes the file. */
export async function openVideoProbe(name: string): Promise<ThemeFileOpen | null> {
  const path = probes.get(name);
  if (!path) return null;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return null;
  const info = await handle.stat().catch(() => null);
  if (!info?.isFile()) { await handle.close().catch(() => undefined); return null; }
  return { handle, size: info.size, type: THEME_VIDEO_TYPES[name.endsWith('.webm') ? 'webm' : 'mp4'] };
}

/** Return the first frame or null on decode failure or oversized output. */
export async function renderVideoFile(path: string, extension: ThemeVideoExtension, render: VideoPosterRender): Promise<VideoPosterImage | null> {
  const name = `${randomBytes(16).toString('hex')}.${extension}`;
  probes.set(name, path);
  try {
    const image = await render(`lair-theme://video/probe/${name}`);
    if (!image) return null;
    const size = image.bytes.byteLength;
    const slot = Number(size > 0) * 8 + Number(size > THEME_LIMITS.imageOutBytes) * 4
      + Number(image.width > 0) * 2 + Number(image.height > 0);
    return videoPoster[slot] === '1' ? image : null;
  } finally { probes.delete(name); }
}

// Import
async function writeAll(out: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let done = 0; done < chunk.length;) done += (await out.write(chunk, done, chunk.length - done)).bytesWritten;
}

function checkSource(present: boolean, regular: boolean, bytes: number): void {
  const slot = Number(present) * 4 + Number(regular) * 2 + Number(bytes > THEME_LIMITS.videoFileBytes);
  const code = sourceErrors[Number(videoSource[slot])];
  if (code) throw new VideoError(code);
}

/** Open regular files with O_NOFOLLOW, using lstat on Windows where unavailable. Check both open file size and bytes actually copied. */
async function copySource(path: string, destination: string): Promise<{ bytes: number; hash: string }> {
  const link = await lstat(path).catch(() => null);
  checkSource(!!link, !!link && !link.isSymbolicLink() && link.isFile(), 0);
  const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!source) throw new VideoError('not-found');
  try {
    const info = await source.stat();
    checkSource(true, info.isFile(), info.size);
    const out = await open(destination, 'wx+', 0o600);
    try {
      const hash = assetHasher();
      const chunk = Buffer.allocUnsafe(CHUNK);
      let bytes = 0;
      for (;;) {
        const { bytesRead } = await source.read(chunk, 0, CHUNK, bytes);
        if (!bytesRead) break;
        bytes += bytesRead;
        checkSource(true, true, bytes);
        const part = chunk.subarray(0, bytesRead);
        hash.update(part);
        await writeAll(out, part);
      }
      await out.sync();
      return { bytes, hash: hash.finish() };
    } finally { await out.close(); }
  } finally { await source.close().catch(() => undefined); }
}

async function writeSource(data: Uint8Array, destination: string): Promise<{ bytes: number; hash: string }> {
  checkSource(true, true, data.byteLength);
  const out = await open(destination, 'wx', 0o600);
  const hash = assetHasher();
  try {
    for (let at = 0; at < data.byteLength; at += CHUNK) {
      const part = data.subarray(at, at + CHUNK);
      hash.update(part);
      await writeAll(out, part);
    }
    await out.sync();
  } finally { await out.close(); }
  return { bytes: data.byteLength, hash: hash.finish() };
}

/** Create this attempt's temporary directory under staging in the data directory on the theme volume. Return error codes on failure. */
export async function prepareThemeVideo(source: ThemeVideoSource, deps: { staging: string; render: VideoPosterRender }): Promise<{ ok: true; video: PreparedThemeVideo } | ThemeVideoFailure> {
  let directory: string | null = null;
  const discard = async (): Promise<void> => { if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined); };
  try {
    await mkdir(deps.staging, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(deps.staging, 'v-'));
    const path = join(directory, 'video');
    const copied = 'path' in source ? await copySource(source.path, path) : await writeSource(source.bytes, path);
    const extension = await detectVideoFile(path);
    const image = extension ? await renderVideoFile(path, extension, deps.render) : null;
    if (!extension || !image) throw new VideoError('not-video');
    const name = cleanVideoName('path' in source ? basename(source.path) : source.name) ?? `video.${extension}`;
    const poster = { ...image, name: `${assetDigest(image.bytes).slice(0, 16)}.jpg` };
    return { ok: true, video: { path, file: `videos/${copied.hash.slice(0, 16)}.${extension}`, name, bytes: copied.bytes, poster, discard } };
  } catch (error) {
    await discard();
    return { ok: false, code: error instanceof VideoError ? error.code : 'internal' };
  }
}

/** Clean up temporary directories left by crashes at startup. */
export const sweepVideoStaging = (staging: string): Promise<void> => rm(staging, { recursive: true, force: true }).catch(() => undefined);
