// Manage single-instance locking, command-line arguments, takeover and second-instance events.
// Determine launch intent before resolving storage or locking and queue lair:// links here.
import { app, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { logLine } from '../backend/app-log';
import { parseLairLink, LAIR_LINK_MAX_CHARS } from '../logic/lair-link';
import { CLI_DATA_DATABASE_FILE, CLI_DATA_DIR_ENV, CLI_DATA_DIR_FLAG, CLI_DEFAULT_DATA_DIR_NAME, CLI_LEGACY_DATA_DIR_NAME, CLI_LINK_FLAG, CLI_LINK_REGISTER_ARGS, CLI_START_FLAG } from '../shared/cli-door';
import { ENGINE_IDS } from '../shared/contracts';
import { resolveUiLanguage, setUiLanguage } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { ownedMessageBox } from './message-box';
import { appExecutable } from './app-executable';
import { canonicalPath, instanceProcessAlive, newerBuild, readInstanceRecord } from './instance-record';
import { preferredSystemLanguages } from './ui-language-file';
import { isQuitId, takeoverOutcome, waitForQuit, writeQuitOutcome } from './quit-wait';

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
 */
export function classifyLaunch(argv: string[]): Launch {
  const marker = argv.indexOf(CLI_LINK_FLAG);
  if (marker >= 0) {
    const separator = argv.indexOf('--', marker + 1);
    const link = separator >= 0 ? argv[separator + 1] : undefined;
    const usable = typeof link === 'string' && link.trim() !== '' ? link : null;
    const dataArgument = usable === null ? dataDirArgument(argv.slice(0, marker)) : undefined;
    return { purpose: usable === null ? 'normal' : 'link', link: usable, quit: false, backup: undefined, dataArgument, explicitRoot: undefined };
  }
  const quit = argv.includes('--lair-quit');
  const backup = argv.find(value => value.startsWith('--backup-records-to='))?.slice('--backup-records-to='.length);
  const dataArgument = dataDirArgument(argv);
  const rootArgument = argv.find(value => value.startsWith('--work-root='));
  const rootFlagIndex = argv.indexOf('--work-root');
  const explicitRoot = rootArgument?.slice('--work-root='.length) ?? (rootFlagIndex >= 0 ? argv[rootFlagIndex + 1] : undefined);
  const purpose: LaunchPurpose = quit ? 'quit' : backup !== undefined ? 'backup' : argv.includes(CLI_START_FLAG) ? 'cli-start' : 'normal';
  return { purpose, link: null, quit, backup, dataArgument, explicitRoot };
}

/**
 * Accept both '--data-dir=path' and '--data-dir path' like the lair CLI. Return '' for a missing value or another flag
 * so resolveDataDirectory reports the error and exits. Ignoring the spaced form can cause collisions with the installed app's default lock.
 * Repeated test launches at 0.5-second intervals can trigger takeover requests that shut down the installed app.
 */
function dataDirArgument(argv: string[]): string | undefined {
  const joined = argv.find(value => value.startsWith(`${CLI_DATA_DIR_FLAG}=`));
  if (joined !== undefined) return joined.slice(CLI_DATA_DIR_FLAG.length + 1);
  const index = argv.indexOf(CLI_DATA_DIR_FLAG);
  if (index < 0) return undefined;
  const next = argv[index + 1];
  return next !== undefined && !next.startsWith('--') ? next : '';
}

/** Flags that consume a value. Skip their value slots when scanning for flags. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(['--work-root', CLI_DATA_DIR_FLAG]);

/** Appending restart arguments after an empty --lair-link -- treats them as a link and ignores the explicit data directory. */
export function withLaunchFlags(args: string[], ...flags: string[]): string[] {
  const marker = args.indexOf(CLI_LINK_FLAG);
  if (marker < 0) return [...args, ...flags];
  return [...args.slice(0, marker), ...flags, ...args.slice(marker)];
}

/** Remove a flag and its value in either spaced or equals form so update restarts add the data directory only once. */
export function withoutValueFlag(args: string[], flag: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (value.startsWith(`${flag}=`)) continue;
    if (value === flag) { if (args[index + 1] !== undefined && !args[index + 1]!.startsWith('--')) index += 1; continue; }
    kept.push(value);
  }
  return kept;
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
 */
export function resolveDataDirectory(plan: Launch): string {
  const given = plan.dataArgument;
  const mayCreate = plan.purpose === 'normal' || plan.purpose === 'cli-start';
  if (given !== undefined && (!given || (existsSync(given) ? !statSync(given).isDirectory() : !mayCreate))) {
    // Before initUiLanguage the default is 'ko'. Use the OS language because the unusable data directory prevents reading saved preferences.
    setUiLanguage(resolveUiLanguage('system', preferredSystemLanguages()));
    showErrorBeforeReady(t('desktop.dataDir.title'), t('desktop.dataDir.detail', { path: given || t('desktop.dataDir.empty') }));
    // Exit before creating directories.
    process.exit(1);
  }
  if (given) return resolve(given);
  const fromEnv = process.env[CLI_DATA_DIR_ENV];
  if (fromEnv) return resolve(fromEnv);
  const appData = app.getPath('appData');
  const legacy = join(appData, CLI_LEGACY_DATA_DIR_NAME);
  if (existsSync(join(legacy, CLI_DATA_DATABASE_FILE))) return resolve(legacy);
  const fresh = join(appData, CLI_DEFAULT_DATA_DIR_NAME);
  tightenFreshDataDirectory(fresh);
  return resolve(fresh);
}

/**
 * Tighten loose permissions on an existing new default directory to 0700. main.ts creates missing directories with mkdirSync.
 * Only change real directories owned by the current user. Skip Windows and leave failure reporting to the subsequent lock check.
 */
function tightenFreshDataDirectory(directory: string): void {
  if (typeof process.getuid !== 'function') return;
  try {
    if (!existsSync(directory)) return;
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) return;
    if ((info.mode & 0o077) === 0) return;
    chmodSync(directory, 0o700);
    logLine('main', `새 기본 데이터 폴더의 권한을 0700 으로 맞췄어 · 이전 ${(info.mode & 0o777).toString(8)}.`);
  } catch (error) {
    logLine('main', `새 기본 데이터 폴더의 권한을 맞추지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Remove only standalone flags without values. Preserve values following '--work-root' and '--data-dir' even if they resemble flags. */
export function withoutStandaloneFlag(args: string[], flag: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (VALUE_FLAGS.has(value)) {
      kept.push(value);
      if (index + 1 < args.length) kept.push(args[index + 1]!);
      index += 1;
    } else if (value !== flag) kept.push(value);
  }
  return kept;
}

/** Detect standalone flags using the same rules. */
export function hasStandaloneFlag(args: string[], flag: string): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (VALUE_FLAGS.has(value)) index += 1;
    else if (value === flag) return true;
  }
  return false;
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
  if (process.platform !== 'win32' || !app.isPackaged || plan.purpose === 'link' || plan.dataArgument !== undefined || process.env[CLI_DATA_DIR_ENV]) return;
  try {
    if (app.getApplicationNameForProtocol('lair://')) return;
    const done = app.setAsDefaultProtocolClient('lair', process.execPath, [...CLI_LINK_REGISTER_ARGS]);
    logLine('main', `lair:// 링크 처리기를 등록했어 · 결과 ${done ? '성공' : '실패'}.`);
  } catch (error) {
    logLine('main', `lair:// 링크 처리기 등록을 못 했어 · ${error instanceof Error ? error.message : String(error)}`);
  }
}

const READY_WAIT_MS = 5_000;
const TAKEOVER_LIMIT_MS = 60_000;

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
    const previous = readInstanceRecord(dataDirectory);
    // Report an error when a development or test launch conflicts with an installed or unknown instance.
    if (!app.isPackaged && previous?.packaged !== false) {
      logLine('main', `다른 Lair 가 이 데이터 폴더(${dataDirectory})를 쓰고 있어 개발 실행을 끝내. 설치 버전에는 종료를 요구하지 않아.`);
      console.error(`Lair: 다른 Lair 가 이 데이터 폴더(${dataDirectory})를 쓰고 있어 개발 실행을 끝내. 시험은 --data-dir 로 다른 폴더를 줘.`);
      app.exit(1);
      return;
    }
    // Older receivers treat even the first prepare request as a quit command. Send only a window activation request to them.
    if (!previous?.waitsForReady || !newerBuild(appBuild, previous.build)) { app.quit(); return; }
    const takeover = { ...sender, id: randomUUID(), startedAt: Date.now() };
    const deadline = takeover.startedAt + TAKEOVER_LIMIT_MS;
    let requested = false;
    while (Date.now() < deadline) {
      await pauseMs(500);
      if (Date.now() >= deadline) break;
      const outcome = requested ? takeoverOutcome(dataDirectory, takeover.id) : null;
      if (outcome === 'cancelled' || (!outcome && Date.now() >= takeover.startedAt + READY_WAIT_MS)) {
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
  // Reject this combination before locking with exit code 64 because it could skip the quit wait and report success (0).
  if (quitRequested && backupArgument !== undefined) {
    console.error('Lair: --lair-quit 와 --backup-records-to 는 함께 쓸 수 없어');
    app.exit(64);
  }
  // Forward only well-formed normalized links. The receiver validates them again.
  const parsedLink = launch.link === null ? null : parseLairLink(launch.link, ENGINE_IDS);
  const lairLink = parsedLink?.ok ? parsedLink.normalized : null;
  // The silent uninstaller adds this flag: quit without dialogs, or stay open.
  const noPrompt = quitRequested && process.argv.includes('--lair-quit-no-prompt');
  const sent = { ...sender, dataDirectory: folder, lairQuit: quitRequested, ...(noPrompt ? { lairQuitNoPrompt: true } : {}), lairBackupTo: backupArgument ?? null, ...(quitId ? { quitId } : {}), ...(lairLink ? { lairLink } : {}) };
  if (!app.requestSingleInstanceLock(sent)) {
    if (quitRequested && backupArgument === undefined && quitId) waitForQuit(app, dataDirectory, quitId);
    // Link and CLI launches exit without taking over or shutting down another version.
    else if (quitRequested || backupArgument !== undefined || launch.purpose === 'link' || launch.purpose === 'cli-start') app.quit();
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
    // A prepare signal alone creates no new wait. Lock retries after cancellation, expiry or commitment end here too.
    const id = isQuitId(asked?.id) ? asked.id : null;
    if (asked?.ready === true && (!id || !waiting.has(id))) return;
    const plan = classifyLaunch(argv);
    const explicit = plan.dataArgument;
    const source = asked ?? data;
    const trace = JSON.stringify({ argv0: argv[0], execPath: source?.execPath, pid: source?.pid, build: source?.build,
      dataDirectory: data?.dataDirectory, dataArgument: explicit, cwd: directory, id: asked?.id });
    // In addition to the dedicated userData lock, verify the directory resolved by the sender including environment variables.
    // Parse arguments only for ordinary requests from older versions that omitted the directory. Chromium can reorder argv and
    // separate the value in --data-dir path, so rely exclusively on the sender's resolved directory when present.
    if (data?.dataDirectory !== undefined ? data.dataDirectory !== folder
      : explicit !== undefined && (!explicit || canonicalPath(resolve(directory, explicit)) !== folder)) {
      logLine('main', `데이터 폴더가 달라 다른 실행의 요청을 거절했어 · 현재 ${folder} · 발신 ${trace}`);
      return;
    }
    if (asked) {
      if (!id) return;
      const { pid, startedAt, build, execPath, ready } = asked;
      const pending = waiting.get(id);
      if (ready === true) {
        if (!pending || pending.pid !== pid || pending.startedAt !== startedAt
          || pending.build !== build || pending.execPath !== execPath || data?.dataDirectory !== folder || asked.packaged !== true) return;
        const request = pending;
        clearTimeout(request.timer);
        waiting.delete(id);
        const stillReady = (): boolean => Date.now() < request.startedAt + TAKEOVER_LIMIT_MS && instanceProcessAlive(request.pid);
        if (Date.now() >= request.startedAt + READY_WAIT_MS || !stillReady()) {
          writeQuitOutcome(dataDirectory, id, 'cancelled');
          logLine('main', `기한이 지났거나 발신 실행이 사라져 이어받기를 취소했어 · ${trace}`);
          return;
        }
        logLine('main', `이어받기 준비 신호를 받아 종료 가능 여부를 확인해 · 현재 ${appBuild} · 발신 ${trace}`);
        if (!writeQuitOutcome(dataDirectory, id, 'received')) return;
        void requestQuit(stillReady, 'second-instance').then(result => {
          if (result === 'quit') return;
          writeQuitOutcome(dataDirectory, id, 'cancelled');
          logLine('main', `자동 이어받기를 보류했어 · ${result} · 발신 ${trace}`);
        });
        return;
      }
      // Older versions already raised the window with the first ordinary request. Repeated requests without a prepare signal cannot trigger exit.
      if (ready !== false || pending) return;
      if (data?.dataDirectory !== folder || asked.packaged !== true || typeof build !== 'string' || !newerBuild(build, appBuild)
        || typeof execPath !== 'string' || !execPath || !instanceProcessAlive(pid)
        || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt > Date.now() || Date.now() >= startedAt + READY_WAIT_MS) {
        logLine('main', `이어받기 요청을 거절했어 · 현재 ${appBuild} · 발신 ${trace}`);
        createWindow();
        return;
      }
      logLine('main', `이어받기 준비 신호를 기다려 · 현재 ${appBuild} · 발신 ${trace}`);
      const timer = setTimeout(() => {
        waiting.delete(id);
        logLine('main', `준비 신호가 없어 이어받기를 취소했어 · 발신 ${trace}`);
      }, startedAt + READY_WAIT_MS - Date.now());
      waiting.set(id, { pid, startedAt, build, execPath, timer });
      return;
    }
    logLine('main', `다른 실행의 요청 · ${plan.purpose} · 현재 ${appBuild} · 발신 ${trace}`);
    if (typeof data?.lairLink === 'string') {
      // The link handler brings the window forward for forwarded links.
      enqueueLink(data.lairLink);
      return;
    }
    if (data?.lairQuit === true && isQuitId(data.quitId)) {
      // Write an acknowledgment first and overwrite it on outcomes other than quit. The requester detects 'quit' by process exit.
      const id = data.quitId;
      const pending = quitInFlight();
      writeQuitOutcome(dataDirectory, id, 'received');
      // Without prompts the quit follows the takeover path, which answers cancelled wherever it would have asked.
      const unprompted = data.lairQuitNoPrompt === true ? () => true : undefined;
      void requestQuit(unprompted, 'second-instance').then(outcome => {
        if (outcome === 'cancelled') writeQuitOutcome(dataDirectory, id, 'cancelled');
        else if (outcome === 'busy' && pending) {
          // An earlier confirmation is still open. Choosing to keep working writes cancelled for the same ID. Quit ends the process.
          void pending.then(result => { if (result === 'cancelled') writeQuitOutcome(dataDirectory, id, 'cancelled'); });
        } else if (outcome === 'busy') writeQuitOutcome(dataDirectory, id, 'busy');
      });
    } else if (data?.lairQuit === true || plan.quit) void requestQuit(undefined, 'second-instance');
    else if (typeof data?.lairBackupTo === 'string') void backupRecordsTo(data.lairBackupTo);
    else {
      // Also queue command-line links missing from additionalData. Quit and backup take priority. Prefer additionalData once if both contain a link.
      const argvLink = plan.link;
      if (argvLink !== null) enqueueLink(argvLink);
      else createWindow();
    }
  });
}
