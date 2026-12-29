/**
 * Remote screen client for remote windows only. Cover the whole window independently of pane splits.
 * - Decode video with WebCodecs VideoDecoder and draw to canvas. Acknowledge each message exactly once whether drawn or discarded.
 *     Drop frames and request a keyframe when decoder backlog exceeds three frames. Release all previous generation data before signaling cleanup complete.
 * - Send screen ID and normalized 0–1 coordinates. Send drag presses after movement exceeds four pixels. Forward scroll values unchanged.
 *     Send Unicode text after local Korean IME composition, using key codes only for shortcuts.
 * - Keyboard capture defaults on and remembers toolbar opt-out. Capture forwards shortcuts to the host. Disabling it restores app Cmd/Ctrl shortcuts. Avoid blocking all keys throughout the session.
 * - Transfer clipboard text only on explicit paste shortcut, paste button or fetch copy button actions.
 */
import type { ScreenInput, ScreenQuality, ScreenState } from '../remote/screen-protocol.js';

import { toast } from './modals.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/work-panels.js';
import { node } from './util.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { } from './view-only.js';
import { MAC_KEYS as GUEST_MAC } from './mac-keys.js';
import { isPaletteKey } from './keybindings.js';
import { REMOTE_SCREEN_CLOSE, REMOTE_SCREEN_FRAME_HEADER, REMOTE_SCREEN_FRAME_KIND } from '../shared/schedule-lists.js';

/** Localization key and arguments accompanying host text. Show the original sentence for older hosts. The main process adds the ScreenState fields. */

interface Pending { ts: number; bytes: number; gen: number; at: number }
interface Down { button: 'left' | 'right' | 'middle'; x: number; y: number; clientX: number; clientY: number; sent: boolean }

const IME_KEYS = new Set(['CapsLock', 'HangulMode', 'Hangul', 'HanjaMode', 'Hanja', 'Lang1', 'Lang2', 'KanaMode', 'Convert', 'NonConvert', 'Process', 'Dead', 'Unidentified']);
const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight']);
const BUTTONS = ['left', 'middle', 'right'] as const;
const GRAB_KEY = 'lair-next.screen.grab';
const readGrab = (): boolean => {
  try { return localStorage.getItem(GRAB_KEY) !== '0'; } catch { return true; }
};
/** Set when this device could not decode video above 1080p from this host. Choosing original quality clears it. */
const LIMIT_KEY = 'lair-next.screen.decodeLimit';
const readLimit = (): boolean => {
  try { return localStorage.getItem(LIMIT_KEY) === '1'; } catch { return false; }
};
const writeLimit = (value: boolean): void => {
  try { if (value) localStorage.setItem(LIMIT_KEY, '1'); else localStorage.removeItem(LIMIT_KEY); } catch { /* Fail and fall back again next time. */ }
};
/** Larger than any 1080p quality or lock screen video (up to 1920×1200). */
const overLimit = (size: { width: number; height: number }): boolean => size.width > 1920 || size.height > 1200;
const qualityLabel = (value: ScreenQuality): string => value === 'original' ? t('workPanels.screen.quality.original') : value;

let root: HTMLElement | null = null;
let port: MessagePort | null = null;
let canvas: HTMLCanvasElement;
let context: CanvasRenderingContext2D | null = null;
let stage: HTMLElement;
let cursor: HTMLElement;
let ime: HTMLTextAreaElement;
let message: HTMLElement;
let bar: { title: HTMLElement; display: HTMLSelectElement; quality: HTMLSelectElement; grab: HTMLButtonElement; zoom: HTMLButtonElement; stats: HTMLElement };

let state: ScreenState | null = null;
let session = 0;
let gen = 0;
let decoder: VideoDecoder | null = null;
let configKey = '';
let waitingKey = true;
let keyRequested = false;
let limited = false;
/** A 1080p limit was sent. Block keyframe requests until the smaller configuration arrives, or the host resends the large video. */
let awaitingSmaller = false;
/** Configured video size, whether that size ever drew, and when it last failed after drawing. */
let configSize = { width: 0, height: 0 };
let configDrew = false;
let largeFailedAt = 0;
/** Block coordinate input after screen changes until drawing a new keyframe. */
let pointerHold = false;
/** Timestamp of the unblocking keyframe. Select only video matching the current monitor and layout. Reselect on generation changes or decoder flushes. */
let holdKeyTs: number | null = null;
/** Host monitor layout and screen captured for the current configuration, or null for older hosts. */
let configView: { layout: number; displayId: string | null } | null = null;
let pending: Pending[] = [];
/** Track chunks acknowledged without decoder output. Clear on any output. A second such chunk indicates a stall. */
let heldAcked = 0;
let frames = 0;
let videoSeenReported = false;
let lastFps = 0;
/** Five-second history of frame count, draw times and longest gap. */
let drawnWindow = 0;
let windowAt = 0;
let lastDrawnAt = 0;
let maxGap = 0;
let video = { width: 0, height: 0 };
let grab = true;
let actual = false;
let down: Down | null = null;
let move: { x: number; y: number } | null = null;
let wheel: { x: number; y: number; dx: number; dy: number } | null = null;
let raf = 0;
let composing = false;
/** Keys whose presses were sent to the host. Send releases too. */
const sentKeys = new Set<string>();
let lastCursor: { displayId: string; x: number; y: number; visible: boolean } | null = null;
let timers: number[] = [];
let pasteId = 0;
let phase: 'connecting' | 'open' | 'closed' = 'connecting';

