// Play theme scenes in one iframe inside #app styled by styles/theme-areas.css.
// With only sandbox="allow-scripts", the iframe cannot access app UI, storage or external URLs. The parent only sends events and never receives iframe messages.
// Use two subscription layers. Watch pause conditions (hidden document, settings, reduced motion and battery) only for a scene this view can play.
// Subscribe to input, send, completion and pointer events only during playback. Without a scene there are no scene subscriptions, timers or localStorage reads.
// On pause remove the iframe from the DOM to stop its loops and videos.
// Window background video (theme-video.ts) follows the same pause conditions. Monitor when either scene or video exists. Subscribe to events only for scene iframes.
import {
  THEME_MOTION_MODES, type ThemeMotionMode, type ThemeMotionSettings, type ThemeMotionState, type ThemeScene, type ThemeSceneLayer, type ThemeWindowVideo,
} from '../shared/theme-catalog.js';
import { themeVideoUrl } from '../logic/theme-values.js';
import { playThemeVideo, stopThemeVideo, themeVideoLoad } from './theme-video.js';
import { isWebClient } from './web-notify.js';

export const THEME_MOTION_STORAGE_KEY = 'lair-theme-motion';
const TYPING_GAP_MS = 100;
const POINTER_GAP_MS = 50;
/** Colors sent in theme events, mapping names to app CSS variables. */
const COLOR_VARS = { background: '--area-chat-bg', text: '--text-primary', accent: '--action', brand: '--brand', frame: '--ui-frame' } as const;

interface Wanted { url: string; webEntry?: string; layer: ThemeSceneLayer; /** Reuse the iframe for identical content. */ key: string }
interface BatteryLike extends EventTarget { charging: boolean }
/** Call done whenever work finishes in a visible chat and return an unsubscribe function. */
type DoneSource = (done: () => void) => () => void;

let wanted: Wanted | null = null;
/** Current theme's window background video. */
let wantedVideo: { key: string; url: string } | null = null;
/** Reason this view is not playing the scene or video. */
let blocked: 'disabled' | null = null;
/** load records the entry document load result. On failed the iframe has been removed from view. */
interface Frame { el: HTMLIFrameElement; request: AbortController; key: string; load: 'loading' | 'running' | 'failed' }
let frame: Frame | null = null;
let stopWatching: (() => void) | null = null;
let stopEvents: (() => void) | null = null;
let reduced: MediaQueryList | null = null;
let stopBattery: (() => void) | null = null;
let onBattery = false;
/** Wait for the initial battery response before starting playback. */
let batteryPending = false;
let doneSource: DoneSource | null = null;

/** Inject the completion event source once at startup from code with chat state access to avoid importing the state module here. */
export function setThemeSceneDoneSource(source: DoneSource): void { doneSource = source; }

/** Always read storage to avoid overwriting changes from other windows with stale values. */
export function themeMotionSettings(): ThemeMotionSettings {
  try {
    const value = JSON.parse(localStorage.getItem(THEME_MOTION_STORAGE_KEY) || '{}') as Partial<ThemeMotionSettings>;
    return { mode: THEME_MOTION_MODES.includes(value.mode as ThemeMotionMode) ? value.mode as ThemeMotionMode : 'auto', pauseOnBattery: value.pauseOnBattery !== false };
  } catch { return { mode: 'auto', pauseOnBattery: true }; }
}

/** Save and apply settings immediately. Return false if saving fails. */
export function saveThemeMotionSettings(patch: Partial<ThemeMotionSettings>): boolean {
  try { localStorage.setItem(THEME_MOTION_STORAGE_KEY, JSON.stringify({ ...themeMotionSettings(), ...patch })); } catch { return false; }
  sync();
  return true;
}

/** Scene status or video status when only a window background video exists. */
export function themeMotionState(): ThemeMotionState {
  if (!wanted) return themeVideoState();
  return holdState() ?? (frame && frame.key === wanted.key ? frame.load : 'loading');
}

/** Window background video status or none when absent. */
export function themeVideoState(): ThemeMotionState {
  if (!wantedVideo) return 'none';
  return holdState() ?? themeVideoLoad(wantedVideo.url);
}

/** Reason to block playback now, or null if allowed. */
function holdState(): ThemeMotionState | null {
  if (!wanted && !wantedVideo) return 'none';
  if (blocked) return blocked;
  const { mode } = themeMotionSettings();
  if (mode === 'off') return 'off';
  if (document.hidden) return 'paused-hidden';
  if (mode === 'auto' && reduced?.matches) return 'paused-reduced';
  if (onBattery) return 'paused-battery';
  return batteryPending ? 'loading' : null;
}

