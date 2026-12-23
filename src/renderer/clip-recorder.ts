// Short clip recording and scene selection for the capture board.
// Browser code only. Import no Electron, Node or global renderer state. Read constants solely from src/shared/board-video.ts.
import {
  BOARD_CLIP_BITS, BOARD_CLIP_BUNDLE_MAX_BYTES, BOARD_CLIP_CODECS, BOARD_CLIP_FPS, BOARD_CLIP_FRAMES, BOARD_CLIP_FRAME_MAX_BYTES, BOARD_CLIP_HEADER_MAX_BYTES,
  BOARD_CLIP_MAX_MS, BOARD_CLIP_MAX_SIDE, BOARD_CLIP_MIN_MS, BOARD_CLIP_VIDEO_MAX_BYTES, BOARD_CLIP_VIDEO_STOP_BYTES,
  type BoardClipFrame, type BoardClipFrameKind, type BoardClipHeader, type BoardClipMime,
} from '../shared/board-video';
import { BOARD_THUMB_SIDE } from '../shared/contracts';
import { indexWebm } from './webm-index';

export interface ClipRecorderOptions {
  stream: MediaStream;
  /** Normalized region (0–1). Omit to record the track unchanged. */
  crop?: { x: number; y: number; w: number; h: number };
  /** Start recording after obtaining the first frame. */
  onStarted?(): void;
  /** Automatic stop reason ('track' covers track loss and recorder errors). The caller retrieves finish via stop(). */
  onLimit?(reason: 'time' | 'bytes' | 'track'): void;
}
export interface ClipFrameData { ms: number; kind: BoardClipFrameKind; score: number; blob: Blob }
export interface ClipResult { mime: BoardClipMime; durationMs: number; pxW: number; pxH: number; poster: Blob; frames: ClipFrameData[]; video: Blob }
/** startedAt uses performance.now() at recording start and is null before start or after cancellation. */
export interface ClipRecording { stop(): Promise<ClipResult | null>; cancel(): void; startedAt(): number | null }

const TIMESLICE_MS = 1000;
const FIRST_FRAME_TIMEOUT_MS = 10_000;
/** Interval for copying source video to the crop canvas at 10 fps. */
const CROP_DRAW_MS = 100;
const COMPARE_MS = 200;
const COMPARE_W = 96;
const COMPARE_H = 54;
/** Count a cell as changed when its difference (0–255) reaches this threshold. */
const CELL_DIFF = 24;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
/** Treat at least this many changed cells as a scene change. */
const CELL_COUNT = 6;
const CANDIDATE_GAP_MS = 500;
const INTERVAL_MS = 5000;
/** Maximum candidate shots during recording. Reduce to BOARD_CLIP_FRAMES at completion. */
const CANDIDATE_POOL = 24;
/** Number of equal time intervals at completion, excluding start and end shots. */
const SCENE_SLICES = 6;
const JPEG_QUALITY = 0.85;
const JPEG_QUALITY_LOW = 0.6;
const POSTER_QUALITY = 0.8;

/** Supported recording codecs in BOARD_CLIP_CODECS order. */
function supportedCodecs(): string[] {
  if (typeof MediaRecorder === 'undefined') return [];
  return BOARD_CLIP_CODECS.filter(type => MediaRecorder.isTypeSupported(type));
}

let webpEncoding: boolean | null = null;
/** Bundles require WebP posters. Reject browsers without WebP encoding (Safari) before recording to avoid failure at completion. */
function canEncodeWebp(): boolean {
  if (webpEncoding === null) {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    webpEncoding = canvas.toDataURL('image/webp').startsWith('data:image/webp');
  }
  return webpEncoding;
}

export function canRecordClip(): boolean {
  return supportedCodecs().length > 0 && canEncodeWebp();
}

/** Use one encoding canvas at a time. Prefer OffscreenCanvas, falling back to canvas.toBlob. */
interface Encoder { draw(source: CanvasImageSource): void; blob(type: string, quality: number): Promise<Blob>; dispose(): void }

