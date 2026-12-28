import { configureDeferredUpdate, type DeferredRestartContext } from './deferred-restart';
import { app, shell } from 'electron';
import { existsSync, realpathSync, renameSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { t } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import { t as spText } from '../shared/i18n/settings-panels';
import { wireOf } from '../shared/i18n/wire';
import { updateWhyText, type WhyText } from '../logic/update-why';
import { logLine } from '../backend/app-log';
import { upgradeBackupFolder } from '../backend/backup';
import { NEWER_FORMAT_CODE, STORE_VERSION } from '../backend/store';
import { findJobUpgradeBackup, inspectRecordsBackup, removePlannedRestorePlan, removeRestorePlan, writeRestorePlan } from '../backend/restore';
import type { UpdateStatus } from '../shared/contracts';
import { createPairRestart } from './update/pair-restart';
import { createUpdateManager, type UpdateManager } from './update/manager';
import { appImagePath } from './app-executable';
import { DESKTOP_ASSET_KEYS } from './update/asset-keys';
import { currentReleaseNotes } from './update/current-notes';
import { helperScriptPath, resumeHelper, startHelper } from './update/apply';
import { ACTIVE_STAGES, clearHealth, markResultShown, readJob, readMoveSteps, readResult, readResume, swapMarkMatches, writeFail, writeHealth, writeJob, writeResult, writeResume } from './update/workdir';
import { decideResume } from './update/resume';
import type { AppBuildInfo, JobStage, UpdateJob } from './update/types';
import { claimStateAsync, helperState, helperStateOf, ownStartMs, type HelperState } from './update/owner';
import { refreshUninstaller, refreshWindowsIcons } from './update/windows';
import { otherLairRunning } from './update/other-running';
import { ownedMessageBox } from './message-box';
import { type HostKeeper, LAUNCH_AGENT_ENV, LAUNCH_AGENT_RESTART_CODE } from './host-keeper';
import type { IpcRegister } from './ipc-register';
import type { createAppLifecycle } from './app-lifecycle';
import type { createMainWindow } from './main-window';
import type { createBackendProcess } from './backend-process';
import type { PreparedUpdate } from './remote-lifecycle';
import type { LinuxRelaunch } from './linux-relaunch';
import type { RemoteHost } from './remote-host';
import type { ScreenHost } from './screen-host';
import type { registerTerminal } from './terminal';
import { withLaunchFlags, withoutValueFlag } from './single-instance';
import type { Send } from './targets/send';
import { screenContentsOf } from './targets/screen-page';

/** Possible update trial stages for this build. swapped covers manual launch before the helper records launched. */
const TRIAL_STAGES: readonly JobStage[] = ['swapped', 'launched'];

type AppLifecycle = ReturnType<typeof createAppLifecycle>;
type MainWindow = ReturnType<typeof createMainWindow>;
type BackendProcess = ReturnType<typeof createBackendProcess>;

export interface UpdateHealthDeps {
  appBuildInfo: AppBuildInfo;
  appBuild: string;
  updateFeedArgument: string | undefined;
  dataDirectory: string;
  dataArgument: string | undefined;
  ipc: IpcRegister;
  setQuitting: AppLifecycle['setQuitting'];
  backendClosing: AppLifecycle['backendClosing'];
  closed: AppLifecycle['closed'];
  releaseDataLock: AppLifecycle['releaseDataLock'];
  markClosed: AppLifecycle['markClosed'];
  restart: AppLifecycle['restart'];
  prepareLinuxRestart: AppLifecycle['prepareLinuxRestart'];
  relaunchArgs: AppLifecycle['relaunchArgs'];
  window: MainWindow['current'];
  /** Broadcast app-wide update state to every workspace page. */
  toAll: Send['toAll'];
  previewBrowser: MainWindow['previewBrowser'];
  backend: BackendProcess['process'];
  backendFailure: BackendProcess['failure'];
  markClosedNormally: BackendProcess['markClosedNormally'];
  terminals(): ReturnType<typeof registerTerminal> | undefined;
  remoteHost(): RemoteHost | undefined;
  screenHost(): ScreenHost | undefined;
  hostKeeper(): HostKeeper | undefined;
  startupMessageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue>;
  /** Flush pending UI zoom saves immediately before exit. */
  flushUiZoom(): void;
  /** Run quit-cleanup.ts once before app.exit outside the early startup gate. */
  finalCleanup(): void;
}

export function createUpdateHealth(deps: UpdateHealthDeps) {
  /** Manage updates for this device's app even in client mode. */
  let updates: UpdateManager | undefined;
  const pair = createPairRestart({
    ready: () => updates?.status().phase === 'ready' && updates.status().canApply,
    notify: () => { if (updates) deps.toAll('lair:update-changed', localStatus(updates.status())); },
    apply: async () => { await applyUpdate(); return deps.closed(); },
    log: line => logLine('main', `pair-restart · ${line}`),
  });
  function localStatus(status: UpdateStatus): UpdateStatus {
    const state = pair.status();
    return state ? { ...status, pair: state } : status;
  }
  /** Wait for these conditions before marking a trial healthy when job.json is swapped or launched and toBuild matches this build. */
  let healthWatch: { job: UpdateJob; workDir: string; startedAt: number; resumed?: boolean; backendReady: boolean; painted: boolean; healthWritten: boolean; failWritten: boolean; observeTimer?: NodeJS.Timeout; observePoll?: NodeJS.Timeout } | null = null;
  /** Notify and clear all health watch waiters (deferred quit and trialSettled) when monitoring ends. */
  const settledWaiters = new Set<() => void>();

  /** Initial health state shared by trial launches and resumed monitoring. */
  function newHealthWatch(job: UpdateJob, workDir: string): NonNullable<typeof healthWatch> {
    // Always wait for the local backend, which runs even with connected windows.
    return { job, workDir, startedAt: Date.now(), backendReady: false, painted: false, healthWritten: false, failWritten: false };
  }

  /**
   * Record a trial failure before the health marker or during observation so the helper rolls back.
   * After writing the marker, close windows and backend and exit with 0 to prevent launchd from restarting login items. The helper launches the restored build.
   */
  function failUpdateTrial(reason: string): void {
    const watch = healthWatch;
    if (!watch || watch.failWritten) return;
    // Recheck job.json before exiting. Require swapped or launched and a confirmed rollback helper (held marker or live legacy PID) to avoid leaving the app closed.
    const latest = readJob(watch.workDir);
    let state: HelperState | null = null;
    // Resumed monitoring also accepts helper-started and waiting-exit before the script records swapped or launched.
    const acceptedStages = watch.resumed ? ACTIVE_STAGES : TRIAL_STAGES;
    if (latest && latest.jobId === watch.job.jobId && acceptedStages.includes(latest.stage)) state = helperState(watch.workDir, latest);
    const helperAlive = state === 'running' || state === 'unverified';
    if (!helperAlive) {
      logLine('main', `앱 갱신 · 되돌릴 도우미가 확인되지 않아 시험 실패 표시 없이 일반 기동 실패로 둬 · 작업 ${latest?.stage ?? '기록 없음'} · 도우미 ${state ?? '확인 안 함'}`);
      return;
    }
    try { writeFail(watch.workDir, { jobId: watch.job.jobId, build: deps.appBuild, reason: reason.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), at: new Date().toISOString() }); }
    catch (error) { logLine('main', `갱신 실패 표시를 쓰지 못했어 · ${error instanceof Error ? error.message : String(error)}`); return; }
    watch.failWritten = true;
    clearTimeout(watch.observeTimer);
    clearInterval(watch.observePoll);
    logLine('main', `앱 갱신 · 시험 기동 실패를 적고 스스로 끝내 · ${reason.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`);
    deps.setQuitting(true);
    deps.markClosedNormally();
    void (async () => {
      try {
        await Promise.race([Promise.all([deps.terminals()?.stop(), deps.remoteHost()?.shutdown()]), new Promise(resolve => setTimeout(resolve, 3000))]);
      } catch { /* Continue exiting even if closing fails. */ }
      try { deps.backend()?.kill(); } catch { /* The backend may have exited. */ }
      deps.previewBrowser()?.surface.closing(true);
      try { const current = deps.window(); if (current && !current.isDestroyed()) current.destroy(); } catch { /* The window may already be closed. */ }
      try { deps.screenHost()?.shutdown(); deps.releaseDataLock(); } catch { /* Shutdown is underway. */ }
      deps.markClosed();
      deps.finalCleanup();
      app.exit(0);
    })();
  }

  /**
   * Return true on helper launch. On failure restore verified, record the reason in the held result and return false so the caller restarts the old app.
   */
  function startUpdateHelper(update: { job: UpdateJob; workDir: string }): boolean {
    try {
      startHelper(update.job, update.workDir, line => logLine('main', `앱 갱신 · ${line}`));
      logLine('main', `앱 갱신 · 도우미를 띄워 끝내 · ${update.job.fromBuild} → ${update.job.toBuild}`);
      return true;
    } catch (error) {
      const reason = t('desktop.update.helperFailed', { error: error instanceof Error ? error.message : String(error) });
      logLine('main', `앱 갱신 · ${reason}`);
      try {
        writeJob(update.workDir, { ...update.job, stage: 'verified' });
        writeResult(update.workDir, { jobId: update.job.jobId, outcome: 'held', fromBuild: update.job.fromBuild, toBuild: update.job.toBuild, at: new Date().toISOString(), reason });
      } catch (writeError) { logLine('main', `앱 갱신 · 기록을 되돌리지 못했어 · ${writeError instanceof Error ? writeError.message : String(writeError)}`); }
      return false;
    }
  }

  /** Write the health file once the backend, first window paint and any previously enabled remote listener are ready. */
  function checkHealth(): void {
    const watch = healthWatch;
    if (!watch || watch.healthWritten || watch.failWritten || !watch.backendReady || !watch.painted) return;
    if (watch.job.remoteWasOn && deps.remoteHost()?.status.state !== 'on') return;
    try {
      // Windows and Linux helpers also require matching start values (from /proc via owner.ts on Linux).
      const start = process.platform === 'win32' || process.platform === 'linux' ? ownStartMs() : null;
      if (process.platform === 'win32' && start === null) throw new Error('WINDOWS_PROCESS_START_UNAVAILABLE');
      if (process.platform === 'linux' && start === null) throw new Error('LINUX_PROCESS_START_UNAVAILABLE');
      writeHealth(watch.workDir, { jobId: watch.job.jobId, build: deps.appBuild, pid: process.pid, at: new Date().toISOString(), ...(start !== null ? { start } : {}) });
      watch.healthWritten = true;
      logLine('main', `앱 갱신 · 건강 표시를 썼어 · ${watch.job.fromBuild} → ${watch.job.toBuild}`);
      // Count backend or renderer crashes as trial failures throughout observation plus 10 seconds after marking healthy.
      const endWatch = (why: string) => {
        clearTimeout(watch.observeTimer);
        clearInterval(watch.observePoll);
        if (healthWatch === watch) { logLine('main', `앱 갱신 · ${why}`); healthWatch = null; }
        for (const done of [...settledWaiters]) done();
      };
      watch.observeTimer = setTimeout(() => endWatch(
            /* i18n-keep: endWatch logs this observation outcome only to lair.log. */ '관찰 시간이 끝났어'), (watch.job.observeSeconds + 10) * 1000);
      // Stop observation as soon as the helper confirms updated for this job.
      watch.observePoll = setInterval(() => {
        const result = readResult(watch.workDir);
        if (result && result.jobId === watch.job.jobId && result.outcome === 'updated') endWatch(
            /* i18n-keep: endWatch logs this observation outcome only to lair.log. */ '도우미가 갱신을 확정해 관찰을 끝냈어');
      }, 1000);
    } catch (error) { logLine('main', `앱 갱신 · 건강 표시를 쓰지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Show the previous update result as an in-app notification after window creation and mark it shown. */
  let announcedUpdateKey = '';
  // Cache the last result key evaluated to avoid rereading files during frequent download updates. Skip caching while awaiting a window.
  let judgedUpdateKey = '';
  function announceUpdateResult(attempt = 0): void {
    const workDir = updates?.resultDir();
    const result = workDir ? readResult(workDir) : null;
    if (!workDir || !result) return;
    const announceKey = `${result.jobId}|${result.outcome}|${result.at}`;
    // Announce only results accepted for this build. The manager filters stale results after reinstallation.
    const last = updates?.status().lastResult;
    // Until the manager accepts a new result, mark the current one evaluated to avoid repeated reads during download.
    if (!last) return;
    const lastKey = `${last.jobId}|${last.outcome}|${last.at}`;
    if (lastKey !== announceKey) { judgedUpdateKey = lastKey; return; }
    if (result.shown) { judgedUpdateKey = announceKey; return; }
    // Deduplicate overlapping retries and manager notifications.
    if (announceKey === announcedUpdateKey) { judgedUpdateKey = announceKey; return; }
    const owner = deps.window();
    if (!owner || owner.isDestroyed()) { if (attempt < 20) setTimeout(() => announceUpdateResult(attempt + 1), 500); return; }
    announcedUpdateKey = announceKey;
    judgedUpdateKey = announceKey;
    // Localize the helper's why code in the current UI language. Fall back to reason for absent or unknown codes.
    // Strip trailing periods from legacy reasons because the notification adds its own. Localized clauses already omit them.
    const reason = (updateWhyText(result.why, spText as unknown as WhyText) ?? result.reason ?? '').trim().replace(/\.+$/, '');
    const text = result.outcome === 'rolled-back' ? t('desktop.update.resultRolledBack', { build: result.fromBuild, reason })
      : result.outcome === 'held' ? t('desktop.update.resultHeld', { reason })
        : t('desktop.update.resultUnverified', { build: result.toBuild, reason });
    // The UI lives in a nested page. The window frame's own webContents is empty.
    const screenPage = screenContentsOf(owner);
    const deliver = () => setTimeout(() => {
      if (owner.isDestroyed() || screenPage.isDestroyed()) { announcedUpdateKey = ''; judgedUpdateKey = ''; return; }
      // Silently mark success as shown. Announce only rollback, hold or uncertain verification.
      if (result.outcome !== 'updated') screenPage.send('lair:error', text, false);
      try { markResultShown(workDir); } catch (error) { logLine('main', `앱 갱신 · 결과 표시를 적지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
    }, 1500);
    if (screenPage.isLoading()) screenPage.once('did-finish-load', deliver); else deliver();
  }

  /**
   * If a rolled-back update leaves data in a newer format that prevents backend startup, show recovery from the main process.
   * Revalidate the pre-update backup, write the existing restore plan and restart. applyRestorePlan preserves the newer records
   * in .restore-old-<timestamp> under the data directory before opening the backup.
   */
  async function newerFormatRecovery(code: string | undefined, i18n: unknown): Promise<void> {
    // Check the backend fatal code and its localized message argument version for the record format.
    const format = code === NEWER_FORMAT_CODE ? wireOf({ i18n })?.args?.version : undefined;
    if (typeof format !== 'number' || !Number.isSafeInteger(format) || updates?.status().lastResult?.outcome !== 'rolled-back') return;
    const current = format;
    const backups = upgradeBackupFolder(deps.dataDirectory);
    // Select only the backup belonging to this rollback job. Never fall back to the latest backup.
    const last = updates?.status().lastResult;
    const resultFolder = updates?.resultDir();
    const job = resultFolder ? readJob(resultFolder) : null;
    const sameJob = Boolean(last && job && job.jobId === last.jobId && job.stage === 'rolled-back' && job.toBuild === last.toBuild);
    const chosen = last && sameJob ? await findJobUpgradeBackup(deps.dataDirectory, last.jobId, current) : undefined;
    const noBackupWhy = sameJob
      ? /* i18n-keep: logLine records this missing recovery candidate reason only in lair.log. */ '이번 작업의 백업을 찾지 못함'
      : /* i18n-keep: logLine records this missing recovery candidate reason only in lair.log. */ '지난 결과와 작업 기록이 맞지 않음';
    const live = deps.window();
    const owner = live && !live.isDestroyed() ? live : undefined;
    const ask = (options: Electron.MessageBoxOptions) => ownedMessageBox(options, owner);
    logLine('main', `앱 갱신 · 기록이 새 버전 형식(${current})이라 복구 상자를 띄워(되돌릴 백업 ${chosen ?? `없음 · ${noBackupWhy}`})`);
    const restoreButton = t('desktop.update.restoreBackup');
    const openFolderButton = t('desktop.update.openBackupFolder');
    const buttons = [...(chosen ? [restoreButton] : []), openFolderButton, t('desktop.update.quitButton')];
    for (;;) {
      const { response } = await ask({ type: 'warning', message: t('desktop.update.recoverTitle'),
        detail: t('desktop.update.recoverDetail')
          + (chosen ? '' : t('desktop.update.recoverNoBackup', { folder: backups })),
        buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true });
      const choice = buttons[response];
      if (choice === openFolderButton) {
        const problem = await shell.openPath(existsSync(backups) ? backups : dirname(backups));
        if (problem) await ask({ type: 'error', message: t('desktop.update.backupFolderFailed'), detail: problem, buttons: [t('desktop.dialog.ok')] });
        continue;
      }
      if (choice === restoreButton) {
        try {
          const summary = await inspectRecordsBackup(chosen!);
          if (summary.userVersion > STORE_VERSION) throw new Error(t('desktop.update.newerFormat', { version: summary.userVersion }));
          // As in manual restore, warn that attachments missing at backup time stay missing. Cancel returns to recovery without writing.
          if (summary.missingAttachments > 0) {
            const missingAnswer = await ask({ type: 'warning', message: t('desktop.update.restoreMissingTitle'),
              detail: systemText('desktopSystem.records.restoreMissing', { count: summary.missingAttachments }),
              buttons: [restoreButton, t('desktop.dialog.cancel')], defaultId: 1, cancelId: 1, noLink: true });
            if (missingAnswer.response !== 0) continue;
          }
          await writeRestorePlan(deps.dataDirectory, summary.path, join(deps.dataDirectory, '.restore-old-*'));
          logLine('main', `앱 갱신 · 갱신 전 백업으로 되돌리려 다시 시작 · ${summary.path}`);
        } catch (failure) {
          // No changes took effect. writeRestorePlan removes its own partial file, so drop only a readable pending plan and keep anything else.
          await removePlannedRestorePlan(deps.dataDirectory).catch(() => undefined);
          await ask({ type: 'error', message: t('desktop.update.restoreFailedTitle'), detail: t('desktop.update.restoreFailedDetail', { error: failure instanceof Error ? failure.message : String(failure) }), buttons: [t('desktop.dialog.ok')] });
          continue;
        }
        let linuxRelaunch: LinuxRelaunch | undefined;
        if (process.platform === 'linux') {
          try {
            linuxRelaunch = await deps.prepareLinuxRestart();
          } catch (failure) {
            await removeRestorePlan(deps.dataDirectory).catch(() => undefined);
            await ask({ type: 'error', message: t('desktop.update.restoreFailedTitle'), detail: t('desktop.update.restoreFailedDetail', { error: failure instanceof Error ? failure.message : String(failure) }), buttons: [t('desktop.dialog.ok')] });
            continue;
          }
        }
        deps.setQuitting(true);
        try {
          await deps.terminals()?.stop();
          deps.screenHost()?.shutdown();
          await deps.remoteHost()?.shutdown();
        } catch (failure) {
          linuxRelaunch?.cancel();
          throw failure;
        }
        deps.releaseDataLock();
        deps.markClosed();
        if (process.platform === 'darwin' && process.env[LAUNCH_AGENT_ENV] === '1') { deps.finalCleanup(); setTimeout(() => app.exit(LAUNCH_AGENT_RESTART_CODE), 100); return; }
        if (linuxRelaunch) {
          try {
            await linuxRelaunch.commit([]);
          } catch (failure) {
            const reason = failure instanceof Error ? failure.message : String(failure);
            logLine('main', `앱 갱신 · 다시 시작 확정 실패 · ${reason}`);
            let detailReason = reason;
            try {
              await removeRestorePlan(deps.dataDirectory);
            } catch (removeFailure) {
              const removeReason = removeFailure instanceof Error ? removeFailure.message : String(removeFailure);
              logLine('main', `앱 갱신 · 복원 계획 지우기 실패 · ${removeReason}`);
              detailReason = `${reason} · ${t('desktop.update.restorePlanRemoveFailed', { error: removeReason })}`;
            }
            await ask({ type: 'error', message: t('desktop.update.restoreFailedTitle'), detail: t('desktop.update.restoreFailedDetail', { error: detailReason }), buttons: [t('desktop.dialog.ok')] });
            app.quit();
            return;
          }
        } else {
          app.relaunch({ args: deps.relaunchArgs() });
        }
        setTimeout(() => app.quit(), 100);
        return;
      }
      deps.setQuitting(true);
      await deps.terminals()?.stop();
      deps.screenHost()?.shutdown();
      await deps.remoteHost()?.shutdown();
      deps.releaseDataLock();
      deps.markClosed();
      deps.finalCleanup();
      // Exit successfully on user-requested quit because launchd restarts login items on exit code 1.
      app.exit(0);
      return;
    }
  }

  /** Once the backend is ready, send only phase, previous result or automatic check setting changes. Use force for initial state. */
  let backendReadySeen = false;
  let lastUpdateSent = '';
  function sendUpdateToBackend(status: UpdateStatus, force = false): void {
    // Include new build details (build, summary and full text length) even within a phase. Omit progress.
    const key = `${status.phase}|${status.lastCheckedAt ?? ''}|${status.lastResult?.jobId ?? ''}:${status.lastResult?.outcome ?? ''}|${status.startupUpdate ?? ''}|${status.waiting ?? ''}|${status.autoCheck}|${status.canApply}|${status.lastError ?? ''}|${status.available?.version ?? ''}:${status.available?.release ?? ''}|${status.available?.changes?.version ?? ''}:${status.available?.notes.length ?? ''}`;
    if (!force && key === lastUpdateSent) return;
    const running = deps.backend();
    if (!backendReadySeen || !running || deps.backendFailure() || deps.backendClosing()) return;
    lastUpdateSent = key;
    try { running.postMessage({ kind: 'app-update', status }); }
    catch (error) { logLine('main', `갱신 상태를 실행부에 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Create this device's update manager even in client mode. */
  function createAppUpdates(): void {
    // Only unpackaged development runs read the environment override. Accept absolute paths for read-only result lookup.
    const devResultDir = app.isPackaged ? undefined : process.env.LAIR_NEXT_UPDATE_RESULT_DIR;
    // Supply the user's Downloads directory for link mode. If unavailable, omit it so the manager skips downloading.
    let downloadsDir: string | undefined;
    try { downloadsDir = app.getPath('downloads'); } catch (error) { logLine('main', `앱 갱신 · 내려받기 폴더를 읽지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
    // Select this build's bundled release notes once for all state updates.
    const currentNotes = currentReleaseNotes(app.getVersion());
    updates = createUpdateManager({ platform: process.platform, arch: process.arch, execPath: process.execPath, isPackaged: app.isPackaged,
      appImage: appImagePath() ?? undefined,
      build: deps.appBuildInfo, ...(currentNotes ? { currentNotes } : {}), ...(deps.updateFeedArgument ? { feedOverride: deps.updateFeedArgument } : {}),
      ...(devResultDir && isAbsolute(devResultDir) ? { devResultDir } : {}), dataDir: deps.dataDirectory, storeVersion: STORE_VERSION,
      ...(downloadsDir ? { downloadsDir } : {}),
      onStatus: status => {
        deps.toAll('lair:update-changed', localStatus(status));
        sendUpdateToBackend(status);
        // Announce helper results written after startup as soon as observation produces them.
        // Skip synchronous reads for evaluated result keys during download notifications as frequent as every 250 ms.
        if (status.lastResult && `${status.lastResult.jobId}|${status.lastResult.outcome}|${status.lastResult.at}` !== judgedUpdateKey) announceUpdateResult();
      },
      log: line => logLine('main', `앱 갱신 · ${line}`) });
    // Wait for health conditions on trial launches.
    const workDir = updates.workDir();
    const job = workDir ? readJob(workDir) : null;
    if (workDir && job && TRIAL_STAGES.includes(job.stage) && job.toBuild === deps.appBuild) {
      healthWatch = newHealthWatch(job, workDir);
      logLine('main', `앱 갱신 · 갱신 시험 기동 · ${job.fromBuild} → ${job.toBuild}`);
    }
    // Defer uninstaller changes during updates or trials. The helper installs after health confirmation and the next launch handles omissions.
    if (app.isPackaged && process.platform === 'win32' && (!job || !ACTIVE_STAGES.includes(job.stage))) {
      void refreshUninstaller(process.execPath);
      // Sync shortcut icons once at the same point. On trial launches wait for manager confirmation.
      void refreshWindowsIcons(process.execPath, deps.dataDirectory);
    }
  }

  function registerUpdateIpc(): void {
    const manager = (): UpdateManager => { if (!updates) throw Object.assign(new Error(t('desktop.update.unavailable')), { code: 'update-unavailable' }); return updates; };
    deps.ipc.handle('lair:update-status', () => localStatus(manager().status()));
    deps.ipc.handle('lair:update-check', async () => localStatus(await manager().check()));
    deps.ipc.handle('lair:update-download', async () => localStatus(await manager().download()));
    deps.ipc.handle('lair:update-cancel', () => { manager().cancel(); return localStatus(manager().status()); });
    deps.ipc.handle('lair:update-auto', (_event, on: unknown) => {
      if (typeof on !== 'boolean') throw new Error(t('desktop.update.autoInvalid'));
      // Keep existing state fields and add enabled for this run and saved for persistence so UI commands can report save failures.
      return manager().setAutoCheck(on).then(result => ({ ...localStatus(result), enabled: result.autoCheck }));
    });
    deps.ipc.handle('lair:update-open-folder', async () => {
      const target = updateFolderTarget(manager());
      if (!target) throw new Error(t('desktop.update.noFolder'));
      // Reveal the link-mode download in its folder or open the folder if the file is gone.
      if (target === manager().status().available?.savedPath) {
        if (await access(target).then(() => true, () => false)) { shell.showItemInFolder(target); return; }
        const missing = await shell.openPath(dirname(target));
        if (missing) throw new Error(missing);
        return;
      }
      const problem = await shell.openPath(target);
      if (problem) throw new Error(problem);
    });
    deps.ipc.handle('lair:update-apply', async () => { await applyUpdate(); });
  }

  /** Use normal restart confirmation before launching the replacement helper. Stop on cancellation. */
  async function applyUpdate(deferred?: DeferredRestartContext): Promise<void> {
    // Download a newer release if available before applying the cached one. Use the cached build if the feed is unreadable.
    if (updates && !(await updates.latestBeforeApply())) throw new Error(t('desktop.update.newerFound'));
    const { manager, job, workDir, ready } = await prepareUpdateJob();
    // Lock the job against automatic checks, downloads and cleanup during confirmation. Transfer the lock to the helper on launch.
    if (!(await manager.beginApply(ready.jobId))) throw new Error(t('desktop.update.busyApply'));
    try { await deps.restart(false, false, { job, workDir }, deferred); }
    finally { if (!deps.closed()) manager.endApply(); }
  }

  /** Prepare an update after checking state, verified job, platform and other Lair instances. Shared by local windows and remote:update-apply. */
  async function prepareUpdateJob(): Promise<PreparedUpdate> {
    const manager = updates;
    if (!manager) throw new Error(t('desktop.update.unavailable'));
    const status = manager.status();
    if (!status.canApply || status.phase !== 'ready') throw new Error(status.canApply ? t('desktop.update.notReady') : (status.lastError || t('desktop.update.cannotSwap')));
    const ready = manager.readyJob();
    const workDir = manager.workDir();
    if (!ready || !workDir) throw new Error(t('desktop.update.noVerified'));
    const linux = ready.platform.startsWith('linux-') && DESKTOP_ASSET_KEYS.includes(ready.platform);
    const windows = ready.platform === 'win32-x64' || ready.platform === 'win32-arm64';
    if (!ready.platform.startsWith('darwin-') && !windows && !linux) throw new Error(t('desktop.update.osUnsupported'));
    const busy = await otherLairRunning(ready.installPath);
    if (busy) throw new Error(busy);
    const dataDir = realpathSync(deps.dataDirectory);
    // Forward the resolved data directory only for argument or environment overrides. An explicit default path changes the login item label.
    const explicitData = deps.dataArgument !== undefined || Boolean(process.env.LAIR_NEXT_DATA_DIR);
    const base = withoutValueFlag(process.argv.slice(1), '--data-dir').filter(value => !value.startsWith('--lair-relaunch-id=') && !value.startsWith('--lair-update-feed='));
    const args = withLaunchFlags(base,
      ...(explicitData ? [`--data-dir=${dataDir}`] : []),
      ...(deps.updateFeedArgument ? [`--lair-update-feed=${deps.updateFeedArgument}`] : []));
    const viaAgent = process.env[LAUNCH_AGENT_ENV] === '1' && deps.hostKeeper() !== undefined && typeof process.getuid === 'function';
    const job: UpdateJob = { ...ready, dataDir, remoteWasOn: deps.remoteHost()?.status.state === 'on',
      launch: windows ? { kind: 'start-process', args }
        : linux ? { kind: 'exec', args }
        : viaAgent ? { kind: 'kickstart', target: `gui/${process.getuid!()}/${deps.hostKeeper()!.agentLabel}`, args } : { kind: 'open', args },
      waitExitSeconds: 120, healthTimeoutSeconds: 600, observeSeconds: 60,
      logPath: join(workDir, 'logs', `helper-${ready.jobId}.log`) };
    return { manager, ready, job, workDir };
  }

  /** Resolve the same folder for lair:update-open-folder and remote:update folder. Include the link-mode download path when present, otherwise undefined. */
  function updateFolderTarget(manager: UpdateManager): string | undefined {
    const savedPath = manager.status().available?.savedPath;
    if (savedPath) return savedPath;
    const workDir = manager.workDir();
    const job = manager.readyJob();
    return [job?.stagingDir, job ? dirname(job.zipPath) : undefined, workDir ? join(workDir, 'download') : undefined, workDir ?? undefined]
      .find((folder): folder is string => Boolean(folder) && existsSync(folder!));
  }

  /** On backend readiness, record it, send current update state and satisfy any health watch's backend condition. */
  function backendReady(): void {
    backendReadySeen = true;
    if (updates) sendUpdateToBackend(updates.status(), true);
    if (healthWatch) { healthWatch.backendReady = true; checkHealth(); }
  }

  /** Handle newer-format recovery on fatal backend failure. */
  function backendFatal(code: string | undefined, i18n: unknown): void {
    void newerFormatRecovery(code, i18n).catch(error => logLine('main', `복구 상자를 처리하지 못했어 · ${error instanceof Error ? error.message : String(error)}`));
  }

  /** Trial job ID for the backend's pre-update backup manifest. */
  function trialJobId(): string | undefined {
    return healthWatch?.job.jobId;
  }

  /** Whether update health monitoring is active. */
  function healthWaiting(): boolean {
    return healthWatch !== null;
  }

  /**
   * Resolve when the helper confirms the update or observation ends. Return null without a watch or after recording failure.
   * Before health confirmation, also resolve at launch time plus the helper's health timeout, observation and 10 seconds. Return null if already past that deadline.
   * After confirmation, endWatch resolves within observation plus 10 seconds. Aborting signal cancels deferred quit and removes the waiter and timer.
   */
  function trialSettled(signal: AbortSignal): Promise<void> | null {
    const watch = healthWatch;
    if (!watch || watch.failWritten || signal.aborted) return null;
    const left = watch.healthWritten ? null : watch.startedAt + (watch.job.healthTimeoutSeconds + watch.job.observeSeconds + 10) * 1000 - Date.now();
    if (left !== null && left <= 0) return null;
    return new Promise(resolve => {
      const done = (): void => { clearTimeout(timer); settledWaiters.delete(done); signal.removeEventListener('abort', drop); resolve(); };
      const drop = (): void => { clearTimeout(timer); settledWaiters.delete(done); };
      const timer = left === null ? undefined : setTimeout(done, left);
      settledWaiters.add(done);
      signal.addEventListener('abort', drop, { once: true });
    });
  }

  /** Mark the first UI snapshot painted and check health. */
  function markPainted(): void {
    healthWatch!.painted = true;
    checkHealth();
  }

  /**
   * Create the update manager even in client mode. Exit before opening windows if the helper is swapping builds.
   * Return false on exit and true to continue startup.
   */
  async function startAppUpdates(): Promise<boolean> {
    createAppUpdates();
    {
      const workDir = updates?.workDir();
      const job = workDir ? readJob(workDir) : null;
      let helper: HelperState | null = null;
      // Allow the new build in TRIAL_STAGES because the helper may be about to record launched or may already have launched it.
      if (job && ['helper-started', 'waiting-exit', 'swapped'].includes(job.stage) && !(TRIAL_STAGES.includes(job.stage) && job.toBuild === deps.appBuild)) {
        const at = Date.parse(job.stamps[job.stage] ?? job.createdAt);
        // Block only for a potentially live helper (held marker, starting or legacy PID). Otherwise log and continue.
        helper = helperState(workDir as string, job);
        const helperAlive = helper !== 'gone';
        if (helperAlive && Number.isFinite(at) && Date.now() - at < 15 * 60_000) {
          logLine('main', `앱 갱신 · 도우미가 적용 중이라(${job.stage}) 이번 기동을 끝내 · ${job.jobId}`);
          await deps.startupMessageBox({ type: 'info', message: t('desktop.update.applying'), buttons: [t('desktop.dialog.ok')], noLink: true }).catch(() => undefined);
          deps.flushUiZoom();
          app.exit(0);
          return false;
        }
        logLine('main', `앱 갱신 · 남은 기록(${job.stage}, ${job.jobId})을 막지 않아 · 도우미 ${helperAlive ? `${helper} 이지만 15분이 넘었어` : '확인되지 않아(없거나 끝남)'}`);
      }
      if (workDir && job && !(await resumeAtStartup(workDir, job, helper))) return false;
    }
    updates?.start();
    return true;
  }

  /** Check results even for terminal stages because the helper may have stopped before writing one. */
  const SETTLED_STAGES: readonly JobStage[] = ['healthy', 'held', 'rolled-back'];

  /**
   * Use resume.ts to choose startup behavior from a stopped helper's records. Act only on confirmed 'gone' status.
   * Normal launches with a completed stage read just the result file. Return false on exit and handoff, true to continue.
   */
  async function resumeAtStartup(workDir: string, job: UpdateJob, knownHelper: HelperState | null): Promise<boolean> {
    const active = ACTIVE_STAGES.includes(job.stage);
    if (!active && !SETTLED_STAGES.includes(job.stage)) return true;
    const result = readResult(workDir);
    const decision = decideResume({ job, resultForJob: result?.jobId === job.jobId, appBuild: deps.appBuild,
      moveSteps: active ? readMoveSteps(workDir, job.jobId) : new Set<string>(), failMark: active && existsSync(join(workDir, `fail-${job.jobId}.json`)),
      swapMarkMatches: active && swapMarkMatches(workDir, job) });
    if (decision === 'none') return true;
    // New trial builds bypass the startup gate. Determine helper state with a nonblocking marker check.
    const helper = knownHelper ?? helperStateOf(await claimStateAsync(workDir), job);
    if (helper !== 'gone') return true;
    const tag =
      /* i18n-keep: decision, job ID and stage tag used only by logLine in lair.log. */ `${decision} · 작업 ${job.jobId} · 단계 ${job.stage}`;
    const helperLog = (line: string) => logLine('main', `앱 갱신 · ${line}`);
    if (decision === 'hold') {
      // For interruption before swap, write the helper's hold records and open the old build. announceUpdateResult reports the outcome.
      const at = new Date().toISOString();
      // Restore any previous build moved to .old before interruption, as in helper hold, to prevent deletion on the next swap.
      const stale = `${job.previousPath}.old`;
      try { if (existsSync(stale) && !existsSync(job.previousPath)) renameSync(stale, job.previousPath); }
      catch (error) { logLine('main', `앱 갱신 · 옛 이전 버전을 제자리로 돌리지 못했어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); }
      try {
        writeJob(workDir, { ...job, stage: 'held', stamps: { ...job.stamps, held: at } });
        writeResult(workDir, { jobId: job.jobId, outcome: 'held', why: { code: 'heldCut' }, fromBuild: job.fromBuild, toBuild: job.toBuild, at,
          reason: updateWhyText({ code: 'heldCut' }, spText as unknown as WhyText) ?? '' });
        logLine('main', `앱 갱신 · 도우미가 교체 전에 끊겨 멈춤으로 마무리해 · ${tag}`);
      } catch (error) { logLine('main', `앱 갱신 · 멈춤 기록을 쓰지 못했어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); }
      return true;
    }
    if (decision === 'finish' || decision === 'watch') {
      // Clear the prior process's health marker before launching the monitoring script to prevent false success.
      if (decision === 'watch') {
        // If clearing fails, log and skip resume because the stale marker could pass observation.
        try { clearHealth(workDir, job.jobId); } catch (error) { logLine('main', `앱 갱신 · 지난 건강 표시를 지우지 못해 이어 하지 않아 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); return true; }
      }
      let started = false;
      try { started = resumeHelper(job, workDir, helperLog); } catch (error) { logLine('main', `앱 갱신 · 도우미를 다시 띄우지 못했어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); }
      if (!started) { logLine('main', `앱 갱신 · 그 작업의 도우미 스크립트가 없어 기록만 남기고 열어 · ${tag}`); return true; }
      logLine('main', `앱 갱신 · 도우미를 다시 띄워 이어 하게 했어 · ${tag}`);
      if (decision === 'watch') {
        // Wait briefly for the helper's first action, acquiring the marker. Continue even on timeout.
        let held = false;
        for (const deadline = Date.now() + 3000; !held && Date.now() < deadline;) {
          held = await claimStateAsync(workDir) === 'held';
          if (!held) await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!held) logLine('main', `앱 갱신 · 3초 안에 도우미 표지가 잡히지 않았어 · ${tag}`);
        if (!healthWatch) healthWatch = newHealthWatch(job, workDir);
        healthWatch.resumed = true;
      }
      return true;
    }
    // Limit handoff to twice per job. Skip file-moving recovery without the original script.
    if ((readResume(workDir, job.jobId)?.count ?? 0) >= 2) { logLine('main', `앱 갱신 · 이미 두 번 넘겨 이번에는 기록만 남기고 열어 · ${tag}`); return true; }
    if (!existsSync(helperScriptPath(job, workDir))) { logLine('main', `앱 갱신 · 그 작업의 도우미 스크립트가 없어 기록만 남기고 열어 · ${tag}`); return true; }
    logLine('main', `앱 갱신 · 도우미에게 맡기려 앱을 닫아 · ${tag}`);
    // Launch only after dialog acknowledgment to preserve the 30-second app exit timeout for rollback.
    await deps.startupMessageBox({ type: 'info', message: t('desktop.update.resuming'), buttons: [t('desktop.dialog.ok')], noLink: true }).catch(() => undefined);
    try { writeResume(workDir, { jobId: job.jobId, count: (readResume(workDir, job.jobId)?.count ?? 0) + 1, at: new Date().toISOString() }); }
    catch (error) { logLine('main', `앱 갱신 · 넘기기 횟수를 쓰지 못해 기록만 남기고 열어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); return true; }
    let started = false;
    try { started = resumeHelper(job, workDir, helperLog); } catch (error) { logLine('main', `앱 갱신 · 도우미를 다시 띄우지 못했어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); }
    if (!started) return true;
    // Mark the data lock cleanly released before the helper relaunches. Continue on failure because startup detects dead owners.
    try { deps.releaseDataLock(); } catch (error) { logLine('main', `앱 갱신 · 데이터 잠금을 풀지 못했어 · ${tag} · ${error instanceof Error ? error.message : String(error)}`); }
    deps.flushUiZoom();
    app.exit(0);
    return false;
  }

  /** Provide the update manager to the remote lifecycle channel. */
  function manager(): UpdateManager | undefined {
    return updates;
  }

  configureDeferredUpdate({
    ready: () => updates?.status().phase === 'ready' && updates.status().canApply,
    run: context => applyUpdate(context),
  });

  return { manager, pair, healthWaiting, trialSettled, markPainted, backendReady, backendFatal, trialJobId, failUpdateTrial, startUpdateHelper, checkHealth, announceUpdateResult,
    registerUpdateIpc, startAppUpdates, prepareUpdateJob, updateFolderTarget };
}
