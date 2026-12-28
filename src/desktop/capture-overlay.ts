import { app, BrowserWindow, desktopCapturer, globalShortcut, Notification, screen, session, shell, systemPreferences, type Display, type DesktopCapturerSource, type IpcMainEvent, type Rectangle } from 'electron';
import { existsSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import {
  BOARD_IMAGE_MAX_BYTES, BOARD_IMAGE_MAX_PIXELS, BOARD_IMAGE_MAX_SIDE, BOARD_MAX_CARDS, BOARD_THUMB_MAX_BYTES,
  type BoardCard, type BoardCardSource, type BoardImageInput, type BoardScreenCaptureKind, type BoardScreenCaptureResult, type BoardSummary, type BoardWindowList,
  type ScreenCapturePermission,
} from '../shared/contracts';
import { holdCaptureEscape } from './capture-escape';
import type { BoardRecordResult } from '../shared/board-types';
import { BOARD_CLIP_MIN_MS } from '../shared/board-video';
import { CAPTURE_DEFAULT_KEYS, type CaptureKeyState, type CaptureShortcutState } from '../shared/keybindings';
import identity from '../shared/app-identity.json';
import { uiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/capture';
import { notificationIconPath } from './app-icon';
import { notificationsSupported } from './windows-app-id';
import type { IpcRegister } from './ipc-register';

// OS display, window and region capture with global shortcuts.
// The main process selects source IDs, opens the picker and forwards bytes to the runtime. The picker decodes, crops and encodes images.
// Only shortcut registration persists while idle. No capture timers, watchers or listeners remain.
// src/desktop/board-recording.ts manages recording lifetime. This module supplies claims, source planning, region selection, permission registration and recording shortcuts.
/** Dedicated session name shared by the picker and recording bar. */
export const PARTITION = 'lair-capture';
/** Suppress rapid repeat shortcut notices before the picker opens. Resume notices for stalled source queries or window loading. */
const PICKER_QUIET_MS = 3_000;
const FRAME_TIMEOUT_MS = 10_000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Detect Linux Wayland, where the OS picker supplies a single PipeWire source. */
export function isWayland(): boolean {
  return process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY));
}

// ---- Shortcut validation ----