/** Accept the current theme's scene and window background video. Release everything if absent. */
export function applyThemeScene(themeId: string | undefined, scene: ThemeScene | undefined, effectsDisabled: boolean, video?: ThemeWindowVideo): void {
  const entry = scene?.files.find(item => item.path === scene.entry);
  const web = isWebClient();
  const next: Wanted | null = themeId && scene && entry
    ? {
      url: web ? `/lair/web/theme/scene/${themeId}` : `lair-scene://${themeId}/${scene.entry}?v=${entry.file}`,
      webEntry: web ? scene.entry : undefined,
      layer: scene.layer,
      key: `${themeId} ${scene.entry} ${scene.files.map(item => `${item.path}=${item.file}`).join(' ')}`,
    }
    : null;
  const hasVideo = Boolean(themeId && video);
  const nextVideo = themeId && video ? { key: `${themeId} ${video.file}`, url: themeVideoUrl(themeId, video.file, web) } : null;
  const why = !next && !nextVideo ? null : effectsDisabled ? 'disabled' as const : null;
  if (next?.key === wanted?.key && next?.layer === wanted?.layer && nextVideo?.key === wantedVideo?.key && why === blocked) return;
  wanted = next;
  wantedVideo = nextVideo;
  blocked = why;
  // Mark a configured window background video regardless of playback. Let the video or first frame show through the chat surface (styles/theme-areas.css).
  document.documentElement.classList.toggle('theme-video-set', hasVideo);
  sync();
}

/** Notify of app color or brightness changes only during playback. */
export function themeSceneColorsChanged(): void { if (frame) sendColors(); }

/** Release the scene, video and all subscriptions on window close. */
export function disposeThemeMotion(): void { applyThemeScene(undefined, undefined, false); }

// ---- Monitoring and playback ----

/** Add or remove subscriptions, iframe and video to match the current scene, video, settings and state. */
function sync(): void {
  const watch = (wanted !== null || wantedVideo !== null) && blocked === null;
  if (watch && !stopWatching) {
    const onStorage = (event: StorageEvent): void => { if (event.key === THEME_MOTION_STORAGE_KEY) sync(); };
    const retry = (): void => {
      // Restart on a new connection even if a read from before disconnection is still pending.
      if (frame && frame.load !== 'running') pause();
      if (wantedVideo && themeVideoLoad(wantedVideo.url) !== 'running') stopThemeVideo();
      sync();
    };
    const web = isWebClient();
    let connectionPhase = '';
    const stopConnection = web || window.lair.remote.mode === 'remote'
      ? window.lair.remote.onConnection(state => {
        if (state.phase === 'connected' && connectionPhase && connectionPhase !== 'connected') queueMicrotask(() => { if (stopWatching) retry(); });
        connectionPhase = state.phase;
      })
      : undefined;
    if (web) window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('storage', onStorage);
    stopWatching = () => {
      stopConnection?.();
      if (web) window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('storage', onStorage);
    };
  } else if (!watch && stopWatching) {
    stopWatching();
    stopWatching = null;
  }
  const settings = watch ? themeMotionSettings() : null;
  watchReduced(settings?.mode === 'auto');
  watchBattery(settings !== null && settings.mode !== 'off' && settings.pauseOnBattery);
  const playing = holdState() === null;
  if (playing && wanted) play(wanted);
  else pause();
  if (playing && wantedVideo) playThemeVideo(wantedVideo.url);
  else stopThemeVideo();
}

function watchReduced(on: boolean): void {
  if (on === (reduced !== null)) return;
  if (!on) { reduced!.removeEventListener('change', sync); reduced = null; return; }
  reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  reduced.addEventListener('change', sync);
}

/** Assume external power if the battery API is unavailable or fails. */
function watchBattery(on: boolean): void {
  if (on === (stopBattery !== null)) return;
  if (!on) { stopBattery!(); stopBattery = null; onBattery = false; batteryPending = false; return; }
  let live = true;
  let battery: BatteryLike | null = null;
  const changed = (): void => { onBattery = battery?.charging === false; sync(); };
  stopBattery = () => { live = false; battery?.removeEventListener('chargingchange', changed); };
  const source = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
  if (!source.getBattery) return;
  batteryPending = true;
  void source.getBattery().then(found => {
    if (!live) return;
    batteryPending = false;
    battery = found;
    found.addEventListener('chargingchange', changed);
    changed();
  }, () => {
    if (!live) return;
    batteryPending = false;
    sync();
  });
}

