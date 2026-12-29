import { BrowserWindow, type WebContents } from 'electron';
import type { Snapshot } from '../../shared/contracts';
import { t } from '../../shared/i18n/desktop';
import { t as startText } from '../../shared/i18n/start';
import type { TargetSwitchOutcome, TargetWindowOpened } from '../../shared/window-bridge';
import type { ConnectionRegistry } from './connection-registry';
import type { Send } from './send';
import type { PageContext, WindowRegistry } from './window-registry';

/** Hidden page for a same-window switch. Call exactly one of activate or discard once. */
export interface StagedPage {
  readonly ctx: PageContext;
  readonly contents: WebContents;
  /** Replace the active page, unregister and close the previous one and clean up its ports, streams and subscriptions. */
  activate(): void;
  /** Unregister and close the staged page while preserving the current one. */
  discard(): void;
}

/** Newly created workspace window with frame, initial renderer page and window ID. */
export interface SpawnedWindow {
  readonly window: BrowserWindow;
  readonly contents: WebContents;
  readonly slot: number;
}

export interface WindowSwitchDeps {
  registry: Pick<WindowRegistry, 'byWindow' | 'entry'>;
  connections: Pick<ConnectionRegistry, 'open' | 'host'>;
  send: Pick<Send, 'toOwner'>;
  /** Create a hidden page in this frame using the target session and preload arguments after any remote storage copy. */
  stage(window: BrowserWindow, targetId: string): Promise<StagedPage>;
  /** Create a workspace window for the target with remote connections already open. Return null if closed before creation or the app is exiting. */
  spawn(targetId: string): Promise<SpawnedWindow | null>;
  /** Listen once for lair:first-paint from these contents. Return an unsubscribe function. */
  onFirstPaint(listener: () => void, accepts: (contents: WebContents) => boolean): () => void;
  /** Prepare the current page as for window closure with input locked. Return true to proceed or false on user cancellation. */
  prepareClose(ctx: PageContext): Promise<boolean>;
  /** Mark close preparation to block saves and imports only on this page. */
  setClosing(contentsId: number, on: boolean): void;
  /**
   * Once close preparation and user confirmation commit the switch, notify the current page of targetId and wait briefly for its started reply to the AI switch command.
   * The renderer completes only matching requests as started. Bound the wait without throwing. Skip notification on cancellation that retains the page.
   */
  announceReplace(ctx: PageContext, targetId: string): Promise<void>;
  /** Shutdown has begun or completed. Discard the new page and leave the old one to shutdown. */
  ending(): boolean;
  /** Current window load timeout in ms, also used for first paint. */
  loadLimitMs: number;
  log(line: string): void;
}

interface Job { cancelled: boolean; staged: StagedPage | null; stopPaint: (() => void) | null; wake: (() => void) | null; /** Preparing the current page for closure, including confirmation. */ preparing: boolean }

/**
 * Switch computers in place or open another computer in a new window.
 * Keep the current page live until a successful replacement can be applied atomically.
 */
