import { app, BrowserWindow, Menu, nativeImage, screen, Tray, webContents as allContents, WebContentsView, type WebContents } from 'electron';
import { watchUnreadableFiles } from '../backend/stored-file';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { CloseMode } from '../shared/contracts';
import type { TargetSwitchOutcome, TargetWindowOpened } from '../shared/window-bridge';
import type { ScreenCommandResult } from '../shared/app-action-wire';
import { t } from '../shared/i18n/desktop';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { BrowserHumanNote } from '../shared/browser-wait';
import { t as systemText } from '../shared/i18n/desktop-system';
import { logLine } from '../backend/app-log';
import { trayIconPath, windowIconPath } from './app-icon';
import { guardCanvas } from './canvas';
import { microphoneAccess } from './speech';
import { attachContextMenu } from './context-menu';
import { guestWindowArguments } from './guest-mode';
import { testHidden } from './test-hidden';
import { UiThemeStore, themeCustomArgument } from './ui-theme';
import { macButtonPosition, setWindowButtonsHidden } from './window-buttons';
import { useMessageBoxTheme } from './message-box';
import { readX11WindowState } from './x11-window-state';
import { createPreviewBrowser, type BoardShotSink, type PreviewBrowser } from './preview-browser';
import { createSessionRuntime } from './browser/session-runtime';
import { createSharedStores } from './browser/shared-stores';
import { setChromeVaultAccess } from './browser/chrome/login';
import { previewPartitionOf } from './browser/task-lease';
import { browserStorage } from './browser-storage-mode';
import { routeBrowserZoom } from './browser/zoom-route';
import type { PreviewZoomStep } from '../shared/preview-tab';
import type { IpcRegister } from './ipc-register';
import type { createAppLifecycle } from './app-lifecycle';
import type { GuestHost } from './remote-guest';
import type { RemoteHost } from './remote-host';
import { wireSessionNavInput } from './session-nav-input';
import type { ConnectionRegistry } from './targets/connection-registry';
import { bindScreenPage, screenContentsOf } from './targets/screen-page';
import { createTargetSessions } from './targets/target-sessions';
import { createWindowSwitch, type SpawnedWindow, type StagedPage } from './targets/window-switch';
import type { PageContext, PageEntry, WindowRegistry } from './targets/window-registry';
import type { Send } from './targets/send';
import { startupMarks } from './startup-marks';
import type { ThemeWindowApply } from './theme/ipc';
import { createWorkWindowState, MAX_SAVED, type WindowPlacement } from './work-window-state';

type AppLifecycle = ReturnType<typeof createAppLifecycle>;

/** First paint timeout in ms. Use the initial window reveal limit for in-place computer switches too. */
const WINDOW_LOAD_LIMIT_MS = 8000;
/** Briefly wait this many ms for the outgoing page's AI switch reply (started) before swapping, even if unresponsive. */
const REPLACE_NOTICE_MS = 1000;
/** Maximum switch call ID length. Switch without an ID for longer values or nonstrings. */
const SWITCH_CALL_ID_MAX = 200;

/** Record swaps and unchanged targets as done. Record canceled, superseded or rejected switches as failed. */
function switchResult(outcome: TargetSwitchOutcome): ScreenCommandResult {
  if (outcome === 'switched') return { ok: true, status: 'done', data: { switched: true } };
  if (outcome === 'same') return { ok: true, status: 'done', data: { switched: false } };
  return { ok: false, code: 'failed', message: t('desktop.switch.cancelled'), data: { switched: false, outcome } };
}

export interface MainWindowDeps {
  dataDirectory: string;
  appBuild: string;
  pagePath: string;
  pageUrl: string;
  /** Whether the first main window inherits fullscreen after an internal Linux restart. */
  restoreFullscreen: boolean;
  ipc: IpcRegister;
  /** Add work pages on creation and remove them on disposal. */
  registry: WindowRegistry;
  send: Pick<Send, 'toOwner' | 'toAll'>;
  /** Await ready before creating pages and build pre-paint arguments from current custom theme variables. */
  themeApply: ThemeWindowApply;
  /** Host preload arguments, browser tunnel and connection status for remote windows. Switching or opening a window connects. */
  connections: Pick<ConnectionRegistry, 'get' | 'state' | 'host' | 'open'>;
  /** Resolve remote lair-media IDs via GuestIpc.mediaTarget in guest-mode. Remote media always fails without it. */
  mediaTarget?: (hostId: string, token: string) => unknown;
  /** Initial target from remote-client.json for remote-only users, or null. */
  savedTarget(): string | null;
  /** Rebuild the app menu when the focused window changes target. */
  setMenu(mode: 'local' | 'remote'): void;
  remoteHost(): RemoteHost | undefined;
  quitting(): boolean;
  /** Cancel a quit deferred for update checks via app-lifecycle resumeQuitWait. Return true if pending. */
  resumeQuitWait(): boolean;
  closed(): boolean;
  /** Track close preparation independently per work page contentsId. */
  windowClosing(contentsId: number): boolean;
  setWindowClosing(contentsId: number, on: boolean): void;
  remoteTransition(): boolean;
  /** This page's close preparation, if any. */
  closePreparation(contentsId: number): ReturnType<AppLifecycle['closePreparation']>;
  requestQuit: AppLifecycle['requestQuit'];
  prepareWindowClose: AppLifecycle['prepareWindowClose'];
  applyUiZoom(): void;
  titleBase(): string;
  applyTitleBadge(): void;
  /** Clear the window title prefix only for this target ('local' or host ID). */
  clearTitleBadge(targetId: string): void;
  reportMainError(kind: string, message: string): void;
  failUpdateTrial(reason: string): void;
  /** Whether update health monitoring is active. */
  healthWaiting(): boolean;
  /** Mark the first snapshot painted and check update health. */
  markPainted(): void;
  /** Write one main-process log line. */
  log(line: string): void;
  /** Late-bound AI board image saver shared across window recreation. Return null before board registration. */
  boardShot: BoardShotSink;
  /** Notify the backend of tab takeover start and end of the user's turn over the browser-call reply channel. */
  humanNote(note: BrowserHumanNote): void;
  /** Use settleSwitch in screen-command-wait.ts to settle AI switches only when the source page (from) sent the call ID. */
  settleSwitch?(callId: string, result: ScreenCommandResult, from: PageContext): void;
}

/** A BrowserWindow frame hosts WebContentsView pages. Each page owns its target, session and preview browser. */
interface ScreenPage {
  readonly ctx: PageContext;
  readonly view: WebContentsView;
  readonly contents: WebContents;
  readonly targetId: string;
  /** Host entry fixed at creation. Omitted for local pages. */
  readonly host: GuestHost | null;
  /** Create this page's preview browser after activation. */
  previewBrowser?: PreviewBrowser;
  /** Unsubscribe on page disposal. */
  readonly detach: Array<() => void>;
  /** Whether the acquired session has already been released. */
  released: boolean;
}

/** Each frame holds one active page and optionally a hidden page staged for an in-place switch. */
interface WindowFrame {
  readonly window: BrowserWindow;
  /** Stable work window number used to persist preview tabs and detached windows for the frame's lifetime. */
  readonly slot: number;
  /** Targets with saved layouts in this window, most recently visited last. */
  savedTargets: string[];
  recentSaved: string[];
  active: ScreenPage | null;
  staged: ScreenPage | null;
  /** Sequence staging requests so late results cannot overwrite newer requests. */
  stageSeq: number;
}

