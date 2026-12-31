// Manage single-instance locking, command-line arguments, takeover and second-instance events.
// Determine launch intent before resolving storage or locking and queue lair:// links here.
// The decisions and file work are in native/processes/desktop_life.pruv.
import { app, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { logLine } from '../backend/app-log';
import { processes } from '../backend/process-native';
import { lifeError, type LifeNative } from '../backend/process-native-life';
import { parseLairLink, LAIR_LINK_MAX_CHARS } from '../logic/lair-link';
import { CLI_DATA_DATABASE_FILE, CLI_DATA_DIR_ENV, CLI_DATA_DIR_FLAG, CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME, CLI_LINK_FLAG, CLI_LINK_REGISTER_ARGS, CLI_START_FLAG } from '../shared/cli-door';
import { ENGINE_IDS } from '../shared/contracts';
import { resolveUiLanguage, setUiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { ownedMessageBox } from './message-box';
import { appExecutable } from './app-executable';
import { canonicalPath } from './instance-record';
import { preferredSystemLanguages } from './ui-language-file';
import { waitForQuit, writeQuitOutcome } from './quit-wait';

const life = (): LifeNative => processes() as unknown as LifeNative;

/** Determine launch intent before resolving the data directory and requesting a lock. */
export type LaunchPurpose = 'link' | 'cli-start' | 'quit' | 'backup' | 'normal';

export interface Launch {
  purpose: LaunchPurpose;
  /** Link text for link launches. Missing or empty links yield null and normal intent. */
  link: string | null;
  quit: boolean;
  backup: string | undefined;
  dataArgument: string | undefined;
  explicitRoot: string | undefined;
}

/**
 * Use the default data directory if the first argument after '--' following --lair-link is a link. Otherwise use the directory specified before the marker for normal startup.
 * Ignore quit, backup and work root arguments in both cases.
 * Accept both '--data-dir=path' and '--data-dir path' like the lair CLI. A missing value or another flag gives '' so resolveDataDirectory reports the error and exits.
 * Ignoring the spaced form can cause collisions with the installed app's default lock, and repeated test launches at 0.5-second intervals can then
 * trigger takeover requests that shut down the installed app.
 */
export function classifyLaunch(argv: string[]): Launch {
  const found = life().lifeClassifyLaunch(argv, CLI_LINK_FLAG, CLI_DATA_DIR_FLAG, CLI_START_FLAG);
  return {
    purpose: found.purpose as LaunchPurpose, link: found.hasLink ? found.link : null, quit: found.quit,
    backup: found.hasBackup ? found.backup : undefined, dataArgument: found.hasData ? found.data : undefined,
    explicitRoot: found.hasRoot ? found.root : undefined,
  };
}

/** Appending restart arguments after an empty --lair-link -- treats them as a link and ignores the explicit data directory. */
export function withLaunchFlags(args: string[], ...flags: string[]): string[] {
  return life().lifeWithLaunchFlags(args, flags, CLI_LINK_FLAG);
}

/** Remove a flag and its value in either spaced or equals form so update restarts add the data directory only once. */
export function withoutValueFlag(args: string[], flag: string): string[] {
  return life().lifeWithoutValueFlag(args, flag);
}

export const launch = classifyLaunch(process.argv);
export const quitRequested = launch.quit;
// --backup-records-to=path creates a backup in that directory without prompting. An existing instance handles it for update scripts.
export const backupArgument = launch.backup;

/**
 * Before app readiness, Windows dialog.showErrorBox fixes the title to 'Error' and renders the supplied title as bold body text
 * (Electron 44 ShowErrorBox in shell/browser/ui/message_box_win.cc). Only the JS checkAppInitialized guard in lib/browser/api/dialog.ts
 * blocks showMessageBoxSync before readiness. Call the internal TaskDialogIndirect binding directly for a localized title.
 * Fall back to showErrorBox if the binding is missing or incompatible. Use showErrorBox on macOS and Linux.
 */
function showErrorBeforeReady(title: string, content: string): void {
  if (process.platform === 'win32') {
    try {
      const binding = (process as unknown as { _linkedBinding(name: string): { showMessageBoxSync(settings: object): number } })._linkedBinding('electron_browser_dialog');
      // messageBoxType 3 means error. Empty detail puts message in regular body text.
      binding.showMessageBoxSync({ messageBoxType: 3, buttons: [], defaultId: -1, cancelId: 0, noLink: false, title, message: content, detail: '', checkboxLabel: '', checkboxChecked: false });
      return;
    } catch { /* Fall back to the default dialog below. */ }
  }
  dialog.showErrorBox(title, content);
}

/**
 * Use --data-dir=path for separate data such as a records backup. Show an error and exit for empty values or paths pointing to files or other nondirectories.
 * For normal and cli-start launches, main.ts creates missing directories. Quit and backup requests report an error and exit if the directory is missing.
 * Without a flag, follow CLI precedence of LAIR_NEXT_DATA_DIR, the old appData directory if it contains lair.sqlite, then the new appData default.
 * Use the old directory in place without moving or linking it.
 * An existing new default directory with loose permissions is tightened to 0700. main.ts creates missing directories with mkdirSync.
 */
export function resolveDataDirectory(plan: Launch): string {
  const given = plan.dataArgument;
  const choice = life().lifeDataDirectory(given !== undefined, given ?? '', plan.purpose, process.env[CLI_DATA_DIR_ENV] ?? '',
    app.getPath('appData'), CLI_LEGACY_DATA_DIR_NAME, CLI_DATA_DATABASE_FILE, CLI_DEFAULT_DATA_DIR_NAME);
  const fault = { call: choice.call, os: choice.os, name: choice.name, path: choice.faultPath };
  if (choice.action === 'failed') throw lifeError(fault);
  if (choice.action === 'unusable') {
    // Before initUiLanguage the default is 'ko'. Use the OS language because the unusable data directory prevents reading saved preferences.
    setUiLanguage(resolveUiLanguage('system', preferredSystemLanguages()));
    showErrorBeforeReady(t('desktop.dataDir.title'), t('desktop.dataDir.detail', { path: given || t('desktop.dataDir.empty') }));
    // Exit before creating directories.
    process.exit(1);
  }
  if (choice.tighten === 1) logLine('main', `새 기본 데이터 폴더의 권한을 0700 으로 맞췄어 · 이전 ${choice.mode.toString(8)}.`);
  if (choice.tighten === 2) logLine('main', `새 기본 데이터 폴더의 권한을 맞추지 못했어 · ${lifeError(fault).message}`);
  return resolve(choice.path);
}

/** Remove only standalone flags without values. Preserve values following '--work-root' and '--data-dir' even if they resemble flags. */
export function withoutStandaloneFlag(args: string[], flag: string): string[] {
  return life().lifeWithoutStandaloneFlag(args, flag, CLI_DATA_DIR_FLAG);
}

/** Detect standalone flags using the same rules. */
export function hasStandaloneFlag(args: string[], flag: string): boolean {
  return life().lifeHasStandaloneFlag(args, flag, CLI_DATA_DIR_FLAG);
}

// ---- Shared lair:// queue for launch arguments, macOS open-url and second-instance ----

/** Queue capacity and maximum link length in characters. */
const LINK_QUEUE_LIMIT = 8;
const pendingLinks: string[] = [];
let linkListener: (() => void) | null = null;

/** Queue one link and wake the consumer that tracks renderer readiness. Drop and log malformed links or overflow. */
export function enqueueLink(raw: unknown): void {
  if (typeof raw !== 'string' || raw.length > LAIR_LINK_MAX_CHARS) { logLine('main', '링크를 버렸어 · 문자열이 아니거나 너무 길어.'); return; }
  const parsed = parseLairLink(raw, ENGINE_IDS);
  if (!parsed.ok) { logLine('main', `링크를 버렸어 · 거절 사유 ${parsed.reason}.`); return; }
  if (pendingLinks.length >= LINK_QUEUE_LIMIT) { logLine('main', `링크를 버렸어 · 대기 ${LINK_QUEUE_LIMIT}개가 가득 찼어.`); return; }
  pendingLinks.push(parsed.normalized);
  linkListener?.();
}

/** Drain and return all queued links. */
export function takePendingLinks(): string[] {
  return pendingLinks.splice(0);
}

/** Set the single link arrival callback and return an unsubscribe function. */
export function onLinkQueued(listener: () => void): () => void {
  linkListener = listener;
  return () => { if (linkListener === listener) linkListener = null; };
}

// Register macOS open-url during will-finish-launching to catch links arriving before app readiness.
if (process.platform === 'darwin') {
  app.on('will-finish-launching', () => {
    app.on('open-url', (event, url) => { event.preventDefault(); enqueueLink(url); });
  });
}

/**
 * On Windows, register a missing link handler automatically only for packaged launches with the default data directory.
 * Skip unpackaged, --data-dir and LAIR_NEXT_DATA_DIR launches to preserve installed registration. macOS and Linux packages register handlers.
 */
export function registerLinkHandlerIfMissing(plan: Launch): void {
  if (!life().lifeLinkRegistrationWanted(process.platform === 'win32', app.isPackaged, plan.purpose, plan.dataArgument !== undefined, Boolean(process.env[CLI_DATA_DIR_ENV]))) return;
  try {
    if (app.getApplicationNameForProtocol('lair://')) return;
    const done = app.setAsDefaultProtocolClient('lair', process.execPath, [...CLI_LINK_REGISTER_ARGS]);
    logLine('main', `lair:// 링크 처리기를 등록했어 · 결과 ${done ? '성공' : '실패'}.`);
  } catch (error) {
    logLine('main', `lair:// 링크 처리기 등록을 못 했어 · ${error instanceof Error ? error.message : String(error)}`);
  }
}

const pauseMs = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));

