// Capture board video cards support inline and expanded playback.
// Read video only on Play or expansion. Set video.src to the lair-board URL for range streaming before download completes. Play one card at a time.
// On close, clear src, call load and remove the element to abort requests. Only Save uses fetch then Blob. No subscriptions or timers while closed. Progress uses only timeupdate, never rAF.
import { t } from '../shared/i18n/board.js';
import { t as commonText } from '../shared/i18n/common.js';
import type { BoardCard } from '../shared/contracts.js';
import type { BoardFileVariant } from '../shared/board-video.js';
import { toast } from './modals.js';
import { icon } from './icon-render.js';
import { node, messageOf } from './util.js';
import { coverWindowButtons } from './window-cover.js';

/** Maximum wait for an infinite WebM duration to resolve before displaying stored durationMs. */
const DURATION_PROBE_MS = 1500;
/** Use icon() on each render to honor the icon pack. */
const GLYPH = {
  play: (): string => icon('play', 18),
  pause: (): string => icon('pause', 18),
  download: (): string => icon('download-simple', 18),
  badge: (): string => icon('play', 10),
};

/** Format as 0:12. Negative values and NaN give 0:00. */
export function formatClipTime(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function variantOf(card: BoardCard): BoardFileVariant {
  return card.clip?.mime === 'video/mp4' ? 'clip-mp4' : 'clip-webm';
}

/** Only Save downloads the entire file. Playback sets video.src directly. */
async function fetchClip(card: BoardCard, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(window.lair.boardImageUrl(card.id, card.version, variantOf(card)), { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

/** Wait for metadata. Return false on error or cancellation. */
function waitMetadata(video: HTMLVideoElement, signal: AbortSignal): Promise<boolean> {
  if (video.readyState >= 1) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = (ok: boolean) => {
      video.removeEventListener('loadedmetadata', onOk);
      video.removeEventListener('error', onFail);
      signal.removeEventListener('abort', onFail);
      resolve(ok);
    };
    const onOk = () => done(true);
    const onFail = () => done(false);
    video.addEventListener('loadedmetadata', onOk);
    video.addEventListener('error', onFail);
    signal.addEventListener('abort', onFail);
  });
}

/**
 * Duration in ms. Older WebM files report Infinity, unlike new indexed recordings with duration. Seek past the end, wait for durationchange,
 * then rewind. Fall back to the stored duration after 1.5 seconds.
 */
function settleDuration(video: HTMLVideoElement, fallbackMs: number, signal: AbortSignal): Promise<number> {
  const known = () => Number.isFinite(video.duration) && video.duration > 0;
  if (known()) return Promise.resolve(video.duration * 1000);
  return new Promise(resolve => {
    let timer = 0;
    const done = (ms: number) => {
      window.clearTimeout(timer);
      video.removeEventListener('durationchange', onChange);
      signal.removeEventListener('abort', onAbort);
      try { video.currentTime = 0; } catch { /* Element already cleared */ }
      resolve(ms);
    };
    const onChange = () => { if (known()) done(video.duration * 1000); };
    const onAbort = () => done(fallbackMs);
    video.addEventListener('durationchange', onChange);
    signal.addEventListener('abort', onAbort);
    timer = window.setTimeout(() => done(fallbackMs), DURATION_PROBE_MS);
    try { video.currentTime = 1e9; } catch { done(fallbackMs); }
  });
}

/** Stop playback, clear src, call load() to abort requests, then remove the element. This order is required to cancel direct URL requests. */
function releaseVideo(video: HTMLVideoElement) {
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.remove();
}

// ---- Card components ----

/** Play overlay and duration badge, attached once by board-panel when creating the card. */
export function clipChrome(card: BoardCard): HTMLElement[] {
  const play = node('button', 'bd-clip-play');
  play.type = 'button';
  play.title = t('board.video.play');
  play.setAttribute('aria-label', t('board.video.play'));
  play.innerHTML = `<span class="bd-clip-glyph-play">${GLYPH.play()}</span><span class="bd-clip-glyph-pause">${GLYPH.pause()}</span>`;
  const badge = node('span', 'bd-clip-badge');
  badge.innerHTML = GLYPH.badge();
  badge.append(node('span', '', formatClipTime(card.clip?.durationMs ?? 0)));
  return [play, badge];
}

function paintPlayButton(host: HTMLElement, playing: boolean) {
  host.classList.toggle('is-clip-playing', playing);
  const play = host.querySelector<HTMLElement>('.bd-clip-play');
  if (!play) return;
  const label = playing ? t('board.video.pause') : t('board.video.play');
  play.title = label;
  play.setAttribute('aria-label', label);
}

// ---- Inline playback ----

interface Inline {
  card: BoardCard;
  host: HTMLElement;
  abort: AbortController;
  video: HTMLVideoElement | null;
  /** True after metadata arrives and the loading indicator disappears. Pressing again before then cancels. */
  ready: boolean;
  fill: HTMLElement | null;
  bar: HTMLElement | null;
  durationMs: number;
}

let inline: Inline | null = null;

/** Stop inline playback, abort requests and remove elements. If given, cardId must match. */
export function stopInlineClip(cardId?: string) {
  const current = inline;
  if (!current || (cardId !== undefined && current.card.id !== cardId)) return;
  inline = null;
  current.abort.abort();
  if (current.video) releaseVideo(current.video);
  current.bar?.remove();
  current.host.classList.remove('is-clip-loading');
  paintPlayButton(current.host, false);
}

/** Play loads and starts, pauses or resumes as appropriate. Close any other playing card first. */
export function toggleInlineClip(card: BoardCard, host: HTMLElement) {
  if (!card.clip) return;
  const current = inline;
  if (current && current.card.id === card.id) {
    const video = current.video;
    // Press again while loading, before metadata arrives, to cancel.
    if (!video || !current.ready) { stopInlineClip(); return; }
    if (video.paused) void video.play().catch(() => failInline(current)); else video.pause();
    return;
  }
  stopInlineClip();
  void startInline(card, host);
}

function failInline(current: Inline) {
  if (inline !== current) return;
  stopInlineClip();
  toast(t('board.video.failed'), 4000);
}

async function startInline(card: BoardCard, host: HTMLElement) {
  const current: Inline = { card, host, abort: new AbortController(), video: null, ready: false, fill: null, bar: null, durationMs: card.clip?.durationMs ?? 0 };
  inline = current;
  const { signal } = current.abort;
  host.classList.add('is-clip-loading');
  try {
    const video = node('video', 'bd-clip-video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('aria-label', t('board.card.video'));
    video.src = window.lair.boardImageUrl(card.id, card.version, variantOf(card));
    current.video = video;
    // Place above the poster and below Play.
    host.querySelector('.bd-clip-play')?.before(video);
    if (!await waitMetadata(video, signal)) { if (inline === current) failInline(current); return; }
    current.durationMs = await settleDuration(video, current.durationMs, signal);
    if (inline !== current) return;
    const bar = node('div', 'bd-clip-progress');
    const fill = node('span', 'bd-clip-progress-fill');
    bar.append(fill);
    host.append(bar);
    current.bar = bar;
    current.fill = fill;
    const paint = () => { fill.style.transform = `scaleX(${current.durationMs > 0 ? Math.min(1, video.currentTime * 1000 / current.durationMs) : 0})`; };
    video.addEventListener('timeupdate', paint, { signal });
    video.addEventListener('play', () => paintPlayButton(host, true), { signal });
    video.addEventListener('pause', () => paintPlayButton(host, false), { signal });
    video.addEventListener('ended', () => { video.pause(); video.currentTime = 0; fill.style.transform = 'scaleX(0)'; paintPlayButton(host, false); }, { signal });
    video.addEventListener('error', () => failInline(current), { signal });
    host.classList.remove('is-clip-loading');
    current.ready = true;
    await video.play();
  } catch (reason) {
    if (signal.aborted || inline !== current) return;
    stopInlineClip();
    toast(`${t('board.video.failed')} ${messageOf(reason)}`.trim(), 4000);
  }
}

// ---- Save ----

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Download as lair-clip-<date>.webm (.mp4 for MP4) by clicking a download link as for images. */
export async function saveClip(card: BoardCard): Promise<void> {
  const abort = new AbortController();
  try {
    const blob = await fetchClip(card, abort.signal);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `lair-clip-${stamp()}.${card.clip?.mime === 'video/mp4' ? 'mp4' : 'webm'}`;
    document.body.append(link);
    link.click();
    link.remove();
    // Revoke after the download starts reading this URL.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch (reason) {
    toast(`${t('board.video.failed')} ${messageOf(reason)}`.trim(), 4000);
  }
}

// ---- Expanded view ----

interface Viewer {
  card: BoardCard;
  root: HTMLElement;
  opener: HTMLElement;
  abort: AbortController;
  video: HTMLVideoElement | null;
  /** Call on close to restore native window controls. */
  uncover: () => void;
}

let viewer: Viewer | null = null;

/** Close the expanded view only for a matching cardId if supplied. Restore focus to the opener. */
export function closeClipViewer(cardId?: string) {
  const v = viewer;
  if (!v || (cardId !== undefined && v.card.id !== cardId)) return;
  viewer = null;
  v.uncover();
  v.abort.abort();
  if (v.video) releaseVideo(v.video);
  v.root.remove();
  if (v.opener.isConnected) { try { v.opener.focus({ preventScroll: true }); } catch { /* Document closed */ } }
}

export function clipViewerOpen(): boolean {
  return viewer !== null;
}

function glyphButton(className: string, label: string, glyph: string): HTMLButtonElement {
  const button = node('button', className);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = glyph;
  return button;
}

/** Dark overlay with title, Save and Close above, video centered, playback controls, progress and time below. Load and play on open. */
export function openClipViewer(card: BoardCard, opener: HTMLElement) {
  if (!card.clip) return;
  stopInlineClip();
  // Acquire before closing the previous overlay so the hide count never reaches zero during a switch.
  const uncover = coverWindowButtons();
  closeClipViewer();
  const abort = new AbortController();
  const { signal } = abort;
  const root = node('div', 'lightbox bd-clip-viewer');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', t('board.video.viewer'));

  const head = node('div', 'bd-clip-viewer-head');
  const save = glyphButton('bd-clip-viewer-btn', t('board.video.save'), GLYPH.download());
  const close = node('button', 'bd-clip-viewer-btn bd-clip-viewer-close');
  close.innerHTML = icon('x', 18);
  close.type = 'button';
  close.title = commonText('common.close');
  close.setAttribute('aria-label', commonText('common.close'));
  head.append(node('strong', 'bd-clip-viewer-title', t('board.card.video')), save, close);

  const stage = node('div', 'bd-clip-viewer-stage');
  const status = node('div', 'bd-clip-viewer-status', t('board.video.loading'));
  status.setAttribute('role', 'status');
  stage.append(status);

  const foot = node('div', 'bd-clip-viewer-foot');
  foot.setAttribute('role', 'toolbar');
  const toggle = glyphButton('bd-clip-viewer-btn', t('board.video.play'), GLYPH.play());
  toggle.disabled = true;
  const track = node('div', 'bd-clip-viewer-track');
  track.setAttribute('role', 'slider');
  track.setAttribute('aria-label', t('board.video.seek'));
  track.setAttribute('aria-valuemin', '0');
  track.tabIndex = 0;
  const fill = node('span', 'bd-clip-viewer-fill');
  track.append(fill);
  const time = node('span', 'bd-clip-viewer-time', `0:00 / ${formatClipTime(card.clip.durationMs)}`);
  foot.append(toggle, track, time);
  root.append(head, stage, foot);

  const v: Viewer = { card, root, opener, abort, video: null, uncover };
  viewer = v;
  let durationMs = card.clip.durationMs;

  const paintTime = () => {
    const video = v.video;
    const now = video ? video.currentTime * 1000 : 0;
    fill.style.transform = `scaleX(${durationMs > 0 ? Math.min(1, now / durationMs) : 0})`;
    time.textContent = `${formatClipTime(now)} / ${formatClipTime(durationMs)}`;
    track.setAttribute('aria-valuenow', String(Math.round(now / 1000)));
  };
  const paintToggle = (playing: boolean) => {
    const label = playing ? t('board.video.pause') : t('board.video.play');
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.innerHTML = playing ? GLYPH.pause() : GLYPH.play();
  };
  const togglePlay = () => {
    const video = v.video;
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined); else video.pause();
  };
  const seekTo = (clientX: number) => {
    const video = v.video;
    if (!video || durationMs <= 0) return;
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    video.currentTime = ratio * durationMs / 1000;
    paintTime();
  };

  close.addEventListener('click', () => closeClipViewer(), { signal });
  save.addEventListener('click', () => { void saveClip(card); }, { signal });
  toggle.addEventListener('click', togglePlay, { signal });
  track.addEventListener('pointerdown', event => { if (event.button === 0) seekTo(event.clientX); }, { signal });
  // Clicking the backdrop also closes the view. Video and controls do not.
  root.addEventListener('click', event => { if (event.target === root || event.target === stage) closeClipViewer(); }, { signal });
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    // Block background shortcuts while preserving default key behavior.
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); closeClipViewer(); return; }
    // Capture stops propagation, so handle arrow-key seeking on the progress bar here too.
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && event.target === track) {
      const video = v.video;
      if (!video) return;
      event.preventDefault();
      video.currentTime = Math.min(durationMs / 1000, Math.max(0, video.currentTime + (event.key === 'ArrowLeft' ? -1 : 1)));
      paintTime();
      return;
    }
    if (event.key === ' ' && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); togglePlay(); return; }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(root.querySelectorAll<HTMLElement>('button, [tabindex="0"]')).filter(item => !(item as HTMLButtonElement).disabled);
    if (!focusable.length) { event.preventDefault(); return; }
    const at = focusable.indexOf(document.activeElement as HTMLElement);
    if (event.shiftKey ? at <= 0 : at < 0 || at === focusable.length - 1) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0].focus({ preventScroll: true });
    }
  }, { capture: true, signal });
  // Close when the pane switches conversations or closes, as in the image viewer.
  document.addEventListener('lair:pane-change', () => closeClipViewer(), { signal });

  document.body.append(root);
  close.focus({ preventScroll: true });
  void loadViewer(v, stage, status, toggle, paintTime, paintToggle, ms => { durationMs = ms; });
}

