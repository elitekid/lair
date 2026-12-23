// Web-only capture board recording uses browser screen sharing (getDisplayMedia) and uploads to the host board.
// The local desktop uses the OS recording bar instead. The row below the panel header appears during recording and its timer ticks once per second.
// Clean up the timer, row and stream on completion. Report results only via board panel callbacks without importing app state from state.ts.
import { BOARD_CLIP_FPS, BOARD_CLIP_MAX_MS, BOARD_CLIP_MAX_SIDE } from '../shared/board-video.js';
import type { BoardCard } from '../shared/contracts.js';
import { t } from '../shared/i18n/board.js';
import { canRecordClip, clipBundle, startClip, type ClipRecording } from './clip-recorder.js';
import { formatClipTime } from './board-video.js';
import { toast } from './modals.js';
import { messageOf, node } from './util.js';

export interface WebRecordHost {
  /** Upload to this board even if the user switches boards while recording. */
  boardId: string;
  /** Prepend the recording row here in the panel body. */
  mount: HTMLElement;
  /** After card creation, the caller refreshes the view and handles notifications. */
  onAdded(card: BoardCard): void;
}

interface Session {
  recording: ClipRecording;
  stream: MediaStream;
  bar: HTMLElement;
  timer: number;
  startedAt: number;
  /** Elapsed time field with a separate fixed limit label. */
  label: HTMLElement;
  host: WebRecordHost;
  finishing: boolean;
  /** Keep the payload across upload attempts for retries. Clear on success, discard or release. */
  bundle: Blob | null;
  /** The row shows a save failure after upload fails. Retain the payload until save succeeds or the user discards it. */
  failed: boolean;
  /** Closing the panel detached the row from the DOM. resumeWebRecording reattaches it when the board panel reopens. */
  closing: boolean;
  /** Retrying a failed save. */
  retrying: boolean;
}

let session: Session | null = null;
/** The getDisplayMedia picker is open or the recorder is being created. */
let starting = false;
/** Flag panel closure during setup so the recording can be discarded after the await. */
let abortStart = false;

