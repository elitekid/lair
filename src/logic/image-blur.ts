/**
 * Pure blur for four-byte pixels in any channel order (RGBA, BGRA, etc.). Three box passes approximate a Gaussian.
 * Bake blur into set and conversation backgrounds at save time to avoid a CSS filter during display.
 * Averaging all four channels equally also works for premultiplied alpha.
 * Avoid Node and Electron dependencies for future Worker use. Yield via pause between batches of rows.
 */

export interface BlurOptions {
  /** Yield between batches of rows. Defaults to a zero-delay setTimeout. */
  pause?: () => Promise<void>;
  /** Approximate pixel count per batch. Yield after the corresponding number of rows. */
  slicePixels?: number;
}

const DEFAULT_SLICE_PIXELS = 1_000_000;
const defaultPause = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

/** Radii for n boxes approximating a Gaussian with standard deviation sigma (Kutskir's method). */
export function boxRadii(sigma: number, count = 3): number[] {
  const ideal = Math.sqrt((12 * sigma * sigma) / count + 1);
  let lower = Math.floor(ideal);
  if (lower % 2 === 0) lower -= 1;
  const upper = lower + 2;
  const split = Math.round((12 * sigma * sigma - count * lower * lower - 4 * count * lower - 3 * count) / (-4 * lower - 4));
  return Array.from({ length: count }, (_, index) => ((index < split ? lower : upper) - 1) / 2);
}

const clampIndex = (value: number, last: number): number => (value < 0 ? 0 : value > last ? last : value);

/** One horizontal box blur pass, extending the outermost pixels at the edges. */
async function boxHorizontal(src: Uint8Array, dst: Uint8Array, width: number, height: number, radius: number, rowsPerSlice: number, pause: () => Promise<void>): Promise<void> {
  const span = radius * 2 + 1;
  const last = width - 1;
  for (let from = 0; from < height; from += rowsPerSlice) {
    const to = Math.min(height, from + rowsPerSlice);
    for (let y = from; y < to; y += 1) {
      const row = y * width * 4;
      const end = row + last * 4;
      let a = 0, b = 0, c = 0, d = 0;
      for (let k = -radius; k <= radius; k++) {
        const at = row + clampIndex(k, last) * 4;
        a += src[at];
        b += src[at + 1];
        c += src[at + 2];
        d += src[at + 3];
      }
      for (let at = row; at <= end; at += 4) {
        dst[at] = Math.round(a / span);
        dst[at + 1] = Math.round(b / span);
        dst[at + 2] = Math.round(c / span);
        dst[at + 3] = Math.round(d / span);
        const add = Math.min(end, at + (radius + 1) * 4);
        const sub = Math.max(row, at - radius * 4);
        a += src[add] - src[sub];
        b += src[add + 1] - src[sub + 1];
        c += src[add + 2] - src[sub + 2];
        d += src[add + 3] - src[sub + 3];
      }
    }
    if (to < height) await pause();
  }
}

/** One vertical box blur pass. Maintain per-column sums to read memory in row order. */
async function boxVertical(src: Uint8Array, dst: Uint8Array, sums: Float64Array, width: number, height: number, radius: number, rowsPerSlice: number, pause: () => Promise<void>): Promise<void> {
  const span = radius * 2 + 1;
  const last = height - 1;
  const stride = width * 4;
  sums.fill(0);
  for (let k = -radius; k <= radius; k += 1) {
    const row = clampIndex(k, last) * stride;
    for (let at = 0; at < stride; at += 1) sums[at] += src[row + at];
  }
  for (let from = 0; from < height; from += rowsPerSlice) {
    const to = Math.min(height, from + rowsPerSlice);
    for (let y = from; y < to; y += 1) {
      const out = y * stride;
      const add = clampIndex(y + radius + 1, last) * stride;
      const sub = clampIndex(y - radius, last) * stride;
      for (let at = 0; at < stride; at += 1) {
        dst[out + at] = Math.round(sums[at] / span);
        sums[at] += src[add + at] - src[sub + at];
      }
    }
    if (to < height) await pause();
  }
}

/**
 * Return a blurred bitmap without modifying the input. As in CSS blur(), sigma is the standard deviation in pixels at the input resolution.
 * Return a copy of the input for nonpositive sigma or mismatched dimensions.
 */
export async function blurBitmap(pixels: Uint8Array, width: number, height: number, sigma: number, options: BlurOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  const length = width * height * 4;
  const out = new Uint8Array(length);
  if (!(width >= 1) || !(height >= 1) || pixels.length < length) { out.set(pixels.subarray(0, length)); return out; }
  const radii = sigma > 0 ? boxRadii(sigma).filter(radius => radius >= 1) : [];
  if (!radii.length) { out.set(pixels.subarray(0, length)); return out; }
  const pause = options.pause ?? defaultPause;
  const rowsPerSlice = Math.max(1, Math.floor((options.slicePixels ?? DEFAULT_SLICE_PIXELS) / width));
  const spare = new Uint8Array(length);
  const sums = new Float64Array(width * 4);
  let source = pixels;
  for (const radius of radii) {
    await boxHorizontal(source, spare, width, height, radius, rowsPerSlice, pause);
    await pause();
    await boxVertical(spare, out, sums, width, height, radius, rowsPerSlice, pause);
    source = out;
    await pause();
  }
  return out;
}

export const hasTransparency = (data: Uint8ClampedArray): boolean => {
  for (let at = 3; at < data.length; at += 4) if (data[at] !== 255) return true;
  return false;
};

/** Apply or undo alpha premultiplication. Average premultiplied values to prevent color bleeding at transparent edges. */
export function premultiply(data: Uint8ClampedArray, undo: boolean): void {
  for (let at = 0; at < data.length; at += 4) {
    const alpha = data[at + 3];
    if (alpha === 255 || alpha === 0 && !undo) continue;
    for (let channel = 0; channel < 3; channel += 1) data[at + channel] = undo ? (alpha === 0 ? 0 : Math.min(255, Math.round(data[at + channel] * 255 / alpha))) : Math.round(data[at + channel] * alpha / 255);
  }
}
