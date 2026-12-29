/**
 * Remote screen host running in the main process.
 * - Open a hidden capture window in a dedicated session only for viewers. Close it 5 seconds after the last viewer leaves.
 * - Connect the capture window directly to the gateway so video bypasses this process.
 * - Inject input via robotjs 0.9.1 (Node-API prebuild, macOS CGEvent and Windows SendInput). Track held keys and buttons for release on disconnect, takeover or lock.
 * - Route lock screens through external frames. macOS uses desktopCapturer in mac-lock-screen.ts with normal input and cursor handling.
 * - Show the viewing device name over the host screen and block security setting changes in the host window while viewing.
 */
import { app, BrowserWindow, clipboard, desktopCapturer, MessageChannelMain, powerMonitor, screen, session, shell, systemPreferences,
  type DesktopCapturerSource, type Display } from 'electron';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ScreenHostInfo } from '../remote/shared';
import { t } from '../shared/i18n/desktop-remote';
import { SCREEN_CLIPBOARD_MAX, SCREEN_QUALITY_LIMIT, type ScreenButton, type ScreenDisplay, type ScreenDoorIn, type ScreenDoorOut, type ScreenInput,
  type ScreenQuality, type ScreenState, type ScreenWireOut } from '../remote/screen-protocol';
import { wire, type WireText } from '../shared/i18n/wire';
import type { IpcRegister } from './ipc-register';
import type { ScreenSecureDesktop, SecureDesktopConnection, SecureDesktopFrame, SecureDesktopStateEvent } from './mac-lock-screen';
import { X11Text } from './x11-text';

/** Subset of the robotjs prebuild used here. */
interface Robot {
  setMouseDelay(ms: number): void;
  setKeyboardDelay(ms: number): void;
  updateScreenMetrics(): void;
  moveMouse(x: number, y: number): void;
  dragMouse(x: number, y: number, button?: string): void;
  mouseToggle(down: 'down' | 'up', button: string): void;
  mouseClick(button: string, double: boolean): void;
  scrollMouse(x: number, y: number): void;
  getMousePos(): { x: number; y: number };
  keyToggle(key: string, down: 'down' | 'up', modifiers?: string[]): void;
  typeString(text: string): void;
}

/** Keep the original viewer message and include the localized wire message separately. */
interface ScreenProblem { sentence: string; i18n: WireText }
function screenProblem(i18n: WireText, sentence: string): ScreenProblem { return { sentence, i18n }; }
/** ScreenState from src/remote/screen-protocol.ts with optional problemI18n, inputProblemI18n and display labelI18n. */
type HostScreenState = ScreenState;
const SCREEN_LOCKED_VIEW = screenProblem(wire('wireRemote.screen.lockedView'), '연결한 컴퓨터 화면이 잠겨 있어. 연결한 컴퓨터에서 잠금을 풀어야 볼 수 있어.');
const SCREEN_NOT_READABLE = screenProblem(wire('wireRemote.screen.notReadable'), '연결한 컴퓨터가 화면 영상을 열지 못했어. 연결한 컴퓨터에서 Lair를 Windows 관리자 권한으로 실행했다면 일반 권한으로 다시 실행해 줘.');
const SCREEN_RECORD_DENIED = screenProblem(wire('wireRemote.screen.recordDenied'), '연결한 컴퓨터에 화면 기록 권한이 없어. 연결한 컴퓨터 앞에서 시스템 설정 > 개인정보 보호 및 보안 > 화면 및 시스템 오디오 녹화에서 Lair를 켜 줘.');

interface Options {
  on: IpcRegister['on'];
  log(line: string): void;
  /** Send to the gateway. */
  send(message: ScreenDoorIn): void;
  /** Pass one capture channel endpoint to the gateway. Return false if absent. */
  sendPort(port: Electron.MessagePortMain): boolean;
  /** Block host window credential changes during control sessions. */
  setControlLocked(locked: boolean): void;
  /** Refresh host settings when the viewer or permissions change. */
  changed(): void;
  /** Wait for the host window to render the control lock and hide secrets before the first frame. */
  lockShown(): Promise<void>;
  /** Before reading the clipboard, wait for pending connection password copies and the clear scheduled on lock. */
  clipboardSettled(): Promise<void>;
  /** Block streaming if the local renderer has crashed and cannot hide secrets. Assume it is alive if this check is absent. */
  windowCrashed?(): boolean;
  /** Optional macOS lock screen frame connection. Preserve normal behavior on Linux and portable builds without it. */
  secureDesktop?: ScreenSecureDesktop;
}

const MODIFIERS: Record<string, { key: string; flag: string }> = {
  ShiftLeft: { key: 'shift', flag: 'shift' }, ShiftRight: { key: 'right_shift', flag: 'shift' },
  ControlLeft: { key: 'control', flag: 'control' }, ControlRight: { key: 'right_control', flag: 'control' },
  AltLeft: { key: 'alt', flag: 'alt' }, AltRight: { key: 'right_alt', flag: 'alt' },
  MetaLeft: { key: 'command', flag: 'command' }, MetaRight: { key: 'command', flag: 'command' }, OSLeft: { key: 'command', flag: 'command' }, OSRight: { key: 'command', flag: 'command' },
};

const NAMED: Record<string, string> = {
  Enter: 'enter', NumpadEnter: 'enter', Backspace: 'backspace', Delete: 'delete', Tab: 'tab', Escape: 'escape', Space: 'space',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown',
  Insert: 'insert', PrintScreen: 'printscreen', ContextMenu: 'menu',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/',
  NumpadAdd: 'numpad_+', NumpadSubtract: 'numpad_-', NumpadMultiply: 'numpad_*', NumpadDivide: 'numpad_/', NumpadDecimal: 'numpad_.', NumLock: 'numpad_lock',
  AudioVolumeMute: 'audio_mute', AudioVolumeDown: 'audio_vol_down', AudioVolumeUp: 'audio_vol_up',
};

/** Map KeyboardEvent.code to robotjs names. Exclude input method switches such as CapsLock and Hangul. */
function keyName(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `numpad_${code.slice(6)}`;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
  return NAMED[code] ?? null;
}

// Thresholds for dropping stalled native video to 1080p on slow links (maximum bitrate, exclusive FPS ceiling, minimum keyframes and consecutive samples).
const SLOW_ORIGINAL = { bitrate: 2_000_000, fps: 3, keys: 2, streak: 3 };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const html = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

export class ScreenHost {
  private current: { session: number; deviceId: string; deviceName: string } | null = null;
  private capture: BrowserWindow | null = null;
  private captureLoaded = false;
  private indicator: BrowserWindow | null = null;
  private indicatorNotReadable = false;
  private stopTimer: NodeJS.Timeout | null = null;
  private cursorTimer: NodeJS.Timeout | null = null;
  private lockWakeTimer: NodeJS.Timeout | null = null;
  private lastCursor = '';
  private layout = 1;
  /** Monitor layout and display at capture startup determine whether the capture window is reusable. */
  private streamView: { layout: number; displayId: string | null } | null = null;
  private displayId: string | null = null;
  private quality: ScreenQuality = 'original';
  private problem: string | null = null;
  private captureProblem: ScreenProblem | null = null;
  private encoder: { kind: ScreenState['encoder']; name: string | null } = { kind: 'unknown', name: null };
  private size: ScreenState['size'] = null;
  private screenLocked = false;
  private pendingSource: DesktopCapturerSource | null = null;
  private robot: Robot | null | undefined;
  private readonly x11Text = new X11Text();
  private readonly buttons = new Set<ScreenButton>();
  private readonly keys = new Map<string, string>();
  /** Increment on each releaseAll to detect releases while input waits. */
  private releaseGeneration = 0;
  /** Count guest release-all messages before queueing. */
  private releaseReceived = 0;
  private readonly modifiers = new Map<string, { key: string; flag: string }>();
  private noticed = new Set<string>();
  private restartTimer: NodeJS.Timeout | null = null;
  private portReconnectTimer: NodeJS.Timeout | null = null;
  /** Per-viewing-session restart budget for encoder failure or input stream termination. */
  private captureRestartBudget = 2;
  /** Consecutive 5-second samples with positive FPS (6 means 30 seconds). */
  private stableStatsStreak = 0;
  /** Whether network conditions may lower quality because the user has made no explicit choice. */
  private qualityAuto = true;
  /** The current viewer cannot decode original video. Cleared for each viewer and by an explicit quality choice. */
  private viewerLimited = false;
  /** Consecutive 5-second samples indicating that native quality is too demanding. */
  private slowStreak = 0;
  /** Prevent reuse after input ends or recovery is exhausted until a new run starts. */
  private captureRecoveryExhausted = false;
  /** Charge only once for restarts scheduled in the same run. */
  private captureRestartScheduled = false;
  /** Increment the run ID on startStream and source changes. Ignore reports from earlier runs. */
  private captureRun = 0;
  /** Lock screen connection while viewing. secureReady indicates readiness. */
  private secureClient: SecureDesktopConnection | null = null;
  private secureReady = false;
  /** Last worker security state (locked or input desktop other than Default). */
  private secureSeen = false;
  /** Whether capture uses the external service. Only syncSource changes this. */
  private secureActive = false;
  /** External capture rectangle in virtual desktop physical pixels for normalizing cursor coordinates to 0–1. */
  private secureRect: { x: number; y: number; width: number; height: number } | null = null;
  private secureFirstFrame = false;
  /** One frame awaiting done from the capture window. */
  private frameInFlight: { run: number; frameId: number } | null = null;
  private framePort: Electron.MessagePortMain | null = null;
  /** Retry the service connection every 5 seconds while viewing. Clear on end and shutdown. */
  private secureReconnectTimer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  /** Track whether input resumed after clearing the clipboard during this lock. Log once. */
  private inputOpened = false;
  private readonly partition = session.fromPartition('lair-screen');
  private readonly pageUrl: string;

