import { nativeImage } from 'electron';
import { open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';

/**
 * Decode two-factor QR codes in a fresh qr-worker thread per request and close it afterward.
 * The caller supplies path.join(__dirname, 'qr-worker.cjs') as workerPath because both main.cjs and qr-worker.cjs reside in dist/desktop.
 * Run only one request at a time. Never log decoded otpauth URLs because they contain secrets.
 *
 * Use one Worker per request. Settle on the first result, error, unexpected exit, 5-second timeout or cancellation.
 * Always clear timers, detach listeners and terminate the thread on settlement.
 */

export type QrOutcome = { ok: true; text: string } | { ok: false; reason: 'no-qr' | 'too-big' | 'busy' | 'cancelled' | 'failed' };

export interface QrReaderDeps {
  workerPath: string;
  log(line: string): void;
}

export interface QrReader {
  fromImage(image: Electron.NativeImage): Promise<QrOutcome>;
  fromFile(path: string): Promise<QrOutcome>;
  /** Resolve the active request as cancelled and close the thread. */
  cancel(): void;
}

const MAX_SIDE = 1600;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const HEAD_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;

/** Read dimensions from PNG IHDR or JPEG SOF markers. Return null for unreadable headers. */
function readSize(head: Buffer): { width: number; height: number } | null {
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a && head.toString('latin1', 12, 16) === 'IHDR') {
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  }
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= head.length) {
    if (head[at] !== 0xff) return null;
    const marker = head[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    // TEM, RSTn and SOI have no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = head.readUInt16BE(at + 2);
    if (length < 2) return null;
    // Among SOF0 through SOF15, DHT (C4), JPG (C8) and DAC (CC) do not specify dimensions.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > head.length) return null;
      return { height: head.readUInt16BE(at + 5), width: head.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

export function createQrReader(deps: QrReaderDeps): QrReader {
  interface Run { cancelled: boolean; stop?: () => void }
  let current: Run | null = null;

  /** Decode RGBA in one worker. Always clean up the thread and timer. */
  function decode(run: Run, data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number): Promise<QrOutcome> {
    return new Promise<QrOutcome>(resolve => {
      if (run.cancelled) { resolve({ ok: false, reason: 'cancelled' }); return; }
      let worker: Worker;
      try { worker = new Worker(deps.workerPath); } catch (error) {
        deps.log(`QR 작업 스레드를 띄우지 못했어 · ${String((error as NodeJS.ErrnoException)?.code ?? 'error')}`);
        resolve({ ok: false, reason: 'failed' });
        return;
      }
      let done = false;
      const timer = setTimeout(() => { deps.log('QR 읽기가 시간 안에 끝나지 않았어'); settle({ ok: false, reason: 'failed' }); }, TIMEOUT_MS);
      function settle(outcome: QrOutcome): void {
        if (done) return;
        done = true;
        clearTimeout(timer);
        run.stop = undefined;
        worker.removeAllListeners();
        // Retain a no-op handler for late errors after cleanup.
        worker.on('error', () => undefined);
        void worker.terminate().catch(() => undefined);
        resolve(outcome);
      }
      run.stop = () => settle({ ok: false, reason: 'cancelled' });
      worker.once('message', (text: unknown) => settle(typeof text === 'string' && text ? { ok: true, text } : { ok: false, reason: 'no-qr' }));
      worker.once('error', error => {
        deps.log(`QR 작업 스레드 오류 · ${error?.name ?? 'error'}`);
        settle({ ok: false, reason: 'failed' });
      });
      worker.once('exit', () => settle({ ok: false, reason: 'failed' }));
      try { worker.postMessage({ data, width, height }, [data.buffer]); } catch { settle({ ok: false, reason: 'failed' }); }
    });
  }

  async function readImage(run: Run, image: Electron.NativeImage): Promise<QrOutcome> {
    if (image.isEmpty()) return { ok: false, reason: 'failed' };
    let target = image;
    const size = image.getSize();
    const longSide = Math.max(size.width, size.height);
    if (longSide > MAX_SIDE) target = image.resize(size.width >= size.height ? { width: MAX_SIDE, quality: 'good' } : { height: MAX_SIDE, quality: 'good' });
    const { width, height } = target.getSize();
    const bitmap = target.toBitmap();
    if (!width || !height || bitmap.length < width * height * 4) return { ok: false, reason: 'failed' };
    // Swap blue and red to convert BGRA to RGBA in a fresh transferable buffer.
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let at = 0; at < rgba.length; at += 4) {
      rgba[at] = bitmap[at + 2];
      rgba[at + 1] = bitmap[at + 1];
      rgba[at + 2] = bitmap[at];
      rgba[at + 3] = bitmap[at + 3];
    }
    return decode(run, rgba, width, height);
  }

  async function guarded(work: (run: Run) => Promise<QrOutcome>): Promise<QrOutcome> {
    if (current) return { ok: false, reason: 'busy' };
    const run: Run = { cancelled: false };
    current = run;
    try {
      const outcome = await work(run);
      return run.cancelled ? { ok: false, reason: 'cancelled' } : outcome;
    } catch (error) {
      deps.log(`QR 읽기에 실패했어 · ${String((error as NodeJS.ErrnoException)?.code ?? 'error')}`);
      return { ok: false, reason: run.cancelled ? 'cancelled' : 'failed' };
    } finally {
      if (current === run) current = null;
    }
  }

  return {
    fromImage: image => guarded(run => readImage(run, image)),

    fromFile: path => guarded(async run => {
      const extension = extname(path).toLowerCase();
      if (extension !== '.png' && extension !== '.jpg' && extension !== '.jpeg') return { ok: false, reason: 'failed' };
      const info = await stat(path);
      if (!info.isFile()) return { ok: false, reason: 'failed' };
      if (info.size > MAX_FILE_BYTES) return { ok: false, reason: 'too-big' };
      const handle = await open(path, 'r');
      let head: Buffer;
      try {
        const buffer = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        head = buffer.subarray(0, bytesRead);
      } finally { await handle.close().catch(() => undefined); }
      const size = readSize(head);
      if (!size) return { ok: false, reason: 'failed' };
      if (size.width <= 0 || size.height <= 0) return { ok: false, reason: 'failed' };
      if (size.width * size.height > MAX_PIXELS) return { ok: false, reason: 'too-big' };
      if (run.cancelled) return { ok: false, reason: 'cancelled' };
      return readImage(run, nativeImage.createFromPath(path));
    }),

    cancel() {
      const run = current;
      if (!run) return;
      current = null;
      run.cancelled = true;
      run.stop?.();
    },
  };
}
