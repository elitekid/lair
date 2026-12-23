// Capture one frame and stop the track immediately. Select mode lets the user mark a region on the still frame.
// Grab mode encodes the full frame immediately by default. This window handles all decoding, cropping and encoding.
import { BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_THUMB_MAX_BYTES, BOARD_THUMB_SIDE } from '../shared/contracts';
import { CAPTURE_MIN_SELECTION } from '../shared/board-video';
import { setUiLanguage, type UiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/capture';

/**
 * With record set, return only the normalized selection without encoding it.
 * In grab mode, crop encodes only the preset region (0–1) for app.board-capture-screen without prompting.
 */
interface StartMessage { mode: 'select' | 'grab'; sourceId: string; width: number; height: number; lang: UiLanguage; record?: boolean; crop?: { x: number; y: number; w: number; h: number } }
interface OverlayResult { original: Uint8Array; thumb: Uint8Array | null; pxW: number; pxH: number }
/** Captured frame dimensions and normalized region (0–1). */
interface RecordRegion { frameW: number; frameH: number; x: number; y: number; w: number; h: number }
interface OverlayBridge {
  onStart(listener: (message: StartMessage) => void): void;
  ready(): void;
  done(result: OverlayResult | RecordRegion): void;
  cancel(): void;
  /** The selection is final and encoding is underway. The main process disables global Esc cancellation. */
  busy(): void;
  fail(message: string, detail?: string): void;
}
interface TrackProcessorConstructor { new (init: { track: MediaStreamTrack }): { readable: ReadableStream<{ close(): void }> } }

const bridge = (window as unknown as { lairOverlay: OverlayBridge }).lairOverlay;
const MIN_SELECTION = CAPTURE_MIN_SELECTION;

const stage = document.getElementById('stage') as HTMLCanvasElement;
const hint = document.getElementById('hint') as HTMLElement;
const sizeLabel = document.getElementById('size') as HTMLElement;
const dim = document.createElement('div');
const selection = document.createElement('div');
dim.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);pointer-events:none';
selection.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;display:none;box-shadow:0 0 0 100vmax rgba(0,0,0,0.45);outline:1px solid #fff;pointer-events:none';
document.body.append(dim, selection);
dim.hidden = true;

let bitmap: ImageBitmap | null = null;
let finished = false;

const failMessage = (error: unknown): string => {
  if ((error instanceof DOMException || error instanceof Error) && error.name === 'NotReadableError') return t('capture.error.notReadable');
  return error instanceof Error && (error as { lair?: boolean }).lair ? error.message : t('capture.error.frame');
};

/** Unlocalized diagnostics only. Include the stage (getUserMedia, read, bitmap or encode) and start parameters. */
let phase = 'getUserMedia';
let startInfo = '';

const diagnose = (error: unknown): string => {
  const name = error instanceof Error ? error.name : typeof error;
  const text = error instanceof Error ? error.message : String(error);
  return `stage=${phase} ${startInfo} ${name}: ${text}`.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
};

/** Stop the track immediately after one frame so the screen recording indicator turns off. */
async function grabFrame(message: StartMessage): Promise<ImageBitmap> {
  phase = 'getUserMedia';
  const constraints = { audio: false, video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: message.sourceId,
    maxWidth: message.width > 0 ? message.width : BOARD_IMAGE_MAX_SIDE, maxHeight: message.height > 0 ? message.height : BOARD_IMAGE_MAX_SIDE } } };
  const stream = await navigator.mediaDevices.getUserMedia(constraints as unknown as MediaStreamConstraints);
  try {
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('no video track');
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorConstructor }).MediaStreamTrackProcessor;
    if (Processor) {
      phase = 'read';
      const reader = new Processor({ track }).readable.getReader();
      try {
        const { value } = await reader.read();
        if (!value) throw new Error('no frame');
        phase = 'bitmap';
        try { return await createImageBitmap(value as unknown as ImageBitmapSource); } finally { value.close(); }
      } finally { void reader.cancel().catch(() => undefined); }
    }
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    try {
      phase = 'read';
      await video.play();
      if (!video.videoWidth) await new Promise<void>(resolve => { video.addEventListener('loadeddata', () => resolve(), { once: true }); });
      phase = 'bitmap';
      return await createImageBitmap(video);
    } finally { video.srcObject = null; }
  } finally { stream.getTracks().forEach(track => track.stop()); }
}

async function encode(source: ImageBitmap, x: number, y: number, w: number, h: number): Promise<OverlayResult> {
  phase = 'encode';
  if (w > BOARD_IMAGE_MAX_SIDE || h > BOARD_IMAGE_MAX_SIDE || w * h > BOARD_IMAGE_MAX_PIXELS) throw Object.assign(new Error(t('capture.error.tooLarge')), { lair: true });
  const full = new OffscreenCanvas(w, h);
  const fullContext = full.getContext('2d');
  if (!fullContext) throw new Error('no 2d context');
  fullContext.drawImage(source, x, y, w, h, 0, 0, w, h);
  const original = await full.convertToBlob({ type: 'image/png' });
  if (original.size > BOARD_IMAGE_MAX_BYTES) throw Object.assign(new Error(t('capture.error.tooLarge')), { lair: true });
  const scale = Math.min(1, BOARD_THUMB_SIDE / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));
  const small = new OffscreenCanvas(tw, th);
  const smallContext = small.getContext('2d');
  let thumb: Uint8Array | null = null;
  if (smallContext) {
    smallContext.imageSmoothingQuality = 'high';
    smallContext.drawImage(source, x, y, w, h, 0, 0, tw, th);
    const blob = await small.convertToBlob({ type: 'image/webp', quality: 0.8 });
    // If WebP encoding falls back to PNG, omit the thumbnail and let the board generate it.
    if (blob.type === 'image/webp' && blob.size <= BOARD_THUMB_MAX_BYTES) thumb = new Uint8Array(await blob.arrayBuffer());
  }
  return { original: new Uint8Array(await original.arrayBuffer()), thumb, pxW: w, pxH: h };
}

