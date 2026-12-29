import { app, utilityProcess, type UtilityProcess } from 'electron';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { AttentionEvent } from '../shared/contracts';
import type { IpcEventChannel } from '../shared/ipc-channels';
import { UPGRADE_STEPS, type UpgradeStep } from '../shared/startup-record';
import { t } from '../shared/i18n/desktop';
import { wireLocal } from '../shared/i18n/wire';
import type { DataLock } from '../host/data-lock.js';
import { readBootId, readProcessStartId, UNKNOWN_ID } from '../terminal/process-id';
import { logLine } from '../backend/app-log';
import { backendLogStream } from './app-log';
import type { createBackendLink } from './backend-link';
import type { PreviewBrowser } from './preview-browser';
import type { RemoteHost } from './remote-host';
import type { IpcRegister } from './ipc-register';
import { startupMarks } from './startup-marks';
import { releaseTaskFrames } from './browser/task-frames';
import { abortChromeCalls } from './browser/chrome/tabs';
import { uploadCopies } from './browser/upload-copies';

/** Messages from the backend to the main process. */
export type BackendMessage = { kind: string; id?: string; value?: unknown; error?: string; code?: string; node?: string; rejectedSend?: boolean; scope?: string;
  event?: AttentionEvent; count?: number; remoteCount?: number; tempCount?: number; temporary?: true; os?: boolean; sessionId?: string; stopped?: boolean; path?: string; subscriber?: string; projects?: unknown;
  title?: string; before?: string | null; after?: string; phase?: string; changeEpoch?: string; changeSeq?: number; text?: unknown; i18n?: unknown; call?: unknown };

/** Narrow update interface used during backend startup. */
export interface BackendUpdateHooks {
  /** Fail the update trial if the backend fails during it. */
  failUpdateTrial(reason: string): void;
  /** Main process actions on readiness (forward update status and mark healthy). */
  backendReady(): void;
  /** Main process response to fatal startup failure (format recovery). */
  backendFatal(code: string | undefined, i18n: unknown): void;
  /** Update trial job ID for the backend environment, if applicable. */
  trialJobId(): string | undefined;
}

export interface BackendProcessDeps {
  ipc: IpcRegister;
  dataDirectory: string;
  hostBootGeneration: number;
  explicitRoot: string | undefined;
  launchId: string;
  appBuild: string;
  /** Device ID of the host running the backend. */
  hostId(): string;
  uiLanguage(): string;
  backendLocale(): string;
  installDirectory(): string;
  /** Send to every window page bound to the local target ('local'). */
  toLocal(channel: IpcEventChannel, args: unknown[]): unknown;
  remoteHost(): RemoteHost | undefined;
  /** Cancel pending commands in every window's preview browser on backend exit. */
  previewBrowsers(): PreviewBrowser[];
  /** Stop operating apps on backend exit. */
  endComputerUse(): void;
  dataLock(): DataLock | null;
  link: Pick<ReturnType<typeof createBackendLink>, 'failPending' | 'markReady' | 'respond'>;
  closing(): boolean;
  update(): BackendUpdateHooks;
  /** Write one main process log entry. */
  log(line: string): void;
}

export interface BackendStartHandlers {
  /** Send the initial keys and secrets immediately after fork. */
  afterFork(): void;
  /** Receive other backend messages (domain events). */
  onEvent(message: BackendMessage): void;
}