export function createWindowSwitch(deps: WindowSwitchDeps) {
  /** One switch per window. A new switch cancels the previous one and discards its staged page. */
  const jobs = new Map<BrowserWindow, Job>();

  /** Accept only 'local' or a host registered on this computer. */
  const known = (targetId: unknown): targetId is string => typeof targetId === 'string' && (targetId === 'local' || deps.connections.host(targetId) !== null);

  function notify(ctx: PageContext, targetId: string, phase: 'connecting' | 'loading' | 'failed', message?: string): void {
    deps.send.toOwner(ctx, 'lair:window-switch-state', { targetId, phase, ...(message ? { message } : {}) });
  }

  function cancel(job: Job): void {
    job.cancelled = true;
    job.stopPaint?.();
    job.stopPaint = null;
    job.wake?.();
    // The switch discards the staged page when control returns, checking immediately after creation if still pending.
  }

  /** Return true on first paint, false on timeout or 'cancelled' on cancellation. */
  function waitPaint(job: Job, staged: StagedPage, window: BrowserWindow): Promise<boolean | 'cancelled'> {
    return new Promise(resolve => {
      const contents = staged.contents;
      let finished = false;
      const done = (value: boolean | 'cancelled'): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        job.stopPaint?.();
        job.stopPaint = null;
        job.wake = null;
        window.removeListener('closed', onClosed);
        if (!contents.isDestroyed()) { contents.removeListener('did-fail-load', onFail); contents.removeListener('render-process-gone', onFail); }
        resolve(value);
      };
      const onClosed = (): void => done('cancelled');
      const onFail = (): void => done(false);
      const timer = setTimeout(() => done(false), deps.loadLimitMs);
      job.stopPaint = deps.onFirstPaint(() => done(true), source => source === contents);
      job.wake = () => done('cancelled');
      contents.on('did-fail-load', onFail);
      contents.on('render-process-gone', onFail);
      window.once('closed', onClosed);
      if (job.cancelled) done('cancelled');
    });
  }

  /** Complete one switch. Return switched on replacement or cancelled or superseded if the old page remains. Throw on failure. */
  async function run(window: BrowserWindow, current: PageContext, targetId: string, job: Job): Promise<TargetSwitchOutcome> {
    /** Continue only while the original page is active and neither cancellation nor shutdown has occurred. */
    const alive = (): boolean => !job.cancelled && !window.isDestroyed() && !deps.ending() && deps.registry.byWindow(window)?.ctx.pageId === current.pageId;
    // Open a connection if needed. Keep the current page usable while showing connection progress.
    if (targetId !== 'local') {
      notify(current, targetId, 'connecting');
      try { await deps.connections.open(targetId); }
      catch (error) {
        if (alive()) notify(current, targetId, 'failed', error instanceof Error ? error.message : String(error));
        throw error;
      }
      if (!alive()) return 'superseded';
    }
    // Create a hidden target session page and wait for first paint. Discard it on failure or timeout.
    notify(current, targetId, 'loading');
    // Log the three swap moments so a reported flicker can be matched by time. Never include the computer's name or address.
    deps.log(`창 전환 준비 시작 · ${targetId === 'local' ? '이 컴퓨터' : '연결한 컴퓨터'}`);
    let staged: StagedPage;
    try { staged = await deps.stage(window, targetId); }
    catch (error) { if (alive()) notify(current, targetId, 'failed', t('desktop.switch.loadFailed')); throw error; }
    job.staged = staged;
    const discard = (): void => { if (job.staged === staged) { job.staged = null; staged.discard(); } };
    if (!alive()) { discard(); return 'superseded'; }
    const painted = await waitPaint(job, staged, window);
    if (painted === 'cancelled' || !alive()) { discard(); return 'superseded'; }
    if (!painted) {
      discard();
      notify(current, targetId, 'failed', t('desktop.switch.loadTimeout'));
      throw new Error(t('desktop.switch.loadTimeout'));
    }
    deps.log('창 전환 첫 그림');
    // Lock input and prepare the current page for closure. Prompt for blockers and discard the staged page on cancellation.
    // Release the input lock after the swap or discard.
    const unlock = (): void => { if (!window.isDestroyed()) window.setEnabled(true); };
    deps.setClosing(current.contentsId, true);
    job.preparing = true;
    let ready = false;
    try { ready = await deps.prepareClose(current); }
    catch (error) { unlock(); discard(); throw error; }
    finally { job.preparing = false; deps.setClosing(current.contentsId, false); }
    // Discard the new page if shutdown or a superseding switch began during preparation.
    if (!ready || !alive()) {
      discard();
      unlock();
      if (!ready && alive()) notify(current, targetId, 'failed', t('desktop.switch.cancelled'));
      return ready ? 'superseded' : 'cancelled';
    }
    // Commit the swap and let the old page reply first. Reject new switches during this wait and discard on shutdown or window closure.
    job.preparing = true;
    try { await deps.announceReplace(current, targetId); }
    finally { job.preparing = false; }
    if (!alive()) { discard(); unlock(); return 'superseded'; }
    // Activate the new page and unregister the previous one.
    job.staged = null;
    staged.activate();
    deps.log('창 전환 바꿔 붙임');
    unlock();
    return 'switched';
  }

  /**
   * Switch this page or window to another computer. If the previous page remains, return the reason for the renderer's AI failure reply.
   * Supersede pending switches in this window. Skip switching to the current target. Throw on failure.
   */
  async function switchTargetOutcome(from: PageContext | BrowserWindow, targetId: string): Promise<TargetSwitchOutcome> {
    if (!known(targetId)) throw Object.assign(new Error(t('desktop.switch.unknownTarget')), { code: 'computer-unknown' });
    const window = from instanceof BrowserWindow ? from : deps.registry.entry(from)?.window;
    const front = window && !window.isDestroyed() ? deps.registry.byWindow(window) : null;
    if (!window || !front) throw new Error(t('desktop.switch.noWindow'));
    // Ignore late requests from a page that lost active status after a switch.
    if (!(from instanceof BrowserWindow) && front.ctx.pageId !== from.pageId) return 'ignored';
    const older = jobs.get(window);
    // Reject new requests while the user responds to an existing close confirmation.
    if (older?.preparing) return 'ignored';
    if (older) cancel(older);
    if (front.ctx.targetId === targetId) {
      // Cancel the pending switch and remain on this computer.
      if (older) notify(front.ctx, targetId, 'failed', t('desktop.switch.cancelled'));
      return 'same';
    }
    const job: Job = { cancelled: false, staged: null, stopPaint: null, wake: null, preparing: false };
    jobs.set(window, job);
    try { return await run(window, front.ctx, targetId, job); }
    catch (error) {
      // End superseded switches silently because the next switch supplies status. Report other failures to the requesting renderer.
      if (!job.cancelled) throw error;
      deps.log(`창 전환이 밀려난 뒤 오류 · ${error instanceof Error ? error.message : String(error)}`);
      return 'superseded';
    }
    finally {
      if (jobs.get(window) === job) jobs.delete(window);
      // Discard staged pages left by cancellation or failure, including shutdown and window closure.
      if (job.staged) { const left = job.staged; job.staged = null; left.discard(); }
    }
  }

  /** Switch computers for menu, remote connection and guest mode callers. Discard the completion reason and propagate failures. */
  async function switchTarget(from: PageContext | BrowserWindow, targetId: string): Promise<void> {
    await switchTargetOutcome(from, targetId);
  }

  /** Open a new workspace for another computer. Connect first for remote targets and throw before creation on failure. Return null during shutdown. */
  async function spawnTargetWindow(targetId: string): Promise<SpawnedWindow | null> {
    if (!known(targetId)) throw new Error(t('desktop.switch.unknownTarget'));
    if (deps.ending()) return null;
    if (targetId !== 'local') await deps.connections.open(targetId);
    if (deps.ending()) return null;
    return deps.spawn(targetId);
  }

  /** Open another computer's workspace for menus, notifications and remote connections. Connect first for remote targets and throw before creation on failure. */
  async function openTargetWindow(targetId: string): Promise<void> {
    await spawnTargetWindow(targetId);
  }

  /**
   * Wait for the first of initial paint, window close, main-frame load failure, renderer loss or timeout in a new workspace window.
   * Always remove listeners and timers. Leave the window open on timeout because armReveal handles visibility separately.
   */
  function waitWindowPaint(spawned: SpawnedWindow, waitMs: number): Promise<'painted' | 'closed' | 'load-failed' | 'timeout'> {
    const { window, contents } = spawned;
    if (window.isDestroyed() || contents.isDestroyed()) return Promise.resolve('closed');
    return new Promise(resolve => {
      let finished = false;
      const onClosed = (): void => finish('closed');
      const onFail = (_event: unknown, _code: unknown, _description: unknown, _url: unknown, isMainFrame: unknown): void => { if (isMainFrame !== false) finish('load-failed'); };
      const onGone = (): void => finish('load-failed');
      const timer = setTimeout(() => finish('timeout'), Math.max(0, Math.min(waitMs, deps.loadLimitMs)));
      const stopPaint = deps.onFirstPaint(() => finish('painted'), source => source === contents);
      function finish(value: 'painted' | 'closed' | 'load-failed' | 'timeout'): void {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        stopPaint();
        if (!window.isDestroyed()) window.removeListener('closed', onClosed);
        if (!contents.isDestroyed()) { contents.removeListener('did-fail-load', onFail); contents.removeListener('render-process-gone', onGone); contents.removeListener('destroyed', onClosed); }
        resolve(value);
      }
      window.once('closed', onClosed);
      contents.once('destroyed', onClosed);
      contents.on('did-fail-load', onFail);
      contents.on('render-process-gone', onGone);
    });
  }

  /**
   * Open a new target window for AI and return its ID. With waitMs, include the first paint outcome (painted, closed, load-failed or timeout).
   * Return unavailable during shutdown. Propagate validation and connection errors as in openTargetWindow.
   */
  async function openTargetWindowReported(targetId: string, waitMs?: number): Promise<TargetWindowOpened> {
    const spawned = await spawnTargetWindow(targetId);
    if (!spawned) return { state: 'unavailable' };
    if (waitMs === undefined || waitMs <= 0) return { state: 'opened', windowSlot: spawned.slot };
    return { state: await waitWindowPaint(spawned, waitMs), windowSlot: spawned.slot };
  }

  /**
   * Pin the front page (from) when the menu requests another computer's window. Log connection or creation failures and send
   * lair:window-switch-state failed to that page for the usual notification. Only log if the page is absent or gone.
   */
  async function openTargetWindowFrom(from: PageContext | null, targetId: string, localState: () => Promise<unknown>): Promise<void> {
    try {
      // The app menu reaches other computers too, so it waits for this computer's agreement to the terms of use.
      const { firstRun } = await localState() as Snapshot;
      if (!firstRun.finished && !firstRun.termsAgreed) throw new Error(startText('start.gate.terms'));
      await openTargetWindow(targetId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.log(`다른 컴퓨터 창 열기 오류 · ${message}`);
      if (from) notify(from, targetId, 'failed', message);
    }
  }

  return { switchTarget, switchTargetOutcome, openTargetWindow, openTargetWindowReported, openTargetWindowFrom };
}

export type WindowSwitch = ReturnType<typeof createWindowSwitch>;
