import { nativeImage, type NativeImage } from 'electron';
import { isAbsolute } from 'node:path';
import type { ThumbnailSource } from '../shared/contracts';
import { audioArt } from './audio-art';
import type { IpcRegister } from './ipc-register';
import { pdfFirstPage } from './pdf-first-page';
import { rasterSide, type SvgRaster } from './svg-raster';

// Fetch native file library thumbnails asynchronously through macOS QuickLook or the Windows shell.
// Convert once to JPEG or PNG for transparent images. Grid cards use object-fit: cover for a centered square crop.
// The backend verifies paths. Generate thumbnails only for verified paths and keep them off disk.
// Linux lacks native thumbnails. Synchronous Windows shell thumbnails on the main process cannot be time-limited.
// On both platforms use bytes from backend-verified handles for images and capture PDF first pages in a hidden viewer (pdf-first-page.ts).
// Native thumbnail providers are available only on macOS and Windows.
const HAS_OS_THUMBNAIL = typeof nativeImage.createThumbnailFromPath === 'function';
const WINDOWS = process.platform === 'win32';
const CACHE_LIMIT = 300;
/** Do not keep longer data URLs (large reply GIF and WebP originals) across CACHE_LIMIT entries. */
const CACHED_URL_LIMIT = 4 * 1024 * 1024;
/** Shrink longer covers before sending them to a connected computer. The screen draws them small. */
const REMOTE_COVER_LIMIT = 1024 * 1024;
const PARALLEL = 3;
/** Initial box. Retina scaling can yield 800 pixels for a 400 px reply image at 2x. */
const BOX = 400;
/** Maximum box size for retries. */
const MAX_BOX = 1024;
/** Short edge target for sharp rendering of the largest cell (220 px) on Retina. */
const SIDE = 512;
/** Long edge target for 400 CSS px reply results and large attachments on Retina. */
const LONG = 800;
/** Reply display box at 3x scale. Maximum line width is 768 CSS px (2304 pixels). Allow 768 pixels for the 250 CSS px height cap plus margin. */
const REPLY_BOX = { width: 2304, height: 768 };
/** The 12 MiB compressed limit leaves decoded memory unbounded. Use type icons for large images because decoding is synchronous on the main process. Allow 12 MP photos (4032x3024). */
const MAX_PIXELS = 4096 * 4096;

interface ThumbnailDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: ThumbnailRemote): Promise<unknown>;
  isQuitting(): boolean;
  /** Isolated window for rasterizing SVGs in replies (svg-raster.ts). */
  raster: SvgRaster;
}

/** Use the larger scale for a 512 px short edge or 800 px long edge, capping the SVG long edge at 2048 px. */
function svgBox(width: number, height: number, reply = false): { width: number; height: number } {
  // Vector display images can scale up to fit the box while preserving aspect ratio.
  if (reply) {
    const fit = Math.min(REPLY_BOX.width / width, REPLY_BOX.height / height);
    return { width: rasterSide(width * fit), height: rasterSide(height * fit) };
  }
  let scale = Math.max(SIDE / Math.min(width, height), LONG / Math.max(width, height));
  if (Math.max(width, height) * scale > 2048) scale = 2048 / Math.max(width, height);
  return { width: rasterSide(width * scale), height: rasterSide(height * scale) };
}

/** Remote request marker. Only the gateway-provided origin can supply tempVisible and insideOnly. */
type ThumbnailRemote = { remote?: true; tempVisible?: true; insideOnly?: true };