export interface InstanceDeps {
  dataDirectory: string;
  appBuild: string;
  startInstance: () => void;
  initUiLanguage: () => void;
}

export interface SecondInstanceDeps {
  dataDirectory: string;
  logLine: (source: 'main', line: string) => void;
  createWindow: () => unknown;
  requestQuit: (takeoverReady?: () => boolean, source?: string) => Promise<'quit' | 'cancelled' | 'busy'>;
  appBuild: string;
  quitInFlight: () => Promise<'quit' | 'cancelled' | 'busy'> | null;
  backupRecordsTo: (target: string) => Promise<void>;
}

/** Request the single-instance lock and handle the outcome once at top level. */
export function claimInstance(deps: InstanceDeps): void {
  const { dataDirectory, appBuild, startInstance, initUiLanguage } = deps;
  const folder = canonicalPath(dataDirectory);
  const sender = { execPath: canonicalPath(appExecutable()), build: appBuild, packaged: app.isPackaged, pid: process.pid };
  /** The first lock request already raised the window. Request takeover only for a build newer than the recorded one. */
  async function takeOverInstance(): Promise<void> {
    const previous = life().lifeTakeoverStart(dataDirectory, appBuild, app.isPackaged);
    // Report an error when a development or test launch conflicts with an installed or unknown instance.
    if (previous.action === 'dev-conflict') {
      logLine('main', `다른 Lair 가 이 데이터 폴더(${dataDirectory})를 쓰고 있어 개발 실행을 끝내. 설치 버전에는 종료를 요구하지 않아.`);
      console.error(`Lair: 다른 Lair 가 이 데이터 폴더(${dataDirectory})를 쓰고 있어 개발 실행을 끝내. 시험은 --data-dir 로 다른 폴더를 줘.`);
      app.exit(1);
      return;
    }
    // Older receivers treat even the first prepare request as a quit command. Send only a window activation request to them.
    if (previous.action === 'quit') { app.quit(); return; }
    const takeover = { ...sender, id: randomUUID(), startedAt: Date.now() };
    let requested = false;
    while (!life().lifeTakeoverExpired(takeover.startedAt, Date.now())) {
      await pauseMs(500);
      const step = life().lifeTakeoverTick(dataDirectory, takeover.id, requested, takeover.startedAt, Date.now());
      if (step === 'stop') break;
      if (step === 'exit') {
        app.exit(0);
        return;
      }
      // Lock retry availability alone cannot guarantee window creation. Wait for Electron readiness before committing takeover.
      if (!app.isReady()) continue;
      if (app.requestSingleInstanceLock({ dataDirectory: folder, lairQuit: false, lairBackupTo: null, takeover: { ...takeover, ready: requested } })) {
        startInstance();
        return;
      }
      requested = true;
    }
    if (!app.isReady()) { app.exit(0); return; }
    initUiLanguage();
    const where = t('desktop.boot.previousWithPath', { path: previous.execPath });
    await ownedMessageBox({ type: 'info', message: t('desktop.boot.previousTitle'), detail: where, buttons: [t('desktop.dialog.ok')], noLink: true }).catch(() => undefined);
    app.exit(0);
  }

  // Send an ID with quit requests and wait for the running app to exit before returning a result code.
  const quitId = quitRequested ? randomUUID() : null;
  const claim = life().lifeClaimPlan(process.argv, quitRequested, backupArgument !== undefined, launch.purpose);
  // Reject this combination before locking with exit code 64 because it could skip the quit wait and report success (0).
  if (claim.conflict) {
    console.error('Lair: --lair-quit 와 --backup-records-to 는 함께 쓸 수 없어');
    app.exit(64);
  }
  // Forward only well-formed normalized links. The receiver validates them again.
  const parsedLink = launch.link === null ? null : parseLairLink(launch.link, ENGINE_IDS);
  const lairLink = parsedLink?.ok ? parsedLink.normalized : null;
  // The silent uninstaller adds --lair-quit-no-prompt: quit without dialogs, or stay open.
  const sent = { ...sender, dataDirectory: folder, lairQuit: quitRequested, ...(claim.noPrompt ? { lairQuitNoPrompt: true } : {}), lairBackupTo: backupArgument ?? null, ...(quitId ? { quitId } : {}), ...(lairLink ? { lairLink } : {}) };
  if (!app.requestSingleInstanceLock(sent)) {
    if (claim.refused === 'wait' && quitId) waitForQuit(app, dataDirectory, quitId);
    // Link and CLI launches exit without taking over or shutting down another version.
    else if (claim.refused === 'quit') app.quit();
    else void takeOverInstance();
  } else if (quitRequested) {
    // A quit request must not launch an app when none is running.
    app.releaseSingleInstanceLock();
    app.exit(0);
  } else {
    if (launch.purpose === 'link') enqueueLink(launch.link);
    startInstance();
  }
}