const send = (value: unknown) => { try { port?.postMessage(value); } catch { /* Port closed. */ } };

/** Frame acknowledgments add ts and drawn. Configuration acknowledgments carry only bytes for compatibility. Set drawn only for the corresponding decoder output. */
function ack(entry: { gen: number; bytes: number; ts?: number }, frame: boolean, drawn = false): void {
  if (!frame) { send({ t: 'ack', gen: entry.gen, bytes: entry.bytes, frame: false }); return; }
  send({ t: 'ack', gen: entry.gen, bytes: entry.bytes, frame: true, ts: entry.ts, drawn });
}

function requestKey(): void {
  if (keyRequested || awaitingSmaller) return;
  keyRequested = true;
  send({ t: 'keyframe' });
}

/** Ask the host for at most 1080p on this connection. Older hosts apply it as a chosen quality. */
function sendLimit(): void {
  awaitingSmaller = true;
  send({ t: 'quality', quality: '1080p', fallback: true });
}

/** Return true after lowering quality. A large size that never drew, or failed twice within a minute, is one this device cannot decode. */
function limitAfterError(): boolean {
  if (limited || !overLimit(configSize)) return false;
  const now = performance.now();
  if (configDrew && !(largeFailedAt && now - largeFailedAt < 60_000)) { largeFailedAt = now; return false; }
  limited = true;
  writeLimit(true);
  send({ t: 'guest-log', text: `remote screen · cannot decode ${configSize.width}×${configSize.height}, limiting to 1080p` });
  toast(t('workPanels.screen.decodeLimited'), 7000);
  sendLimit();
  return true;
}

// ---------------------------------------------------------------------------
// Video
// ---------------------------------------------------------------------------

function newDecoder(): VideoDecoder {
  const next = new VideoDecoder({
    output: frame => {
      const ts = frame.timestamp;
      if (!context || next !== decoder) { frame.close(); return; }
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        video = { width: frame.displayWidth, height: frame.displayHeight };
        layoutCanvas();
      }
      context.drawImage(frame, 0, 0);
      frame.close();
      configDrew = true;
      frames++;
      // Report the first drawn frame once so the web connection card can confirm video in this window. Only the web bridge listens.
      if (!videoSeenReported) { videoSeenReported = true; window.dispatchEvent(new CustomEvent('lair-screen-video-seen')); }
      const drawnAt = performance.now();
      drawnWindow++;
      if (lastDrawnAt > 0) maxGap = Math.max(maxGap, drawnAt - lastDrawnAt);
      lastDrawnAt = drawnAt;
      heldAcked = 0;
      if (pointerHold && holdKeyTs !== null && ts >= holdKeyTs) { pointerHold = false; holdKeyTs = null; }
      // Release the drawn frame and preceding undrawn chunks. Only the entry matching the output timestamp was drawn.
      while (pending.length && pending[0].ts <= ts) {
        const entry = pending.shift()!;
        ack(entry, true, entry.ts === ts);
      }
      if (phase === 'open' && !state?.problem) setMessage(null);
    },
    error: error => {
      console.error(`remote screen decode error · ${error.message}`);
      if (decoder === next) decoder = null;
      configKey = '';
      releasePending();
      holdKeyTs = null;
      waitingKey = true;
      // The browser may reclaim an idle or hidden decoder. That says nothing about this size.
      if (error.name === 'QuotaExceededError' || !limitAfterError()) requestKey();
    },
  });
  return next;
}

function releasePending(): void {
  for (const entry of pending) ack(entry, true, false);
  pending = [];
  heldAcked = 0;
}