/** Yield the main process between costly synchronous image operations to keep input events flowing. */
function breathe(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

let lane: Promise<unknown> = Promise.resolve();
/**
 * Queue expensive synchronous steps across all thumbnails, running one per event loop turn. With three concurrent thumbnails,
 * combining steps in one turn stalled the main process for over 0.1 seconds.
 */
function step<T>(work: () => T): Promise<T> {
  const run = lane.then(breathe).then(work);
  lane = run.catch(() => undefined);
  return run;
}

/** Check for any transparent pixel in a four-byte bitmap with alpha in the fourth byte. */
function hasTransparency(pixels: Buffer): boolean {
  for (let index = 3; index < pixels.length; index += 4) if (pixels[index] < 255) return true;
  return false;
}

/** Read dimensions from PNG, JPEG, GIF or WebP headers. Return null on failure. */
function encodedSize(bytes: Buffer): { width: number; height: number } | null {
  // PNG stores width and height in IHDR, the first chunk after the 8-byte signature.
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  // GIF stores little-endian uint16 width and height at offsets 6 and 8 after the signature.
  if (bytes.length >= 10 && bytes.toString('ascii', 0, 3) === 'GIF') return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  // WebP dimension offsets depend on the first RIFF chunk type (VP8X, VP8L or VP8 ).
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16);
    if (kind === 'VP8X' && bytes.length >= 30) return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8 ' && bytes.length >= 30) return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  // Follow JPEG markers to a start of frame (SOF0–15 excluding C4, C8 and CC) and read height and width.
  let index = 2;
  while (index + 9 <= bytes.length) {
    if (bytes[index] !== 0xff) return null;
    const marker = bytes[index + 1];
    if (marker === 0xff) { index += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: bytes.readUInt16BE(index + 7), height: bytes.readUInt16BE(index + 5) };
    }
    index += 2 + bytes.readUInt16BE(index + 2);
  }
  return null;
}

/**
 * Convert once to a data URL and return actual pixel dimensions. On macOS getSize and the bitmap reflect the requested box,
 * so read actual dimensions from the encoded PNG or JPEG header.
 */
function encode(image: NativeImage, transparent: boolean): { url: string; width: number; height: number } | null {
  const bytes = transparent ? image.toPNG() : image.toJPEG(82);
  const size = encodedSize(bytes);
  if (!size?.width || !size.height) return null;
  return { url: `data:image/${transparent ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}`, ...size };
}

/** Encode transparent images as PNG and others as JPEG data URLs. Return null on failure. */
async function generate(path: string, media: NonNullable<ThumbnailSource['media']>): Promise<string | null> {
  try {
    const image = await nativeImage.createThumbnailFromPath(path, { width: BOX, height: BOX });
    if (image.isEmpty()) return null;
    // Bitmap extraction costs several times more than JPEG encoding. Unsupported video previews (WebM, MKV and AVI on macOS)
    // yield square file icons, so encode video previews first and inspect only square bitmaps.
    let transparent = false;
    let result = media === 'video' ? await step(() => encode(image, false)) : null;
    if (!result || result.width === result.height) {
      // Check transparency on the small bitmap (box size on macOS). Video frames and PDF pages are opaque,
      // so transparency indicates a fallback file icon. Skip conversion and use the type icon.
      transparent = await step(() => hasTransparency(image.toBitmap()));
      if (transparent && media !== 'image') return null;
      result ??= await step(() => encode(image, transparent));
    }
    if (!result) return null;
    const short = Math.min(result.width, result.height);
    // For narrow aspect ratios, retry with a larger box targeting a short edge near 512 pixels. The OS leaves small originals unscaled,
    // so keep the retry only if it is larger.
    if (short < 384 && Math.max(result.width, result.height) >= 243) {
      const box = Math.min(MAX_BOX, Math.ceil(BOX * SIDE / short));
      if (box > BOX) {
        const larger = await nativeImage.createThumbnailFromPath(path, { width: box, height: box });
        const encoded = larger.isEmpty() ? null : await step(() => encode(larger, transparent));
        if (encoded && Math.min(encoded.width, encoded.height) > short) result = encoded;
      }
    }
    return result.url;
  } catch { return null; }
}

/** Downscale the hidden viewer's first PDF page to a maximum long edge of LONG and encode as a JPEG data URL. */
async function encodeFirstPage(image: NativeImage): Promise<string | null> {
  try {
    const { width, height } = image.getSize();
    if (!width || !height) return null;
    const fit = LONG / Math.max(width, height);
    const scaled = fit < 1 ? await step(() => image.resize({ width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) })) : image;
    return (await step(() => encode(scaled, false)))?.url ?? null;
  } catch { return null; }
}

/** Identify PNG, JPEG, WebP or GIF MIME type from header bytes. Return null otherwise. */
function headMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  return null;
}

