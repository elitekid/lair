// Full-resolution OCR on large JPEGs is slow and exceeds engine limits. Scale down the long edge and apply EXIF orientation to the pixels before re-encoding.
import { reader, interrupt } from './native';
import { join } from 'node:path';
import { decode, encode } from 'jpeg-js';

export const IMAGE_LONG_SIDE = 2000;

const QUALITY = 85;

interface JpegPlanes {
  width: number;
  height: number;
  components: { lines: Uint8Array[]; scaleX: number; scaleY: number }[];
}

type Reduce = (y: Uint8Array[], cb: Uint8Array[], cr: Uint8Array[], width: number, height: number,
  outWidth: number, outHeight: number, orientation: number) => Buffer | null;
let reduce: Reduce | null | undefined;

// Called only by the document worker's bundled jpeg-js just before RGB conversion. Unsupported cases continue in the same decoder.
function reduceAttachment({ width, height, components }: JpegPlanes, orientation: number, size: [number, number]): Buffer | undefined {
  if (QUALITY !== 85 || reduce === null) return;
  if (!components.every(({ scaleX, scaleY }, i) => scaleX === (i ? 0.5 : 1) && scaleY === (i ? 0.5 : 1))) return;
  try {
    reduce ??= require(join(__dirname, 'native', `jpeg-${process.platform}-${process.arch}.node`)).reduce as Reduce;
    const [y, cb, cr] = components;
    return reduce(y.lines, cb.lines, cr.lines, width, height, ...size, orientation) ?? undefined;
  } catch {
    reduce = null;
    return;
  }
}

/** Return the resized or reoriented JPEG. For non-JPEG, unreadable or unchanged input, return undefined so the caller uses the original. */
export function shrinkJpeg(bytes: Uint8Array, purpose?: 'attachment'): Buffer | undefined {
  try {
    return reader.shrinkJpeg(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), purpose === 'attachment', interrupt,
      (orientation, w, h) => {
        const options = {
          useTArray: true as const, formatAsRGBA: false,
          reduceAttachment: w && h ? (planes: JpegPlanes) => reduceAttachment(planes, orientation, [w, h]) : undefined,
        };
        const decoded: { width: number; height: number; data: Uint8Array; encoded?: Buffer } = decode(bytes, options);
        if (decoded.encoded) return { width: 0, height: 0, encoded: decoded.encoded };
        const { width, height, data } = decoded;
        return { width, height, data: Buffer.from(data.buffer, data.byteOffset, data.byteLength) };
      },
      image => encode({ data: image.data, width: image.w, height: image.h }, QUALITY).data) ?? undefined;
  } catch { return undefined; }
}