  constructor(private readonly options: Options, private readonly files: { page: string; preload: string; native: string }) {
    this.pageUrl = pathToFileURL(files.page).href;
    // Install display and permission handlers only in the dedicated session. Allow capture only from the capture window's main frame at this URL.
    this.partition.setPermissionRequestHandler((contents, permission, callback, details) => {
      const media = details as Electron.MediaAccessPermissionRequest;
      const mine = contents === this.capture?.webContents && details.requestingUrl === this.pageUrl;
      // Electron 44 sends an empty media type for desktop capture because it is neither video nor audio. Reject audio.
      callback(mine && (permission === 'display-capture' || (permission === 'media' && !(media.mediaTypes ?? []).includes('audio'))));
    });
    this.partition.setPermissionCheckHandler((contents, permission) => (permission === 'media' || permission === 'display-capture') && contents === this.capture?.webContents);
    this.partition.setDisplayMediaRequestHandler((request, callback) => {
      if (!this.capture || request.frame !== this.capture.webContents.mainFrame || !this.pendingSource) { callback({}); return; }
      callback({ video: this.pendingSource });
    }, { useSystemPicker: false });
    options.on('lair:screen-capture', (_event, message: unknown) => {
      this.onCaptureReport(message as { t?: string; [key: string]: unknown });
    }, event => Boolean(this.capture) && event.sender === this.capture!.webContents);
    const displaysChanged = (_event?: unknown, _display?: unknown, changed?: string[]) => {
      // Dock and menu bar changes affect only the work area. Keep the layout version when coordinates stay unchanged.
      if (changed && !changed.some(item => item === 'bounds' || item === 'scaleFactor' || item === 'rotation')) return;
      this.layout++;
      if (screenTestPattern()) {
        if (this.current) this.scheduleRestart(300);
        this.pushState();
        return;
      }
      this.robot?.updateScreenMetrics();
      const displays = screen.getAllDisplays();
      if (this.displayId && !displays.some(item => String(item.id) === this.displayId)) this.displayId = null;
      // The captured display may have changed. Recapture triggers a size report from the capture window and advances the generation.
      if (this.current) this.scheduleRestart(300);
      this.pushState();
    };
    screen.on('display-added', displaysChanged);
    screen.on('display-removed', displaysChanged);
    screen.on('display-metrics-changed', displaysChanged);
    powerMonitor.on('lock-screen', () => { this.screenLocked = true; this.releaseAll(); this.syncSource(); this.pushState(); });
    // When the service source is active, let syncSource schedule the return to normal capture to avoid duplicate timers.
    powerMonitor.on('unlock-screen', () => { this.screenLocked = false; if (this.captureProblem === SCREEN_LOCKED_VIEW) this.captureProblem = null; this.syncSource(); if (this.current && !this.secureActive) this.scheduleRestart(500); this.pushState(); });
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private permissions(): { screen: ScreenHostInfo['screenPermission']; input: boolean } {
    const info = screenPermissionInfo();
    return { screen: info.screenPermission, input: info.inputPermission };
  }

  /** Allow Linux input only under X11. Wayland or a missing DISPLAY can crash robotjs with a null display. Return null when allowed. */
  private linuxInputBlock(): ScreenProblem | null {
    if (process.platform !== 'linux') return null;
    if (process.env.XDG_SESSION_TYPE === 'wayland') return screenProblem(wire('wireRemote.screen.waylandViewOnly'), '연결한 컴퓨터가 Wayland 세션이라 조작은 못 하고 보기만 돼. 원격 입력은 X11 세션에서만 쓸 수 있어.');
    if (!process.env.DISPLAY) return screenProblem(wire('wireRemote.screen.noDisplay'), '연결한 컴퓨터에서 X11 화면(DISPLAY)을 찾지 못해 조작은 못 하고 보기만 돼.');
    return null;
  }

  /** Check OS idle state for missed lock events. Treat query errors as unlocked. */
  private hostLocked(): boolean {
    if (this.screenLocked) return true;
    try { return powerMonitor.getSystemIdleState(60) === 'locked'; } catch { return false; }
  }

  private static readonly ROBOT_LOAD_PROBLEM = screenProblem(wire('wireRemote.screen.inputPartsFailed'), '연결한 컴퓨터의 입력 부품을 불러오지 못해 조작할 수 없어.');

  info(): ScreenHostInfo {
    return { ...screenPermissionInfo(), viewer: this.current?.deviceName ?? null };
  }

  private displayList(): ScreenDisplay[] {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((item, index) => ({ id: String(item.id), label: item.label ||
        /* i18n-keep: Legacy fallback text. Newer views use the matching localized key. */ `화면 ${index + 1}`, ...(item.label ? {} : { labelI18n: wire('wireRemote.screen.displayLabel', { n: index + 1 }) }),
      bounds: { ...item.bounds }, scale: item.scaleFactor, primary: item.id === primary }));
  }

  private targetDisplay(): Display {
    const displays = screen.getAllDisplays();
    return displays.find(item => String(item.id) === this.displayId) ?? screen.getPrimaryDisplay();
  }

  /** The chosen quality under the current viewer's decode limit. */
  private effectiveQuality(): ScreenQuality { return this.viewerLimited && this.quality === 'original' ? '1080p' : this.quality; }

  private state(): HostScreenState {
    if (screenTestPattern()) {
      // Test video skips OS display and permission queries.
      const problem = this.captureProblem;
      return {
        displays: [{ id: 'test-pattern', label:
          /* i18n-keep: Legacy fallback text. Newer views use the matching localized key. */ '시험 영상', labelI18n: wire('wireRemote.screen.testPatternLabel'), bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scale: 1, primary: true } ],
        layout: this.layout, displayId: 'test-pattern', quality: '1080p', problem: problem?.sentence ?? this.problem, ...(problem ? { problemI18n: problem.i18n } : {}), inputProblem: null,
        encoder: this.encoder.kind, encoderName: this.encoder.name, size: this.size, hostOs: process.platform,
      };
    }
    const permissions = this.permissions();
    let problem = this.captureProblem;
    if (process.platform === 'darwin' && (permissions.screen === 'denied' || permissions.screen === 'restricted')) problem = SCREEN_RECORD_DENIED;
    // Service capture delegates input to the worker, bypassing robotjs and Linux input restrictions.
    const inputProblem: ScreenProblem | null = this.linuxInputBlock() ? this.linuxInputBlock()
      : this.robot === null ? ScreenHost.ROBOT_LOAD_PROBLEM
      : permissions.input ? null : screenProblem(wire('wireRemote.screen.noAccessibilityView'), '연결한 컴퓨터에 손쉬운 사용 권한이 없어 조작은 못 하고 보기만 돼. 연결한 컴퓨터 앞에서 시스템 설정 > 개인정보 보호 및 보안 > 손쉬운 사용에서 Lair를 켜 줘.');
    return { displays: this.displayList(), layout: this.layout, displayId: String(this.targetDisplay().id), quality: this.effectiveQuality(),
      problem: problem?.sentence ?? this.problem, ...(problem ? { problemI18n: problem.i18n } : {}),
      inputProblem: inputProblem?.sentence ?? null, ...(inputProblem ? { inputProblemI18n: inputProblem.i18n } : {}),
      encoder: this.encoder.kind, encoderName: this.encoder.name, size: this.size, hostOs: process.platform };
  }

  private pushState(): void {
    this.options.send({ kind: 'screen-state', state: this.state() });
  }

  private notice(key: string, text: ScreenProblem): void {
    if (!this.current || this.noticed.has(key)) return;
    this.noticed.add(key);
    this.options.send({ kind: 'screen-event', session: this.current.session, message: { t: 'notice', message: text.sentence, i18n: text.i18n } });
  }

  // -------------------------------------------------------------------------
  // Gateway messages
  // -------------------------------------------------------------------------

  onDoor(message: ScreenDoorOut): void {
    if (message.kind === 'screen-open') { this.open(message.session, message.deviceId, message.deviceName); return; }
    if (message.kind === 'screen-close') { if (this.current?.session === message.session) this.end(); return; }
    if (message.kind === 'screen-port-broken') { this.onPortBroken('door'); return; }
    if (message.kind === 'screen-command' && this.current?.session === message.session) {
      // Process in arrival order so clipboard writes finish before paste keystrokes.
      const command = message.command;
      // A queued release cannot interrupt active typing or queued input. Capture the release count on arrival so release immediately makes stale() true for earlier inputs.
      if (command.t === 'input' && command.event.kind === 'release-all') this.releaseReceived++;
      const received = this.releaseReceived;
      this.chain = this.chain.then(() => { if (this.current?.session === message.session) return this.command(command, received); })
        .catch(error => this.options.log(`원격 화면 · 명령을 처리하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** The gateway started or restarted. Reconnect any existing capture window. */
  doorReady(): void {
    this.pushState();
    if (this.capture && this.captureLoaded) this.connectPort();
  }

  /** Gateway exit ends the viewing session. */
  doorGone(): void { if (this.current) this.end(); }

  private open(sessionId: number, deviceId: string, deviceName: string): void {
    // Another device took over. Release all inputs held by the previous session.
    if (this.current) this.releaseAll();
    this.current = { session: sessionId, deviceId, deviceName };
    this.noticed = new Set();
    this.captureRestartBudget = 2;
    this.stableStatsStreak = 0;
    this.slowStreak = 0;
    // Recapture below if a reused window still runs at the previous viewer's limit.
    const wasLimited = this.viewerLimited;
    this.viewerLimited = false;
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    this.options.setControlLocked(true);
    this.inputOpened = false;
    const cleared = this.options.clipboardSettled();
    this.showIndicator(deviceName);
    if (!screenTestPattern()) this.startCursor();
    this.options.log(`원격 화면 · ${deviceName}이(가) 보기 시작했어(세션 ${sessionId}).`);
    this.pushState();
    this.options.changed();
    // Wait for masking and the clipboard clear scheduled on lock to prevent password exposure in the first frame or premature input.
    void Promise.all([this.options.lockShown(), cleared]).then(() => {
      if (this.current?.session !== sessionId) return;
      // A crashed renderer cannot mask secrets. Reject video until the renderer reloads and a new connection can proceed normally.
      if (this.options.windowCrashed?.()) {
        this.options.log(`원격 화면 · 창 화면이 멈춰 있어 보기를 거절했어(세션 ${sessionId}).`);
        this.options.send({ kind: 'screen-kick', message:
          /* i18n-keep: Legacy fallback text. Newer views use the matching localized key. */ '연결한 컴퓨터의 Lair 화면이 멈춰 원격 화면을 열 수 없어. 화면이 다시 불러와지면 다시 연결해 줘.', i18n: wire('wireRemote.screen.windowCrashed') });
        return;
      }
      this.options.log(`원격 화면 · 잠금 비우기 뒤에 첫 영상을 허용했어(세션 ${sessionId}).`);
      this.options.send({ kind: 'screen-ready', session: sessionId });
    });
    // Avoid reusing capture windows after input ends or recovery is exhausted.
    if (this.captureRecoveryExhausted) this.stopCapture();
    // Recapture on reuse if monitors or layout changed while idle. Stale layout metadata prevents the guest from unblocking input.
    const stale = !this.streamView || this.streamView.layout !== this.layout || this.streamView.displayId !== this.displayId;
    if (this.capture && this.captureLoaded) { if (!this.size || this.captureProblem || stale || wasLimited) this.scheduleRestart(0); }
    else this.ensureCapture();
    this.openSecure();
  }

  // -------------------------------------------------------------------------
  private openSecure(): void {
    if (!this.options.secureDesktop || screenTestPattern()) return;
    this.connectSecure();
    if (!this.secureReconnectTimer) this.secureReconnectTimer = setInterval(() => { if (this.current) this.connectSecure(); }, 5000);
  }

  private connectSecure(): void {
    const link = this.options.secureDesktop;
    if (!link || this.secureClient || !this.current) return;
    // Ignore callbacks unless this connection is still current.
    const live = () => this.secureClient === client;
    const client: SecureDesktopConnection = link.create({
      onState: state => { if (live()) this.onSecureState(state); },
      onFrame: frame => { if (live()) this.onSecureFrame(frame); },
      onClosed: () => { if (live()) this.onSecureClosed(); },
    });
    this.secureClient = client;
    this.secureReady = false;
    void client.connect('session').then(result => {
      if (!live()) { client.close(); return; }
      if (!result.ok) {
        client.close();
        this.secureClient = null;
        return;
      }
      if (!this.current) { client.close(); this.secureClient = null; return; }
      this.secureReady = true;
      // A STATE in the same chunk as the proof arrived before readiness and did not trigger a switch.
      this.syncSource();
    }, () => { if (live()) { client.close(); this.secureClient = null; } });
  }


  /** Clear the service connection and retry timer on end or shutdown. Reset service capture history to recapture next time. */
  private closeSecure(): void {
    if (this.secureReconnectTimer) { clearInterval(this.secureReconnectTimer); this.secureReconnectTimer = null; }
    const client = this.secureClient;
    this.secureClient = null;
    this.secureReady = false;
    this.secureSeen = false;
    this.frameInFlight = null;
    this.secureRect = null;
    if (this.secureActive) { this.secureActive = false; this.captureRun++; this.streamView = null; }
    client?.close();
  }

  /** Whether this connection uses normal robotjs input and cursor polling for macOS lock screen frames. */

  private onSecureState(state: SecureDesktopStateEvent): void {
    this.secureSeen = state.secure;
    this.syncSource();
  }

  /**
   * Centralize source changes from worker STATE and lock or unlock events. Skip unchanged sources.
   * Normal switches preserve the restart budget. Clear captureRecoveryExhausted, captureRestartScheduled and the restart timer on switch.
   */
  private syncSource(): void {
    const want = Boolean(this.current && this.secureClient && this.secureReady && this.secureSeen);
    if (want === this.secureActive) return;
    this.secureActive = want;
    // Invalidate pending starts and reports from the old source.
    this.captureRun++;
    this.frameInFlight = null;
    this.releaseAll();
    if (want) {
      this.captureProblem = null;
      this.captureRecoveryExhausted = false;
      this.captureRestartScheduled = false;
      if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
      this.secureFirstFrame = false;
      // Start external capture immediately in an existing window or create one and let startStream handle did-finish-load.
      if (this.capture && this.captureLoaded) void this.startStream(); else this.ensureCapture();
    } else {
      this.secureRect = null;
      this.secureClient?.stop();
      if (this.current) {
        this.scheduleRestart(300);
        if (!screenTestPattern()) this.startCursor();
      }
    }
    this.pushState();
  }

  /** On service disconnect, clear secure state and show the lock message if locked or restart normal capture otherwise. */
  private onSecureClosed(): void {
    const was = this.secureActive;
    this.secureClient = null;
    this.secureReady = false;
    this.secureSeen = false;
    this.frameInFlight = null;
    if (!was) return;
    this.secureActive = false;
    this.secureRect = null;
    this.captureRun++;
    if (!this.current) return;
    if (this.hostLocked()) this.captureProblem = SCREEN_LOCKED_VIEW;
    else this.scheduleRestart(300);
    if (!screenTestPattern()) this.startCursor();
    this.pushState();
  }

  /** Forward worker frames to the capture window port. Keep one in flight and send NEXT only after done. */
  private onSecureFrame(frame: SecureDesktopFrame): void {
    const port = this.framePort;
    if (!this.secureActive || !port || this.frameInFlight) return;
    this.frameInFlight = { run: this.captureRun, frameId: frame.frameId };
    port.postMessage({ t: 'frame', run: this.captureRun, frameId: frame.frameId, width: frame.width, height: frame.height, data: frame.data });
    if (!this.secureFirstFrame) {
      this.secureFirstFrame = true;
      this.captureProblem = null;
      this.pushState();
    }
  }

  /** Request another frame when the window acknowledges consuming or discarding the expected frame. */
  private onFrameDone(data: unknown): void {
    const done = data as { t?: unknown; run?: unknown; frameId?: unknown } | null;
    const flight = this.frameInFlight;
    if (!done || done.t !== 'done' || !flight || done.run !== flight.run || done.frameId !== flight.frameId) return;
    this.frameInFlight = null;
    if (this.secureActive) this.secureClient?.next();
  }

  /** Replace the frame port whenever a capture window opens. Close the old port, clear pending state and request the next frame again. */
  private connectFramePort(win: BrowserWindow): void {
    if (!this.options.secureDesktop) return;
    this.closeFramePort();
    if (win.isDestroyed()) return;
    const { port1, port2 } = new MessageChannelMain();
    win.webContents.postMessage('lair:screen-frames-port', null, [port1]);
    port2.on('message', event => { if (this.framePort === port2) this.onFrameDone(event.data); });
    port2.start();
    this.framePort = port2;
    if (this.secureActive) this.secureClient?.next();
  }

  private closeFramePort(): void {
    const port = this.framePort;
    this.framePort = null;
    this.frameInFlight = null;
    if (port) { port.removeAllListeners(); port.close(); }
  }

  private end(): void {
    const ended = this.current;
    this.clearPortReconnectTimer();
    this.captureRestartBudget = 2;
    this.stableStatsStreak = 0;
    this.slowStreak = 0;
    this.releaseAll();
    this.clearX11Rows();
    this.current = null;
    this.closeSecure();
    this.stopCursor();
    this.hideIndicator();
    this.options.setControlLocked(false);
    this.options.changed();
    if (ended) {
      this.options.log(`원격 화면 · ${ended.deviceName}이(가) 보기를 끝냈어.`);
      this.options.send({ kind: 'screen-cleanup-done', session: ended.session });
    }
    // Close 5 seconds after the last viewer leaves. Cancel on reconnect.
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      if (this.current) return;
      this.stopCapture();
      // Restore network-limited quality only after capture stops. A reconnect within 5 seconds still uses 1080p and must not display native quality.
      if (this.qualityAuto) this.quality = 'original';
    }, 5000);
  }

  private async command(command: Extract<ScreenDoorOut, { kind: 'screen-command' }>['command'], received: number): Promise<void> {
    switch (command.t) {
      case 'input': {
        // Wait for the clipboard clear scheduled on lock. Development builds lack Accessibility permission and cannot inject input even here.
        const sessionId = this.current?.session;
        await this.options.clipboardSettled();
        if (!sessionId || this.current?.session !== sessionId) return;
        if (!this.inputOpened) {
          this.inputOpened = true;
          this.options.log(`원격 화면 · 잠금 비우기 뒤에 입력을 허용했어(세션 ${sessionId}).`);
        }
        if (screenTestPattern()) return;
        await this.input(command.layout, command.displayId, command.event, received);
        return;
      }
      case 'select':
        if (screenTestPattern()) { this.pushState(); return; }
        if (!screen.getAllDisplays().some(item => String(item.id) === command.displayId)) return;
        if (this.displayId === command.displayId && this.size && !this.captureProblem) return;
        this.releaseAll();
        this.displayId = command.displayId;
        this.scheduleRestart(0);
        this.pushState();
        return;
      case 'quality':
        if (screenTestPattern()) { this.pushState(); return; }
        if (command.fallback) {
          // Limit this viewer only. The restarted stream starts a new generation, which the viewer waits for.
          this.viewerLimited = true;
          this.options.log('원격 화면 · 보는 쪽이 원본 영상을 풀지 못해 이번 연결은 1080p로 낮춰 다시 시작한다');
        } else {
          this.viewerLimited = false;
          this.quality = command.quality;
          // Never automatically lower or restore an explicit quality choice.
          this.qualityAuto = false;
        }
        this.scheduleRestart(0);
        this.pushState();
        return;
      case 'clipboard-get': {
        const sessionId = this.current!.session;
        await this.options.clipboardSettled();
        const text = await clipboard.readText();
        if (this.current?.session !== sessionId) return;
        if (text.length > SCREEN_CLIPBOARD_MAX) { this.options.send({ kind: 'screen-event', session: sessionId, message: { t: 'notice', message:
        /* i18n-keep: Legacy fallback text. Newer views use the matching localized key. */ '연결한 컴퓨터 클립보드 글이 너무 길어(1MiB 넘음) 가져오지 않았어.', i18n: wire('wireRemote.screen.clipboardTooLong') } }); return; }
        this.options.send({ kind: 'screen-event', session: sessionId, message: { t: 'clipboard', text } });
        return;
      }
      case 'clipboard-set': await clipboard.writeText(command.text); return;
    }
  }

  // -------------------------------------------------------------------------
  // Capture window
  // -------------------------------------------------------------------------

  private ensureCapture(): void {
    if (this.capture) return;
    this.captureLoaded = false;
    this.size = null;
    this.captureProblem = null;
    this.encoder = { kind: 'unknown', name: null };
    const win = new BrowserWindow({
      show: false, width: 320, height: 200, skipTaskbar: true, focusable: false, title:
        /* i18n-keep: The capture window title is invisible because show is false. */ 'Lair 원격 화면 찍기',
      webPreferences: { partition: 'lair-screen', preload: this.files.preload, contextIsolation: true, sandbox: true, nodeIntegration: false,
        // Support long-running hidden capture. Electron 44 enables throttling by default.
        backgroundThrottling: false, spellcheck: false },
    });
    this.capture = win;
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('render-process-gone', (_event, details) => {
      this.options.log(`원격 화면 찍기 창이 사라졌어(${details.reason}).`);
      if (this.capture === win) { this.capture = null; this.captureLoaded = false; this.closeFramePort(); }
      if (!win.isDestroyed()) win.destroy();
      if (this.current) { this.captureProblem = screenProblem(wire('wireRemote.screen.captureStalled'), '연결한 컴퓨터의 화면 찍기가 멈춰 다시 켜는 중이야.'); this.pushState(); setTimeout(() => { if (this.current) this.ensureCapture(); }, 1000); }
    });
    win.webContents.on('console-message', details => { if (details.level === 'error') this.options.log(`원격 화면 찍기 · ${details.message}`); });
    win.on('closed', () => { if (this.capture === win) { this.capture = null; this.captureLoaded = false; this.closeFramePort(); } });
    win.webContents.once('did-finish-load', () => {
      if (this.capture !== win) return;
      this.captureLoaded = true;
      this.watchEncoder(win);
      this.connectPort();
      this.connectFramePort(win);
      if (this.current) void this.startStream();
    });
    void win.loadURL(this.pageUrl).catch(error => this.options.log(`원격 화면 찍기 창을 싣지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  private connectPort(): void {
    const win = this.capture;
    if (!win || win.isDestroyed()) return;
    const { port1, port2 } = new MessageChannelMain();
    win.webContents.postMessage('lair:screen-port', null, [port1]);
    if (this.options.sendPort(port2)) {
      // Cancel the recovery deadline only when that attempt succeeds. Leave no timer running after success.
      if (this.portReconnectTimer) this.clearPortReconnectTimer();
    } else port2.close();
  }

  private clearPortReconnectTimer(): void {
    if (this.portReconnectTimer) { clearTimeout(this.portReconnectTimer); this.portReconnectTimer = null; }
  }

  /** End viewing if the broken channel between capture window and gateway cannot reconnect within 3 seconds. */
  private onPortBroken(source: 'capture' | 'door'): void {
    if (!this.current) return;
    this.options.log(`원격 화면 · 통로 끊김(${source === 'capture' ? '찍기' : '문'})`);
    if (!this.portReconnectTimer) {
      this.portReconnectTimer = setTimeout(() => {
        this.portReconnectTimer = null;
        if (!this.current) return;
        this.options.log('원격 화면 · 통로를 다시 잇지 못해 보기를 끝냈어.');
        this.options.send({ kind: 'screen-kick', message:
          /* i18n-keep: Legacy fallback text. Newer views use the matching localized key. */ '화면 통로가 끊겨 원격 화면을 닫았어.', i18n: wire('wireRemote.screen.pathClosed') });
      }, 3000);
    }
    this.connectPort();
  }

  /**
   * Report hardware encoding only when supported by the encoder name in Chromium media logs (DevTools Media panel).
   * Leave the status unknown without evidence.
   */
  private watchEncoder(win: BrowserWindow): void {
    const debug = win.webContents.debugger;
    try { debug.attach('1.3'); } catch (error) { this.options.log(`원격 화면 · 미디어 기록을 붙이지 못했어 · ${error instanceof Error ? error.message : String(error)}`); return; }
    debug.on('message', (_event, method, params: { properties?: Array<{ name?: string; value?: string }> }) => {
      if (method !== 'Media.playerPropertiesChanged' || !Array.isArray(params?.properties)) return;
      let changed = false;
      for (const property of params.properties) {
        const name = String(property.name ?? ''), value = String(property.value ?? '');
        if (/encoder/i.test(name)) this.options.log(`원격 화면 · 미디어 기록 ${name}=${value.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '')}`);
        if (/^kVideoEncoderName$/i.test(name) && value && value !== this.encoder.name) { this.encoder = { ...this.encoder, name: value }; changed = true; }
        if (/^kIsPlatformVideoEncoder$/i.test(name)) {
          const kind = value === 'true' ? 'hardware' : value === 'false' ? 'software' : 'unknown';
          if (kind !== this.encoder.kind) { this.encoder = { ...this.encoder, kind }; changed = true; }
        }
      }
      if (changed) this.pushState();
    });
    void debug.sendCommand('Media.enable').catch(error => this.options.log(`원격 화면 · 미디어 기록을 켜지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  private scheduleRestart(delay: number): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.current) return;
      if (this.captureRecoveryExhausted) { this.stopCapture(); this.ensureCapture(); return; }
      if (!this.capture) { this.ensureCapture(); return; }
      if (this.captureLoaded) void this.startStream();
    }, delay);
  }

  /** Spend restart budget on encoder failure or input termination. End the session with a reason when exhausted. */
  private restartCapture(reason: 'encoder-failed' | 'ended'): void {
    if (this.captureRestartScheduled) {
      this.scheduleRestart(reason === 'ended' ? 1000 : 0);
      return;
    }
    if (this.captureRestartBudget <= 0) {
      this.captureRecoveryExhausted = true;
      const closed = reason === 'encoder-failed'
        ? screenProblem(wire('wireRemote.screen.encoderFailedClosed'), '부호화기가 계속 실패해 원격 화면을 닫았어.')
        : screenProblem(wire('wireRemote.screen.inputDroppedClosed'), '화면 입력이 계속 끊겨 원격 화면을 닫았어.');
      this.options.log(`원격 화면 · ${closed.sentence}`);
      this.options.send({ kind: 'screen-kick', message: closed.sentence, i18n: closed.i18n });
      return;
    }
    this.captureRestartScheduled = true;
    this.captureRestartBudget--;
    this.stableStatsStreak = 0;
    if (reason === 'encoder-failed') this.options.log('원격 화면 · 부호화기 설정 실패 · 찍기를 다시 시작한다');
    // Settings may pass capability checks but fail repeatedly at runtime until disconnect. Lower native 4K capture to 1080p to avoid repeating the same candidate.
    // The next startStream reads its cap from this.quality. pushState updates the toolbar on the restarted stream's 'started' report.
    if (reason === 'encoder-failed' && this.effectiveQuality() === 'original') {
      this.quality = '1080p';
      // Exclude encoder failures from automatic restoration because they persist across connections.
      this.qualityAuto = false;
      this.options.log('원격 화면 · 원본에서 부호화기가 실패해 1080p로 낮춰 다시 시작한다');
    }
    this.scheduleRestart(reason === 'ended' ? 1000 : 0);
  }

  private async startStream(): Promise<void> {
    const win = this.capture;
    if (!win || !this.captureLoaded || !this.current) return;
    // Increment on each start and recheck after every await. A changed ID means a later start or source switch took over.
    const run = ++this.captureRun;
    if (this.secureActive) { await this.startExternalStream(win, run); return; }
    if (screenTestPattern()) {
      this.displayId = 'test-pattern';
      this.pendingSource = null;
      this.captureProblem = null;
      const command = { t: 'start', run, sourceId: '', width: 1920, height: 1080, fps: 30, layout: this.layout, displayId: 'test-pattern', testPattern: true };
      this.streamView = { layout: this.layout, displayId: 'test-pattern' };
      if (win.isDestroyed() || this.capture !== win) return;
      await win.webContents.executeJavaScript(`window.lairCapture && window.lairCapture.start(${JSON.stringify(command)})`, true)
        .catch(error => this.options.log(`원격 화면 · 찍기를 시작하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const permissions = this.permissions();
    if (process.platform === 'darwin' && (permissions.screen === 'denied' || permissions.screen === 'restricted')) { this.pushState(); return; }
    if (process.platform === 'darwin' && permissions.screen === 'not-determined') {
      this.captureProblem = screenProblem(wire('wireRemote.screen.permissionPrompt'), '연결한 컴퓨터에 화면 기록 권한 확인 창이 떴을 수 있어. 연결한 컴퓨터 앞에서 허용해 줘.');
      this.pushState();
    }
    const display = this.targetDisplay();
    let sources: DesktopCapturerSource[] = [];
    try { sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }); }
    catch (error) { if (run !== this.captureRun) return; { const reason = error instanceof Error ? error.message : String(error); this.captureProblem = screenProblem(wire('wireRemote.screen.listFailed', { reason }), `연결한 컴퓨터 화면 목록을 읽지 못했어. ${reason}`); } this.pushState(); return; }
    if (run !== this.captureRun) return;
    const index = screen.getAllDisplays().findIndex(item => item.id === display.id);
    const source = sources.find(item => item.display_id === String(display.id)) ?? sources[index] ?? sources[0];
    if (!source) { this.captureProblem = screenProblem(wire('wireRemote.screen.noSource'), '찍을 화면을 찾지 못했어.'); this.pushState(); return; }
    this.pendingSource = source;
    this.displayId = String(display.id);
    const limit = SCREEN_QUALITY_LIMIT[this.effectiveQuality()];
    const command = { t: 'start', run, sourceId: source.id, width: limit.width, height: limit.height, fps: 30, layout: this.layout, displayId: this.displayId };
    this.streamView = { layout: this.layout, displayId: this.displayId };
    if (win.isDestroyed() || this.capture !== win) return;
    // Invoke with user activation because getDisplayMedia may otherwise reject.
    await win.webContents.executeJavaScript(`window.lairCapture && window.lairCapture.start(${JSON.stringify(command)})`, true)
      .catch(error => this.options.log(`원격 화면 · 찍기를 시작하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Start capture from the service using a virtual desktop rectangle in physical pixels (dipToScreenRect) capped at 1920×1200.
   * The capture window's 'size' report updates this.size.
   */
  private async startExternalStream(win: BrowserWindow, run: number): Promise<void> {
    const client = this.secureClient;
    if (!client) return;
    const display = this.targetDisplay();
    this.displayId = String(display.id);
    // dipToScreenRect is Windows-only. macOS lock screen capture needs the rectangle only for display selection, so keep DIPs.
    const rect = process.platform === 'win32' ? screen.dipToScreenRect(null, display.bounds) : display.bounds;
    const max = { width: 1920, height: 1200 };
    const command = { t: 'start-external', run, layout: this.layout, displayId: this.displayId, fps: 10 };
    this.streamView = { layout: this.layout, displayId: this.displayId };
    this.secureRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    this.frameInFlight = null;
    this.secureFirstFrame = false;
    if (win.isDestroyed() || this.capture !== win || run !== this.captureRun) return;
    let started = true;
    await win.webContents.executeJavaScript(`window.lairCapture && window.lairCapture.startExternal(${JSON.stringify(command)})`, true)
      .catch(error => { started = false; this.options.log(`원격 화면 · 서비스 쪽 찍기를 시작하지 못했어 · ${error instanceof Error ? error.message : String(error)}`); });
    if (!started || run !== this.captureRun || !this.secureActive || this.secureClient !== client) return;
    client.start(this.secureRect, max);
    client.next();
  }

  private onCaptureReport(message: { t?: string; [key: string]: unknown }): void {
    // Ignore stale start, error, end and size reports. Treat reports without run as current.
    if ((message.t === 'started' || message.t === 'error' || message.t === 'ended' || message.t === 'size') && typeof message.run === 'number' && message.run !== this.captureRun) return;
    switch (message.t) {
      case 'started':
        this.captureProblem = null;
        this.setIndicatorNotReadable(false);
        this.captureRestartScheduled = false;
        this.captureRecoveryExhausted = false;
        this.options.log(`원격 화면 · 찍기 시작 ${String(message.method)} ${Number(message.width)}×${Number(message.height)} ${Number(message.frameRate)}장면`);
        this.pushState();
        return;
      case 'port-broken':
        this.onPortBroken('capture');
        return;
      case 'encoder-failed':
        this.captureRecoveryExhausted = true;
        this.restartCapture('encoder-failed');
        return;
      case 'size':
        this.size = { width: Number(message.width) || 0, height: Number(message.height) || 0 };
        this.pushState();
        return;
      case 'encoder':
        this.options.log(`원격 화면 · 부호화 설정 ${String(message.codec)} ${String(message.hardwareAcceleration)} ${Number(message.width)}×${Number(message.height)}`);
        return;
      case 'error': {
        if (screenTestPattern()) {
          const reason = String(message.message ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''); this.captureProblem = screenProblem(wire('wireRemote.screen.testPatternFailed', { reason }), `시험 영상을 만들지 못했어. ${reason}`);
          this.options.log(`원격 화면 · 찍기 실패 · ${String(message.message ?? '')}`);
          this.pushState();
          return;
        }
        const permissions = this.permissions();
        const denied = process.platform === 'darwin' && permissions.screen !== 'granted';
        const reason = String(message.message ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
        const notReadable = message.errorName === 'NotReadableError';
        this.captureProblem = this.hostLocked() ? SCREEN_LOCKED_VIEW : denied ? SCREEN_RECORD_DENIED : notReadable ? SCREEN_NOT_READABLE : screenProblem(wire('wireRemote.screen.captureFailed', { reason }), `연결한 컴퓨터 화면을 찍지 못했어. ${reason}`);
        this.setIndicatorNotReadable(this.captureProblem === SCREEN_NOT_READABLE);
        this.options.log(`원격 화면 · 찍기 실패 · ${String(message.message ?? '')}`);
        this.pushState();
        return;
      }
      case 'ended':
        // Retry capture once after display removal or permission loss.
        this.options.log('원격 화면 · 찍기 트랙이 끝났어');
        this.captureRecoveryExhausted = true;
        // A lock interrupted OS capture. Preserve the budget and show a message until unlock-screen restarts capture. Linux lacks unlock events, so retry there.
        // On macOS syncSource soon switches to external lock screen frames. Keep this message as a fallback if none arrive within 8 seconds.
        if (process.platform !== 'linux' && this.hostLocked()) { this.captureProblem = SCREEN_LOCKED_VIEW; this.pushState(); return; }
        if (this.current) this.restartCapture('ended');
        return;
      case 'stats':
        if (Number(message.fps) > 0) {
          this.stableStatsStreak++;
          if (this.stableStatsStreak >= 6) {
            this.captureRestartBudget = 2;
            this.stableStatsStreak = 0;
          }
        } else this.stableStatsStreak = 0;
        // Slow links can stall on repeated large keyframes. Drop to 1080p after three consecutive samples. Static screens have high enough bitrate to avoid this.
        if (this.current && !this.secureActive && this.qualityAuto && this.quality === 'original' && this.size && (this.size.width > SCREEN_QUALITY_LIMIT['1080p'].width || this.size.height > SCREEN_QUALITY_LIMIT['1080p'].height)
          && Number(message.bitrate) <= SLOW_ORIGINAL.bitrate && Number(message.fps) < SLOW_ORIGINAL.fps && Number(message.keys) >= SLOW_ORIGINAL.keys) {
          this.slowStreak++;
        } else this.slowStreak = 0;
        if (this.slowStreak >= SLOW_ORIGINAL.streak) {
          this.slowStreak = 0;
          this.quality = '1080p';
          this.options.log('원격 화면 · 원본이 길에 버거워 이번 연결은 1080p로 낮춰 다시 시작한다');
          this.scheduleRestart(0);
          this.pushState();
        }
        this.logMetrics();
        if (this.current) this.options.log(`원격 화면 · ${Number(message.fps)}장면/초 ${Number(message.kbps)}kbps 키 ${Number(message.keys)} 자리없음 ${Number(message.noCredit)}(통로${Number(message.noPort) || 0} 세대${Number(message.noGen) || 0} 자리${Number(message.noSlots) || 0}) 대기넘침 ${Number(message.queueFull)} 부호화뒤버림 ${Number(message.dropped)} 시각버림 ${Number(message.badTs) || 0} 회수 ${Number(message.reclaimed) || 0} 비움 ${Number(message.flushed) || 0} 비움기한 ${Number(message.flushDeadline) || 0} 무출력 ${Number(message.noOutputMs) || 0}ms 키대기 ${message.keyWait ? '예' : '아니오'} 회복셈 ${Number(message.recoveryAttempt) || 0} 버린델타 ${Number(message.droppedDeltas) || 0} 세대${Number(message.gen) || 0} epoch${Number(message.epoch) || 0} credits${Number(message.credits) || 0} tags${Number(message.tags) || 0} 부호화기${String(message.encoder ?? 'none')} 목표 ${Math.round(Number(message.bitrate) / 1000)}kbps`);
        return;
      case 'log':
        this.options.log(`원격 화면 찍기 · ${String(message.text ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}`);
        return;
      default:
    }
  }

  private metricsAt = 0;
  /** Log host resource usage for the main process, capture window, GPU and gateway every 30 seconds while viewing. */
  private logMetrics(): void {
    if (!this.current || Date.now() - this.metricsAt < 29_000) return;
    this.metricsAt = Date.now();
    const capturePid = this.capture && !this.capture.isDestroyed() ? this.capture.webContents.getOSProcessId() : -1;
    // Electron getAppMetrics reports average CPU use since the previous call as a percentage of one core.
    const line = app.getAppMetrics().map(item => {
      const label = item.type === 'Browser' ?
        /* i18n-keep: Resource log label for this.options.log. */ '주' : item.pid === capturePid ?
        /* i18n-keep: Resource log label for this.options.log. */ '찍기창' : item.type === 'GPU' ? 'GPU'
        : item.type === 'Utility' && /Remote Door/i.test(`${item.name ?? ''} ${item.serviceName ?? ''}`) ?
        /* i18n-keep: Resource log label for this.options.log. */ '원격문' : null;
      return label ?
        /* i18n-keep: Resource log entry for this.options.log. */ `${label} CPU ${item.cpu.percentCPUUsage.toFixed(1)}% 메모리 ${Math.round(item.memory.workingSetSize / 1024)}MB` : null;
    }).filter(Boolean).join(' · ');
    this.options.log(`원격 화면 · 자원 ${line}`);
  }

  private stopCapture(): void {
    const win = this.capture;
    this.capture = null;
    this.captureLoaded = false;
    this.pendingSource = null;
    this.size = null;
    this.closeFramePort();
    if (win && !win.isDestroyed()) win.destroy();
  }

  // -------------------------------------------------------------------------
  // Indicator and cursor
  // -------------------------------------------------------------------------

  /** Keep the remote viewing device name over the host screen. Pass clicks to the underlying window. */
  private showIndicator(deviceName: string, notReadable = false): void {
    this.hideIndicator();
    const area = screen.getPrimaryDisplay().workArea;
    const width = notReadable ? 640 : 300, height = 36;
    const maxWidth = notReadable ? 634 : 294;
    const win = new BrowserWindow({ width, height, x: Math.round(area.x + (area.width - width) / 2), y: area.y + 6, frame: false, transparent: true, resizable: false,
      movable: false, minimizable: false, maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true, hasShadow: false, show: false,
      alwaysOnTop: true, title: t('desktopRemote.screen.indicatorTitle'), webPreferences: { sandbox: true, contextIsolation: true, javascript: false, spellcheck: false } });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    // Preserve process type to avoid briefly hiding the main window and Dock. The indicator may stay behind full-screen apps.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    const page = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent;overflow:hidden}
div{box-sizing:border-box;height:30px;margin:3px auto 0;max-width:${maxWidth}px;width:fit-content;padding:6px 14px;border-radius:4px;background:rgba(190,30,45,.92);color:#fff;
font:600 13px -apple-system,'Segoe UI','Malgun Gothic',sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}</style><div>${html(t(notReadable ? 'desktopRemote.screen.indicatorNotReadable' : 'desktopRemote.screen.indicator', { name: deviceName }))}</div>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).then(() => { if (!win.isDestroyed()) win.showInactive(); }, () => undefined);
    this.indicator = win;
    this.indicatorNotReadable = notReadable;
  }

  /** Switch the banner between normal and guidance text. Skip recreation when unchanged and omit it without a viewer. */
  private setIndicatorNotReadable(notReadable: boolean): void {
    if (!this.current || !this.indicator || this.indicatorNotReadable === notReadable) return;
    this.showIndicator(this.current.deviceName, notReadable);
  }

  private hideIndicator(): void {
    const win = this.indicator;
    this.indicator = null;
    this.indicatorNotReadable = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  /** Send host cursor position separately from video so the guest draws the cursor. */
  private startCursor(): void {
    this.stopCursor();
    this.lastCursor = '';
    // Service capture uses worker CURSOR messages and skips this timer.
    this.cursorTimer = setInterval(() => {
      const current = this.current;
      if (!current) return;
      const point = screen.getCursorScreenPoint();
      const display = this.targetDisplay();
      const bounds = display.bounds;
      const inside = point.x >= bounds.x && point.x < bounds.x + bounds.width && point.y >= bounds.y && point.y < bounds.y + bounds.height;
      const x = Math.round((point.x - bounds.x) / bounds.width * 10000) / 10000, y = Math.round((point.y - bounds.y) / bounds.height * 10000) / 10000;
      const key = `${display.id}:${x}:${y}:${inside}`;
      if (key === this.lastCursor) return;
      this.lastCursor = key;
      this.options.send({ kind: 'screen-event', session: current.session, message: { t: 'cursor', displayId: String(display.id), x, y, visible: inside } });
    }, 33);
    if (process.platform === 'linux') this.lockWakeTimer = setInterval(() => this.wakeLockedScreen(), 3000);
  }

  private stopCursor(): void {
    if (this.cursorTimer) { clearInterval(this.cursorTimer); this.cursorTimer = null; }
    if (this.lockWakeTimer) { clearInterval(this.lockWakeTimer); this.lockWakeTimer = null; }
  }

  // GNOME blanks locked displays, including capture. While viewing a locked screen, move the pointer one pixel and back to reveal the lock screen.
  private wakeLockedScreen(): void {
    try {
      if (!this.current) return;
      if (this.linuxInputBlock()) return;
      if (powerMonitor.getSystemIdleState(60) !== 'locked' || powerMonitor.getSystemIdleTime() < 3) return;
      const robot = this.loadRobot();
      if (!robot) return;
      const at = robot.getMousePos();
      robot.moveMouse(at.x > 0 ? at.x - 1 : at.x + 1, at.y);
      robot.moveMouse(at.x, at.y);
    } catch (error) {
      this.options.log(`원격 화면 · 잠긴 화면을 깨우지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  private loadRobot(): Robot | null {
    if (this.robot !== undefined) return this.robot;
    try {
      // The build copies this unbundled Node-API module to dist/screen/native/<platform>/robotjs.node.
      const robot = createRequire(__filename)(this.files.native) as Robot;
      robot.setMouseDelay(0);
      robot.setKeyboardDelay(0);
      this.robot = robot;
    } catch (error) {
      this.options.log(`원격 화면 · 입력 부품을 불러오지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      this.robot = null;
    }
    return this.robot;
  }

  /** Convert display ratios to macOS points or Windows physical pixels using each monitor's bounds, including negative origins and mixed scales. */
  private point(display: Display, x: number, y: number): { x: number; y: number } {
    const bounds = display.bounds;
    if (process.platform === 'win32') {
      // Rounding fractional DIPs before scaling magnifies errors. Convert only the origin and round offsets in physical pixels.
      const origin = screen.dipToScreenPoint({ x: bounds.x, y: bounds.y });
      const scale = display.scaleFactor;
      // Preserve rounding of the last DIP on axes whose scaled size is integral.
      // Fractional results indicate a rounded-up DIP size. Round the last DIP down to stay on this display.
      const width = bounds.width * scale;
      const height = bounds.height * scale;
      const lastX = Number.isInteger(width) ? Math.round(width - scale) : Math.floor(width - scale);
      const lastY = Number.isInteger(height) ? Math.round(height - scale) : Math.floor(height - scale);
      return {
        x: origin.x + Math.min(lastX, Math.round(x * Math.floor(width))),
        y: origin.y + Math.min(lastY, Math.round(y * Math.floor(height))),
      };
    }
    const dip = { x: Math.min(bounds.x + bounds.width - 1, bounds.x + x * bounds.width), y: Math.min(bounds.y + bounds.height - 1, bounds.y + y * bounds.height) };
    return { x: Math.round(dip.x), y: Math.round(dip.y) };
  }

  /**
   * Wait for cursor arrival because clicks and scrolling use the OS cursor position. Delayed macOS movement can send an immediate click to the previous position.
   * Skip the wait if already there (guests usually move before clicking). Proceed after 30 ms.
   */
  private async moveTo(robot: Robot, point: { x: number; y: number }): Promise<void> {
    // On Windows, avoid compounding physical pixel conversion error with the previous cursor position's error.
    const tolerance = process.platform === 'win32' ? 0 : 1;
    const arrived = () => {
      const at = robot.getMousePos();
      return Math.abs(at.x - point.x) <= tolerance && Math.abs(at.y - point.y) <= tolerance;
    };
    if (arrived()) return;
    robot.moveMouse(point.x, point.y);
    for (let tries = 0; tries < 15 && !arrived(); tries++) await sleep(2);
  }

  private async input(layout: number, displayId: string, event: ScreenInput, received: number): Promise<void> {
    if (event.kind === 'release-all') { this.releaseAll(); return; }
    // Skip presses if disconnect, takeover or locking released all inputs while waiting for cursor movement or modifier updates.
    const generation = this.releaseGeneration;
    const session = this.current?.session;
    const stale = () => received !== this.releaseReceived || generation !== this.releaseGeneration || this.current?.session !== session;
    // Route service input on locked or secure desktops to the worker instead of robotjs.
    const blocked = this.linuxInputBlock();
    if (blocked) { this.notice('input', blocked); return; }
    if (!this.permissions().input) { this.notice('input', screenProblem(wire('wireRemote.screen.noAccessibilityInput'), '연결한 컴퓨터에 손쉬운 사용 권한이 없어 조작할 수 없어. 연결한 컴퓨터 앞에서 시스템 설정 > 개인정보 보호 및 보안 > 손쉬운 사용에서 Lair를 켜 줘.')); return; }
    const robot = this.loadRobot();
    if (!robot) { this.notice('robot', ScreenHost.ROBOT_LOAD_PROBLEM); this.pushState(); return; }
    try {
      if (event.kind === 'key') {
        this.key(robot, event.code, event.down);
        // macOS synthetic mouse events capture OS modifier state at creation. Injected modifier changes take effect asynchronously.
        // Pause briefly after changes so Shift-clicks retain Shift and clicks after release cannot restore it (see releaseAll).
        if (MODIFIERS[event.code] && process.platform === 'darwin') await sleep(15);
        return;
      }
      if (event.kind === 'text') {
        // Release held modifiers before typing because a lingering Cmd can close tabs.
        // Restore only Shift for subsequent arrows and clicks while the guest holds it. Leave Cmd, Ctrl and Alt released to avoid unintended shortcuts.
        const heldShifts = ['ShiftLeft', 'ShiftRight'].filter(code => this.modifiers.has(code));
        if (this.modifiers.size) { this.releaseModifiers(robot); if (process.platform === 'darwin') await sleep(15); }
        if (stale()) return;
        // Send non-ASCII characters directly to the X server because robotjs on X11 truncates code points to char.
        if (process.platform === 'linux' && /[^\x00-\x7f]/.test(event.text)) {
          try {
            // robotjs getMousePos makes an X11 round trip on the same connection, ensuring prior key events finish before typing through a new connection.
            robot.getMousePos();
            await this.x11Text.type(event.text, stale);
          }
          catch (error) {
            this.options.log(`원격 화면 · 글자를 넣지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
            this.notice('x11-text', screenProblem(wire('wireRemote.screen.textInputFailed'), '연결한 컴퓨터에 이 글자를 넣지 못했어. 붙여넣기를 써 줘.'));
          }
        } else robot.typeString(event.text);
        // Avoid waiting here. Repeated typing with Shift held would accumulate delays and stall later releases and presses.
        if (heldShifts.length && !stale()) for (const code of heldShifts) this.key(robot, code, true);
        return;
      }
      // Discard stale coordinates if the monitor layout version or display differs.
      if (layout !== this.layout) return;
      const display = this.targetDisplay();
      if (displayId !== String(display.id)) return;
      const point = this.point(display, event.x, event.y);
      if (event.kind === 'move') {
        const held = this.buttons.size ? this.buttons.values().next().value : undefined;
        if (held) robot.dragMouse(point.x, point.y, held);
        else robot.moveMouse(point.x, point.y);
      } else if (event.kind === 'button') {
        if (event.down || !this.buttons.has(event.button)) await this.moveTo(robot, point);
        else robot.dragMouse(point.x, point.y, event.button);
        if (stale()) return;
        if (event.down === this.buttons.has(event.button)) return;
        robot.mouseToggle(event.down ? 'down' : 'up', event.button);
        if (event.down) this.buttons.add(event.button); else this.buttons.delete(event.button);
      } else if (event.kind === 'click') {
        await this.moveTo(robot, point);
        if (stale()) return;
        // macOS needs click count 2 on the second press for double clicks. Windows uses timing.
        if (event.count >= 2 && process.platform === 'darwin') robot.mouseClick(event.button, true);
        else { robot.mouseToggle('down', event.button); robot.mouseToggle('up', event.button); }
      } else if (event.kind === 'wheel') {
        await this.moveTo(robot, point);
        if (stale()) return;
        // Preserve scroll magnitude. Dividing by 10 reduces movement tenfold. Adjust only direction for the OS.
        robot.scrollMouse(Math.round(-event.dx), Math.round(-event.dy));
      }
    } catch (error) {
      this.options.log(`원격 화면 · 입력을 넣지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Currently held modifier flags using robotjs names. */
  private heldFlags(): string[] { return [...new Set([...this.modifiers.values()].map(item => item.flag))]; }

  /**
   * Rebuild held modifier flags on macOS. Each event carries flags and synthetic mouse events inherit the last key event's flags.
   * Releasing without flags can hide other held modifiers and turn Cmd-click into a plain click. Windows tracks key state itself.
   */
  private reassert(robot: Robot): void {
    if (process.platform !== 'darwin') return;
    const first = this.modifiers.values().next().value;
    if (first) robot.keyToggle(first.key, 'down', this.heldFlags());
  }

  private key(robot: Robot, code: string, down: boolean): void {
    const modifier = MODIFIERS[code];
    const mac = process.platform === 'darwin';
    if (modifier) {
      if (down === this.modifiers.has(code)) return;
      if (down) {
        this.modifiers.set(code, modifier);
        robot.keyToggle(modifier.key, 'down', mac ? this.heldFlags() : []);
      } else {
        this.modifiers.delete(code);
        robot.keyToggle(modifier.key, 'up');
        this.reassert(robot);
      }
      return;
    }
    const name = keyName(code);
    if (!name) return;
    if (down) {
      // macOS requires modifier flags on every key event for shortcuts. Windows remembers injected modifier presses.
      robot.keyToggle(name, 'down', mac ? this.heldFlags() : []);
      this.keys.set(code, name);
    } else {
      robot.keyToggle(name, 'up');
      this.keys.delete(code);
      this.reassert(robot);
    }
  }

  private releaseModifiers(robot: Robot): void {
    for (const modifier of this.modifiers.values()) { try { robot.keyToggle(modifier.key, 'up'); } catch { /* Continue releasing. */ } }
    this.modifiers.clear();
  }

  /**
   * Release all session keys and buttons on disconnect, takeover, keyboard capture disablement, host lock or session end.
   * Release buttons, then keys, then modifiers. A macOS mouse release immediately after a modifier release may carry the old flags
   * and restore a held Shift. Release modifiers again after a short delay to handle late events.
   */
  releaseAll(): void {
    // Have the worker release service keys and buttons before any early return for robotjs.
    this.releaseGeneration++;
    const robot = this.robot;
    const released = [...this.modifiers.values()];
    if (!robot || (!this.keys.size && !released.length && !this.buttons.size)) { this.keys.clear(); this.modifiers.clear(); this.buttons.clear(); return; }
    for (const button of this.buttons) { try { robot.mouseToggle('up', button); } catch { /* Continue releasing. */ } }
    this.buttons.clear();
    for (const name of this.keys.values()) { try { robot.keyToggle(name, 'up'); } catch { /* Continue releasing. */ } }
    this.keys.clear();
    this.releaseModifiers(robot);
    if (process.platform === 'darwin' && released.length) {
      setTimeout(() => {
        for (const modifier of released) {
          if ([...this.modifiers.values()].some(item => item.key === modifier.key)) continue;
          try { robot.keyToggle(modifier.key, 'up'); } catch { /* Continue releasing. */ }
        }
      }, 40);
    }
  }

  // -------------------------------------------------------------------------
  // Host window settings
  // -------------------------------------------------------------------------

  openPermission(which: 'screen' | 'input'): Promise<void> { return openScreenPermission(which); }

  /** Clear the keycode row reserved for typing under Linux X11. Only log failures. */
  private clearX11Rows(): void {
    if (process.platform !== 'linux') return;
    void this.x11Text.clear().catch(error => this.options.log(`원격 화면 · 글자 행을 비우지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  shutdown(): void {
    this.releaseAll();
    this.clearX11Rows();
    this.closeSecure();
    this.stopCursor();
    this.hideIndicator();
    this.stopCapture();
    if (this.current) { this.current = null; this.options.setControlLocked(false); }
  }
}

/**
 * Development-only test video. Packaged builds ignore the environment variable.
 * Generate a canvas pattern in the capture window without enumerating displays, checking permissions or requesting OS capture.
 */
export function screenTestPattern(): boolean {
  if (app.isPackaged) return false;
  return process.env.LAIR_NEXT_SCREEN_TEST_PATTERN === '1';
}

/** Users grant permissions in System Settings. Open the relevant pane and prompt once for Accessibility to list the app. */
export async function openScreenPermission(which: 'screen' | 'input'): Promise<void> {
  if (process.platform !== 'darwin') return;
  if (which === 'input') { try { systemPreferences.isTrustedAccessibilityClient(true); } catch { /* Unknown. */ } }
  else { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => undefined); }
  await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${which === 'input' ? 'Privacy_Accessibility' : 'Privacy_ScreenCapture'}`);
}

/** Host settings read macOS remote screen permissions even before first use. Windows requires no app permission. */
export function screenPermissionInfo(): ScreenHostInfo {
  if (process.platform !== 'darwin') return { viewer: null, screenPermission: 'granted', inputPermission: true };
  let status: ScreenHostInfo['screenPermission'] = 'unknown';
  try { status = systemPreferences.getMediaAccessStatus('screen') as ScreenHostInfo['screenPermission']; } catch { /* Unknown. */ }
  let input = false;
  try { input = systemPreferences.isTrustedAccessibilityClient(false); } catch { /* Unknown. */ }
  return { viewer: null, screenPermission: status, inputPermission: input };
}

export function screenFiles(distDesktop: string): { page: string; preload: string; native: string } {
  return { page: join(distDesktop, '../screen/capture.html'), preload: join(distDesktop, '../screen/capture-preload.cjs'),
    native: join(distDesktop, '../screen/native', `${process.platform}-${process.arch}`, 'robotjs.node') };
}