/** Whether this browser can show the video capture option. */
export function webRecordingAvailable(): boolean {
  return typeof window.lair.boardAddClip === 'function' && canRecordClip() && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

/** Whether recording is active or starting. A failed save leaves only a row with no recording to stop. */
export function webRecordingStatus(): number | null {
  if (!session) return starting ? 0 : null;
  return session.failed || session.finishing ? 0 : session.startedAt;
}

export function webRecordingActive(): boolean {
  return (session !== null && !session.failed) || starting;
}

/** On board panel open or reopen, mark it open and prepend any remaining failed-save row to the new mount point. */
export function resumeWebRecording(mount: HTMLElement): void {
  const s = session;
  if (!s) return;
  // Mark the panel open even if reopened during saving so the row remains if saving fails later.
  s.closing = false;
  s.host.mount = mount;
  if (s.failed && s.bar.parentElement !== mount) mount.prepend(s.bar);
}

function paint(s: Session) {
  const elapsed = Math.min(BOARD_CLIP_MAX_MS, Math.max(0, performance.now() - s.startedAt));
  s.label.textContent = formatClipTime(elapsed);
}

function release(s: Session) {
  window.clearInterval(s.timer);
  s.bar.remove();
  for (const track of s.stream.getTracks()) track.stop();
  s.bundle = null;
  if (session === s) session = null;
}

/** On upload failure, retain the payload and show the failure on the row. If already closed, detach the row until the panel reopens. */
function keepFailed(s: Session, bundle: Blob) {
  s.bundle = bundle;
  s.failed = true;
  for (const track of s.stream.getTracks()) track.stop();
  const dot = node('span', 'bd-rec-dot');
  dot.setAttribute('aria-hidden', 'true');
  const note = node('span', 'bd-rec-note', t('board.record.saveFailed'));
  const actions = node('span', 'bd-rec-actions');
  const retry = node('button', 'btn btn-sm btn-ghost', t('board.record.retry'));
  retry.type = 'button';
  const discard = node('button', 'btn btn-sm btn-ghost', t('board.record.discard'));
  discard.type = 'button';
  actions.append(retry, discard);
  s.bar.replaceChildren(dot, note, actions);
  retry.addEventListener('click', () => { void retrySave(s, retry, discard); });
  discard.addEventListener('click', () => { release(s); });
  if (s.closing) {
    s.bar.remove();
    toast(t('board.record.keptOnClose'), 6000);
  }
}

/** Retry a failed save by repeating only the upload with the same payload. */
async function retrySave(s: Session, retry: HTMLButtonElement, discard: HTMLButtonElement) {
  const bundle = s.bundle;
  if (!bundle || s.retrying) return;
  s.retrying = true;
  retry.disabled = true;
  discard.disabled = true;
  try {
    const card = await window.lair.boardAddClip!(s.host.boardId, bundle);
    release(s);
    s.host.onAdded(card);
  } catch {
    // Keep the payload on failure. Closing the panel only detaches the row so users can retry after reopening.
    s.retrying = false;
    if (session !== s) return;
    retry.disabled = false;
    discard.disabled = false;
  }
}

async function finish(s: Session, save: boolean) {
  if (s.finishing) return;
  s.finishing = true;
  window.clearInterval(s.timer);
  // Disable row buttons during saving to prevent repeated clicks.
  for (const button of Array.from(s.bar.querySelectorAll('button'))) button.disabled = true;
  let kept = false;
  try {
    if (!save) { s.recording.cancel(); return; }
    const result = await s.recording.stop();
    if (!result) { toast(t('board.toast.tooShort'), 4000); return; }
    const bundle = await clipBundle(result, 'screen');
    try {
      const card = await window.lair.boardAddClip!(s.host.boardId, bundle);
      s.host.onAdded(card);
    } catch {
      // Keep the recording after upload failure so the same payload can be retried.
      kept = true;
      keepFailed(s, bundle);
    }
  } catch (reason) {
    const message = reason instanceof Error && reason.message === 'clip-too-large' ? t('board.error.clipTooLarge') : t('board.error.capture', { reason: messageOf(reason) });
    toast(message, 5000);
  } finally {
    if (!kept) release(s);
  }
}

function buildBar(): { bar: HTMLElement; label: HTMLElement; stop: HTMLButtonElement; cancel: HTMLButtonElement } {
  const bar = node('div', 'bd-rec');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', t('board.record.aria'));
  const dot = node('span', 'bd-rec-dot');
  dot.setAttribute('aria-hidden', 'true');
  const name = node('span', 'bd-rec-name', t('board.record.label'));
  const label = node('span', 'bd-rec-elapsed', '0:00');
  const time = node('span', 'bd-rec-time');
  time.append(label, node('span', 'bd-rec-max', t('board.record.max', { time: formatClipTime(BOARD_CLIP_MAX_MS) })));
  const actions = node('span', 'bd-rec-actions');
  const stop = node('button', 'btn btn-sm btn-ghost', t('board.record.stop'));
  stop.type = 'button';
  const cancel = node('button', 'btn btn-sm btn-ghost', t('board.record.cancel'));
  cancel.type = 'button';
  actions.append(stop, cancel);
  bar.append(dot, name, time, actions);
  return { bar, label, stop, cancel };
}

/**
 * Select a shared screen and start recording. Must run immediately on user activation in the same click handler.
 * 'started' shows the row until its stop button, the ten-minute limit or sharing ends recording. 'busy' means already recording and 'cancelled' means the user declined or dismissed the picker.
 */
export async function startWebRecording(host: WebRecordHost): Promise<'started' | 'busy' | 'cancelled' | 'failed'> {
  if (session || starting) return 'busy';
  starting = true;
  abortStart = false;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: BOARD_CLIP_MAX_SIDE }, height: { max: BOARD_CLIP_MAX_SIDE }, frameRate: BOARD_CLIP_FPS },
      audio: false,
    });
  } catch (reason) {
    starting = false;
    // Exit silently on permission denial or picker dismissal.
    if (reason instanceof DOMException && (reason.name === 'NotAllowedError' || reason.name === 'AbortError')) return 'cancelled';
    toast(t('board.error.capture', { reason: messageOf(reason) }), 5000);
    return 'failed';
  }
  // Discard a late stream if the panel closed during selection.
  if (abortStart) {
    for (const track of stream.getTracks()) track.stop();
    starting = false;
    return 'cancelled';
  }
  const parts = buildBar();
  const holder: { s: Session | null } = { s: null };
  let early = false;
  try {
    const recording = await startClip({
      stream,
      onStarted: () => { if (holder.s) holder.s.startedAt = performance.now(); },
      // Save footage captured so far if recording stops automatically at the time or size limit or when sharing ends.
      onLimit: () => { if (holder.s) void finish(holder.s, true); else early = true; },
    });
    // Cancel without creating a row if the panel closed during recorder creation.
    if (abortStart) {
      recording.cancel();
      for (const track of stream.getTracks()) track.stop();
      return 'cancelled';
    }
    const s: Session = { recording, stream, bar: parts.bar, timer: 0, startedAt: performance.now(), label: parts.label, host, finishing: false, bundle: null, failed: false, closing: false, retrying: false };
    holder.s = s;
    session = s;
    parts.stop.addEventListener('click', () => { void finish(s, true); });
    parts.cancel.addEventListener('click', () => { void finish(s, false); });
    s.timer = window.setInterval(() => paint(s), 1000);
    host.mount.prepend(parts.bar);
    // Route sharing termination (track end) through the same idempotent stop function.
    stream.getVideoTracks()[0]?.addEventListener('ended', () => { void finish(s, true); }, { once: true });
    if (early) void finish(s, true);
    return 'started';
  } catch (reason) {
    for (const track of stream.getTracks()) track.stop();
    toast(t('board.error.capture', { reason: messageOf(reason) }), 5000);
    return 'failed';
  } finally {
    starting = false;
  }
}

/** On panel close (panelClosing true) or a panel stop command (false), stop active recording and save footage captured so far. */
export function stopWebRecording(panelClosing = true): void {
  const s = session;
  if (!s) {
    if (starting) abortStart = true;
    return;
  }
  // Keep the row visible even on save failure if recording stopped with the panel open.
  s.closing = panelClosing;
  if (!s.failed) { void finish(s, true); return; }
  if (!panelClosing) return;
  // If the panel closes after save failure, detach only the row. Retain payload and session until save succeeds or the user discards them.
  // An ongoing retry follows the same path, releasing on success and leaving the row detached on failure.
  s.bar.remove();
  toast(t('board.record.keptOnClose'), 6000);
}