function makeEncoder(width: number, height: number): Encoder {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2d context');
    return {
      draw: source => { context.drawImage(source, 0, 0, width, height); },
      blob: (type, quality) => canvas.convertToBlob({ type, quality }),
      dispose: () => { canvas.width = 0; canvas.height = 0; },
    };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  return {
    draw: source => { context.drawImage(source, 0, 0, width, height); },
    blob: (type, quality) => new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => { if (blob) resolve(blob); else reject(new Error('encode failed')); }, type, quality);
    }),
    dispose: () => { canvas.width = 0; canvas.height = 0; },
  };
}

/** Scene selection has no internal timer. The caller schedules comparisons. */
interface Scenes {
  /** Call every 200 ms. Encode a shot if changed cells exceed the threshold or no candidate has appeared for 5 seconds. */
  tick(ms: number): void;
  capture(ms: number, kind: 'start' | 'end'): Promise<void>;
  /** Wait for encoding in progress. */
  settled(): Promise<void>;
  frames(): ClipFrameData[];
  /** Reduce candidates to final scenes using actual recording duration. */
  select(durationMs: number): void;
  /** Draw subsequent shots and posters at the new size after stream resolution changes. */
  resize(width: number, height: number): void;
  /** Scaled WebP of the highest-scoring shot, falling back to the current frame if there are none. */
  poster(): Promise<Blob>;
  dispose(): void;
}