interface InstanceSender {
  execPath?: unknown;
  build?: unknown;
  packaged?: unknown;
  pid?: unknown;
}

interface SecondInstanceData extends InstanceSender {
  dataDirectory?: unknown;
  lairQuit?: unknown;
  lairQuitNoPrompt?: unknown;
  lairBackupTo?: unknown;
  lairLink?: unknown;
  quitId?: unknown;
  takeover?: InstanceSender & { id?: unknown; startedAt?: unknown; ready?: unknown };
}

/** Handle takeover, quit, backup, link and window requests from other instances as the lock owner. */
export function registerSecondInstance(deps: SecondInstanceDeps): void {
  const { dataDirectory, logLine, createWindow, requestQuit, appBuild, quitInFlight, backupRecordsTo } = deps;
  const folder = canonicalPath(dataDirectory);
  const waiting = new Map<string, { pid: number; startedAt: number; build: string; execPath: string; timer: NodeJS.Timeout }>();
  app.once('will-quit', () => {
    for (const request of waiting.values()) clearTimeout(request.timer);
    waiting.clear();
  });
  app.on('second-instance', (_event, argv, directory, additionalData) => {
    const data = additionalData as SecondInstanceData | null;
    const asked = data?.takeover;
    const pending = typeof asked?.id === 'string' ? waiting.get(asked.id) : undefined;
    const plan = classifyLaunch(argv);
    const explicit = plan.dataArgument;
    // In addition to the dedicated userData lock, the decision verifies the directory resolved by the sender including environment variables.
    // Arguments are parsed only for ordinary requests from older versions that omitted the directory. Chromium can reorder argv and
    // separate the value in --data-dir path, so the sender's resolved directory is used exclusively when present.
    const decision = life().lifeSecondInstance(JSON.stringify(data) ?? 'null', folder, appBuild, explicit !== undefined, explicit ?? '',
      explicit ? resolve(directory, explicit) : '', plan.quit, plan.link !== null,
      pending !== undefined, pending?.pid ?? 0, pending?.startedAt ?? 0, pending?.build ?? '', pending?.execPath ?? '', Date.now());
    if (decision.action === 'ignore') return;
    const source = asked ?? data;
    const trace = JSON.stringify({ argv0: argv[0], execPath: source?.execPath, pid: source?.pid, build: source?.build,
      dataDirectory: data?.dataDirectory, dataArgument: explicit, cwd: directory, id: asked?.id });
    if (decision.action === 'mismatch') {
      logLine('main', `데이터 폴더가 달라 다른 실행의 요청을 거절했어 · 현재 ${folder} · 발신 ${trace}`);
      return;
    }
    if (decision.action === 'ready' || decision.action === 'ready-expired') {
      const id = asked!.id as string;
      const request = pending!;
      clearTimeout(request.timer);
      waiting.delete(id);
      if (decision.action === 'ready-expired') {
        writeQuitOutcome(dataDirectory, id, 'cancelled');
        logLine('main', `기한이 지났거나 발신 실행이 사라져 이어받기를 취소했어 · ${trace}`);
        return;
      }
      const stillReady = (): boolean => life().lifeTakeoverStillReady(request.pid, request.startedAt, Date.now());
      logLine('main', `이어받기 준비 신호를 받아 종료 가능 여부를 확인해 · 현재 ${appBuild} · 발신 ${trace}`);
      if (!writeQuitOutcome(dataDirectory, id, 'received')) return;
      void requestQuit(stillReady, 'second-instance').then(result => {
        if (result === 'quit') return;
        writeQuitOutcome(dataDirectory, id, 'cancelled');
        logLine('main', `자동 이어받기를 보류했어 · ${result} · 발신 ${trace}`);
      });
      return;
    }
    if (decision.action === 'reject') {
      // Older versions already raised the window with the first ordinary request. Repeated requests without a prepare signal cannot trigger exit.
      logLine('main', `이어받기 요청을 거절했어 · 현재 ${appBuild} · 발신 ${trace}`);
      createWindow();
      return;
    }
    if (decision.action === 'wait') {
      const id = asked!.id as string;
      const { pid, startedAt, build, execPath } = asked as { pid: number; startedAt: number; build: string; execPath: string };
      logLine('main', `이어받기 준비 신호를 기다려 · 현재 ${appBuild} · 발신 ${trace}`);
      const timer = setTimeout(() => {
        waiting.delete(id);
        logLine('main', `준비 신호가 없어 이어받기를 취소했어 · 발신 ${trace}`);
      }, decision.delay);
      waiting.set(id, { pid, startedAt, build, execPath, timer });
      return;
    }
    logLine('main', `다른 실행의 요청 · ${plan.purpose} · 현재 ${appBuild} · 발신 ${trace}`);
    if (decision.action === 'link') {
      // The link handler brings the window forward for forwarded links.
      enqueueLink(data!.lairLink);
    } else if (decision.action === 'quit-tracked') {
      // Write an acknowledgment first and overwrite it on outcomes other than quit. The requester detects 'quit' by process exit.
      const id = data!.quitId as string;
      const inFlight = quitInFlight();
      writeQuitOutcome(dataDirectory, id, 'received');
      // Without prompts the quit follows the takeover path, which answers cancelled wherever it would have asked.
      const unprompted = decision.unprompted ? () => true : undefined;
      void requestQuit(unprompted, 'second-instance').then(outcome => {
        if (outcome === 'cancelled') writeQuitOutcome(dataDirectory, id, 'cancelled');
        else if (outcome === 'busy' && inFlight) {
          // An earlier confirmation is still open. Choosing to keep working writes cancelled for the same ID. Quit ends the process.
          void inFlight.then(result => { if (result === 'cancelled') writeQuitOutcome(dataDirectory, id, 'cancelled'); });
        } else if (outcome === 'busy') writeQuitOutcome(dataDirectory, id, 'busy');
      });
    } else if (decision.action === 'quit') void requestQuit(undefined, 'second-instance');
    else if (decision.action === 'backup') void backupRecordsTo(data!.lairBackupTo as string);
    // Also queue command-line links missing from additionalData. Quit and backup take priority. Prefer additionalData once if both contain a link.
    else if (decision.action === 'argv-link') enqueueLink(plan.link);
    else createWindow();
  });
}
