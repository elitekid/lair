import { app, BrowserWindow } from 'electron';
import { checkpoints } from '../backend/checkpoint-native';
import { join, relative, resolve } from 'node:path';
import { CLIP_FRAMES_MAX, type ClipFrameShot, type ClipFramesCall, type ClipFramesResult } from '../shared/clip-frames';

// Extract frames from video card segments in a hidden window using normal app playback across all three platforms without OS permissions or ffmpeg.
// Serialize clip-frames-call requests. Open one hidden window per request and destroy it on success, failure or timeout.

/** Overall deadline slightly shorter than the backend's 60 s wait so the window closes first. */
const TOTAL_LIMIT_MS = 55_000;
/** In-page timeout for video loading and each seek. */
const STEP_LIMIT_MS = 10_000;
interface ClipNative {
  desktopClipValid(url: string, times: number[], dir: string, inside: string, deadline: number, limit: number): boolean;
  desktopClipRoot(root: string): Promise<boolean>;
  desktopClipSave(dir: string, times: number[], deadline: number, shots: Array<{ ms: number; data: string }>): Promise<{ code: number; frames: ClipFrameShot[] }>;
}
const clipNative = () => checkpoints() as unknown as ClipNative;

/**
 * Hidden window script: fetch video into a Blob URL, set currentTime for each timestamp, await seeked and draw to a native-size canvas for JPEG output (0.85).
 * MediaRecorder WebM duration starts at Infinity. Seek past the end as in src/renderer/board-video.ts to resolve duration. Release the Blob URL afterward.
 */
const PAGE_SCRIPT = [
  '(async (url, times, limit) => {',
  '  const response = await fetch(url);',
  "  if (!response.ok) throw new Error('load');",
  '  const objectUrl = URL.createObjectURL(await response.blob());',
  "  const video = document.createElement('video');",
  "  video.muted = true; video.preload = 'auto';",
  '  const wait = (name, ms) => new Promise((resolve, reject) => {',
  "    const timer = setTimeout(() => done(new Error('timeout')), ms);",
  "    const done = error => { clearTimeout(timer); video.removeEventListener(name, ok); video.removeEventListener('error', bad); if (error) reject(error); else resolve(); };",
  '    const ok = () => done(null);',
  "    const bad = () => done(new Error('load'));",
  "    video.addEventListener(name, ok); video.addEventListener('error', bad);",
  '  });',
  '  try {',
  "    const meta = wait('loadedmetadata', limit);",
  '    video.src = objectUrl;',
  '    await meta;',
  '    if (!Number.isFinite(video.duration)) {',
  "      const opened = wait('durationchange', 3000).catch(() => undefined);",
  '      video.currentTime = 1e9;',
  '      await opened;',
  "      if (video.seeking) await wait('seeked', limit);",
  '    }',
  "    const width = video.videoWidth, height = video.videoHeight;",
  "    if (!width || !height) throw new Error('load');",
  "    const canvas = document.createElement('canvas');",
  '    canvas.width = width; canvas.height = height;',
  "    const context = canvas.getContext('2d');",
  "    if (!context) throw new Error('load');",
  '    const out = [];',
  '    for (const ms of times) {',
  '      const target = ms / 1000;',
  '      if (!(Math.abs(video.currentTime - target) < 0.0005 && video.readyState >= 2)) {',
  "        const seeked = wait('seeked', limit);",
  '        video.currentTime = target;',
  '        await seeked;',
  '      }',
  '      context.drawImage(video, 0, 0, width, height);',
  "      out.push({ ms, data: canvas.toDataURL('image/jpeg', 0.85) });",
  '    }',
  '    return out;',
  "  } finally { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(objectUrl); }",
  '})',
].join('\n');

function failure(callId: string, error: string): ClipFramesResult {
  return { kind: 'clip-frames-result', callId, ok: false, error };
}