export function createMainWindow(deps: MainWindowDeps) {
  // Consume once when creating the first main window of this run.
  let restoreFullscreenOnce = deps.restoreFullscreen;
  let unreadableNotice = false;
  const registry = deps.registry;
  const frames = new Map<BrowserWindow, WindowFrame>();
  /** One preview browser per active contentsId. Close only its tabs when disposing the page. */
  const previewBrowsers = new Map<number, PreviewBrowser>();
  /** Share one session manager and store across all preview browsers, with one handler per partition and one file writer. */
  const previewSessions = createSessionRuntime();
  const previewShared = createSharedStores({ dataDirectory: deps.dataDirectory, log: line => deps.log(line) });
  // Fill Chrome extension logins from the vault in the conversation's default Lair browser storage.
  setChromeVaultAccess({ vault: () => previewShared.vault(), partitionOf: projectKey => previewPartitionOf(projectKey, browserStorage(deps.dataDirectory).mode()) });
  /** Assign the lowest free window number starting at 1 and release on close. Key saved preview tabs and detached windows by it. */
  const windowSlots = new Set<number>();
  /** Install permission handlers, canvas guards, remote protocols and storage copying once per target session. Release on last page exit. */
  const sessions = createTargetSessions({ dataDirectory: deps.dataDirectory, pagePath: deps.pagePath, pageUrl: deps.pageUrl, preloadPath: join(__dirname, 'preload.cjs'),
    registry, connections: deps.connections, sceneSelection: deps.themeApply.sceneSelection,
    ...(deps.mediaTarget ? { mediaTarget: deps.mediaTarget } : {}), microphoneAccess, log: line => deps.log(line) });
  /** Save work window targets, positions and sizes on exit and restore on startup. */
  const windowState = createWorkWindowState({ dataDirectory: deps.dataDirectory, registry, hostKnown: hostId => deps.connections.host(hostId) !== null,
    savedTarget: deps.savedTarget, ending: () => deps.closed() || deps.quitting(), slotOf: window => frames.get(window)?.slot,
    savedOf: window => frames.get(window)?.recentSaved, log: line => deps.log(line) });

  /** Track crash reload times per page. Allow three reloads per 60 seconds, then only log. */
  const rendererReloadTimes = new WeakMap<WebContents, number[]>();
  /** Track did-create-window browser children for hiding and restoring during quit waits. Remove closed children. */
  const auxChildren = new Set<BrowserWindow>();
  const reloadTimers = new WeakMap<WebContents, ReturnType<typeof setTimeout>>();
  // isCrashed stays true until the replacement loads. Prevent overlapping reloads until dom-ready or the next crash.
  const reloadPending = new WeakSet<WebContents>();
  /** Fan out lair:first-paint from a single channel registration. */
  const paintListeners = new Set<{ run(): void; accepts(contents: WebContents): boolean }>();
  /** Skip menu rebuilds when the last focused target is unchanged. */
  let menuTarget: string | null = null;

  /** Reload only the crashed page within the retry limit. Leave the backend, remote endpoint and terminals running. */
  function reloadCrashedPage(target: WebContents, delay: number): void {
    if (target.isDestroyed()) return;
    // Schedule once per page to avoid a second reload when Dock activation overlaps recovery.
    if (reloadTimers.has(target) || reloadPending.has(target)) return;
    reloadTimers.set(target, setTimeout(() => {
      reloadTimers.delete(target);
      if (deps.quitting() || deps.closed() || target.isDestroyed()) return;
      // Skip pages that have already recovered.
      if (!target.isCrashed()) return;
      const now = Date.now();
      const reloadTimes = rendererReloadTimes.get(target) ?? [];
      rendererReloadTimes.set(target, reloadTimes);
      while (reloadTimes.length && now - reloadTimes[0] > 60000) reloadTimes.shift();
      if (reloadTimes.length >= 3) {
        deps.log('화면이 짧은 시간에 되풀이해 멈춰 더 다시 읽지 않아.');
        return;
      }
      if (reloadPending.has(target)) return;
      reloadTimes.push(now);
      try {
        reloadPending.add(target);
        target.reload();
        deps.log('화면을 다시 읽었어.');
      } catch (error) {
        reloadPending.delete(target);
        deps.log(`화면을 다시 읽지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
    }, delay));
  }

  /**
   * Outside macOS the local close button setting defaults to quit. With background,
   * close only the window and retain the tray icon. Leave legacy close-hint.json untouched.
   */
  const closeBehaviorPath = (): string => join(deps.dataDirectory, 'close-behavior.json');
  /** If tray creation fails at startup, use quit for this run while preserving the saved background setting. */
  let closeModeForcedQuit = false;
  function readCloseMode(): CloseMode {
    if (process.platform === 'darwin') return 'background';
    if (closeModeForcedQuit) return 'quit';
    try {
      const saved = JSON.parse(readFileSync(closeBehaviorPath(), 'utf8')) as { version?: unknown; mode?: unknown };
      return saved.version === 1 && saved.mode === 'background' ? 'background' : 'quit';
    } catch { return 'quit'; }
  }
  function writeCloseMode(mode: CloseMode): void {
    const temporary = `${closeBehaviorPath()}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, mode }), { mode: 0o600 });
    renameSync(temporary, closeBehaviorPath());
  }

  /** Rebuild the tray menu on UI language changes even when the icon already exists. */
  function trayMenu(): Menu {
    return Menu.buildFromTemplate([
      { label: t('desktop.tray.open'), click: () => createWindow() },
      { label: t('desktop.tray.quit'), click: () => { void deps.requestQuit(undefined, 'tray'); } },
    ]);
  }

  let appTray: Tray | null = null;
  let trayGeneration = 0;
  /** Keep the Windows background tray icon in the main process independently of windows and canceled quits. */
  async function syncTray(mode: CloseMode = readCloseMode()): Promise<boolean> {
    const generation = ++trayGeneration;
    if (process.platform !== 'win32' || deps.closed() || mode !== 'background') {
      appTray?.destroy();
      appTray = null;
      return false;
    }
    // Reuse the icon. A failed replacement during window close could leave the app invisible.
    if (appTray && !appTray.isDestroyed()) { appTray.setToolTip(deps.titleBase()); appTray.setContextMenu(trayMenu()); return true; }
    const icon = nativeImage.createFromPath(trayIconPath());
    if (generation !== trayGeneration || deps.closed()) return appTray !== null;
    appTray?.destroy();
    appTray = null;
    if (icon.isEmpty()) { deps.log('알림 영역 아이콘을 만들지 못했어 · 아이콘 파일을 읽지 못했어.'); return false; }
    try {
      const tray = new Tray(icon);
      tray.setToolTip(deps.titleBase());
      tray.setContextMenu(trayMenu());
      tray.on('click', () => createWindow());
      appTray = tray;
      deps.log('알림 영역 아이콘을 만들었어.');
      return true;
    } catch (error) {
      deps.log(`알림 영역 아이콘을 만들지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Create the local app theme lazily after app readiness so the OS theme is available. */
  let uiThemeStore: UiThemeStore | null = null;
  function uiTheme(): UiThemeStore {
    if (!uiThemeStore) {
      uiThemeStore = new UiThemeStore(deps.dataDirectory, deps.send.toAll, () => deps.themeApply.current());
      uiThemeStore.onChange(() => uiThemeStore?.apply(registry.windows()));
      // Match confirmation dialogs in src/dialog to the app theme and UI style.
      const store = uiThemeStore;
      useMessageBoxTheme(() => { const theme = store.get(); return { effective: theme.effective, style: theme.style, backgroundColor: store.windowOptions().backgroundColor }; });
    }
    return uiThemeStore;
  }

  /** Create pages without waiting once the initial custom theme read finishes. */
  let themeLoaded = false;
  async function loadTheme(): Promise<void> { await deps.themeApply.ready(); themeLoaded = true; }

  /** Match the menu to the focused target. Force refresh for other changes such as the submenu for opening another computer. */
  function frontChanged(force = false): void {
    const target = registry.lastFocused()?.ctx.targetId ?? 'local';
    if (target === menuTarget && !force) return;
    menuTarget = target;
    deps.setMenu(target === 'local' ? 'local' : 'remote');
  }

  /** On Dock, relaunch or tray activation, show the last focused window or create one for the requested target (local by default). */
  function createWindow(targetId: string = 'local'): void {
    // Reopening via Dock, relaunch or tray cancels deferred quit and restores windows.
    if (deps.closed() || (deps.quitting() && !deps.resumeQuitWait())) return;
    const front = registry.lastFocused();
    if (front) { showPage(front); return; }
    // During startup wait for restoration to open the first window. Preserve multiple saved windows for the same target.
    if (windowState.restoring()) return;
    void spawnWindow(targetId);
  }

  /** Bring an existing window's page forward. */
  function showPage(front: PageEntry): void {
    if (!testHidden()) { front.window.show(); front.window.focus(); }
    // Opening a work window or activating the Dock also revives a blank crashed renderer.
    if (front.contents.isCrashed()) reloadCrashedPage(front.contents, 0);
  }

  const targetsToShow = new Set<string>();
  /**
   * Show the target's last focused window or create one for that target. Substituting a remote window
   * for a local lair command would leave the command waiting indefinitely.
   */
  function showTargetWindow(targetId: string): void {
    if (deps.closed() || (deps.quitting() && !deps.resumeQuitWait())) return;
    const front = registry.lastFocused(targetId);
    if (front) showPage(front);
    else if (windowState.restoring()) targetsToShow.add(targetId);
    else void spawnWindow(targetId);
  }

  /** Always create a new work window, local by default. For remote targets use host preload arguments and register the host ID. */
  function openWindow(targetId: string = 'local'): void {
    // Only show existing windows after remote restart preparation because new ones would miss close preparation.
    if (deps.remoteTransition()) { if (registry.count() > 0) createWindow(); return; }
    if (deps.closed() || (deps.quitting() && !deps.resumeQuitWait())) return;
    void spawnWindow(targetId);
  }

  /** Route close to quit on Linux and on Windows with quit or no tray. macOS stays running after the last window closes. */
  const quitsWhenLast = (): boolean => process.platform !== 'darwin' && (readCloseMode() === 'quit' || !appTray);

  /** Fit pages to the whole content area beneath the preview browser view. */
  function fitView(window: BrowserWindow, view: WebContentsView): void {
    if (window.isDestroyed()) return;
    // Electron positions contentView below the Linux menu bar, so it tracks visible bounds more accurately than getContentSize().
    const { width, height } = window.contentView.getBounds();
    view.setBounds({ x: 0, y: 0, width, height });
  }
  function fitPages(frame: WindowFrame): void {
    for (const page of [frame.active, frame.staged]) if (page && !page.contents.isDestroyed()) fitView(frame.window, page.view);
  }

  /**
   * Without saved bounds, match the focused window's size and offset down and right, wrapping to the work area's top left. Use OS defaults without a focused window.
   * Exact overlap hides the rear window and makes a focus change look like a layout change.
   */
  function besideFront(): { x: number; y: number; width: number; height: number } | undefined {
    const front = registry.lastFocused()?.window;
    if (!front || front.isDestroyed() || front.isMinimized() || front.isFullScreen()) return undefined;
    const { x, y, width, height } = front.getNormalBounds();
    const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
    const step = 28;
    const fits = x + step + width <= area.x + area.width && y + step + height <= area.y + area.height;
    return fits ? { x: x + step, y: y + step, width, height } : { x: area.x, y: area.y, width, height };
  }

  /**
   * Local and remote windows share this frame. Attach the target-specific page separately via buildPage and activatePage.
   * The first page controls reveal on first paint via armReveal.
   */
  function makeFrame(placement?: WindowPlacement): WindowFrame {
    const theme = uiTheme().windowOptions();
    const iconPath = windowIconPath();
    const bounds = placement?.bounds ?? besideFront();
    const window = new BrowserWindow({
      width: bounds?.width ?? 1180, height: bounds?.height ?? 820, ...(bounds ? { x: bounds.x, y: bounds.y } : {}), minWidth: 780, minHeight: 600, title: 'Lair', backgroundColor: theme.backgroundColor,
      ...(iconPath ? { icon: iconPath } : {}),
      // Use the header as the title bar and vertically center macOS controls.
      // On Windows the renderer draws matching controls at the right edge so overlays can cover them.
      // After load, ui-zoom apply adjusts macOS traffic lights to the saved scale.
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: macButtonPosition(1) }
        : process.platform === 'win32' ? { titleBarStyle: 'hidden' as const }
          // Keep the Linux system title bar and hide Electron's menu bar until Alt. removeMenu may disable shortcuts.
          : { autoHideMenuBar: true }),
      // Reveal after the startup screen paints to prevent a white flash.
      show: false,
      // The frame's webContents stays empty. The page supplies the WebContentsView preload, session and arguments.
      webPreferences: { sandbox: true, spellcheck: false, contextIsolation: true, nodeIntegration: false },
    });
    // GNOME X11 can miss maximize requests near mapping. Wait for the visible window to settle on Linux and retry once if needed.
    // Maximize can reveal a window without focusing it, so skip it for hidden tests.
    if (placement?.maximized && !testHidden()) { if (process.platform === 'linux') maximizeAfterShow(window); else window.maximize(); }
    // Reuse an available saved window number to restore its layout after restart.
    let windowSlot = 1;
    if (placement?.slot !== undefined && Number.isSafeInteger(placement.slot) && placement.slot >= 1 && !windowSlots.has(placement.slot)) windowSlot = placement.slot;
    else while (windowSlots.has(windowSlot)) windowSlot++;
    windowSlots.add(windowSlot);
    const savedTargets = placement && (placement.slot === undefined || placement.slot === windowSlot)
      ? placement.saved ?? [placement.targetId] : [];
    const frame: WindowFrame = { window, slot: windowSlot, savedTargets, recentSaved: savedTargets.slice(-MAX_SAVED), active: null, staged: null, stageSeq: 0 };
    frames.set(window, frame);
    // Map Windows and Linux app-command mouse back and forward to chat navigation. The module detaches on close.
    wireSessionNavInput(window, () => frame.active?.contents ?? null);
    // Focus the active page on activation to keep input out of the empty frame webContents. Preserve browser tab focus.
    // Refit the page on window resize.
    const fit = (): void => { fitPages(frame); windowState.changed(); };
    window.on('resize', fit);
    // Also refit on content-only changes such as Linux menu insertion or delayed fullscreen layout. The listener shares contentView's lifetime.
    window.contentView.on('bounds-changed', () => fitPages(frame));
    window.on('move', () => windowState.changed());
    // Reclaim macOS control space in fullscreen. Windows uses maximized state for its button glyph.
    // Infer state from event type because Windows updates the value after dispatch.
    const sendWindowState = (fullscreen: boolean, maximized: boolean) => { if (frame.active) deps.send.toOwner(frame.active.ctx, 'lair:window-state', { fullscreen, maximized }); };
    window.on('maximize', () => { sendWindowState(window.isFullScreen(), true); windowState.changed(); });
    window.on('unmaximize', () => { sendWindowState(window.isFullScreen(), false); windowState.changed(); });
    window.on('enter-full-screen', () => { sendWindowState(true, window.isMaximized()); fit(); });
    window.on('leave-full-screen', () => { sendWindowState(false, window.isMaximized()); fit(); });
    // Clear title prefixes and taskbar flashing on focus. Only titleBase and the prefix set the title because the page is an embedded view.
    // Recheck phone alerts deferred by the remote backend for PC activity on blur, minimize or hide.
    const windowBack = () => deps.remoteHost()?.sendAppEvent('remote:pc-away', [{ reason: 'window' }]);
    const windowHidden = () => {
      if (frame.active) deps.send.toOwner(frame.active.ctx, 'lair:flush-drafts');
      windowBack();
    };
    window.on('blur', windowBack);
    window.on('minimize', windowHidden);
    window.on('hide', windowHidden);
    window.on('focus', () => {
      // Clear only the focused window's target prefix so other targets retain their alerts.
      if (frame.active) deps.clearTitleBadge(frame.active.ctx.targetId);
      deps.applyTitleBadge();
      if (process.platform === 'win32' && !window.isDestroyed()) window.flashFrame(false);
      const page = frame.active;
      const focused = allContents.getFocusedWebContents();
      if (page && !page.contents.isDestroyed() && (!focused || focused === window.webContents)) page.contents.focus();
      frontChanged();
      windowState.changed();
    });
    window.on('responsive', () => deps.log('화면이 다시 응답해.'));
    const owner = window;
    owner.on('close', event => {
      if (deps.closed()) return;
      event.preventDefault();
      const page = frame.active;
      // Close immediately when waiting for remote storage copying because no page exists to prepare.
      if (!page) { if (!deps.quitting()) owner.destroy(); return; }
      if (deps.quitting() || deps.windowClosing(page.ctx.contentsId)) return;
      // Prevent closure while remote restart or restore uses host close preparation. Restart follows shortly.
      if (deps.remoteTransition()) { deps.log('창 닫기 보류 · 원격 다시 시작 준비 중'); return; }
      // Apply OS quit policy only to the last work window. Otherwise prepare and destroy just this window.
      // Windows defaults to quit on last close. Route before the per-window closing flag because requestQuit returns immediately when already active.
      // Cancellation preserves the window and input. Guest quit follows the same rule.
      // Background mode requires a tray icon. Quit without one to avoid leaving an invisible app.
      if (registry.count() <= 1 && quitsWhenLast()) { void deps.requestQuit(undefined, 'last-window-close'); return; }
      deps.setWindowClosing(page.ctx.contentsId, true);
      let quitInstead = false;
      void deps.prepareWindowClose(false, page.ctx).then(ready => {
        if (!ready || owner.isDestroyed()) return;
        // If the icon disappeared during preparation and this is the last window, quit.
        if (process.platform !== 'darwin' && !appTray && registry.count() <= 1) { quitInstead = true; return; }
        // On confirmed closure, save detached window visibility and positions first and skip restoring children closing with the main window.
        frame.active?.previewBrowser?.surface.closing(true);
        owner.destroy();
      }).catch(error => { console.error('작업 창 닫기 준비 실패', error); })
        .finally(() => {
          if (!owner.isDestroyed()) owner.setEnabled(true);
          deps.setWindowClosing(page.ctx.contentsId, false);
          if (quitInstead) void deps.requestQuit(undefined, 'last-window-close');
        });
    });
    owner.once('closed', () => {
      // Dispose active and staged pages. The session manager releases handlers only after the last page leaves.
      for (const page of [frame.active, frame.staged]) if (page) teardownPage(frame, page);
      frame.active = null;
      frame.staged = null;
      frames.delete(owner);
      windowSlots.delete(windowSlot);
      // Concurrent closes can both miss the last-window check. Reapply quit policy once all work windows are gone to avoid an invisible app.
      const lastGone = registry.count() === 0 && !deps.closed() && !deps.quitting() && quitsWhenLast();
      // Keep the final window in the saved list for startup restoration when closing it triggers quit.
      if (!lastGone) windowState.changed();
      // Refresh the menu in case focus moved to a different target.
      if (!lastGone && !deps.closed() && !deps.quitting()) frontChanged();
      if (lastGone) void deps.requestQuit(undefined, 'all-windows-closed');
    });
    return frame;
  }

  /**
   * On Linux maximize 1 second after reveal and retry once after another second if isMaximized still reports a normal window.
   * Stop on the first maximize event to respect manual restoration. Persist maximized state even if quitting during the wait.
   * Linux lacks the macOS and Windows will-resize event to distinguish manual resizing from layout, so still make the first request.
   */
  function maximizeAfterShow(window: BrowserWindow): void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let requests = 0;
    const stop = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      windowState.maximizing(window, false);
      window.removeListener('maximize', stop);
    };
    const request = () => {
      timer = null;
      if (window.isDestroyed()) return;
      if (window.isMaximized() || window.isFullScreen() || requests >= 2) { stop(); windowState.changed(); return; }
      requests += 1;
      window.maximize();
      timer = setTimeout(request, 1000);
    };
    windowState.maximizing(window, true);
    window.once('maximize', stop);
    window.once('show', () => { timer = setTimeout(request, 1000); });
    window.once('closed', stop);
  }

  /**
   * Reveal after the first page paints. Use its dom-ready because the empty frame webContents never emits ready-to-show.
   * Also reveal on load failure or WINDOW_LOAD_LIMIT_MS expiry unless test-hidden.ts requires a hidden window.
   */
  function armReveal(frame: WindowFrame, page: ScreenPage): void {
    const shown = frame.window;
    // Log test hiding for every main window to diagnose visibility issues.
    if (testHidden()) deps.log('시험 숨김(LAIR_NEXT_TEST_HIDDEN=1)이 켜져 주 창과 확인 상자를 보이지 않아.');
    let revealed = false;
    const reveal = () => {
      if (revealed || shown.isDestroyed()) return;
      revealed = true;
      clearTimeout(timer);
      if (!shown.isVisible() && !testHidden()) shown.show();
    };
    const timer = setTimeout(reveal, WINDOW_LOAD_LIMIT_MS);
    page.contents.once('dom-ready', reveal);
    page.contents.once('did-fail-load', reveal);
    shown.once('closed', () => clearTimeout(timer));
    if (restoreFullscreenOnce) {
      restoreFullscreenOnce = false;
      requestFullscreenRestore(shown);
    }
  }

  /**
   * Restore fullscreen after internal Linux restarts. On GNOME X11 the fullscreen creation option only updates internal state.
   * Show a normal window first and request fullscreen once it settles.
   * Near mapping, GNOME decoration can remove FULLSCREEN just after the request. Chromium X11
   * keeps isFullScreen() true, making repeated setFullScreen(true) ineffective. Check the window manager's state
   * and reset the app with setFullScreen(false) before retrying if fullscreen was lost.
   * Cancel on manual leave-full-screen outside lowering. Window manager shortcuts emit no event, so retry only once.
   */
  function requestFullscreenRestore(window: BrowserWindow): void {
    const target: BrowserWindow = window;
    const SETTLE_MS = 1000;
    const VERIFY_MS = 1000;
    const RETRY_GAP_MS = 300;
    const MAX_REQUESTS = 2;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let finished = false;
    let lowering = false;
    let requests = 0;
    const stopped = () => finished || target.isDestroyed();
    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); run(); }, ms);
      timers.add(timer);
    };
    const onLeave = () => {
      if (lowering) return;
      deps.log('다시 시작 전 전체 화면 이어받기: 사용자가 전체 화면을 풀어 취소함');
      finish();
    };
    const begin = () => later(SETTLE_MS, request);
    const finish = () => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (!target.isDestroyed()) { target.removeListener('leave-full-screen', onLeave); target.removeListener('show', begin); }
      target.removeListener('closed', finish);
    };
    const request = () => {
      if (stopped()) return;
      target.setFullScreen(true);
      requests += 1;
      deps.log(`다시 시작 전 전체 화면을 이어받아 전체 화면을 요청함(${requests}번째)`);
      later(VERIFY_MS, () => { void verify(); });
    };
    const verify = async () => {
      if (stopped()) return;
      if (!target.isFullScreen()) { deps.log('다시 시작 전 전체 화면 이어받기: 앱 안에서 전체 화면이 풀려 확인을 그만둠'); finish(); return; }
      const wm = await readX11WindowState(target);
      if (stopped()) return;
      if (wm.state !== 'read') {
        deps.log(`다시 시작 전 전체 화면 이어받기: 창 관리자 상태를 못 읽어 확인하지 않음(${wm.state === 'failed' ? wm.error : wm.state})`);
        finish();
        return;
      }
      if (wm.fullscreen) { deps.log('다시 시작 전 전체 화면 이어받기: 창 관리자 전체 화면 확인됨'); finish(); return; }
      if (requests >= MAX_REQUESTS) { deps.log('다시 시작 전 전체 화면 이어받기: 창 관리자가 전체 화면을 풀어 두어 포기함'); finish(); return; }
      deps.log('다시 시작 전 전체 화면 이어받기: 창 관리자가 전체 화면을 풀어 한 번 내렸다가 다시 요청함');
      lowering = true;
      target.setFullScreen(false);
      later(RETRY_GAP_MS, () => {
        lowering = false;
        request();
      });
    };
    target.on('leave-full-screen', onLeave);
    target.once('show', begin);
    target.once('closed', finish);
  }

  /**
   * Create and register a WebContentsView in the frame and start loading it with the target session and preload arguments.
   * A staged page paints hidden beneath the current page until activatePage completes the in-place switch.
   */
  function buildPage(frame: WindowFrame, targetId: string, host: GuestHost | null, staged: boolean): ScreenPage {
    const window = frame.window;
    const theme = uiTheme().windowOptions();
    const view = new WebContentsView({ webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, spellcheck: false,
      contextIsolation: true, nodeIntegration: false, webSecurity: true, session: sessions.acquire(targetId),
      // Pass remote mode and host OS because shell input follows the OS running the shell.
      additionalArguments: [...guestWindowArguments(host, host ? deps.connections.state(host.hostId) : null), theme.argument, ...theme.convColorArguments,
        // Include pre-paint variables only for a custom theme. Use the remote window's selection, including the host theme if selected.
        ...(host ? themeCustomArgument(deps.themeApply.current(targetId), uiTheme().get().effective) : theme.customArguments),
        // Report the local app version and build even in remote windows.
        // Keep the current layout separate per window.
        ...(staged ? ['--lair-window-staged=1'] : []),
        `--lair-window-slot=${frame.slot}`,
        `--lair-window-start=${frame.savedTargets.includes(targetId) ? 'restored' : 'fresh'}`,
        `--lair-app-version=${app.getVersion()}`, `--lair-app-build=${deps.appBuild}`, `--lair-app-packaged=${app.isPackaged ? '1' : '0'}`,
        // Enable the expanded pseudo-locale only in development builds.
        ...(!app.isPackaged && process.env.LAIR_NEXT_PSEUDO_LOCALE === '1' ? ['--lair-pseudo-locale=1'] : []),
        // Show update text immediately on the startup screen during a trial launch by the updater.
        ...(deps.healthWaiting() ? ['--lair-startup-update=1'] : []),
        // The session manager seeds the first page of a remote session once with this host's keys from local UI storage.
        ...sessions.pageArguments(targetId)] } });
    view.setBackgroundColor(theme.backgroundColor);
    const contents = view.webContents;
    // Keep pages below preview views. Staged pages paint behind the active page.
    window.contentView.addChildView(view, 0);
    // Register remote windows under their host IDs too. teardownPage removes the registration.
    const ctx = registry.add(window, contents, targetId, { staged });
    const page: ScreenPage = { ctx, view, contents, targetId, host, detach: [], released: false };
    wirePage(frame, page);
    fitView(window, view);
    void contents.loadFile(deps.pagePath);
    return page;
  }

  /** Wire popup, context menu, load and crash events. Listeners expire with contents. Use detach for registry cleanup. */
  function wirePage(frame: WindowFrame, page: ScreenPage): void {
    const window = frame.window;
    const contents = page.contents;
    const ctx = page.ctx;
    const layoutSaved = (event: Electron.IpcMainEvent): void => {
      if (event.senderFrame !== contents.mainFrame || frame.active !== page || frame.savedTargets.includes(page.targetId)) return;
      frame.savedTargets.push(page.targetId);
      frame.recentSaved = frame.savedTargets.slice(-MAX_SAVED);
      windowState.savedChanged(frame.slot, frame.recentSaved);
    };
    const pageIpc = contents.ipc;
    pageIpc.on('lair:window-layout-saved', layoutSaved);
    page.detach.push(() => pageIpc.removeListener('lair:window-layout-saved', layoutSaved));
    // Allow about:blank once with a single-use name issued over trusted IPC. Reject all other popups.
    contents.setWindowOpenHandler(details => {
      const options = page.previewBrowser?.surface.claimOpen(details.frameName, details.url);
      return options ? { action: 'allow', overrideBrowserWindowOptions: options } : { action: 'deny' };
    });
    contents.on('did-create-window', child => {
      auxChildren.add(child);
      child.once('closed', () => { auxChildren.delete(child); });
      page.previewBrowser?.surface.adopt(child);
      if (child.isDestroyed()) return;
      registry.adoptAux(child, ctx);
      // On Windows and Linux attach a menu hidden even from Alt to preserve shortcuts in detached pages. Sync the app menu on focus.
      if (process.platform !== 'darwin') {
        const attachMenu = (): void => { if (!child.isDestroyed()) { child.setMenu(Menu.getApplicationMenu()); child.setAutoHideMenuBar(false); child.setMenuBarVisibility(false); } };
        attachMenu();
        child.on('focus', attachMenu);
        child.once('closed', () => { child.removeListener('focus', attachMenu); });
      }
    });
    // Provide native editing and selection context menus. The renderer supplies app-specific menus.
    attachContextMenu(contents);
    // Read and send current state at load time, outside transitions.
    contents.on('did-finish-load', () => { if (!window.isDestroyed()) deps.send.toOwner(ctx, 'lair:window-state', { active: frame.active === page, fullscreen: window.isFullScreen(), maximized: window.isMaximized() }); });
    contents.on('did-finish-load', deps.applyUiZoom);
    // Name saved files that could not be read, once the first page can show alerts.
    contents.once('did-finish-load', () => {
      if (unreadableNotice) return;
      unreadableNotice = true;
      setTimeout(() => watchUnreadableFiles(message => { deps.send.toAll('lair:error', message, false); }), 1500);
    });
    // Reload removes full-window overlays. Restore hidden controls only for the active page.
    contents.on('did-navigate', () => { if (!window.isDestroyed() && frame.active === page) setWindowButtonsHidden(window, false); });
    // Register lair:renderer-ready once in registerSettingsIpc to avoid duplicate registration when restoring multiple windows.
    contents.on('will-navigate', event => event.preventDefault());
    // Filter HTML canvas frame navigation and network requests. Report blocked navigation to the UI. The session manager installs request cancellation.
    guardCanvas(contents, (token, url) => { deps.send.toOwner(ctx, 'lair:canvas-blocked', { token, url }); });
    // Log renderer crashes and unhandled errors.
    // Terminals survive renderer loss or reload. The new renderer reattaches to the helper's screen model.
    contents.on('dom-ready', () => { reloadPending.delete(contents); });
    contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame) reloadPending.delete(contents); });
    contents.on('render-process-gone', (_event, details) => {
      // A crash removes overlays, so restore hidden window controls.
      if (!window.isDestroyed() && frame.active === page) setWindowButtonsHidden(window, false);
      if (details.reason !== 'clean-exit') {
        reloadPending.delete(contents);
        deps.reportMainError('화면', `화면 프로세스가 사라졌어(${details.reason}, 종료 코드 ${details.exitCode}).`);
        deps.failUpdateTrial(systemText('desktopSystem.update.rendererGone', { reason: details.reason, code: details.exitCode }));
        // Skip reload when quitting after a failed update trial. Otherwise reload only this page, preserving backend, remote access and terminals.
        // Complete pending close, quit or restart saves successfully because no renderer state remains to save.
        // Still schedule recovery in case a failed pre-restore backup, quit or restart leaves the window open.
        // Before reload recheck quitting, closure, destruction and isCrashed so only surviving crashed pages recover.
        const preparing = deps.closePreparation(ctx.contentsId);
        if (preparing) {
          deps.log('닫기 준비를 기다리던 중 화면이 멈춰 저장 대기를 마친 것으로 넘어갔어.');
          preparing.finish();
        }
        if (!deps.quitting() && !deps.closed()) reloadCrashedPage(contents, 500);
      }
    });
    // Skip lair-scene: frame error logs because repeated synchronous file writes can block the main process.
    contents.on('console-message', details => {
      if (details.level !== 'error' || details.sourceId.startsWith('lair-scene:') || details.frame?.url.startsWith('lair-scene:')) return;
      logLine('screen', `${details.message} (${basename(details.sourceId)}:${details.lineNumber})`);
    });
    contents.on('unresponsive', () => deps.log('화면이 응답하지 않아.'));
  }

  /** Idempotently clear close preparation, registration, preview and listeners, release the session, detach and close the page. */
  function teardownPage(frame: WindowFrame, page: ScreenPage): void {
    // Fail only this page's close preparation.
    deps.closePreparation(page.ctx.contentsId)?.finish(new Error(t('desktop.close.draftClosed')));
    // Registry removal triggers cleanup of the page's ports, streams and subscriptions.
    registry.remove(page.ctx.contentsId);
    for (const stop of page.detach.splice(0)) stop();
    page.previewBrowser?.dispose();
    page.previewBrowser = undefined;
    previewBrowsers.delete(page.ctx.contentsId);
    clearTimeout(reloadTimers.get(page.contents));
    reloadTimers.delete(page.contents);
    if (!page.released) { page.released = true; sessions.release(page.targetId); }
    if (!frame.window.isDestroyed()) { try { frame.window.contentView.removeChildView(page.view); } catch { /* Already detached. */ } }
    // Closing the frame does not automatically close the view's webContents.
    if (!page.contents.isDestroyed()) { try { page.contents.close(); } catch { /* Already closing. */ } }
  }

  /**
   * Activate the new page. Unregister the previous one to clear ports, streams and subscriptions, then close its browser and view.
   * Only then create the new preview browser using the previous window number and saved tabs.
   */
  function activatePage(frame: WindowFrame, page: ScreenPage): void {
    const window = frame.window;
    if (window.isDestroyed()) { teardownPage(frame, page); return; }
    const old = frame.active;
    if (frame.staged === page) frame.staged = null;
    registry.activate(page.ctx, old?.ctx);
    frame.active = page;
    if (frame.savedTargets.includes(page.targetId) && frame.savedTargets.at(-1) !== page.targetId) {
      frame.savedTargets = [...frame.savedTargets.filter(id => id !== page.targetId), page.targetId];
      frame.recentSaved = frame.savedTargets.slice(-MAX_SAVED);
    }
    bindScreenPage(window, page.contents);
    // Resend window state on activation because it may have changed during staging, e.g. maximization.
    if (old) deps.send.toOwner(page.ctx, 'lair:window-state', { active: true, fullscreen: window.isFullScreen(), maximized: window.isMaximized() });
    if (old) {
      // On a committed switch, save detached browser window visibility and bounds before skipping restoration, as on main window close.
      old.previewBrowser?.surface.closing(true);
      teardownPage(frame, old);
    }
    const host = page.host;
    page.previewBrowser = createPreviewBrowser({ window, dataDirectory: deps.dataDirectory, log: line => deps.log(line), boardShot: deps.boardShot, humanNote: deps.humanNote,
      sessions: previewSessions, shared: previewShared, windowSlot: frame.slot,
      // Notify only the browser's original page while registered. Old browser cleanup must never reach the replacement page.
      send: (channel: IpcEventChannel, payload: unknown) => { deps.send.toOwner(page.ctx, channel, payload); },
      // Forward local window archive changes to remote devices too.
      ...(host ? {} : { libraryEvent: (channel: IpcEventChannel, payload: unknown) => { deps.remoteHost()?.sendAppEvent(channel, [payload]); } }),
      // Tunnel guest requests for local names to the same port on the host fixed at page creation.
      ...(host ? { guest: { hostId: host.hostId, openTunnel: (name: string, port: number) => {
        const connection = deps.connections.get(host.hostId);
        if (!connection) return Promise.reject(new Error(t('desktop.browser.guestDisconnected')));
        return connection.openPreviewTunnel(name, port);
      } } } : {}) });
    previewBrowsers.set(page.ctx.contentsId, page.previewBrowser);
    page.previewBrowser.hostLink(host ? deps.connections.state(host.hostId)?.phase === 'connected' : false);
    fitPages(frame);
    deps.applyUiZoom();
    if (window.isFocused() && !page.contents.isDestroyed()) page.contents.focus();
    frontChanged();
    windowState.changed();
  }

  /**
   * Create a work window for the target. Complete the initial remote storage copy before creating the first page. Unknown hosts open locally.
   * Return the frame, first page and window number so AI can await first paint. Return null if the window or app closed before page creation.
   */
  async function spawnWindow(targetId: string, placement?: WindowPlacement): Promise<SpawnedWindow | null> {
    // Look up the registered host and fall back to a local window for unknown targets.
    const host = targetId === 'local' ? null : deps.connections.host(targetId);
    if (targetId !== 'local' && !host) return spawnWindow('local', placement && { ...placement, targetId: 'local' });
    const frame = makeFrame(placement);
    // Wait for custom theme loading only for the first window. Later windows use cached values.
    if (!themeLoaded) await loadTheme();
    if (host) {
      await sessions.ready(targetId).catch(error => deps.log(`화면 저장값 복사 준비 오류 · ${error instanceof Error ? error.message : String(error)}`));
    }
    if (frame.window.isDestroyed() || deps.closed()) return null;
    const page = buildPage(frame, targetId, host, false);
    armReveal(frame, page);
    activatePage(frame, page);
    return { window: frame.window, contents: page.contents, slot: frame.slot };
  }

  /** Stage a hidden page in the new target session. Use the returned handle to commit or discard the switch. */
  async function stagePage(window: BrowserWindow, targetId: string): Promise<StagedPage> {
    const frame = frames.get(window);
    const host = targetId === 'local' ? null : deps.connections.host(targetId);
    if (!frame || window.isDestroyed() || (targetId !== 'local' && !host)) throw new Error(t('desktop.switch.noWindow'));
    const seq = ++frame.stageSeq;
    // Discard any previous staged page to keep just one per window.
    if (frame.staged) { const previous = frame.staged; frame.staged = null; teardownPage(frame, previous); }
    if (!themeLoaded) await loadTheme();
    if (host) await sessions.ready(targetId).catch(error => deps.log(`화면 저장값 복사 준비 오류 · ${error instanceof Error ? error.message : String(error)}`));
    if (window.isDestroyed() || frame.stageSeq !== seq) throw new Error(t('desktop.switch.loadFailed'));
    const page = buildPage(frame, targetId, host, true);
    frame.staged = page;
    return {
      ctx: page.ctx, contents: page.contents,
      activate: () => { if (frame.staged === page) activatePage(frame, page); },
      discard: () => { if (frame.staged === page) frame.staged = null; teardownPage(frame, page); },
    };
  }

  /**
   * Just before a committed swap, call the outgoing page's window.__lairSwitchReplacing once for screen-ai-computers.ts.
   * Pass targetId so only matching AI requests finish as started. Await the promise that resolves after sending the reply.
   * Proceed immediately if absent or after REPLACE_NOTICE_MS if unresponsive. Never throw.
   */
  async function announceReplace(ctx: PageContext, targetId: string): Promise<void> {
    const contents = registry.entry(ctx)?.contents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const won = await Promise.race([
        contents.executeJavaScript(`(async () => { const notice = window.__lairSwitchReplacing; if (typeof notice === "function") await notice(${JSON.stringify(targetId)}); })()`).then(() => 'answered' as const),
        new Promise<'limit'>(resolve => { timer = setTimeout(() => resolve('limit'), REPLACE_NOTICE_MS); }),
      ]);
      if (won === 'limit') deps.log('창 전환 직전 알림이 상한 안에 끝나지 않았어(바꿔 붙이기는 계속)');
    } catch (error) {
      deps.log(`창 전환 직전 알림 실패(바꿔 붙이기는 계속) · ${error instanceof Error ? error.message : String(error)}`);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** In-place switches and new windows are also used by the main-process menu and AI handlers. */
  const windowSwitch = createWindowSwitch({
    registry, connections: deps.connections, send: deps.send,
    stage: stagePage,
    spawn: targetId => spawnWindow(targetId),
    onFirstPaint,
    prepareClose: ctx => deps.prepareWindowClose(false, ctx),
    setClosing: (contentsId, on) => deps.setWindowClosing(contentsId, on),
    announceReplace: (ctx, targetId) => announceReplace(ctx, targetId),
    ending: () => deps.closed() || deps.quitting(),
    loadLimitMs: WINDOW_LOAD_LIMIT_MS,
    log: line => deps.log(line),
  });

  /** Subscribe to lair:first-paint. accepts defaults to all pages. Return an unsubscribe function. */
  function onFirstPaint(listener: () => void, accepts: (contents: WebContents) => boolean = () => true): () => void {
    const item = { run: listener, accepts };
    paintListeners.add(item);
    return () => { paintListeners.delete(item); };
  }

  /**
   * Restore work-window-state.ts entries at startup. Try remote connections first and still open windows on failure to show connection status.
   * Without a saved list, try the saved remote target and open locally if missing or unreachable.
   */
  async function restoreWindows(): Promise<void> {
    await windowState.restore(async placement => {
      if (deps.closed() || deps.quitting()) return;
      if (placement.targetId !== 'local') await deps.connections.open(placement.targetId).catch(error => deps.log(`저장된 창의 연결을 열지 못했어(창은 열어) · ${error instanceof Error ? error.message : String(error)}`));
      await spawnWindow(placement.targetId, placement);
    }, async saved => {
      if (!saved) { await spawnWindow('local'); return; }
      try { await deps.connections.open(saved); }
      catch (error) {
        deps.log(`저장된 대상 연결을 열지 못해 이 컴퓨터 창으로 열어 · ${error instanceof Error ? error.message : String(error)}`);
        await spawnWindow('local');
        return;
      }
      await spawnWindow(saved);
    });
    // Check restored windows first because the CLI target may have appeared later in the list.
    for (const target of targetsToShow) showTargetWindow(target);
    targetsToShow.clear();
  }

  /** Find the preview browser by window or page contents. Return undefined outside work windows. */
  function previewBrowserFor(target: WebContents | BrowserWindow | null | undefined): PreviewBrowser | undefined {
    if (!target) return undefined;
    if (target instanceof BrowserWindow) {
      const page = registry.byWindow(target);
      return page ? previewBrowsers.get(page.ctx.contentsId) : undefined;
    }
    return target.isDestroyed() ? undefined : previewBrowsers.get(target.id);
  }

  /** All work window preview browsers for shutdown cleanup, cancellation and forget requests. */
  const allPreviewBrowsers = (): PreviewBrowser[] => [...previewBrowsers.values()];

  /** Find the browser owning a tab via one copyView map lookup per window without listing tabs. Return undefined if absent. */
  function browserOfTab(tabId: string): PreviewBrowser | undefined {
    for (const browser of previewBrowsers.values()) if (browser.copyView?.(tabId)) return browser;
    return undefined;
  }

  /** Last focused local browser for AI calls without tab IDs and phone or web controls, or undefined if none. */
  const localBrowser = (): PreviewBrowser | undefined => previewBrowserFor(registry.lastFocused('local')?.window);

  /**
   * Use the live local browser of the page that launched the terminal. Only terminals without an original launcher (e.g. phone) use the last focused local browser.
   * Drop requests from vanished or remote launchers to avoid targeting another window.
   */
  const localBrowserOf = (launcher: PageContext | null): PreviewBrowser | undefined =>
    launcher === null ? localBrowser() : (launcher.targetId === 'local' && registry.isLive(launcher) ? previewBrowsers.get(launcher.contentsId) : undefined);

  /** For phone or web controls, use the tab owner or fall back to the last focused local browser for missing or unknown IDs. */
  const browserFor = (tabId?: string): PreviewBrowser | undefined => (tabId === undefined ? undefined : browserOfTab(tabId)) ?? localBrowser();

  /** Resolve AI browser calls from browser/agent-call.ts. */
  // Restrict remote device requests to local windows to avoid exposing tabs from other hosts.
  const ownBrowsers = (): PreviewBrowser[] => registry.pages('local').flatMap(page => previewBrowsers.get(page.ctx.contentsId) ?? []);
  const browserRoutes = { all: ownBrowsers, ownerOf: (tabId: string) => ownBrowsers().find(browser => browser.copyView?.(tabId)), local: localBrowser, humanNote: deps.humanNote, boardShot: deps.boardShot };

  /** Register device theme and close settings IPC once after readiness. Return cleanup for first paint, switching and storage copy handlers. */
  function registerSettingsIpc(): () => void {
    // Host and remote windows share the local theme. Guest mode stores it in the local data directory too.
    deps.ipc.handle('lair:ui-theme', () => uiTheme().get());
    // When supplied, update only the second argument's conversation color display setting on this channel.
    deps.ipc.handle('lair:set-ui-theme', (_event, preference: unknown, convColor?: unknown) => {
      const theme = convColor !== undefined ? uiTheme().setConvColor(convColor) : uiTheme().set(preference);
      uiTheme().apply(registry.windows());
      return theme;
    });
    // Window close behavior stays device-local even in the guest UI.
    deps.ipc.handle('lair:close-behavior', () => closeBehavior());
    deps.ipc.handle('lair:set-close-behavior', async (_event, mode: unknown) => setCloseBehavior(mode));
    // Hide or restore window controls as the renderer opens or closes full-window overlays.
    deps.ipc.on('lair:window-buttons-hidden', (event, hidden: unknown) => {
      const page = registry.fromSender(event);
      const target = page ? registry.entry(page)?.window : undefined;
      if (target && !target.isDestroyed()) setWindowButtonsHidden(target, hidden === true);
    });
    // Handle renderer-drawn Windows minimize and maximize controls. Close uses lair:close-window.
    deps.ipc.on('lair:window-control', (event, action: unknown) => {
      const page = registry.fromSender(event);
      const target = page ? registry.entry(page)?.window : undefined;
      if (!page || !target || target.isDestroyed()) return;
      if (action === 'minimize') {
        deps.send.toOwner(page, 'lair:flush-drafts');
        target.minimize();
      }
      else if (action === 'toggle-maximize') { if (target.isMaximized()) target.unmaximize(); else target.maximize(); }
    });
    // Share one first-paint registration among subscribers for remote startup and in-place switches.
    const stops: Array<() => void> = [deps.ipc.on('lair:first-paint', event => { startupMarks.firstPaint(); for (const item of [...paintListeners]) if (item.accepts(event.sender)) item.run(); })];
    // The renderer signals after painting the first snapshot, later than did-finish-load. Report once from any work page during update health monitoring.
    let paintedSignalled = false;
    stops.push(deps.ipc.on('lair:startup-stall', (_event, at: unknown, ms: unknown) => startupMarks.screenStall(at, ms), event => registry.ofContents(event.sender) !== null));
    stops.push(deps.ipc.on('lair:renderer-ready', () => {
      startupMarks.inputReady();
      if (paintedSignalled || !deps.healthWaiting()) return;
      paintedSignalled = true;
      deps.markPainted();
    }, event => registry.ofContents(event.sender) !== null));
    // Switch the registered sender's window or open a new one for the target. window-switch validates target IDs.
    const targetOf = (input: unknown): unknown => (input as { targetId?: unknown } | null)?.targetId;
    // Return TargetSwitchOutcome if the outgoing page remains. A swap disposes it before the reply arrives.
    // Settle AI call IDs even on exceptions or undeliverable replies after a swap. Leave the reply unchanged.
    // Include the registered sender ctx because only the originating page can settle its ID. Skip unregistered senders.
    stops.push(deps.ipc.handle('lair:window-switch-target', async (event, input: unknown): Promise<TargetSwitchOutcome> => {
      const rawCall = (input as { callId?: unknown } | null)?.callId;
      const callId = typeof rawCall === 'string' && rawCall.length > 0 && rawCall.length <= SWITCH_CALL_ID_MAX ? rawCall : undefined;
      const ctx = deps.registry.fromSender(event);
      try {
        if (!ctx) throw new Error(t('desktop.switch.noWindow'));
        const outcome = await windowSwitch.switchTargetOutcome(ctx, targetOf(input) as string);
        if (callId) deps.settleSwitch?.(callId, switchResult(outcome), ctx);
        return outcome;
      } catch (error) {
        if (callId && ctx) deps.settleSwitch?.(callId, { ok: false, code: 'failed', message: error instanceof Error && error.message ? error.message.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') : t('desktop.switch.loadFailed') }, ctx);
        throw error;
      }
    }));
    // Return the new window number. For AI waitMs, include one first-paint wait result bounded by the window load timeout.
    // Like the menu's openWindow, waiting calls skip creation during remote restart preparation.
    stops.push(deps.ipc.handle('lair:window-open-target', async (_event, input: unknown): Promise<TargetWindowOpened> => {
      const raw = (input as { waitMs?: unknown } | null)?.waitMs;
      const waitMs = typeof raw === 'number' && Number.isFinite(raw) ? Math.min(Math.max(0, Math.floor(raw)), WINDOW_LOAD_LIMIT_MS) : undefined;
      if (waitMs !== undefined && deps.remoteTransition()) return { state: 'unavailable' };
      return windowSwitch.openTargetWindowReported(targetOf(input) as string, waitMs);
    }));
    // Two storage copy queries for the first page of a new remote session.
    stops.push(sessions.registerIpc(deps.ipc.sync));
    // Return raw legacy pane sets from the default session once for remote senders only. Report empty otherwise.
    stops.push(deps.ipc.handle('lair:pane-sets-legacy', async event => {
      const ctx = deps.registry.fromSender(event);
      return ctx ? sessions.legacyPaneSets(ctx.targetId) : { ok: true, raw: null };
    }));
    // Optional cleanup for first-paint, switch and storage copy registrations that normally live until exit.
    return () => { for (const stop of stops.splice(0)) stop(); };
  }

  /** Device close setting or null on unsupported systems. */
  function closeBehavior(): { mode: CloseMode } | null {
    return process.platform === 'darwin' || process.platform === 'linux' ? null : { mode: readCloseMode() };
  }

  /** Change close behavior for both renderer IPC and AI app actions. Return null on unsupported systems. */
  async function setCloseBehavior(mode: unknown): Promise<{ mode: CloseMode } | null> {
    if (process.platform === 'darwin') return null;
    if (mode !== 'quit' && mode !== 'background') throw new Error(t('desktop.settings.closeModeUnknown'));
    if (mode === 'background') {
      // Save only if the icon can be created to prevent window closure from leaving an invisible app.
      if (!await syncTray('background')) {
        // Even with background saved, use and report quit for this run.
        closeModeForcedQuit = true;
        void syncTray('quit');
        throw new Error(t('desktop.settings.noTray'));
      }
      closeModeForcedQuit = false;
      writeCloseMode(mode);
      return { mode };
    }
    writeCloseMode(mode);
    await syncTray('quit');
    return { mode };
  }

  /** Start the tray icon before guest startup can return early. */
  function startTray(): void {
    // Create the tray icon before the early guest startup return.
    // If creation fails with background saved, use quit for this run.
    {
      const savedMode = readCloseMode();
      void syncTray(savedMode).then(made => {
        if (savedMode === 'background' && process.platform !== 'darwin' && !made && !deps.closed()) {
          closeModeForcedQuit = true;
          deps.log('창 닫기: 저장값은 background 지만 알림 영역 아이콘이 없어 이 실행 동안 quit 로 동작한다.');
        }
      });
    }
  }

  /** Remove the tray icon on exit. */
  function destroyTray(): void {
    appTray?.destroy();
    appTray = null;
  }

  return {
    /** Last focused work window for callers awaiting migration. */
    current: (): BrowserWindow | null => registry.lastFocused()?.window ?? null,
    /** Page contents of the last focused work window. The frame's own webContents is empty. */
    currentContents: (): WebContents | null => registry.lastFocused()?.contents ?? null,
    /** Get page contents for callers that only know the frame. */
    screenOf: screenContentsOf,
    /** Last focused local window for phone and web access to local UI settings. Exclude remote windows. */
    currentLocal: (): BrowserWindow | null => registry.lastFocused('local')?.window ?? null,
    /** Last focused window's preview browser for callers awaiting migration. */
    previewBrowser: (): PreviewBrowser | undefined => previewBrowserFor(registry.lastFocused()?.window),
    /** Return true when a tab consumes menu zoom instead of the app. Give the focused detached window's owner first chance. */
    zoomBrowser: (step: PreviewZoomStep): boolean => routeBrowserZoom(allPreviewBrowsers(), previewBrowserFor(registry.lastFocused()?.window), step),
    previewBrowserFor,
    /** Browser access across windows, by tab or local focus, and routing for phone, web and AI calls. */
    previewBrowsers: allPreviewBrowsers, browserOfTab, localBrowser, localBrowserOf, browserFor, browserRoutes,
    /** Detached browser windows owned by work windows for hiding and restoring during quit waits. */
    auxWindows: (): BrowserWindow[] => [...auxChildren],
    /** Menu and AI entry points for switching by sender context or frame and target ID, or opening another computer's window. */
    switchTarget: windowSwitch.switchTarget, openTargetWindow: windowSwitch.openTargetWindow, openTargetWindowFrom: windowSwitch.openTargetWindowFrom,
    /** Rebuild the focused window's app menu after the registered computer list changes. */
    refreshMenu: (): void => frontChanged(true),
    /** Restore windows at startup and save them on exit. */
    restoreWindows, flushWindowState: windowState.flush,
    /** Subscribe to first paint for pages matching accepts. Return an unsubscribe function. */
    onFirstPaint,
    createWindow, showTargetWindow, openWindow, readCloseMode, closeBehavior, setCloseBehavior, themeState: () => uiTheme().get(), syncTray, registerSettingsIpc, startTray, destroyTray,
  };
}
