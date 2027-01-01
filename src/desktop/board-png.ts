import { checkpoints } from '../backend/checkpoint-native';

// Crop on the main thread and process one strip at a time on native workers.
const STRIP_PIXELS = 1_000_000;
const TIMEOUT_MS = 30_000;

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

  const flag = new (checkpoints().PruvCancel)();
  const api = checkpoints() as unknown as {
    desktopPngNew(width: number, height: number): object;
    desktopPngStrip(job: object, stop: typeof flag, bitmap: Buffer): Promise<boolean>;
    desktopPngFinish(job: object, stop: typeof flag): Promise<Buffer>;
  };
  const job = api.desktopPngNew(width, height);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { flag.cancel(); reject(new Error('png encode timeout')); }, TIMEOUT_MS);
  });
  const encode = async () => {
    let sent = 0;
    for (let y = 0; y < dip.height && sent < height; y += dipRows) {
      const rect = { x: 0, y, width: dip.width, height: Math.min(dipRows, dip.height - y) };
      const bitmap = image.crop(rect).toBitmap({ scaleFactor: scale });
      if (!await api.desktopPngStrip(job, flag, bitmap)) throw new Error('bitmap size mismatch');
      sent += bitmap.length / (width * 4);
    }
    if (sent !== height) throw new Error('bitmap size mismatch');
    const png = await api.desktopPngFinish(job, flag);
    if (!png.length) throw new Error('png encode failed');
    return png;
  };
  try { return await Promise.race([encode(), timeout]); }
  finally { clearTimeout(timer); }
}
