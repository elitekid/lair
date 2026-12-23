/**
 * A hidden renderer window decodes, resizes, encodes and measures background images. The main process only exchanges bytes.
 * The sandboxed about:blank window has no Node or network access. It opens only the supplied lair-theme URL to extract a background video's first frame.
 * Run jobs serially and destroy the window after an idle period to release memory.
 */
import { BrowserWindow, ipcMain } from 'electron';
import { access } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { THEME_LIMITS } from '../../shared/theme-catalog';
import type { BlurRequest, BlurResult } from '../image-blur-worker';
import type { ImageJob, ImageJobResult } from './image-render-preload';
import type { VideoPosterRender } from './video';

const JOB_TIMEOUT_MS = 60_000;
const IDLE_MS = 30_000;

let win: BrowserWindow | null = null;
let ready: Promise<BrowserWindow> | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
let chain: Promise<unknown> = Promise.resolve();
let nextId = 1;
const modulePath = join(__dirname, '../documents/native', `blur-${process.platform}-${process.arch}.node`);
let blurAvailable: boolean | undefined;

function destroyWindow(): void {
  if (idle) { clearTimeout(idle); idle = null; }
  const closing = win;
  win = null;
  ready = null;
  if (closing && !closing.isDestroyed()) closing.destroy();
}

function open(): Promise<BrowserWindow> {
  if (ready) return ready;
  const made = new BrowserWindow({
    show: false, width: 64, height: 64, skipTaskbar: true,
    webPreferences: { preload: join(__dirname, 'theme/image-render-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, javascript: true, backgroundThrottling: false },
  });
  win = made;
  made.once('closed', () => { if (win === made) { win = null; ready = null; } });
  made.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  made.webContents.on('will-navigate', event => event.preventDefault());
  ready = made.loadURL('about:blank').then(() => made, error => { destroyWindow(); throw error; });
  return ready;
}

async function once(job: Omit<ImageJob, 'id'>): Promise<ImageJobResult | null> {
  const id = nextId++;
  if (idle) { clearTimeout(idle); idle = null; }
  // Include window startup in the timeout so a stalled load cannot block later jobs.
  let finish: (result: ImageJobResult | null) => void = () => undefined;
  const waiting = new Promise<ImageJobResult | null>(resolve => { finish = resolve; });
  const timer = setTimeout(() => { finish(null); destroyWindow(); }, JOB_TIMEOUT_MS);
  let worker: Worker | undefined;
  let cleanup = (): void => undefined;
  try {
    const checkBlur = job.blur > 0 && Number.isInteger(job.blur);
    // Packaged modules stay fixed until restart. Skip the pixel round trip if missing.
    const probe = checkBlur && blurAvailable === undefined
      ? access(modulePath).then(() => true, () => false)
      : blurAvailable;
    const opened = await Promise.race([Promise.all([open(), probe]), waiting.then(() => null)]);
    if (!opened) return null;
    const [target, available] = opened;
    blurAvailable = available;
    const nativeBlur = checkBlur && available === true;
    const contents = target.webContents;
    const ipc = contents.ipc;
    const listener = (event: Electron.IpcMainEvent, result: ImageJobResult) => { if (event.sender === contents && result.id === id) finish(result); };
    const gone = () => { finish(null); destroyWindow(); };
    const closed = () => finish(null);
    cleanup = () => {
      ipc.removeHandler('lair-image:blur');
      if (worker) void worker.terminate();
      ipcMain.removeListener('lair-image:result', listener);
      contents.removeListener('render-process-gone', gone);
      target.removeListener('closed', closed);
    };
    if (nativeBlur) {
      ipc.handleOnce('lair-image:blur', (_event, pixels: Uint8Array<ArrayBuffer>, width: number, height: number) => {
        const workerData: BlurRequest = { modulePath, pixels, width, height, sigma: job.blur, jpeg: job.jpegSource };
        return new Promise<BlurResult | null>(resolve => {
          worker = new Worker(join(__dirname, 'image-blur-worker.cjs'), { workerData, transferList: [pixels.buffer] });
          let result: BlurResult | null = null;
          worker.once('message', (value: BlurResult | null) => {
            if (value === null) blurAvailable = false;
            result = value;
          });
          worker.once('error', () => { result = null; });
          worker.once('exit', code => {
            worker = undefined;
            resolve(code === 0 ? result : null);
          });
        });
      });
    }
    ipcMain.on('lair-image:result', listener);
    contents.once('render-process-gone', gone);
    target.once('closed', closed);
    contents.send('lair-image:job', { ...job, id, nativeBlur });
    return await waiting;
  } catch { destroyWindow(); return null; }
  finally {
    clearTimeout(timer);
    cleanup();
    if (win) { idle = setTimeout(destroyWindow, IDLE_MS); idle.unref(); }
  }
}

/** First video frame as a JPEG capped at the window background resolution. Return null on load failure or timeout. */
export const renderVideoPoster: VideoPosterRender = async url => {
  const result = await renderImage({ source: new Uint8Array(0), mode: 'poster', url, longSide: THEME_LIMITS.imageLongSideTheme, blur: 0, thumbnail: false, jpegSource: true, jpegQuality: THEME_LIMITS.jpegQuality, maxBytes: THEME_LIMITS.imageOutBytes });
  return result?.ok && 'bytes' in result ? { bytes: result.bytes, width: result.width, height: result.height } : null;
};

/** Run one image job in the hidden window. Return null on window closure or timeout. */
export function renderImage(job: Omit<ImageJob, 'id'>): Promise<ImageJobResult | null> {
  const run = chain.then(() => once(job), () => once(job));
  chain = run.then(() => undefined, () => undefined); // Keep result bytes out of the queue.
  return run;
}
