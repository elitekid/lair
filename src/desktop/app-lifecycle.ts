import { configureDeferredRestart, type DeferredRestartContext } from './deferred-restart';
import { app, clipboard, dialog, screen, type BrowserWindow, type Rectangle, type UtilityProcess } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CloseMode, RemoteBlocker, RemoteResolve } from '../shared/contracts';
import { BACKEND_CLOSE_EXIT_WAIT_MS, BACKEND_CLOSE_KILL_CONFIRM_MS, BACKEND_CLOSE_RESPONSE_LIMIT_MS } from '../shared/close-budget';
import { t } from '../shared/i18n/desktop';
import { wire, wireLocal, wireOf } from '../shared/i18n/wire';
import type { Origin } from '../host/request-gate';
import { wireRefusal as doorRefusal } from '../host/remote-channels/common';
import type { DataLock } from '../host/data-lock.js';
import { logDirectory } from '../backend/app-log';
import { removePlannedRestorePlan } from '../backend/restore';
import { BackendLostError, CLOSE_TIMEOUT_CODE, type BackendStatus, type CallBackendOptions } from './backend-link';
import { blockedRefusal } from './remote-lifecycle';
import { ownedMessageBox } from './message-box';
import { testHidden } from './test-hidden';
import { withLaunchFlags } from './single-instance';
import { prepareLinuxRelaunch, type LinuxRelaunch } from './linux-relaunch';
import { readX11WindowState } from './x11-window-state';
import { LAUNCH_AGENT_ENV, LAUNCH_AGENT_RESTART_CODE } from './host-keeper';
import type { ScreenHost } from './screen-host';
import type { RemoteHost } from './remote-host';
import type { PreviewBrowser } from './preview-browser';
import type { Send } from './targets/send';
import type { PageContext, PageEntry, WindowRegistry } from './targets/window-registry';
import type { registerTerminal } from './terminal';
import type { copyDataFiles } from './update/apply';
import type { UpdateJob } from './update/types';

export interface AppLifecycleDeps {
  /** Initial startup gate state for launches requiring the Mac data lock check. */
  needsMacDataLock: boolean;
  /** Look up the last focused workspace or null for dialogs and Linux restart arguments. Windows may be recreated. */
  window(): BrowserWindow | null;
  /** Workspace registry for close preparation and shutdown. */
  registry: Pick<WindowRegistry, 'pages' | 'entry' | 'lastFocused'>;
  /** Send close preparation via toOwner and overlays or reloads via toAll or toTarget. */
  send: Pick<Send, 'toOwner' | 'toAll' | 'toTarget'>;
  backend(): UtilityProcess | undefined;
  backendFailure(): string;
  backendExited(): boolean;
  /** Whether file output (copy or backup) is busy. */
  fileOutputBusy(): boolean;
  /** Whether a connected computer window is downloading a host file locally. */
  guestSaving(): boolean;
  /** Check capture and recording uploads to the host board for one initiating page or all pages on quit or restart. */
  guestBoardBusy(ctx?: PageContext): boolean;
  terminals(): ReturnType<typeof registerTerminal> | undefined;
  screenHost(): ScreenHost | undefined;
  remoteHost(): RemoteHost | undefined;
  /** Per-window preview browsers save detached window state and skip restoration independently. */
  previewBrowsers(): PreviewBrowser[];
  /** Hide and restore detached browser windows alongside their owners during deferred quit. */
  auxWindows(): BrowserWindow[];
  /** History backup or restore in progress. */
  backupBusy(): boolean;
  /** Query backend status. */
  status(): Promise<BackendStatus>;
  /** Query status before quit or restart. */
  statusForClose(): Promise<BackendStatus | 'unresponsive' | 'not-ready'>;
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  readCloseMode(): CloseMode;
  copyDataFiles: typeof copyDataFiles;
  startUpdateHelper(update: { job: UpdateJob; workDir: string }): boolean;
  /** update-health trialSettled resolves when monitoring ends. Null without monitoring. Abort signal to stop waiting. */
  updateTrialSettled(signal: AbortSignal): Promise<void> | null;
  /** Open or focus the main window when a notification cancels deferred quit. */
  openWindow(): void;
  /** On quit or restart only, await registry.closeAll and shutdown of the shared tunnel manager and SSH children. */
  closeConnections(): Promise<void>;
  /** Write one main process log entry. */
  log(line: string): void;
  /** Mark intentional backend exit to avoid crash handling and update trial failure. */
  markBackendClosedNormally(): void;
  /** Flush pending zoom changes because app.exit skips will-quit. */
  flushUiZoom(): void;
  /** Run quit-cleanup.ts once before app.exit outside the initial startup gate. */
  finalCleanup(): void;
  launchId: string;
  dataDirectory: string;
  /** Character limit per copy click shared with the main process handler. */
  maxCopyText: number;
  /** Fullscreen flag for internal Linux restart. */
  relaunchFullscreenFlag: string;
  /** Strip only standalone flags without values. */
  withoutStandaloneFlag(args: string[], flag: string): string[];
}