function createScenes(source: CanvasImageSource, initialW: number, initialH: number): Scenes {
  let width = initialW;
  let height = initialH;
  const small = document.createElement('canvas');
  small.width = COMPARE_W;
  small.height = COMPARE_H;
  const smallContext = small.getContext('2d', { willReadFrequently: true });
  if (!smallContext) throw new Error('no 2d context');
  let previous = new Uint8Array(COMPARE_W * COMPARE_H);
  let current = new Uint8Array(COMPARE_W * COMPARE_H);
  let hasPrevious = false;
  let encoder = makeEncoder(width, height);
  let encoding: Promise<void> | null = null;
  let lastCandidateMs = 0;
  let kept: ClipFrameData[] = [];
  let disposed = false;

  const trim = (): void => {
    // On overflow, find the closest temporal neighbors excluding start and end. Drop the lower score, choosing the earlier shot on ties.
    while (kept.length > CANDIDATE_POOL) {
      const inner: number[] = [];
      kept.forEach((frame, index) => { if (frame.kind !== 'start' && frame.kind !== 'end') inner.push(index); });
      if (inner.length < 2) break;
      const ordered = inner.slice().sort((a, b) => kept[a]!.ms - kept[b]!.ms);
      let pair = 0;
      for (let at = 1; at < ordered.length - 1; at += 1) {
        if (kept[ordered[at + 1]!]!.ms - kept[ordered[at]!]!.ms < kept[ordered[pair + 1]!]!.ms - kept[ordered[pair]!]!.ms) pair = at;
      }
      const first = ordered[pair]!;
      const second = ordered[pair + 1]!;
      kept.splice(kept[second]!.score < kept[first]!.score ? second : first, 1);
    }
  };

  /** Select eight shots chronologically. Keep start and end, take the best in each of six equal intervals over (0, actual duration), then fill gaps by score. */
  const select = (durationMs: number): void => {
    if (kept.length <= BOARD_CLIP_FRAMES) { kept.sort((a, b) => a.ms - b.ms); return; }
    const chosen = new Set<ClipFrameData>(kept.filter(frame => frame.kind === 'start' || frame.kind === 'end'));
    const rest = kept.filter(frame => !chosen.has(frame));
    const span = Math.max(1, durationMs) / SCENE_SLICES;
    for (let slice = 0; slice < SCENE_SLICES && chosen.size < BOARD_CLIP_FRAMES; slice += 1) {
      let best: ClipFrameData | null = null;
      for (const frame of rest) {
        if (chosen.has(frame) || Math.min(SCENE_SLICES - 1, Math.floor(frame.ms / span)) !== slice) continue;
        if (!best || frame.score > best.score) best = frame;
      }
      if (best) chosen.add(best);
    }
    const left = rest.filter(frame => !chosen.has(frame)).sort((a, b) => b.score - a.score || a.ms - b.ms);
    for (const frame of left) { if (chosen.size >= BOARD_CLIP_FRAMES) break; chosen.add(frame); }
    kept = kept.filter(frame => chosen.has(frame)).sort((a, b) => a.ms - b.ms);
  };

  const encodeFrame = async (): Promise<Blob | null> => {
    // Draw synchronously to capture this exact frame.
    // Finish this shot with its original encoder even if a resize replaces it midway.
    const current = encoder;
    current.draw(source);
    let blob = await current.blob('image/jpeg', JPEG_QUALITY);
    if (blob.size > BOARD_CLIP_FRAME_MAX_BYTES) blob = await current.blob('image/jpeg', JPEG_QUALITY_LOW);
    return blob.size > BOARD_CLIP_FRAME_MAX_BYTES ? null : blob;
  };

  const begin = (ms: number, kind: BoardClipFrameKind, score: number): Promise<void> => {
    lastCandidateMs = ms;
    const run = async (): Promise<void> => {
      try {
        const blob = await encodeFrame();
        if (blob && !disposed) { kept.push({ ms, kind, score, blob }); trim(); }
      } catch { /* Skip only this shot. */ }
    };
    const task = run().finally(() => { if (encoding === task) encoding = null; });
    encoding = task;
    return task;
  };

  const tick = (ms: number): void => {
    if (disposed) return;
    smallContext.drawImage(source, 0, 0, COMPARE_W, COMPARE_H);
    const data = smallContext.getImageData(0, 0, COMPARE_W, COMPARE_H).data;
    let score = 0;
    if (LITTLE_ENDIAN && data.byteOffset % 4 === 0) {
      const words = new Uint32Array(data.buffer, data.byteOffset, current.length);
      for (let index = 0; index < current.length; index++) {
        const pixel = words[index];
        const gray = ((pixel & 255) * 77 + ((pixel >>> 8) & 255) * 150 + ((pixel >>> 16) & 255) * 29) >>> 8;
        current[index] = gray;
        if (hasPrevious) score += Number(Math.abs(gray - previous[index]) >= CELL_DIFF);
      }
    } else {
      for (let index = 0, pixel = 0; index < current.length; index++, pixel += 4) {
        const gray = (data[pixel] * 77 + data[pixel + 1] * 150 + data[pixel + 2] * 29) >> 8;
        current[index] = gray;
        if (hasPrevious && Math.abs(gray - previous[index]) >= CELL_DIFF) score++;
      }
    }
    [previous, current] = [current, previous];
    hasPrevious = true;
    if (encoding) return;
    if (score >= CELL_COUNT && ms - lastCandidateMs >= CANDIDATE_GAP_MS) void begin(ms, 'change', score);
    else if (ms - lastCandidateMs >= INTERVAL_MS) void begin(ms, 'interval', 0);
  };

  return {
    tick,
    capture: async (ms, kind) => {
      if (encoding) await encoding;
      if (disposed) return;
      await begin(ms, kind, 0);
    },
    settled: async () => { if (encoding) await encoding; },
    frames: () => kept,
    select,
    resize: (nextW, nextH) => {
      if (disposed || nextW < 1 || nextH < 1 || (nextW === width && nextH === height)) return;
      const old = encoder;
      width = nextW;
      height = nextH;
      encoder = makeEncoder(width, height);
      // Discard the old encoder after any current encoding finishes.
      void (encoding ?? Promise.resolve()).finally(() => old.dispose());
    },
    poster: async () => {
      const best = kept.reduce<ClipFrameData | null>((top, frame) => (frame.score > (top?.score ?? 0) ? frame : top), null)
        ?? kept.find(frame => frame.kind === 'start') ?? kept[0] ?? null;
      let bitmap: ImageBitmap | null = null;
      let poster: ReturnType<typeof makeEncoder> | null = null;
      try {
        // Each scene retains its capture dimensions. Use the actual image dimensions for the poster aspect ratio.
        if (best) bitmap = await createImageBitmap(best.blob);
        const baseW = bitmap ? bitmap.width : width;
        const baseH = bitmap ? bitmap.height : height;
        const scale = Math.min(1, BOARD_THUMB_SIDE / Math.max(baseW, baseH));
        poster = makeEncoder(Math.max(1, Math.round(baseW * scale)), Math.max(1, Math.round(baseH * scale)));
        if (bitmap) poster.draw(bitmap);
        else poster.draw(source);
        const blob = await poster.blob('image/webp', POSTER_QUALITY);
        // Browsers without WebP encoding return PNG. Bundles accept only WebP posters.
        if (blob.type !== 'image/webp') throw new Error('clip-poster-unsupported');
        return blob;
      } finally { bitmap?.close(); poster?.dispose(); }
    },
    dispose: () => {
      disposed = true;
      kept = [];
      encoder.dispose();
      small.width = 0;
      small.height = 0;
    },
  };
}