function finish(action: () => void): void {
  if (finished) return;
  finished = true;
  bitmap?.close();
  bitmap = null;
  action();
}

function startSelect(source: ImageBitmap, record: boolean): void {
  document.body.classList.add('select');
  stage.width = source.width;
  stage.height = source.height;
  stage.getContext('2d')?.drawImage(source, 0, 0);
  dim.hidden = false;
  hint.textContent = t(record ? 'capture.record.hint' : 'capture.hint');
  hint.hidden = false;

  // Read layout only at startup and on pointerdown, never during a drag.
  let scaleX = 1;
  let scaleY = 1;
  let viewW = 1;
  let viewH = 1;
  const measure = (): void => {
    viewW = document.documentElement.clientWidth;
    viewH = document.documentElement.clientHeight;
    scaleX = source.width / Math.max(1, viewW);
    scaleY = source.height / Math.max(1, viewH);
  };
  measure();
  // Clamp coordinates to this window. Dragging onto another display can produce negative values.
  const point = (event: PointerEvent) => ({ x: Math.max(0, Math.min(viewW, event.clientX)), y: Math.max(0, Math.min(viewH, event.clientY)) });
  let anchor: { x: number; y: number } | null = null;
  let current = { x: 0, y: 0 };
  let frame = 0;
  let busy = false;

  const rect = (): { x: number; y: number; w: number; h: number } => {
    const left = Math.min(anchor!.x, current.x);
    const top = Math.min(anchor!.y, current.y);
    return { x: left, y: top, w: Math.abs(current.x - anchor!.x), h: Math.abs(current.y - anchor!.y) };
  };
  // Store coordinates on pointermove and draw once per frame. The selection shadow dims the image without decoding it again.
  const paint = (): void => {
    frame = 0;
    if (!anchor) return;
    const r = rect();
    selection.style.display = 'block';
    selection.style.left = `${r.x}px`;
    selection.style.top = `${r.y}px`;
    selection.style.width = `${r.w}px`;
    selection.style.height = `${r.h}px`;
    sizeLabel.textContent = t('capture.size', { w: Math.round(r.w * scaleX), h: Math.round(r.h * scaleY) });
    sizeLabel.style.display = 'block';
    sizeLabel.style.left = `${r.x}px`;
    sizeLabel.style.top = `${Math.max(0, r.y - 24)}px`;
  };
  const reset = (): void => {
    anchor = null;
    selection.style.display = 'none';
    sizeLabel.style.display = 'none';
    dim.hidden = false;
  };

  document.addEventListener('pointerdown', event => {
    if (event.button !== 0 || busy) return;
    measure();
    anchor = point(event);
    current = { ...anchor };
    dim.hidden = true;
    hint.hidden = true;
    document.documentElement.setPointerCapture?.(event.pointerId);
  });
  document.addEventListener('pointermove', event => {
    if (!anchor) return;
    current = point(event);
    if (!frame) frame = requestAnimationFrame(paint);
  });
  document.addEventListener('pointerup', event => {
    if (!anchor || event.button !== 0 || busy) return;
    current = point(event);
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    const r = rect();
    if (r.w < MIN_SELECTION || r.h < MIN_SELECTION) { reset(); return; }
    // Derive crop coordinates from actual frame pixels divided by CSS dimensions. Do not rely on the scale factor.
    const x = Math.min(source.width - 1, Math.max(0, Math.round(r.x * scaleX)));
    const y = Math.min(source.height - 1, Math.max(0, Math.round(r.y * scaleY)));
    const w = Math.max(1, Math.min(source.width - x, Math.round(r.w * scaleX)));
    const h = Math.max(1, Math.min(source.height - y, Math.round(r.h * scaleY)));
    if (record) {
      busy = true;
      const region: RecordRegion = { frameW: source.width, frameH: source.height, x: x / source.width, y: y / source.height, w: w / source.width, h: h / source.height };
      finish(() => bridge.done(region));
      return;
    }
    busy = true;
    bridge.busy();
    encode(source, x, y, w, h).then(
      result => finish(() => bridge.done(result)),
      error => finish(() => bridge.fail(failMessage(error), diagnose(error))));
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !busy) { event.preventDefault(); finish(() => bridge.cancel()); }
  });
}

bridge.onStart(message => {
  setUiLanguage(message.lang === 'en' ? 'en' : 'ko');
  startInfo = `source=${message.sourceId} req=${message.width}x${message.height}`;
  void (async () => {
    try {
      const frame = await grabFrame(message);
      bitmap = frame;
      if (message.mode === 'grab') {
        // As in interactive selection, multiply the preset region by the actual frame dimensions to crop it.
        const crop = message.crop;
        let x = 0; let y = 0; let w = frame.width; let h = frame.height;
        if (crop) {
          x = Math.min(frame.width - 1, Math.max(0, Math.round(crop.x * frame.width)));
          y = Math.min(frame.height - 1, Math.max(0, Math.round(crop.y * frame.height)));
          w = Math.max(1, Math.min(frame.width - x, Math.round(crop.w * frame.width)));
          h = Math.max(1, Math.min(frame.height - y, Math.round(crop.h * frame.height)));
        }
        const result = await encode(frame, x, y, w, h);
        finish(() => bridge.done(result));
        return;
      }
      startSelect(frame, message.record === true);
      bridge.ready();
    } catch (error) {
      finish(() => bridge.fail(failMessage(error), diagnose(error)));
    }
  })();
});
