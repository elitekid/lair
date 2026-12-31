import { nativeImage, type NativeImage } from 'electron';
import type { ThumbnailSource } from '../shared/contracts';
import { requireAssets } from './assets-native';
import { audioArt } from './audio-art';
import type { IpcRegister } from './ipc-register';
import { pdfFirstPage } from './pdf-first-page';
import type { SvgRaster } from './svg-raster';

// Fetch native file library thumbnails asynchronously through macOS QuickLook or the Windows shell.
// Convert once to JPEG or PNG for transparent images. Grid cards use object-fit: cover for a centered square crop.
// The backend verifies paths. Generate thumbnails only for verified paths and keep them off disk.
// Linux lacks native thumbnails. Synchronous Windows shell thumbnails on the main process cannot be time-limited.
// On both platforms use bytes from backend-verified handles for images and capture PDF first pages in a hidden viewer (pdf-first-page.ts).
// Native thumbnail providers are available only on macOS and Windows.
// Sizes, limits and the generation path are decided in native/assets/preview.pruv.
const HAS_OS_THUMBNAIL = typeof nativeImage.createThumbnailFromPath === 'function';
const WINDOWS = process.platform === 'win32';
const CACHE_LIMIT = 300;
const PARALLEL = 3;
/** Initial box. Retina scaling can yield 800 pixels for a 400 px reply image at 2x. */
const BOX = 400;

interface ThumbnailDependencies {
  handle: IpcRegister['handle'];
  callBackend(request: unknown, options?: ThumbnailRemote): Promise<unknown>;
  isQuitting(): boolean;
  /** Isolated window for rasterizing SVGs in replies (svg-raster.ts). */
  raster: SvgRaster;
}

/** Remote request marker. Only the gateway-provided origin can supply tempVisible and insideOnly. */
type ThumbnailRemote = { remote?: true; tempVisible?: true; insideOnly?: true };

/** How an OS thumbnail of this media is encoded and checked. */
type Checks = { encodeFirst: boolean; rejectTransparent: boolean };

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

/**
 * Convert once to a data URL and return actual pixel dimensions. On macOS getSize and the bitmap reflect the requested box,
 * so read actual dimensions from the encoded PNG or JPEG header.
 */
function encode(image: NativeImage, transparent: boolean): { url: string; width: number; height: number; shortSide: number; square: boolean } | null {
  const bytes = transparent ? image.toPNG() : image.toJPEG(82);
  const size = requireAssets().previewEncodedSize(bytes);
  if (!size.ok) return null;
  return { url: `data:image/${transparent ? 'png' : 'jpeg'};base64,${bytes.toString('base64')}`, ...size };
}

/** Encode transparent images as PNG and others as JPEG data URLs. Return null on failure. */
async function generate(path: string, checks: Checks): Promise<string | null> {
  try {
    const assets = requireAssets();
    const image = await nativeImage.createThumbnailFromPath(path, { width: BOX, height: BOX });
    if (image.isEmpty()) return null;
    // Bitmap extraction costs several times more than JPEG encoding. Unsupported video previews (WebM, MKV and AVI on macOS)
    // yield square file icons, so encode video previews first and inspect only square bitmaps.
    let transparent = false;
    let result = checks.encodeFirst ? await step(() => encode(image, false)) : null;
    if (!result || result.square) {
      // Check transparency on the small bitmap (box size on macOS). Video frames and PDF pages are opaque,
      // so transparency indicates a fallback file icon. Skip conversion and use the type icon.
      transparent = await step(() => assets.previewTransparent(image.toBitmap()));
      if (transparent && checks.rejectTransparent) return null;
      result ??= await step(() => encode(image, transparent));
    }
    if (!result) return null;
    // For narrow aspect ratios, retry with a larger box. The OS leaves small originals unscaled,
    // so keep the retry only if it is larger.
    const box = assets.previewRetryBox(result.width, result.height, BOX);
    if (box) {
      const larger = await nativeImage.createThumbnailFromPath(path, { width: box, height: box });
      const encoded = larger.isEmpty() ? null : await step(() => encode(larger, transparent));
      if (encoded && encoded.shortSide > result.shortSide) result = encoded;
    }
    return result.url;
  } catch { return null; }
}

/** Downscale the hidden viewer's first PDF page and encode as a JPEG data URL. */
async function encodeFirstPage(image: NativeImage): Promise<string | null> {
  try {
    const { width, height } = image.getSize();
    const fit = requireAssets().previewFit(width, height, 2);
    if (fit.code === 2) return null;
    const scaled = fit.code === 1 ? await step(() => image.resize({ width: fit.width, height: fit.height })) : image;
    return (await step(() => encode(scaled, false)))?.url ?? null;
  } catch { return null; }
}

/**
 * Generate from bytes read through the same backend-verified handle without reopening the path.
 * If nativeImage cannot decode the format (it reads only PNG and JPEG), return the original data URL when allowed.
 */