export function createBackendProcess(deps: BackendProcessDeps) {
  let backend: UtilityProcess | undefined;
  let backendFailure = '';
  let backendClosedNormally = false;
  let backendExited = false;
  let generation = deps.hostBootGeneration;
  let restarts: number[] = [];
  let upgradeStep: UpgradeStep = '';
  // Late renderer subscribers receive the current value once.
  deps.ipc.handle('lair:format-upgrade', async () => upgradeStep);

  function fail(text: string, stopped = false): void {
    backendFailure = text;
    deps.link.failPending(text, stopped);
    deps.toLocal('lair:error', [text, true]);
    // Notify connected guests when the host backend stops (onBackendError).
    deps.remoteHost()?.sendAppEvent('lair:error', [text, true]);
    deps.update().failUpdateTrial(text);
  }

  function start(handlers: BackendStartHandlers, recoverRunning = false): void {
    let wasReady = false;
    const forkedAt = Date.now();
    const restarting = generation !== deps.hostBootGeneration;
    backend = utilityProcess.fork(join(__dirname, '../backend/index.cjs'), [], {
      env: { ...process.env, LAIR_NEXT_DATA_DIR: deps.dataDirectory, LAIR_NEXT_START_CWD: process.cwd(),
        LAIR_NEXT_HOST_ID: deps.hostId(), LAIR_NEXT_BOOT_GENERATION: String(generation),
        LAIR_NEXT_BACKEND_RESTART: recoverRunning ? '1' : '0',
        LAIR_NEXT_WORK_ROOT: deps.explicitRoot ? resolve(deps.explicitRoot) : '', LAIR_NEXT_LAUNCH_ID: deps.launchId,
        // Supply only app and OS diagnostic fields unavailable to the backend.
        LAIR_NEXT_APP_VERSION: app.getVersion(), LAIR_NEXT_OS_VERSION: process.getSystemVersion(), LAIR_NEXT_LOCALE: deps.backendLocale(), LAIR_NEXT_UI_LANGUAGE: deps.uiLanguage(),
        LAIR_NEXT_PACKAGED: app.isPackaged ? '1' : '0', LAIR_NEXT_APP_BUILD: deps.appBuild,
        // Clear the job ID outside update trials to prevent inheriting it from the environment.
        LAIR_NEXT_UPDATE_JOB: deps.update().trialJobId() ?? '',
        // Only the first backend of this run records the startup.
        LAIR_NEXT_STARTUP_CLOCK: restarting ? '' : startupMarks.clock(deps.hostBootGeneration),
        // Settings warns about workspaces inside the install location (Mac .app bundle or Windows executable directory).
        LAIR_NEXT_INSTALL_DIR: deps.installDirectory() },
      stdio: 'pipe', serviceName: 'Lair Backend',
    });
    backendExited = false;
    // Record backend identity in the lock once spawn provides a PID. Require registration for readiness and terminate on failure.
    let backendEntryId: string | undefined;
    const spawned = backend;
    if (!restarting) startupMarks.attach(mark => spawned.postMessage({ kind: 'startup-mark', mark }));
    spawned.once('spawn', () => {
      const lock = deps.dataLock();
      if (!lock) return;
      const pid = spawned.pid;
      try {
        if (pid === undefined) throw new Error(
          /* i18n-keep: The following catch only logs this error via logLine. */ '실행부의 pid 를 얻지 못했어');
        const entry = { id: randomUUID(), recordedAt: new Date().toISOString(), pid, startId: readProcessStartId(pid) ?? UNKNOWN_ID, bootId: readBootId() };
        lock.setBackendProcess(entry);
        backendEntryId = entry.id;
      } catch (error) {
        deps.log(`실행부 식별자를 잠금 기록에 올리지 못해 실행부를 회수해 · ${error instanceof Error ? error.message : String(error)}`);
        try { spawned.kill(); } catch { /* Confirm termination via the exit event. */ }
        fail(t('desktop.backend.lockRecordFailed'));
      }
    });
    const armStartupDeadline = () => setTimeout(() => {
      // Only fatal or exit confirms failure. Slow starts recover automatically in the UI on late ready.
      deps.log('실행부가 20초 안에 준비되지 않아 계속 기다려.');
    }, 20000);
    let startupDeadline = armStartupDeadline();
    spawned.on('message', (message: BackendMessage) => {
      if (backend !== spawned || backendExited || backendFailure) return;
      if (message.kind === 'startup-phase') {
        // Pause the 20-second timeout during potentially lengthy pre-update backup and migration, then restart it.
        clearTimeout(startupDeadline);
        if (message.phase === 'opening' && !backendFailure) startupDeadline = armStartupDeadline();
        // Cache and forward the latest step so the start screen can name it.
        upgradeStep = UPGRADE_STEPS.find(step => step === message.phase) ?? '';
        deps.toLocal('lair:format-upgrade', [upgradeStep]);
      } else if (message.kind === 'ready') {
        if (deps.dataLock() && backendEntryId === undefined) return;
        clearTimeout(startupDeadline);
        console.log(`Lair backend ready · Node ${message.node}`);
        deps.log(`실행부 준비됨 · Node ${message.node} · ${Date.now() - forkedAt}ms`);
        wasReady = true;
        deps.link.markReady();
        startupMarks.watch();
        deps.remoteHost()?.connectBackend(spawned);
        if (restarting) deps.toLocal('lair:changed', [null]);
        deps.update().backendReady();
      } else if (message.kind === 'fatal') {
        clearTimeout(startupDeadline);
        deps.log(`실행부 시작 실패 · ${message.error ?? ''}`);
        fail(wireLocal(message.i18n, message.error ?? t('desktop.backend.errorGeneric')));
        deps.update().backendFatal(message.code, message.i18n);
      } else if (message.kind === 'log') {
        // Backend logLine messages always use source backend. Main process logLine redacts, truncates and writes them.
        if (typeof message.text === 'string') logLine('backend', message.text);
      } else if (message.kind === 'response' && message.id) {
        deps.link.respond(message.id, message);
      } else handlers.onEvent(message);
    });
    const backendOutput = backendLogStream(process.stdout);
    const backendErrors = backendLogStream(process.stderr);
    backend.stdout?.on('data', backendOutput.write);
    backend.stderr?.on('data', backendErrors.write);
    spawned.once('exit', code => {
      backendExited = true;
      startupMarks.stop();
      for (const browser of deps.previewBrowsers()) browser.cancelAll();
      deps.endComputerUse();
      abortChromeCalls();
      uploadCopies.dropWaiting();
      releaseTaskFrames();
      // Remove the backend lock entry after confirmed exit. On failure the next launch verifies absence and removes it.
      try { const lock = deps.dataLock(); if (lock && backendEntryId !== undefined) lock.clearBackendProcess(backendEntryId); } catch (error) {
        deps.log(`실행부 항목을 잠금 기록에서 빼지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
      }
      clearTimeout(startupDeadline);
      backendOutput.end();
      backendErrors.end();
      deps.log(backendClosedNormally ? `실행부 종료(${code})` : `실행부가 예기치 않게 종료됐어(${code}).`);
      if (backendClosedNormally) return;
      if (backendFailure) {
        deps.link.failPending(backendFailure, true);
        return;
      }
      const text = t('desktop.backend.exited', { code: String(code) });
      const now = performance.now();
      restarts = restarts.filter(at => now - at < 60_000);
      if (deps.closing() || restarts.length >= 3) {
        fail(text, true);
        return;
      }
      restarts.push(now);
      deps.link.failPending(text, true, true);
      generation = Math.max(Date.now(), generation + 1);
      deps.log(`실행부 자동 재시작 · 최근 1분 ${restarts.length}/3`);
      // Preserve the original backend recovery target even if its replacement exits before readiness.
      try { start(handlers, wasReady || recoverRunning); }
      catch (error) {
        deps.log(`실행부 재시작 실패 · ${String(error)}`);
        fail(text, true);
        if (!backendExited) backend?.kill();
      }
    });
    handlers.afterFork();
  }

  return {
    process: () => backend,
    failure: () => backendFailure,
    exited: () => backendExited,
    closedNormally: () => backendClosedNormally,
    markClosedNormally: (): void => { backendClosedNormally = true; },
    fail, start,
  };
}