async function loadViewer(
  v: Viewer, stage: HTMLElement, status: HTMLElement, toggle: HTMLButtonElement,
  paintTime: () => void, paintToggle: (playing: boolean) => void, setDuration: (ms: number) => void,
) {
  const { signal } = v.abort;
  // URL streaming can fail after playback starts. Remove the video and restore the placeholder text on failure.
  const fail = () => {
    if (viewer !== v) return;
    if (v.video) { releaseVideo(v.video); v.video = null; }
    toggle.disabled = true;
    if (!status.isConnected) stage.append(status);
    status.textContent = t('board.video.failed');
    status.setAttribute('role', 'alert');
  };
  try {
    const video = node('video', 'bd-clip-viewer-video');
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('aria-label', t('board.card.video'));
    video.src = window.lair.boardImageUrl(v.card.id, v.card.version, variantOf(v.card));
    v.video = video;
    if (!await waitMetadata(video, signal)) { fail(); return; }
    const durationMs = await settleDuration(video, v.card.clip?.durationMs ?? 0, signal);
    if (viewer !== v) return;
    setDuration(durationMs);
    video.addEventListener('timeupdate', paintTime, { signal });
    video.addEventListener('seeked', paintTime, { signal });
    video.addEventListener('play', () => paintToggle(true), { signal });
    video.addEventListener('pause', () => paintToggle(false), { signal });
    // Rewind and pause at the end.
    video.addEventListener('ended', () => { video.pause(); video.currentTime = 0; paintTime(); paintToggle(false); }, { signal });
    video.addEventListener('error', fail, { signal });
    status.remove();
    stage.append(video);
    toggle.disabled = false;
    paintTime();
    await video.play().catch(() => undefined);
  } catch {
    if (!signal.aborted) fail();
  }
}
