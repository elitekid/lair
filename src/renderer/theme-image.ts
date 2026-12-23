// Convert selected background images before saving.
// The main process's nativeImage cannot open WebP, so the renderer decodes user-selected images and redraws them on a canvas.
// Send PNG bytes for transparency and JPEG otherwise. The main process handles conversion for the AI assetId path.
// Canvas re-encoding also removes metadata such as location. The main process rechecks size and format. This check provides early feedback only.
import { imageHeader } from '../logic/theme-values.js';
import { THEME_LIMITS, type ThemeBackground, type ThemeBgArea, type ThemeRequest, type ThemeTargetKind } from '../shared/theme-catalog.js';

export type ThemeImageFailure = 'too-large' | 'not-image' | 'failed';
export type ThemeImageResult =
  | { ok: true; bytes: Uint8Array; kind: 'png' | 'jpeg'; width: number; height: number }
  | { ok: false; code: ThemeImageFailure };

const MiB = 1024 * 1024;
/** Original file limit in MiB for notices, defined solely by THEME_LIMITS. */
export const THEME_IMAGE_SOURCE_MIB = THEME_LIMITS.imageSourceBytes / MiB;
const JPEG_QUALITY = THEME_LIMITS.jpegQuality / 100;
/** Read this many rows per transparency check to avoid a single large allocation. */
const ALPHA_BAND_ROWS = 256;

function hasTransparency(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  for (let top = 0; top < height; top += ALPHA_BAND_ROWS) {
    const rows = Math.min(ALPHA_BAND_ROWS, height - top);
    const data = context.getImageData(0, top, width, rows).data;
    for (let at = 3; at < data.length; at += 4) if (data[at] < 255) return true;
  }
  return false;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

/**
 * Convert selected PNG, JPEG or WebP files to PNG or JPEG bytes. Scale down proportionally to longSide when exceeded (default 3840px for window and area backgrounds,
 * THEME_LIMITS.imageLongSideTarget for sets and conversations). Return too-large if input or output exceeds 20 MiB or source dimensions or pixel count exceed limits.
 */
export async function convertThemeImage(file: Blob, longSide: number = THEME_LIMITS.imageLongSideTheme): Promise<ThemeImageResult> {
  if (file.size > THEME_LIMITS.imageSourceBytes) return { ok: false, code: 'too-large' };
  let bitmap: ImageBitmap | null = null;
  try {
    const header = imageHeader(new Uint8Array(await file.arrayBuffer()));
    if (!header) return { ok: false, code: 'not-image' };
    if (header.width < 1 || header.height < 1 || header.width > THEME_LIMITS.imageSide || header.height > THEME_LIMITS.imageSide
      || header.width * header.height > THEME_LIMITS.imagePixels) return { ok: false, code: 'too-large' };
    try { bitmap = await createImageBitmap(file); } catch { return { ok: false, code: 'not-image' }; }
    const scale = Math.min(1, longSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { ok: false, code: 'failed' };
    context.drawImage(bitmap, 0, 0, width, height);
    const kind = hasTransparency(context, width, height) ? 'png' : 'jpeg';
    const blob = await canvasBlob(canvas, kind === 'png' ? 'image/png' : 'image/jpeg', kind === 'jpeg' ? JPEG_QUALITY : undefined);
    if (!blob) return { ok: false, code: 'failed' };
    if (blob.size > THEME_LIMITS.imageSourceBytes) return { ok: false, code: 'too-large' };
    return { ok: true, bytes: new Uint8Array(await blob.arrayBuffer()), kind, width, height };
  } catch {
    return { ok: false, code: 'failed' };
  } finally {
    bitmap?.close();
  }
}

type BackgroundFields = Partial<Pick<ThemeBackground, 'opacity' | 'fit' | 'position' | 'blur'>>;

/** Window or area theme background write request carrying image bytes in ThemeBgPatch.image. */
export function themeBackgroundRequest(scope: ThemeBgArea, image: Uint8Array, fields: BackgroundFields = {}): ThemeRequest {
  return { op: 'background', scope, image, ...fields };
}

/** Set or conversation background write request. host is local or the connected target ID. */
export function themeTargetBackgroundRequest(host: string, kind: ThemeTargetKind, id: string, image: Uint8Array, fields: BackgroundFields = {}): ThemeRequest {
  return { op: 'target-background', host, kind, id, image, ...fields };
}
