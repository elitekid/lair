import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { WireText } from '../shared/i18n/wire';
import { reader, interrupt, extractionCancelled, type PackedArchive } from './native';
import { BLURRY_BELOW, DOC_INTERRUPT, type DocLimits } from './types';
import { docText } from './context';
import type { VisionObservation } from './vision';

// macOS uses the Vision helper (vision.mm). Other platforms use Pruv OCR (pkgs/documents/ocr.pruv and
// bridge/ocr with statically linked Tesseract) and Korean and English training data in dist/documents/lang.
// Vision retains framework memory after worker threads exit. Run it in a child and exit on cancellation,
// timeout or idle to release memory to the OS. Restarting costs about as much as the first in-process recognition.
// The helper relaunches itself and exits so launchd can reap it even if the document worker is terminated.
// The helper exits as soon as input closes, even during recognition.
const useVision = process.platform === 'darwin';
const VISION_IDLE_MS = 10_000;
type VisionRow = [string, number, number, number, number, number];
interface VisionHelper {
  child: ChildProcess;
  /** Bidirectional helper channel on child file descriptor 3. */
  channel: Socket;
  output: Buffer[];
  /** The result channel closed, indicating helper exit. */
  closed: boolean;
  reply?: (value: VisionObservation[] | Error) => void;
}
let helper: VisionHelper | undefined;
let visionIdle: NodeJS.Timeout | undefined;
let closing = false;

/** Stop the helper without replying to pending requests. The caller already cancelled or timed out. */
function closeVision(): void {
  if (visionIdle) { clearTimeout(visionIdle); visionIdle = undefined; }
  const current = helper;
  helper = undefined;
  if (!current) return;
  current.reply = undefined;
  // Closing input makes the reader thread exit the helper immediately. Also signal the group if the channel is still open.
  // The group ID (launcher PID) stays reserved while the helper lives, so the signal cannot reach unrelated processes.
  current.channel.destroy();
  const group = current.child.pid;
  if (!current.closed && group) {
    try { process.kill(-group, 'SIGKILL'); } catch { /* Already exited. */ }
  }
}

function openVision(): VisionHelper {
  if (helper) return helper;
  // Detach the helper group to isolate cancellation signals.
  // Avoid stdin because Node closes it when the short-lived launcher exits.
  const child = spawn(join(__dirname, 'vision.node'), [], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true });
  // On descriptor exhaustion (EMFILE or ENFILE), spawn provides no stdio and emits 'error' on the next tick.
  // Attach the error listener before checking stdio so an uncaught exception cannot kill the worker.
  const channel = child.stdio?.[3] as Socket | null | undefined;
  const item: VisionHelper = { child, channel: channel as Socket, output: [], closed: false };
  const fail = (error: Error) => {
    if (helper === item) helper = undefined;
    const reply = item.reply;
    item.reply = undefined;
    reply?.(error);
  };
  child.on('error', error => fail(new Error(`Vision helper failed: ${error.message}`)));
  if (!channel) throw new Error('Vision helper failed to start');
  channel.on('data', (chunk: Buffer) => {
    const end = chunk.indexOf(10);
    if (end < 0) { item.output.push(chunk); return; }
    item.output.push(chunk.subarray(0, end));
    const line = Buffer.concat(item.output).toString('utf8');
    item.output = end + 1 < chunk.length ? [chunk.subarray(end + 1)] : [];
    const reply = item.reply;
    item.reply = undefined;
    if (!reply) return;
    try {
      const value = JSON.parse(line) as { lines?: VisionRow[]; error?: string };
      reply(value.lines
        ? value.lines.map(([text, confidence, x, y, width, height]) => ({ text, confidence, x, y, width, height }))
        : new Error(value.error ?? 'Vision recognition failed'));
    } catch (error) {
      // Once lines fall out of sync, subsequent replies from this helper are unreliable.
      if (helper === item) closeVision();
      reply(error as Error);
    }
  });
  // The child is a short-lived launcher. Detect helper exit when the result channel closes.
  channel.on('close', () => {
    item.closed = true;
    fail(new Error('Vision helper exited'));
  });
  // The close handler above reports write errors caused by early helper exit.
  channel.on('error', () => undefined);
  // Let the worker exit while the helper is idle. The worker message port stays active during requests.
  child.unref();
  channel.unref();
  helper = item;
  return item;
}