async function generateFromBytes(bytes: Buffer, reply = false): Promise<string | null> {
  try {
    const assets = requireAssets();
    const source = assets.previewSourceImage(bytes, reply);
    if (!source.ok) return null;
    const image = await step(() => nativeImage.createFromBuffer(bytes));
    if (image.isEmpty()) return source.original ? `data:${source.mime};base64,${bytes.toString('base64')}` : null;
    const { width, height } = image.getSize();
    const fit = assets.previewFit(width, height, reply ? 1 : 0);
    const scaled = fit.code === 1 ? await step(() => image.resize({ width: fit.width, height: fit.height })) : image;
    const transparent = await step(() => assets.previewTransparent(scaled.toBitmap()));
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
    if (!source?.media || typeof source.path !== 'string' || typeof source.size !== 'number' || typeof source.modified !== 'string') return null;
    const assets = requireAssets();
    // Separate large reply body images (display) from card-sized previews such as progress entries.
    const reply = typeof target === 'object' && target !== null && 'replyImage' in target && (target as { display?: unknown }).display === true;
    const { kind, key: facts } = assets.previewThumbnailSource(source.media, source.path, source.size, source.modified, WINDOWS,
      source.noBytes === true, reply, source.svgCandidate === true);
    if (!kind) return null;
    // Native strings replace unpaired surrogates, so the original path keeps two such files apart.
    const key = `${source.path}\n${facts}`;
    // Keep local artwork intact. Fit large remote covers to the grid before sending them over the app socket.
    if (kind === 1) {
      const audio = source;
      return inTurn(async () => {
        const art = await audioArt(audio);
        const cover = art ? assets.previewCover(!!backendOptions, art.length) : 0;
        if (!art || !cover) return art;
        // A cover too large to decode still goes as it is while the socket can carry it.
        const small = await generateFromBytes(Buffer.from(art.slice(art.indexOf(',') + 1), 'base64'));
        return small ?? (cover === 2 ? art : null);
      });
    }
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
      const route = assets.previewThumbnailRoute(media!, process.platform, process.env.LAIR_FORCE_PDF_CAPTURE ?? '',
        first.svgCandidate === true, bytes !== null, HAS_OS_THUMBNAIL);
      // Reverify the same target with bytes. A file changed in the meantime gets a new key on the next request.
      const readAgain = async (): Promise<(ThumbnailSource & { bytes: string }) | null> => {
        let second: ThumbnailSource | null;
        try { second = await deps.callBackend({ kind: 'thumbnail-source', target, bytes: true }, backendOptions) as ThumbnailSource | null; }
        catch { return null; }
        if (!second || typeof second.path !== 'string' || typeof second.size !== 'number' || typeof second.modified !== 'string'
          || !assets.previewSameSource(first.path, first.size, first.modified, second.path, second.size, second.modified)
          || typeof second.bytes !== 'string') return null;
        return second as ThumbnailSource & { bytes: string };
      };
      // pdf-first-page.ts serializes its own windows, so release the shared thumbnail slot (inTurn).
      job = (route.kind === 0 ? pdfFirstPage(path, deps.isQuitting).then(page => page ? encodeFirstPage(page) : null) : route.kind === 1 ? (async () => {
        // Rasterize reply SVGs only in the dedicated window after byte validation. Skip native thumbnails.
        // Queue only byte checks here. The rendering window queues its own work to free shared slots.
        const second = await inTurn(readAgain);
        if (!second?.svg) return null;
        const box = assets.previewSvgBox(Number(second.svg.width), Number(second.svg.height), reply);
        if (!box.ok) return null;
        const image = await deps.raster.rasterize(Buffer.from(second.bytes, 'base64'), { width: box.width, height: box.height });
        if (image === undefined) { unremembered = true; return null; }
        if (!image) return null;
        return (await step(() => encode(image, true)).catch(() => null))?.url ?? null;
      })() : inTurn(async () => {
        if (route.kind === 2) return generateFromBytes(bytes!, reply);
        // Windows shell decoding can stall the main process on large files. Use bytes for images and embedded thumbnails for Office documents.
        if (route.kind === 3 || route.kind === 4) {
          const os = await generate(path, route);
          // If the OS returns only a file icon (null), try the document's embedded thumbnail.
          if (os || route.kind === 4) return os;
        } else if (route.kind !== 5) return null;
        const second = await readAgain();
        if (!second) return null;
        const secondBytes = Buffer.from(second.bytes, 'base64');
        // Fall back to Windows native thumbnails for unsupported byte formats such as BMP, TIFF and ICO.
        if (assets.previewThumbnailFallback(media!, process.platform, HAS_OS_THUMBNAIL, secondBytes)) return generate(path, route);
        return generateFromBytes(secondBytes, reply);
      })).then(value => { if (!unremembered && assets.previewCacheable(value?.length ?? 0)) remember(key, value); return value; }).finally(() => making.delete(key));
      making.set(key, job);
    }
    return job;
  };
  deps.handle('lair:file-thumbnail', async (_event, target: unknown): Promise<string | null> => thumbnail(target));
  return { thumbnail };
}