const MODIFIERS = new Set(['command', 'cmd', 'control', 'ctrl', 'commandorcontrol', 'cmdorctrl', 'alt', 'option', 'altgr', 'shift', 'super', 'meta']);
const NAMED_KEY = /^(f([1-9]|1\d|2[0-4])|space|tab|capslock|numlock|scrolllock|backspace|delete|insert|return|enter|up|down|left|right|home|end|pageup|pagedown|escape|esc|plus|num[0-9]|numdec|numadd|numsub|nummult|numdiv|volumeup|volumedown|volumemute|medianexttrack|mediaprevioustrack|mediastop|mediaplaypause|printscreen)$/i;
const SINGLE_KEY = /^[A-Za-z0-9`~!@#$%^&*()_=[\]{};:'",.<>/?\\|-]$/;

/** Accept Electron accelerators with at least one modifier and exactly one key. */
export function validAccelerator(text: unknown): text is string {
  if (typeof text !== 'string' || text.length === 0 || text.length > 64) return false;
  const parts = text.split('+');
  if (parts.length < 2 || parts.some(part => part.length === 0)) return false;
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1).map(part => part.toLowerCase());
  if (modifiers.some(part => !MODIFIERS.has(part)) || new Set(modifiers).size !== modifiers.length) return false;
  return SINGLE_KEY.test(key) || NAMED_KEY.test(key);
}

/** Match app.setDesktopName in main.ts. The Wayland shortcut portal silently rejects registration without this installed .desktop file. */
export const DESKTOP_FILE = `${identity.appId}.desktop`;

/** Check XDG application directories once during Wayland registration. Development and .tar.gz installs may lack the .desktop file. */
function desktopFileInstalled(): boolean {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
  const dirs = [dataHome, ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')].filter(Boolean);
  return dirs.some(dir => existsSync(join(dir, 'applications', DESKTOP_FILE)));
}

type KeyName = 'capture' | 'record';
const defaultAccelerator = (name: KeyName): string => CAPTURE_DEFAULT_KEYS[name].replace('CmdOrCtrl', process.platform === 'darwin' ? 'Command' : 'Control');

// ---- Result validation ----

interface Shot { original: Uint8Array; thumb: Uint8Array | null; pxW: number; pxH: number }

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;

/** Validate picker output. Return null for malformed or oversized results. */
function parseShot(value: unknown): Shot | null {
  if (!value || typeof value !== 'object') return null;
  const { original, thumb, pxW, pxH } = value as Record<string, unknown>;
  if (!isBytes(original) || original.length < 8 || original.length > BOARD_IMAGE_MAX_BYTES) return null;
  if (!PNG_SIGNATURE.every((byte, index) => original[index] === byte)) return null;
  if (typeof pxW !== 'number' || typeof pxH !== 'number' || !Number.isInteger(pxW) || !Number.isInteger(pxH)) return null;
  if (pxW < 1 || pxH < 1 || pxW > BOARD_IMAGE_MAX_SIDE || pxH > BOARD_IMAGE_MAX_SIDE || pxW * pxH > BOARD_IMAGE_MAX_PIXELS) return null;
  let small: Uint8Array | null = null;
  if (isBytes(thumb)) {
    const riff = thumb.length > 12 && thumb[0] === 0x52 && thumb[1] === 0x49 && thumb[2] === 0x46 && thumb[3] === 0x46
      && thumb[8] === 0x57 && thumb[9] === 0x45 && thumb[10] === 0x42 && thumb[11] === 0x50;
    // Discard invalid thumbnails and add just the card. The board regenerates thumbnails from originals.
    if (riff && thumb.length <= BOARD_THUMB_MAX_BYTES) small = thumb;
  }
  return { original, thumb: small, pxW, pxH };
}

/** Validate recording regions from the picker. Require positive dimensions within 0 to 1 or return null. */
function parseRegion(value: unknown): RecordRegion | null {
  if (!value || typeof value !== 'object') return null;
  const { frameW, frameH, x, y, w, h } = value as Record<string, unknown>;
  if (typeof frameW !== 'number' || typeof frameH !== 'number' || !(frameW > 0) || !(frameH > 0)) return null;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number') return null;
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || !(w > 0) || !(h > 0) || x + w > 1.0001 || y + h > 1.0001) return null;
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

const recordTarget = (item: { sourceId: string; bounds: Rectangle; width: number; height: number }): RecordTarget =>
  ({ sourceId: item.sourceId, bounds: item.bounds, width: item.width, height: item.height });

// ---- Source matching ----

export interface Pair { source: DesktopCapturerSource; display: Display }

/** Match displays by display_id, then by order, or use the sole available source. */
export function pairDisplays(sources: DesktopCapturerSource[], displays: Display[]): Pair[] {
  const cursorDisplay = (): Display => screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (sources.length === 1) {
    const only = sources[0]!;
    const display = displays.find(item => String(item.id) === only.display_id) ?? (displays.length === 1 ? displays[0]! : cursorDisplay());
    return [{ source: only, display }];
  }
  return sources.flatMap((source, index) => {
    const display = displays.find(item => String(item.id) === source.display_id) ?? displays[index];
    return display ? [{ source, display }] : [];
  });
}

interface Target {
  display?: { id: number; bounds: Rectangle; scaleFactor: number };
  sourceId: string;
  bounds: Rectangle;
  width: number;
  height: number;
  cursor: boolean;
}
type Plan = { mode: 'select' | 'grab'; targets: Target[] } | { result: BoardScreenCaptureResult };
type Outcome = { kind: 'done'; value: unknown; index: number } | { kind: 'cancel' } | { kind: 'fail'; message: string } | { kind: 'permission' };

/** Recording source with screen DIP bounds and original pixel width and height (0 if unknown on Wayland). */
export interface RecordTarget { sourceId: string; bounds: Rectangle; width: number; height: number }

// Forced scale f can report bounds dimensions as actual DIPs divided by f (614×345 instead of 1536×864 at 3840×2160 and f=2.5).
// Preserve the origin for window conversion. Multiply dimensions only if closer to work area size, allowing future Electron fixes.
export const displayBounds = (display: Display): Rectangle => {
  const b = display.bounds;
  const w = display.workArea;
  const f = display.scaleFactor;
  if (process.platform !== 'win32' || Math.abs(b.width * f - w.width) >= Math.abs(b.width - w.width)) return b;
  return { x: b.x, y: b.y, width: Math.max(Math.ceil((b.width + 1) * f), w.width), height: Math.max(Math.ceil((b.height + 1) * f), w.height) };
};
/** Selected region normalized to 0–1. */
export interface RecordRegion { x: number; y: number; w: number; h: number }
/** Source selection. A null region uses the entire window or display without region selection. */
export interface RecordPick { status: 'picked'; target: RecordTarget; region: RecordRegion | null }
/** AI target preset from src/desktop/capture-target.ts shared by screenshots and recordings without manual selection. */
export type CapturePreset = Omit<RecordPick, 'status'>;

/** Recording lifecycle used by the global shortcut (src/desktop/board-recording.ts). */
export interface RecordingControl {
  active(): boolean;
  ownedBy(targetId: string): boolean;
  record(boardId: string, kind: BoardScreenCaptureKind, sink?: CaptureSink): Promise<BoardRecordResult>;
  stop(): Promise<void>;
}

/**
 * Bind board operations for the entire capture or recording to the requesting page's target, or the foreground workspace page at shortcut time.
 * Default to local board operations (options.listBoards, addImage and recording addClip).
 */
export interface CaptureSink {
  /** 'local' or connected host ID used to remember each target's default shortcut board. */
  targetId: string;
  listBoards(): Promise<BoardSummary[]>;
  /** Include shortcut attribution in change notifications when viaShortcut is set. */
  addImage(boardId: string, input: BoardImageInput, viaShortcut?: boolean): Promise<BoardCard>;
  addClip(boardId: string, file: string, viaShortcut?: boolean): Promise<BoardCard>;
}

export interface CaptureOverlayOptions {
  on: IpcRegister['on'];
  dataDirectory: string;
  files: { page: string; preload: string };
  log(line: string): void;
  /** Board summaries for card limits and the default shortcut board. */
  listBoards(): Promise<BoardSummary[]>;
  /** Invoke board-add-image in the runtime and notify the requesting window. */
  addImage(boardId: string, input: BoardImageInput): Promise<BoardCard>;
  /** Called by the global recording shortcut. */
  recording: RecordingControl;
  /** Resolve the foreground workspace page target when the shortcut fires. Fall back to local boards. */
  shortcutSink?(): CaptureSink;
  showCaptureShortcuts(outside: boolean): void;
  /** Current in-app shortcuts by command ID. Check whether other apps hold capture or recording keys globally. */
  appKeys?(): Readonly<Record<string, readonly string[]>>;
}

/** In-app capture and recording shortcuts blocked by other global registrations. Check the two global shortcuts separately via problem. */
const PROBED_COMMANDS = ['board-capture-area', 'board-capture-window', 'board-capture-display', 'board-record-area', 'board-record-window', 'board-record-display'] as const;

/** Map modifier aliases to human-readable platform names. */
const MODIFIER_NAME: Record<string, string> = {
  cmdorctrl: process.platform === 'darwin' ? 'Cmd' : 'Ctrl', commandorcontrol: process.platform === 'darwin' ? 'Cmd' : 'Ctrl',
  command: 'Cmd', cmd: 'Cmd', control: 'Ctrl', ctrl: 'Ctrl', option: 'Alt', alt: 'Alt', altgr: 'AltGr', shift: 'Shift', super: 'Super', meta: 'Super',
};
const MODIFIER_ORDER = ['Ctrl', 'Cmd', 'Alt', 'AltGr', 'Shift', 'Super'];

/** Format notification shortcuts with platform modifier names in fixed order (Ctrl+Shift+2). */
const keyLabel = (key: string): string => {
  const parts = key.split('+');
  const last = parts.pop() ?? '';
  const mods = [...new Set(parts.map(part => MODIFIER_NAME[part.toLowerCase()] ?? part))].sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
  return [...mods, last.length === 1 ? last.toUpperCase() : last].join('+');
};

/** Normalize accelerators for comparison across modifier order, aliases and case. */
const acceleratorKey = (key: string): string => keyLabel(key).toLowerCase();

export interface CaptureOverlay {
  /** Capture preset targets directly without planning or selection, cropping regions as specified. Manual calls omit preset. */
  captureScreen(boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, preset?: CapturePreset, sink?: CaptureSink): Promise<BoardScreenCaptureResult>;
  /** Include Lair windows forRecord since users often record issues inside Lair. */
  listWindows(forRecord?: boolean, thumbnails?: boolean): Promise<BoardWindowList>;
  permission(): ScreenCapturePermission;
  /** AI actions read permission status without requesting sources to trigger OS prompts when blocked. */
  permissionState(): ScreenCapturePermission;
  openPermission(): Promise<void>;
  /** Remember the default global shortcut board per targetId, defaulting to this computer. */
  setTarget(boardId: string, targetId?: string): void;
  /** Share one claim across screenshots and recordings. Return null if busy or an idempotent release function. */
  claim(): (() => void) | null;
  /** While holding the claim, check permission and card limits and choose sources. Select regions on a still including Lair windows. Return windows and displays directly. */
  pickRecordSource(boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, preset?: CapturePreset, sink?: CaptureSink): Promise<RecordPick | BoardScreenCaptureResult>;
  /** Register the recording bar for screen access. Return an unregister function. */
  allowRecorder(contents: Electron.WebContents, pageUrl: string): () => void;
  shortcutState(): CaptureShortcutState;
  setShortcut(input: { enabled: boolean; accelerator: string; record?: { enabled: boolean; accelerator: string } }): Promise<CaptureShortcutState>;
  /** Register enabled shortcuts once after app readiness. */
  startShortcut(): void;
  /** Release only our shortcuts on shutdown. */
  dispose(): void;
}

const SOURCE_OF: Record<BoardScreenCaptureKind, BoardCardSource> = { area: 'screen', window: 'window', display: 'display' };

export function createCaptureOverlay(options: CaptureOverlayOptions): CaptureOverlay {
  const pageUrl = pathToFileURL(options.files.page).href;
  const configPath = join(options.dataDirectory, 'capture-shortcut.json');
  const overlays = new Set<Electron.WebContents>();
  /** Map each recording bar window to its authorized screen capture page URL. */
  const recorders = new Map<Electron.WebContents, string>();
  let permissionsReady = false;
  let running = false;
  let busyNotified = false;
  const pickingWindows = new Map<BrowserWindow, number | undefined>();
  /** Clean up open pickers. dispose releases global Esc and windows during shutdown too. */
  let activeCleanup: (() => void) | null = null;
  /** Suppress showBusy for repeat shortcuts before the first picker frame. Resume after PICKER_QUIET_MS if startup stalls. */
  let pickerPending = false;
  let pickerSince = 0;
  /** Default shortcut board per targetId. */
  const targets = new Map<string, string>();
  let notification: Notification | null = null;

  const permission = (): ScreenCapturePermission => {
    if (process.platform !== 'darwin') return 'granted';
    try { return systemPreferences.getMediaAccessStatus('screen') as ScreenCapturePermission; } catch { return 'unknown'; }
  };

  // macOS reports 'denied' even before the first prompt. Blocking outright would prevent a prompt and keep Lair out of System Settings.
  // On a blocked capture attempt, request sources once per run to trigger the prompt.
  // The OS skips the prompt for previously denied apps.
  let asked = false;
  /** Cache source IDs from the latest window list to avoid another query during capture. */
  let listedWindows = new Set<string>();
  const askOnce = (): void => {
    if (process.platform !== 'darwin' || asked) return;
    asked = true;
    void screenSources().catch(() => undefined);
  };
  /** Check permission on a user capture attempt and request once if blocked. */
  const permissionForCapture = (): ScreenCapturePermission => {
    const status = permission();
    if (status === 'denied') askOnce();
    return status;
  };

  /** Install dedicated session permission handlers once on first use. Allow screen access only for this picker and page URL. Deny audio. */
  const preparePermissions = (): void => {
    if (permissionsReady) return;
    permissionsReady = true;
    const partition = session.fromPartition(PARTITION);
    partition.setPermissionRequestHandler((contents, requested, callback, details) => {
      const media = details as Electron.MediaAccessPermissionRequest;
      const mine = (overlays.has(contents) && details.requestingUrl === pageUrl) || (recorders.has(contents) && details.requestingUrl === recorders.get(contents));
      callback(mine && (requested === 'display-capture' || (requested === 'media' && !(media.mediaTypes ?? []).includes('audio'))));
    });
    partition.setPermissionCheckHandler((contents, requested) => (requested === 'media' || requested === 'display-capture') && contents !== null && (overlays.has(contents) || recorders.has(contents)));
  };

  const allowRecorder: CaptureOverlay['allowRecorder'] = (contents, recorderUrl) => {
    preparePermissions();
    recorders.set(contents, recorderUrl);
    return () => { recorders.delete(contents); };
  };

  const screenSources = (): Promise<DesktopCapturerSource[]> =>
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });

  /** Select capture sources and picker placement. Return an outcome or error when no source is found. */
  const plan = async (kind: BoardScreenCaptureKind, sourceId: string | undefined, record: boolean): Promise<Plan> => {
    const displays = screen.getAllDisplays();
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const snapshot = (display: Display): NonNullable<Target['display']> => ({
      id: display.id, bounds: { ...display.bounds }, scaleFactor: display.scaleFactor,
    });
    const pixels = (display: Display): { width: number; height: number } => {
      const bounds = displayBounds(display);
      return { width: Math.round(bounds.width * display.scaleFactor), height: Math.round(bounds.height * display.scaleFactor) };
    };
    if (isWayland()) {
      // Draw the single OS-selected source in one window on the cursor display. Its dimensions are unknown.
      let picked: DesktopCapturerSource[];
      try { picked = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } }); }
      catch (error) {
        // Closing the picker can also raise an error. Treat it as user cancellation.
        options.log(`wayland source pick ended: ${(error as Error)?.message ?? error}`);
        return { result: { status: 'cancelled' } };
      }
      const source = picked[0];
      if (!source) return { result: { status: 'cancelled' } };
      // The portal cannot reopen a selected source for recording. Record the entire source without still-frame region selection.
      return { mode: kind === 'area' && !record ? 'select' : 'grab', targets: [{ sourceId: source.id, display: snapshot(cursor), bounds: cursor.bounds, width: 0, height: 0, cursor: true }] };
    }
    if (kind === 'window') {
      if (!sourceId) throw new Error(t('capture.error.noSource'));
      // Reuse recently listed windows. Querying window sources blocks the main process for about 0.25 s on Windows.
      // If the window closed meanwhile, screen acquisition fails in the picker.
      if (!listedWindows.has(sourceId)) {
        const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
        if (!windows.some(item => item.id === sourceId)) throw new Error(t('capture.error.windowGone'));
      }
      return { mode: 'grab', targets: [{ sourceId, bounds: cursor.bounds, width: 0, height: 0, cursor: true }] };
    }
    if (process.platform === 'win32' && displays.length === 1) {
      // On Windows display queries block the main process for 0.4–0.75 s (capture itself takes about 35 ms).
      // Use the full desktop directly for one display. Query multiple displays to match sources.
      const only = displays[0]!;
      return { mode: kind === 'display' ? 'grab' : 'select', targets: [{ sourceId: 'screen:-1:0', display: snapshot(only), bounds: displayBounds(only), ...pixels(only), cursor: true }] };
    }
    const sources = await screenSources();
    const pairs = pairDisplays(sources, displays);
    if (!pairs.length) return { result: { status: 'blocked', reason: 'unsupported' } };
    const toTarget = (pair: Pair): Target => ({ sourceId: pair.source.id, display: snapshot(pair.display), bounds: displayBounds(pair.display), ...pixels(pair.display), cursor: pair.display.id === cursor.id });
    if (kind === 'display') {
      const own = pairs.find(pair => pair.display.id === cursor.id) ?? pairs[0]!;
      return { mode: 'grab', targets: [{ ...toTarget(own), cursor: true }] };
    }
    const targets = pairs.map(toTarget);
    if (!targets.some(item => item.cursor)) targets[0]!.cursor = true;
    return { mode: 'select', targets };
  };

  /** In record mode return only source and region (RecordPick). Otherwise capture a still. */
  const run = async (boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, record = false, preset?: CapturePreset, sink?: CaptureSink): Promise<BoardScreenCaptureResult | RecordPick> => {
    const status = permissionForCapture();
    if (status === 'denied' || status === 'restricted') return { status: 'blocked', reason: 'permission' };
    const recheck = status === 'not-determined';

    const windows: BrowserWindow[] = [];
    let detach = (): void => undefined;
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (activeCleanup === cleanup) { activeCleanup = null; pickerPending = false; }
      detach();
      for (const window of windows) {
        pickingWindows.delete(window);
        if (!window.isDestroyed()) {
          overlays.delete(window.webContents);
          window.destroy();
        }
      }
    };
    // Set before the first await so showBusy treats repeat shortcuts during board listing and source planning as picker preparation.
    activeCleanup = cleanup;
    pickerPending = !preset;
    pickerSince = Date.now();
    try {
      // Record which preparation phase timed out (board listing, source planning or window loading).
      const begun = Date.now();
      // Check limits before selection to avoid late errors.
      const board = (await (sink ?? options).listBoards()).find(item => item.id === boardId);
      const listedMs = Date.now() - begun;
      if (cleaned) return { status: 'cancelled' };
      if (board && board.cardCount >= BOARD_MAX_CARDS) return { status: 'blocked', reason: 'limit' };
      // Use AI presets directly without source planning or a picker.
      const planned: Plan = preset ? { mode: 'grab', targets: [{ ...preset.target, cursor: true }] } : await plan(kind, sourceId, record);
      const plannedMs = Date.now() - begun - listedMs;
      if (cleaned) return { status: 'cancelled' };
      if ('result' in planned) return planned.result;
      if (planned.mode === 'grab') pickerPending = false;
      // Send recording windows and displays directly to the bar without a picker.
      if (record && planned.mode === 'grab') return { status: 'picked', target: recordTarget(planned.targets[0]!), region: preset?.region ?? null };
      preparePermissions();

      let settle: (outcome: Outcome) => void = () => undefined;
      let cancel: (reason: string) => void = () => undefined;
      let shown = false;
      let loaded = 0;
      const outcome = new Promise<Outcome>(resolve => {
        let settled = false;
        const readyFrom = new Set<number>();
        // Track whether opening the window or acquiring the first frame stalled.
        let timer: NodeJS.Timeout | null = setTimeout(() => {
          options.log(`capture overlay timeout: mode=${planned.mode} record=${record} listMs=${listedMs} planMs=${plannedMs} targets=${planned.targets.length} windows=${windows.length} loaded=${loaded} ready=${readyFrom.size} renderers=${windows.map(window => window.isDestroyed() ? 'gone' : `${window.webContents.getOSProcessId()}:${window.webContents.isLoading() ? 'loading' : 'idle'}${window.webContents.isCrashed() ? ':crashed' : ''}`).join(',')}`);
          settle({ kind: 'fail', message: t('capture.error.timeout') });
        }, FRAME_TIMEOUT_MS);
        let releaseEscape = (): void => undefined;
        const mine = (event: IpcMainEvent): boolean => windows.some(window => !window.isDestroyed() && window.webContents === event.sender);
        const clearTimer = (): void => { if (timer) { clearTimeout(timer); timer = null; } };
        const onReady = (event: IpcMainEvent): void => {
          if (settled || shown || planned.mode !== 'select') return;
          readyFrom.add(event.sender.id);
          if (readyFrom.size < windows.length) return;
          clearTimer();
          if (recheck && permission() !== 'granted') { settle({ kind: 'permission' }); return; }
          if (process.platform === 'darwin') app.focus({ steal: true });
          shown = true;
          for (const window of windows) {
            if (window.isDestroyed()) continue;
            if (process.platform === 'linux') window.setFullScreen(true);
            pickingWindows.set(window, planned.targets[windows.indexOf(window)]?.display?.id);
            window.show();
          }
          const own = windows[planned.targets.findIndex(item => item.cursor)] ?? windows[0];
          own?.focus();
          // Global Esc cancels even when another display or app has focus.
          releaseEscape = holdCaptureEscape(() => { cancel('escape'); }, options.log);
        };
        const onDone = (event: IpcMainEvent, value: unknown): void => {
          settle({ kind: 'done', value, index: windows.findIndex(window => !window.isDestroyed() && window.webContents === event.sender) });
        };
        cancel = (reason: string): void => {
          if (settled || cleaned) return;
          options.log(`capture overlay cancel: reason=${reason}`);
          settle({ kind: 'cancel' });
        };
        const onCancel = (): void => { cancel('overlay-cancel'); };
        // Release global Esc on region confirmation to preserve the capture. Ignore local Esc while busy too.
        const onBusy = (): void => { releaseEscape(); };
        const onFail = (_event: IpcMainEvent, message: unknown, detail?: unknown): void => {
          if (typeof detail === 'string' && detail) options.log(`capture overlay failed: ${detail}`);
          settle({ kind: 'fail', message: typeof message === 'string' && message ? message : t('capture.error.frame') });
        };
        // Watch display configuration only during capture. Cancel on coordinate changes and ignore work area changes alone.
        // macOS reports workArea changes on first activation, which would cancel the first region capture after launch.
        const removed = (): void => { cancel('display-removed'); };
        const changed = (_event: unknown, display: Display, raw: unknown): void => {
          const metrics = Array.isArray(raw) ? raw.map(String) : [];
          if (metrics.length > 0 && metrics.every(item => item === 'workArea')) return;
          const before = planned.targets.find(item => item.display?.id === display.id)?.display;
          if (!before) return;
          const bounds = display.bounds;
          if (before.scaleFactor === display.scaleFactor
            && before.bounds.x === bounds.x && before.bounds.y === bounds.y
            && before.bounds.width === bounds.width && before.bounds.height === bounds.height) return;
          cancel(`display-metrics-changed metrics=${metrics.join(',')}`);
        };
        const stops = [
          options.on('lair:overlay-ready', onReady, mine),
          options.on('lair:overlay-done', onDone, mine),
          options.on('lair:overlay-cancel', onCancel, mine),
          options.on('lair:overlay-busy', onBusy, mine),
          options.on('lair:overlay-fail', onFail, mine),
        ];
        screen.on('display-removed', removed);
        screen.on('display-metrics-changed', changed);
        detach = (): void => {
          clearTimer();
          releaseEscape();
          for (const stop of stops) stop();
          screen.removeListener('display-removed', removed);
          screen.removeListener('display-metrics-changed', changed);
        };
        settle = (value: Outcome): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
      });

      for (const item of planned.targets) {
        const window = new BrowserWindow({ show: false, frame: false, skipTaskbar: true, resizable: false, movable: false, fullscreenable: false, hasShadow: false,
          enableLargerThanScreen: true, backgroundColor: '#000000', x: item.bounds.x, y: item.bounds.y, width: item.bounds.width, height: item.bounds.height,
          // Accept the first click on macOS so window activation does not consume the first drag after crossing displays.
          ...(process.platform === 'darwin' ? { type: 'panel' as const, acceptFirstMouse: true } : {}),
          // Window managers such as GNOME push normal windows below the top bar, offsetting coordinates. Fullscreen covers the bar.
          // Enter fullscreen in onReady after the first frame. Constructor fullscreen reveals hidden windows in that frame.
          // Allow resizing only on Linux because GNOME rejects fullscreen for resizable:false windows.
          ...(process.platform === 'linux' ? { fullscreenable: true, resizable: true } : {}),
          webPreferences: { partition: PARTITION, preload: options.files.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
        windows.push(window);
        overlays.add(window.webContents);
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        window.webContents.on('will-navigate', event => event.preventDefault());
        const contents = window.webContents;
        const onClosed = (): void => {
          overlays.delete(contents);
          cancel('closed');
        };
        const onHidden = (): void => { if (shown) cancel('hidden'); };
        const onMinimized = (): void => { if (shown) cancel('minimized'); };
        const onDestroyed = (): void => {
          overlays.delete(contents);
          cancel('destroyed');
        };
        window.on('closed', onClosed);
        window.on('hide', onHidden);
        window.on('minimize', onMinimized);
        contents.on('destroyed', onDestroyed);
        const previousDetach = detach;
        detach = (): void => {
          previousDetach();
          window.removeListener('closed', onClosed);
          window.removeListener('hide', onHidden);
          window.removeListener('minimize', onMinimized);
          contents.removeListener('destroyed', onDestroyed);
        };
        // Even with enableLargerThanScreen, macOS needs another resize after creation to cover the menu bar.
        window.setBounds(item.bounds);
        // Use a panel above fullscreen windows. Changing process type can permanently hide the Dock icon.
        if (process.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        window.setAlwaysOnTop(true, 'screen-saver');
      }
      const language = uiLanguage();
      Promise.all(windows.map(async (window, index) => {
        await window.loadFile(options.files.page);
        loaded += 1;
        const item = planned.targets[index]!;
        if (window.isDestroyed()) return;
        window.webContents.send('lair:overlay-start', { mode: planned.mode, sourceId: item.sourceId, width: item.width, height: item.height, lang: language, ...(record ? { record: true } : {}), ...(!record && preset?.region ? { crop: preset.region } : {}) });
      })).catch(error => {
        options.log(`capture window failed to start: ${(error as Error)?.message ?? error}`);
        settle({ kind: 'fail', message: t('capture.error.start') });
      });

      const result = await outcome;
      // Remove the picker immediately after selection before awaiting the runtime response.
      cleanup();
      if (result.kind === 'cancel') return { status: 'cancelled' };
      if (result.kind === 'permission') return { status: 'blocked', reason: 'permission' };
      if (result.kind === 'fail') {
        if (recheck && permission() !== 'granted') return { status: 'blocked', reason: 'permission' };
        throw new Error(result.message);
      }
      if (recheck && permission() !== 'granted') return { status: 'blocked', reason: 'permission' };
      if (record) {
        const region = parseRegion(result.value);
        const picked = planned.targets[result.index];
        if (!region || !picked) throw new Error(t('capture.error.frame'));
        return { status: 'picked', target: recordTarget(picked), region };
      }
      const shot = parseShot(result.value);
      if (!shot) throw new Error(t('capture.error.image'));
      const card = await (sink ?? options).addImage(boardId, { original: shot.original, thumb: shot.thumb, pxW: shot.pxW, pxH: shot.pxH, source: SOURCE_OF[kind] });
      return { status: 'added', card };
    } finally {
      cleanup();
    }
  };

  /** Claim owner and acquisition time for busy logs to diagnose lingering claims after canceling long recordings. */
  let holder = { kind: '', since: 0 };
  const logBusy = (want: string): void => {
    options.log(`capture busy: want=${want} holder=${holder.kind} heldMs=${Date.now() - holder.since} picking=${pickingWindows.size}`);
  };

  const captureScreen: CaptureOverlay['captureScreen'] = async (boardId, kind, sourceId, preset, sink) => {
    if (running) { logBusy('photo'); return { status: 'blocked', reason: 'busy' }; }
    running = true;
    holder = { kind: 'photo', since: Date.now() };
    busyNotified = false;
    const before = permission();
    try {
      const result = await run(boardId, kind, sourceId, false, preset, sink);
      // Still captures skip the recording path that returns only source and region.
      if (result.status === 'picked') throw new Error('photo capture returned a record pick');
      return result;
    }
    catch (error) {
      // Initial denial can throw during source lookup or frame acquisition. Show permission guidance in that case.
      if (before === 'not-determined' && permission() !== 'granted') return { status: 'blocked', reason: 'permission' };
      throw error;
    }
    finally {
      running = false;
      busyNotified = false;
    }
  };

  const claim: CaptureOverlay['claim'] = () => {
    if (running) { logBusy('record'); return null; }
    running = true;
    holder = { kind: 'record', since: Date.now() };
    busyNotified = false;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      running = false;
      busyNotified = false;
    };
  };

  const pickRecordSource: CaptureOverlay['pickRecordSource'] = async (boardId, kind, sourceId, preset, sink) => {
    const before = permission();
    try { return await run(boardId, kind, sourceId, true, preset, sink); }
    catch (error) {
      if (before === 'not-determined' && permission() !== 'granted') return { status: 'blocked', reason: 'permission' };
      throw error;
    }
  };

  const listWindows = async (forRecord = false, thumbnails = true): Promise<BoardWindowList> => {
    if (isWayland()) return { picker: 'system' };
    // With thumbnails false, AI actions need only IDs and names. Skip thumbnail generation.
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: thumbnails ? { width: 320, height: 200 } : { width: 0, height: 0 }, fetchWindowIcons: false });
    // Exclude app windows from screenshots. For recording include Lair windows except the picker and bar.
    const own = new Set(BrowserWindow.getAllWindows()
      .filter(window => !window.isDestroyed() && (!forRecord || overlays.has(window.webContents) || recorders.has(window.webContents)))
      .map(window => window.getMediaSourceId()));
    const shown = sources.filter(item => !own.has(item.id));
    listedWindows = new Set(shown.map(item => item.id));
    return { picker: 'list', windows: shown.map(item => ({
      id: item.id, name: item.name,
      thumb: !thumbnails || item.thumbnail.isEmpty() ? null : `data:image/jpeg;base64,${item.thumbnail.toJPEG(70).toString('base64')}`,
    })) };
  };

  const openPermission = async (): Promise<void> => {
    if (process.platform !== 'darwin') return;
    // Request sources once to list unprompted apps as for remote screen access. macOS reports 'denied' before prompting, so request unless granted.
    if (permission() !== 'granted') await screenSources().catch(() => undefined);
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  };

  // ---- Global shortcuts ----

  // Capture and record shortcuts have separate slots of the same shape.
  interface KeySlot {
    config: { enabled: boolean; accelerator: string };
    /** Last valid key persisted to disk. Never write invalid text. */
    saved: string;
    registered: string | null;
    problem: CaptureKeyState['problem'];
  }
  const KEY_NAMES: readonly KeyName[] = ['capture', 'record'];
  const slots: Record<KeyName, KeySlot> = {
    capture: { config: { enabled: true, accelerator: defaultAccelerator('capture') }, saved: defaultAccelerator('capture'), registered: null, problem: null },
    record: { config: { enabled: true, accelerator: defaultAccelerator('record') }, saved: defaultAccelerator('record'), registered: null, problem: null },
  };
  let loaded = false;
  let notified = new Set<string>();
  /** Set when the saved shortcuts could not be read in full, so this run never replaces them. */
  let keepFile = false;

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    type Saved = { enabled?: unknown; accelerator?: unknown };
    const read = (name: KeyName, entry: Saved | null | undefined): boolean => {
      if (!entry || typeof entry.enabled !== 'boolean' || !validAccelerator(entry.accelerator)) return false;
      slots[name].config = { enabled: entry.enabled, accelerator: entry.accelerator };
      slots[name].saved = entry.accelerator;
      return true;
    };
    try {
      // Legacy files omit record. Use the default recording key.
      const saved = readStoredJson(configPath) as Saved & { version?: unknown; record?: Saved | null; notified?: unknown } | null | undefined;
      if (saved === undefined) return;
      let complete = false;
      if (saved?.version === 1) {
        const capture = read('capture', saved);
        const record = saved.record === undefined || saved.record === null || read('record', saved.record);
        complete = capture && record;
        if (Array.isArray(saved.notified)) notified = new Set(saved.notified.filter(key => typeof key === 'string'));
      }
      if (!complete) {
        new StoredFileUnreadableError(configPath);
        keepFile = true;
      }
    } catch { keepFile = true; }
  };

  const keyState = (name: KeyName): CaptureKeyState => {
    const slot = slots[name];
    return { enabled: slot.config.enabled, accelerator: slot.config.accelerator, defaultAccelerator: defaultAccelerator(name), registered: slot.registered !== null, problem: slot.problem };
  };

  /** In-app capture and recording keys held globally elsewhere, in original form. Recheck only blocked keys if unchanged. */
  let taken: string[] = [];
  /** Last checked key set. Avoid registering and releasing working keys repeatedly. */
  let probedFor: string | null = null;

  /** Attribute in-use to a duplicate capture or recording key only if the other slot registered it. If neither succeeded, another app holds it. */
  const sameAsOther = (name: KeyName): boolean => {
    const other = slots[name === 'capture' ? 'record' : 'capture'].registered;
    return other !== null && acceleratorKey(other) === acceleratorKey(slots[name].config.accelerator);
  };

  /** Global shortcuts unavailable because another app registered them first. */
  const globalTaken = (): string[] => KEY_NAMES
    .filter(name => slots[name].problem === 'in-use' && !sameAsOther(name))
    .map(name => slots[name].config.accelerator);

  /**
   * Briefly register and release in-app capture and recording keys globally. Failure indicates another app intercepts them before Lair.
   * Skip Wayland because portal registration is inconclusive. For enabled global shortcut matches, use problem.
   * Check all keys 5 s after startup and on changes. Recheck only blocked keys when reopening settings or registering again.
   */
  const probe = (force = false): void => {
    const keys = options.appKeys?.();
    if (!keys || isWayland()) { taken = []; probedFor = null; return; }
    const enabledOwn = KEY_NAMES.filter(name => slots[name].config.enabled).map(name => acceleratorKey(slots[name].config.accelerator));
    const signature = JSON.stringify([enabledOwn, PROBED_COMMANDS.map(id => keys[id] ?? [])]);
    const retryOnly = !force && signature === probedFor;
    if (retryOnly && !taken.length) return;
    probedFor = signature;
    const own = new Set(enabledOwn);
    const found = new Set<string>();
    const groups = retryOnly ? [taken] : PROBED_COMMANDS.map(id => keys[id] ?? []);
    for (const group of groups) {
      for (const key of group) {
        const accelerator = key.replace(/^CommandOrControl(?=\+)/i, 'CmdOrCtrl');
        if (key.includes(' ') || !validAccelerator(accelerator) || own.has(acceleratorKey(accelerator)) || found.has(key)) continue;
        let free = false;
        try {
          free = globalShortcut.register(accelerator, () => undefined);
          if (free) globalShortcut.unregister(accelerator);
        } catch { free = true; /* Skip unsupported platform accelerators. */ }
        if (!free) found.add(key);
      }
    }
    taken = [...found];
  };

  const state = (refresh = true): CaptureShortcutState => {
    load();
    // Wait for the startup timer before checking. Then monitor key changes and resolved conflicts.
    if (refresh && probedFor !== null) {
      const before = taken;
      probe();
      if (before !== taken) {
        updateNotice();
        retryHeld();
      }
    }
    return { ...keyState('capture'), record: keyState('record'), taken: [...new Set([...globalTaken(), ...taken])] };
  };

  // Serialize settings and conflict resolution writes to the shared temporary file.
  let writing = Promise.resolve();
  const persist = (): Promise<void> => {
    const temporary = `${configPath}.${process.pid}.tmp`;
    const entry = (name: KeyName): { enabled: boolean; accelerator: string } => ({ enabled: slots[name].config.enabled, accelerator: slots[name].saved });
    const data = JSON.stringify({ version: 1, ...entry('capture'), record: entry('record'), notified: [...notified] });
    const next = writing.then(async () => {
      // Refuse inside the chain so automatic saves only log and user saves receive the error.
      if (keepFile) throw new StoredFileUnreadableError(configPath);
      await writeFile(temporary, data, { mode: 0o600 });
      await rename(temporary, configPath);
    });
    writing = next.catch(error => options.log(`capture shortcut save failed: ${error}`));
    return next;
  };

  const notify = (title: string, body: string, onClick?: () => void): void => {
    if (!notificationsSupported()) return;
    const notifyIcon = notificationIconPath();
    const item = new Notification({ title, body, ...(notifyIcon ? { icon: notifyIcon } : {}) });
    if (onClick) item.on('click', onClick);
    item.on('close', () => { if (notification === item) notification = null; });
    notification = item;
    item.show();
  };

  const showBusy = (): void => {
    const windows = [...pickingWindows.keys()].filter(window => !window.isDestroyed());
    if (windows.length) {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      for (const window of windows) window.show();
      const own = windows.find(window => pickingWindows.get(window) === display.id) ?? windows[0];
      own?.focus();
      return;
    }
    // Suppress busy notices before the first picker frame. Repeat shortcuts 0.17 s apart triggered the notice on Windows x64.
    if (pickerPending && Date.now() - pickerSince < PICKER_QUIET_MS) return;
    if (busyNotified) return;
    busyNotified = true;
    notify(t('capture.notify.busyTitle'), t('capture.notify.busyBody'));
  };

  const handleShortcut = async (name: KeyName): Promise<void> => {
    let targetId = 'local';
    let boardId: string | null = null;
    const logResult = (result: string): void => {
      options.log(`capture shortcut: key=${name} target=${targetId} board=${boardId ? 'yes' : 'no'} result=${result}`);
    };
    try {
      // Bind to the foreground workspace target at keypress for both local and remote use.
      const picked = options.shortcutSink?.();
      const sink = picked && { ...picked, addImage: (id: string, input: BoardImageInput) => picked.addImage(id, input, true), addClip: (id: string, file: string) => picked.addClip(id, file, true) };
      targetId = sink?.targetId ?? 'local';
      boardId = targets.get(targetId) ?? null;
      logResult('started');
      if (name === 'record' && options.recording.active()) {
        // Stop only from the target that started recording. Ignore keys from other remote windows.
        if (!options.recording.ownedBy(targetId)) { logResult('blocked:not-owner'); return; }
        await options.recording.stop();
        logResult('stopped');
        return;
      }
      if (!boardId) boardId = (await (sink ?? options).listBoards())[0]?.id ?? null;
      if (!boardId) {
        logResult('blocked:no-board');
        notify(t('capture.notify.noBoardTitle'), t('capture.notify.noBoardBody'));
        return;
      }
      const result = name === 'record'
        ? await options.recording.record(boardId, 'area', sink)
        : await captureScreen(boardId, 'area', undefined, undefined, sink);
      logResult(result.status === 'blocked' ? `${result.status}:${result.reason}` : result.status);
      if (result.status === 'too-short') {
        notify(t('capture.notify.recordShortTitle'), t('capture.notify.recordShortBody', { seconds: BOARD_CLIP_MIN_MS / 1000 }));
        return;
      }
      if (result.status !== 'blocked') return;
      if (result.reason === 'busy') showBusy();
      else if (result.reason === 'permission') notify(t('capture.notify.permissionTitle'), t('capture.notify.permissionBody'), () => { void openPermission().catch(() => undefined); });
      else if (result.reason === 'limit') notify(t('capture.notify.limitTitle'), t('capture.notify.limitBody'));
      else notify(t('capture.notify.unsupportedTitle'), t('capture.notify.unsupportedBody'));
    } catch (error) {
      // Keep a short single-line exception message for diagnostics.
      logResult(`failed:${String((error as Error)?.message ?? error).replace(/[\r\n]+/g, ' ').slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`);
      notify(t(name === 'record' ? 'capture.notify.recordFailedTitle' : 'capture.notify.failedTitle'), t('capture.notify.failedBody', { reason: (error as Error)?.message ?? String(error) }));
    }
  };

  const onShortcut = (): Promise<void> => handleShortcut('capture');
  const onRecordShortcut = (): Promise<void> => handleShortcut('record');

  let retryTimer: NodeJS.Timeout | null = null;
  let started = false;
  const clearRetry = (): void => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const unregister = (name: KeyName): void => {
    const slot = slots[name];
    if (slot.registered === null) return;
    try { globalShortcut.unregister(slot.registered); } catch { /* Already unregistered. */ }
    slot.registered = null;
  };

  const register = (name: KeyName): void => {
    const slot = slots[name];
    const before = slot.problem;
    unregister(name);
    slot.problem = null;
    load();
    const current = slot.config;
    if (!current.enabled) return;
    if (!validAccelerator(current.accelerator)) slot.problem = 'invalid';
    else if (isWayland() && !desktopFileInstalled()) slot.problem = 'unavailable';
    else {
      const other = slots[name === 'capture' ? 'record' : 'capture'].registered;
      if (other !== null && other.toLowerCase() === current.accelerator.toLowerCase()) slot.problem = 'in-use';
      else {
        let ok = false;
        try {
          ok = globalShortcut.register(current.accelerator, () => { void (name === 'record' ? onRecordShortcut() : onShortcut()); });
          if (ok) ok = globalShortcut.isRegistered(current.accelerator);
        } catch {
          ok = false;
        }
        if (ok) slot.registered = current.accelerator;
        else slot.problem = isWayland() ? 'unavailable' : 'in-use';
      }
    }
    const accelerator = current.accelerator.replace(/[\r\n]/g, ' ');
    // Avoid logging identical failures on repeated registration attempts.
    if (!slot.problem || slot.problem !== before) options.log(`capture shortcut register: ${name}=${accelerator} ${slot.problem ? `problem=${slot.problem}` : 'ok'}`);
  };

  // Silently retry global shortcut registration every 30 s while another program such as a Chrome extension holds the key.
  // Reclaim released keys automatically. Recheck only blocked in-app keys for resolution.
  const heldOutside = (): KeyName[] => KEY_NAMES.filter(name => slots[name].problem === 'in-use' && !sameAsOther(name));
  const retryHeld = (): void => {
    if (!heldOutside().length && !taken.length) { clearRetry(); return; }
    if (retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      for (const name of heldOutside()) register(name);
      if (taken.length) probe();
      updateNotice();
      retryHeld();
    }, 30_000);
  };

  // Ignore order and alias differences. Remove resolved conflicts so recurrence triggers a new notice.
  const updateNotice = (savingSettings = false): void => {
    const outside = globalTaken();
    const held = new Map([...outside, ...taken].map(key => [acceleratorKey(key), key]));
    const added = [...held.keys()].filter(key => !notified.has(key));
    if (!added.length && held.size === notified.size) return;
    if (added.length && notificationsSupported()) {
      const keys = added.map(key => keyLabel(held.get(key)!)).join(', ');
      const outsideKeys = new Set(outside.map(acceleratorKey));
      options.log(`capture shortcut taken: ${keys.replace(/[\r\n]/g, ' ')}`);
      const openGeneral = added.some(key => outsideKeys.has(key));
      const body = openGeneral && added.some(key => !outsideKeys.has(key))
        ? t('capture.notify.mixedShortcutTakenBody', {
          outside: added.filter(key => outsideKeys.has(key)).map(key => keyLabel(held.get(key)!)).join(', '),
          inside: added.filter(key => !outsideKeys.has(key)).map(key => keyLabel(held.get(key)!)).join(', '),
        })
        : t(openGeneral ? 'capture.notify.shortcutTakenBody' : 'capture.notify.appShortcutTakenBody', { keys });
      notify(t('capture.notify.shortcutTakenTitle'), body, () => options.showCaptureShortcuts(openGeneral));
    }
    notified = new Set(held.keys());
    if (!savingSettings) void persist();
  };

  /** Release both keys and register sequentially to support swapped bindings. */
  const registerAll = (): void => {
    for (const name of KEY_NAMES) unregister(name);
    for (const name of KEY_NAMES) register(name);
  };

  return {
    captureScreen,
    listWindows,
    permission: permissionForCapture,
    permissionState: permission,
    openPermission,
    setTarget: (boardId, targetId = 'local') => { targets.set(targetId, boardId); },
    claim,
    pickRecordSource,
    allowRecorder,
    shortcutState: state,
    setShortcut: async input => {
      clearRetry();
      load();
      const apply = (name: KeyName, entry: { enabled: unknown; accelerator: unknown }): void => {
        const accelerator = typeof entry.accelerator === 'string' ? entry.accelerator.trim() : '';
        slots[name].config = { enabled: entry.enabled === true, accelerator };
        if (validAccelerator(accelerator)) slots[name].saved = accelerator;
      };
      apply('capture', input);
      // Preserve the current recording key if record is absent.
      if (input.record) apply('record', input.record);
      registerAll();
      // If clearRetry canceled the initial check after an early edit, check the new keys once and report only new conflicts.
      probe(true);
      updateNotice(true);
      retryHeld();
      // Persist settings even if registration fails.
      await persist();
      return state(false);
    },
    startShortcut: () => {
      if (started) return;
      started = true;
      registerAll();
      const retry = KEY_NAMES.filter(name => slots[name].problem === 'in-use');
      // Retry after 5 s to account for startup races with other apps, then group remaining conflicts into one notice.
      retryTimer = setTimeout(() => {
        retryTimer = null;
        for (const name of retry) register(name);
        probe(true);
        updateNotice();
        retryHeld();
      }, 5_000);
    },
    dispose: () => {
      activeCleanup?.();
      clearRetry();
      for (const name of KEY_NAMES) unregister(name);
    },
  };
}