function base64Bytes(text: string): Uint8Array {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function onConfig(value: { gen: number; codec: string; description: string | null; width: number; height: number; bytes: number; layout?: number; displayId?: string | null }): void {
  const entry = { gen: value.gen, bytes: value.bytes || 0 };
  if (value.gen !== gen) { ack(entry, false); return; }
  // Video sent before the host applied the limit. Never hand it to the decoder that just failed on this size.
  if (limited && overLimit(value)) { awaitingSmaller = true; ack(entry, false); return; }
  awaitingSmaller = false;
  configView = typeof value.layout === 'number' ? { layout: value.layout, displayId: value.displayId ?? null } : null;
  const key = `${value.codec}|${value.description ?? ''}|${value.width}x${value.height}`;
  if (key !== configKey || !decoder || decoder.state !== 'configured') {
    releasePending();
    if (!decoder || decoder.state === 'closed') decoder = newDecoder();
    try {
      decoder.configure({ codec: value.codec, codedWidth: value.width, codedHeight: value.height, optimizeForLatency: true,
        ...(value.description ? { description: base64Bytes(value.description) } : {}) });
      configKey = key;
      configDrew &&= value.width === configSize.width && value.height === configSize.height;
      configSize = { width: value.width, height: value.height };
    } catch (error) {
      console.error(`remote screen decoder configure failed · ${String(error)}`);
      configKey = '';
      setMessage(t('workPanels.screen.decodeFailed', { codec: value.codec }));
    }
    waitingKey = true;
  }
  ack(entry, false);
}

function onFrame(data: Uint8Array): void {
  if (data.byteLength < REMOTE_SCREEN_FRAME_HEADER) return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const kind = view.getUint8(0), frameGen = view.getUint32(1), ts = view.getFloat64(5);
  const entry: Pending = { ts, bytes: data.byteLength, gen: frameGen, at: performance.now() };
  if (frameGen !== gen) { ack(entry, true, false); return; }
  const key = kind === REMOTE_SCREEN_FRAME_KIND.key;
  if (!decoder || decoder.state !== 'configured' || (waitingKey && !key)) { ack(entry, true, false); if (!key) requestKey(); return; }
  if (decoder.decodeQueueSize > 3) {
    // On decoder overflow, discard and wait for a keyframe.
    ack(entry, true, false);
    waitingKey = true;
    requestKey();
    return;
  }
  try {
    decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data: data.subarray(REMOTE_SCREEN_FRAME_HEADER) }));
    pending.push(entry);
    if (key) waitingKey = false;
    // Unblock only on keyframes matching the current monitor and layout. An old generation keyframe would send new coordinates over the previous screen.
    if (key && pointerHold && holdKeyTs === null && viewMatches()) holdKeyTs = ts;
  } catch (error) {
    console.error(`remote screen decode failed · ${String(error)}`);
    ack(entry, true, false);
    waitingKey = true;
    requestKey();
  }
}

/** Check captured monitor and layout against current state. Assume a match for older hosts without this information. */
function viewMatches(): boolean {
  return !configView || (state !== null && configView.layout === state.layout && configView.displayId === (state.displayId ?? null));
}

/** Release all previous generation chunks before signaling cleanup complete for the new generation. */
function onGeneration(next: number): void {
  gen = next;
  if (decoder && decoder.state === 'configured') { try { decoder.reset(); } catch { /* Closed. */ } }
  releasePending();
  // Discard the previous keyframe reference because new generation timestamps may be smaller.
  holdKeyTs = null;
  configView = null;
  configKey = '';
  waitingKey = true;
  keyRequested = false;
  send({ t: 'flushed', gen: next });
}