/** Require a board video URL, 1–8 timestamps and an output directory under app data clip-frames. Return null on invalid input. */
function checked(call: ClipFramesCall): { url: string; times: number[]; outDir: string; deadline: number } | null {
  const { url, times, deadline } = call;
  if (typeof deadline !== 'number' || typeof url !== 'string' || typeof call.outDir !== 'string'
    || !Array.isArray(times) || times.length > CLIP_FRAMES_MAX || !times.every(ms => typeof ms === 'number')) return null;
  const outDir = resolve(call.outDir);
  const inside = relative(join(app.getPath('userData'), 'clip-frames'), outDir);
  if (!clipNative().desktopClipValid(url, times, call.outDir, inside, deadline, CLIP_FRAMES_MAX)) return null;
  return { url, times, outDir, deadline };
}

async function extract(call: ClipFramesCall, closing: () => boolean): Promise<ClipFramesResult> {
  let input: ReturnType<typeof checked>;
  try { input = checked(call); } catch { return failure(call.callId, 'failed'); }
  if (!input) return failure(call.callId, 'failed');
  if (closing()) return failure(call.callId, 'closing');
  // Skip window creation if the backend timed out while queued.
  if (Date.now() >= input.deadline) return failure(call.callId, 'timeout');
  // Reject a symlink at <app data>/clip-frames to avoid redirected writes. Create missing directories below.
  let opened: BrowserWindow | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!await clipNative().desktopClipRoot(join(app.getPath('userData'), 'clip-frames'))) return failure(call.callId, 'failed');
    // Use the default session where the app registers lair-board. No file access, Node or preload script.
    const hidden = new BrowserWindow({ show: false, skipTaskbar: true, width: 800, height: 600,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    opened = hidden;
    hidden.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    hidden.webContents.on('will-navigate', event => event.preventDefault());
    const lost = new Promise<never>((_, reject) => {
      hidden.once('closed', () => reject(new Error('failed')));
      hidden.webContents.once('render-process-gone', () => reject(new Error('failed')));
      timer = setTimeout(() => reject(new Error('timeout')), Math.max(1, Math.min(TOTAL_LIMIT_MS, input.deadline - Date.now())));
    });
    const work = (async (): Promise<unknown> => {
      await hidden.loadURL('about:blank');
      return hidden.webContents.executeJavaScript(`(${PAGE_SCRIPT})(${JSON.stringify(input.url)}, ${JSON.stringify(input.times)}, ${STEP_LIMIT_MS})`);
    })();
    work.catch(() => undefined);
    const shots = await Promise.race([work, lost]);
    if (closing()) return failure(call.callId, 'closing');
    // Pass invalid rows in place so earlier valid shots are still saved.
    const rows = Array.isArray(shots) ? Array.from(shots, shot => ({
      ms: typeof shot?.ms === 'number' ? shot.ms : -1, data: typeof shot?.data === 'string' ? shot.data : '',
    })) : [];
    const { code, frames } = await clipNative().desktopClipSave(input.outDir, input.times, input.deadline, rows);
    if (code) return failure(call.callId, code === 2 ? 'timeout' : 'failed');
    return { kind: 'clip-frames-result', callId: call.callId, ok: true, frames };
  } catch (error) {
    return failure(call.callId, error instanceof Error && error.message.includes('timeout') ? 'timeout' : 'failed');
  } finally {
    if (timer) clearTimeout(timer);
    if (opened && !opened.isDestroyed()) opened.destroy();
  }
}

/** Queue tail. Create only one window at a time after the previous request finishes. extract never throws. */
let queue: Promise<void> = Promise.resolve();

/**
 * Handle backend clip-frames-call alongside browser-call in main.ts. Extract frames in a hidden window and always return a result.
 * Reject without opening a window during shutdown. post sends to the runtime and log writes to the main log.
 */
export function answerClipFrames(message: unknown, closing: () => boolean, post: (result: ClipFramesResult) => void, log: (line: string) => void): void {
  const call = message as ClipFramesCall;
  if (!call || typeof call.callId !== 'string') return;
  queue = queue.then(async () => {
    const result = await extract(call, closing);
    try { post(result); } catch (error) { log(/* i18n-keep: main process log */ `영상 사진 결과를 실행부에 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  });
}
