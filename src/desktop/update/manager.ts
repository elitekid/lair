// Main-process update manager. Track checks, downloads, extraction and verification under one job ID and broadcast state independently of Electron.
import { randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { copyFile, link, mkdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { UpdateResult, UpdateStatus } from '../../shared/contracts';
import { requireAssets, UpdateAbortController } from '../assets-native';
import { downloadAsset, sha256File } from './download';
import { linkKey, readSignedFeed, pickUpdate, platformKey } from './feed';
import type { AppBuildInfo, LinkAssetKey, UpdateAsset, UpdateInfo, UpdateJob, UpdatePlatform } from './types';
import { locateBundle, unpackZip } from './unpack';
import { currentSigning, verifyAppImage, verifyStaged, type CurrentSigning, type VerifyResult } from './verify';
import { realFs } from './real-fs';
import { refreshWindowsIcons, windowsPublisher } from './windows';
import { claimStateAsync, helperStateOf } from './owner';
import { ACTIVE_STAGES, acquireLock, installPathOf, installProblem, readJob, readJobAsync, readMoveSteps, readResult, readResultAsync, resultMtime, resultMtimeAsync, helperScriptName, settleStaleJob, stagedMarkDir, stagingPaths, swapMarkMatches, workDirFor, writeJob } from './workdir';
import type { ReleaseNotesVersion } from '../../shared/release-notes';
import { t } from '../../shared/i18n/desktop-system';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';

// Pruv-generated table. native/build.mjs checks every combination.
const updateCheck = '1200';
const updateClaim = '00101111';
const updateAccess = '00000000000000000100000000000000';
const updateStart = '1111111122223340';
const updateApply = '00100010001011110000000000000000111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000000';
const updateOwner = '00110101010101011111111111111111';
const updateBoot = '00000000000011010000110100001101';
const updateWait = '2203220311110000111111111111000000000000000000000000000000000000';
const updateRetry = '00201010';
const updatePick = '0000000011113332';
const updateReceive = '0000332311111111';
// For native/build.mjs comparison: const updateNext = '31312211313111110000000011111111';
const updateClean = '00010000000000000000000000000000';
// For native/build.mjs comparison: const updateCancel = '0211465546554655';
const updateLock = '0000000000001000';
const updateLink = '0000000211111111';
const updateStartup = '00001102';
const updateNewer = '0001';
const updateMark = '0000000020110000';
const updateObserver = '00001000';
const updateOutcome = '4322111100000000';
const updatePublisher = '0000000000000000000000000000000011112000000000000000000000000000';
const updateRestore = '0212';
// For native/build.mjs comparison: const updateName = '1000000000000000';
const updateSelected = '00000001';

const FIRST_CHECK_MS = 60_000;
// Feed timeout after Apply. Use the downloaded build on timeout.
const APPLY_CHECK_MS = 5_000;
// Limit follow-up downloads per user request. Still check the feed at the limit, discarding stale downloads and prompting the user to retry for newer releases.
const updateLimits = {"VERIFIED_KEEP_MS":86400000,"WAIT_EXIT":120,"HEALTH_TIMEOUT":600,"OBSERVE":60} as const;
const { VERIFIED_KEEP_MS, WAIT_EXIT, HEALTH_TIMEOUT, OBSERVE } = updateLimits;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
const PROGRESS_MS = 250;
const RESULT_POLL_MS = 15_000;
const RESULT_POLL_WINDOW_MS = 10 * 60_000;

export interface UpdateManagerOptions {
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  /** Resolved AppImage file outside the transient Linux mount. */
  appImage?: string;
  isPackaged: boolean;
  build: AppBuildInfo;
  feedOverride?: string;
  /** Absolute read-only results directory for testing notifications in an unpackaged development app. */
  devResultDir?: string;
  dataDir: string;
  /** User Downloads directory for link mode. Skip link downloads if absent. */
  downloadsDir?: string;
  storeVersion: number;
  /** Cached release notes for this build, exposed as currentNotes. */
  currentNotes?: ReleaseNotesVersion;
  onStatus(status: UpdateStatus): void;
  log(line: string): void;
}

export interface UpdateManager {
  status(): UpdateStatus;
  start(): void;
  schedulePublisherCheck(): void;
  check(): Promise<UpdateStatus>;
  download(): Promise<UpdateStatus>;
  /** Like check, but report whether this call fetched the feed (ran) and its failure reason (error). */
  checkNow(): Promise<{ ran: boolean; error?: string; status: UpdateStatus }>;
  /** Return started:true on reaching downloading while the download continues. Return started:false with a reason for earlier termination. */
  startDownload(): Promise<{ started: boolean; reason?: string; status: UpdateStatus }>;
  /** Return true only if an active check or download was aborted. */
  cancel(): boolean;
  /** Extend current state with saved to indicate persistence. Failed saves apply only to this run. Existing callers can use the original fields. */
  setAutoCheck(on: boolean): Promise<UpdateStatus & { saved: boolean }>;
  readyJob(): UpdateJob | null;
  /** Recheck the feed before applying, including lock wait in APPLY_CHECK_MS. Start downloading a newer build and return false if stale, otherwise return true even on feed failure. */
  latestBeforeApply(): Promise<boolean>;
  /** Acquire the lock and suspend automatic checks, downloads and cleanup. Return false asynchronously on failure or intervening state change. Release via endApply on cancellation. */
  beginApply(jobId: string): Promise<boolean>;
  endApply(): void;
  workDir(): string | null;
  /** Read results from workDir, then the development results directory, or return null if neither exists. */
  resultDir(): string | null;
  dispose(): void;
}

type Phase = UpdateStatus['phase'];
// Bits represent check, download, apply, progress display, release display and restaging in order. Build checks against update_phase.
const updatePhase = {"off":0,"idle":1,"checking":17,"available":51,"downloading":24,"verifying":24,"ready":21,"applying":16,"error":19} satisfies Record<Phase, number>;

export function createUpdateManager(options: UpdateManagerOptions): UpdateManager {
  const { platform, build, dataDir, appImage } = options;
  const feedUrl = options.feedOverride || build.updateFeed || '';
  let packageKind: 'deb' | 'rpm' | undefined;
  if (options.isPackaged && platform === 'linux' && !appImage) {
    try {
      const kind = readFileSync(join(dirname(realpathSync(options.execPath)), 'resources', 'install-kind'), 'utf8').trim();
      if (kind === 'deb' || kind === 'rpm') packageKind = kind;
    } catch { /* Default to .tar.gz. */ }
  }
  // System packages use link mode. Only replaceable installations have an app key.
  const appKey: UpdatePlatform | null = packageKind ? null : platformKey(platform, options.arch, appImage ? '-appimage' : '');
  const key: UpdatePlatform | LinkAssetKey | null = packageKind ? linkKey(platform, options.arch, packageKind) : appKey;
  const settingsPath = join(dataDir, 'update-settings.json');

  let installPath = '';
  let workDir: string | null = null;
  // Generate disabled and signature messages lazily so they follow UI language changes without restarting the main process.
  let disabledReason: (() => string) | undefined;
  // Send equivalent keys and arguments for remote and web clients to localize via wireDoor.update.off*.
  let disabledWire: WireText | undefined;
  const startCode = updateStart[Number(options.isPackaged) * 8 + Number(typeof build.release === 'number') * 4 +
    Number(!!feedUrl) * 2 + Number(!!key)];
  if (startCode === '1') { disabledReason = () => t('desktopSystem.update.offDev'); disabledWire = wire('wireDoor.update.offDev'); }
  else if (startCode === '2') { disabledReason = () => t('desktopSystem.update.offNoRelease'); disabledWire = wire('wireDoor.update.offNoRelease'); }
  else if (startCode === '3') { disabledReason = () => t('desktopSystem.update.offNoFeed'); disabledWire = wire('wireDoor.update.offNoFeed'); }
  else if (startCode === '4') { disabledReason = () => t('desktopSystem.update.offPlatform'); disabledWire = wire('wireDoor.update.offPlatform'); }
  else {
    try {
      installPath = appImage ?? installPathOf(options.execPath, platform);
      // System packages only need the work directory for locks and results.
      const problem = packageKind ? null : installProblem(installPath, platform);
      disabledReason = problem?.text;
      // Map installProblem kinds from workdir.ts to matching wire keys.
      if (problem) {
        disabledWire = problem.kind === 'translocated' ? wire('wireDoor.update.offTranslocated')
          : problem.kind === 'in-disk-image' ? wire('wireDoor.update.offInDiskImage')
            : wire('wireDoor.update.offNotWritable', { path: dirname(installPath) });
      }
      if (!disabledReason) workDir = workDirFor(installPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      disabledReason = () => t('desktopSystem.update.offInstallPath', { error: detail });
      disabledWire = wire('wireDoor.update.offInstallPath', { error: detail });
    }
  }

  const readAutoCheck = (): boolean => {
    try { return (JSON.parse(readFileSync(settingsPath, 'utf8')) as { autoCheck?: unknown }).autoCheck !== false; } catch { return true; }
  };

  let phase: Phase = disabledReason ? 'off' : 'idle';
  let autoCheck = readAutoCheck();
  let lastCheckedAt: string | undefined;
  let lastError: string | undefined;
  // Remember the last failed check or download for UI retry. Clear on success or a new operation.
  let failed: 'check' | 'download' | undefined;
  let info: UpdateInfo | null = null;
  let asset: UpdateAsset | null = null;
  let progress: { received: number; total: number } | undefined;
  let job: UpdateJob | null = null;
  let signing: CurrentSigning | null = null;
  let publisher: string | undefined;
  let signingError: (() => string) | undefined;
  let busy: AbortController | null = null;
  let firstTimer: NodeJS.Timeout | undefined;
  let repeatTimer: NodeJS.Timeout | undefined;
  let lastProgressAt = 0;
  let disposed = false;
  let applyLock: { release(): void } | null = null;
  // On Linux, incompatible setuid chrome-sandbox files block in-app replacement. Use link mode for that build and reassess newer ones.
  let sandboxBlocked: { release: number; build: string } | null = null;
  // Link-mode reason for the selected build. Save downloads without extraction or replacement when present.
  const linkReason = () => ([undefined, packageKind, 'sandbox'] as const)[
    Number(updateLink[Number(!!packageKind) * 8 + Number(!!sandboxBlocked) * 4 + Number(sandboxBlocked?.release === info?.release) * 2 +
      Number(sandboxBlocked?.build === asset?.build)])];
  // Report the downloaded link-mode file only for the selected build.
  let saved: { release: number; build: string; path: string } | null = null;
  const savedPath = (): string | undefined => updateSelected[Number(!!(saved && info && asset)) * 4 +
    Number(saved?.release === info?.release) * 2 + Number(saved?.build === asset?.build)] === '1' ? saved!.path : undefined;
  // Read results from workDir or the read-only development fallback. Use only workDir for cleanup, locks, downloads and installation.
  const resultDir = (): string | null => workDir ?? options.devResultDir ?? null;
  let resultSeen = resultDir() ? resultMtime(resultDir() as string) : 0;
  // Reinstallation at the same path can leave stale results in the installation-specific work directory. Accept only results for the running build.
  // Success and uncertain outcomes belong to the new build. Rollback and hold belong to the previous build.
  // Leave the development fallback unfiltered to inspect actual release results without workDir.
  const ownResult = (result: UpdateResult): boolean => updateOwner[Number(!workDir) * 16 +
    Number(result.outcome === 'updated') * 8 + Number(result.outcome === 'unknown') * 4 +
    Number(result.fromBuild === build.build) * 2 + Number(result.toBuild === build.build)] === '1';
  const stored = resultDir() ? readResult(resultDir() as string) : null;
  let lastResult: UpdateResult | undefined;
  if (stored && ownResult(stored)) { const { shown: _shown, ...rest } = stored; void _shown; lastResult = rest; }

  // Detect helper-launched updates once at startup. Require swapped or launched and a target build and release matching build.json.
  const startJob = workDir ? readJob(workDir) : null;
  const startupJobId = startJob && updateBoot[Number(startJob.stage === 'swapped') * 16 +
    Number(startJob.stage === 'launched') * 8 + Number(startJob.toBuild === build.build) * 4 +
    Number(typeof build.release === 'number') * 2 + Number(startJob.toRelease === build.release)] === '1' ? startJob.jobId : undefined;

  // Track deferred manual or automatic checks and the blocking lock owner. Retry on result ticks and consume when a server request starts.
  let deferredManual = false;
  let deferredAuto = false;
  let waiting: 'install' | 'other' | undefined;
  // Watch the work directory nonrecursively only while waiting. Helpers and other instances remove lock and write result.json or job.json on completion.
  // Treat directory events as unlock signals and debounce retries for 300 ms. On watcher failure close it and rely on the 15-second tick.
  let waitWatcher: FSWatcher | undefined;
  let waitTimer: NodeJS.Timeout | undefined;
  let ticking = false;
  // Replay an unlock event missed during ticking once afterward if still waiting.
  let waitPending = false;
  const closeWaitWatch = (): void => {
    waitPending = false;
    clearTimeout(waitTimer);
    waitTimer = undefined;
    const watcher = waitWatcher;
    waitWatcher = undefined;
    try { watcher?.close(); } catch { /* Already closed. */ }
  };
  const retryDeferred = async (): Promise<void> => {
    if (disposed) return;
    if (ticking) { waitPending = true; return; }
    ticking = true;
    try {
      const retry = updateRetry[Number(deferredManual) * 4 + Number(deferredAuto) * 2 + Number(disposed)];
      if (retry !== '0') await check(retry === '2');
    } catch (error) {
      options.log(`갱신 잠금 풀림 재시도 실패 · ${failure(error)}`);
    } finally {
      ticking = false;
      if (waitPending && waiting) { waitPending = false; onWaitEvent(); }
    }
  };
  const onWaitEvent = (): void => {
    if (waitTimer || disposed) return;
    waitTimer = setTimeout(() => { waitTimer = undefined; void retryDeferred(); }, 300);
    waitTimer.unref();
  };
  // Watch the results directory only during startup observation to announce confirmation immediately after result.json appears. Keep a 15-second polling fallback.
  let resultWatcher: FSWatcher | undefined;
  let resultEventTimer: NodeJS.Timeout | undefined;
  const closeResultWatch = (): void => {
    clearTimeout(resultEventTimer);
    resultEventTimer = undefined;
    const watcher = resultWatcher;
    resultWatcher = undefined;
    try { watcher?.close(); } catch { /* Already closed. */ }
  };
  const onResultEvent = (): void => {
    if (resultEventTimer || disposed) return;
    resultEventTimer = setTimeout(() => {
      resultEventTimer = undefined;
      void (async () => {
        try {
          if (!disposed && await refreshResult()) emit();
        } catch (error) {
          options.log(`갱신 결과 폴더 감시 읽기 실패 · ${failure(error)}`);
        }
        if (disposed || lastResult?.jobId === startupJobId) closeResultWatch();
      })();
    }, 300);
    resultEventTimer.unref();
  };
  const openResultWatch = (): void => {
    const dir = resultDir();
    if (resultWatcher || !startupJobId || lastResult?.jobId === startupJobId || !dir || disposed) return;
    try {
      const watcher = watch(dir, { persistent: false });
      watcher.unref();
      watcher.on('change', onResultEvent);
      watcher.on('error', closeResultWatch);
      resultWatcher = watcher;
    } catch (error) {
      options.log(`갱신 결과 폴더 감시 시작 실패 · ${failure(error)}`);
      closeResultWatch();
    }
  };
  // Update waiting only here and start or close the watcher accordingly.
  const setWaiting = (next: 'install' | 'other' | undefined): void => {
    waiting = next;
    if (!next || disposed) { closeWaitWatch(); return; }
    if (waitWatcher || !workDir) return;
    try {
      const watcher = watch(workDir, { persistent: false });
      watcher.unref();
      watcher.on('change', onWaitEvent);
      watcher.on('error', closeWaitWatch);
      waitWatcher = watcher;
    } catch (error) {
      options.log(`갱신 작업 폴더 감시 시작 실패 · ${failure(error)}`);
      closeWaitWatch();
    }
  };

  // Asynchronously reread new or modified result.json only when mtime changes. Report changes on watcher ticks and automatic checks.
  const refreshResult = async (): Promise<boolean> => {
    const dir = resultDir();
    if (!dir) return false;
    const mtime = await resultMtimeAsync(dir);
    if (mtime === resultSeen) return false;
    resultSeen = mtime;
    const next = await readResultAsync(dir);
    if (!next || !ownResult(next)) return false;
    const { shown: _shown, ...rest } = next; void _shown;
    if (lastResult && lastResult.jobId === rest.jobId && lastResult.outcome === rest.outcome && lastResult.at === rest.at && lastResult.reason === rest.reason
      && JSON.stringify(lastResult.why) === JSON.stringify(rest.why)) return false;
    lastResult = rest;
    // Update shortcut icons once after confirming the build installed for this launch. Leave old icons on rollback.
    if (platform === 'win32' && updateStartup[Number(!!startupJobId) * 4 + Number(rest.jobId === startupJobId) * 2 +
      Number(rest.outcome === 'updated')] === '2') void refreshWindowsIcons(options.execPath, options.dataDir);
    return true;
  };

  const canApply = (link: boolean): boolean => updateApply[Number(!!signingError) * 64 + Number(platform === 'darwin') * 32 +
    Number(!!disabledReason) * 16 + Number(platform === 'win32' && (key === 'win32-x64' || key === 'win32-arm64')) * 8 +
    Number(publisher !== undefined) * 4 + Number(platform === 'linux' && !!appKey) * 2 +
    Number(link)] === '1';

  const status = (): UpdateStatus => {
    // Progress notifications read only memory. Watcher ticks handle result file I/O.
    const link = linkReason();
    const savedFile = link ? savedPath() : undefined;
    const startup = updateStartup[Number(!!startupJobId) * 4 + Number(lastResult?.jobId === startupJobId) * 2 + Number(lastResult?.outcome === 'updated')];
    return {
      phase,
      ...(disabledReason ? { disabledReason: disabledReason(), ...(disabledWire ? { disabledReasonI18n: disabledWire } : {}) } : {}),
      autoCheck,
      canApply: canApply(!!link),
      current: { build: build.build, release: typeof build.release === 'number' ? build.release : null },
      ...(options.currentNotes ? { currentNotes: options.currentNotes } : {}),
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      ...(lastError ? { lastError } : signingError ? { lastError: signingError() } : {}),
      ...(failed ? { failed } : {}),
      ...(info && asset && (updatePhase[phase] & 16) ? {
        available: { release: info.release, build: asset.build, version: info.version, publishedAt: info.publishedAt, notes: info.notes,
          size: asset.size, storeChanges: info.storeVersion > options.storeVersion,
          ...(info.changes ? { changes: info.changes } : {}),
          ...(link ? { downloadUrl: asset.url, linkReason: link, ...(savedFile ? { savedPath: savedFile } : {}) } : {}) },
      } : {}),
      ...(progress && (updatePhase[phase] & 8) ? { progress } : {}),
      ...(lastResult ? { lastResult } : {}),
      ...(startup === '0' ? {} : { startupUpdate: startup === '2' ? 'confirmed' as const : 'observing' as const }),
      ...(waiting ? { waiting } : {}),
    };
  };

  const emit = (): void => { if (!disposed) options.onStatus(status()); };
  const setPhase = (next: Phase): void => { phase = next; emit(); };

  // macOS replacement requires the current app's Developer ID signature. Read signing details once.
  if (!disabledReason && platform === 'darwin') {
    void currentSigning(installPath).then((value) => {
      signing = value;
      if (!value.developerId) signingError = () => t('desktopSystem.update.signNotDeveloperId');
      emit();
    }).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      signingError = () => t('desktopSystem.update.signReadFailed', { error: detail });
      emit();
    });
  }

  // Share the publisher lookup between post-paint initialization and earlier manual checks or verification.
  let publisherTimer: NodeJS.Timeout | undefined;
  let publisherReady: Promise<void> | undefined;
  const publisherAction = (scheduled: boolean): string => updatePublisher[Number(platform === 'win32') * 32 +
    Number(!!disabledReason) * 16 + Number(disposed) * 8 + Number(scheduled) * 4 +
    Number(!!publisherReady) * 2 + Number(!!publisherTimer)];
  const readPublisher = (): Promise<void> | undefined => {
    if (publisherAction(false) !== '1') return;
    clearTimeout(publisherTimer);
    publisherReady ??= windowsPublisher(options.execPath).then(value => { publisher = value; emit(); }).catch(error => {
      const detail = error instanceof Error ? error.message : String(error);
      signingError = () => t('desktopSystem.update.signReadFailed', { error: detail });
      emit();
    });
    return publisherReady;
  };

  // Block competing operations during lock acquisition. Call takeLock only with workDir.
  let locking = false;
  const takeLock = async (probe = true): Promise<{ release(): void } | null> => {
    locking = true;
    try { return await acquireLock(workDir as string, { probe }); } finally { locking = false; }
  };
  /** Track pending check or download locks. Set cancelled to prevent starting after acquisition. Apply lock waits cannot be canceled. */
  let lockWait: { cancelled: boolean } | null = null;

  const removeStaging = (current: UpdateJob | null): void => {
    if (!current) return;
    realFs.rmSync(current.stagingDir, { recursive: true, force: true });
    rmSync(current.zipPath, { force: true });
  };

  // At startup acquire the lock before deleting only this installation's job.json staging directory and downloads in this work directory.
  // Preserve sibling .lair-update-* directories, active installation files and .lair-previous.
  // Skip process start time lookups to keep Windows PowerShell off the startup path.
  const sweep = async (): Promise<void> => {
    if (!workDir) return;
    let lock: { release(): void } | null = null;
    try {
      lock = await takeLock(false);
      if (!lock) return;
      const keep = readJob(workDir);
      const active = Boolean(keep && ACTIVE_STAGES.includes(keep.stage));
      const keepId = keep && active ? keep.jobId : '';
      // Keep staging for jobs verified within 24 hours because another instance using a different data directory may need it.
      const verifiedAt = keep && keep.stage === 'verified' ? Date.parse(keep.stamps.verified ?? keep.createdAt) : NaN;
      const freshVerified = Number.isFinite(verifiedAt) && Date.now() - verifiedAt < VERIFIED_KEEP_MS;
      // Preserve the staged app if an atomic swap left it as the sole previous build after a failed move.
      // Compare the installed inode with the swap marker regardless of terminal stage. After a reversed swap ending in held, staging contains only the downloaded build.
      const holdsPrevious = Boolean(keep && existsSync(keep.stagedApp) && !existsSync(keep.previousPath) && readMoveSteps(workDir, keep.jobId).has('swap:exchanged') && swapMarkMatches(workDir, keep));
      if (keep?.stagingDir && updateClean[Number(!!active) * 16 + Number(freshVerified) * 8 + Number(holdsPrevious) * 4 +
        Number(dirname(keep.stagingDir) === dirname(installPath)) * 2 + Number(basename(keep.stagingDir).startsWith('.lair-update-'))] === '1') {
        realFs.rmSync(keep.stagingDir, { recursive: true, force: true });
      }
      // Remove unreferenced staging directories marked staged/<job ID> for this installation once 24 hours have passed since verification.
      // Restarting without applying and downloading again overwrites the job record and orphans its staging directory.
      // Retain recent directories for other instances. For jobs handed to a helper (script present), remove only the marker because the helper handles cleanup
      // or preserved the sole previous build after a swap. Follow stagingPaths naming and delete asynchronously because an entire app may be involved.
      const staged = stagedMarkDir(workDir);
      if (existsSync(staged)) for (const id of readdirSync(staged)) {
        const slot = Number(/^[0-9a-f-]{36}$/.test(id)) * 8 + Number(id === keep?.jobId) * 4;
        if (updateMark[slot] === '0') continue;
        const mark = join(staged, id);
        const helper = (['ps1', 'cjs', 'zsh'] as const).some(ext => existsSync(join(workDir, helperScriptName(id, ext))));
        const fresh = !helper && Date.now() - statSync(mark).mtimeMs < VERIFIED_KEEP_MS;
        const action = updateMark[slot + Number(helper) * 2 + Number(fresh)];
        if (action === '0') continue;
        if (action === '1') { rmSync(mark, { force: true }); continue; }
        await realFs.promises.rm(join(dirname(installPath), `.lair-update-${id}`), { recursive: true, force: true });
        rmSync(mark, { force: true });
      }
      const downloads = join(workDir, 'download');
      // Keep partial downloads for resumption and the active job's completed file.
      if (existsSync(downloads)) for (const name of readdirSync(downloads)) {
        const ext = ['.zip', '.tar.gz', '.AppImage'].find(suffix => name.endsWith(suffix));
        if (ext && name !== `${keepId}${ext}`) rmSync(join(downloads, name), { force: true });
      }
    } catch (error) {
      options.log(`갱신 준비 폴더 정리 실패: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      lock?.release();
    }
  };
  void sweep();

  const failure = (error: unknown): string => error instanceof Error ? error.message : String(error);

  // Classify a held helper claim or live applying helper as install. Otherwise classify the owner as another Lair instance (other).
  const lockOwner = async (): Promise<'install' | 'other'> => {
    try {
      const claim = await claimStateAsync(workDir as string);
      if (updateClaim[Number(claim === 'held') * 4] === '1') return 'install';
      const current = await readJobAsync(workDir as string);
      if (current && ACTIVE_STAGES.includes(current.stage)) {
        const gone = helperStateOf(claim, current) === 'gone';
        if (updateClaim[2 + Number(gone)] === '1') return 'install';
      }
    } catch { /* Default to other when uncertain. */ }
    return 'other';
  };

  // Keep download lock waits active during owner lookup, as for check. Return an owner-specific UI message and action result wire key.
  const lockedDownload = async (): Promise<{ text: string; reason: WireText }> => {
    locking = true;
    try {
      return await lockOwner() === 'install'
        ? { text: t('desktopSystem.update.lockedDownloadFinishing'), reason: wire('wireRemote.app.updateDownloadLockedFinishing') }
        : { text: t('desktopSystem.update.lockedDownload'), reason: wire('wireRemote.app.updateDownloadLocked') };
    } finally { locking = false; }
  };

  // True if the observing helper that launched this instance holds the lock and no downloaded job exists.
  const observedByOwnHelper = async (): Promise<boolean> => {
    if (updateObserver[Number(!!startupJobId) * 4 + Number(!!job) * 2 + Number(lastResult?.jobId === startupJobId)] === '0') return false;
    try {
      const current = await readJobAsync(workDir as string);
      if (!current || current.jobId !== startupJobId) return false;
      return helperStateOf(await claimStateAsync(workDir as string), current) !== 'gone';
    } catch { return false; }
  };

  const check = async (auto = false, outcome?: { ran: boolean; error?: string }): Promise<UpdateStatus> => {
    if (updateAccess[Number(!!workDir) * 16 + Number(!!busy) * 8 + Number(!!applyLock) * 4 +
      Number(!!locking) * 2 + (updatePhase[phase] & 1)] === '0') return status();
    if (!auto) void readPublisher();
    const wait = { cancelled: false };
    lockWait = wait;
    const lock = await takeLock();
    // Include helper identification in lock wait to prevent competing operations and missed cancellations.
    let ownHelper = false;
    if (!lock && !disposed && !wait.cancelled) {
      locking = true;
      try { ownHelper = await observedByOwnHelper(); } finally { locking = false; }
    }
    lockWait = null;
    // Allow an unlocked check only for our own helper. Defer other owners to a watcher tick.
    const action = updateWait[Number(disposed || wait.cancelled) * 32 + Number(!!lock) * 16 + Number(ownHelper) * 8 +
      Number(!!(busy || applyLock || job)) * 4 + Number(auto) * 2 + Number(autoCheck)];
    if (action === '0') { lock?.release(); return status(); }
    if (action !== '1') {
      if (action === '3') deferredAuto = true; else deferredManual = true;
      const owner = await lockOwner();
      if (outcome) outcome.error = t(owner === 'install' ? 'desktopSystem.update.lockedCheckFinishing' : 'desktopSystem.update.lockedCheck');
      if (disposed) return status();
      // Avoid restoring consumed or disabled automatic checks after owner lookup. Preserve deferred manual checks.
      if (auto && !autoCheck) deferredAuto = false;
      if (!deferredManual && !deferredAuto) return status();
      setWaiting(owner);
      emit();
      watchResult();
      return status();
    }
    // Consume both manual and automatic deferred checks when starting the server request.
    deferredManual = false; deferredAuto = false; setWaiting(undefined);
    const controller = new AbortController();
    busy = controller;
    if (outcome) outcome.ran = true;
    const wasReady = !!(updatePhase[phase] & 4);
    failed = undefined;
    if (updateCheck[Number(wasReady) * 2] === '1') { lastError = undefined; setPhase('checking'); }
    // If a user's ready download was discarded as stale, continue downloading the new version after finally.
    let restartDownload = false;
    try {
      const next = await readSignedFeed(feedUrl, controller.signal);
      lastCheckedAt = new Date().toISOString();
      const picked = key ? pickUpdate(next, key, build) : null;
      const choice = updatePick[Number(!!picked) * 8 + Number(wasReady) * 4 +
        Number(job?.toBuild === picked?.build) * 2 + Number(job?.toRelease === next.release)];
      if (choice === '0') {
        // No newer release means previously staged files are stale too.
        removeStaging(job); job = null; info = null; asset = null; lastError = undefined;
        setPhase('idle');
      } else if (choice === '2') {
        info = next; asset = picked; emit();
      } else {
        // Discard previous staging when a newer release appears.
        removeStaging(job); job = null;
        info = next; asset = picked; lastError = undefined;
        setPhase('available');
        restartDownload = choice === '3';
      }
    } catch (error) {
      lastCheckedAt = new Date().toISOString();
      const reason = t('desktopSystem.update.checkFailed', { error: failure(error) });
      options.log(reason);
      if (outcome) outcome.error = reason;
      failed = 'check';
      lastError = reason;
      if (updateCheck[Number(wasReady) * 2 + 1] === '2') setPhase('error');
      else emit();
    } finally {
      busy = null;
      lock?.release();
    }
    if (restartDownload && !disposed) void download().catch((error: unknown) => options.log(`업데이트 받기 실패 · ${failure(error)}`));
    return status();
  };

  // Recheck once after download and return only a strictly higher release so a reverted feed cannot trigger another download.
  // Abort on user signal or APPLY_CHECK_MS. Return null on failure, timeout or no new release to support offline use.
  const newerInFeed = async (targetBuild: string, targetRelease: number, signal: AbortSignal): Promise<{ info: UpdateInfo; asset: UpdateAsset } | null> => {
    if (!key || signal.aborted) return null;
    const limit = new AbortController();
    const onAbort = (): void => limit.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(onAbort, APPLY_CHECK_MS);
    try {
      const next = await readSignedFeed(feedUrl, limit.signal);
      const picked = pickUpdate(next, key, build);
      if (updateNewer[Number(!!picked) * 2 + Number(next.release > targetRelease)] === '0') return null;
      return { info: next, asset: picked! };
    } catch (error) {
      options.log(`받은 뒤 피드 다시 읽기 실패 · ${failure(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };

  // Select the next action once after file commit and cleanup for both link and install modes.
  const finishDownload = (newer: Awaited<ReturnType<typeof newerInFeed>>, count: number, stopped: boolean, link: boolean): boolean => {
    const outcome = requireAssets().downloadOutcome(false, stopped, !!newer, count, link);
    if (outcome === 4) throw new Error('cancelled');
    if (outcome & 8) saved = null;
    const action = outcome & 7;
    if (newer) {
      info = newer.info;
      asset = newer.asset;
      lastCheckedAt = new Date().toISOString();
      if (action === 2) {
        options.log(`받는 동안 더 새 버전(release ${info.release})이 나와 이어 받음`);
        phase = 'available';
        return true;
      }
      options.log(`받는 동안 더 새 버전(release ${info.release})이 나왔으나 ${stopped ? '멈춰서' : '이어 받기 상한이라'} 받기를 끝냄`);
    }
    setPhase(action === 3 ? 'ready' : 'available');
    return false;
  };
  const failDownload = (error: unknown, stopped: boolean): void => {
    progress = undefined;
    if (requireAssets().downloadOutcome(true, stopped, false, 0, false) === 1) { setPhase('available'); return; }
    lastError = t('desktopSystem.update.downloadFailed', { error: failure(error) });
    options.log(lastError);
    failed = 'download';
    setPhase('error');
  };

  // Use the final URL path component for link downloads, falling back to a version-based name.
  const linkFileName = (url: string, fallback: string): string => {
    let name = '';
    try { name = basename(decodeURIComponent(new URL(url).pathname)); } catch { /* Use the default name below. */ }
    return requireAssets().updateName(!name, name === '.', name === '..', /[\\\0]/.test(name)) ? name : fallback;
  };
  const existingFile = async (path: string, target: UpdateAsset, signal: AbortSignal): Promise<number> => {
    const api = requireAssets();
    try {
      const size = (await stat(path)).size;
      const action = api.linkMatch(size, target.size, false, '', '');
      if (action !== 2) return action;
      return api.linkMatch(size, target.size, true, await sha256File(path, signal), target.sha256);
    } catch { signal.throwIfAborted(); return 0; }
  };
  const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;
  // Create to exclusively. Return 'taken' and leave any existing file intact.
  const claimFile = async (from: string, to: string): Promise<'placed' | 'taken'> => {
    try {
      await link(from, to);
      await rm(from, { force: true }).catch(() => undefined);
      return 'placed';
    } catch (error) {
      const conflict = requireAssets().linkConflict(errorCode(error) ?? '', false);
      if (conflict === 1) return 'taken';
      if (conflict !== 2) throw error;
    }
    try { await copyFile(from, to, constants.COPYFILE_EXCL); } catch (error) {
      if (requireAssets().linkConflict(errorCode(error) ?? '', true) === 1) return 'taken';
      // Remove only the partial file created by this copy.
      await rm(to, { force: true }).catch(() => undefined);
      throw error;
    }
    await rm(from, { force: true }).catch(() => undefined);
    return 'placed';
  };
  // Move to Downloads. Reuse identical files or choose a unique name such as 'name (1).deb' for collisions.
  const placeLinkFile = async (from: string, directory: string, name: string, target: UpdateAsset, signal: AbortSignal): Promise<string> => {
    const api = requireAssets();
    const split = name.length - api.linkExtension(name.toLowerCase(), extname(name).length);
    const stem = name.slice(0, split);
    const ext = name.slice(split);
    for (let next = api.linkCandidate(-1); next.index >= 0; next = api.linkCandidate(next.index)) {
      signal.throwIfAborted();
      const path = join(directory, stem + next.suffix + ext);
      if (await claimFile(from, path) === 'placed') return path;
      if (await existingFile(path, target, signal) === 1) {
        await rm(from, { force: true });
        return path;
      }
    }
    throw new Error(`EEXIST ${join(directory, name)}`);
  };

  // Check size and SHA-256 and save the original filename in Downloads. Skip unpacking, package verification and job records for manual installation.
  const downloadLink = async (target: UpdateAsset, targetInfo: UpdateInfo, onStarted?: () => void, followUps = 0, onLocked?: (reason: WireText) => void): Promise<UpdateStatus> => {
    const already = savedPath();
    if (already) {
      // Size alone is not enough: report the saved file again only while its hash still matches. Download again otherwise.
      // Hold busy while hashing so a second request waits it out and cancel or dispose can stop it.
      const reading = new UpdateAbortController();
      busy = reading;
      let same = false;
      try { same = await existingFile(already, target, reading.signal) === 1; } catch { /* Cancelled, handled below. */ } finally { busy = null; }
      if (same || reading.signal.aborted) return status();
      saved = null;
    }
    const downloadsDir = options.downloadsDir;
    if (!downloadsDir) {
      lastError = t('desktopSystem.update.downloadFailed', { error: 'no downloads folder' });
      options.log(lastError);
      failed = 'download';
      setPhase('error');
      return status();
    }
    const wait = { cancelled: false };
    lockWait = wait;
    const lock = await takeLock();
    lockWait = null;
    const action = requireAssets().linkLock(disposed, wait.cancelled, !!lock);
    if (action === 1 || action === 2) { lock?.release(); if (action === 2) emit(); return status(); }
    if (action === 3) {
      const locked = await lockedDownload();
      if (disposed) return status();
      onLocked?.(locked.reason);
      lastError = locked.text; failed = 'download'; setPhase('error'); return status();
    }
    const controller = new UpdateAbortController();
    busy = controller;
    lastError = undefined;
    failed = undefined;
    progress = { received: 0, total: target.size };
    setPhase('downloading');
    onStarted?.();
    let received: string | null = null;
    let followUp = false;
    try {
      received = await downloadAsset({
        asset: target, directory: join(workDir as string, 'download'), jobId: randomUUID(), signal: controller.signal,
        onProgress: (got, total) => {
          progress = { received: got, total };
          if (Date.now() - lastProgressAt > PROGRESS_MS) { lastProgressAt = Date.now(); emit(); }
        },
        onVerifying: () => setPhase('verifying'),
      });
      await mkdir(downloadsDir, { recursive: true });
      const name = linkFileName(target.url, `lair-${targetInfo.release}.${packageKind ?? 'tar.gz'}`);
      const path = await placeLinkFile(received, downloadsDir, name, target, controller.signal);
      received = null;
      saved = { release: targetInfo.release, build: target.build, path };
      options.log(`링크 모드 받기 끝 · ${path}`);
      progress = undefined;
      // Check for a newer release during file placement. On cancellation the catch below restores download availability.
      const newer = await newerInFeed(target.build, targetInfo.release, controller.signal);
      followUp = finishDownload(newer, followUps, controller.signal.aborted, true);
    } catch (error) {
      if (received) await rm(received, { force: true }).catch((cleanup: unknown) => options.log(`받은 파일 정리 실패: ${failure(cleanup)}`));
      failDownload(error, controller.signal.aborted);
    } finally {
      busy = null;
      lock!.release();
    }
    if (followUp && !disposed) return download(undefined, followUps + 1);
    return status();
  };

  const download = async (onStarted?: () => void, followUps = 0, onLocked?: (reason: WireText) => void): Promise<UpdateStatus> => {
    if (!workDir || busy || applyLock || locking || !info || !asset || !key) return status();
    if (!(updatePhase[phase] & 2)) return status();
    // Link mode for system packages or incompatible chrome-sandbox builds only saves files in Downloads.
    const route = updateReceive[Number(!!linkReason()) * 8 + Number(!!appKey) * 4 +
      Number(platform === 'darwin') * 2 + Number(!signingError && !!signing)];
    if (route === '1') return downloadLink(asset, info, onStarted, followUps, onLocked);
    if (route === '0') return status();
    if (route === '2') {
      lastError = signingError?.() ?? t('desktopSystem.update.signReading');
      failed = 'download';
      setPhase('error');
      return status();
    }
    const wait = { cancelled: false };
    lockWait = wait;
    const lock = await takeLock();
    lockWait = null;
    if (disposed || wait.cancelled) { lock?.release(); if (!disposed) emit(); return status(); }
    if (!lock) {
      const locked = await lockedDownload();
      if (disposed) return status();
      onLocked?.(locked.reason);
      lastError = locked.text; failed = 'download'; setPhase('error'); return status();
    }
    // Clear stale apply records from finished helpers before download so blockers surface before fetching the ZIP.
    let blocked: string | null = null;
    try { blocked = settleStaleJob(workDir); } catch (error) { blocked = t('desktopSystem.update.staleCheckFailed', { error: failure(error) }); }
    if (blocked) { lock.release(); lastError = blocked; failed = 'download'; setPhase('error'); return status(); }
    const controller = new UpdateAbortController();
    busy = controller;
    const jobId = randomUUID();
    const paths = stagingPaths(installPath, jobId, platform);
    // Mark this installation's staging directory in the work directory so startup cleanup can find it after job records change.
    const stagedMark = join(stagedMarkDir(workDir), jobId);
    try { mkdirSync(stagedMarkDir(workDir), { recursive: true }); writeFileSync(stagedMark, ''); } catch (error) { options.log(`갱신 준비 폴더 표시 실패: ${failure(error)}`); }
    const target = asset;
    const targetInfo = info;
    let draft: UpdateJob | null = null;
    let followUp = false;
    lastError = undefined;
    failed = undefined;
    progress = { received: 0, total: target.size };
    setPhase('downloading');
    onStarted?.();
    try {
      const zipPath = await downloadAsset({
        asset: target, directory: join(workDir, 'download'), jobId, signal: controller.signal,
        onProgress: (received, total) => {
          progress = { received, total };
          if (Date.now() - lastProgressAt > PROGRESS_MS) { lastProgressAt = Date.now(); emit(); }
        },
        onVerifying: () => setPhase('verifying'),
      });
      draft = {
        jobId, stage: 'downloaded', platform: appKey!, installPath,
        fromBuild: build.build, fromRelease: build.release as number, toBuild: target.build, toRelease: targetInfo.release,
        zipPath, stagingDir: paths.stagingDir, stagedApp: '', previousPath: paths.previousPath, failedPath: paths.failedPath,
        manifestSha256: '', dataDir,
        launch: { kind: 'open', args: [] }, remoteWasOn: false,
        waitExitSeconds: WAIT_EXIT, healthTimeoutSeconds: HEALTH_TIMEOUT, observeSeconds: OBSERVE,
        stamps: { downloaded: new Date().toISOString() }, createdAt: new Date().toISOString(),
        logPath: join(workDir, 'logs', `helper-${jobId}.log`),
      };
      writeJob(workDir, draft);
      if ((phase as Phase) !== 'verifying') setPhase('verifying');
      let stagedApp: string;
      let result: VerifyResult;
      if (appImage) {
        await mkdir(paths.stagingDir, { mode: 0o700 });
        stagedApp = join(paths.stagingDir, basename(installPath));
        // The image and XDG state directory can be on different filesystems.
        if (await claimFile(zipPath, stagedApp) === 'taken') throw new Error(`EEXIST ${stagedApp}`);
        result = await verifyAppImage(stagedApp, target);
      } else {
        await unpackZip({ zipPath, stagingDir: paths.stagingDir, platform, signal: controller.signal });
        const bundle = locateBundle(paths.stagingDir, platform, target);
        stagedApp = bundle.stagedApp;
        await readPublisher();
        result = await verifyStaged({
          platform, stagedApp, manifestPath: bundle.manifestPath, asset: target, info: targetInfo,
          ...(signing ? { current: signing } : {}),
          ...(platform === 'win32' ? { windowsExecutable: basename(options.execPath), windowsCurrentPublisher: publisher } : {}),
          ...(platform === 'linux' ? { linux: { executable: basename(options.execPath), installPath } } : {}),
          signal: controller.signal,
        });
      }
      controller.signal.throwIfAborted();
      // Use CFBundleExecutable from Info.plist on macOS and the running executable name elsewhere.
      const fromExecutable = platform === 'darwin' ? (signing?.executable || undefined) : basename(options.execPath);
      const sandbox = updateRestore[Number(result.linuxSandbox === 'carry') * 2 + Number(result.linuxSandbox === 'mismatch')];
      if (sandbox === '2') {
        // If the current setuid chrome-sandbox cannot carry over, remove staging and offer only a download link for this build.
        realFs.rmSync(paths.stagingDir, { recursive: true, force: true });
        rmSync(zipPath, { force: true });
        try { writeJob(workDir, { ...draft, stage: 'failed', stamps: { ...draft.stamps, failed: new Date().toISOString() } }); } catch { /* Ignore record failure. */ }
        sandboxBlocked = { release: targetInfo.release, build: target.build };
        job = null;
        progress = undefined;
        setPhase('available');
        return status();
      }
      job = {
        ...draft, stage: 'verified', stagedApp, manifestSha256: result.manifestSha256,
        ...(result.team !== undefined ? { team: result.team } : {}),
        ...(result.bundleId !== undefined ? { bundleId: result.bundleId } : {}),
        ...(fromExecutable !== undefined ? { fromExecutable } : {}),
        ...(result.executable !== undefined ? { toExecutable: result.executable } : {}),
        ...(result.windowsPublisher !== undefined ? { windowsPublisher: result.windowsPublisher } : {}),
        ...(sandbox === '1' ? { carrySandbox: true } : {}),
        stamps: { ...draft.stamps, verified: new Date().toISOString() },
      };
      // Start the 24-hour retention period at verification completion, matching startup cleanup. Treat marker write failure as download failure.
      writeFileSync(stagedMark, '');
      writeJob(workDir, job);
      progress = undefined;
      // Check for newer releases published during download. On cancellation the catch below cleans up and restores download availability.
      const newer = await newerInFeed(target.build, targetInfo.release, controller.signal);
      if (controller.signal.aborted) throw new Error('cancelled');
      if (newer) {
        // Clean up as on failure. Below the limit continue directly to the newer download without showing ready. At the limit notify and stop.
        try { await realFs.promises.rm(paths.stagingDir, { recursive: true, force: true }); } catch (cleanup) { options.log(`갱신 준비 폴더 정리 실패: ${failure(cleanup)}`); }
        try { rmSync(zipPath, { force: true }); } catch (cleanup) { options.log(`받은 ZIP 정리 실패: ${failure(cleanup)}`); }
        try { writeJob(workDir, { ...draft, stage: 'failed', stamps: { ...draft.stamps, failed: new Date().toISOString() } }); } catch { /* Ignore record failure. */ }
        try { rmSync(stagedMark, { force: true }); } catch { /* Ignore marker cleanup failure. */ }
        job = null;
      }
      followUp = finishDownload(newer, followUps, controller.signal.aborted, false);
    } catch (error) {
      // Preserve earlier failures if cancellation arrives during cleanup.
      const stopped = controller.signal.aborted;
      // Signal cancellation to verification first. Keep the lock and staging until active reads close.
      await controller.drain();
      // Preserve the original failure and phase if cleanup fails.
      try { await realFs.promises.rm(paths.stagingDir, { recursive: true, force: true }); } catch (cleanup) { options.log(`갱신 준비 폴더 정리 실패: ${failure(cleanup)}`); }
      if (draft) {
        try { rmSync(draft.zipPath, { force: true }); } catch (cleanup) { options.log(`받은 ZIP 정리 실패: ${failure(cleanup)}`); }
        try { writeJob(workDir, { ...draft, stage: 'failed', stamps: { ...draft.stamps, failed: new Date().toISOString() } }); } catch { /* Ignore record failure. */ }
      }
      job = null;
      failDownload(error, stopped);
    } finally {
      busy = null;
      lock.release();
    }
    if (followUp && !disposed) return download(undefined, followUps + 1);
    return status();
  };

  const checkNow = async (): Promise<{ ran: boolean; error?: string; status: UpdateStatus }> => {
    const outcome: { ran: boolean; error?: string } = { ran: false };
    const after = await check(false, outcome);
    return { ...outcome, status: after };
  };

  const startDownload = (): Promise<{ started: boolean; reason?: string; status: UpdateStatus }> => new Promise((resolve, reject) => {
    let started = false;
    let lockedReason: WireText | undefined;
    // Return a key during active operations or lock waits because download may return immediately with stale localized error text.
    if (busy || applyLock || locking) { reject(new WireError(wire('wireRemote.app.updateDownloadBusy'), '받기를 시작하지 못했습니다. 진행 중이거나 받을 수 없는 상태입니다')); return; }
    download(() => { started = true; resolve({ started: true, status: status() }); }, 0, reason => { lockedReason = reason; }).then((after) => {
      const path = after.available?.savedPath;
      const outcome = updateOutcome[Number(started) * 8 + Number(!!lockedReason) * 4 +
        Number(after.lastError !== undefined) * 2 + Number(!!path)];
      if (outcome === '0') return;
      // Throw a keyed lock error for localization instead of reusing lastError from the UI.
      if (outcome === '1') { reject(new WireError(lockedReason!)); return; }
      if (outcome === '2') { resolve({ started: false, reason: after.lastError, status: after }); return; }
      // Throw keyed errors for predefined failures so app action results use the conversation language.
      reject(outcome === '3'
        ? new WireError(wire('wireRemote.app.updateDownloadSaved', { path: path! }), `받기를 시작하지 못했습니다. 이미 받아 둔 파일이 있습니다: ${path}`)
        : new WireError(wire('wireRemote.app.updateDownloadBusy'), '받기를 시작하지 못했습니다. 진행 중이거나 받을 수 없는 상태입니다'));
    }, (error: unknown) => {
      if (started) options.log(`업데이트 받기 실패 · ${failure(error)}`);
      else resolve({ started: false, reason: failure(error), status: status() });
    });
  });

  const cancel = (): boolean => {
    // Cancel deferred manual and automatic checks even if a watcher retry is waiting for the lock, preventing another retry next tick.
    // Preserve automatic check preferences and the next scheduled check.
    const plan = requireAssets().updateCancel(deferredManual, deferredAuto, !!busy, !!lockWait);
    if (plan & 4) { deferredManual = false; deferredAuto = false; setWaiting(undefined); }
    if (plan & 1) busy!.abort();
    if (plan & 2) lockWait!.cancelled = true;
    if (plan & 4) emit();
    return plan !== 0;
  };

  // Use check(true) before applying to avoid leaving a manual wait indicator if the lock is unavailable.
  // For stale staging, check clears files, sets available and starts a new download. Return false then, or true if ready survives a match, failure or timeout.
  const latestBeforeApply = async (): Promise<boolean> => {
    if (!(updatePhase[phase] & 4) || !job) return true;
    // On timeout cancel the active check or skip the feed request after lock acquisition.
    const timer = setTimeout(cancel, APPLY_CHECK_MS);
    try { await check(true); } finally { clearTimeout(timer); }
    // check already starts a replacement download when discarding stale ready files. A duplicate call would report a lock error.
    return !(updatePhase[phase] & 32);
  };

  const beginApply = async (jobId: string): Promise<boolean> => {
    const allowed = (blocked: boolean): boolean => updateLock[Number(!!(updatePhase[phase] & 4)) * 8 +
      Number(!!job && job.jobId === jobId) * 4 + Number(!!(applyLock || busy)) * 2 + Number(blocked)] === '1';
    if (!workDir || !allowed(locking)) return false;
    const lock = await takeLock();
    if (!lock) return false;
    // State may have changed while waiting.
    if (!allowed(disposed)) { lock.release(); return false; }
    applyLock = lock;
    return true;
  };
  const endApply = (): void => {
    applyLock?.release();
    applyLock = null;
  };

  // Every 15 seconds for 10 minutes after startup, check for result.json and retry deferred locks even with automatic checks disabled.
  // Extend polling beyond 10 minutes while deferred checks remain.
  let resultTimer: NodeJS.Timeout | undefined;
  const watchTick = async (until: number): Promise<void> => {
    if (ticking || disposed) return;
    ticking = true;
    try {
      if (await refreshResult()) emit();
      // When automatic checks are disabled, drop only deferred automatic checks and keep manual ones.
      if (deferredAuto && !autoCheck) { deferredAuto = false; if (!deferredManual) { setWaiting(undefined); emit(); } }
      const retry = updateRetry[Number(deferredManual) * 4 + Number(deferredAuto) * 2 + Number(disposed)];
      if (retry !== '0') await check(retry === '2');
    } catch (error) {
      options.log(`갱신 결과 감시 실패 · ${failure(error)}`);
    } finally {
      ticking = false;
      if (waitPending && waiting) { waitPending = false; onWaitEvent(); }
    }
    // Allow one extra 10-minute window for trials because the 600-second health wait plus observation may exceed 10 minutes. Stop even if the helper dies without results.
    const observing = Boolean(startupJobId && lastResult?.jobId !== startupJobId) && Date.now() < until + RESULT_POLL_WINDOW_MS;
    // Close the results watcher after confirmation or observation expiry, including helper failure without a result.
    if (!observing) closeResultWatch();
    if (!deferredManual && !deferredAuto && !observing && Date.now() > until) { clearInterval(resultTimer); resultTimer = undefined; }
  };
  const watchResult = (): void => {
    if (!resultDir() || resultTimer || disposed) return;
    const until = Date.now() + RESULT_POLL_WINDOW_MS;
    resultTimer = setInterval(() => { void watchTick(until); }, RESULT_POLL_MS);
    resultTimer.unref();
    openResultWatch();
  };

  const autoTick = async (): Promise<void> => {
    try { if (await refreshResult()) emit(); } catch { /* Retry read failures on the next tick. */ }
    await check(true);
  };

  const scheduleAuto = (): void => {
    clearTimeout(firstTimer);
    clearInterval(repeatTimer);
    watchResult();
    if (!autoCheck || disabledReason || disposed) return;
    firstTimer = setTimeout(() => { void autoTick(); }, FIRST_CHECK_MS);
    repeatTimer = setInterval(() => { void autoTick(); }, CHECK_EVERY_MS);
    firstTimer.unref();
    repeatTimer.unref();
  };

  return {
    status,
    start: scheduleAuto,
    schedulePublisherCheck(): void {
      if (publisherAction(true) !== '2') return;
      // Allow time to fetch and render the list and body immediately after backend startup.
      publisherTimer = setTimeout(readPublisher, 1000);
      publisherTimer.unref();
    },
    check: () => check(),
    download: () => download(),
    checkNow,
    startDownload,
    cancel,
    async setAutoCheck(on: boolean): Promise<UpdateStatus & { saved: boolean }> {
      let saved = true;
      try {
        // Write data directory files via temporary files and rename.
        const temp = `${settingsPath}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify({ autoCheck: on }), { mode: 0o600 });
        renameSync(temp, settingsPath);
      } catch (error) {
        saved = false;
        options.log(`자동 확인 설정을 저장하지 못했어: ${failure(error)}`);
      }
      // Update memory and scheduling only after persistence succeeds so returned state stays accurate.
      if (saved) {
        autoCheck = on;
        // Disabling automatic checks cancels only deferred automatic checks. Keep manual ones.
        if (!on) { deferredAuto = false; if (!deferredManual) setWaiting(undefined); }
        scheduleAuto();
      }
      emit();
      return { ...status(), saved };
    },
    readyJob: () => (updatePhase[phase] & 4 ? job : null),
    latestBeforeApply,
    beginApply,
    endApply,
    workDir: () => workDir,
    resultDir,
    dispose(): void {
      disposed = true;
      deferredManual = false; deferredAuto = false; setWaiting(undefined);
      closeResultWatch();
      clearTimeout(publisherTimer);
      clearTimeout(firstTimer);
      clearInterval(repeatTimer);
      clearInterval(resultTimer);
      resultTimer = undefined;
      busy?.abort();
      // Release only locks still owned by this process because the helper may have inherited the apply lock.
      applyLock?.release();
      applyLock = null;
    },
  };
}
