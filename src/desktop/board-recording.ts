import { BrowserWindow, Menu, nativeImage, screen, Tray, type IpcMainEvent, type NativeImage, type Rectangle } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BoardCard, BoardRecordResult, BoardScreenCaptureKind, BoardScreenCaptureResult, ScreenCapturePermission } from '../shared/board-types';
import { BOARD_CLIP_BUNDLE_MAX_BYTES, type BoardClipHeader } from '../shared/board-video';
import { uiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/capture';
import type { CapturePreset, CaptureSink, RecordPick, RecordRegion, RecordTarget } from './capture-overlay';
import type { IpcRegister } from './ipc-register';
import { holdCaptureEscape } from './capture-escape';
import { openWindowFrame } from './record-window-frame';

// Desktop lifecycle for board video recording.
// The bar window records (src/capture/record-bar.ts). Manage its placement, start, stop, cancellation, display changes and quit here.
// Write completed bundles asynchronously to boards/.incoming/<uuid>.clip for backend board-add-clip. Keep no idle timers or subscriptions.
// Reuse picker channels. overlay-ready signals recording after the first frame, overlay-done returns bytes (null under 1 second), overlay-cancel cancels and overlay-fail reports failure.
const SOURCE_OF: Record<BoardScreenCaptureKind, BoardClipHeader['source']> = { area: 'screen', window: 'window', display: 'display' };
const BAR_WIDTH = 300;
const BAR_HEIGHT = 44;
/** Bar height on save failure (message and button rows). */
const BAR_FAILED_HEIGHT = 84;
const BAR_GAP = 10;
const BAR_MARGIN = 24;
/** Startup timeout for permissions and first frame, longer than the bar's first-frame wait. */
const START_TIMEOUT_MS = 20_000;
/** Bundle timeout after requesting stop. */
const FINISH_TIMEOUT_MS = 60_000;

export interface BoardRecordingOptions {
  on: IpcRegister['on'];
  dataDirectory: string;
  /** Bar page and bridge in dist/capture. */
  files: { page: string; preload: string };
  /** Dedicated session name shared with the picker. */
  partition: string;
  log(line: string): void;
  /** Hold the exclusive capture slot shared with screenshots from selection through save. */
  claim(): (() => void) | null;
  /** Refresh permissions. */
  permission(): ScreenCapturePermission;
  /** Check permissions and card limits, select the source and prompt for a region if needed. */
  pickSource(boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, preset?: CapturePreset, sink?: CaptureSink): Promise<RecordPick | BoardScreenCaptureResult>;
  /** Register display capture access for the bar and return a cleanup function. */
  allowRecorder(contents: Electron.WebContents, pageUrl: string): () => void;
  /** Call backend board-add-clip and announce board changes. */
  addClip(boardId: string, file: string): Promise<BoardCard>;
}

/** Active recording summary. startedAt is the actual start time in ms after the first frame or null during preparation. */
export interface RecordingStatus { boardId: string; kind: BoardScreenCaptureKind; startedAt: number | null; target: RecordTarget; region: RecordRegion | null }
/** AI start result. started means the bar opened and recording began. Other results indicate blocking or cancellation before start. */
export type RecordStart = { status: 'started' } | BoardRecordResult;
/** Awaited save result. retry-needed means the bar holds the failed bundle pending retry or discard. */
export type RecordSaveResult = BoardRecordResult | { status: 'retry-needed' };

export interface BoardRecording {
  /** Select a source, record via the bar and wait through card insertion. */
  record(boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, sink: CaptureSink | undefined, targetId: string): Promise<BoardRecordResult>;
  /** AI actions use a preset without a picker (Wayland uses the system picker without a preset). Resolve on actual start. stopAndWait awaits saving. */
  start(boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, preset: CapturePreset | undefined): Promise<RecordStart>;
  /** Stop and wait through save. Return immediately if idle. */
  stop(): Promise<void>;
  /** Stop and return the card save outcome. Return retry-needed if already awaiting retry or null if idle. */
  stopAndWait(): Promise<RecordSaveResult | null>;
  /** Retry like the bar's save button and await success or failure. Return null unless awaiting retry. */
  retry(): Promise<RecordSaveResult | null>;
  /** Discard the recording. */
  cancel(): void;
  /** Whether the bar is open outside selection and saving. */
  active(): boolean;
  /** Whether saving the bundle or awaiting retry or discard. */
  saving(): boolean;
  /** During saving, only a failed attempt awaiting retry or discard allows cancellation. Active writes cannot be interrupted. */
  retryWaiting(): boolean;
  /** Summary for the recording with an open bar or null. */
  status(): RecordingStatus | null;
  /** Start time of a user-stoppable recording. Absent during selection, preparation, bundling and saving. */
  stoppableAt(): number | null;
  /** Whether selection, recording or saving began on this target. False when idle. */
  ownedBy(targetId: string): boolean;
  /** Discard active recording on quit. */
  dispose(): void;
}

type BarOutcome = { kind: 'bundle'; bytes: Uint8Array } | { kind: 'short' } | { kind: 'cancel' } | { kind: 'fail'; message: string };

interface Bar {
  outcome: Promise<BarOutcome>;
  started(): boolean;
  stopping(): boolean;
  stop(): void;
  cancel(): void;
  /** Show save failure on the bar and await retry or discard. Treat closure and cancellation as discard. */
  askRetry(): Promise<'retry' | 'discard'>;
  /** Answer pending askRetry with a retry. */
  retry(): void;
  /** Release all subscriptions, timers and windows exactly once. */
  close(): void;
}

/** Menu bar and tray red dot (#ff3b30), 32×32 BGRA at scale 2 without antialiasing or macOS template rendering. */
function recordDotImage(): NativeImage {
  const size = 32;
  const buffer = Buffer.alloc(size * size * 4);
  const radius = size / 2 - 3;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - size / 2;
      const dy = y + 0.5 - size / 2;
      if (dx * dx + dy * dy > radius * radius) continue;
      const at = (y * size + x) * 4;
      buffer[at] = 0x30; buffer[at + 1] = 0x3b; buffer[at + 2] = 0xff; buffer[at + 3] = 0xff;
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size, scaleFactor: 2 });
}

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** Place the bar below the region, then above, then bottom center if space is tight. For windows or screens use bottom center on the cursor display. */
function barPosition(target: RecordTarget, region: RecordRegion | null): { x: number; y: number } {
  const bottomCenter = (area: Rectangle): { x: number; y: number } =>
    ({ x: Math.round(area.x + (area.width - BAR_WIDTH) / 2), y: Math.round(area.y + area.height - BAR_HEIGHT - BAR_MARGIN) });
  if (!region) return bottomCenter(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea);
  const bounds = target.bounds;
  const area = screen.getDisplayMatching(bounds).workArea;
  const left = bounds.x + region.x * bounds.width;
  const top = bounds.y + region.y * bounds.height;
  const x = Math.round(clamp(left + (region.w * bounds.width) / 2 - BAR_WIDTH / 2, area.x, area.x + area.width - BAR_WIDTH));
  const below = Math.round(top + region.h * bounds.height + BAR_GAP);
  if (below + BAR_HEIGHT <= area.y + area.height) return { x, y: below };
  const above = Math.round(top - BAR_GAP - BAR_HEIGHT);
  if (above >= area.y) return { x, y: above };
  return bottomCenter(area);
}