/**
 * Generate from bytes read through the same backend-verified handle without reopening the path.
 * If nativeImage cannot decode the format (it reads only PNG and JPEG), return the original data URL only up to 2 MiB, otherwise null.
 * Reply display returns GIF and WebP originals whole so they show and animate; the backend byte limit still applies.
 */
async function generateFromBytes(bytes: Buffer, reply = false): Promise<string | null> {
  try {
    const mime = headMime(bytes);
    if (!mime) return null;
    // Apply size limits to all formats, including the original data URL fallback after decode failure.
    const size = encodedSize(bytes);
    if (!size || size.width * size.height > MAX_PIXELS) return null;
    const image = await step(() => nativeImage.createFromBuffer(bytes));
    if (image.isEmpty()) {
      const whole = bytes.length <= 2 * 1024 * 1024 || (reply && (mime === 'image/gif' || mime === 'image/webp'));
      return whole ? `data:${mime};base64,${bytes.toString('base64')}` : null;
    }
    const { width, height } = image.getSize();
    // Fit display images proportionally in the box. For cards use the larger scale for short edge SIDE or long edge LONG. Never upscale.
    const fit = reply ? Math.min(REPLY_BOX.width / width, REPLY_BOX.height / height) : Math.max(SIDE / Math.min(width, height), LONG / Math.max(width, height));
    const scaled = fit < 1 ? await step(() => image.resize({ width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) })) : image;
    const transparent = await step(() => hasTransparency(scaled.toBitmap()));
    const result = await step(() => encode(scaled, transparent));
    return result?.url ?? null;
  } catch { return null; }
}

/**
 * File library grid thumbnails are optional. Return null on backend verification failure, shutdown or generation failure so the UI uses type icons.
 * Key by verified path, size and modification time to regenerate overwritten files. Cache null failures to avoid retries on every redraw.
 * Deduplicate concurrent requests by key and process in arrival order with at most PARALLEL jobs.
 */