function play(scene: Wanted): void {
  const host = document.getElementById('app');
  if (!host) return;
  if (frame && frame.key !== scene.key) pause();
  if (!frame) {
    const el = document.createElement('iframe');
    el.className = 'theme-scene-frame';
    // Never grant allow-same-origin.
    el.setAttribute('sandbox', 'allow-scripts');
    el.setAttribute('tabindex', '-1');
    el.setAttribute('aria-hidden', 'true');
    el.referrerPolicy = 'no-referrer';
    const made: Frame = { el, request: new AbortController(), key: scene.key, load: 'loading' };
    frame = made;
    void loadFrame(host, made, scene);
  }
  if (frame.load === 'failed') return;
  frame.el.dataset.layer = scene.layer;
  document.documentElement.classList.toggle('theme-scene-back', scene.layer === 'back');
  document.documentElement.classList.toggle('theme-scene-front', scene.layer === 'front');
  stopEvents ??= startEvents();
}

async function loadFrame(host: HTMLElement, made: Frame, scene: Wanted): Promise<void> {
  const { el, request } = made;
  try {
    let url = scene.url;
    if (scene.webEntry) {
      const response = await fetch(url, { signal: request.signal });
      if (!response.ok) throw new Error();
      const { folder } = await response.json() as { folder?: string };
      if (!folder?.startsWith(`${url}/`)) throw new Error();
      url = folder + scene.webEntry;
    }
    if (frame !== made) return;
    host.append(el);
    // Lay out first to avoid starting the scene at 0x0.
    el.getBoundingClientRect();
    let found = false;
    let loaded = false;
    const settle = (): void => {
      if (frame === made && found && loaded) made.load = 'running';
    };
    el.addEventListener('load', () => { loaded = true; settle(); if (frame === made) sendColors(); }, { once: true });
    el.src = url;
    // Iframe load also fires for error responses.
    found = (await fetch(url, { method: 'HEAD', signal: request.signal })).ok;
    if (!found) throw new Error();
    settle();
  } catch {
    if (frame !== made) return;
    made.load = 'failed';
    el.remove();
    stopPlaying();
  }
}

/** Remove event subscriptions and view layer indicators. */
function stopPlaying(): void {
  stopEvents?.();
  stopEvents = null;
  document.documentElement.classList.remove('theme-scene-back', 'theme-scene-front');
}

function pause(): void {
  if (!frame) return;
  frame.request.abort();
  frame.el.remove();
  frame = null;
  stopPlaying();
}

// ---- Events ----

/** The sandboxed document has a null origin so no target origin can be specified. Never include text content or identifiers. */
function send(event: 'theme' | 'typing' | 'send' | 'done' | 'pointer', data: Record<string, unknown> = {}): void {
  frame?.el.contentWindow?.postMessage({ type: 'lair', event, ...data }, '*');
}

function sendColors(): void {
  const style = getComputedStyle(document.documentElement);
  const colors = Object.fromEntries(Object.entries(COLOR_VARS).map(([name, variable]) => [name, style.getPropertyValue(variable).trim()]));
  send('theme', { scheme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark', colors });
}

function startEvents(): () => void {
  let typedAt = 0;
  let pointedAt = 0;
  const onInput = (event: Event): void => {
    if ((event.target as HTMLElement | null)?.id !== 'prompt-input' || event.timeStamp - typedAt < TYPING_GAP_MS) return;
    typedAt = event.timeStamp;
    send('typing');
  };
  const onPointer = (event: PointerEvent): void => {
    if (event.timeStamp - pointedAt < POINTER_GAP_MS) return;
    pointedAt = event.timeStamp;
    const ratio = (value: number, size: number): number => Math.min(1, Math.max(0, size > 0 ? value / size : 0));
    send('pointer', { x: ratio(event.clientX, window.innerWidth), y: ratio(event.clientY, window.innerHeight) });
  };
  const onSent = (): void => send('send');
  document.addEventListener('input', onInput, true);
  window.addEventListener('pointermove', onPointer, { passive: true });
  document.addEventListener('lair:send-accepted', onSent);
  const stopDone = doneSource?.(() => send('done'));
  return () => {
    document.removeEventListener('input', onInput, true);
    window.removeEventListener('pointermove', onPointer);
    document.removeEventListener('lair:send-accepted', onSent);
    stopDone?.();
  };
}