/** Send one image to the helper, joining any fragments. The serial queue allows one request at a time. */
function visionRecognize(parts: readonly Buffer[]): { pending: Promise<VisionObservation[]>; cancel(): void } {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  if (length > 0xffff_ffff) throw new Error('Image is too large for Vision');
  const item = openVision();
  const pending = new Promise<VisionObservation[]>((resolve, reject) => {
    item.reply = value => { if (value instanceof Error) reject(value); else resolve(value); };
  });
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32LE(length);
  item.channel.write(size);
  for (const part of parts) item.channel.write(part);
  return {
    pending,
    cancel() {
      if (helper === item) closeVision();
    },
  };
}

export class OcrTimeout extends Error {
  readonly i18n?: WireText;
  constructor(message: string, i18n?: WireText) {
    super(message);
    if (i18n) this.i18n = i18n;
  }
}

/** Never cache addon load failures, engine startup failures or unexpected Pruv errors as file errors. */
export class OcrEngineError extends Error {}

interface OcrPage { page: number; err: number; text: string; score: number }
interface OcrStop { cancel(): void }
/** native/build.rs builds this addon from pkgs/documents/ocr.pruv, which handles all decisions and checks. */
interface OcrNative {
  PruvCancel: new () => OcrStop;
  ocrOpen(path: string, langs: string): Promise<object>;
  ocrStatus(state: object): number;
  ocrClose(state: object): void;
  ocrImage(state: object, flag: OcrStop, page: number, bytes: Uint8Array, dpi: number, ms: number): Promise<OcrPage>;
  /** Pass the rawPixels header and pixels unchanged. ocr.pruv parses the header and arranges rows. */
  ocrRaw(state: object, flag: OcrStop, page: number, head: Uint8Array, bytes: Uint8Array, dpi: number, ms: number): Promise<OcrPage>;
}
/** ocr.pruv error codes handled specially here. */
const OCR_CANCEL = 5;
const OCR_DEADLINE = 6;
/** Image errors supply imageReadFailed detail and are cached as file failures. Other codes map to OcrEngineError. */
const OCR_DETAIL: Record<number, string> = {
  7: 'image could not be decoded', 8: 'unsupported image size or layout',
  9: 'recognized text was not UTF-8', 10: 'recognition failed',
};

const here = __dirname;
let api: OcrNative | undefined;
/** Open or opening engine used only by the serial queue and closed by the idle timer. */
let engine: Promise<object> | undefined;
let abort: (() => void) | undefined;
let idleTimer: NodeJS.Timeout | null = null;
let queue: Promise<void> = Promise.resolve();
const IDLE_MS = 45_000;

/** Load the addon on first use. macOS uses Vision and skips this load. */
function load(): OcrNative {
  try {
    api ??= require(join(here, 'native', `ocr-${process.platform}-${process.arch}.node`)) as OcrNative;
  } catch (error) {
    throw new OcrEngineError(`OCR module could not be loaded: ${(error as Error).message.split('\n')[0]}`);
  }
  return api;
}

function open(native: OcrNative): Promise<object> {
  // Treat synchronous and status-check exceptions as engine errors to avoid caching file failures.
  const next = (async () => {
    const state = await native.ocrOpen(join(here, 'lang'), 'kor+eng');
    const status = native.ocrStatus(state);
    if (status === 0) return state;
    try { native.ocrClose(state); } catch { /* Ignore close errors. */ }
    throw new OcrEngineError(`OCR engine failed to start (${status})`);
  })().catch((error: Error) => {
    throw error instanceof OcrEngineError ? error : new OcrEngineError(`OCR engine failed to start: ${error.message}`);
  });
  next.catch(() => { if (engine === next) engine = undefined; });
  return next;
}

function closeEngine(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const opened = engine;
  engine = undefined;
  // Prevent unhandled rejections if the engine is already closed or busy.
  void opened?.then(state => { try { api?.ocrClose(state); } catch { /* Ignore close errors. */ } }, () => undefined);
}

export function cancelOcr(): void {
  if (Atomics.load(interrupt, 0) !== DOC_INTERRUPT.stopOcr) return;
  abort?.();
}

export interface OcrResult { text: string; confidence: number; blurry: boolean; packed?: PackedArchive; empty: boolean }

const timeout = (ms: number): OcrTimeout => {
  const seconds = Math.round(ms / 1000);
  return new OcrTimeout(`OCR 이 ${seconds}초를 넘었어`, docText('wireDocs.error.ocrTimeout', { seconds }));
};