/** Show a click-through red border 3px outside the region and return its closer. The cropped recording excludes it. */
function openRegionFrame(target: RecordTarget, region: RecordRegion, log: (message: string) => void): () => void {
  const band = 3;
  const bounds = target.bounds;
  const left = Math.round(bounds.x + region.x * bounds.width);
  const top = Math.round(bounds.y + region.y * bounds.height);
  const width = Math.max(1, Math.round(region.w * bounds.width));
  const height = Math.max(1, Math.round(region.h * bounds.height));
  // Expand by 3px on each side, clip to bounds and omit edges without space.
  const x0 = Math.max(bounds.x, left - band);
  const y0 = Math.max(bounds.y, top - band);
  const x1 = Math.min(bounds.x + bounds.width, left + width + band);
  const y1 = Math.min(bounds.y + bounds.height, top + height + band);
  if (x1 <= x0 || y1 <= y0) return () => undefined;
  const hasLeft = left - band >= bounds.x;
  const hasTop = top - band >= bounds.y;
  const hasRight = left + width + band <= bounds.x + bounds.width;
  const hasBottom = top + height + band <= bounds.y + bounds.height;
  const rl = left - x0;
  const rt = top - y0;
  // Pulse opacity every 2.8 seconds like the AI browser border in app.css, without blur or resizing.
  const line = (css: string): string => `<div class="r" style="position:absolute;background:#ff3b30;${css}"></div>`;
  const parts: string[] = [];
  const spanTop = hasTop ? rt - band : 0;
  const spanHeight = (hasBottom ? rt + height + band : y1 - y0) - spanTop;
  const spanLeft = hasLeft ? rl - band : 0;
  const spanWidth = (hasRight ? rl + width + band : x1 - x0) - spanLeft;
  if (hasTop) parts.push(line(`left:${spanLeft}px;top:${rt - band}px;width:${spanWidth}px;height:2px`));
  if (hasBottom) parts.push(line(`left:${spanLeft}px;top:${rt + height + 1}px;width:${spanWidth}px;height:2px`));
  if (hasLeft) parts.push(line(`left:${rl - band}px;top:${spanTop}px;width:2px;height:${spanHeight}px`));
  if (hasRight) parts.push(line(`left:${rl + width + 1}px;top:${spanTop}px;width:2px;height:${spanHeight}px`));
  const page = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}.r{animation:lair-rec-breathe 2.8s ease-in-out infinite}@keyframes lair-rec-breathe{0%,100%{opacity:.55}50%{opacity:1}}@media (prefers-reduced-motion:reduce){.r{animation:none;opacity:1}}</style>${parts.join('')}`;
  let frame: BrowserWindow | null = null;
  let reveal: NodeJS.Timeout | null = null;
  try {
    frame = new BrowserWindow({
      show: false, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, roundedCorners: false,
      x: x0, y: y0, width: x1 - x0, height: y1 - y0,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      webPreferences: { sandbox: true, contextIsolation: true, javascript: false, spellcheck: false },
    });
    const made = frame;
    made.setIgnoreMouseEvents(true);
    made.setAlwaysOnTop(true, 'screen-saver');
    // Use a panel above fullscreen windows. Changing process type can permanently hide the Dock icon.
    if (process.platform === 'darwin') made.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Avoid exclusion on macOS because active streams keep excluding the border even after reversal, hiding it remotely. Exclude on Windows. Linux ignores this call.
    if (process.platform === 'win32') made.setContentProtection(true);
    void made.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).then(
      () => {
        if (made.isDestroyed()) return;
        if (process.platform === 'darwin') made.setOpacity(0);
        made.showInactive();
        // Stay transparent through the Mac window animation and show after 600 ms to avoid a shrunken border in the first frame.
        if (process.platform === 'darwin') reveal = setTimeout(() => { reveal = null; if (!made.isDestroyed()) made.setOpacity(1); }, 600);
      },
      error => log(`record frame failed to load · ${(error as Error)?.message ?? error}`),
    );
  } catch (error) {
    log(`record frame failed · ${(error as Error)?.message ?? error}`);
  }
  return () => {
    if (reveal) { clearTimeout(reveal); reveal = null; }
    try { if (frame && !frame.isDestroyed()) frame.destroy(); } catch (error) { log(`record frame cleanup failed · ${(error as Error)?.message ?? error}`); }
    frame = null;
  };
}

export function createBoardRecording(options: BoardRecordingOptions): BoardRecording {
  const pageUrl = pathToFileURL(options.files.page).href;
  let current: Bar | null = null;
  /** Bar saving a received bundle or awaiting retry or discard. Release on quit or cancellation. */
  let pending: Bar | null = null;
  /** True only while pending a retry or discard after failure, when cancel can discard. */
  let retrying = false;
  /** Shared failure promise for stopAndWait and retry awaiting the current attempt. Null without waiters. */
  let attempt: { failed: Promise<RecordSaveResult>; fail(): void } | null = null;
  /** Recording summary while the bar is open, matching current. */
  let info: RecordingStatus | null = null;
  /** Full recording promise from selection through save. stopAndWait uses it while the bar exists. */
  let flight: Promise<BoardRecordResult> | null = null;
  /** Originating target ID with the same lifetime as flight. */
  let owner: string | null = null;

  const openBar = (picked: RecordPick, source: BoardClipHeader['source'], onStarted?: () => void): Bar => {
    const position = barPosition(picked.target, picked.region);
    const window = new BrowserWindow({
      show: false, frame: false, skipTaskbar: true, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, hasShadow: true,
      focusable: false, alwaysOnTop: true, acceptFirstMouse: true, backgroundColor: '#1f1f21',
      x: position.x, y: position.y, width: BAR_WIDTH, height: BAR_HEIGHT,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      webPreferences: { partition: options.partition, preload: options.files.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
    });
    const contents = window.webContents;
    const unallow = options.allowRecorder(contents, pageUrl);
    let started = false;
    let settled = false;
    let stopRequested = false;
    let closed = false;
    let closeFrame: (() => void) | null = null;
    let startTimer: NodeJS.Timeout | null = null;
    let finishTimer: NodeJS.Timeout | null = null;
    let settle: (value: BarOutcome) => void = () => undefined;
    /** Present only while awaiting a save failure decision. record-retry requests another save. */
    let decide: ((value: 'retry' | 'discard') => void) | null = null;
    const giveUp = (): void => {
      const resolve = decide;
      decide = null;
      resolve?.('discard');
    };
    const outcome = new Promise<BarOutcome>(resolve => {
      settle = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
    });

    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    window.setAlwaysOnTop(true, 'screen-saver');
    // Use a panel above fullscreen windows. Changing process type can permanently hide the Dock icon.
    if (process.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Keep the bar excluded since bottomCenter in barPosition can overlap screen captures or regions without room above or below. Windows excludes it but macOS ScreenCaptureKit may ignore exclusion.
    // Remote viewers can monitor and stop via the streamed menu bar or tray indicator (red dot, elapsed time and stop menu).
    window.setContentProtection(true);
    let tray: Tray | null = null;
    // The bar cannot take focus, so bind Esc globally only while visible. Let the bar decide based on state.
    // Discard during preparation, recording or save failure. Ignore after stop or save. Decide here before page load or after sending stop.
    let loaded = false;
    const releaseEscape = holdCaptureEscape(() => {
      if (stopRequested && !decide) return;
      if (!loaded || window.isDestroyed()) { settle({ kind: 'cancel' }); giveUp(); return; }
      contents.send('lair:overlay-start', { type: 'escape' });
    }, options.log);

    const mine = (event: IpcMainEvent): boolean => !window.isDestroyed() && event.sender === contents;
    const stopSend = (): void => {
      if (stopRequested) return;
      stopRequested = true;
      if (!finishTimer) finishTimer = setTimeout(() => settle({ kind: 'fail', message: t('capture.record.error.failed') }), FINISH_TIMEOUT_MS);
      if (!window.isDestroyed()) contents.send('lair:overlay-start', { type: 'stop' });
    };
    const onRetry = (): void => {
      const resolve = decide;
      decide = null;
      resolve?.('retry');
    };
    const onReady = (): void => {
      started = true;
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      onStarted?.();
    };
    const onDone = (_event: IpcMainEvent, value: unknown): void => {
      if (value === null) settle({ kind: 'short' });
      else if (value instanceof Uint8Array && value.byteLength > 0) settle({ kind: 'bundle', bytes: value });
      else settle({ kind: 'fail', message: t('capture.record.error.failed') });
    };
    const onCancel = (): void => { settle({ kind: 'cancel' }); giveUp(); };
    const onFail = (_event: IpcMainEvent, message: unknown, detail?: unknown): void => {
      if (typeof detail === 'string' && detail) options.log(`record bar failed: ${detail}`);
      settle({ kind: 'fail', message: typeof message === 'string' && message ? message : t('capture.record.error.failed') });
    };
    // Save progress on display configuration changes. Work area changes alone do not affect coordinates.
    const changed = (_event: unknown, _display: unknown, metrics?: string[]): void => {
      if (Array.isArray(metrics) && metrics.length > 0 && metrics.every(item => item === 'workArea')) return;
      stopSend();
    };
    const stops = [
      options.on('lair:overlay-ready', onReady, mine),
      // Disable cancellation before bundle arrival even on manual bar stop or reaching the recording limit.
      options.on('lair:overlay-busy', () => { stopRequested = true; }, mine),
      options.on('lair:overlay-done', onDone, mine),
      options.on('lair:overlay-cancel', onCancel, mine),
      options.on('lair:overlay-fail', onFail, mine),
      options.on('lair:record-retry', onRetry, mine),
    ];
    // Mirror the bar page's clock title in the menu bar and tooltip without another timer.
    contents.on('page-title-updated', (event, title) => {
      event.preventDefault();
      if (!tray || tray.isDestroyed()) return;
      try {
        if (process.platform === 'darwin') tray.setTitle(title, { fontType: 'monospacedDigit' });
        tray.setToolTip(`${t('capture.record.trayTip')} ${title}`);
      } catch (error) { options.log(`record tray title failed · ${(error as Error)?.message ?? error}`); }
    });
    screen.on('display-removed', changed);
    screen.on('display-metrics-changed', changed);
    window.on('closed', () => { releaseEscape(); settle({ kind: 'cancel' }); giveUp(); });
    startTimer = setTimeout(() => settle({ kind: 'fail', message: t('capture.record.error.timeout') }), START_TIMEOUT_MS);

    window.loadFile(options.files.page).then(() => {
      if (window.isDestroyed() || settled) return;
      loaded = true;
      // Stop before starting if the unloaded bar page cannot receive a stop request.
      if (stopRequested) { settle({ kind: 'cancel' }); return; }
      window.showInactive();
      if (picked.region && !closed && !closeFrame) closeFrame = openRegionFrame(picked.target, picked.region, options.log);
      // Outline the recorded window in red using the region border's cleanup handle.
      if (!picked.region && picked.target.sourceId.startsWith('window:') && !closed && !closeFrame) closeFrame = openWindowFrame(picked.target.sourceId, options.log);
      // Provide a menu bar or tray stop control if the bar is obscured or excluded. Continue recording if setup fails.
      try {
        if (!tray) {
          const made = new Tray(recordDotImage());
          tray = made;
          made.setToolTip(t('capture.record.trayTip'));
          made.setContextMenu(Menu.buildFromTemplate([
            { label: t('capture.record.stopSave'), click: stopSend },
            { label: t('capture.record.cancel'), click: () => settle({ kind: 'cancel' }) },
          ]));
          made.on('click', () => { if (!made.isDestroyed()) made.popUpContextMenu(); });
        }
      } catch (error) { options.log(`record tray failed · ${(error as Error)?.message ?? error}`); }
      contents.send('lair:overlay-start', { type: 'start', sourceId: picked.target.sourceId, width: picked.target.width, height: picked.target.height, crop: picked.region, source, lang: uiLanguage() });
    }).catch(error => {
      options.log(`record bar failed to start: ${(error as Error)?.message ?? error}`);
      settle({ kind: 'fail', message: t('capture.record.error.start') });
    });

    return {
      outcome,
      started: () => started,
      stopping: () => stopRequested,
      stop: stopSend,
      cancel: () => { settle({ kind: 'cancel' }); giveUp(); },
      retry: () => {
        // Lock buttons as on manual retry. Another save-failed restores them.
        if (!closed && decide && !window.isDestroyed()) contents.send('lair:overlay-start', { type: 'saving' });
        onRetry();
      },
      askRetry: () => new Promise<'retry' | 'discard'>(resolve => {
        if (closed || window.isDestroyed()) { resolve('discard'); return; }
        giveUp();
        decide = resolve;
        // Recording ended. Remove indicators including the stop menu and enlarge the bar within screen bounds for the message.
        try { if (tray && !tray.isDestroyed()) tray.destroy(); } catch (error) { options.log(`record tray cleanup failed · ${(error as Error)?.message ?? error}`); }
        tray = null;
        if (closeFrame) { closeFrame(); closeFrame = null; }
        const bounds = window.getBounds();
        const area = screen.getDisplayMatching(bounds).workArea;
        window.setBounds({ x: bounds.x, y: clamp(bounds.y, area.y, Math.max(area.y, area.y + area.height - BAR_FAILED_HEIGHT)), width: BAR_WIDTH, height: BAR_FAILED_HEIGHT });
        contents.send('lair:overlay-start', { type: 'save-failed' });
      }),
      close: () => {
        if (closed) return;
        closed = true;
        giveUp();
        if (startTimer) { clearTimeout(startTimer); startTimer = null; }
        if (finishTimer) { clearTimeout(finishTimer); finishTimer = null; }
        for (const stop of stops) stop();
        releaseEscape();
        screen.removeListener('display-removed', changed);
        screen.removeListener('display-metrics-changed', changed);
        unallow();
        try { if (tray && !tray.isDestroyed()) tray.destroy(); } catch (error) { options.log(`record tray cleanup failed · ${(error as Error)?.message ?? error}`); }
        tray = null;
        if (closeFrame) { closeFrame(); closeFrame = null; }
        if (!window.isDestroyed()) window.destroy();
      },
    };
  };

  /** Write the bundle asynchronously to boards/.incoming and pass its name to the backend. Delete on failure. */
  const save = async (boardId: string, bytes: Uint8Array, sink?: CaptureSink): Promise<BoardCard> => {
    if (bytes.byteLength > BOARD_CLIP_BUNDLE_MAX_BYTES) throw new Error(t('capture.record.error.tooLarge'));
    const name = `${randomUUID()}.clip`;
    const folder = join(options.dataDirectory, 'boards', '.incoming');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, name);
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      return await (sink ?? options).addClip(boardId, name);
    } catch (error) {
      await unlink(path).catch(failure => { if ((failure as NodeJS.ErrnoException)?.code !== 'ENOENT') options.log(`record incoming cleanup failed · ${(failure as Error)?.message ?? failure}`); });
      throw error;
    }
  };

  const recordPicked = async (boardId: string, kind: BoardScreenCaptureKind, picked: RecordPick, onStarted?: () => void, sink?: CaptureSink): Promise<BoardRecordResult> => {
    const meta: RecordingStatus = { boardId, kind, startedAt: null, target: picked.target, region: picked.region };
    const bar = openBar(picked, SOURCE_OF[kind], () => { meta.startedAt = Date.now(); onStarted?.(); });
    current = bar;
    info = meta;
    try {
      let outcome: BarOutcome;
      try { outcome = await bar.outcome; }
      finally { if (current === bar) { current = null; info = null; } }
      switch (outcome.kind) {
        case 'cancel': return { status: 'cancelled' };
        case 'short': return { status: 'too-short' };
        case 'fail':
          // On startup failure refresh permissions to distinguish access problems from general errors.
          if (!bar.started() && options.permission() !== 'granted') return { status: 'blocked', reason: 'permission' };
          throw new Error(outcome.message);
        case 'bundle': {
          // Report oversized bundles immediately since retry cannot help.
          if (outcome.bytes.byteLength > BOARD_CLIP_BUNDLE_MAX_BYTES) throw new Error(t('capture.record.error.tooLarge'));
          // Retain the bar and bundle until saved or discarded. Retry with the same bytes without recording again.
          pending = bar;
          for (;;) {
            try { return { status: 'added', card: await save(boardId, outcome.bytes, sink) }; }
            catch (error) {
              options.log(`record save failed · ${(error as Error)?.message ?? error}`);
              retrying = true;
              try {
                const answer = bar.askRetry();
                attempt?.fail();
                attempt = null;
                if ((await answer) === 'discard') return { status: 'cancelled' };
              }
              finally { retrying = false; }
            }
          }
        }
      }
    } finally {
      if (pending === bar) pending = null;
      // Resolve current waiters through recording completion. Clear the promise before the next recording.
      attempt = null;
      bar.close();
    }
  };

  /** Cover picker or preset through save. Return busy during selection, recording or saving. Call onStarted once when the first frame starts recording. */
  const runRecord = (boardId: string, kind: BoardScreenCaptureKind, sourceId: string | undefined, preset: CapturePreset | undefined, targetId: string, onStarted?: () => void, sink?: CaptureSink): Promise<BoardRecordResult> => {
    if (current) {
      options.log(`record busy: bar=${current.started() ? 'recording' : 'starting'} stopping=${current.stopping()}`);
      return Promise.resolve<BoardRecordResult>({ status: 'blocked', reason: 'busy' });
    }
    const release = options.claim();
    if (!release) return Promise.resolve<BoardRecordResult>({ status: 'blocked', reason: 'busy' });
    const whole = (async (): Promise<BoardRecordResult> => {
      try {
        const picked = await options.pickSource(boardId, kind, sourceId, preset, sink);
        if (picked.status !== 'picked') return picked;
        return await recordPicked(boardId, kind, picked, onStarted, sink);
      } finally { release(); }
    })();
    flight = whole;
    owner = targetId;
    const clear = (): void => { if (flight === whole) { flight = null; owner = null; } };
    whole.then(clear, clear);
    return whole;
  };

  /** Wait for completion or the next save failure, whichever comes first. */
  const saveOutcome = (whole: Promise<BoardRecordResult>): Promise<RecordSaveResult> => {
    if (!attempt) {
      let fail: () => void = () => undefined;
      const failed = new Promise<RecordSaveResult>(resolve => { fail = () => resolve({ status: 'retry-needed' }); });
      attempt = { failed, fail };
    }
    return Promise.race([whole, attempt.failed]);
  };

  return {
    record: (boardId, kind, sourceId, sink, targetId) => runRecord(boardId, kind, sourceId, undefined, targetId, undefined, sink),
    // AI app actions use the local backend.
    start: (boardId, kind, sourceId, preset) => new Promise<RecordStart>((resolve, reject) => {
      // Resolve startup separately from completion. After startup flight tracks saving for stopAndWait.
      runRecord(boardId, kind, sourceId, preset, 'local', () => resolve({ status: 'started' })).then(resolve, error => {
        options.log(`record ended with error · ${(error as Error)?.message ?? error}`);
        reject(error);
      });
    }),
    stop: async () => {
      const bar = current;
      if (!bar) return;
      bar.stop();
      await bar.outcome.then(() => undefined, () => undefined);
    },
    stopAndWait: async () => {
      const bar = current;
      const whole = flight;
      // Join the current save attempt if an earlier stop already started it.
      if (!bar || !whole) return pending === null ? null : retrying ? { status: 'retry-needed' } : whole ? saveOutcome(whole) : null;
      const saved = saveOutcome(whole);
      bar.stop();
      return saved;
    },
    retry: async () => {
      const bar = pending;
      const whole = flight;
      if (!bar || !retrying || !whole) return null;
      const saved = saveOutcome(whole);
      bar.retry();
      return saved;
    },
    cancel: () => { current?.cancel(); pending?.cancel(); },
    active: () => current !== null,
    saving: () => pending !== null,
    retryWaiting: () => pending !== null && retrying,
    status: () => (current !== null && info !== null ? { ...info } : null),
    stoppableAt: () => current && !current.stopping() ? info?.startedAt ?? null : null,
    ownedBy: targetId => owner === targetId,
    dispose: () => {
      // On quit release subscriptions, timers and windows immediately and drop any bundle retained after save failure.
      current?.cancel();
      current?.close();
      pending?.cancel();
      pending?.close();
    },
  };
}
