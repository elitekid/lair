// Wrap ipcMain.handle before other modules register handlers.
import './ipc-errors';
import { app, clipboard, dialog, powerMonitor, protocol, shell, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lstat as lstatAsync, readdir as readdirAsync, readFile as readFileAsync, readlink as readlinkAsync, realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import type { AttentionEvent, ChangesResult, ProjectFilesResult, ProjectTrashApproval,
  Snapshot } from '../shared/contracts';
import { ENGINE_LABELS } from '../shared/contracts';
import { createScreenCommandWait } from './screen-command-wait';
import { MAIN_COMMANDS, menuCommandIds, type CommandId, type MainCommandId } from '../shared/commands';
import { createAppMenu } from './app-menu';
import { createKeybindingStore } from './keybindings';
import { preferredSystemLanguages, readUiLanguageSetting, writeUiLanguageSetting } from './ui-language-file';
import { ACCOUNT_LOGIN_PAGES, LOGIN_PAGES } from './login-pages';
import { ownedMessageBox, startupMessageBox } from './message-box';
import { removeOwnInstanceRecord, writeInstanceRecord } from './instance-record';
import { cleanStaleQuitRequests } from './quit-wait';
import { backupArgument, claimInstance, hasStandaloneFlag, launch, registerLinkHandlerIfMissing, registerSecondInstance, resolveDataDirectory, withoutStandaloneFlag } from './single-instance';
import { startLairDoor, type LairCommandDoor, type LairCommandDoorDeps } from './lair-command-door';
import { registerFileInputs } from './file-input';
import { registerFileOutput } from './file-output';
import { registerCaptureOutput } from './capture-output';
import { registerThumbnails } from './thumbnails';
import { registerPreviewIpc } from './preview-ipc';
import { createBackendLink, type CallBackendOptions } from './backend-link';
import { BOARD_REMOTE_CHANNELS, BOARD_SCHEME, registerBoard, registerBoardProtocol } from './board';
import { installDirectory } from './install-directory';
import { createThemeCustom } from './theme/ipc';
import { THEME_SCHEMES, registerThemeProtocol } from './theme/protocol';
import { applyChromiumStartup } from './chromium-startup';
import { setupWindowsAppIdentity } from './windows-app-id';
import { MEDIA_SCHEME, registerMedia } from './media';
import { CANVAS_SCHEME, registerCanvas } from './canvas';
import { registerSpeech } from './speech';
import { insideFolder, registerTerminal } from './terminal';
import { createIpcRegister } from './ipc-register';
import type { BoardShotSink } from './preview-browser';
import { createBrowserIpcDeps, registerBrowserIpc } from './browser/ipc';
import { createAgentBoardShot, createAppActionOrigin } from './app-action-origin';
import type { BrowserCancel, BrowserForget } from '../shared/preview-agent';
import { registerEditorIpc } from './editor-ipc';
import { RemoteHost, type AppRequestFromDoor } from './remote-host';
import { createRemoteLifecycleChannels } from './remote-lifecycle';
import { createDoorEpochs, createRemoteDoor, remoteRefusal, screenLockLink } from './remote-door';
import { createRemoteBrowserChannels } from './remote-browser';
import { createRemoteCanvas } from './remote-canvas';
import { remoteOutside } from './remote-outside';
import { createPcChannels } from './remote-pc';
import { macDevDockIconPath, notificationIconPath } from './app-icon';
import { ScreenHost, screenFiles, screenPermissionInfo } from './screen-host';
import { createAppLifecycle } from './app-lifecycle';
import { createMainWindow } from './main-window';
import { createRemoteStatusShown } from './remote-status-shown';
import { createPcPresence } from './pc-presence';
import { createOsAttention } from './os-attention';
import { confirmNotifications } from './confirm-notifications';
import { forwardPowerEvents } from './power-events';
import { createUiZoom } from './ui-zoom';
import { createTargets, createWindowOf } from './targets';
import { registerPageWatch } from './page-watch';
import { createBackendProcess } from './backend-process';
import { createQuitCleanup } from './quit-cleanup';
import { createUpdateHealth } from './update-health';
import { createRecordsFlow } from './records-flow';
import { HostKeeper } from './host-keeper';
import { createRemoteConnect } from './remote-connect';
import { createComputers } from './targets/computers-ipc';
import { createChangedForward } from './changed-forward';
import { decideUiTheme } from './ui-theme';
import { isUiLanguageSetting, resolveUiLanguage, setUiLanguage, type UiLanguage, type UiLanguageSetting } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop';
import { wire, wireLocal, wireOf, WireError, type WireText } from '../shared/i18n/wire';
import { t as systemText } from '../shared/i18n/desktop-system';
import { screenLanguage } from '../shared/engine-text';
import { createBrowserCalls } from './browser/agent-call';
import { createFrontWindow } from './front-window';
import { answerDesktopFrames, releaseTaskFrames } from './browser/task-frames';
import { type RegistryAuthContext, type RemoteStatus } from '../remote/shared';
import type { EngineLaunch } from '../shared/terminal-protocol';
import { copyDataFiles } from './update/apply';
import { readAppBuildInfo } from './update/build-info';
import { createAppActionBridge } from '../host/app-action-bridge';
import { wireRefusal as doorRefusal } from '../host/remote-channels/common';
import { createBeforePick, createRemoteBrowseChannel } from './remote-browse-channel';
import { createDownloadChannels } from '../host/remote-channels/downloads';
import { createHostAdminChannels } from '../host/remote-channels/host-admin';
import { createFileChannels, type RemotePicks } from '../host/remote-channels/files';
import { registerNotes } from './notes';
import { registerSessionHistory } from './session-history';
import { AppActionAttachMarker, attachMark, remoteTempMark, registerAppSettingActions } from './app-setting-actions';
import { createRecordsChannels } from '../host/remote-channels/records';
import { applyRestorePlan, writeLastRestore } from '../backend/restore';
import { acquireDataLock, checkPreviousBackend, DataLockError, forgetPreviousBackend, type DataLock } from '../host/data-lock.js';
import { dropInheritedAgentEnv } from '../host/inherited-env';
import { logLine, openAppLog, utcOffset } from '../backend/app-log';
import { workspaceOrProjectFolderOf } from '../host/workspace-folder';
import { openLogFolder as openLogFolderIn } from './log-folder';
import { createProviderKeyIpc } from './provider-key-ipc';
import { onSecureStorageReady } from './secure-storage';
import { createMcpSecretKeys } from './mcp-secret-keys';
import { registerFilePicks } from './file-picks';
import { createRequestGate, type AppActionGateOptions, type Origin, type PickPurpose, INTERNAL_READ_CHANNELS } from '../host/request-gate';
import { publishRequestEvents } from './request-events';

// macOS names the keychain entry "<app name> Safe Storage". Differently signed development and packaged builds
// sharing an entry can trigger a prompt on subsequent launches and block unattended remote access. Name development builds separately.
// Test packages use storageName from build.json for separate entries.
// Strip account directory and launcher variables inherited from another agent's shell before starting engines or terminals.
const droppedAgentEnv = dropInheritedAgentEnv();
const appBuildInfo = readAppBuildInfo();
app.setName(app.isPackaged ? appBuildInfo.storageName || 'Lair' : 'Lair Development');
/** Test runs override the update URL with --lair-update-feed=<URL> while retaining signature checks. */
const updateFeedArgument = process.argv.find(value => value.startsWith('--lair-update-feed='))?.slice('--lair-update-feed='.length) || undefined;
// Video playback requires scheme privileges before app readiness.
// Register video, PDF and HTML canvas scheme privileges in the single allowed call
// along with the capture board image scheme.
protocol.registerSchemesAsPrivileged([MEDIA_SCHEME, CANVAS_SCHEME, BOARD_SCHEME, ...THEME_SCHEMES]);
applyChromiumStartup();
/** Set after registerBoard. Unregister only our global capture shortcut on exit. */
let disposeCaptureShortcut: (() => void) | null = null;
/** Track guest capture and recording uploads after registerBoard. Check all pages on quit and only the affected page on close or switch. */
let guestBoardBusy: ReturnType<typeof registerBoard>['guestBusy'] = () => false;
let lairDoor: LairCommandDoor | undefined;
/** Bind AI board image saving after the action gate is ready. Reuse the same late reference across window recreation. */
let agentBoardShot: BoardShotSink | null = null;
setupWindowsAppIdentity();
// Keep development launches independent of existing Lair user data.
// single-instance.ts parses launch intent and --data-dir. Reject empty or non-directory paths. Create missing directories for normal and cli-start launches only. Links use default data.
const dataDirectory = resolveDataDirectory(launch);
// Detect fresh installs before backend or remote initialization creates data files.
// Skip windowless one-shot commands such as quit and backup.
const needsMacDataLock = process.platform === 'darwin' && !launch.quit && launch.backup === undefined;
if (!needsMacDataLock && !launch.quit && launch.backup === undefined) decideUiTheme(dataDirectory);
mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
app.setPath('userData', dataDirectory);

const launchIdArgument = process.argv.find(value => value.startsWith('--lair-relaunch-id='));
const priorLaunchId = launchIdArgument?.slice('--lair-relaunch-id='.length);
const launchId = priorLaunchId && /^[a-f\d-]{36}$/i.test(priorLaunchId) ? priorLaunchId : randomUUID();
/** Initialize once per host launch and retain across remote endpoint restarts. */
const hostBootGeneration = Date.now();
/** Valueless fullscreen flag passed by internal Linux restarts. */
const RELAUNCH_FULLSCREEN_FLAG = '--lair-relaunch-fullscreen';
const pagePath = join(__dirname, '../renderer/index.html');
const pageUrl = pathToFileURL(pagePath).href;
/** Maximum text length per copy button click. */
const MAX_COPY_TEXT = 10_000_000;
let fileOutput: ReturnType<typeof registerFileOutput> | undefined;
let terminals: ReturnType<typeof registerTerminal> | undefined;
/** Launch the host remote helper only when remote access is enabled. */
let remoteHost: RemoteHost | undefined;
let screenHost: ScreenHost | undefined;
let hostKeeper: HostKeeper | undefined;
/** Set the power event disposer before launching the backend. */
let stopPowerEvents: (() => void) | undefined;
/**
 * Handle window and remote requests through the same origin-aware functions. Remote device verification replaces the trusted window check.
 * Scope picker grants to the origin for this run. Remote devices gain grants only by selecting folders in the host browser.
 */
const WINDOW_ORIGIN: Origin = { kind: 'window' };
const remotePicks: RemotePicks = new Map();
const doorEpochs = createDoorEpochs();
const DOOR_INTERNAL_READ_DEVICE = '00000000-0000-4000-8000-000000000000';
function isInternalReadContext(ctx: RegistryAuthContext): boolean {
  return ctx.registryEpoch === -1 && ctx.deviceId === DOOR_INTERNAL_READ_DEVICE && ctx.keyHash === '';
}
function assertRemoteRegistryContext(ctx: RegistryAuthContext, doorInstanceId?: string, options?: { channel?: string; allowInternalRead?: boolean }): void {
  if (doorInstanceId !== undefined && doorInstanceId !== doorEpochs.instanceId()) throw doorRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
  if (isInternalReadContext(ctx)) {
    if (!options?.allowInternalRead || !options.channel || !INTERNAL_READ_CHANNELS.has(options.channel)) throw doorRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    return;
  }
  const state = doorEpochs.state(doorInstanceId);
  if (state?.cleanupBarrier && ctx.registryEpoch <= state.cleanupBarrier.staleEpoch) throw doorRefusal('registry-blocked', wire('wireRemote.refuse.registryChanging'), '등록부가 바뀌는 중이야. 잠시 뒤 다시 해 줘.');
  if (state && state.registryEpoch > 0 && ctx.registryEpoch !== state.registryEpoch) throw doorRefusal('registry-blocked', wire('wireRemote.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
  const live = state?.deviceAuth.get(ctx.deviceId);
  if (ctx.webTrusted) {
    if (!live || live.revision < 1) throw doorRefusal('not-registered', wire('wireRemote.refuse.webCredentialUnverified'), '브라우저 자격을 확인하지 못했어.');
    if (live.revokedAt || live.registryEpoch !== ctx.registryEpoch || live.keyHash !== ctx.keyHash || live.permission !== ctx.permission) {
      throw doorRefusal('not-registered', wire('wireRemote.refuse.deviceCredentialChanged'), '기기 자격이 바뀌었어. 다시 등록해 줘.');
    }
    if (live.webCredential && Date.parse(live.webCredential.expiresAt) <= Date.now()) throw doorRefusal('device-expired', wire('wireRemote.refuse.webCredentialExpired'), '브라우저 자격이 만료됐어.');
    return;
  }
  if (live) {
    if (live.revokedAt || live.registryEpoch !== ctx.registryEpoch || live.keyHash !== ctx.keyHash || live.permission !== ctx.permission) {
      throw doorRefusal('not-registered', wire('wireRemote.refuse.deviceCredentialChanged'), '기기 자격이 바뀌었어. 다시 등록해 줘.');
    }
    if (live.webCredential && Date.parse(live.webCredential.expiresAt) <= Date.now()) throw doorRefusal('device-expired', wire('wireRemote.refuse.webCredentialExpired'), '브라우저 자격이 만료됐어.');
  }
}
function picked(origin: Origin, path: string, purpose: PickPurpose): boolean {
  if (origin.kind === 'window') return selectedFolders.has(path);
  const now = Date.now();
  // Restrict grants to the selected purpose. Allow trusted project registration for new-chat and move selections. Recheck real paths on use.
  let real: string;
  try { real = realpathSync(path); } catch { return false; }
  try { assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId); } catch { return false; }
  return (remotePicks.get(origin.deviceId) ?? []).some(item => item.expiresAt > now && item.path === real && real === path
    && item.registryEpoch === origin.ctx.registryEpoch && item.keyHash === origin.ctx.keyHash
    && (item.purpose === purpose || (purpose === 'project' && (item.purpose === 'new-chat' || item.purpose === 'relocate'))));
}

/** remote-outside.ts scopes remote access outside the workspace by rejecting file opens and filtering raw AI instructions. */
const { gate: remoteOutsideGate, commonRules: remoteCommonRules } = remoteOutside(() => remoteHost?.outsideFilesEnabled === true);

const appBuild = appBuildInfo.build;
/**
 * Trash backend-approved targets for project deletion and changes view reverts.
 * Recheck the parent's real path and target dev and ino immediately before moving. A race remains between path validation and the move.
 */
async function trashApproved(approval: ProjectTrashApproval): Promise<{ trashed: boolean; reason?: string }> {
  try {
    if (await realpathAsync(dirname(approval.abs)) !== approval.parentReal) return { trashed: false, reason: systemText('desktopSystem.trash.folderChanged') };
    const info = await lstatAsync(approval.abs);
    if (info.dev !== approval.dev || info.ino !== approval.ino) return { trashed: false, reason: systemText('desktopSystem.trash.fileChanged') };
    // For reverts with expect, require the inspected content to match, catching in-place edits and file replacement.
    if (approval.expect) {
      const link = info.isSymbolicLink();
      const bytes = link ? Buffer.from(await readlinkAsync(approval.abs), 'utf8') : info.isFile() ? await readFileAsync(approval.abs) : undefined;
      if (!bytes || link !== (approval.expect.kind === 'link') || bytes.length !== approval.expect.size
        || createHash('sha256').update(bytes).digest('hex') !== approval.expect.sha256) return { trashed: false, reason: systemText('desktopSystem.trash.changed') };
    }
    await shell.trashItem(approval.abs);
    return { trashed: true };
  } catch (error) { return { trashed: false, reason: error instanceof Error ? error.message : String(error) }; }
}

/** Load connection dependencies including ws only when connecting or registering. */
function guestModule(): typeof import('./remote-guest') {
  return require(join(__dirname, 'remote-guest.cjs')) as typeof import('./remote-guest');
}
const selectedFolders = new Set<string>();
/** Compare real paths to check whether the other-folder root was selected via the OS picker during this run. */
function isChosenFolder(root: unknown): root is string {
  if (typeof root !== 'string' || !isAbsolute(root)) return false;
  try {
    const real = realpathSync(root);
    return [...selectedFolders].some(folder => { try { return realpathSync(folder) === real; } catch { return false; } });
  } catch { return selectedFolders.has(root); }
}
const backendLink = createBackendLink({ backend: () => backendProcess.process(), failure: () => backendProcess.failure(),
  showFailure: text => toLocal('lair:error', [text, true]), closing: () => lifecycle.backendClosing(),
  setClosing: on => lifecycle.setBackendClosing(on), markClosedNormally: () => backendProcess.markClosedNormally(), log: line => logLine('main', line) });
const callBackend = backendLink.call;
// Create the work page registry and three targets/ senders before quit handling iterates and messages windows.
const { registry: windowRegistry, send: windowSend } = createTargets({ pageUrl });
/** Verify local pages painted the input lock before the first remote screen frame via remote-status-shown.ts. */
const remoteStatus = createRemoteStatusShown({ registry: windowRegistry, log: line => logLine('main', line) });
const lifecycle = createAppLifecycle({ needsMacDataLock, window: () => mainWindow.current(), registry: windowRegistry, send: windowSend, backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(),
  backendExited: () => backendProcess.exited(), fileOutputBusy: () => fileOutput?.isBusy() === true, guestSaving: () => guestSaving(), guestBoardBusy: ctx => guestBoardBusy(ctx),
  terminals: () => terminals, screenHost: () => screenHost, remoteHost: () => remoteHost, previewBrowsers: () => mainWindow.previewBrowsers(), auxWindows: () => mainWindow.auxWindows(),
  backupBusy: () => records.busy(), status: () => backendLink.status(), statusForClose: () => backendLink.statusForClose(), callBackend,
  readCloseMode: () => mainWindow.readCloseMode(), copyDataFiles, startUpdateHelper: update => updateHealth.startUpdateHelper(update), log: line => logLine('main', line),
  launchId, dataDirectory, maxCopyText: MAX_COPY_TEXT, relaunchFullscreenFlag: RELAUNCH_FULLSCREEN_FLAG, withoutStandaloneFlag,
  markBackendClosedNormally: () => backendProcess.markClosedNormally(), flushUiZoom: () => uiZoom.flush(), finalCleanup: () => finalCleanup(),
  updateTrialSettled: signal => updateHealth.trialSettled(signal), openWindow: () => createWindow(), closeConnections: () => closeAll() });
const { requestQuit, restart, prepareWindowClose, remoteCloseCheck, beginRemoteTransition, endRemoteTransition, scheduleRemoteRestart, confirmTemporaryLoss,
  relaunchArgs, prepareLinuxRestart } = lifecycle;

/** Send only to pages targeting 'local'. */
const toLocal = (channel: Parameters<typeof windowSend.toOwner>[1], args: unknown[], options?: Parameters<typeof windowSend.toTarget>[3]): number => windowSend.toTarget('local', channel, args, options);
// Call createIpcRegister before initializing the window manager. Remote handlers receive their target connection from connections.
const ipc = createIpcRegister({ trusted, fromSender: windowRegistry.fromSender, ofContents: windowRegistry.ofContents, connection: hostId => connections.get(hostId) });
/** remote-connect.ts owns connections, the one-per-hostId registry, registration, switching and tunnels. Supply dependencies as values or functions. */
const { registerRemote, registerReverse, registerLocalIpc, closeAll, connections, attachBuilt: remoteAttachBuilt, isSaving: guestSaving, speechChanged: remoteSpeechChanged, mediaTarget } = createRemoteConnect({
  dataDirectory, guestModule, handle: ipc.handle, remote: ipc.remote, registry: windowRegistry, send: windowSend,
  previewBrowserFor: contents => mainWindow.previewBrowserFor(contents), refreshRemoteMenu: () => appMenu.refreshRemoteMenu(), setRemoteMenu: () => appMenu.setAppMenu('remote'),
  applyTitleBadge, onAttention, onAttentionCount, sendScreenCommand: (call, targetId, onLate) => screenWait.sendScreenCommand(call, targetId, onLate), reportMainError, openLogFolder, confirmNotifications,
  browserImage: (contents, source) => browserImageOf(contents, source), createWindow: targetId => createWindow(targetId), externalPort: () => remoteHost?.status.settings.cloudflare.port ?? null,
  switchTarget: (ctx, targetId) => mainWindow.switchTarget(ctx, targetId), openTargetWindow: targetId => mainWindow.openTargetWindow(targetId), computersChanged: () => computers.changed(), themeHostChanged: hostId => themeCustom.hostChanged(hostId) });
const windowOf = createWindowOf({ registry: windowRegistry, windowClosing: id => lifecycle.windowClosing(id) });
const themeCustom = createThemeCustom({ dataDirectory, send: windowSend, onRemoteChange: () => remoteHost?.sendAppEvent('remote:theme-changed', []), autoName: index => t('desktop.theme.autoName', { n: index }), workFolder: (sessionId, turnId) => callBackend({ kind: 'session-work-folder', sessionId, turnId }), insideFolder, registry: windowRegistry, connections, log: line => logLine('main', line), afterFirstPaint: run => afterFirstPaint(() => { if (!lifecycle.quitting() && !lifecycle.closed()) run(); }) });
const uiZoom = createUiZoom({ dataDirectory, pages: () => windowRegistry.pages(), toAll: windowSend.toAll, log: line => logLine('main', line), browserZoom: step => mainWindow.zoomBrowser(step) });
const mainWindow = createMainWindow({ dataDirectory, appBuild, pagePath, pageUrl,
  restoreFullscreen: process.platform === 'linux' && hasStandaloneFlag(process.argv.slice(1), RELAUNCH_FULLSCREEN_FLAG), ipc, registry: windowRegistry, send: windowSend, themeApply: themeCustom.apply,
  connections, mediaTarget, remoteHost: () => remoteHost, setMenu: mode => appMenu.setAppMenu(mode),
  savedTarget: () => existsSync(join(dataDirectory, 'remote-client.json')) ? guestModule().readGuestConfig(dataDirectory).target : null,
  quitting: () => lifecycle.quitting(), resumeQuitWait: () => lifecycle.resumeQuitWait(), closed: () => lifecycle.closed(), windowClosing: id => lifecycle.windowClosing(id),
  setWindowClosing: (id, on) => lifecycle.setWindowClosing(id, on), remoteTransition: () => lifecycle.remoteTransition(), closePreparation: id => lifecycle.closePreparation(id),
  requestQuit, prepareWindowClose, applyUiZoom: () => uiZoom.apply(), titleBase, applyTitleBadge, clearTitleBadge: targetId => { titleBadges.delete(targetId); osAttention.markFrontSeen(); }, reportMainError,
  failUpdateTrial: reason => updateHealth.failUpdateTrial(reason), healthWaiting: () => updateHealth.healthWaiting(),
  markPainted: () => updateHealth.markPainted(), log: line => logLine('main', line), settleSwitch: (callId, result, from) => screenWait.settleSwitch(callId, result, from),
  humanNote: note => { try { backendProcess.process()?.postMessage(note); } catch { /* Backend exiting. */ } },
  boardShot: (boardId, shot, sentFrom, callId) => agentBoardShot ? agentBoardShot(boardId, shot, sentFrom, callId) : Promise.resolve(null) });
const { createWindow, syncTray } = mainWindow;
/** Route backend AI browser calls by tab ID to the owning window or use the last focused local browser when omitted. */
const browserCalls = createBrowserCalls(mainWindow.browserRoutes);
/** For menu commands, find, diagnostics and notification opens without a requesting window, front-window.ts selects the focused page at dispatch. */
const { sendCommand, sendFind, showDiagnostics, showCaptureShortcuts } = createFrontWindow({ registry: windowRegistry, send: windowSend, targetId: 'local',
  createWindow: () => createWindow(), unavailable: () => lifecycle.quitting() || lifecycle.closed() });
/** Handle lair commands and lair:// links. Commands default to the local computer. */
const openLairDoor = (link: Pick<LairCommandDoorDeps, 'backendReady' | 'callBackend' | 'folderAllowed'>): void => { lairDoor = startLairDoor({ dataDirectory, appBuild, log: line => logLine('main', line), ipc,
  targetId: 'local', lastFocused: windowRegistry.lastFocused, entry: windowRegistry.entry, fromSender: windowRegistry.fromSender, toOwner: windowSend.toOwner,
  showWindow: () => mainWindow.showTargetWindow('local'), quitting: () => lifecycle.quitting(), ...link }, () => registerLinkHandlerIfMissing(launch)); };
const changedForward = createChangedForward({ toLocal, remoteHost: () => remoteHost });
/** Run cleanup once on will-quit or just before app.exit. */
const finalCleanup = createQuitCleanup({ disposeCaptureShortcut: () => disposeCaptureShortcut, flushUiZoom: () => uiZoom.flush(), disposeChangedForward: () => changedForward.dispose(),
  disposeBrowsers: () => { releaseTaskFrames(); for (const browser of mainWindow.previewBrowsers()) browser.dispose(); }, flushWindows: () => mainWindow.flushWindowState(), destroyTray: () => mainWindow.destroyTray(), disposeDoor: () => lairDoor?.dispose(), disposeComputers: () => computers.dispose(),
  removeInstanceRecord: () => removeOwnInstanceRecord(dataDirectory),
  stopHostKeeper: () => {
    // Unsubscribe from power events during the same cleanup.
    stopPowerEvents?.();
    hostKeeper?.stop();
  },
  log: line => logLine('main', line) });
const backendProcess = createBackendProcess({ ipc, dataDirectory, hostBootGeneration, explicitRoot: launch.explicitRoot, launchId, appBuild,
  hostId: () => remoteHost!.hostId, uiLanguage: () => uiLanguageNow, backendLocale, installDirectory,
  toLocal, remoteHost: () => remoteHost, previewBrowsers: () => mainWindow.previewBrowsers(), dataLock: () => lifecycle.dataLock(),
  link: backendLink, closing: () => lifecycle.backendClosing() || lifecycle.closed(),
  update: () => updateHealth,
  log: line => logLine('main', line) });
const updateHealth = createUpdateHealth({ appBuildInfo, appBuild, updateFeedArgument, dataDirectory, dataArgument: launch.dataArgument, ipc,
  setQuitting: on => lifecycle.setQuitting(on), backendClosing: () => lifecycle.backendClosing(), closed: () => lifecycle.closed(),
  releaseDataLock: () => lifecycle.releaseDataLock(), markClosed: () => lifecycle.markClosed(), restart, prepareLinuxRestart, relaunchArgs,
  window: () => mainWindow.current(), toAll: windowSend.toAll, previewBrowser: () => mainWindow.previewBrowser(),
  backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(), markClosedNormally: () => backendProcess.markClosedNormally(),
  terminals: () => terminals, remoteHost: () => remoteHost, screenHost: () => screenHost, hostKeeper: () => hostKeeper, startupMessageBox, flushUiZoom: () => uiZoom.flush(), finalCleanup });
const records = createRecordsFlow({ dataDirectory, ipc, callBackend, status: () => backendLink.status(),
  quitting: () => lifecycle.quitting(), closed: () => lifecycle.closed(), restart, confirmTemporaryLoss,
  targetId: 'local', lastFocused: windowRegistry.lastFocused, entry: windowRegistry.entry,
  fromSender: windowRegistry.fromSender, toOwner: windowSend.toOwner, fileOutputBusy: () => fileOutput?.isBusy() === true, pickedRealPath });

/**
 * Include main-process-only errors in logs and current-run app diagnostics.
 * Forward without waiting once the backend is ready. Log only if it has stopped.
 */
function reportMainError(kind: string, message: string): void {
  logLine('main', `${kind} · ${message}`);
  void backendLink.ready.then(() => {
    const running = backendProcess.process();
    if (!running || backendProcess.failure() || lifecycle.backendClosing()) return;
    running.postMessage({ id: randomUUID(), request: { kind: 'record-app-error', source: kind, message } });
  }, () => undefined);
}

/** Use a hoisted declaration so the connection setup above can open logs via log-folder.ts. */
function openLogFolder(): void { openLogFolderIn(dataDirectory); }

/** Backend options for remote origins include temporary chat visibility when allowed. Return undefined for window requests. */
const remoteOptions = (origin: Origin, remoteBeforePost?: () => void): CallBackendOptions | undefined => origin.kind === 'remote'
  ? { ...(remoteBeforePost ? { remoteBeforePost } : {}), remote: true, ...(origin.tempVisible ? { tempVisible: true as const } : {}) } : undefined;

function trusted(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (!windowRegistry.fromSender(event)) throw new Error(t('desktop.screen.untrusted'));
}

/** Get preview capture or selection crop PNG bytes from the requesting contents for both local and remote attachments. */
async function browserImageOf(contents: WebContents, source: { tabId: string } | { dataUrl: string }): Promise<Uint8Array> {
  const current = mainWindow.previewBrowserFor(contents);
  if (!current) throw new Error(t('desktop.browser.noWindow'));
  return current.imageBytes(source);
}

// Notifications for items requiring attention.
const ATTENTION_RANK: Record<AttentionEvent['kind'], number> = { approval: 0, question: 0, failed: 1, unknown: 1, held: 2, delegation: 2, result: 3, checks: 1, schedule: 1, budget: 1 };
/** Read the title prefix from the current dictionary at use time. */
const titleBadgeText = (kind: AttentionEvent['kind']): string => t(`desktop.badge.${kind}`);
/** Apply and clear title prefixes per target ('local' or host ID). Clear only the target that gains focus. */
const titleBadges = new Map<string, AttentionEvent['kind']>();
const osAttention = createOsAttention({ registry: windowRegistry, send: windowSend, openTargetWindow: targetId => mainWindow.openTargetWindow(targetId),
  unavailable: () => lifecycle.quitting() || lifecycle.closed(), notificationIconPath, reportError: reportMainError });

const { windowInFront, watchScreenLock, pcPresence } = createPcPresence({ window: () => mainWindow.current(),
  sendAway: () => remoteHost?.sendAppEvent('remote:pc-away', [{ reason: 'locked' }]) });

/** Run once on first paint or after 10 seconds at the latest. */
function afterFirstPaint(run: () => void): void {
  const finish = () => {
    clearTimeout(timer);
    stop();
    run();
  };
  const timer = setTimeout(finish, 10_000);
  const stop = mainWindow.onFirstPaint(() => finish());
}


/**
 * Store the device UI language in <app data>/ui-language.json without syncing.
 * Cache the resolved language for main-process menus, tray, titles and synchronous preload queries. Guest windows use the local setting too.
 */
let uiLanguageSetting: UiLanguageSetting = 'system';
let uiLanguageNow: UiLanguage = 'ko';
/** Resolve 'system' from OS preferences at startup and on language changes for the current language shown in Settings. */
let uiLanguageSystem: UiLanguage = 'ko';
/** After app readiness and before startup dialogs, idempotently load and resolve the language and initialize the main dictionary. */
function initUiLanguage(): void {
  uiLanguageSetting = readUiLanguageSetting(dataDirectory);
  const preferred = preferredSystemLanguages();
  uiLanguageSystem = resolveUiLanguage('system', preferred);
  uiLanguageNow = resolveUiLanguage(uiLanguageSetting, preferred);
  setUiLanguage(uiLanguageNow);
}
/** Pass explicit 'ko' or 'en' to the backend. For 'system' use the first matching OS tag, including Japanese or Chinese, defaulting to English. */
function backendLocale(): string { return uiLanguageSetting === 'system' ? preferredSystemLanguages().find(tag => screenLanguage(tag) !== 'en' || /^en(?:[-_]|$)/i.test(tag)) ?? 'en' : uiLanguageSetting; }
function sendBackendLocale(): void {
  const running = backendProcess.process();
  if (!running || backendProcess.failure() || lifecycle.backendClosing()) return;
  try { running.postMessage({ kind: 'ui-locale', locale: backendLocale(), uiLanguage: uiLanguageNow }); }
  catch { logLine('main', '화면 언어를 실행부에 보내지 못했어.'); }
}
/** Rebuild app menus, tray menus and title prefixes after language changes. */
function rebuildLanguageSurfaces(): void {
  appMenu.setAppMenu(menuMode());
  void syncTray();
  applyTitleBadge();
}
/**
 * Save first. If the resolved language changes, prepare to close (save drafts, confirm receipts and check unsaved work) before reloading.
 * If preparation fails, retain the in-memory language until the next launch.
 */
async function applyUiLanguage(setting: UiLanguageSetting): Promise<{ applied: boolean; reload: boolean; message?: string }> {
  writeUiLanguageSetting(dataDirectory, setting);
  uiLanguageSetting = setting;
  const preferred = preferredSystemLanguages();
  uiLanguageSystem = resolveUiLanguage('system', preferred);
  const next = resolveUiLanguage(setting, preferred);
  if (next === uiLanguageNow) { sendBackendLocale(); rebuildLanguageSurfaces(); return { applied: true, reload: false }; }
  // Language is app-wide, so prepare and reload every work window.
  const pages = windowRegistry.pages();
  let ready = false;
  try { ready = await lifecycle.prepareEveryWindow(false); } catch { ready = false; }
  if (!ready) {
    lifecycle.enableWindows();
    return { applied: false, reload: false, message: t('desktop.languageLater') };
  }
  uiLanguageNow = next;
  setUiLanguage(next);
  rebuildLanguageSurfaces();
  sendBackendLocale();
  // Reply first and re-enable blocked windows. Wait for outstanding screen command replies before reloading to avoid not-ready failures.
  for (const { ctx, window: owner, contents } of pages) {
    setImmediate(() => screenWait.afterScreenReplies(ctx.contentsId, () => {
      lifecycle.dropClosePreparation(ctx.contentsId);
      if (owner.isDestroyed() || contents.isDestroyed()) return;
      owner.setEnabled(true);
      contents.reload();
    }));
  }
  return { applied: true, reload: pages.length > 0 };
}
/** Keep language IPC local. Answer synchronous queries from memory even on failure to avoid blocking preload. */
function registerUiLanguageIpc(): void {
  initUiLanguage();
  ipc.sync('lair:ui-language-get', event => {
    try { event.returnValue = { language: uiLanguageNow, setting: uiLanguageSetting, system: uiLanguageSystem }; }
    catch { event.returnValue = { language: 'ko', setting: 'system', system: 'ko' }; }
  });
  ipc.handle('lair:ui-language-set', async (_event, setting: unknown) => {
    if (!isUiLanguageSetting(setting)) throw new Error(t('desktop.language.unknown'));
    return applyUiLanguage(setting);
  });
}

/** Centralize titles so approval and failure prefixes preserve the remote marker and host name. */
function titleBase(targetId: string = 'local'): string {
  return targetId === 'local' ? 'Lair' : t('desktop.title.remote', { name: connections.state(targetId)?.hostName || connections.host(targetId)?.hostName || t('desktop.title.connectedComputer') });
}

/** The focused target ID determines menu mode and guest command availability. */
const frontTarget = (): string => windowRegistry.lastFocused()?.ctx.targetId ?? 'local';
const menuMode = (): 'local' | 'remote' => (frontTarget() === 'local' ? 'local' : 'remote');

/** Apply prefixes only to windows for the matching target. Each title body names its own target. */
function applyTitleBadge(): void {
  for (const { window, ctx } of windowRegistry.pages()) {
    const badge = titleBadges.get(ctx.targetId);
    window.setTitle(badge ? `${titleBadgeText(badge)} ${titleBase(ctx.targetId)}` : titleBase(ctx.targetId));
  }
}

/**
 * Only the focused work window for this target shows in-app alerts. Pin the page at dispatch and let it check the current conversation.
 * Otherwise prefix this target's window titles and show OS notifications only if enabled for that target.
 */
function onAttention(event: AttentionEvent, os: boolean, targetId: string = 'local'): void {
  const front = windowRegistry.lastFocused();
  if (front && front.ctx.targetId === targetId && windowInFront()) { windowSend.toOwner(front.ctx, 'lair:attention', event); return; }
  const page = windowRegistry.lastFocused(targetId);
  if (page) {
    const badge = titleBadges.get(targetId);
    if (badge === undefined || ATTENTION_RANK[event.kind] < ATTENTION_RANK[badge]) { titleBadges.set(targetId, event.kind); applyTitleBadge(); }
    if (process.platform === 'win32' && ATTENTION_RANK[event.kind] === 0) page.window.flashFrame(true);
  }
  if (!os) return;
  osAttention.show(event, ATTENTION_RANK[event.kind], targetId);
}

/**
 * Dock badges show the attention count without prompting for permission, independently of notification settings.
 * Clear the badge at zero.
 */
const attentionCounts = new Map<string, number>();
function onAttentionCount(count: number, targetId: string = 'local'): void {
  attentionCounts.set(targetId, count);
  computers.changed();
  if (process.platform === 'darwin' || process.platform === 'linux') app.setBadgeCount([...attentionCounts.values()].reduce((sum, value) => sum + value, 0));
}

// provider-key-ipc.ts manages connected account keys, IPC, remote storage and cleanup.
const { sendProviderKeys, providerKeyState, registerProviderKeyIpc, storeProviderKeyFromRemote, pruneProviderKeys, setProviderKey, clearProviderKey } = createProviderKeyIpc({
  dataDirectory, handle: ipc.handle, remote: ipc.remote, backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(),
  backendClosing: () => lifecycle.backendClosing() });

/** Resolve an app action sender to its current origin via app-action-origin.ts, rechecking the remote registry. */
const appActionOrigin = createAppActionOrigin({ doorEpochs, remoteHost: () => remoteHost });

// MCP secrets and login URLs (mcp-secret-keys.ts).
const { sendMcpSecrets, registerMcpSecretIpc, pruneMcpSecrets, storeMcpSecrets, openMcpOAuthUrl, mcpSecretState, setMcpSecret, clearMcpSecret } = createMcpSecretKeys({
  dataDirectory, handle: ipc.handle, remote: ipc.remote, backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(),
  backendClosing: () => lifecycle.backendClosing() });

// screen-command-wait.ts waits for AI screen command replies.
const screenWait = createScreenCommandWait({ targetId: 'local', lastFocused: windowRegistry.lastFocused, pages: windowRegistry.pages, isLive: windowRegistry.isLive, fromSender: windowRegistry.fromSender,
  toOwner: windowSend.toOwner, onRemove: windowRegistry.onRemove, pageUrl, handle: ipc.handle,
  sendToDevice: (id, call, target) => (remoteHost ? remoteHost.sendAppCommand(id, call, target) : screenWait.remoteSent(id, false)) });

/**
 * Type the main-process command table by all IDs with runs 'main' so omissions fail type checking.
 * Share handlers between app menu clicks and the renderer palette (lair:run-menu-command). Quit uses requestQuit.
 */
const MAIN_ACTIONS: Record<MainCommandId, () => void> = {
  'close-window': () => { const current = mainWindow.current(); if (current && !current.isDestroyed()) current.close(); },
  'open-work-window': () => createWindow(),
  'new-window': () => mainWindow.openWindow(),
  ...uiZoom.actions,
  backup: () => { void records.backupRecords(); },
  restore: () => { void records.restoreRecords(); },
  'import-lair': () => { void records.importLairRecords(); },
  diagnostics: () => showDiagnostics(),
  'log-folder': () => openLogFolder(),
  restart: () => { void restart().catch(error => {
    void ownedMessageBox({ type: 'error', message: t('desktop.restart.failedTitle'),
      detail: error instanceof Error ? error.message : String(error), buttons: [t('desktop.dialog.back')] });
  }); },
  quit: () => { void requestQuit(undefined, 'menu'); },
};

/** Rebuild the menu for the current mode when device shortcuts in <app data>/keybindings.json change. */
const keybindings = createKeybindingStore({ dataDirectory, mac: process.platform === 'darwin', toAll: windowSend.toAll, onChange: () => appMenu.setAppMenu(menuMode()) });
/** Supply app-menu.ts with handlers, command dispatch, find signals, focused target connection state and effective shortcuts. */
const appMenu = createAppMenu({
  mainActions: MAIN_ACTIONS,
  keys: () => keybindings.effective(),
  sendCommand,
  sendFind,
  guestState: () => connections.state(frontTarget()),
  computers: () => computers.list(),
  openComputerWindow: targetId => { void mainWindow.openTargetWindowFrom(windowRegistry.lastFocused()?.ctx ?? null, targetId); },
});
/** targets/computers-ipc.ts lists and disconnects computers and signals changes. Refresh the focused window's computer submenu on changes. */
const computers = createComputers({ handle: ipc.handle, connections, themeTransfer: themeCustom.transfer, hosts: () => (existsSync(join(dataDirectory, 'remote-client.json')) ? guestModule().readGuestConfig(dataDirectory).hosts : []),
  attentionCount: targetId => attentionCounts.get(targetId) ?? 0, viewers: hostId => windowRegistry.pages(hostId).length, send: windowSend, listChanged: () => mainWindow.refreshMenu(), log: line => logLine('main', line) });
const aiComputers = computers.aiRoute;

/** Share close requests and preparation replies across local and guest modes. */
function registerWindowControlIpc(): void {
  // When there is no tab to close, Cmd+W takes the same path as the window close button.
  // Close only the sender's window.
  ipc.on('lair:close-window', event => { windowOf(event)?.close(); });
  // Any registered work page may request quit from Settings with the same confirmation as the app menu.
  ipc.on('lair:quit-app', event => { if (windowRegistry.fromSender(event)) void requestQuit(undefined, 'screen'); });
  // Run palette commands through menu handlers only for trusted windows and IDs present in the current mode's menu.
  // Shared registration also enables the palette in remote windows.
  ipc.on('lair:run-menu-command', (event, id: unknown) => {
    // Select allowed menu commands based on the registered sender's local or remote target.
    const page = windowRegistry.fromSender(event);
    if (!page || typeof id !== 'string' || !(MAIN_COMMANDS as readonly string[]).includes(id)) return;
    if (!menuCommandIds(page.targetId === 'local' ? 'local' : 'remote').has(id as CommandId)) return;
    MAIN_ACTIONS[id as MainCommandId]();
  });
  uiZoom.registerIpc(ipc);
  themeCustom.registerIpc(ipc);
  // Require matching preparation ID, window and frame for the registered sender's close reply.
  ipc.on('lair:close-ready', (event, id: unknown, error: unknown) => {
    const preparation = lifecycle.closePreparation(windowRegistry.fromSender(event)?.contentsId);
    if (!preparation || id !== preparation.id || event.sender !== mainWindow.screenOf(preparation.owner)
      || event.senderFrame !== preparation.frame) return;
    preparation.finish(error === undefined ? undefined : new Error(typeof error === 'string' && error ? error.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') : t('desktop.close.draftFailed')));
  });
}

/** Resolve OS picker paths. Linux GTK and portal dialogs can return nonexistent typed paths. Explain ENOENT and preserve other errors such as permission failures. */
class PickedPathMissing extends Error {}
function pickedRealPath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new PickedPathMissing(t('desktop.pick.missing', { path }));
    throw error;
  }
}
claimInstance({ dataDirectory, appBuild, startInstance, initUiLanguage });

/** Use the same startup order for initial and transferred locks. Acquire the Mac data lock, check the previous backend, then write data and start. */
function startInstance(): void {
  const pendingBootLines: string[] = [];
  const beginHostDataWrites = (): void => {
    writeInstanceRecord(dataDirectory, appBuild);
    cleanStaleQuitRequests(dataDirectory);
    if (!needsMacDataLock) decideUiTheme(dataDirectory);
    // Only the single-instance lock holder writes the app log.
    openAppLog(dataDirectory);
    for (const line of pendingBootLines.splice(0)) logLine('main', line);
    const system = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform;
    logLine('main', `Lair 시작 · ${app.getVersion()} · ${app.isPackaged ? '설치 버전' : '개발 실행'}${launchIdArgument ? ' · 다시 시작한 실행' : ''}`
      + ` · Chromium ${process.versions.chrome} · Node ${process.versions.node}`
      + ` · ${system} ${process.getSystemVersion()} ${process.arch} · 데이터 폴더 ${dataDirectory} · 시간대 ${utcOffset()}`);
    if (droppedAgentEnv.length) logLine('main', `물려받은 에이전트 세션 변수를 지움: ${droppedAgentEnv.join(', ')}`);
  };
  if (!needsMacDataLock) beginHostDataWrites();
  // Log uncaught exceptions after registration and suppress Electron's default dialog.
  // With only Electron's handler, a synchronous error dialog blocks the main process and remote requests on unattended hosts.
  // An additional empty handler suppresses the dialog.
  process.on('uncaughtExceptionMonitor', (error, origin) =>
    reportMainError('주 프로세스', `${origin} · ${error instanceof Error ? error.stack ?? error.message : String(error)}`));
  process.on('uncaughtException', () => {
    // Intentionally empty because the monitor above handles logging.
  });
  app.on('child-process-gone', (_event, details) => {
    // Backend and speech processes log their own exits.
    // The serviceName supplied to fork arrives as name. The event's serviceName is internal, e.g. node.mojom.NodeService.
    if (details.reason === 'clean-exit' || details.name === 'Lair Backend' || details.name === 'Lair Speech') return;
    const label = details.name ?? details.serviceName;
    const service = label && label !== details.type ? `(${label})` : '';
    reportMainError('보조 프로세스', `${details.type}${service} 프로세스가 사라졌어`
      + `(${details.reason}, 종료 코드 ${details.exitCode}).`);
  });
  registerSecondInstance({
    dataDirectory,
    logLine,
    createWindow: () => createWindow(),
    requestQuit,
    appBuild,
    quitInFlight: () => lifecycle.quitInFlight(),
    backupRecordsTo: target => records.backupRecordsTo(target),
  });
  app.on('activate', () => { if (app.isReady()) createWindow(); });
  app.on('window-all-closed', () => { /* Keep work independent of window lifetime. */ });
  app.on('will-quit', finalCleanup);
  app.on('before-quit', event => {
    if (!lifecycle.closed()) { event.preventDefault(); void requestQuit(undefined, 'before-quit'); return; }
    // Skip detached window restoration before windows close even for confirmed update, guest and restart exits.
    for (const browser of mainWindow.previewBrowsers()) browser.surface.closing(true);
  });
  // Retry previous backend checks for 10 seconds. If still running or unknown, prompt without automatically killing the process.
  const resolvePreviousBackend = async (lock: DataLock): Promise<void> => {
    let result = await checkPreviousBackend(lock);
    while (result.state !== 'clear') {
      const { entry, state } = result;
      await app.whenReady();
      initUiLanguage();
      // Handlers registered at ready exit with code 0 without cleanup on signals here. Exit releases the lock and next launch rechecks the backend record.
      const recheckButton = t('desktop.boot.recheck');
      const clearButton = t('desktop.boot.clearAndOpen');
      const buttons = state === 'unknown' ? [recheckButton, clearButton, t('desktop.boot.quit')] : [recheckButton, t('desktop.boot.quit')];
      const detail = state === 'alive'
        ? t('desktop.boot.prevAlive', { pid: entry.pid, at: String(entry.recordedAt) })
        : t('desktop.boot.prevUnknown', { pid: entry.pid, at: String(entry.recordedAt) });
      const { response } = await startupMessageBox({ type: 'warning', message: t('desktop.boot.prevBackendTitle'), detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true })
        .catch(() => ({ response: buttons.length - 1 }));
      const choice = buttons[response];
      if (choice === recheckButton) { result = await checkPreviousBackend(lock); continue; }
      if (choice === clearButton) {
        if (!forgetPreviousBackend(lock, entry)) { result = await checkPreviousBackend(lock); continue; }
        // Buffer this entry until beginHostDataWrites opens the app log to avoid losing it.
        pendingBootLines.push(`이전 실행부(pid ${entry.pid}, 기록 ${entry.recordedAt}, 식별자 ${entry.id})의 종료를 확인하지 못한 채 사용자가 기록을 지우고 열기를 골랐어(종료 확인 아님).`);
        return;
      }
      app.exit(1);
      await new Promise<never>(() => undefined);
    }
  };
  const macLockReady = needsMacDataLock
    ? acquireDataLock(dataDirectory).then(lock => { lifecycle.setDataLock(lock); })
    : Promise.resolve();
  // Before changing data, stop startup if a previous backend is still alive or its exit cannot be verified. Never kill it automatically.
  const bootReady = needsMacDataLock ? macLockReady.then(async () => { await resolvePreviousBackend(lifecycle.dataLock()!); lifecycle.openStartupGate(); beginHostDataWrites(); }) : Promise.resolve();
  // Apply any saved restore plan before starting the backend.
  const restoring = bootReady.then(async () => {
    try {
      return await applyRestorePlan(dataDirectory);
    } catch (error) {
      return { ok: false, message: systemText('desktopSystem.records.restorePlanFailed', { error: error instanceof Error ? error.message : String(error) }) };
    }
  });
  void app.whenReady().then(async () => {
    // Register shutdown signals after ready because Electron overwrites earlier handlers.
    lifecycle.watchSystemSignals();
    // Resolve language before lock or update dialogs. registerUiLanguageIpc rereads settings after possible restore.
    initUiLanguage();
    // Replace Electron's Dock icon in development. Packaged builds use the bundled icns.
    if (process.platform === 'darwin' && !app.isPackaged) {
      try { app.dock?.setIcon(macDevDockIconPath()); } catch { /* Ignore cosmetic icon failures. */ }
    }
    try {
      await bootReady;
    } catch (error) {
      const message = error instanceof DataLockError ? error.message : (error instanceof Error ? error.message : String(error));
      console.error(`Lair data lock failed: ${message}`);
      // Nothing started and no lock was acquired. Signals during the dialog exit with code 0 without cleanup.
      await startupMessageBox({ type: 'error', message: t('desktop.boot.lockFailed'), detail: wireLocal(wireOf(error), message) }).catch(() => undefined);
      app.exit(1);
      return;
    }
    const restored = await restoring;
    // Create the update manager even for guests. Exit before window creation if the updater is replacing the app.
    if (!await updateHealth.startAppUpdates()) return;
    if (restored) console.log(`Lair restore ${restored.ok ? 'ok' : 'failed'} ${restored.message}`);
    if (restored?.ok) logLine('main', '기록 백업에서 복원했어.');
    else if (restored) reportMainError('복원', restored.message);
    // Retain restore results for reconnecting devices via app.lastRestore.
    if (restored) writeLastRestore(dataDirectory, restored);
    // Use the same header commands as the palette with cmux default shortcuts.
    // Register equivalent Ctrl shortcuts on Windows even without a menu bar.
    mainWindow.registerSettingsIpc();
    // Initialize UI language and IPC before windows, menus and backend. Always start local backend, IPC, terminals, remote endpoint and HostKeeper even for a remote first window.
    registerUiLanguageIpc();
    keybindings.registerIpc(ipc);
    mainWindow.startTray();
    updateHealth.registerUpdateIpc();
    registerProviderKeyIpc();
    registerMcpSecretIpc();
    appMenu.setAppMenu('local');
    let requestGate!: ReturnType<typeof createRequestGate>;
    // Include appAction only for app action calls. Apply the same gate and postprocessing.
    const appRequest = async (origin: Origin, request: unknown, appAction?: AppActionGateOptions): Promise<unknown> => {
      const candidate = request as { kind?: unknown; engine?: unknown; action?: unknown; accountId?: unknown; os?: unknown } | null;
      // Only the main process supplies the remote outside-workspace setting and device ID for document previews.
      // Strip device-supplied values. The backend rejects remote outside documents without this metadata.
      if (candidate && candidate.kind === 'source-view' && candidate.action === 'document') {
        const marked = candidate as { remoteOutsideOk?: boolean; byDevice?: string };
        delete marked.remoteOutsideOk; delete marked.byDevice;
        if (origin.kind === 'remote') { marked.remoteOutsideOk = remoteHost?.outsideFilesEnabled === true; marked.byDevice = origin.deviceId; }
      }
      const result = await requestGate.appRequest(origin, request, appAction);
      publishRequestEvents({ toLocal, toRemote: (channel, change) => remoteHost?.sendAppEvent(channel, [change]) }, origin, candidate?.kind, result);
      // Grok 1.0.41 opens the default browser on login. Only reopen on explicit request.
      // Remote logins open on the initiating device, never on the host.
      if (origin.kind === 'window' && candidate?.kind === 'engine-login' && candidate.action === 'open') {
        const engine = String((request as { engine?: unknown }).engine);
        const pattern = LOGIN_PAGES.get(engine);
        const url = (result as Snapshot).engines?.[engine as keyof Snapshot['engines']]?.login?.url;
        // The displayed URL and code allow manual login if opening the browser fails.
        if (pattern && typeof url === 'string' && pattern.test(url)) {
          await shell.openExternal(url);
        }
      }
      // For additional accounts, Claude and Grok open the browser themselves. The app handles reopening.
      // The Codex app server leaves device login to the app. Open only start URLs under https://auth.openai.com/.
      if (origin.kind === 'window' && candidate?.kind === 'account-login' && (candidate.action === 'open' || candidate.action === 'start')) {
        const id = String((request as { accountId?: unknown }).accountId);
        for (const [engine, info] of Object.entries((result as Snapshot).engines ?? {})) {
          if (candidate?.action === 'start' && engine !== 'codex') continue;
          const url = info?.accounts?.find(item => item.id === id)?.login?.url;
          const pattern = ACCOUNT_LOGIN_PAGES.get(engine);
          if (pattern && typeof url === 'string' && pattern.test(url)) {
            await shell.openExternal(url);
          }
        }
      }
      // Send one test notification on enable so macOS prompts at that moment. Include the reason on rejection.
      if (candidate?.kind === 'set-notifications' && (request as { os?: unknown }).os === true) {
        const problem = await confirmNotifications();
        // Short app action replies ({ ok: true, ... }) omit notifications. Add only the notification state when missing.
        if (problem && result && typeof result === 'object') {
          const shaped = result as { notifications?: { problem?: string } };
          if (shaped.notifications && typeof shaped.notifications === 'object') shaped.notifications.problem = problem;
          else shaped.notifications = { problem };
        }
      }
      return result;
    };
    computers.bindLocal({ appRequest, callBackend, fromSender: windowRegistry.fromSender });
    ipc.handle('lair:restart', async () => { await restart(); });
    registerWindowControlIpc();
    // Share session-history.ts history reads and draft saves between remote handlers and AI app actions.
    const sessionHistory = registerSessionHistory({ handle: ipc.handle, callBackend, remoteOptions: origin => remoteOptions(origin, requestGate.backendBeforePost(origin)), isQuitting: () => lifecycle.quitting(),
      isBackendClosing: () => lifecycle.backendClosing() || backendProcess.closedNormally(), fromSender: windowRegistry.fromSender, toLocal,
      sendDraftChanged: (sessionId, draft, exceptDeviceId, temporary) => { remoteHost?.sendAppEvent('lair:draft-changed', [sessionId, draft], undefined, exceptDeviceId, temporary ? {} : undefined); },
      computers: () => computers.list() });
    const notes = registerNotes({ handle: ipc.handle, callBackend: request => callBackend(request), callRemote: (request, origin) => callBackend(request, remoteOptions(origin, requestGate.backendBeforePost(origin))),
      beforeChange: () => { if (lifecycle.backendClosing() || backendProcess.closedNormally()) throw new Error(t('desktop.quitting')); },
      fromSender: windowRegistry.fromSender, toLocal,
      sendAppEvent: (channel, change, exceptDeviceId) => { remoteHost?.sendAppEvent(channel, [change], undefined, exceptDeviceId); } });
    const fileInputs = registerFileInputs({ trusted, handle: ipc.handle, callBackend, windowOf, isQuitting: () => lifecycle.quitting(),
      selectedFolders: () => selectedFolders, dataDirectory,
      browserImage: (event, source) => browserImageOf(event.sender, source) });
    const filePreview = registerPreviewIpc({ handle: ipc.handle, callBackend, isQuitting: () => lifecycle.quitting(), mainPid: () => mainWindow.currentContents()?.getOSProcessId() });
    // Skip optional library thumbnails while the backend is down
    // to avoid a connection error notification for every card.
    const thumbnails = registerThumbnails({ handle: ipc.handle, callBackend, isQuitting: () => lifecycle.quitting() || Boolean(backendProcess.failure()), raster: filePreview.raster });
    // Apply thumbnail source checks to library video previews and viewer playback.
    registerMedia({ handle: ipc.handle, callBackend, isQuitting: () => lifecycle.quitting() || Boolean(backendProcess.failure()) });
    // Expose only the folder of an HTML file that passed the same source checks to the viewer canvas.
    registerCanvas({ handle: ipc.handle, callBackend, isQuitting: () => lifecycle.quitting() || Boolean(backendProcess.failure()), dataDir: dataDirectory });
    fileOutput = registerFileOutput({ trusted, handle: ipc.handle, callBackend, windowOf,
      isClosing: () => lifecycle.quitting() || lifecycle.backendClosing() });
    // Copy and save browser evidence captures via src/desktop/capture-output.ts.
    const captureOutput = registerCaptureOutput({ handle: ipc.handle, isQuitting: () => lifecycle.quitting(), callBackend, windowOf, fileOutputBusy: () => fileOutput?.isBusy() === true });
    // Read one engine-reported rules file. The backend verifies it against the request history.
    ipc.handle('lair:read-rule-file', async (_event, sessionId: unknown, turnId: unknown, path: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'read-rule-file', sessionId, turnId, path });
    });
    // For workspace rule edits, the backend checks reporting, workspace containment and version.
    ipc.handle('lair:write-rule-file', async (_event, sessionId: unknown, turnId: unknown, path: unknown, version: unknown, text: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'write-rule-file', sessionId, turnId, path, version, text });
    });
    // Read, save and apply shared rules and handle external edits. The backend validates request shape and target file.
    ipc.handle('lair:common-rules', async (_event, action: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'common-rules', action });
    });
    // List, read, edit and forget Claude auto memory. The backend checks reported folder, filename and version.
    ipc.handle('lair:memory', async (_event, action: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'memory', action });
    });
    // List and save shared Lair memory and process candidates. The backend checks shape, version and limits.
    ipc.handle('lair:common-memory', async (_event, action: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'common-memory', action });
    });
    // List, read and edit project instructions. The backend checks project registration, filename and version.
    ipc.handle('lair:project-rules', async (_event, action: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'project-rules', action });
    });
    // The backend validates paths and runs Git for the changes view. Reverting new untracked files moves them to trash here.
    const changesAction = async (action: unknown, remote?: CallBackendOptions): Promise<unknown> => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      const result = await callBackend({ kind: 'changes', action }, remote) as ChangesResult;
      if (!result.trash) return result;
      const moved = await trashApproved(result.trash);
      if (!moved.trashed) throw new Error(t('desktop.trash.failed', { reason: moved.reason ?? '' }).trim());
      return callBackend({ kind: 'changes', action: { kind: 'list', folder: (action as { folder?: unknown }).folder } }, remote && { ...remote, remoteBeforePost: undefined });
    };
    ipc.handle('lair:changes', async (_event, action: unknown) => changesAction(action));
    // The backend validates directories and paths for the project tree, quick open, content search and quick editor.
    // For trash, the backend only validates. trashApproved moves files as for changes view reverts.
    // extra carries app action envelope fields sentFrom and appAction. Always derive actor from the origin.
    const projectFilesAction = async (action: unknown, remote?: CallBackendOptions): Promise<unknown> => {
      const result = await callBackend({ kind: 'project-files', action }, remote) as ProjectFilesResult;
      if (!result.trash) return result;
      const { trash, ...rest } = result;
      const moved = await trashApproved(trash);
      return { ...rest, trashed: moved.trashed, ...(moved.reason ? { reason: moved.reason } : {}) };
    };
    ipc.handle('lair:project-files', async (_event, action: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return projectFilesAction(action);
    });
    // List and open external editors via src/desktop/editor-ipc.ts.
    registerEditorIpc({ handle: ipc.handle, callBackend });
    // Search past requests and results. The backend validates the query.
    ipc.handle('lair:search-sessions', async (_event, query: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'search-sessions', query });
    });
    // Generate diagnostics and save via the file-output dialog.
    ipc.handle('lair:build-diagnostics', async (_event, sections: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'build-diagnostics', sections });
    });
    // Fetch only nearby requests when navigating to older turns. The backend validates values.
    ipc.handle('lair:session-turns', async (_event, sessionId: unknown, turnIds: unknown, withRecords?: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'session-turns', sessionId, turnIds, ...(withRecords === true ? { withRecords } : {}) });
    });
    // The backend checks library listing scope and paths against the workspace root.
    ipc.handle('lair:list-workspace-files', async (_event, scope: unknown, query: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      return callBackend({ kind: 'list-workspace-files', scope, query });
    });
    // Require an OS-picked root from this window for other folders. The backend checks real path containment.
    ipc.handle('lair:list-folder', async (_event, request: unknown) => {
      if (lifecycle.quitting()) throw new Error(t('desktop.quitting'));
      const v = request !== null && typeof request === 'object' ? request as Record<string, unknown> : {};
      if (!isChosenFolder(v.root)) throw new Error(systemText('desktopSystem.fileInput.folderNotChosen'));
      return callBackend({ kind: 'list-folder', root: v.root, path: v.path, query: v.query });
    });
    // Watch a workspace folder only while its library view is open. Stop when scope clears.
    // Likewise watch a displayed project file. page-watch.ts routes events only to the subscribing window:<id> page.
    const pageWatch = registerPageWatch({ handle: ipc.handle, callBackend: request => callBackend(request), quitting: () => lifecycle.quitting(), fromSender: windowRegistry.fromSender, entry: windowRegistry.entry,
      lastFocused: windowRegistry.lastFocused, toOwner: windowSend.toOwner });
    // app-setting-actions.ts handles settings, status and old history folders after restore. Shortcuts use the capture overlay registered by boards below.
    const appSetting = registerAppSettingActions({ handle: ipc.handle, callBackend,
      remoteOptions: origin => remoteOptions(origin, requestGate.backendBeforePost(origin)),
      isQuitting: () => lifecycle.quitting(), log: line => logLine('main', line),
      updateManager: () => updateHealth.manager(), uiTheme: () => mainWindow.themeState(), closeBehavior: () => mainWindow.closeBehavior(),
      setCloseBehavior: mode => mainWindow.setCloseBehavior(mode), captureShortcut: { state: () => boards.captureShortcut.state(), set: input => boards.captureShortcut.set(input) },
      captureAi: () => boards.captureShortcut.ai,
      outputs: () => ({
        saveFile: request => fileOutput!.saveForAi(request),
        captureOutput,
        addBoardImage: (origin, boardId, path) => boards.addImageFile(origin, boardId, path),
        records: records.ai,
        browser: tabId => typeof tabId === 'string' ? mainWindow.browserOfTab(tabId) : undefined,
        browserExtras: {
          copies: browserIpcDeps.copies,
          pages: windowRegistry.pages,
          lastFocused: windowRegistry.lastFocused,
          previewBrowserFor: mainWindow.previewBrowserFor,
        },
        clearProviderKey, clearMcpSecret,
        setProviderKey, setMcpSecret,
      }),
      registerRemote, remoteHost: () => remoteHost, themeStage: themeCustom.stageAsset,
      themePackageAction: themeCustom.packageActions.ai,
      dataDirectory, providerKeyState, mcpSecretState });
    // Notify this window and remote devices using host dictation of status changes.
    const speechParts = registerSpeech({ handle: ipc.handle, reportError: reportMainError, publish: status => {
      toLocal('lair:speech-status', [status]);
      remoteSpeechChanged();
      remoteHost?.sendAppEvent('remote:speech-status', [status]);
    } });
    // Open terminals only inside the workspace or folders selected via the picker during this run.
    // Also allow trusted external projects until unregistered.
    const workspaceOrProjectFolder = workspaceOrProjectFolderOf({ callBackend, insideFolder, dataDirectory });
    // Register preview browser IPC once. The requesting page's local or remote target selects the conversation for tab copies.
    const browserIpcDeps = createBrowserIpcDeps({ ipc, previewBrowserFor: mainWindow.previewBrowserFor, callBackend, attachBuilt: fileInputs.attachBuiltFromWindow, remoteAttachBuilt,
      sourceOf: windowRegistry.fromSender, connectionOf: hostId => connections.get(hostId) });
    registerBrowserIpc(browserIpcDeps);
    ipc.handle('lair:open-log-folder', () => { openLogFolder(); });
    records.registerIpc();
    // Handle copy buttons for code, setup commands and diagnostics here. Keep all web permissions denied.
    ipc.handle('lair:copy-text', async (_event, text: unknown) => {
      if (typeof text !== 'string' || text.length > MAX_COPY_TEXT) throw new Error(t('desktop.copy.invalid'));
      await clipboard.writeText(text);
    });
    // Apply single-folder selection rules to each folder selected when adding projects.
    // Linux portals can ignore defaultPath. Trust only returned real paths, warn once for missing paths and return the rest.
    ipc.handle('lair:choose-folders', async (event, purpose: unknown) => {
      if (purpose !== 'project') return [];
      const chosen = await dialog.showOpenDialog(windowOf(event)!, { title: t('desktop.pick.workFolder'), properties: ['openDirectory', 'multiSelections'] });
      if (chosen.canceled || !chosen.filePaths.length) return [];
      const directories = new Set<string>();
      let missing: PickedPathMissing | undefined;
      for (const path of chosen.filePaths.slice(0, 50)) {
        try { directories.add(pickedRealPath(path)); }
        catch (error) { if (!(error instanceof PickedPathMissing)) throw error; missing ??= error; }
      }
      if (missing) await ownedMessageBox({ type: 'warning', buttons: [t('desktop.dialog.ok')], message: missing.message }, windowOf(event));
      for (const directory of directories) selectedFolders.add(directory);
      return [...directories];
    });
    screenWait.registerReply();
    // Return only the selected engine executable path. The backend validates and saves it.
    // Preserve links and aliases across version changes. Show hidden folders like ~/.local/bin and allow browsing inside macOS .app bundles.
    registerFilePicks({ handle: ipc.handle, windowOf, pickedRealPath, PickedPathMissing, selectedFolders });
    // Route desktop guest calls through window handlers using the phone protocol's permission groups.
    const backendCall = (build: (...args: unknown[]) => unknown) => (origin: Origin, args: unknown[]) => callBackend(build(...args), remoteOptions(origin, requestGate.backendBeforePost(origin)));
    // Notify windows and remote devices except the sender once per successful board mutation using its result.
    // Include the requesting window for capture and region selection cards because it receives results via notifications.
    // Pin sourceOf at entry through async notification. Exclude only that page when notifying other windows on the same target.
    const boards = registerBoard({ handle: ipc.handle, on: ipc.on, dataDirectory, log: line => logLine('main', line),
      showCaptureShortcuts, appKeys: () => keybindings.effective(),
      captureFiles: { page: join(__dirname, '../capture/overlay.html'), preload: join(__dirname, '../capture/overlay-preload.cjs') },
      callBackend: (request, origin) => callBackend(request, remoteOptions(origin, requestGate.backendBeforePost(origin))),
      isClosing: () => lifecycle.backendClosing() || backendProcess.closedNormally() || lifecycle.quitting(),
      isBackendClosing: () => lifecycle.backendClosing() || backendProcess.closedNormally(),
      sourceOf: event => windowRegistry.fromSender(event), browserOf: event => mainWindow.previewBrowserFor(event.sender), previewBrowsers: mainWindow.browserRoutes.all,
      frontPage: () => windowRegistry.lastFocused()?.ctx ?? null, connectionOf: hostId => connections.get(hostId), send: windowSend,
      publish: (origin, change, toSender, notifyAll, source) => {
        const from = origin.kind === 'window' && !toSender && !notifyAll ? source : null;
        toLocal('lair:boards-changed', [change], from ? { except: from } : undefined);
        remoteHost?.sendAppEvent('lair:boards-changed', [change], undefined, !notifyAll && origin.kind === 'remote' ? origin.deviceId : undefined);
      } });
    registerBoardProtocol(dataDirectory);
    registerThemeProtocol(join(dataDirectory, 'themes'));
    disposeCaptureShortcut = boards.captureShortcut.dispose;
    guestBoardBusy = boards.guestBusy;
    boards.captureShortcut.start();
    const canvas = createRemoteCanvas({ callBackend, remoteOptions, remoteOutsideGate, assertRemoteRegistryContext, outsideFilesEnabled: () => remoteHost?.outsideFilesEnabled });
    const pc = createPcChannels({ dataDirectory, log: line => logLine('main', line), callBackend, remoteOptions, remoteOutsideGate, remoteTempMark, assertRemoteRegistryContext, picked, pcPresence, theme: themeCustom.remote,
      window: () => mainWindow.currentLocal(), thumbnail: (target, options) => thumbnails.thumbnail(target, options), fillSvg: preview => filePreview.fillSvg(preview), speech: request => speechParts.handle(request),
      importFiles: (sessionId, paths, uploadId, beforeCommit, remote) => fileInputs.importFiles(sessionId, paths, uploadId, beforeCommit, remote),
      fileOutput: () => fileOutput, terminals: () => terminals, requestGate: () => requestGate });
    const remoteChannels: Record<string, { run: (origin: Origin, args: unknown[]) => Promise<unknown> }> = {
      'lair:request': { run: (origin, [request]) => appRequest(origin, request) },
      'remote:app-command-reply': { run: async (origin, [callId, result]) => { if (origin.kind === 'remote') screenWait.remoteReply(origin, callId, result); } },
      // Reserve add-image, capture, region selection and drag for local windows. Remote images use uploads with purpose 'board'.
      ...Object.fromEntries(BOARD_REMOTE_CHANNELS.map(channel => [channel, { run: (origin: Origin, args: unknown[]) => boards.run(origin, channel, args) }])),
      'lair:save-draft': { run: (origin, [sessionId, text, revision]) => sessionHistory.saveDraftFrom(origin, sessionId, text, revision) },
      'lair:notes-list': { run: backendCall(() => ({ kind: 'notes-list' })) },
      'lair:note-read': { run: backendCall(id => ({ kind: 'note-read', id })) },
      'lair:notes-search': { run: backendCall(query => ({ kind: 'notes-search', query })) },
      ...notes.channels,
      'lair:session-state': { run: (origin, [sessionId, turnLimit, known, records, recordScope]) => callBackend({ kind: 'session-state', sessionId, turnLimit, known, records, ...(recordScope === 'view' || (typeof recordScope === 'object' && recordScope !== null) ? { recordScope } : {}) },
        remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:session-turns': { run: (origin, [sessionId, turnIds, extra]) => callBackend({ kind: 'session-turns', sessionId, turnIds, ...(extra === true ? { withRecords: extra } : { aiRead: extra }) },
        remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:read-handoff': { run: backendCall((sessionId, turnId) => ({ kind: 'read-handoff', sessionId, turnId })) },
      'lair:read-compaction': { run: backendCall((sessionId, compactionId) => ({ kind: 'read-compaction', sessionId, compactionId })) },
      'lair:read-delegation': { run: backendCall((sessionId, delegationId) => ({ kind: 'read-delegation', sessionId, delegationId })) },
      'lair:read-delivery': { run: backendCall((sessionId, turnId) => ({ kind: 'read-delivery', sessionId, turnId })) },
      'lair:read-rule-file': { run: backendCall((sessionId, turnId, path) => ({ kind: 'read-rule-file', sessionId, turnId, path })) },
      'lair:write-rule-file': { run: backendCall((sessionId, turnId, path, version, text) => ({ kind: 'write-rule-file', sessionId, turnId, path, version, text })) },
      'lair:common-rules': { run: (origin, [action]) => remoteCommonRules(origin, action, next => backendCall(item => ({ kind: 'common-rules', action: item }))(origin, [next])) },
      'lair:memory': { run: backendCall(action => ({ kind: 'memory', action })) },
      'lair:common-memory': { run: backendCall(action => ({ kind: 'common-memory', action })) },
      'lair:project-rules': { run: (origin, [action]) => callBackend({ kind: 'project-rules', action },
        remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:project-files': { run: (origin, [action]) => projectFilesAction(action, remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:changes': { run: (origin, [action]) => changesAction(action, remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:search-sessions': { run: (origin, [query, offset, aiRead]) => callBackend({ kind: 'search-sessions', query, aiRead, ...(typeof offset === 'number' ? { offset } : {}) },
        remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:find-in-session': { run: (origin, [sessionId, query]) => callBackend({ kind: 'find-in-session', sessionId, query },
        remoteOptions(origin, requestGate.backendBeforePost(origin))) },
      'lair:build-diagnostics': { run: backendCall(sections => ({ kind: 'build-diagnostics', sections })) },
      'lair:list-workspace-files': { run: backendCall((scope, query) => ({ kind: 'list-workspace-files', scope, query })) },
      // Apply remote outside-file settings and audit checks when browsing other folders outside the workspace.
      'lair:list-folder': { run: async (origin, [request]) => {
        const v = request !== null && typeof request === 'object' ? request as Record<string, unknown> : {};
        if (origin.kind === 'window' && !isChosenFolder(v.root)) throw new Error(systemText('desktopSystem.fileInput.folderNotChosen'));
        const listing = await callBackend({ kind: 'list-folder', root: v.root, path: v.path, query: v.query }, remoteOptions(origin)) as { outside?: true; path?: unknown };
        remoteOutsideGate(origin, { outside: listing.outside, path: listing.path });
        return listing;
      } },
      'lair:attach-folder-files': { run: async (origin, [sessionId, root, paths, appMarker]) => {
        if (origin.kind === 'window' && !(appMarker instanceof AppActionAttachMarker) && !isChosenFolder(root)) throw new Error(systemText('desktopSystem.fileInput.folderNotChosen'));
        if (origin.kind === 'remote') {
          // Check root against the workspace with the backend's listing rules using path=root.
          const probe = await callBackend({ kind: 'list-folder', root, path: root }, remoteOptions(origin)) as { outside?: true; path?: unknown };
          remoteOutsideGate(origin, { outside: probe.outside, path: probe.path });
        }
        const remoteAttach = origin.kind === 'remote' ? () => { assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId); origin.accept(); } : undefined;
        return fileInputs.attachFolderFiles(sessionId, root, paths, attachMark(origin, appMarker), remoteAttach);
      } },
      'lair:list-session-files': { run: backendCall((sessionId, filter) => ({ kind: 'list-session-files', sessionId, filter })) },
      'lair:list-file-sessions': { run: backendCall(() => ({ kind: 'list-file-sessions' })) },
      'lair:remove-unused-files': { run: backendCall(targets => ({ kind: 'remove-unused-files', targets })) },
      'lair:attach-text': { run: (origin, [sessionId, name, text, appMarker]) => fileInputs.attachText(sessionId, name, text, attachMark(origin, appMarker)) },
      ...pc,
      ...canvas.channels,
      // Serve temporary chat exports, note exports and version copies via /lair/download. host-admin below handles remote host settings.
      ...createDownloadChannels({ dataDirectory, callRemote: (request, origin) => callBackend(request, remoteOptions(origin)),
        versionText: which => systemText(which === 'unknown' ? 'desktopSystem.output.versionUnknown' : 'desktopSystem.output.versionContent'), log: line => logLine('main', line) }),
      ...createHostAdminChannels({ handle: (action, deviceId) => remoteHost!.handle(action, { kind: 'device', deviceId }), cli: () => lairDoor?.cli }),
      // For remote restart, update and history restore, return blockers as a list without opening host dialogs.
      ...createRemoteLifecycleChannels({ dataDirectory, log: line => logLine('main', line), callBackend, updates: () => updateHealth.manager(), window: () => mainWindow.current(), closed: () => lifecycle.closed(),
        setBackupBusy: value => records.setBackupBusy(value), beginRemoteTransition, endRemoteTransition, remoteCloseCheck, scheduleRemoteRestart,
        prepareUpdateJob: () => updateHealth.prepareUpdateJob(), updateFolderTarget: manager => updateHealth.updateFolderTarget(manager), picked }),
      ...createRemoteBrowserChannels({
        dataDirectory,
        log: line => logLine('main', line),
        callBackend,
        remoteOptions,
        browsers: mainWindow.browserRoutes,
        copies: browserIpcDeps.copies,
        attachBuilt: fileInputs.attachBuilt,
        backendBeforePost: origin => requestGate.backendBeforePost(origin),
        remoteMark: remoteTempMark,
        addRemoteShot: boards.addRemoteShot,
        chrome: { door: () => lairDoor?.chrome, host: () => remoteHost },
      }),
      // Require purpose-matched host folder grants for history backup, restore and production Lair import.
      ...createRecordsChannels({ dataDirectory, picked, callBackend: request => callBackend(request),
        currentSessions: origin => callBackend({ kind: 'snapshot' }, remoteOptions(origin)) as Promise<Snapshot>,
        runRecordsJob: records.runRecordsJob,
        log: line => logLine('main', line) }),
      // Browse host folders only. Selection grants the device access for 10 minutes.
      ...createRemoteBrowseChannel({ callBackend: request => callBackend(request) }),
      ...createFileChannels({ dataDirectory, remotePicks, windowUploadRefusal: 'upload-id',
        inspectThemeUpload: themeCustom.packageActions.inspectUpload,
        assertCurrent: origin => assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId),
        callRemote: (request, origin) => callBackend(request, remoteOptions(origin)),
        beforePick: createBeforePick({ callBackend: request => callBackend(request) }),
        importUpload: (origin, sessionId, path, uploadId, commit) => fileInputs.importFiles(sessionId, [path], uploadId, commit, remoteTempMark(origin)),
        log: line => logLine('main', line) }),
      'lair:attach-workspace-files': { run: (origin, [sessionId, paths, appMarker]) => fileInputs.attachWorkspaceFiles(sessionId, paths, attachMark(origin, appMarker)) },
    };
    requestGate = createRequestGate({
      getQuitting: () => lifecycle.quitting(),
      getRemoteTransition: () => lifecycle.remoteTransition(),
      getBackendFailure: () => backendProcess.failure(),
      callBackend,
      remoteRefusal,
      assertRemoteRegistryContext,
      picked,
      getSelectedFolders: () => selectedFolders,
      insideFolder,
      workspaceOrProjectFolder,
      getRemoteDoorInstanceId: () => doorEpochs.instanceId(),
      doorEpochState: id => doorEpochs.state(id),
      isInternalReadContext,
      lookupChannel: channel => Object.prototype.hasOwnProperty.call(remoteChannels, channel) ? remoteChannels[channel] : undefined,
    });
    // After backend validation and approval, route conversational AI app actions through the same gates and handlers as UI requests.
    const appActionBridge = createAppActionBridge({
      getQuitting: () => lifecycle.quitting() || lifecycle.backendClosing(),
      resolveOrigin: appActionOrigin,
      assertChannel: (origin, channel, args) => requestGate.assertAppActionChannel(origin, channel, args),
      appRequest,
      screenCommand: call => screenWait.sendScreenCommand(call),
      remoteScreenCommand: (call, target) => screenWait.sendRemoteScreenCommand(call, target),
      remoteSender: (sessionId, deviceId) => requestGate.remoteSender(sessionId, deviceId),
      localPage: sessionId => requestGate.localPage(sessionId),
      computers: aiComputers,
      callBackend: (request, options) => callBackend(request, options),
      changesAction: (action, options) => changesAction(action, options),
      projectFilesAction: (action, options) => projectFilesAction(action, options),
      notes: (origin, request) => notes.request(origin, request, true),
      boards: (origin, request) => boards.runRequest(origin, request, true),
      history: (origin, request) => sessionHistory.request(origin, request),
      appSetting: appSetting.request,
      // Append a marker to the three attach calls so the backend envelope includes appAction and sentFrom. app-action-bridge.ts selects channels.
      runBridge: (channel, origin, args, sentFrom, attach) => remoteChannels[channel]!.run(origin, attach ? [...args, new AppActionAttachMarker(sentFrom)] : args),
      backendOptions: (origin, sentFrom) => ({ ...(remoteOptions(origin, requestGate.backendBeforePost(origin)) ?? {}), sentFrom, appAction: true as const }),
    });
    agentBoardShot = createAgentBoardShot({ resolveOrigin: appActionOrigin, save: boards.addAgentShot });
    terminals = registerTerminal({ handle: ipc.handle, on: ipc.on, toLocal, toOwner: windowSend.toOwner, fromSender: windowRegistry.fromSender, entry: windowRegistry.entry, reportError: reportMainError,
      allowFolder: path => requestGate.terminalFolderAllowed(WINDOW_ORIGIN, path),
      engineGuard: sessionId => callBackend({ kind: 'terminal-launch-guard', sessionId }).then(() => undefined),
      shellEnv: cwd => callBackend({ kind: 'worktree-prep-view', action: 'env', cwd }).then(result => (result as { env?: Record<string, string> }).env ?? {}),
      engineLaunch: sessionId => callBackend({ kind: 'terminal-launch', sessionId }) as Promise<EngineLaunch>,
      engineClosed: sessionId => { void callBackend({ kind: 'terminal-closed', sessionId }).catch(() => undefined); },
      engineExited: (sessionId, run) => { void callBackend({ kind: 'terminal-exited', sessionId, run }).catch(() => undefined); },
      engineStates: async () => {
        const state = await callBackend({ kind: 'snapshot' }) as Snapshot;
        return new Map(state.sessions.filter(item => item.terminal).map(item => [item.id, { state: item.terminal!.state, label: ENGINE_LABELS[item.engine ?? 'codex'] }]));
      },
      engineSignal: (sessionId, signal) => { void callBackend({ kind: 'terminal-signal', sessionId, signal }).catch(() => undefined); },
      changed: () => remoteHost?.sendAppEvent('remote:terminals-changed', []),
      detected: event => mainWindow.localBrowserOf(event.launcher)?.noteDetected(event),
      remotePort: port => remoteHost?.sendTerminalPort(port) ?? false });
    const remoteAppRequest = (request: AppRequestFromDoor, accept: () => void) => requestGate.remoteRequest(request, accept);
    // Route remote connection settings operations through the remote helper's write queue.
    // Create the remote screen host and load capture and input components when the first viewer arrives.
    const screens = () => screenHost ??= new ScreenHost({ on: ipc.on, log: line => logLine('main', line), secureDesktop: screenLockLink(),
      send: message => remoteHost?.sendScreen(message),
      sendPort: port => remoteHost?.sendScreenPort(port) ?? false,
      setControlLocked: locked => remoteHost?.setControlLocked(locked),
      changed: () => remoteHost?.screenChanged(),
      lockShown: () => remoteStatus.wait(),
      windowCrashed: () => { const current = mainWindow.currentContents(); return Boolean(current && !current.isDestroyed() && current.isCrashed()); },
      clipboardSettled: () => remoteHost?.clipboardSettled() ?? Promise.resolve() }, screenFiles(__dirname));
    // Confirm the host painted the input lock and masked secrets before the first remote frame.
    ipc.on('lair:remote-status-shown', (event, seq: unknown) => { remoteStatus.onShown(windowRegistry.fromSender(event), seq); });
    // Manage sleep prevention, login startup and unattended host status.
    hostKeeper = new HostKeeper({ dataDirectory, defaultDataDirectory: !launch.dataArgument && !process.env.LAIR_NEXT_DATA_DIR, log: line => logLine('main', line),
      changed: () => remoteHost?.screenChanged() });
    const keeper = hostKeeper;
    watchScreenLock();
    remoteHost = createRemoteDoor({ dataDirectory, registerReverse, appBuild, log: line => logLine('main', line), doorEpochs, ipc, callBackend,
      remoteHost: () => remoteHost, backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(), backendClosing: () => lifecycle.backendClosing(), quitting: () => lifecycle.quitting(),
      toLocal, screenHost: () => screenHost, terminals: () => terminals, hostKeeper: () => hostKeeper,
      backendReady: backendLink.isReady, nextStatusSeq: remoteStatus.nextSeq, keeper, screens, remoteAppRequest,
      forgetCanvas: deviceId => canvas.forgetDevice(deviceId), forgetPicks: deviceId => { remotePicks.delete(deviceId); },
      checkHealth: () => updateHealth.checkHealth(), screenPermissionInfo });
    remoteHost.setAppCommandSink({ sent: (id, sent) => screenWait.remoteSent(id, sent), gone: () => screenWait.remoteLost() });
    // remote-connect.ts handles connections, guest actions, incoming SSH and tunnels. Register in the local main process and keep device keys out of the renderer.
    registerLocalIpc({ speech: speechParts, pair: updateHealth.pair });
    // Slow GNOME keyring responses may leave initial keys empty. Resend once on vault unlock and keep the subscription for the app lifetime.
    onSecureStorageReady(() => {
      sendProviderKeys();
      sendMcpSecrets();
    });
    stopPowerEvents = forwardPowerEvents({ backend: () => backendProcess.process(), backendFailure: () => backendProcess.failure(),
      flushDrafts: () => { windowSend.toAll('lair:flush-drafts'); },
      backendClosing: () => lifecycle.backendClosing(), log: line => logLine('main', line) });
    backendProcess.start({
      afterFork: () => {
        changedForward.dispose();
        sendProviderKeys();
        sendMcpSecrets();
      },
      onEvent: message => {
      if (message.kind === 'provider-accounts') {
        const ids = (message as { ids?: unknown }).ids;
        if (Array.isArray(ids)) pruneProviderKeys(ids.filter((id): id is string => typeof id === 'string'));
        return;
      }
      if (message.kind === 'mcp-secret-keys') {
        const keys = (message as { keys?: unknown }).keys;
        if (Array.isArray(keys)) pruneMcpSecrets(keys.filter((key): key is string => typeof key === 'string'));
        return;
      }
      if (message.kind === 'mcp-secret-store') {
        const entries = (message as { entries?: unknown }).entries;
        if (entries && typeof entries === 'object' && !Array.isArray(entries)) storeMcpSecrets(entries as Record<string, unknown>, typeof message.id === 'string' ? message.id : undefined);
        return;
      }
      if (message.kind === 'provider-key-store') {
        const item = message as { id?: unknown; accountId?: unknown; value?: unknown };
        if (typeof item.id === 'string') storeProviderKeyFromRemote(item.id, item.accountId, item.value);
        return;
      }
      if (message.kind === 'mcp-oauth-open') {
        openMcpOAuthUrl((message as { url?: unknown }).url);
        return;
      }
      if (message.kind === 'changed') {
        changedForward.forward(message);
      } else if (message.kind === 'file-changed' && typeof message.path === 'string') {
        // Notify only subscribers of possible external file changes. The renderer rereads and compares versions.
        if (!pageWatch.deliver(message.subscriber, 'lair:file-changed', [message.path])) {
          const subscriber = message.subscriber as string;
          remoteHost?.sendAppEvent('lair:file-changed', [message.path], subscriber);
        }
      } else if (message.kind === 'workspace-changed') {
        // The watched workspace folder changed or monitoring stopped.
        if (!pageWatch.deliver(message.subscriber, 'lair:workspace-changed', [message.stopped === true])) remoteHost?.sendAppEvent('lair:workspace-changed', [message.stopped === true], message.subscriber);
      } else if (message.kind === 'attention' && message.event) {
        onAttention(message.event, message.os === true);
        // Guests show in-app alerts in foreground and guest OS notifications in background.
        // Send temporary chat alerts only to connections allowed to view them.
        remoteHost?.sendAppEvent('lair:attention', [message.event, message.os === true], undefined, undefined,
          (message.event as { temporary?: true }).temporary === true ? {} : undefined);
      } else if (message.kind === 'attention-count' && typeof message.count === 'number') {
        onAttentionCount(message.count);
        // Send tempCount including temporary chats to eligible connections and remoteCount excluding them to phones, read-only and older clients.
        const others = typeof message.remoteCount === 'number' ? message.remoteCount : message.count;
        remoteHost?.sendAppEvent('remote:attention-count', [typeof message.tempCount === 'number' ? message.tempCount : others], undefined, undefined, { altArgs: [others] });
      } else if (message.kind === 'terminal-state' && typeof message.sessionId === 'string' && message.temporary !== true) {
        // Engine terminal status here serves only remote phone notifications. Drop when disabled. The UI has separate events.
        remoteHost?.sendAppEvent('remote:terminal-state', [{ sessionId: message.sessionId, title: message.title, before: message.before, after: message.after }]);
      } else if (message.kind === 'browser-call') {
        browserCalls.answer(message, result => backendProcess.process()?.postMessage(result), line => logLine('main', line));
      } else if (message.kind === 'clip-frames-call' || message.kind === 'task-frame-release' || message.kind === 'task-op-call' || message.kind === 'task-handoff') {
        answerDesktopFrames(message, () => lifecycle.quitting() || lifecycle.backendClosing(), result => backendProcess.process()?.postMessage(result), line => logLine('main', line), dataDirectory);
      } else if (message.kind === 'hidden-pty') {
        // Return hidden PTY events for agy in-app login through the backend request channel.
        const toBackend = (event: unknown) => { try { backendProcess.process()?.postMessage(event); } catch { /* Backend exiting. */ } };
        if (terminals) terminals.hiddenPty(message, toBackend);
        else if (typeof message.id === 'string') toBackend({ kind: 'hidden-pty-event', id: message.id, event: 'failed', error: 'terminal-not-ready' });
      } else if (message.kind === 'app-action-call' || message.kind === 'app-action-cancel') {
        // Receive cancellation for approved app actions and other-computer calls on the same channel.
        appActionBridge.handleMessage(message, reply => {
          try { backendProcess.process()?.postMessage({ kind: 'app-action-result', reply }); } catch (error) { logLine('main', `앱 동작 결과를 실행부에 보내지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
        });
      } else if (message.kind === 'browser-cancel') {
        browserCalls.cancel(message as unknown as BrowserCancel);
      } else if (message.kind === 'browser-forget') {
        browserCalls.forget(message as unknown as BrowserForget);
      } else if (message.kind === 'notice') {
        const i18n = wireOf(message);
        toLocal('lair:error', [message.error ?? t('desktop.backend.checkSaveState'), false, ...(i18n ? [i18n] : [])]);
        remoteHost?.sendAppEvent('lair:error', [message.error ?? t('desktop.backend.checkSaveState'), false, ...(i18n ? [i18n] : [])]);
      }
    },
    });
    // Create lair command and lair:// handlers before windows to catch readiness. Only the lock holder opens the endpoint after backend startup.
    openLairDoor({ backendReady: () => backendLink.ready, callBackend: request => callBackend(request), folderAllowed: workspaceOrProjectFolder });
    // Restore saved windows after opening remote connections. Otherwise use the saved remote target or a local window.
    void mainWindow.restoreWindows();
    updateHealth.announceUpdateResult();
    // Delay enabled remote access until first paint to avoid slowing startup.
    // Hidden windows may never paint. Start within 10 seconds for unattended hosts.
    const firstPaint = new Promise<void>(afterFirstPaint);
    void firstPaint.then(() => remoteHost?.startIfEnabled());
    if (process.platform === 'win32') void Promise.allSettled([firstPaint, backendLink.ready])
      .then(() => updateHealth.manager()?.schedulePublisherCheck());
    // Show restore results in-app once the renderer can receive alerts.
    const restoredPage = mainWindow.currentContents();
    if (restored && restoredPage) {
      const deliver = () => setTimeout(() => toLocal('lair:error', [restored.message, false, ...(restored.messageI18n ? [restored.messageI18n] : [])]), 1500);
      if (restoredPage.isLoading()) restoredPage.once('did-finish-load', deliver); else deliver();
    }
    if (backupArgument !== undefined) void records.backupRecordsTo(backupArgument);
  }).catch(error => {
    console.error(error);
    logLine('main', `시작 실패 · ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    lifecycle.markClosed();
    app.quit();
  });
}