/** Send one image to Pruv OCR. ocr.pruv checks the deadline and cancellation during recognition. */
async function recognizeNative(image: Buffer | readonly Buffer[], ms: number): Promise<OcrPage> {
  const native = load();
  const flag = new native.PruvCancel();
  // Cancellation during startup ends only this request immediately. The next request can reuse the engine until idle cleanup.
  let stop: () => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(extractionCancelled); });
  stopped.catch(() => undefined);
  abort = () => { flag.cancel(); stop(); };
  const state = await Promise.race([engine ??= open(native), stopped]);
  if (closing || Atomics.load(interrupt, 0) !== DOC_INTERRUPT.ocr) throw extractionCancelled;
  let page: OcrPage;
  try {
    page = Buffer.isBuffer(image)
      ? await native.ocrImage(state, flag, 0, image, 0, ms)
      : await native.ocrRaw(state, flag, 0, image[0], image[1], 0, ms);
  } catch (error) {
    // Rejection without a result leaves engine state uncertain. Discard it and reopen on the next request.
    closeEngine();
    throw new OcrEngineError(`OCR failed: ${(error as Error).message}`);
  }
  if (page.err === OCR_DEADLINE) throw timeout(ms);
  if (page.err === OCR_CANCEL) throw extractionCancelled;
  if (page.err !== 0) {
    const detail = OCR_DETAIL[page.err];
    if (!detail) throw new OcrEngineError(`OCR failed (${page.err})`);
    throw new Error(`${detail} (${page.err})`);
  }
  return page;
}

/**
 * Transfer ownership of input buffers to read one image. Abort and throw OcrTimeout if recognition exceeds ms.
 * Only rawPixels results may be passed as fragment arrays.
 */
export function ocrImage(image: Buffer | readonly Buffer[], ms: number, limits?: Pick<DocLimits, 'chunkChars' | 'chars'>): Promise<OcrResult> {
  const run = async (): Promise<OcrResult> => {
    if (closing) throw extractionCancelled;
    const { idle, ocr } = DOC_INTERRUPT;
    // Let the backend cancel this request independently even during engine startup.
    if (Atomics.compareExchange(interrupt, 0, idle, ocr) !== idle) throw extractionCancelled;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (visionIdle) { clearTimeout(visionIdle); visionIdle = undefined; }
    let phase: number = ocr;
    let cancelVision: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      let result: VisionObservation[] | OcrPage;
      if (useVision) {
        if (closing || Atomics.load(interrupt, 0) !== ocr) throw extractionCancelled;
        const job = visionRecognize(Buffer.isBuffer(image) ? [image] : image);
        cancelVision = job.cancel;
        result = await Promise.race([
          new Promise<never>((_, reject) => { abort = () => reject(extractionCancelled); }),
          job.pending,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout(ms)), ms); }),
        ]);
        cancelVision = undefined;
      } else result = await recognizeNative(image, ms);
      if (Atomics.compareExchange(interrupt, 0, ocr, DOC_INTERRUPT.extracting) !== ocr) throw extractionCancelled;
      phase = DOC_INTERRUPT.extracting;
      if (Array.isArray(result)) {
        const boxes = new Float64Array(result.length * 5);
        const texts = result.map(({ text, x, y, width, height, confidence }, i) => {
          const p = i * 5;
          boxes[p] = x;
          boxes[p + 1] = y;
          boxes[p + 2] = width;
          boxes[p + 3] = height;
          boxes[p + 4] = confidence;
          return text;
        });
        return reader.readVision(boxes, texts, BLURRY_BELOW, interrupt, limits?.chunkChars, limits?.chars);
      }
      return reader.readOcr(result.text, result.score, BLURRY_BELOW, interrupt, limits?.chunkChars, limits?.chars);
    } catch (error) {
      if (cancelVision && (error === extractionCancelled || error instanceof OcrTimeout)) cancelVision();
      throw error;
    } finally {
      abort = undefined;
      if (timer) clearTimeout(timer);
      const cancelled = Atomics.exchange(interrupt, 0, idle) !== phase;
      if (engine && !closing) { idleTimer = setTimeout(closeEngine, IDLE_MS); idleTimer.unref(); }
      if (helper && !closing) { visionIdle = setTimeout(closeVision, VISION_IDLE_MS); visionIdle.unref(); }
      if (cancelled) throw extractionCancelled;
    }
  };
  const next = queue.then(run);
  // Queue only the completion signal so results and retained buffers can be released before the next image.
  queue = next.then(() => undefined, () => undefined);
  return next;
}

/** Called only before worker shutdown (op 'close'). Leave closing set because the process exits afterward. */
export async function shutdownOcr(): Promise<void> {
  closing = true;
  abort?.();
  closeVision();
  await queue;
  closeEngine();
}
