// The recording bar window records the clip itself. The timer starts only after the first frame arrives.
// When recording ends, send the bundled bytes to the main process.
import { BOARD_CLIP_FPS, BOARD_CLIP_MAX_MS, BOARD_CLIP_MAX_SIDE, type BoardClipHeader } from '../shared/board-video';
import { setUiLanguage, type UiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/capture';
import { clipBundle, startClip, type ClipRecording } from '../renderer/clip-recorder';

/** The main process sends start once and stop on a global recording shortcut or display change. */
interface StartMessage {
  type: 'start';
  sourceId: string;
  /** Source dimensions in pixels. Zero means unknown (Wayland). */
  width: number;
  height: number;
  /** Normalized crop (0–1). Null captures the entire window or screen. */
  crop: { x: number; y: number; w: number; h: number } | null;
  source: BoardClipHeader['source'];
  lang: UiLanguage;
}
/** After save-failed, the main process retains the bundle for retry or discard. */
/** Global Esc discards during setup, recording or after save failure. Ignore it once stop or save is pressed. */
type BarMessage = StartMessage | { type: 'stop' } | { type: 'save-failed' } | { type: 'saving' } | { type: 'escape' };
interface BarBridge {
  onMessage(listener: (message: BarMessage) => void): void;
  started(): void;
  stopping(): void;
  /** Retry a failed save. */
  retry(): void;
  /** Bundle bytes, or null for unsaved clips under one second. */
  done(bundle: Uint8Array | null): void;
  /** Discard the recording, including after a failed save. */
  cancel(): void;
  fail(message: string, detail?: string): void;
}

const bridge = (window as unknown as { lairRecordBar: BarBridge }).lairRecordBar;
const CLOCK_MS = 250;

const clock = document.getElementById('clock') as HTMLElement;
const maxLabel = document.getElementById('max') as HTMLElement;
const note = document.getElementById('note') as HTMLElement;
const stopButton = document.getElementById('stop') as HTMLButtonElement;
const cancelButton = document.getElementById('cancel') as HTMLButtonElement;

let begun = false;
let recording: ClipRecording | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let ending = false;
let aborted = false;
/** After a save failure, offer retry and discard and ignore stop messages. */
let saveFailed = false;
let stream: MediaStream | null = null;
let currentSource: BoardClipHeader['source'] = 'screen';

const format = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Update the timer and window title (mirrored in the menu bar) only when text changes. Show max in smaller type. */
const setClock = (text: string, max: string, title: string): void => {
  if (clock.textContent !== text) clock.textContent = text;
  if (maxLabel.textContent !== max) maxLabel.textContent = max;
  if (document.title !== title) document.title = title;
};

const stopClock = (): void => {
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
};

const paintClock = (): void => {
  const started = recording?.startedAt();
  const spent = started === null || started === undefined ? 0 : Math.min(BOARD_CLIP_MAX_MS, performance.now() - started);
  const maxText = format(BOARD_CLIP_MAX_MS);
  setClock(format(spent), t('capture.record.max', { time: maxText }), t('capture.record.clockTitle', { elapsed: format(spent), max: maxText }));
};

/** Switch the buttons to retry and discard. On another failure, just re-enable them. */
const showSaveFailed = (): void => {
  saveFailed = true;
  const text = t('capture.record.saveFailed');
  document.body.classList.add('failed');
  note.textContent = text;
  document.title = text;
  stopButton.textContent = t('capture.record.retry');
  cancelButton.textContent = t('capture.record.discard');
  stopButton.disabled = false;
  cancelButton.disabled = false;
};

const failMessage = (error: unknown): string => {
  if ((error instanceof DOMException || error instanceof Error) && error.name === 'NotReadableError') return t('capture.error.notReadable');
  const code = error instanceof Error ? error.message : '';
  if (code === 'clip-too-large') return t('capture.record.error.tooLarge');
  if (code === 'clip-no-codec') return t('capture.record.error.codec');
  return t('capture.record.error.failed');
};

/** Unlocalized diagnostics only. Include the stage (getUserMedia, start, stop or bundle) and start parameters. */
let phase = 'getUserMedia';
let startInfo = '';
const diagnose = (error: unknown): string => {
  const name = error instanceof Error ? error.name : typeof error;
  const text = error instanceof Error ? error.message : String(error);
  return `stage=${phase} ${startInfo} ${name}: ${text}`.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
};

/** All stops clear timers and tracks here. Send the bundle on save or delete the recording on discard. */
async function end(save: boolean): Promise<void> {
  if (ending) return;
  ending = true;
  stopClock();
  stopButton.disabled = true;
  cancelButton.disabled = true;
  try {
    if (!save || !recording) {
      aborted = true;
      recording?.cancel();
      stream?.getTracks().forEach(track => track.stop());
      bridge.cancel();
      return;
    }
    bridge.stopping();
    phase = 'stop';
    const result = await recording.stop();
    if (!result) { bridge.done(null); return; }
    phase = 'bundle';
    const bundle = await clipBundle(result, currentSource);
    bridge.done(new Uint8Array(await bundle.arrayBuffer()));
  } catch (error) {
    bridge.fail(failMessage(error), diagnose(error));
  } finally {
    recording = null;
    stream = null;
  }
}

async function begin(message: StartMessage): Promise<void> {
  setUiLanguage(message.lang === 'en' ? 'en' : 'ko');
  stopButton.textContent = t('capture.record.stop');
  cancelButton.textContent = t('capture.record.cancel');
  const preparing = t('capture.record.preparing');
  setClock(preparing, '', preparing);
  currentSource = message.source;
  startInfo = `source=${message.sourceId} req=${message.width}x${message.height} crop=${message.crop ? 'yes' : 'no'}`;
  phase = 'getUserMedia';
  try {
    const region = message.crop !== null;
    // Crop regions at native resolution. For full windows and screens, cap the longer side.
    const mandatory: Record<string, unknown> = { chromeMediaSource: 'desktop', chromeMediaSourceId: message.sourceId, maxFrameRate: BOARD_CLIP_FPS };
    if (region && message.width > 0 && message.height > 0) { mandatory.maxWidth = message.width; mandatory.maxHeight = message.height; }
    else { mandatory.maxWidth = BOARD_CLIP_MAX_SIDE; mandatory.maxHeight = BOARD_CLIP_MAX_SIDE; }
    const constraints = { audio: false, video: { mandatory } };
    stream = await navigator.mediaDevices.getUserMedia(constraints as unknown as MediaStreamConstraints);
    if (aborted) { stream.getTracks().forEach(track => track.stop()); return; }
    phase = 'start';
    const started = await startClip({
      stream,
      ...(message.crop ? { crop: message.crop } : {}),
      onStarted: () => {
        document.body.classList.remove('preparing');
        stopButton.disabled = false;
        paintClock();
        clockTimer = setInterval(paintClock, CLOCK_MS);
        bridge.started();
      },
      // Save the clip so far if a time or byte limit is reached or the track ends.
      onLimit: () => { void end(true); },
    });
    if (aborted) { started.cancel(); return; }
    recording = started;
  } catch (error) {
    if (aborted) return;
    aborted = true;
    stopClock();
    stream?.getTracks().forEach(track => track.stop());
    bridge.fail(failMessage(error), diagnose(error));
  }
}

stopButton.addEventListener('click', () => {
  if (saveFailed) {
    // Retry with the bytes held by the main process. Another failure sends save-failed again.
    stopButton.disabled = true;
    cancelButton.disabled = true;
    bridge.retry();
    return;
  }
  void end(true);
});
cancelButton.addEventListener('click', () => {
  if (saveFailed) {
    stopButton.disabled = true;
    cancelButton.disabled = true;
    bridge.cancel();
    return;
  }
  void end(false);
});

bridge.onMessage(message => {
  if (message.type === 'save-failed') { showSaveFailed(); return; }
  if (message.type === 'saving') { stopButton.disabled = true; cancelButton.disabled = true; return; }
  if (message.type === 'escape') {
    if (saveFailed) { if (!cancelButton.disabled) cancelButton.click(); return; }
    if (!ending) void end(false);
    return;
  }
  // After a save failure, ignore display and menu stop requests so they cannot discard the buffered clip.
  if (saveFailed) return;
  if (message.type === 'start') {
    if (begun) return;
    begun = true;
    void begin(message);
    return;
  }
  // During setup there is nothing to stop. Discard and let the main process close the window.
  if (message.type === 'stop') void end(Boolean(recording));
});