type FrameWait = { done: Promise<void>; cancel(): void };

/** Wait for the first of requestVideoFrameCallback and loadeddata, returning immediately if ready. */
function waitFirstFrame(video: HTMLVideoElement): FrameWait {
  let settle: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let handle = 0;
  let onLoaded: (() => void) | null = null;
  const cancel = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (handle && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(handle);
    handle = 0;
    if (onLoaded) { video.removeEventListener('loadeddata', onLoaded); onLoaded = null; }
  };
  const done = new Promise<void>((resolve, reject) => {
    settle = () => { cancel(); resolve(); };
    fail = error => { cancel(); reject(error); };
  });
  timer = setTimeout(() => fail(new Error('clip-no-frame')), FIRST_FRAME_TIMEOUT_MS);
  if (video.readyState >= 2 && video.videoWidth > 0) settle();
  else {
    // Sharing another tab can hide the page and suppress rVFC. Also listen for loadeddata and finish on the first event.
    onLoaded = () => settle();
    video.addEventListener('loadeddata', onLoaded);
    if (video.requestVideoFrameCallback) handle = video.requestVideoFrameCallback(() => settle());
  }
  return { done, cancel };
}

const MEASURE_TIMEOUT_MS = 3000;

/** Actual recorded dimensions and duration, or null on failure or timeout. Seek to the end to resolve infinite WebM duration. */
function measureVideo(blob: Blob): Promise<{ width: number; height: number; durationMs: number } | null> {
  return new Promise(resolve => {
    const probe = document.createElement('video');
    const url = URL.createObjectURL(blob);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    const done = (value: { width: number; height: number; durationMs: number } | null): void => {
      if (finished) return;
      finished = true;
      if (timer) { clearTimeout(timer); timer = null; }
      probe.removeEventListener('loadedmetadata', onMeta);
      probe.removeEventListener('durationchange', onDuration);
      probe.removeEventListener('timeupdate', onDuration);
      probe.removeEventListener('error', onError);
      probe.pause();
      probe.removeAttribute('src');
      probe.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const read = (): void => {
      const width = probe.videoWidth;
      const height = probe.videoHeight;
      const ms = probe.duration * 1000;
      done(width > 0 && height > 0 && Number.isFinite(ms) && ms > 0 ? { width, height, durationMs: Math.round(ms) } : null);
    };
    function onDuration(): void { if (Number.isFinite(probe.duration)) read(); }
    function onMeta(): void {
      if (Number.isFinite(probe.duration)) read();
      else probe.currentTime = 1e101;
    }
    function onError(): void { done(null); }
    timer = setTimeout(() => done(null), MEASURE_TIMEOUT_MS);
    probe.muted = true;
    probe.preload = 'metadata';
    probe.addEventListener('loadedmetadata', onMeta);
    probe.addEventListener('durationchange', onDuration);
    probe.addEventListener('timeupdate', onDuration);
    probe.addEventListener('error', onError);
    probe.src = url;
  });
}

const mimeOf = (type: string): BoardClipMime => (type.startsWith('video/mp4') ? 'video/mp4' : 'video/webm');
const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

export async function startClip(options: ClipRecorderOptions): Promise<ClipRecording> {
  const { stream, crop } = options;
  const track = stream.getVideoTracks()[0];
  const codecs = supportedCodecs();
  if (!track || !codecs.length) {
    stream.getTracks().forEach(item => item.stop());
    throw new Error(track ? 'clip-no-codec' : 'clip-no-track');
  }

  let video: HTMLVideoElement | null = null;
  let cropCanvas: HTMLCanvasElement | null = null;
  let recordStream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let scenes: Scenes | null = null;
  let compareTimer: ReturnType<typeof setInterval> | null = null;
  let drawTimer: ReturnType<typeof setInterval> | null = null;
  let limitTimer: ReturnType<typeof setTimeout> | null = null;
  let chunks: Blob[] = [];
  let bytes = 0;
  let begunAt: number | null = null;
  let mime: BoardClipMime = 'video/webm';
  let pxW = 0;
  let pxH = 0;
  let onResize: (() => void) | null = null;
  let released = false;
  let cancelled = false;
  let finishing: Promise<ClipResult | null> | null = null;
  let markStopped: () => void = () => undefined;
  const stopped = new Promise<void>(resolve => { markStopped = resolve; });

  const elapsed = (): number => (begunAt === null ? 0 : performance.now() - begunAt);

  const stopTimers = (): void => {
    if (compareTimer) { clearInterval(compareTimer); compareTimer = null; }
    if (drawTimer) { clearInterval(drawTimer); drawTimer = null; }
    if (limitTimer) { clearTimeout(limitTimer); limitTimer = null; }
  };

  /** Centralize stop cleanup here. Run only once even if called repeatedly. */
  const release = (): void => {
    if (released) return;
    released = true;
    stopTimers();
    track.onended = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      if (recorder.state !== 'inactive') { try { recorder.stop(); } catch { /* Already stopped. */ } }
      recorder = null;
    }
    markStopped();
    scenes?.dispose();
    scenes = null;
    if (video && onResize) video.removeEventListener('resize', onResize);
    onResize = null;
    if (video) { video.pause(); video.srcObject = null; video = null; }
    if (cropCanvas) { cropCanvas.width = 0; cropCanvas.height = 0; cropCanvas = null; }
    recordStream?.getTracks().forEach(item => item.stop());
    recordStream = null;
    stream.getTracks().forEach(item => item.stop());
    chunks = [];
  };

  const runFinish = async (): Promise<ClipResult | null> => {
    try {
      if (released || !recorder || !scenes) return null;
      stopTimers();
      const stopAt = Math.round(elapsed());
      if (stopAt < BOARD_CLIP_MIN_MS) return null;
      // Stop first to prevent further recording during final scene capture.
      if (recorder.state === 'recording') { try { recorder.pause(); } catch { /* Already stopped. */ } }
      await scenes.settled();
      await scenes.capture(stopAt, 'end');
      scenes?.select(stopAt);
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      if (cancelled || released || !scenes) return null;
      const recorded = new Blob(chunks, { type: mime });
      // Measure again after the last chunk. Report overflow without truncating chunks to save.
      if (recorded.size > BOARD_CLIP_VIDEO_MAX_BYTES) throw new Error('clip-too-large');
      // Missing duration and seek index slow seeks near the end of WebM files. Save the original if insertion fails.
      const videoBlob = mimeOf(mime) === 'video/webm' ? (await indexWebm(recorded)) ?? recorded : recorded;
      const poster = await scenes.poster();
      if (cancelled || released || !scenes) return null;
      // Read duration and dimensions from the video file, falling back to recorded measurements.
      const measured = await measureVideo(videoBlob);
      if (cancelled || released || !scenes) return null;
      return {
        mime, durationMs: measured?.durationMs ?? stopAt, pxW: measured?.width ?? pxW, pxH: measured?.height ?? pxH,
        poster, frames: [...scenes.frames()], video: videoBlob,
      };
    } finally { release(); }
  };

  const finish = (): Promise<ClipResult | null> => {
    finishing ??= runFinish();
    return finishing;
  };

  /** On automatic stop, notify first and follow the same shutdown path. The caller retrieves results with stop(). */
  const limit = (reason: 'time' | 'bytes' | 'track'): void => {
    if (released || finishing) return;
    options.onLimit?.(reason);
    finish().catch(() => undefined);
  };

  try {
    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    const firstFrame = waitFirstFrame(video);
    try { await Promise.all([video.play(), firstFrame.done]); }
    finally { firstFrame.cancel(); }

    const sourceW = video.videoWidth;
    const sourceH = video.videoHeight;
    if (sourceW < 1 || sourceH < 1) throw new Error('clip-no-frame');
    let frameSource: CanvasImageSource = video;
    if (crop) {
      const sx = Math.min(sourceW - 1, Math.max(0, Math.round(crop.x * sourceW)));
      const sy = Math.min(sourceH - 1, Math.max(0, Math.round(crop.y * sourceH)));
      const sw = Math.max(1, Math.min(sourceW - sx, Math.round(crop.w * sourceW)));
      const sh = Math.max(1, Math.min(sourceH - sy, Math.round(crop.h * sourceH)));
      const scale = Math.min(1, BOARD_CLIP_MAX_SIDE / Math.max(sw, sh));
      pxW = even(sw * scale);
      pxH = even(sh * scale);
      cropCanvas = document.createElement('canvas');
      cropCanvas.width = pxW;
      cropCanvas.height = pxH;
      const cropContext = cropCanvas.getContext('2d');
      if (!cropContext) throw new Error('no 2d context');
      const target = cropCanvas;
      const source = video;
      const draw = (): void => { cropContext.drawImage(source, sx, sy, sw, sh, 0, 0, target.width, target.height); };
      draw();
      recordStream = target.captureStream(BOARD_CLIP_FPS);
      drawTimer = setInterval(draw, CROP_DRAW_MS);
      frameSource = target;
    } else {
      pxW = sourceW;
      pxH = sourceH;
    }
    scenes = createScenes(frameSource, pxW, pxH);
    if (!crop) {
      // Adjust card and scene dimensions when a tab sharing banner or similar changes stream resolution.
      const watched = video;
      onResize = () => {
        if (released || watched.videoWidth < 1 || watched.videoHeight < 1) return;
        pxW = watched.videoWidth;
        pxH = watched.videoHeight;
        scenes?.resize(pxW, pxH);
      };
      watched.addEventListener('resize', onResize);
    }

    // Creation can fail even after support checks. Try the next codec.
    const toRecord = recordStream ?? stream;
    let lastError: unknown = null;
    for (const type of codecs) {
      try {
        recorder = new MediaRecorder(toRecord, { mimeType: type, videoBitsPerSecond: BOARD_CLIP_BITS });
        mime = mimeOf(type);
        break;
      } catch (error) { lastError = error; recorder = null; }
    }
    if (!recorder) throw lastError instanceof Error ? lastError : new Error('clip-no-codec');

    recorder.ondataavailable = event => {
      if (!event.data.size) return;
      chunks.push(event.data);
      bytes += event.data.size;
      if (bytes >= BOARD_CLIP_VIDEO_STOP_BYTES) limit('bytes');
    };
    recorder.onerror = () => limit('track');
    recorder.onstop = () => markStopped();
    track.onended = () => limit('track');

    recorder.start(TIMESLICE_MS);
    // Time starts here. Do not use the region selection still as the start shot.
    begunAt = performance.now();
    void scenes.capture(0, 'start');
    const activeScenes = scenes;
    compareTimer = setInterval(() => activeScenes.tick(elapsed()), COMPARE_MS);
    limitTimer = setTimeout(() => limit('time'), BOARD_CLIP_MAX_MS);
    options.onStarted?.();
  } catch (error) {
    release();
    throw error;
  }

  return {
    stop: () => finish(),
    cancel: () => { cancelled = true; release(); },
    startedAt: () => (released ? null : begunAt),
  };
}

/** Bundle layout [u32 LE header length][UTF-8 JSON header][WebP poster][JPEG shots in header frames order][video]. Throw Error('clip-too-large') over budget. */
export async function clipBundle(result: ClipResult, source: BoardClipHeader['source']): Promise<Blob> {
  const frames: BoardClipFrame[] = result.frames.map(frame => ({ ms: Math.round(frame.ms), kind: frame.kind, score: frame.score, bytes: frame.blob.size }));
  const header: BoardClipHeader = {
    v: 1, mime: result.mime, durationMs: Math.round(result.durationMs), pxW: result.pxW, pxH: result.pxH, source,
    posterBytes: result.poster.size, videoBytes: result.video.size, frames,
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.byteLength > BOARD_CLIP_HEADER_MAX_BYTES) throw new Error('clip-too-large');
  const total = 4 + json.byteLength + result.poster.size + frames.reduce((sum, frame) => sum + frame.bytes, 0) + result.video.size;
  if (total > BOARD_CLIP_BUNDLE_MAX_BYTES) throw new Error('clip-too-large');
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, json.byteLength, true);
  return new Blob([length, json, result.poster, ...result.frames.map(frame => frame.blob), result.video]);
}