export function registerThumbnails(deps: ThumbnailDependencies): { thumbnail(target: unknown, remote?: boolean | ThumbnailRemote): Promise<string | null> } {
  const cache = new Map<string, string | null>();
  const making = new Map<string, Promise<string | null>>();
  const waiting: Array<() => void> = [];
  let running = 0;

  /** Evict least recently used entries first. Reinsertion moves them to the end of the Map. */
  function remember(key: string, value: string | null): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  }

  async function inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (running < PARALLEL) running += 1;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await work(); }
    finally {
      // Hand the slot directly to a waiting request.
      const next = waiting.shift();
      if (next) next(); else running -= 1;
    }
  }

  // Remote devices undergo the same checks.
  // Options match remoteOptions(origin) in main.ts, including temporary visibility. Accept booleans for legacy callers.
  const thumbnail = async (target: unknown, remote: boolean | ThumbnailRemote = false): Promise<string | null> => {
    if (deps.isQuitting()) return null;
    const options: ThumbnailRemote | undefined = typeof remote === 'boolean' ? (remote ? { remote: true } : undefined) : remote;
    const backendOptions = options?.remote ? { remote: true as const, ...(options.tempVisible ? { tempVisible: true as const } : {}),
      ...(options.insideOnly ? { insideOnly: true as const } : {}) } : undefined;
    let source: ThumbnailSource | null;
    try { source = await deps.callBackend({ kind: 'thumbnail-source', target }, backendOptions) as ThumbnailSource | null; }
    catch { return null; }
    // Require backend header verification for images, video and PDFs. Files with misleading extensions retain their type icon.
    if (!source?.media || typeof source.path !== 'string' || !isAbsolute(source.path)
      || !Number.isSafeInteger(source.size) || source.size < 0 || typeof source.modified !== 'string') return null;
    // Keep local artwork intact. Fit large remote covers to the grid before sending them over the app socket.
    if (source.media === 'audio') {
      const audio = source;
      return inTurn(async () => {
        const art = await audioArt(audio);
        if (!backendOptions || !art || art.length < REMOTE_COVER_LIMIT) return art;
        // A cover too large to decode still goes as it is while the socket can carry it.
        const small = await generateFromBytes(Buffer.from(art.slice(art.indexOf(',') + 1), 'base64'));
        return small ?? (art.length < CACHED_URL_LIMIT ? art : null);
      });
    }
    // Keep only the row for images exceeding the 12 MiB byte transfer limit.
    if (source.noBytes === true) return null;
    // Separate SVG keys to avoid cached nulls from the regular path.
    // Separate large reply body images (display) from card-sized previews such as progress entries.
    const reply = typeof target === 'object' && target !== null && 'replyImage' in target && (target as { display?: unknown }).display === true;
    const key = `${reply ? 'reply\n' : ''}${source.svgCandidate === true ? 'svg\n' : ''}${source.path}\n${source.size}\n${source.modified}`;
    const known = cache.get(key);
    if (known !== undefined) { remember(key, known); return known; }
    let job = making.get(key);
    if (!job) {
      const first = source;
      const { path, media } = source;
      const bytes = typeof first.bytes === 'string' ? Buffer.from(first.bytes, 'base64') : null;
      // Skip caching SVGs dropped during queue overflow or shutdown so they retry when visible again.
      let unremembered = false;
      // Windows shell PDF previews may be unavailable. Use the Linux built-in viewer path on Windows and only during tests on macOS.
      // pdf-first-page.ts serializes its own windows, so release the shared thumbnail slot (inTurn).
      const pdfCapture = media === 'pdf' && (WINDOWS || process.platform === 'linux' || process.env.LAIR_FORCE_PDF_CAPTURE === '1');
      job = (pdfCapture ? pdfFirstPage(path, deps.isQuitting).then(page => page ? encodeFirstPage(page) : null) : first.svgCandidate === true ? (async () => {
        // Rasterize reply SVGs only in the dedicated window after byte validation. Skip native thumbnails.
        // Queue only byte checks here. The rendering window queues its own work to free shared slots.
        const second = await inTurn(async () => {
          try { return await deps.callBackend({ kind: 'thumbnail-source', target, bytes: true }, backendOptions) as ThumbnailSource | null; }
          catch { return null; }
        });
        if (!second || second.path !== first.path || second.size !== first.size || second.modified !== first.modified
          || !second.svg || typeof second.bytes !== 'string' || !(second.svg.width > 0) || !(second.svg.height > 0)) return null;
        const image = await deps.raster.rasterize(Buffer.from(second.bytes, 'base64'), svgBox(second.svg.width, second.svg.height, reply));
        if (image === undefined) { unremembered = true; return null; }
        if (!image) return null;
        return (await step(() => encode(image, true)).catch(() => null))?.url ?? null;
      })() : inTurn(async () => {
        if (bytes) return generateFromBytes(bytes, reply);
        // Windows shell decoding can stall the main process on large files. Use bytes for images and embedded thumbnails for Office documents.
        if (HAS_OS_THUMBNAIL && !(WINDOWS && (media === 'image' || media === 'document'))) {
          const os = await generate(path, media);
          // If the OS returns only a file icon (null), try the document's embedded thumbnail.
          if (os || media !== 'document') return os;
        }
        // Without native thumbnails or for Windows images, reverify the same target with bytes for images and embedded document thumbnails only.
        if (media !== 'image' && media !== 'document') return null;
        let second: ThumbnailSource | null;
        try { second = await deps.callBackend({ kind: 'thumbnail-source', target, bytes: true }, backendOptions) as ThumbnailSource | null; }
        catch { return null; }
        // A file changed in the meantime gets a new key on the next request.
        if (!second || second.path !== first.path || second.size !== first.size || second.modified !== first.modified || typeof second.bytes !== 'string') return null;
        const secondBytes = Buffer.from(second.bytes, 'base64');
        // Fall back to Windows native thumbnails for unsupported byte formats such as BMP, TIFF and ICO.
        if (media === 'image' && WINDOWS && HAS_OS_THUMBNAIL && !headMime(secondBytes)) return generate(path, media);
        return generateFromBytes(secondBytes, reply);
      })).then(value => { if (!unremembered && (value?.length ?? 0) <= CACHED_URL_LIMIT) remember(key, value); return value; }).finally(() => making.delete(key));
      making.set(key, job);
    }
    return job;
  };
  deps.handle('lair:file-thumbnail', async (_event, target: unknown): Promise<string | null> => thumbnail(target));
  return { thumbnail };
}
