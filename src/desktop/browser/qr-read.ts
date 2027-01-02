import { nativeImage } from 'electron';
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { browserNative, fileError } from './library-native';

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
const TIMEOUT_MS = 5000;

interface QrFiles {
  qrFile(path: string): Promise<{ code: 0 | 1 | 2; error: string }>;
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
      const { code, error } = await browserNative<QrFiles>().qrFile(path);
      if (error) throw Object.assign(new Error(), { code: fileError(error) });
      if (code !== 0) return { ok: false, reason: code === 2 ? 'too-big' : 'failed' };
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
