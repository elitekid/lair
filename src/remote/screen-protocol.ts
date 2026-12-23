// The host's hidden capture window passes H.264 chunks to the remote gateway, which streams them to one desktop viewer
// over /lair/screen. The viewer acknowledges each decoded and rendered chunk so the gateway can replenish capture credits.
// Input travels through the gateway to the host main process, which maps it to display bounds and injects it into the OS.
import type { WireText } from '../shared/i18n/wire';
import type { RemoteScreenButton, RemoteScreenClientMessage, RemoteScreenDisplay,
  RemoteScreenInput, RemoteScreenQuality, RemoteScreenServerMessage, RemoteScreenState } from './phone-contract';

// The phone contract defines display, state, input and text messages for both desktop and phone clients. These are aliases.
/** One host display. Bounds use OS coordinates (macOS points or Windows DIPs). */
export type ScreenDisplay = RemoteScreenDisplay;
/** Original preserves display pixels up to the H.264 limit of 4096×2304. Other presets scale down to fit their bounds. */
export type ScreenQuality = RemoteScreenQuality;
export const SCREEN_QUALITY_LIMIT: Record<ScreenQuality, { width: number; height: number }> = {
  original: { width: 4096, height: 2304 }, '1080p': { width: 1920, height: 1080 }, '720p': { width: 1280, height: 720 },
};
/** The host main process increments layout on each monitor change to discard input with stale coordinates. */
export type ScreenState = RemoteScreenState;
/** Client input with x and y normalized to 0–1 within the display. */
export type ScreenInput = RemoteScreenInput;
export type ScreenButton = RemoteScreenButton;

/** Direct capture window → gateway channel. Echo gen and epoch unchanged. */
export type CaptureOut =
  /** Match the host layout and displayId at capture start before allowing coordinate input again. */
  | { t: 'config'; gen: number; epoch: number; codec: string; description: ArrayBuffer | null; width: number; height: number; layout: number; displayId: string | null }
  | { t: 'chunk'; gen: number; epoch: number; key: boolean; ts: number; data: ArrayBuffer }
  /** Capture size or display changed. Wait for the gateway to advance the generation and request a keyframe before sending. */
  | { t: 'reset' }
  /** Frames arrived with zero credits, tickets and queue depth for over 2 s. The gateway checks generation, epoch, credits and outstanding chunks before requesting a keyframe. */
  | { t: 'starved'; gen: number; epoch: number };

/** Gateway → capture window */
export type CaptureIn =
  /**
   * Start this generation with an optional configuration and a keyframe. Reset available credits to the supplied value.
   * Each request increments epoch. The gateway drops older chunks to keep credit counts separate.
   */
  | { t: 'keyframe'; gen: number; epoch: number; credits: number; config: boolean }
  /** Add one credit per chunk released by the client. Without credits, capture drops frames before encoding. */
  | { t: 'credit'; n: number }
  | { t: 'bitrate'; bps: number };

/** Gateway → client WebSocket text. Binary video chunks use [1 byte kind 1=key 2=delta][4 bytes generation][8 bytes floating-point timestamp in µs][payload]. */
export type ScreenWireOut = RemoteScreenServerMessage;
/** Client → gateway WebSocket text */
export type ScreenWireIn = RemoteScreenClientMessage;

/** Gateway → host main process */
export type ScreenDoorOut =
  | { kind: 'screen-open'; session: number; deviceId: string; deviceName: string }
  | { kind: 'screen-close'; session: number }
  | { kind: 'screen-command'; session: number; command: Extract<ScreenWireIn, { t: 'select' | 'quality' | 'input' | 'clipboard-get' | 'clipboard-set' }> }
  /** The capture channel broke. End the viewing session if the host cannot reconnect within 3 s. */
  | { kind: 'screen-port-broken' };

/** Host main process → gateway */
export type ScreenDoorIn =
  | { kind: 'screen-state'; state: ScreenState }
  /** Text messages for this session's viewer (cursor, clipboard, notices) */
  | { kind: 'screen-event'; session: number | null; message: Extract<ScreenWireOut, { t: 'cursor' | 'clipboard' | 'notice' }> }
  /** Disconnect the viewer via the host window's disconnect button. */
  | { kind: 'screen-kick'; message: string; i18n?: WireText }
  /** The host window has rendered secrets masked under this session's control lock. Only then may the gateway send video. */
  | { kind: 'screen-ready'; session: number }
  /** Acknowledge registry reset cleanup after screen-close, input release and control-lock release. */
  | { kind: 'screen-cleanup-done'; session: number };

// Import generated values from src/shared/schedule-lists.ts to keep the full authoritative phone contract out of desktop and web UI bundles.
// SCREEN_HEADER gives header bytes, SCREEN_FRAME_KIND the first byte (key/delta), SCREEN_TEXT_MAX and SCREEN_CLIPBOARD_MAX the input and clipboard limits, and SCREEN_CLOSE the close codes.
export { REMOTE_SCREEN_FRAME_HEADER as SCREEN_HEADER, REMOTE_SCREEN_FRAME_KIND as SCREEN_FRAME_KIND, REMOTE_SCREEN_TEXT_MAX as SCREEN_TEXT_MAX,
  REMOTE_SCREEN_CLIPBOARD_MAX as SCREEN_CLIPBOARD_MAX, REMOTE_SCREEN_CLOSE as SCREEN_CLOSE } from '../shared/schedule-lists';
