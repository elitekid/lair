// Hidden image window preload. Decode, resize, encode and measure the range of image bytes from the main process, then return only the result.
// Keep expensive work in this renderer process and expose no APIs to the page.
import { ipcRenderer } from 'electron';
import type { BlurResult } from '../image-blur-worker';
import { blurBitmap, hasTransparency, premultiply } from '../../logic/image-blur';

/** In 'poster' mode, convert the first video frame at url to JPEG and leave source empty. */
export interface ImageJob { id: number; source: Uint8Array; mode: 'process' | 'measure' | 'poster'; url?: string; longSide: number; blur: number; thumbnail: boolean; jpegSource: boolean; jpegQuality: number; maxBytes: number }
export type ImageJobResult =
  | { id: number; ok: true; bytes: Uint8Array; png: boolean; width: number; height: number; range?: readonly [number, number]; thumbnail?: Uint8Array }
  | { id: number; ok: true; measured: readonly [number, number] | null }
  | { id: number; ok: false; tooLarge?: true };

/** Allow for compositing rounding after reading the saved output with the same decoder. */
const DECODE_MARGIN = 2;

function context(width: number, height: number): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('no-context');
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx };
}

/** Minimum and maximum across all three color channels, excluding alpha. */
function channelRange(data: Uint8ClampedArray): [number, number] {
  let low = 255, high = 0;
  for (let at = 0; at < data.length; at += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const value = data[at + channel];
      if (value < low) low = value;
      if (value > high) high = value;
    }
  }
  return [low, high];
}

async function storedRange(encoded: Blob): Promise<[number, number] | null> {
  const bitmap = await createImageBitmap(encoded);
  try {
    const { ctx } = context(bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, 0, 0);
    const [low, high] = channelRange(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data);
    return [Math.max(0, low - DECODE_MARGIN), Math.min(255, high + DECODE_MARGIN)];
  } finally { bitmap.close(); }
}

/** First-frame timeout, shorter than the window's job timeout in image-render.ts. */
const FRAME_TIMEOUT_MS = 30_000;

async function poster(job: ImageJob): Promise<ImageJobResult> {
  const video = document.createElement('video');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    video.muted = true;
    video.preload = 'auto';
    // Without this setting the canvas becomes tainted and cannot be exported. The response includes Access-Control-Allow-Origin.
    video.crossOrigin = 'anonymous';
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), FRAME_TIMEOUT_MS);
      video.addEventListener('loadeddata', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('video-error')), { once: true });
      video.src = job.url ?? '';
    });
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight) return { id: job.id, ok: false };
    const scale = Math.max(videoWidth, videoHeight) / job.longSide;
    const width = scale > 1 ? Math.max(1, Math.round(videoWidth / scale)) : videoWidth;
    const height = scale > 1 ? Math.max(1, Math.round(videoHeight / scale)) : videoHeight;
    const { canvas, ctx } = context(width, height);
    ctx.drawImage(video, 0, 0, width, height);
    // Re-encode complex frames at lower quality if they exceed the image size limit.
    for (const quality of [job.jpegQuality, 70, 50]) {
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
      if (blob.size === 0) return { id: job.id, ok: false };
      if (blob.size <= job.maxBytes) return { id: job.id, ok: true, bytes: new Uint8Array(await blob.arrayBuffer()), png: false, width, height };
    }
    return { id: job.id, ok: false, tooLarge: true };
  } finally {
    clearTimeout(timer);
    video.removeAttribute('src');
    video.load();
  }
}

type RenderJob = ImageJob & { source: Uint8Array<ArrayBuffer>; nativeBlur: boolean };

async function run(job: RenderJob): Promise<ImageJobResult> {
  if (job.mode === 'poster') return poster(job);
  if (job.mode === 'measure') return { id: job.id, ok: true, measured: await storedRange(new Blob([job.source], { type: 'image/jpeg' })) };
  const bitmap = await createImageBitmap(new Blob([job.source]));
  try {
    const scale = Math.max(bitmap.width, bitmap.height) / job.longSide;
    const width = scale > 1 ? Math.max(1, Math.round(bitmap.width / scale)) : bitmap.width;
    const height = scale > 1 ? Math.max(1, Math.round(bitmap.height / scale)) : bitmap.height;
    const { canvas, ctx } = context(width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    let transparent = false;
    if (!job.jpegSource || job.blur > 0) {
      const pixels = ctx.getImageData(0, 0, width, height);
      if (job.blur > 0) {
        // IPC copies the input, so even a failed worker leaves the TS path its original pixels.
        const bytes = new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
        const result: BlurResult | null = job.nativeBlur
          ? await ipcRenderer.invoke('lair-image:blur', bytes, width, height).catch(() => null)
          : null;
        const alpha = !result && !job.jpegSource && hasTransparency(pixels.data);
        if (alpha) premultiply(pixels.data, false);
        const blurred = result?.pixels ?? await blurBitmap(bytes, width, height, job.blur);
        const next = new ImageData(new Uint8ClampedArray(blurred.buffer, blurred.byteOffset, blurred.byteLength), width, height);
        if (alpha) premultiply(next.data, true);
        ctx.putImageData(next, 0, 0);
        transparent = result?.transparent ?? (!job.jpegSource && hasTransparency(next.data));
      } else {
        transparent = hasTransparency(pixels.data);
      }
    }
    const blob = await canvas.convertToBlob(transparent ? { type: 'image/png' } : { type: 'image/jpeg', quality: job.jpegQuality / 100 });
    if (blob.size === 0) return { id: job.id, ok: false };
    if (blob.size > job.maxBytes) return { id: job.id, ok: false, tooLarge: true };
    // Transparent images show the background, so omit the range to assume the full interval. Keep the image if optional range or thumbnail generation fails.
    const range = transparent ? null : await storedRange(blob).catch(() => null);
    let thumbnail: Uint8Array | undefined;
    if (job.thumbnail) try {
      const shrink = Math.max(width, height) / 128;
      const tw = shrink > 1 ? Math.max(1, Math.round(width / shrink)) : width;
      const th = shrink > 1 ? Math.max(1, Math.round(height / shrink)) : height;
      const small = context(tw, th);
      small.ctx.drawImage(canvas, 0, 0, tw, th);
      thumbnail = new Uint8Array(await (await small.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.65 })).arrayBuffer());
    } catch { thumbnail = undefined; }
    return { id: job.id, ok: true, bytes: new Uint8Array(await blob.arrayBuffer()), png: transparent, width, height, ...(range ? { range } : {}), ...(thumbnail ? { thumbnail } : {}) };
  } finally { bitmap.close(); }
}

ipcRenderer.on('lair-image:job', async (_event, job: RenderJob) => {
  let result: ImageJobResult;
  try { result = await run(job); } catch { result = { id: job.id, ok: false }; }
  ipcRenderer.send('lair-image:result', result);
});