function layoutCanvas(): void {
  if (!root || !video.width) return;
  const box = stage.getBoundingClientRect();
  let width: number, height: number;
  if (actual) { width = video.width / devicePixelRatio; height = video.height / devicePixelRatio; }
  else {
    const scale = Math.min(box.width / video.width, box.height / video.height);
    width = Math.max(1, Math.floor(video.width * scale));
    height = Math.max(1, Math.floor(video.height * scale));
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  stage.classList.toggle('lair-screen-actual', actual);
  drawCursor();
}

function drawCursor(): void {
  const value = lastCursor;
  if (!value || !value.visible || !state || value.displayId !== state.displayId || !video.width) { cursor.hidden = true; return; }
  const rect = canvas.getBoundingClientRect(), box = stage.getBoundingClientRect();
  cursor.hidden = false;
  cursor.style.transform = `translate(${Math.round(rect.left - box.left + stage.scrollLeft + value.x * rect.width)}px, ${Math.round(rect.top - box.top + stage.scrollTop + value.y * rect.height)}px)`;
}

// ---------------------------------------------------------------------------
// State and toolbar
// ---------------------------------------------------------------------------

function setMessage(text: string | null, actions: Array<[string, () => void]> = []): void {
  message.hidden = !text;
  message.replaceChildren();
  if (!text) return;
  message.append(node('div', 'lair-screen-message-text', text));
  if (actions.length) {
    const row = node('div', 'lair-screen-message-actions');
    for (const [label, run] of actions) {
      const button = node('button', 'btn btn-ghost', label);
      button.type = 'button';
      button.addEventListener('click', run);
      row.append(button);
    }
    message.append(row);
  }
}

function encoderLabel(value: ScreenState): string {
  if (value.encoder === 'hardware') return `${t('workPanels.screen.encoder.hardware')}${value.encoderName ? `(${value.encoderName})` : ''}`;
  if (value.encoder === 'software') return `${t('workPanels.screen.encoder.software')}${value.encoderName ? `(${value.encoderName})` : ''}`;
  return t('workPanels.screen.encoder.unknown');
}

function renderStats(): void {
  if (!state) { bar.stats.textContent = ''; return; }
  bar.stats.textContent = t('workPanels.screen.stats', { fps: lastFps, encoder: encoderLabel(state) });
}

function applyState(next: ScreenState): void {
  const layoutChanged = state?.layout !== next.layout;
  const displayChanged = state !== null && state.displayId !== next.displayId;
  state = next;
  if (layoutChanged) releaseLocal();
  // After monitor or layout changes the canvas still shows old video. Block presses, drags and scrolling until drawing a new keyframe. Continue sending releases.
  if (layoutChanged || displayChanged) { pointerHold = true; holdKeyTs = null; move = null; wheel = null; }
  bar.display.replaceChildren(...next.displays.map(display => {
    const option = node('option', '', `${wireLocal(display.labelI18n, display.label)}${display.primary ? t('workPanels.screen.primary') : ''} · ${display.bounds.width}×${display.bounds.height}`);
    option.value = display.id;
    return option;
  }));
  bar.display.value = next.displayId ?? '';
  bar.display.disabled = next.displays.length < 2;
  bar.quality.value = next.quality;
  renderStats();
  const problem = next.problem ? wireLocal(next.problemI18n, next.problem) : null;
  const inputProblem = next.inputProblem ? wireLocal(next.inputProblemI18n, next.inputProblem) : null;
  if (problem) setMessage(problem, [[t('workPanels.screen.retry'), () => send({ t: 'select', displayId: next.displayId ?? '' })]]);
  else if (!video.width) setMessage(t('workPanels.screen.waiting'));
  else setMessage(null);
  root?.classList.toggle('lair-screen-no-input', Boolean(next.inputProblem));
  bar.title.title = inputProblem ?? '';
  if (inputProblem) toastOnce(inputProblem);
  drawCursor();
}

let lastToast = '';
function toastOnce(text: string): void { if (text !== lastToast) { lastToast = text; toast(t('workPanels.screen.toast', { text }), 7000); } }

function onPortMessage(value: Record<string, unknown>): void {
  switch (value.t) {
    case 'frame': onFrame(value.data as Uint8Array); return;
    case 'config': onConfig(value as never); return;
    case 'gen': onGeneration(Number(value.gen)); return;
    case 'cursor': lastCursor = value as never; drawCursor(); return;
    case 'hello':
      session = Number(value.session);
      gen = Number(value.gen);
      phase = 'open';
      releasePending();
      holdKeyTs = null;
      configView = null;
      configKey = '';
      waitingKey = true;
      keyRequested = false;
      sentKeys.clear();
      awaitingSmaller = false;
      // Older hosts would replace a chosen 720p with the limit.
      if (limited && (value.state as ScreenState | null)?.quality !== '720p') sendLimit();
      // Reset five-second statistics on every reconnect hello to exclude disconnection time from the next stall.
      drawnWindow = 0;
      windowAt = performance.now();
      lastDrawnAt = 0;
      maxGap = 0;
      if (value.state) applyState(value.state as ScreenState);
      else setMessage(t('workPanels.screen.preparing'));
      return;
    case 'state': applyState(value.state as ScreenState); return;
    case 'open': phase = 'open'; setMessage(t('workPanels.screen.waiting')); return;
    case 'kicked':
      phase = 'closed';
      setMessage(t('workPanels.screen.kicked', { by: String(value.by) }), [[t('workPanels.screen.takeBack'), reconnect], [commonText('common.close'), closeRemoteScreen]]);
      return;
    case 'notice': toast(t('workPanels.screen.toast', { text: wireLocal(value.i18n, String(value.message)) }), 6000); return;
    case 'clipboard-done':
      toast(Number(value.length) >= 0 ? t('workPanels.screen.clipboardGot') : t('workPanels.screen.clipboardFailed'), 3000);
      return;
    case 'paste-done': onPasted(value); return;
    case 'closed': {
      const refused = value.refused as { code?: string; message?: string } | undefined;
      releasePending();
      if (decoder && decoder.state === 'configured') { try { decoder.reset(); } catch { /* Closed. */ } }
      configKey = '';
      if (value.again) { phase = 'connecting'; setMessage(t('workPanels.screen.reattaching')); return; }
      phase = 'closed';
      if (refused?.message) setMessage(refused.message, [[t('workPanels.screen.retry'), reconnect], [commonText('common.close'), closeRemoteScreen]]);
      else if (value.code === REMOTE_SCREEN_CLOSE.ended || value.code === REMOTE_SCREEN_CLOSE.permission) setMessage(t('workPanels.screen.hostEnded'), [[t('workPanels.screen.retry'), reconnect], [commonText('common.close'), closeRemoteScreen]]);
      else if (value.code !== REMOTE_SCREEN_CLOSE.taken) setMessage(t('workPanels.screen.disconnected'), [[t('workPanels.screen.retry'), reconnect], [commonText('common.close'), closeRemoteScreen]]);
      return;
    }
    default:
  }
}

function reconnect(): void {
  phase = 'connecting';
  setMessage(t('workPanels.screen.attaching'));
  send({ t: 'reconnect' });
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function inputReady(): boolean { return Boolean(state && !state.inputProblem && phase === 'open' && video.width); }

/** Allow coordinate input only after drawing the new screen's keyframe to avoid acting on old video. Send releases separately. */
function pointerReady(): boolean { return inputReady() && !pointerHold; }

function sendInput(event: ScreenInput): void {
  if (!state || phase !== 'open') return;
  send({ t: 'input', session, layout: state.layout, displayId: state.displayId ?? '', event });
}

function ratio(event: MouseEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
}

function flushPointer(): void {
  raf = 0;
  if (move) { sendInput({ kind: 'move', ...move }); move = null; }
  if (wheel) { sendInput({ kind: 'wheel', ...wheel }); wheel = null; }
}

function schedulePointer(): void { if (!raf) raf = requestAnimationFrame(flushPointer); }

/** Map modifiers to the host OS, swapping Mac Command and Windows Ctrl. */
function hostCode(code: string): string {
  const hostMac = state?.hostOs === 'darwin';
  if (GUEST_MAC === hostMac) return code;
  const swap: Record<string, string> = { MetaLeft: 'ControlLeft', MetaRight: 'ControlRight', OSLeft: 'ControlLeft', OSRight: 'ControlRight', ControlLeft: 'MetaLeft', ControlRight: 'MetaRight' };
  return swap[code] ?? code;
}

function keyDown(code: string): void { sentKeys.add(code); sendInput({ kind: 'key', code: hostCode(code), down: true }); }
function keyUp(code: string): void { if (!sentKeys.delete(code)) return; sendInput({ kind: 'key', code: hostCode(code), down: false }); }

/** Release all held host inputs when local releases may be missed on blur, capture disablement or monitor changes. */
function releaseLocal(): void {
  if (down?.sent) sendInput({ kind: 'button', x: down.x, y: down.y, button: down.button, down: false });
  down = null;
  sentKeys.clear();
  if (phase === 'open') sendInput({ kind: 'release-all' });
}

function paste(): void {
  if (!inputReady()) return;
  pasteId++;
  send({ t: 'paste', id: pasteId });
}

function onPasted(value: Record<string, unknown>): void {
  if (value.ok !== true) { toast(t('workPanels.screen.pasteFailed', { reason: String(value.message ?? t('workPanels.screen.pasteNotConnected')) }), 5000); return; }
  if (value.empty) { toast(t('workPanels.screen.clipboardEmpty'), 3000); return; }
  // For host paste, send only V if capture already holds the modifier.
  const modifier = state?.hostOs === 'darwin' ? 'MetaLeft' : 'ControlLeft';
  const held = [...sentKeys].some(code => hostCode(code) === modifier);
  if (!held) sendInput({ kind: 'key', code: modifier, down: true });
  sendInput({ kind: 'key', code: 'KeyV', down: true });
  sendInput({ kind: 'key', code: 'KeyV', down: false });
  if (!held) sendInput({ kind: 'key', code: modifier, down: false });
}

function onKey(event: KeyboardEvent): void {
  if (!root) return;
  const isDown = event.type === 'keydown';
  // Send releases for forwarded keys first even outside pane focus to avoid stuck host keys.
  let sent = false;
  if (!isDown && sentKeys.has(event.code)) { keyUp(event.code); sent = true; }
  // Leave events outside the pane alone to avoid intercepting keys for same-window modals.
  if (!(event.target instanceof Node) || !root.contains(event.target)) return;
  // With capture off the app owns the palette shortcut, the only keyboard app command available over the remote screen (keybindings.ts).
  // Block other combinations from downstream handlers. Keep Esc in the remote screen to avoid canceling underlying dictation.
  if (isDown && !grab && isPaletteKey(event) && event.key !== 'Escape') return;
  // Keep pane keys away from global app shortcuts. Toolbar selectors handle their own keys.
  event.stopImmediatePropagation();
  if (!isDown) {
    if (sent) event.preventDefault();
    return;
  }
  if (event.target !== ime || !inputReady()) return;
  // Leave Korean composition keys to the IME and send committed text on compositionend.
  if (event.isComposing || composing || event.keyCode === 229 || IME_KEYS.has(event.key)) return;
  // Send Windows and Linux guest Alt menu shortcuts as keys. Mac Option produces text.
  // Send AltGr characters such as German keyboard @ as text even when Windows sets both ctrlKey and altKey.
  const shortcut = !event.getModifierState('AltGraph') && (event.metaKey || event.ctrlKey || (event.altKey && !GUEST_MAC));
  // For paste shortcuts transfer the local clipboard to the host and paste there.
  if (event.code === 'KeyV' && (GUEST_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey) {
    event.preventDefault();
    if (!event.repeat) paste();
    return;
  }
  if (MODIFIER_CODES.has(event.code)) {
    // With capture off, reserve Command and Ctrl for app shortcuts without forwarding them. Forward Shift and Alt.
    const reserved = /Meta|OS|Control/.test(event.code);
    if (reserved && !grab) return;
    // On Windows and Linux guests the OS takes the Windows key first. Skip standalone presses and send complete combinations below.
    if (!GUEST_MAC && /Meta|OS/.test(event.code)) return;
    event.preventDefault();
    if (!event.repeat && !sentKeys.has(event.code)) keyDown(event.code);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !grab) return;
  // Send single-character keys as Unicode without modifiers because the character already reflects Shift and Mac Option.
  // Send Space as a key for host button activation, scrolling and playback. Send spaces with empty code and Option+Space as text.
  if (!shortcut && [...event.key].length === 1 && !(event.key === ' ' && event.code === 'Space')) {
    event.preventDefault();
    sendInput({ kind: 'text', text: event.key });
    return;
  }
  event.preventDefault();
  // Never repeat Windows key combinations. Meta presses and releases would accumulate and repeats of earlier keys must never go out without Meta.
  const winCombo = !GUEST_MAC && event.metaKey;
  if (winCombo && event.repeat) return;
  if (event.repeat && sentKeys.has(event.code)) { sendInput({ kind: 'key', code: hostCode(event.code), down: true }); return; }
  // Mac suppresses other keyup events while Command is held. Release immediately to avoid stuck host keys, as in noVNC and Guacamole.
  // Complete Windows key combinations atomically on Windows and Linux guests because unreliable OS release timing could leave the host key held.
  if (winCombo) keyDown('MetaLeft');
  keyDown(event.code);
  if (event.metaKey) keyUp(event.code);
  if (winCombo) keyUp('MetaLeft');
}

function listen(target: EventTarget, type: string, handler: (event: Event) => void, options?: boolean | AddEventListenerOptions): void {
  target.addEventListener(type, handler, options);
  cleanups.push(() => target.removeEventListener(type, handler, options));
}

function wireInput(): void {
  listen(window, 'keydown', event => onKey(event as KeyboardEvent), true);
  listen(window, 'keyup', event => onKey(event as KeyboardEvent), true);
  // Refocus input on clicks in the video area or empty toolbar space. Leave selectable title and statistics targets alone.
  const refocus = (event: Event) => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    ime.focus({ preventScroll: true });
  };
  listen(stage, 'mousedown', refocus);
  if (bar.title.parentElement) listen(bar.title.parentElement, 'mousedown', refocus);
  // Show the input only during composition (CSS lair-screen-composing).
  listen(ime, 'compositionstart', () => { composing = true; root?.classList.add('lair-screen-composing'); });
  listen(ime, 'compositionend', event => {
    composing = false;
    root?.classList.remove('lair-screen-composing');
    const data = (event as CompositionEvent).data;
    if (data && inputReady()) sendInput({ kind: 'text', text: data });
    ime.value = '';
  });
  listen(ime, 'input', () => {
    if (composing) return;
    if (ime.value && inputReady()) sendInput({ kind: 'text', text: ime.value });
    ime.value = '';
  });
  listen(canvas, 'pointerdown', raw => {
    const event = raw as PointerEvent;
    event.preventDefault();
    // Commit composition first so text precedes clicks or drags.
    if (composing) ime.blur();
    ime.focus({ preventScroll: true });
    if (!pointerReady() || down) return;
    const button = BUTTONS[event.button];
    if (!button) return;
    canvas.setPointerCapture(event.pointerId);
    down = { button, ...ratio(event), clientX: event.clientX, clientY: event.clientY, sent: false };
  });
  listen(canvas, 'pointermove', raw => {
    const event = raw as PointerEvent;
    if (!pointerReady()) return;
    const point = ratio(event);
    if (down && !down.sent && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 4) {
      // Send a drag press only after moving beyond the pixel threshold.
      down.sent = true;
      sendInput({ kind: 'button', x: down.x, y: down.y, button: down.button, down: true });
    }
    // Retain the last drag coordinates so releaseLocal drops there on window blur.
    if (down?.sent) { down.x = point.x; down.y = point.y; }
    move = point;
    schedulePointer();
  });
  listen(canvas, 'pointerup', raw => {
    const event = raw as PointerEvent;
    const current = down;
    if (!current || BUTTONS[event.button] !== current.button) return;
    down = null;
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    if (!inputReady()) return;
    if (move) flushPointer();
    const point = ratio(event);
    if (current.sent) sendInput({ kind: 'button', ...point, button: current.button, down: false });
    else if (!pointerHold) sendInput({ kind: 'click', x: current.x, y: current.y, button: current.button, count: Math.min(3, Math.max(1, event.detail || 1)) });
  });
  listen(canvas, 'contextmenu', event => event.preventDefault());
  listen(canvas, 'auxclick', event => event.preventDefault());
  listen(stage, 'wheel', raw => {
    const event = raw as WheelEvent;
    if (!pointerReady()) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.getBoundingClientRect().height : 1;
    const point = ratio(event);
    wheel = { ...point, dx: (wheel?.dx ?? 0) + event.deltaX * unit, dy: (wheel?.dy ?? 0) + event.deltaY * unit };
    schedulePointer();
  }, { passive: false });
  // Release all pressed host inputs whenever local releases might be missed.
  listen(window, 'blur', () => releaseLocal());
  listen(document, 'visibilitychange', () => { if (document.hidden) releaseLocal(); });
  listen(window, 'resize', () => layoutCanvas());
  listen(document, 'fullscreenchange', () => requestAnimationFrame(layoutCanvas));
}

// ---------------------------------------------------------------------------
// Opening and closing
// ---------------------------------------------------------------------------

let cleanups: Array<() => void> = [];

function toolButton(label: string, title: string, run: () => void): HTMLButtonElement {
  const button = node('button', 'btn btn-ghost lair-screen-tool', label);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.addEventListener('click', run);
  return button;
}

function renderGrab(): void {
  bar.grab.textContent = grab ? t('workPanels.screen.grabOn') : t('workPanels.screen.grabOff');
  bar.grab.setAttribute('aria-pressed', String(grab));
  root?.classList.toggle('lair-screen-grab', grab);
}

function build(hostName: string): HTMLElement {
  const element = node('div', 'lair-screen');
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', t('workPanels.screen.title', { host: hostName }));
  const toolbar = node('div', 'lair-screen-bar');
  const title = node('div', 'lair-screen-title', t('workPanels.screen.title', { host: hostName }));
  const display = node('select', 'lair-input lair-screen-select');
  display.setAttribute('aria-label', t('workPanels.screen.displayAria'));
  display.addEventListener('change', () => { releaseLocal(); send({ t: 'select', displayId: display.value }); ime.focus({ preventScroll: true }); });
  const quality = node('select', 'lair-input lair-screen-select');
  quality.setAttribute('aria-label', t('workPanels.screen.qualityAria'));
  for (const value of ['original', '1080p', '720p'] as const) {
    const option = node('option', '', qualityLabel(value));
    option.value = value;
    quality.append(option);
  }
  quality.addEventListener('change', () => {
    // Choosing original tries full size again and forgets an earlier decode failure.
    if (quality.value === 'original') { limited = false; awaitingSmaller = false; largeFailedAt = 0; writeLimit(false); }
    send({ t: 'quality', quality: quality.value });
    ime.focus({ preventScroll: true });
  });
  const pasteButton = toolButton(t('workPanels.screen.paste'), t('workPanels.screen.pasteTitle'), () => { paste(); ime.focus({ preventScroll: true }); });
  const copyButton = toolButton(t('workPanels.screen.copyGet'), t('workPanels.screen.copyGetTitle'), () => { send({ t: 'clipboard-get' }); ime.focus({ preventScroll: true }); });
  const grabButton = toolButton('', t('workPanels.screen.grabTitle'), () => {
    grab = !grab;
    try { localStorage.setItem(GRAB_KEY, grab ? '1' : '0'); } catch { /* Default to enabled next time if saving fails. */ }
    if (!grab) releaseLocal();
    renderGrab();
    ime.focus({ preventScroll: true });
  });
  const zoom = toolButton(t('workPanels.screen.actualSize'), t('workPanels.screen.zoomTitle'), () => {
    actual = !actual;
    zoom.textContent = actual ? t('workPanels.screen.fit') : t('workPanels.screen.actualSize');
    layoutCanvas();
    ime.focus({ preventScroll: true });
  });
  const full = toolButton(t('workPanels.screen.fullscreen'), t('workPanels.screen.fullscreen'), () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void element.requestFullscreen().catch(() => undefined);
    ime.focus({ preventScroll: true });
  });
  // Close the screen view and return to remote chat while staying connected. Keep this control on the bar even when expanded to fill the window.
  const close = toolButton(t('workPanels.screen.back'), t('workPanels.screen.backTitle'), () => closeRemoteScreen());
  close.classList.add('lair-screen-back');
  const stats = node('div', 'lair-screen-stats');
  toolbar.append(title, display, quality, pasteButton, copyButton, grabButton, zoom, full, stats, close);
  const stageElement = node('div', 'lair-screen-stage');
  const canvasElement = node('canvas', 'lair-screen-canvas');
  const cursorElement = node('div', 'lair-screen-cursor');
  cursorElement.hidden = true;
  const imeElement = node('textarea', 'lair-screen-ime');
  imeElement.setAttribute('aria-label', t('workPanels.screen.imeAria'));
  imeElement.autocomplete = 'off';
  imeElement.spellcheck = false;
  const messageElement = node('div', 'lair-screen-message');
  stageElement.append(canvasElement, cursorElement, imeElement, messageElement);
  element.append(toolbar, stageElement);
  canvas = canvasElement;
  context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  stage = stageElement;
  cursor = cursorElement;
  ime = imeElement;
  message = messageElement;
  bar = { title, display, quality, grab: grabButton, zoom, stats };
  return element;
}

/** Open the remote screen only in remote windows. Bring it forward if already open. */
export function openRemoteScreen(hostName: string): void {

  if (window.lair.remote.mode !== 'remote') return;
  if (root) { ime.focus({ preventScroll: true }); return; }
  root = build(hostName);
  document.body.append(root);
  for (const run of openedHooks) { try { run(); } catch { /* Let other hooks run. */ } }
  state = null;
  session = 0;
  gen = 0;
  video = { width: 0, height: 0 };
  phase = 'connecting';
  pointerHold = false;
  holdKeyTs = null;
  grab = readGrab();
  limited = readLimit();
  awaitingSmaller = false;
  configDrew = false;
  largeFailedAt = 0;
  actual = false;
  drawnWindow = 0;
  windowAt = performance.now();
  lastDrawnAt = 0;
  maxGap = 0;
  renderGrab();
  setMessage(t('workPanels.screen.attaching'));
  decoder = newDecoder();
  wireInput();
  const onMessage = (event: MessageEvent) => {
    if (event.source !== window || event.data !== 'lair-screen-port' || !event.ports[0] || !root) return;
    port?.close();
    port = event.ports[0];
    port.onmessage = item => onPortMessage(item.data as Record<string, unknown>);
    port.start();
  };
  window.addEventListener('message', onMessage);
  cleanups.push(() => window.removeEventListener('message', onMessage));
  // If the web bridge reports host rejection, close the screen shell to avoid lingering in connecting state. The bridge reports the reason.
  const onRefused = () => { setTimeout(closeRemoteScreen, 0); };
  window.addEventListener('lair-screen-refused', onRefused);
  cleanups.push(() => window.removeEventListener('lair-screen-refused', onRefused));
  const closeWebScreen = window.lair.remote.screen();
  if (closeWebScreen) cleanups.push(closeWebScreen);
  let statsAt = performance.now();
  timers.push(window.setInterval(() => {
    // Divide by actual elapsed time because obscured window timers can slow to once per minute.
    const now0 = performance.now();
    lastFps = Math.round(frames / Math.max(1, (now0 - statsAt) / 1000));
    statsAt = now0;
    frames = 0;
    renderStats();
    if (windowAt > 0 && now0 - windowAt >= 5000) {
      const seconds = (now0 - windowAt) / 1000;
      const fps = Math.round(drawnWindow / seconds * 10) / 10;
      const ongoing = lastDrawnAt > 0 ? now0 - lastDrawnAt : now0 - windowAt;
      const stall = Math.round(Math.max(maxGap, ongoing));
      send({ t: 'guest-log', text: `remote screen · drawn ${fps} fps stall ${stall}ms` });
      drawnWindow = 0;
      maxGap = 0;
      windowAt = now0;
    }
    // For chunks without output for over two seconds, acknowledge a lone frame because decoding may require the next frame and the remote endpoint may stall
    // waiting for acknowledgment. Treat multiple chunks, a remaining queue or another pending chunk after acknowledgment without output as a stall. Flush the decoder
    // and request configuration and a keyframe again. Repeated acknowledgments without output could grow decoder holdings beyond the acknowledgment limit.
    const now = performance.now();
    if (pending.length && now - pending[0].at > 2000) {
      if (pending.length > 1 || (decoder?.decodeQueueSize ?? 0) > 0 || heldAcked > 0) {
        if (decoder && decoder.state === 'configured') { try { decoder.reset(); } catch { /* Already closed. */ } }
        configKey = '';
        releasePending();
        holdKeyTs = null;
        waitingKey = true;
        requestKey();
      } else { ack(pending.shift()!, true, false); heldAcked++; }
    }
  }, 1000));
  ime.focus({ preventScroll: true });
}

export function closeRemoteScreen(): void {
  if (!root) return;
  releaseLocal();
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  for (const timer of timers) clearInterval(timer);
  timers = [];
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  releasePending();
  port?.close();
  port = null;
  if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch { /* Already closed. */ } }
  decoder = null;
  configKey = '';
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  root.remove();
  root = null;
  state = null;
  lastCursor = null;
  for (const run of closedHooks) { try { run(); } catch { /* Let other hooks run. */ } }
}

export function remoteScreenOpen(): boolean { return root !== null; }

/**
 * Check for keys inside a remote screen with capture enabled. Even Cmd/Ctrl combinations belong to the host and bypass app shortcuts.
 * Window-level handlers such as Cmd+K registered at startup run before the remote screen handler and use this check to yield.
 */
export function screenTakesKey(event: KeyboardEvent): boolean {
  return Boolean(root && grab && event.target instanceof Node && root.contains(event.target));
}

/** After closing the remote screen, evaluate read state for revealed chats and unblock underlying views. */
const closedHooks: Array<() => void> = [];
export function onRemoteScreenClosed(run: () => void): void { closedHooks.push(run); }
/** After opening the remote screen, block underlying chats and settings. */
const openedHooks: Array<() => void> = [];
export function onRemoteScreenOpened(run: () => void): void { openedHooks.push(run); }
