/**
 * Capture macOS lock screen frames in the main process.
 * - Chromium ends desktop tracks and refuses new captures on lock. Use thumbnails from desktopCapturer.getSources while locked.
 * - Feed external frames to screen-host. Keep the usual robotjs input and cursor timer.
 * - Wake the display with caffeinate -u when display sleep after a prolonged lock stops capture.
 */
import { desktopCapturer, powerMonitor, screen, type Display } from 'electron';
import { execFile } from 'node:child_process';
export interface ScreenSecureDesktop {
  create(callbacks: SecureDesktopCallbacks): SecureDesktopConnection;
}

export type SecureConnectResult =
  | { ok: true }
  | { ok: false; reason: 'failed' };

export interface SecureDesktopStateEvent { secure: boolean; locked: boolean; secureDesktop: boolean }
export interface SecureDesktopFrame { width: number; height: number; frameId: number; data: Buffer }

export interface SecureDesktopCallbacks {
  onState?(state: SecureDesktopStateEvent): void;
  onFrame?(frame: SecureDesktopFrame): void;
  onClosed?(): void;
}
/** Minimal client interface used by the screen host. */
export interface SecureDesktopConnection {
  connect(mode: 'session'): Promise<SecureConnectResult>;
  close(): void;
  start(rect: { x: number; y: number; width: number; height: number }, max: { width: number; height: number }): void;
  stop(): void;
  next(): void;
}

/** Minimum frame interval for a 10 FPS cap. */
const FRAME_GAP_MS = 100;
/** Retry interval for missing sources or empty images. */
const EMPTY_RETRY_MS = 500;
/** Recurring wake interval and minimum delay before retrying failed wakes. */
const WAKE_EVERY_MS = 15000;
const WAKE_MIN_GAP_MS = 3000;
/** Disconnect after this long without frames so screen-host can show the lock message and reconnect. */
const NO_FRAME_MS = 8000;

function wake(): void {
  try { execFile('/usr/bin/caffeinate', ['-u', '-t', '2'], () => undefined); } catch { /* Ignore wake failures. */ }
}

class MacLockScreenConnection implements SecureDesktopConnection {
  private closed = false;
  private running = false;
  private generation = 0;
  private display: Display | null = null;
  private size = { width: 0, height: 0 };
  private busy = false;
  private frameId = 0;
  private lastStart = 0;
  private lastWake = 0;
  private lastFrameAt = 0;
  private nextTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private subscribed = false;

  constructor(private readonly callbacks: SecureDesktopCallbacks) {}

  private readonly onLock = (): void => { if (!this.closed) this.callbacks.onState?.({ secure: true, locked: true, secureDesktop: true }); };
  private readonly onUnlock = (): void => { if (!this.closed) this.callbacks.onState?.({ secure: false, locked: false, secureDesktop: false }); };

  connect(): Promise<SecureConnectResult> {
    if (this.closed || this.subscribed) return Promise.resolve({ ok: false, reason: 'failed' });
    this.subscribed = true;
    const locked = powerMonitor.getSystemIdleState(60) === 'locked';
    this.callbacks.onState?.({ secure: locked, locked, secureDesktop: locked });
    powerMonitor.on('lock-screen', this.onLock);
    powerMonitor.on('unlock-screen', this.onUnlock);
    return Promise.resolve({ ok: true });
  }

  start(rect: { x: number; y: number; width: number; height: number }, max: { width: number; height: number }): void {
    if (this.closed) return;
    this.stop();
    const display = screen.getDisplayMatching({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) });
    this.display = display;
    // Fit even dimensions within max while preserving aspect ratio.
    const sw = Math.max(2, display.size.width), sh = Math.max(2, display.size.height);
    const scale = Math.min(1, max.width / sw, max.height / sh);
    this.size = { width: Math.max(2, Math.floor(sw * scale / 2) * 2), height: Math.max(2, Math.floor(sh * scale / 2) * 2) };
    this.running = true;
    this.lastFrameAt = Date.now();
    wake();
    this.lastWake = Date.now();
    this.wakeTimer = setInterval(() => { this.lastWake = Date.now(); wake(); }, WAKE_EVERY_MS);
    this.watchTimer = setInterval(() => this.watch(), 1000);
  }

  next(): void {
    if (this.closed || !this.running || this.busy || this.nextTimer) return;
    const wait = this.lastStart + FRAME_GAP_MS - Date.now();
    if (wait > 0) { this.schedule(wait); return; }
    void this.capture();
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.busy = false;
    for (const timer of [this.nextTimer, this.wakeTimer, this.watchTimer]) if (timer) { clearTimeout(timer); clearInterval(timer); }
    this.nextTimer = this.wakeTimer = this.watchTimer = null;
  }

  close(): void {
    this.closed = true;
    this.stop();
    if (this.subscribed) {
      this.subscribed = false;
      powerMonitor.removeListener('lock-screen', this.onLock);
      powerMonitor.removeListener('unlock-screen', this.onUnlock);
    }
  }


  private schedule(ms: number): void {
    if (this.nextTimer) clearTimeout(this.nextTimer);
    const generation = this.generation;
    this.nextTimer = setTimeout(() => {
      this.nextTimer = null;
      if (this.closed || !this.running || generation !== this.generation) return;
      void this.capture();
    }, ms);
  }

  /** Notify once and stop after an extended gap in frames. */
  private watch(): void {
    if (this.closed || !this.running || Date.now() - this.lastFrameAt < NO_FRAME_MS) return;
    // Unsubscribe from lock events here because screen-host replaces disconnected sessions.
    this.close();
    this.callbacks.onClosed?.();
  }

  private async capture(): Promise<void> {
    if (this.closed || !this.running || this.busy) return;
    const generation = this.generation;
    this.busy = true;
    this.lastStart = Date.now();
    let image: Electron.NativeImage | null = null;
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: this.size.width, height: this.size.height } });
      const id = this.display ? String(this.display.id) : '';
      const index = screen.getAllDisplays().findIndex(item => String(item.id) === id);
      const source = sources.find(item => item.display_id === id) ?? sources[index] ?? sources[0];
      image = source?.thumbnail ?? null;
    } catch { image = null; }
    if (generation !== this.generation || this.closed) return;
    this.busy = false;
    if (!image || image.isEmpty()) {
      // Wake a possibly sleeping display and retry shortly.
      if (Date.now() - this.lastWake >= WAKE_MIN_GAP_MS) { this.lastWake = Date.now(); wake(); }
      this.schedule(EMPTY_RETRY_MS);
      return;
    }
    const { width, height } = image.getSize();
    this.lastFrameAt = Date.now();
    this.callbacks.onFrame?.({ frameId: ++this.frameId, width, height, data: image.toBitmap() });
  }
}

/** Connect the macOS lock screen frame source. */
export function macLockScreen(): ScreenSecureDesktop {
  return { create: callbacks => new MacLockScreenConnection(callbacks) };
}
