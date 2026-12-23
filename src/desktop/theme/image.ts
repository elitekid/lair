/** Resize theme and target backgrounds by their long edge in a hidden window. Encode transparent images as PNG and others as JPEG. Use the first 16 content hash characters as the name. */
import { assetDigest, requireAssets } from '../assets-native';
import { THEME_LIMITS } from '../../shared/theme-catalog';
import { renderImage } from './image-render';

export type ProcessedImage = { ok: true; name: string; bytes: Uint8Array; width: number; height: number; range?: readonly [number, number]; thumbnail?: string } | { ok: false; code: 'not-image' | 'too-large' };

/** Measure a previously saved image from this module when resetting blur to 0 restores the unblurred copy. PNGs were saved for transparency and have no range. */
export async function measureThemeImage(stored: Uint8Array): Promise<readonly [number, number] | undefined> {
  const jpeg = requireAssets().imagePlan(stored, stored.length, -1, 0);
  if (jpeg !== 2) return undefined;
  const result = await renderImage({ source: stored, mode: 'measure', longSide: 0, blur: 0, thumbnail: false, jpegSource: true, jpegQuality: THEME_LIMITS.jpegQuality, maxBytes: THEME_LIMITS.imageOutBytes });
  return result?.ok && 'measured' in result && result.measured ? result.measured : undefined;
}

/**
 * Measure range by decoding the saved JPEG, including resize and encoding artifacts such as ringing. Assuming the same decoder in the UI, allow only for compositing rounding.
 * The hidden window (image-render.ts) reads, resizes, blurs, encodes and measures the image. The main process only checks headers and assigns names.
 * For target backgrounds with options.blur > 0, apply that standard deviation in pixels after resizing. Encode and measure the blurred result.
 */
export async function processThemeImage(source: Uint8Array, longSide: number, options: { blur?: number; thumbnail?: boolean } = {}): Promise<ProcessedImage> {
  const plan = requireAssets().imagePlan(source, THEME_LIMITS.imageSourceBytes, THEME_LIMITS.imageSide, THEME_LIMITS.imagePixels);
  if (plan < 2) return { ok: false, code: plan === 1 ? 'too-large' : 'not-image' };
  const result = await renderImage({ source, mode: 'process', longSide, blur: options.blur ?? 0, thumbnail: options.thumbnail === true, jpegSource: plan === 2, jpegQuality: THEME_LIMITS.jpegQuality, maxBytes: THEME_LIMITS.imageOutBytes });
  const tooLarge = !!result && !result.ok && !!result.tooLarge;
  const size = result?.ok && 'bytes' in result ? result.bytes.length : -1;
  const output = requireAssets().imageOutput(tooLarge, size, THEME_LIMITS.imageOutBytes);
  if (output === 1) return { ok: false, code: 'too-large' };
  if (!result?.ok || !('bytes' in result)) return { ok: false, code: 'not-image' };
  const name = `${assetDigest(result.bytes).slice(0, 16)}.${result.png ? 'png' : 'jpg'}`;
  const thumbnail = result.thumbnail?.length ? 'data:image/jpeg;base64,' + Buffer.from(result.thumbnail).toString('base64') : undefined;
  return { ok: true, name, bytes: result.bytes, width: result.width, height: result.height, ...(result.range ? { range: result.range } : {}), ...(thumbnail ? { thumbnail } : {}) };
}
