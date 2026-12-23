import { extractNative, reader, interrupt, type PdfImage } from './native';

// Types 1 and 5 are 1-bit and 8-bit grayscale respectively. Both decode to one byte per pixel.
const gray = (kind: number): boolean => kind === 1 || kind === 5;

/**
 * Pass raw pixels to Vision on macOS or Pruv OCR elsewhere to avoid a PNG encode/decode cycle.
 * A 16-byte little-endian header ('LRAW', width, height, channels) precedes zero-copy rows of a filter byte (0) and pixels.
 */
export function rawPixels(image: PdfImage, maxPixels: number): Buffer[] | null {
  const { width, height, kind, data } = image;
  const pixels = extractNative(() => reader.imagePixels(width, height, kind, data, maxPixels, interrupt));
  if (!pixels) return null;
  const head = Buffer.alloc(16);
  head.write('LRAW', 0, 'latin1');
  head.writeUInt32LE(pixels.w, 4);
  head.writeUInt32LE(pixels.h, 8);
  head.writeUInt32LE(gray(kind) ? 1 : 3, 12);
  return [head, pixels.data];
}
