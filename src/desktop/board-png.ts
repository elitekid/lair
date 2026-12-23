import { Worker } from 'node:worker_threads';

// Encode board captures as PNG. The main process copies one horizontal strip (crop and toBitmap) then yields via setImmediate.
// A per-capture worker handles BGRA to RGBA conversion, filtering, deflate and CRC. Terminate it afterward.
const STRIP_PIXELS = 1_000_000;
const TIMEOUT_MS = 30_000;

// Inline worker code (eval) avoids another build entry point.
const WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');
const width = workerData.width;
const height = workerData.height;
const stride = width * 4;
function chunk(png, at, type, data) {
  png.writeUInt32BE(data.length, at);
  png.write(type, at + 4, 'latin1');
  data.copy(png, at + 8);
  const end = at + 8 + data.length;
  png.writeUInt32BE(zlib.crc32(png.subarray(at + 4, end)), end);
  return end + 4;
}
const filtered = Buffer.allocUnsafeSlow(height * (stride + 1));
const view = new DataView(filtered.buffer);
const bigEndian = require('node:os').endianness() === 'BE';
let rows = 0;
parentPort.on('message', message => {
  try {
    if (message.strip) {
      if (bigEndian) Buffer.from(message.strip).swap32();
      const pixels = new Uint32Array(message.strip);
      const count = pixels.length / width;
      let dst = rows * (stride + 1);
      let i = 0;
      for (let y = 0; y < count; y++) {
        filtered[dst++] = 1; // PNG Sub
        let prev = 0;
        const end = i + width;
        while (i < end) {
          const pixel = pixels[i++];
          // Add 256 per 16-bit lane to prevent borrowing across channels.
          const br = ((pixel & 0x00ff00ff) - (prev & 0x00ff00ff) + 0x01000100) & 0x00ff00ff;
          const ga = (((pixel >>> 8) & 0x00ff00ff) - ((prev >>> 8) & 0x00ff00ff) + 0x01000100) & 0x00ff00ff;
          // Swap B and R. The filter byte per row makes writes unaligned.
          view.setUint32(dst, (br << 16) | (br >>> 16) | (ga << 8), true);
          dst += 4;
          prev = pixel;
        }
      }
      rows += count;
    } else if (message.done) {
      if (rows !== height) throw new Error('rows ' + rows + ' != ' + height);
      const head = Buffer.alloc(13);
      head.writeUInt32BE(width, 0);
      head.writeUInt32BE(height, 4);
      head[8] = 8;
      head[9] = 6;
      const data = zlib.deflateSync(filtered, { level: 3 });
      // Reserve the signature and three chunk headers and CRCs in one transferable buffer.
      const png = Buffer.allocUnsafeSlow(8 + 3 * 12 + head.length + data.length);
      png.writeBigUInt64BE(0x89504e470d0a1a0an, 0);
      const idat = chunk(png, 8, 'IHDR', head);
      const iend = chunk(png, idat, 'IDAT', data);
      chunk(png, iend, 'IEND', Buffer.alloc(0));
      parentPort.postMessage({ png: png.buffer }, [png.buffer]);
    }
  } catch (error) {
    parentPort.postMessage({ error: String(error && error.message || error) });
  }
});
`;

/** Encode as PNG without synchronous main process toPNG or toJPEG calls. Throw on empty images. */
export async function encodePng(image: Electron.NativeImage): Promise<Buffer> {
  if (image.isEmpty()) throw new Error('empty image');
  // getSize() may report DIP when scaled. Use physical pixels at the largest scale.
  const factors = image.getScaleFactors();
  const scale = factors.length ? Math.max(...factors) : 1;
  const pixel = image.getSize(scale);
  const dip = image.getSize(1);
  const width = pixel.width;
  const height = pixel.height;
  if (!(width > 0) || !(height > 0)) throw new Error('empty image');
  const dipRows = Math.max(1, Math.floor(STRIP_PIXELS / Math.max(1, width) / scale));

  const worker = new Worker(WORKER_CODE, { eval: true, workerData: { width, height } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = new Promise<Buffer>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('png encode timeout')), TIMEOUT_MS);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('png worker exited')));
      worker.on('message', (message: { png?: ArrayBuffer; error?: string }) => {
        if (message.png) resolve(Buffer.from(message.png));
        else reject(new Error(message.error ?? 'png encode failed'));
      });
    });
    // Prevent unhandled rejection of the returned promise before the await below.
    result.catch(() => undefined);
    const feed = (async (): Promise<void> => {
      let sent = 0;
      for (let y = 0; y < dip.height && sent < height; y += dipRows) {
        const rect = { x: 0, y, width: dip.width, height: Math.min(dipRows, dip.height - y) };
        const bitmap = image.crop(rect).toBitmap({ scaleFactor: scale });
        // Derive actual strip rows from toBitmap length and physical width.
        const rows = Math.floor(bitmap.length / (width * 4));
        if (rows < 1 || bitmap.length !== rows * width * 4) throw new Error('bitmap size mismatch');
        const copy = bitmap.buffer.slice(bitmap.byteOffset, bitmap.byteOffset + bitmap.length) as ArrayBuffer;
        worker.postMessage({ strip: copy }, [copy]);
        sent += rows;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (sent !== height) throw new Error('bitmap size mismatch');
      worker.postMessage({ done: true });
    })();
    feed.catch(() => undefined);
    await Promise.race([feed, result]);
    return await result;
  } finally {
    if (timer) clearTimeout(timer);
    void worker.terminate();
  }
}