export function createAppLifecycle(deps: AppLifecycleDeps) {
  let quitting = false;
  let closed = false;
  /** Data lock and previous backend checks are pending. No backend, terminals or remote gateway need shutdown preparation yet. */
  let startupGate = deps.needsMacDataLock;
  let macDataLock: DataLock | null = null;
  let backendClosing = false;
  /** Track contentsIds awaiting save or confirmation independently so other windows remain usable. Quit and restart require an empty set. */
  const windowsClosing = new Set<number>();
  /** Remote restarts skip host prompts. */
  /** Remote restart or restore already checked blockers and prepared windows. Avoid host dialogs. */
  let remotePrepared = false;
  /** Block new remote work and terminal input from preflight through restart or restore. */
  let remoteTransition = false;
  /** Consent to disconnect running terminals for scheduled remote restart. Recheck immediately before restart. */
  let remoteConsent: RemoteResolve | null = null;
  /** One preparation per page (contentsId) allows concurrent window preparation. */
  const closePreparations = new Map<number, { id: string; owner: BrowserWindow; frame: Electron.WebFrameMain; finish(error?: Error): void }>();
  /** Keep this quit promise for a second --lair-quit arriving during confirmation to follow. */
  let quitInFlight: Promise<'quit' | 'cancelled' | 'busy'> | null = null;
  /** Active termination signal (SIGTERM, SIGINT or SIGHUP). Clean up and exit without prompts. */
  let systemQuit: string | null = null;
  /** Abort on system shutdown to dismiss all module dialogs with cancel values. */
  const systemAbort = new AbortController();
  let systemLimitTimer: NodeJS.Timeout | null = null;
  let systemResumeQueued = false;
  let signalsWatched = false;
  /** System shutdown wait limit for file output and rejected backend close retries. */
  const SYSTEM_WAIT_LIMIT_MS = 20000;

  /** Cancellation handle present only while update monitoring defers quit. */
  let quitWait: { resume(): void } | null = null;
  /** Restore hidden windows in finally if reopening or a later error cancels quit. */
  let waitHidden: BrowserWindow[] = [];

  /**
   * Quitting during the post-update health trial triggers rollback. The previous version cannot open migrated data.
   * Hide windows until monitoring ends, then quit. Reopening via Dock or relaunch cancels quit and restores them.
   * Signals bypass waiting. Return 'none' for no wait, 'waited' to continue or 'cancelled' on reopening.
   */
  async function waitUpdateTrial(automatic = false): Promise<'none' | 'waited' | 'cancelled'> {
    const detach = new AbortController();
    const settled = systemQuit ? null : deps.updateTrialSettled(detach.signal);
    if (!settled) return 'none';
    if (automatic) {
      detach.abort();
      return 'cancelled';
    }
    // Record detached browser visibility before hiding. On cancellation closing(false) in finally restores it.
    closingBrowsers(true);
    const parents = [...deps.registry.pages().map(page => page.window), ...deps.auxWindows()].filter(win => !win.isDestroyed());
    // Windows keeps child windows, such as a page's small window, on screen when only the parent hides.
    waitHidden = [...new Set([...parents, ...parents.flatMap(win => win.getChildWindows())])].filter(win => win.isVisible());
    for (const win of waitHidden) win.hide();
    deps.log('갱신 확인이 끝나지 않아 창만 숨기고 확인이 끝나면 끝내');
    const proceed = await new Promise<boolean>(resolve => {
      let done = false;
      const finish = (go: boolean): void => {
        if (done) return;
        done = true;
        quitWait = null;
        systemAbort.signal.removeEventListener('abort', onAbort);
        detach.abort();
        resolve(go);
      };
      const onAbort = (): void => finish(true);
      quitWait = { resume: () => finish(false) };
      systemAbort.signal.addEventListener('abort', onAbort, { once: true });
      void settled.then(() => finish(true));
    });
    deps.log(proceed ? '갱신 확인이 끝나 미룬 끄기를 이어가' : '미룬 끄기를 다시 열기로 취소');
    return proceed ? 'waited' : 'cancelled';
  }

  /** Return true if reopening cancelled deferred quit. Clear quitting immediately to allow opening a window. Finally restores the rest. */
  function resumeQuitWait(): boolean {
    if (!quitWait) return false;
    quitWait.resume();
    quitting = false;
    return true;
  }

  /** Notify all browsers of confirmed (true) or cancelled (false) quit to manage detached window state, position and restoration. */
  function closingBrowsers(on: boolean): void {
    for (const browser of deps.previewBrowsers()) browser.surface.closing(on);
  }

  /** Restore input to prepared windows after quit or restart cancellation. */
  function enableWindows(): void {
    for (const page of deps.registry.pages()) if (!page.window.isDestroyed()) page.window.setEnabled(true);
  }

  /** Dismiss this module's dialogs on system shutdown. */
  function box(options: Electron.MessageBoxOptions, owner?: BrowserWindow | null): Promise<Electron.MessageBoxReturnValue> {
    // Use local controllers and detach listeners afterward to avoid accumulating handlers on the process-wide systemAbort.signal.
    const local = new AbortController();
    const forward = (): void => local.abort();
    if (systemAbort.signal.aborted) local.abort();
    else systemAbort.signal.addEventListener('abort', forward, { once: true });
    return ownedMessageBox({ ...options, signal: local.signal }, owner).finally(() => systemAbort.signal.removeEventListener('abort', forward));
  }

  /** Count board uploads started by specified pages on close or switch, or all uploads on quit or restart. */
  async function fileOutputBlocksClose(pages?: PageContext[]): Promise<boolean> {
    const owner = deps.window();
    const boardBusy = pages ? pages.some(ctx => deps.guestBoardBusy(ctx)) : deps.guestBoardBusy();
    if (deps.fileOutputBusy() || deps.guestSaving() || boardBusy) {
      if (remotePrepared) return true;
      if (systemQuit) {
        deps.log(`파일 출력 중이지만 끝내기 신호(${systemQuit})라 막지 않고 끝내기를 이어가.`);
        return false;
      }
      const options: Electron.MessageBoxOptions = { type: 'info', message: t('desktop.close.copyBusyTitle'),
        detail: t('desktop.close.copyBusyDetail'), buttons: [t('desktop.dialog.back')], defaultId: 0, cancelId: 0 };
      await box(options, owner);
      return true;
    }
    return false;
  }

  /**
   * Ask before quitting or restarting if terminals run programs beyond the shell, such as development servers or CLIs.
   * Closing or reloading a window leaves terminals running, so skip confirmation.
   */
  async function terminalsBlockClose(): Promise<boolean> {
    const busy = await deps.terminals()?.busy() ?? [];
    if (!busy.length) return false;
    const names = [...new Set(busy.map(item => item.program).filter(Boolean))].slice(0, 3).join(', ');
    if (systemQuit) {
      deps.log(`바쁜 터미널 ${busy.length}개(${names || '프로그램 이름 없음'})가 있지만 끝내기 신호(${systemQuit})라 묻지 않고 끝내.`);
      return false;
    }
    const current = deps.window();
    const owner = current && !current.isDestroyed() ? current : undefined;
    const options: Electron.MessageBoxOptions = { type: 'question', message: t('desktop.close.terminalTitle'),
      detail: t('desktop.close.terminalDetail', { count: busy.length, names: names || t('desktop.close.terminalProgram') }),
      buttons: [t('desktop.dialog.back'), t('desktop.close.endAndContinue')], defaultId: 0, cancelId: 0 };
    const answer = await box(options, owner);
    return answer.response !== 1;
  }

  /** Whether any LAIR_UNSAVED entry has text available to copy. */
  function unsavedHasCopyable(message: string): boolean {
    const match = /^LAIR_UNSAVED:([^\n]*)/.exec(message);
    if (!match) return false;
    try { return (JSON.parse(match[1]!) as Array<{ copyable?: unknown }>).some(item => item.copyable === true); } catch { return false; }
  }

  /** Copy unsaved text from the renderer window global, read back the clipboard and return a result message. */
  async function copyUnsavedText(owner: BrowserWindow): Promise<string> {
    try {
      if (owner.isDestroyed()) return t('desktop.unsaved.copyFailed');
      const text = await rendererValueWithin(owner, 'window.__lairUnsavedCopy');
      if (typeof text !== 'string' || !text || text.length > deps.maxCopyText) return t('desktop.unsaved.copyNone');
      clipboard.writeText(text);
      if (await clipboard.readText() !== text) return t('desktop.unsaved.copyFailed');
      return t('desktop.unsaved.copied');
    } catch { return t('desktop.unsaved.copyFailed'); }
  }

  /** Ask the renderer to save drafts, confirm send acceptance and check unsaved text. Keep input blocked on success or throw on failure. */
  async function askWindowToPrepare(page: PageEntry): Promise<void> {
    const owner = page.window;
    const key = page.contents.id;
    // Allow one preparation per page. Overwriting would lose the first response and timeout, leaving the caller waiting forever.
    // Guard here too even though close, quit, restart and remote switching already exclude each other.
    if (closePreparations.has(key)) throw new Error(`LAIR_CLOSE_UNCONFIRMED: ${t('desktop.close.otherPreparing')}`);
    // Prevent edits between save acknowledgment and exit. The caller restores input on cancellation.
    // On macOS setEnabled(false) attaches an invisible sheet that reveals hidden windows. Skip hidden test windows with no user input.
    if (!testHidden()) owner.setEnabled(false);
    // Crashed renderers cannot reply and have no state to save. Skip the 10-second wait but keep input blocked.
    if (page.contents.isCrashed()) {
      deps.log('화면이 멈춰 있어 닫기 준비를 기다리지 않고 넘어갔어.');
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => finish(new Error(`LAIR_CLOSE_UNCONFIRMED: ${t('desktop.close.waitingAll')}`)), 10000);
      function finish(error?: Error): void {
        clearTimeout(timer);
        // Finish waiting even if reload cleared this entry. Leave later preparations intact.
        if (closePreparations.get(key)?.id === id) closePreparations.delete(key);
        if (error) reject(error); else resolve();
      }
      closePreparations.set(key, { id, owner, frame: page.contents.mainFrame, finish });
      // Send only to the requested page by current ID. Fail if it disappeared.
      try { if (!deps.send.toOwner(page.ctx, 'lair:prepare-close', id)) finish(new Error(`LAIR_CLOSE_UNCONFIRMED: ${t('desktop.close.stateUnknown')}`)); }
      catch { finish(new Error(`LAIR_CLOSE_UNCONFIRMED: ${t('desktop.close.stateUnknown')}`)); }
    });
  }

  /**
   * ending means quit or restart, which also stops host terminals. Closing just the window leaves them running.
   * Prepare only page or the last focused window if omitted. Close, language changes and leaving guest mode affect one window.
   */
  async function prepareWindowClose(ending = false, page?: PageContext): Promise<boolean> {
    return prepareWindows(ending, () => { const one = page ? deps.registry.entry(page) : deps.registry.lastFocused(); return one ? [one] : []; });
  }

  /** Prepare all workspaces concurrently for quit or restart. Any cancellation returns false. The caller restores input via enableWindows. */
  function prepareEveryWindow(ending: boolean): Promise<boolean> {
    return prepareWindows(ending, () => deps.registry.pages());
  }

  async function prepareWindows(ending: boolean, targets: () => PageEntry[]): Promise<boolean> {
    // remoteCloseCheck already prepared windows for remote restart or restore.
    if (remotePrepared) return true;
    if (await fileOutputBlocksClose(ending ? undefined : targets().map(page => page.ctx))) return false;
    if (ending && await terminalsBlockClose()) return false;
    // Select windows now to include changes during confirmation.
    const results = await Promise.all(targets().filter(page => !page.window.isDestroyed()).map(page => prepareOne(page)));
    return results.every(Boolean);
  }

  /** Prepare one page. Return true to continue or false to go back. */
  async function prepareOne(page: PageEntry): Promise<boolean> {
    const owner = page.window;
    try {
      await askWindowToPrepare(page);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (systemQuit) {
        deps.log(`끝내기 신호(${systemQuit})라 화면 닫기 준비 실패를 묻지 않고 넘어가 · ${message.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`);
        return true;
      }
      if (message.startsWith('LAIR_SEND_PENDING:') || message.startsWith('LAIR_CLOSE_UNCONFIRMED:')) {
        // On timeout let guests copy or discard unsaved text as well as go back.
        if (message.startsWith('LAIR_CLOSE_UNCONFIRMED:') && await liveUnsavedCopyReady(owner)) {
          return askCopyableChoice(owner, message.replace(/^LAIR_CLOSE_UNCONFIRMED:\s*/, ''));
        }
        const options: Electron.MessageBoxOptions = { type: 'warning', message: t('desktop.close.unconfirmedTitle'),
          detail: message.replace(/^LAIR_(SEND_PENDING|CLOSE_UNCONFIRMED):\s*/, '') || t('desktop.close.sendPendingDetail'),
          buttons: [t('desktop.dialog.back')], defaultId: 0, cancelId: 0 };
        await box(options, owner);
        return false;
      }
      const detail = `${message.replace(/^LAIR_UNSAVED:[^\n]*\n/, '')}\n${t('desktop.unsaved.detailSuffix')}`;
      if (!unsavedHasCopyable(message)) {
        const options: Electron.MessageBoxOptions = { type: 'warning', message: t('desktop.unsaved.title'), detail,
          buttons: [t('desktop.dialog.back'), t('desktop.unsaved.discardContinue')], defaultId: 0, cancelId: 0 };
        const answer = await box(options, owner);
        return answer.response === 1;
      }
      // Remote guests can copy, discard or go back. Ask again on copy failure to prevent accidental discard.
      return askCopyableChoice(owner, detail);
    }
  }

  /** Offer three choices for copyable text. Return true to continue or false to go back. */
  async function askCopyableChoice(owner: BrowserWindow, detail: string): Promise<boolean> {
    let note = '';
    for (;;) {
      const options: Electron.MessageBoxOptions = { type: 'warning', message: t('desktop.unsaved.title'), detail: `${note ? `${note}\n` : ''}${detail}`,
        buttons: [t('desktop.dialog.back'), t('desktop.unsaved.discardContinue'), t('desktop.unsaved.copyText')], defaultId: 0, cancelId: 0 };
      const answer = await box(options, owner);
      if (answer.response !== 2) return answer.response === 1;
      note = await copyUnsavedText(owner);
    }
  }

  /** Refresh the copy buffer from current unsaved renderer text. Return true if populated. */
  async function liveUnsavedCopyReady(owner: BrowserWindow): Promise<boolean> {
    try {
      if (owner.isDestroyed()) return false;
      // Determine guest status from the page target. Local windows retain the go-back behavior.
      const target = deps.registry.pages().find(page => page.window === owner)?.ctx.targetId ?? 'local';
      if (target === 'local') return false;
      const text = await rendererValueWithin(owner,
        '(() => { const t = typeof window.__lairUnsavedNow === "function" ? window.__lairUnsavedNow() : ""; window.__lairUnsavedCopy = t || undefined; return t; })()');
      return typeof text === 'string' && text.length > 0 && text.length <= deps.maxCopyText;
    } catch { return false; }
  }

  /** Bound renderer global reads so unresponsive renderers cannot stall close. Throw on timeout. */
  async function rendererValueWithin(owner: BrowserWindow, script: string, ms = 2000): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    // Read the page inside the frame. The frame's own webContents is empty.
    const screenPage = deps.registry.pages().find(page => page.window === owner)?.contents;
    if (!screenPage) throw new Error('screen page missing');
    try {
      return await Promise.race([
        screenPage.executeJavaScript(script) as Promise<unknown>,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('renderer query timed out')), ms); })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Log unconfirmed backup interruption, completion or deletion from the close response and continue shutdown. */
  function noteBackupUnconfirmed(closed: unknown): void {
    const item = (closed as { backupUnconfirmed?: { folder?: unknown; detail?: unknown } } | null | undefined)?.backupUnconfirmed;
    if (!item) return;
    deps.log(`백업을 끝까지 확인하지 못했어 · 폴더 ${String(item.folder ?? '')} · ${String(item.detail ?? '')}`);
  }

  function waitBackendExit(ms: number): Promise<boolean> {
    const child = deps.backend();
    if (!child || deps.backendExited()) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = (value: boolean) => { clearTimeout(timer); child.removeListener('exit', onExit); resolve(value); };
      const onExit = () => done(true);
      const timer = setTimeout(() => done(deps.backendExited()), ms);
      child.once('exit', onExit);
    });
  }

  /**
   * Close the backend and verify actual exit after acknowledgment.
   * If either response or exit times out, force termination and recheck exit. Crash recovery handles uncertain results on next startup.
   * Return whether exit was confirmed. The caller keeps the data lock on false.
   */
  async function closeBackend(unresponsive = false, retryUntil = 0): Promise<boolean> {
    if (!deps.backend()) return true;
    let refused = false;
    if (unresponsive) {
      // Force termination without sending close if the backend already failed to respond during preflight.
      deps.log('실행부가 응답하지 않아 종료 요청 없이 실행부를 회수해. 확정되지 않은 결과는 다음 시작에 복구해.');
    } else if (!deps.backendFailure()) {
      // Only system shutdown supplies retryUntil. Retry rejected close requests every second until then.
      for (;;) {
        try {
          noteBackupUnconfirmed(await deps.callBackend({ kind: 'close' }));
          break;
        } catch (error) {
          const timedOut = (error as { code?: unknown })?.code === CLOSE_TIMEOUT_CODE;
          // Defer quit on explicit save failure. On silence, exit or connection failure, verify exit and force termination if necessary.
          if (!timedOut && !(error instanceof BackendLostError)) {
            if (!retryUntil) throw error;
            if (Date.now() < retryUntil) {
              await new Promise<void>(resolve => { setTimeout(resolve, Math.min(1000, Math.max(0, retryUntil - Date.now()))); });
              continue;
            }
            deps.log(`실행부가 종료를 계속 거절해 강제로 끝내 · ${error instanceof Error ? error.message : String(error)} · 저장 오류였다면 메모리에만 있던 결과는 잃어. 확정되지 않은 결과는 다음 시작에 복구해.`);
            refused = true;
            break;
          }
          // Leave uncertain results after forced termination for crash recovery without assuming save success.
          deps.log(timedOut
            ? '실행부 종료 응답이 제한 시간을 넘겨 실행부를 회수해. 확정되지 않은 결과는 다음 시작에 복구해.'
            : '종료 응답을 기다리는 동안 실행부가 끝났거나 연결이 끊겨 실행부 종료를 확인해. 확정되지 않은 결과는 다음 시작에 복구해.');
          // Disable automatic restart as soon as forced termination is chosen, including while waiting for exit.
          backendClosing = true;
          break;
        }
      }
    }
    if (!unresponsive && !refused && await waitBackendExit(BACKEND_CLOSE_EXIT_WAIT_MS)) return true;
    if (unresponsive && deps.backendExited()) return true;
    deps.log('실행부가 종료되지 않아 강제 종료해.');
    deps.markBackendClosedNormally();
    try { deps.backend()!.kill(); } catch (error) { deps.log(`실행부 강제 종료 실패 · ${error instanceof Error ? error.message : String(error)}`); }
    if (await waitBackendExit(BACKEND_CLOSE_KILL_CONFIRM_MS)) return true;
    deps.log('실행부 종료를 확인하지 못했어. 데이터 잠금은 풀지 않고 종료를 계속해.');
    return false;
  }

  /** Ask once before quitting or restarting with temporary chats. True continues. */
  async function confirmTemporaryLoss(count: number | undefined, restarting = false): Promise<boolean> {
    if (!count || count <= 0) return true;
    if (systemQuit) {
      deps.log(`끝내기 신호(${systemQuit})라 임시 대화 ${count}개를 묻지 않고 버리고 끝내.`);
      return true;
    }
    const options: Electron.MessageBoxOptions = restarting
      ? { type: 'warning', message: t('desktop.restart.tempTitle'), detail: t('desktop.restart.tempDetail', { count }),
        buttons: [t('desktop.restart.confirm'), t('desktop.dialog.cancel')], defaultId: 1, cancelId: 1 }
      : { type: 'warning', message: t('desktop.quit.tempTitle'), detail: t('desktop.quit.tempDetail', { count }),
        buttons: [t('desktop.quit.turnOff'), t('desktop.dialog.cancel')], defaultId: 1, cancelId: 1 };
    const current = deps.window();
    const owner = current && !current.isDestroyed() ? current : undefined;
    const answer = await box(options, owner);
    return answer.response === 0;
  }

  /** Automatic handoff and unprompted quit skip dialogs. Keep the current instance on slow checks or if confirmation is required. */
  function takeoverBlocked(): boolean {
    return !!deps.backendFailure() || deps.backupBusy() || deps.fileOutputBusy() || deps.guestSaving() || deps.guestBoardBusy();
  }

  async function canTakeOver(confirming = false): Promise<boolean> {
    if ((!confirming && quitting) || closed || startupGate || systemQuit || remoteTransition || windowsClosing.size || takeoverBlocked()) return false;
    // Time out only the read-only query so late replies cannot trigger window preparation or shutdown.
    let timer: NodeJS.Timeout | undefined;
    try {
      const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5_000); });
      const busy = await Promise.race([deps.terminals()?.busy(), expired]);
      if (busy === null || busy?.length) return false;
      const status = await Promise.race([deps.statusForClose(), expired]);
      return !!status && status !== 'not-ready' && status !== 'unresponsive' && !status.storageError
        && !status.active && !status.delegations && !status.temporary && !takeoverBlocked();
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 'cancelled' means user cancellation and also covers required confirmation during automatic handoff or unprompted quit. */
  async function requestQuit(takeoverReady?: () => boolean, source = 'other'): Promise<'quit' | 'cancelled' | 'busy'> {
    // Log the quit trigger (window close, tray, menu, another instance or signal).
    if (!quitting && !closed) deps.log(`종료 요청 · ${source}`);
    // Process requests normally during the query. Enter shutdown only afterward.
    if (takeoverReady && !await canTakeOver()) return 'cancelled';
    const wasQuitting = quitting;
    const hadInFlight = quitInFlight !== null;
    // The inner async function runs synchronously until its first await, so quitting is already true here if shutdown started.
    const result = runQuitRequest(takeoverReady);
    if (!wasQuitting && quitting && !hadInFlight) {
      quitInFlight = result;
      const clear = (): void => { if (quitInFlight === result) quitInFlight = null; };
      result.then(clear, clear);
    }
    return result;
  }

  async function runQuitRequest(takeoverReady?: () => boolean): Promise<'quit' | 'cancelled' | 'busy'> {
    if (takeoverReady && (startupGate || systemQuit || !takeoverReady())) return 'busy';
    // Exit immediately during startup checks including the failure dialog. Preparing would wait forever for a nonexistent backend.
    // Exit releases the lock. Keep the previous backend record for the next launch to check.
    if (startupGate) {
      // Exit with 0 on signals to prevent login item relaunch.
      if (systemQuit) deps.log(`끝내기 신호(${systemQuit})를 기동 확인 단계에서 받아 정리 없이 바로 끝내.`);
      deps.flushUiZoom();
      app.exit(systemQuit ? 0 : 1);
      return 'quit';
    }
    if (quitting || closed || windowsClosing.size > 0) return 'busy';
    if (remoteTransition) { deps.log('종료 보류 · 원격 다시 시작 준비 중'); return 'busy'; }
    quitting = true;
    try {
      if (!takeoverReady && await fileOutputBlocksClose()) return declined();
      let unresponsive = false;
      if (takeoverReady) {
        // Restore input together after all windows prepare within the existing 10-second limit.
        const pages = deps.registry.pages().filter(page => !page.window.isDestroyed());
        const results = await Promise.allSettled(pages.map(page => askWindowToPrepare(page)));
        // Preserve terminals and jobs started during the initial status query too.
        if (results.some(result => result.status === 'rejected') || !await canTakeOver(true)) return declined();
      } else if (!deps.backendFailure()) {
        const status = await deps.statusForClose();
        if (status === 'unresponsive' || status === 'not-ready') unresponsive = true;
        else if (status.storageError) {
          if (!systemQuit) {
            await box({ type: 'error', message: t('desktop.quit.storageTitle'),
              detail: t('desktop.quit.storageDetail'), buttons: [t('desktop.dialog.back')] });
            return declined();
          }
          deps.log(`저장 오류가 있지만 끝내기 신호(${systemQuit})라 묻지 않고 이어가 · 메모리에만 있는 결과는 잃을 수 있어.`);
        }
        else if (status.active + status.delegations > 0) {
          const work = t('desktop.work.closeDetail', { active: String(status.active), delegations: String(status.delegations) });
          // macOS keeps running after window close. Windows follows its close setting. Linux lacks that setting, so omit extra guidance.
          const hint = process.platform === 'darwin' ? t('desktop.quit.windowOnlyHint')
            : process.platform === 'win32' ? (deps.readCloseMode() === 'quit' ? t('desktop.quit.backgroundHint') : t('desktop.quit.windowOnlyHint')) : '';
          if (systemQuit) deps.log(`끝내기 신호(${systemQuit})라 도는 작업을 묻지 않고 멈추고 끝내 · ${work}`);
          else {
            const answer = await box({ type: 'question', message: t('desktop.quit.workTitle'),
              detail: hint ? `${hint} ${work}` : work,
              buttons: [t('desktop.quit.keepWorking'), t('desktop.quit.stopAndQuit')], defaultId: 0, cancelId: 0 });
            if (answer.response !== 1) return declined();
          }
        }
        if (status !== 'unresponsive' && status !== 'not-ready' && !await confirmTemporaryLoss(status.temporary)) return declined();
      }
      if (!takeoverReady && !await prepareEveryWindow(true)) return declined();
      // Defer only after all confirmations to avoid prompts after hiding windows.
      const waited = await waitUpdateTrial(!!takeoverReady);
      if (waited === 'cancelled') return declined();
      // A backend initially unready before the health signal may become ready during the wait. Query again and use close if it responds.
      if (waited === 'waited' && unresponsive && !deps.backendFailure()) {
        const again = await deps.statusForClose();
        unresponsive = again === 'unresponsive' || again === 'not-ready';
      }
      // Check peer liveness and deadline only until commitment. Continue cleanup even if lock retries subsequently end.
      if (takeoverReady && !takeoverReady()) return declined();
      // Quit is committed. Save detached browser visibility and position first and skip restoration.
      closingBrowsers(true);
      // Bound backend close and verify exit after acknowledgment. A remaining PID means cleanup failed. Terminal and gateway shutdown take additional time.
      // System shutdown waits for file output, clears cancelled restore plans and retries rejected close requests until the same deadline.
      const waitUntil = systemQuit ? Date.now() + SYSTEM_WAIT_LIMIT_MS : 0;
      if (systemQuit) {
        await waitFileOutput(waitUntil);
        await removePlannedRestorePlan(deps.dataDirectory).catch(error => deps.log(`남은 복원 계획을 지우지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
      }
      const backendGone = await closeBackend(unresponsive, waitUntil);
      await deps.terminals()?.stop();
      deps.screenHost()?.shutdown();
      await deps.remoteHost()?.shutdown();
      // Remote jobs continue on their hosts. Close only connections and tunnels.
      await deps.closeConnections();
      deps.log('Lair 종료');
      if (macDataLock && backendGone) { macDataLock.release(); macDataLock = null; }
      closed = true;
      clearSystemLimit();
      app.quit();
      return 'quit';
    } catch (error) {
      if (systemQuit) {
        deps.log(`끝내기 신호(${systemQuit}) 정리 중 오류라 바로 끝내 · ${error instanceof Error ? error.message : String(error)}`);
        forceExit();
      } else if (takeoverReady) {
        deps.log(`이어받기 종료 실패 · ${error instanceof Error ? error.message : String(error)}`);
      } else {
        await box({ type: 'error', message: t('desktop.quit.prepareFailed'),
          detail: wireLocal(wireOf(error), error instanceof Error ? error.message : String(error)), buttons: [t('desktop.dialog.back')] });
      }
    } finally {
      // Clear quitting before cleanup can throw and leave requests blocked, then notify clients to retry rejected reads.
      quitting = false;
      if (!closed) announceChangedAll();
      if (!closed) enableWindows();
      if (!closed) closingBrowsers(false);
      if (!closed) for (const win of waitHidden) if (!win.isDestroyed()) win.show();
      waitHidden = [];
      if (!closed) resumeSystemQuit();
    }
    return declined();
  }

  /** After cancellation clears quitting, broadcast a full change so windows and remote clients retry rejected reads. */
  function announceChangedAll(): void {
    deps.send.toTarget('local', 'lair:changed', [null]);
    deps.remoteHost()?.sendAppEvent('lair:changed', [null]);
  }

  /** Report quit displaced by system shutdown as 'busy'. */
  function declined(): 'cancelled' | 'busy' {
    return systemQuit ? 'busy' : 'cancelled';
  }

  /** Poll deps.fileOutputBusy() every 250 ms until false or the deadline in ms. Clear the timer afterward. */
  function waitFileOutput(deadline: number): Promise<void> {
    if (!deps.fileOutputBusy()) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setInterval(() => {
        if (deps.fileOutputBusy() && Date.now() < deadline) return;
        clearInterval(timer);
        if (deps.fileOutputBusy()) deps.log('파일 출력이 끝나지 않았지만 기다림 상한이 지나 끝내기를 이어가.');
        resolve();
      }, 250);
    });
  }

  function clearSystemLimit(): void {
    if (systemLimitTimer) { clearTimeout(systemLimitTimer); systemLimitTimer = null; }
  }

  /** Kill the backend first to avoid leftover processes at startup. Exit with 0 to prevent login item relaunch. */
  function forceExit(): void {
    clearSystemLimit();
    deps.markBackendClosedNormally();
    try { deps.backend()?.kill(); } catch { /* Already stopped or stopping. */ }
    closed = true;
    deps.finalCleanup();
    app.exit(0);
  }

  /** Start shutdown when no quit, restart, close or remote switch is active. Otherwise retry when that flow yields. Schedule once per tick. */
  function resumeSystemQuit(): void {
    const blocked = (): boolean => !systemQuit || closed || quitting || windowsClosing.size > 0 || remoteTransition;
    if (blocked() || systemResumeQueued) return;
    systemResumeQueued = true;
    queueMicrotask(() => {
      systemResumeQueued = false;
      if (blocked()) return;
      void requestQuit(undefined, 'system-signal');
    });
  }

  function startSystemQuit(reason: string): void {
    if (closed) return;
    if (systemQuit) {
      deps.log(`끝내기 신호(${reason})를 또 받아 바로 끝내.`);
      forceExit();
      return;
    }
    systemQuit = reason;
    deps.log(`끝내기 신호(${reason})를 받아 확인 없이 정리해 끝내.`);
    // Hard limit includes 10 seconds for renderer preparation, 20 seconds waiting, backend close acknowledgment and exit, plus 5 seconds.
    const limit = 10000 + SYSTEM_WAIT_LIMIT_MS + BACKEND_CLOSE_RESPONSE_LIMIT_MS + BACKEND_CLOSE_EXIT_WAIT_MS + BACKEND_CLOSE_KILL_CONFIRM_MS + 5000;
    systemLimitTimer = setTimeout(() => {
      deps.log(`끝내기 신호(${reason}) 뒤 정리가 상한 시간을 넘어 바로 끝내.`);
      forceExit();
    }, limit);
    systemLimitTimer.unref();
    systemAbort.abort();
    resumeSystemQuit();
  }

  /**
   * On macOS and Linux, clean up and exit without prompting on termination signals. Register after app ready or Electron overwrites these handlers.
   * Keep handlers for the process lifetime.
   */
  function watchSystemSignals(): void {
    if (process.platform === 'win32' || signalsWatched) return;
    signalsWatched = true;
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(name, () => startSystemQuit(name));
  }

  /** Log dimensions in DIP only if window manager state is unavailable. Size cannot distinguish fullscreen from a display-sized window. Never throws. */
  function linuxFullscreenGeometry(target: BrowserWindow): { covers: boolean; failed: boolean; error?: string; window: string; display: string; workArea: string; maximized: boolean; appFullscreen: boolean } {
    const rect = (value: Rectangle) => `${value.width}x${value.height}+${value.x}+${value.y}`;
    try {
      const appFullscreen = target.isFullScreen();
      const maximized = target.isMaximized();
      const bounds = target.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const near = (a: Rectangle, b: Rectangle) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
      const covers = near(bounds, display.bounds);
      return { covers, failed: false, window: rect(bounds), display: rect(display.bounds), workArea: rect(display.workArea), maximized, appFullscreen };
    } catch (error) {
      return { covers: false, failed: true, error: error instanceof Error ? error.message : String(error), window: '', display: '', workArea: '', maximized: false, appFullscreen: false };
    }
  }

  /**
   * Preserve Linux fullscreen on restart. X11 isFullScreen() misses window manager changes via shortcuts or wmctrl (Chromium X11Window::OnXWindowStateChanged)
   * and can stay true after the manager exits app fullscreen. Read _NET_WM_STATE directly. On missing xprop, Wayland, foreign windows, timeout or parse failure, omit the flag and log size only.
   * Log the decision and its basis in one entry. Never throws.
   */
  async function linuxRelaunchFullscreen(): Promise<boolean> {
    const target = deps.window();
    if (!target || target.isDestroyed()) { deps.log('다시 시작 인수 · 전체 화면 안 실음 · 창 없음'); return false; }
    const wm = await readX11WindowState(target);
    if (target.isDestroyed()) { deps.log('다시 시작 인수 · 전체 화면 안 실음 · 창 없음'); return false; }
    if (wm.state === 'read') {
      deps.log(`다시 시작 인수 · 전체 화면 ${wm.fullscreen ? '실음' : '안 실음'} · 창 관리자 상태 ${wm.atoms || '없음'}`);
      return wm.fullscreen;
    }
    const geo = linuxFullscreenGeometry(target);
    deps.log(`다시 시작 인수 · 전체 화면 안 실음 · 창 관리자 상태를 못 읽음(${wm.state === 'mismatch' ? '다른 프로세스의 창' : wm.state === 'unavailable' ? 'X11 창 번호 없음' : `xprop 실패 · ${wm.error}`}) · 참고 ${geo.failed ? `크기 읽기 실패 · ${geo.error ?? ''}` : geo.covers ? '창이 디스플레이 전체를 덮음' : '창이 디스플레이 전체를 덮지 않음'} · 창 ${geo.window} · 디스플레이 ${geo.display} · 작업 영역 ${geo.workArea} · 최대화 ${geo.maximized ? '예' : '아니오'} · 앱 전체 화면 ${geo.appFullscreen ? '예' : '아니오'}`);
    return false;
  }

  /** Mark the same logical launch on restart. Linux passes the prepareLinuxRestart fullscreen snapshot, which may change before exit. macOS and Windows call without arguments. */
  function relaunchArgs(linuxFullscreen = false): string[] {
    const base = process.argv.slice(1).filter(value => !value.startsWith('--lair-relaunch-id='));
    const id = `--lair-relaunch-id=${deps.launchId}`;
    if (process.platform !== 'linux') return withLaunchFlags(base, id);
    return withLaunchFlags(deps.withoutStandaloneFlag(base, deps.relaunchFullscreenFlag), id, ...(linuxFullscreen ? [deps.relaunchFullscreenFlag] : []));
  }

  /** Linux only. Prepare the Node helper (linux-relaunch.ts) instead of app.relaunch. Throw before closing anything on failure. */
  async function prepareLinuxRestart(): Promise<LinuxRelaunch> {
    const fullscreen = await linuxRelaunchFullscreen().catch(() => false);
    try {
      return await prepareLinuxRelaunch({ args: relaunchArgs(fullscreen), launchId: deps.launchId, logPath: join(logDirectory(deps.dataDirectory), 'relaunch.log'), log: line => deps.log(line) });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      deps.log(`다시 시작 도우미를 준비하지 못해 · ${reason}`);
      throw new Error(t('desktop.restart.helperFailed', { error: reason }));
    }
  }

  /** Once an update commits to quit, send the old window a restart overlay and record the time. Without a window keep the 100 ms delay. */
  let restartVeilSentAt: number | null = null;
  function showUpdateRestartVeil(): void {
    if (deps.registry.pages().length === 0) return;
    deps.send.toAll('lair:update-restarting', true);
    restartVeilSentAt = Date.now();
  }
  /** If sent, keep the overlay visible for at least 1500 ms before quitting. */
  function updateExitDelay(): number {
    return restartVeilSentAt === null ? 100 : Math.max(100, 1500 - (Date.now() - restartVeilSentAt));
  }

  /** Reserve fromRemote for scheduleRemoteRestart after blocker checks and preparation. Reject other restarts during remote transitions. */
  async function restart(fromRemote = false, temporaryConfirmed = false, update?: { job: UpdateJob; workDir: string }, deferred?: DeferredRestartContext, tracked = deferred !== undefined): Promise<void> {
    if (quitting || closed || windowsClosing.size > 0) throw new Error(t('desktop.close.alreadyPreparing'));
    if (remoteTransition && !fromRemote) throw new Error(t('desktop.restart.remotePreparing'));
    if (deferred) {
      beginRemoteTransition();
      try {
        const blockers = await remoteCloseCheck(deferred.origin, deferred.consent);
        if (blockers.length) throw blockedRefusal('restart', blockers);
        deps.remoteHost()?.sendAppEvent('remote:restarting', [{ reason: 'restart', by: deferred.origin.kind === 'remote' ? deferred.origin.deviceName : '' }]);
        remotePrepared = true;
        remoteConsent = deferred.consent;
        await restart(true, false, update, undefined, tracked);
        if (!closed) throw new Error(t('desktop.restart.deferredBlocked'));
      } finally {
        if (!closed) {
          remotePrepared = false;
          remoteConsent = null;
          endRemoteTransition();
          enableWindows();
        }
      }
      return;
    }
    quitting = true;
    try {
      if (await fileOutputBlocksClose()) return;
      if (dropRestartForSystemQuit()) return;
      let unresponsive = false;
      if (!deps.backendFailure()) {
        const status = await deps.statusForClose();
        if (dropRestartForSystemQuit()) return;
        if (status === 'unresponsive' || status === 'not-ready') unresponsive = true;
        else {
          if (status.active + status.delegations > 0) throw new Error(t('desktop.work.restartBlocked', { active: String(status.active), delegations: String(status.delegations) }));
          if (status.storageError) throw new Error(t('desktop.restart.saveFirst'));
          // Remote preflight found no temporary chats or obtained consent to close them. Stop if new chats appeared without consent.
          if (fromRemote && status.temporary && remoteConsent?.endTemporary !== true) {
            throw new Error(wireLocal(wire('wireRemote.restart.tempStarted'), '임시 대화가 새로 생겨 다시 시작을 멈췄습니다. 임시 대화를 끝내거나 다시 시작을 확인하세요.'));
          }
          // remoteCloseCheck already confirmed remote requests. Prompt only for local ones here.
          if (!fromRemote && !temporaryConfirmed && !await confirmTemporaryLoss(status.temporary, true)) return;
          if (dropRestartForSystemQuit()) return;
        }
      }
      if (!await prepareEveryWindow(true)) return;
      if (dropRestartForSystemQuit()) return;
      // Restart is committed. As on quit, save all detached window states first and skip restoration.
      closingBrowsers(true);
      // Remote preflight found no running programs or obtained disconnect consent. Stop if new programs started without consent.
      if (remotePrepared && remoteConsent?.closeTerminals !== true && (await deps.terminals()?.busy() ?? []).length) {
        throw new Error(t('desktop.restart.terminalStarted'));
      }
      // Copy files outside the database before closing anything so update failure leaves everything open.
      if (update) await deps.copyDataFiles(update.job, update.workDir);
      if (dropRestartForSystemQuit()) return;
      const linuxRelaunch = process.platform === 'linux' ? await prepareLinuxRestart() : undefined;
      if (dropRestartForSystemQuit(linuxRelaunch)) return;
      if (update) {
        showUpdateRestartVeil();
        // Announce only local updates here. scheduleRemoteRestart already announced remote ones.
        if (!fromRemote) deps.remoteHost()?.sendAppEvent('remote:restarting', [{ reason: 'restart', by: '' }]);
      }
      let backendGone: boolean;
      try {
        backendGone = await closeBackend(unresponsive);
        await deps.terminals()?.stop();
        deps.screenHost()?.shutdown();
        await deps.remoteHost()?.shutdown();
        await deps.closeConnections();
      } catch (error) {
        linuxRelaunch?.cancel();
        throw error;
      }
      if (macDataLock && backendGone) { macDataLock.release(); macDataLock = null; }
      closed = true;
      // On helper launch, exit with 0 so the helper handles startup without launchd interference. On failure relaunch the old app below.
      // Cancel the Linux restart helper to avoid launching the old app. The update helper starts the new one as in guest mode.
      if (update && deps.startUpdateHelper(update)) {
        linuxRelaunch?.cancel();
        deps.finalCleanup();
        setTimeout(() => app.exit(0), updateExitDelay());
        return;
      }
      const updateFailed = tracked && update !== undefined;
      if (process.platform === 'darwin' && process.env[LAUNCH_AGENT_ENV] === '1') {
        // Let launchd restart a LaunchAgent host on nonzero exit. Self-relaunch would lose launchd recovery after unexpected exits.
        deps.log('Lair 다시 시작(launchd에 맡김)');
        deps.finalCleanup();
        setTimeout(() => app.exit(LAUNCH_AGENT_RESTART_CODE), 100);
        if (updateFailed) throw new Error(t('desktop.restart.deferredUpdateFailed'));
        return;
      }
      // Mark the same logical launch. Explicit paths on new external launches take precedence again.
      if (linuxRelaunch) {
        try {
          await linuxRelaunch.commit(!backendGone && deps.backend()?.pid !== undefined ? [deps.backend()!.pid!] : []);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          deps.log(`다시 시작 확정 실패 · ${reason}`);
          if (!tracked) dialog.showErrorBox(t('desktop.restart.relaunchFailedTitle'), t('desktop.restart.relaunchFailedDetail', { error: reason }));
          setTimeout(() => app.quit(), 100);
          if (tracked) throw error;
          return;
        }
      } else {
        app.relaunch({ args: relaunchArgs() });
      }
      deps.log('Lair 다시 시작');
      setTimeout(() => app.quit(), 100);
      if (updateFailed) throw new Error(t('desktop.restart.deferredUpdateFailed'));
    } finally {
      if (!closed) {
        // Clear quitting before cleanup can throw and leave requests blocked, then notify clients to retry rejected reads.
        quitting = false;
        announceChangedAll();
        enableWindows();
        // Remove the restart overlay after restart failure.
        if (restartVeilSentAt !== null) {
          deps.send.toAll('lair:update-restarting', false);
          restartVeilSentAt = null;
        }
        closingBrowsers(false);
        resumeSystemQuit();
      }
    }
  }

  /** Drop an uncommitted restart on system shutdown and cancel the Linux helper. Return true if dropped. */
  function dropRestartForSystemQuit(linuxRelaunch?: LinuxRelaunch): boolean {
    if (!systemQuit) return false;
    linuxRelaunch?.cancel();
    deps.log(`끝내기 신호(${systemQuit})라 다시 시작을 버리고 끝내기로 해.`);
    return true;
  }

  /** Renderer-reported unsaved text follows LAIR_UNSAVED: as a list. Assume one draft if missing. */
  function unsavedItems(message: string): Extract<RemoteBlocker, { kind: 'unsaved' }>['items'] {
    const match = /^LAIR_UNSAVED:([^\n]*)/.exec(message);
    if (match) {
      try {
        const items = JSON.parse(match[1]!) as Array<{ kind?: unknown; name?: unknown }>;
        return items.filter(item => ['draft', 'rule-file', 'common-rules', 'edit-file', 'setting'].includes(String(item.kind)) && typeof item.name === 'string')
          .slice(0, 50).map(item => ({ kind: item.kind as 'draft', name: String(item.name).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') }));
      } catch { /* Fall through on malformed data. */ }
    }
    return [{ kind: 'draft', name: message.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') }];
  }

  /**
   * Return remote restart or restore blockers without host dialogs. If clear, prepare host windows by saving drafts and confirming send acceptance,
   * then block input. Override running terminals with closeTerminals and unsaved text with discardUnsaved.
   */
  async function remoteCloseCheck(origin: Origin, resolve: RemoteResolve): Promise<RemoteBlocker[]> {
    const blockers: RemoteBlocker[] = [];
    if (!deps.backendFailure()) {
      const status = await deps.statusForClose();
      // Skip backend checks before readiness as on backend failure. An unresponsive ready backend still blocks remote restart.
      if (status === 'unresponsive') throw new Error(t('desktop.backend.slow'));
      if (status !== 'not-ready') {
        // Count running delegations alongside requests under the same blocker to preserve the remote contract.
        if (status.active + status.delegations > 0) blockers.push({ kind: 'active-work', count: status.active + status.delegations });
        if (status.storageError) blockers.push({ kind: 'storage-error', message: status.storageError.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') });
        if (status.temporary) {
          // Only connections with temporary chat visibility can review potential losses and consent to bypass this blocker.
          if (origin.kind !== 'remote' || origin.tempVisible !== true) throw doorRefusal('pc-only', wire('wireRemote.refuse.tempChatFirst'), '이 컴퓨터에서 임시 대화를 먼저 끝내 줘.');
          if (resolve.endTemporary !== true) blockers.push({ kind: 'temporary', count: status.temporary });
        }
      }
    }
    if (deps.fileOutputBusy() || deps.backupBusy()) blockers.push({ kind: 'copy-saving' });
    const busy = await deps.terminals()?.busy() ?? [];
    if (busy.length && resolve.closeTerminals !== true) blockers.push({ kind: 'busy-terminals', items: busy.map(item => ({ terminalId: item.id, program: item.program })) });
    if (blockers.length) return blockers;
    // Prepare all workspaces concurrently. Return any blocker, prioritizing send acknowledgment over unsaved text.
    const outcomes = await Promise.allSettled(deps.registry.pages().filter(page => !page.window.isDestroyed()).map(page => askWindowToPrepare(page)));
    const messages = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)] : []);
    if (!messages.length) return [];
    const pending = (message: string): boolean => message.startsWith('LAIR_SEND_PENDING:') || message.startsWith('LAIR_CLOSE_UNCONFIRMED:');
    if (messages.some(pending)) blockers.push({ kind: 'send-pending' });
    else if (resolve.discardUnsaved !== true) blockers.push({ kind: 'unsaved', items: unsavedItems(messages[0]!) });
    if (blockers.length) enableWindows();
    return blockers;
  }

  /**
   * Lock remote restart or restore before the first await so checks cannot overlap and one failure cannot release another request's lock.
   * Notify the remote gateway to suspend terminal input too.
   */
  function beginRemoteTransition(): void {
    if (remoteTransition || quitting || closed) throw doorRefusal('rejected', wire('wireRemote.refuse.restartPreparing'), '연결한 컴퓨터가 다시 시작을 준비하고 있어.');
    // Reject during host close confirmation, including first-close guidance, to avoid overlapping preparation.
    if (windowsClosing.size > 0) throw doorRefusal('rejected', wire('wireRemote.refuse.windowCloseChecking'), '연결한 컴퓨터에서 창 닫기를 확인하고 있어. 잠시 뒤 다시 해 줘.');
    remoteTransition = true;
    deps.remoteHost()?.setTransition(true);
  }

  function endRemoteTransition(): void {
    enableWindows();
    remoteTransition = false;
    deps.remoteHost()?.setTransition(false);
    resumeSystemQuit();
  }

  /** Schedule a checked remote restart and notify connected devices first. On failure restore input and call afterFail. An update restarts into the new version with reason restart for phone compatibility. */
  function scheduleRemoteRestart(reason: 'restart' | 'restore', by: string, consent: RemoteResolve, afterFail?: () => Promise<void>, update?: { job: UpdateJob; workDir: string }, deferred = false): void | Promise<void> {
    deps.remoteHost()?.sendAppEvent('remote:restarting', [{ reason, by }]);
    if (deferred) {
      remotePrepared = true;
      remoteConsent = consent;
      return restart(true, update !== undefined, update, undefined, true).then(() => {
        if (!closed) throw new Error(t('desktop.restart.deferredBlocked'));
      }).finally(() => {
        if (!closed) {
          remotePrepared = false;
          remoteConsent = null;
        }
      });
    }
    setTimeout(() => {
      // If a shutdown signal arrived while scheduled, run only failure cleanup.
      const dropped = systemQuit !== null;
      if (dropped) deps.log(`끝내기 신호(${systemQuit})라 원격 다시 시작을 버리고 끝내기로 해.`);
      else {
        remotePrepared = true;
        remoteConsent = consent;
      }
      void (dropped ? Promise.resolve() : restart(true, update !== undefined, update)).catch(error => {
        const text = error instanceof Error ? error.message : String(error);
        deps.log(`원격 다시 시작 실패 · ${text}`);
        // Notify devices expecting a restart so they stop waiting.
        deps.remoteHost()?.sendAppEvent('lair:error', [
            /* i18n-keep: Legacy Korean lair:error field. New clients use wire in the third field. */ `연결한 컴퓨터를 다시 시작하지 못했어. ${text}`, false, wire('wireRemote.restart.failed', { reason: text })]);
      }).finally(async () => {
        if (closed) return;
        remotePrepared = false;
        remoteConsent = null;
        endRemoteTransition();
        enableWindows();
        await afterFail?.().catch(() => undefined);
      });
    }, 300);
  }

  configureDeferredRestart(deps.status, context => restart(false, false, undefined, context), deps.log, (id, error) => {
    const reason = wireLocal(wireOf(error), error instanceof Error ? error.message : String(error));
    const message = t('desktop.restart.deferredFailed', { id, reason });
    if (closed || !deps.registry.pages().length) {
      dialog.showErrorBox(t('desktop.restart.deferredFailedTitle'), message);
    } else {
      deps.send.toAll('lair:error', message, false);
    }
    deps.remoteHost()?.sendAppEvent('lair:error', [message, false]);
  });

  return {
    quitting: () => quitting,
    closed: () => closed,
    startupGate: () => startupGate,
    /** Check close preparation for this window (contentsId) or any window if omitted. */
    windowClosing: (contentsId?: number): boolean => (contentsId === undefined ? windowsClosing.size > 0 : windowsClosing.has(contentsId)),
    backendClosing: () => backendClosing,
    remoteTransition: () => remoteTransition,
    dataLock: () => macDataLock,
    quitInFlight: () => quitInFlight,
    /** Close preparation for this page (contentsId), or undefined if missing or inactive. */
    closePreparation: (contentsId?: number) => (contentsId === undefined ? undefined : closePreparations.get(contentsId)),
    setQuitting: (on: boolean): void => { quitting = on; },
    markClosed: (): void => { closed = true; },
    releaseDataLock: (): void => { if (macDataLock) { macDataLock.release(); macDataLock = null; } },
    setDataLock: (lock: DataLock | null): void => { macDataLock = lock; },
    openStartupGate: (): void => { startupGate = false; },
    setWindowClosing: (contentsId: number, on: boolean): void => {
      if (on) windowsClosing.add(contentsId); else windowsClosing.delete(contentsId);
      if (!on) resumeSystemQuit();
    },
    setBackendClosing: (on: boolean): void => { backendClosing = on; },
    dropClosePreparation: (contentsId: number): void => { closePreparations.delete(contentsId); },
    requestQuit, resumeQuitWait, restart, prepareWindowClose, prepareEveryWindow, enableWindows, remoteCloseCheck, beginRemoteTransition, endRemoteTransition, scheduleRemoteRestart,
    /** For external callers such as restart after history restore. Stop without prompting during signal shutdown. */
    confirmTemporaryLoss: async (count: number | undefined): Promise<boolean> => {
      if (systemQuit) {
        deps.log(`끝내기 신호(${systemQuit})라 기록 복원을 멈춰.`);
        return false;
      }
      return confirmTemporaryLoss(count, true);
    },
    fileOutputBlocksClose, relaunchArgs, prepareLinuxRestart, watchSystemSignals,
  };
}
