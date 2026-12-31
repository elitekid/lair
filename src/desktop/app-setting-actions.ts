import { returnAddress } from '../remote/route-guide';
import { cancelDeferredRestart, scheduleRecordsRestore, scheduleRestart } from './deferred-restart';
import { offsetOf, pageOf } from '../backend/requests/ai-result';
import { LeftoverPartialError, listRestoreLeftovers, removeRestoreLeftover } from '../backend/restore';
import type { Origin } from '../host/request-gate';
import type { ThemeAssetStageResult } from '../host/theme-assets';
import type { RemoteMark } from './file-input';
import type { FileExport, SentFrom, UpdateStatus } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import { WireError, wire } from '../shared/i18n/wire';
import type { CallBackendOptions } from './backend-link';
import { pdfTabForAi, printTabForAi, type AiOutputBrowser } from './browser/ai-output';
import { browserAppAction, conversationProjectKey, type BrowserActionExtras } from './browser-app-actions';
import { browserStorage } from './browser-storage-mode';
import type { CaptureAiActions } from './capture-ai-actions';
import type { CaptureOutputAi } from './capture-output';
import { setLinkHandler } from './cli-install';
import type { IpcRegister } from './ipc-register';
import type { RecordsAiActions } from './records-ai';
import { remoteAiAction, type RemoteAiHost } from './remote-ai-actions';
import { cloudflareAiAction } from './remote-routes/cloudflare-ipc';
import { sshAiAction } from './remote-routes/ssh-ipc';
import { SPEECH_AI_REQUESTS as speechAi, SPEECH_LOCAL_CHANGES as speechChange } from '../shared/speech-types';
import { speechModelRequest, type SpeechRequest } from './speech';

/**
 * Main process handlers for AI app actions that save, copy, import, print or clear secrets.
 * Validate arguments and reuse interactive handlers for save confirmation, copying, board images, history locking and key storage.
 */
export interface AppOutputSources {
  /** Write to a supplied path without a dialog (file-output.ts saveForAi). */
  saveFile(request: Record<string, unknown>): Promise<FileExport>;
  captureOutput: CaptureOutputAi;
  /** Add a local PNG as a board image card (board.ts addImageFile). */
  addBoardImage(origin: Origin, boardId: unknown, path: unknown): Promise<{ cardId: string }>;
  records: RecordsAiActions;
  /** Undefined without a browser window, including in guest mode. */
  browser(tabId: unknown): AiOutputBrowser | undefined;
  browserExtras: BrowserActionExtras;
  setProviderKey(accountId: unknown, key: unknown): { ok: true };
  clearProviderKey(accountId: unknown): { ok: true };
  setMcpSecret(key: unknown, value: unknown): { ok: true };
  clearMcpSecret(key: unknown): { ok: true };
}

interface AppSettingDependencies {
  handle: IpcRegister['handle'];
  /** Backend calls for diagnostics generation and continued reading. */
  callBackend(request: unknown, options?: CallBackendOptions): Promise<unknown>;
  /** Build origin-specific options with remote flags. Undefined for local windows. */
  remoteOptions(origin: Origin): CallBackendOptions | undefined;
  isQuitting(): boolean;
  log(line: string): void;
  /** App update manager (update-health). Undefined when updates are unavailable. */
  updateManager(): {
    status(): UpdateStatus;
    checkNow(): Promise<{ ran: boolean; error?: string; status: UpdateStatus }>;
    startDownload(): Promise<{ started: boolean; reason?: string; status: UpdateStatus }>;
    cancel(): boolean;
  } | undefined;
  /** Remote host for app.remote-* device actions. Undefined before startup. */
  registerRemote(request: Record<string, unknown>): Promise<unknown>;
  remoteHost(): RemoteAiHost | undefined;
  /** Device theme from the main-window theme store. */
  uiTheme(): unknown;
  /** Read and change close behavior via main-window. Null on unsupported systems. */
  closeBehavior(): { mode: string } | null;
  setCloseBehavior(mode: unknown): Promise<{ mode: string } | null>;
  /** Read and change board capture shortcuts using the same overlay functions as board.ts. */
  captureShortcut: { state(): unknown; set(input: unknown): Promise<unknown> };
  /** Screen capture and recording actions (app.capture-state, board-capture-screen, board-record) reuse overlay and recording handlers created during board registration. */
  captureAi(): CaptureAiActions;
  /** Resolve save, copy, import, print and secret deletion handlers on demand since board, history and browser initialize later. */
  outputs(): AppOutputSources;
  /** Stage backgrounds, icons (json, svg), fonts (ttf, otf, woff2) and license notices (txt, md) as temporary host assets via app.theme-asset-stage. Only allow files in the calling chat's workspace. */
  themePackageAction(request: Record<string, unknown>, sessionId: string, turnId: string): Promise<unknown>;
  themeStage(path: unknown, callerSessionId: string, files?: unknown, callerTurnId?: string): Promise<ThemeAssetStageResult>;
  /** Data directory containing pre-restore history and browser storage mode settings. */
  dataDirectory: string;
  /** Secure account key storage availability or reason unavailable for remote windows. */
  providerKeyState(): { available: boolean; reason?: string };
  /** Secure MCP secret storage availability or reason unavailable for remote windows. */
  mcpSecretState(): { available: boolean; reason?: string };
}

// Derive temporary chat visibility for file-input.ts solely from the gateway-assigned origin.
export const remoteTempMark = (origin: Origin): { tempVisible?: true } | undefined =>
  origin.kind === 'remote' && origin.tempVisible ? { tempVisible: true as const } : undefined;

/**
 * The app action bridge appends this marker to attachment arguments. Remote JSON cannot impersonate a class instance.
 */
export class AppActionAttachMarker { constructor(readonly sentFrom: SentFrom) {} }
/** Add sender information to remote temporary visibility when the marker is present. Preserve unmarked renderer behavior. */
export const attachMark = (origin: Origin, extra: unknown): RemoteMark | undefined => {
  const base = remoteTempMark(origin);
  if (!(extra instanceof AppActionAttachMarker)) return base;
  return { ...(base ?? {}), appAction: { sentFrom: extra.sentFrom, ...(origin.kind === 'window' ? { local: true as const } : {}) } };
};

export interface AppSettingChannels {
  /** Dispatch AI app.<kind> requests to existing main process handlers. callerSessionId comes from the call envelope, outside model arguments. */
  request(origin: Origin, request: Record<string, unknown>, callerSessionId: string, callerTurnId: string, signal?: AbortSignal): Promise<unknown>;
}

/** Save actions default to the calling conversation if its ID is omitted. */
const SESSION_DEFAULT_KINDS: ReadonlySet<unknown> = new Set(['export-session', 'delegation-export']);

/** Limit lengthy update release notes in AI responses. */
const NOTES_CHARS = 500;
/** Error text limit for partial deletion results. */
const ERROR_CHARS = 200;

/** Format update status and action results consistently for AI, truncating long release notes.
 * In Linux link mode also expose the download URL, reason and downloaded path at top level. The app downloads to Downloads for manual installation.
 * Lead with updateAvailable so the model can distinguish release availability from platform support for applying updates (canApply). */
function updateShape(status: UpdateStatus) {
  if (!status.available) return { updateAvailable: false, ...status };
  const { downloadUrl, linkReason, savedPath } = status.available;
  return { updateAvailable: true, ...status, ...(downloadUrl ? { downloadUrl, linkReason, ...(savedPath ? { savedPath } : {}) } : {}), available: { ...status.available, notes: status.available.notes.slice(0, NOTES_CHARS).replace(/[\uD800-\uDBFF]$/, '') } };
}

/**
 * Settings and status handlers. Window IPC for listing and deleting pre-restore history moved from main.ts. Other kinds serve AI app actions only.
 * Each owning module reads and writes its own settings.
 */
export function registerAppSettingActions(deps: AppSettingDependencies): AppSettingChannels {
  const guard = (): void => { if (deps.isQuitting()) throw new Error(t('desktop.quitting')); };
  const removeLeftover = async (name: unknown): Promise<{ bytes: number }> => {
    guard();
    const result = await removeRestoreLeftover(deps.dataDirectory, name);
    deps.log(`복원 뒤 옛 기록 폴더 지움 · ${String(name)} · ${result.bytes}B`);
    return result;
  };

  /**
   * For partial AI deletion (restore.ts LeftoverPartialError), report {partial:true, removedBytes, remainingBytes, error}.
   * Propagate refusals and failures before any deletion. Skip listing other history folders. Renderer IPC still uses removeLeftover.
   */
  const removeLeftoverForAi = async (name: unknown): Promise<{ bytes: number } | { partial: true; removedBytes: number; remainingBytes: number; error: string }> => {
    try { return await removeLeftover(name); }
    catch (error) {
      if (!(error instanceof LeftoverPartialError)) throw error;
      return { partial: true, removedBytes: error.removedBytes, remainingBytes: error.remainingBytes, error: error.message.slice(0, ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, '') };
    }
  };

  // Only the main process knows the data directory and restore plan for old history folders.
  deps.handle('lair:list-restore-leftovers', async () => listRestoreLeftovers(deps.dataDirectory));
  deps.handle('lair:remove-restore-leftover', async (_event, name: unknown) => removeLeftover(name));

  const closeResult = (state: { mode: string } | null) => (state ? { supported: true, mode: state.mode } : { supported: false });

  /** Get manager and status for update checks and downloads. Reject disabled updates before calling the manager. */
  const usableUpdates = () => {
    const manager = deps.updateManager();
    if (!manager) throw new Error(t('desktop.update.unavailable'));
    const status = manager.status();
    if (status.phase === 'off') {
      const reason = status.disabledReason?.slice(0, ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      throw reason
        ? new WireError(status.disabledReasonI18n ?? wire('wireRemote.app.updateOffReason', { reason }), `이 실행은 업데이트를 쓰지 않습니다. ${reason}`)
        : new WireError(wire('wireRemote.app.updateOff'), '이 실행은 업데이트를 쓰지 않습니다.');
    }
    return { manager, status };
  };

  const checkUpdates = async () => {
    const { manager } = usableUpdates();
    const result = await manager.checkNow();
    if (!result.ran) {
      const reason = result.error?.slice(0, ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      throw reason
        ? new WireError(wire('wireRemote.app.updateCheckNotStarted', { reason }), `업데이트 확인을 시작하지 못했습니다. ${reason}`)
        : new WireError(wire('wireRemote.app.updateCheckBusy'), '업데이트가 진행 중이라 확인하지 않았습니다. update-status 로 끝나기를 확인하세요.');
    }
    if (result.error) {
      const reason = result.error.slice(0, ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      throw new WireError(wire('wireRemote.app.updateCheckFailed', { reason }), `업데이트 확인에 실패했습니다. ${reason}`);
    }
    return updateShape(result.status);
  };

  /** Return started once downloading begins. Check completion via update-status. */
  const downloadUpdates = async () => {
    const { manager, status } = usableUpdates();
    if (status.phase === 'ready') throw new WireError(wire('wireRemote.app.updateAlreadyReady'), '새 버전을 이미 받아 두었습니다. app.update-apply로 적용할 수 있습니다.');
    if (status.phase !== 'available' && !(status.phase === 'error' && status.available)) throw new WireError(wire('wireRemote.app.updateNothingToDownload'), '받을 새 버전이 없습니다. update-check 로 먼저 확인하세요.');
    const result = await manager.startDownload();
    if (!result.started) {
      const reason = (result.reason ?? '').slice(0, ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      throw new WireError(wire('wireRemote.app.updateDownloadNotStarted', { reason }), `받기를 시작하지 못했습니다. ${reason}`);
    }
    return { started: true, ...updateShape(result.status) };
  };

  const cancelUpdates = () => {
    const manager = deps.updateManager();
    if (!manager) throw new Error(t('desktop.update.unavailable'));
    if (!manager.cancel()) throw new WireError(wire('wireRemote.app.updateNothingToCancel'), '취소할 업데이트 확인이나 받기가 진행 중이 아닙니다.');
    return { cancelRequested: true, ...updateShape(manager.status()) };
  };

  // A remote device sees and changes the host's own models, not its speech server.
  const dictation = (origin: Origin, request: SpeechRequest) => {
    if (!speechModelRequest) throw new Error(t('desktop.screen.untrusted'));
    return speechModelRequest(origin.kind === 'remote' ? { ...request, source: `device:${origin.deviceId}` } : request);
  };

  return {
    request: async (origin, request, callerSessionId, callerTurnId, signal) => {
      guard();
      /** Default to the calling conversation for captures and exports without a conversation ID. */
      const sessionId = typeof request.sessionId === 'string' && request.sessionId ? request.sessionId : callerSessionId;
      switch (request.kind) {
        case 'restart': case 'update-apply': return scheduleRestart(request.kind, { origin, consent: {} });
        case 'records-restore': return scheduleRecordsRestore(origin, request.path);
        case 'restart-cancel': return cancelDeferredRestart();
        case 'remote-reconnect': case 'remote-update-address': case 'remote-reregister':
        case 'remote-connect': {
          const host = deps.remoteHost();
          if (request.reverse !== true) return deps.registerRemote({ ...request, invite: undefined });
          if (!host || request.kind !== 'remote-connect') throw new Error(t('desktop.remote.needAddress'));
          if (host.status.state !== 'on') await host.handle({ kind: 'enable' });
          await host.handle({ kind: 'host', request: { op: 'pairing-code' } });
          const { settings, pairing } = host.status;
          const address = pairing && !pairing.ended && returnAddress(pairing.link);
          if (!pairing || !address) throw new Error(t('desktop.remote.needAddress'));
          return deps.registerRemote({ ...request, invite: { address, code: pairing.code.replace(/[^A-Z0-9]/g, ''), expectedHostId: settings.hostId } });
        }
        case 'remote-ssh-register': return deps.registerRemote(request);
        case 'remote-nearby': case 'remote-answer':
        case 'remote-device-full':
        case 'remote-screen-on':
        case 'remote-pairing-code':
          return remoteAiAction(deps.remoteHost(), request, undefined, undefined, signal);
        case 'update-status': {
          const manager = deps.updateManager();
          if (!manager) throw new Error(t('desktop.update.unavailable'));
          return updateShape(manager.status());
        }
        case 'update-check': return checkUpdates();
        case 'update-download': return downloadUpdates();
        case 'update-cancel': return cancelUpdates();
        case 'runner-status':
        case 'runner-register': {
          const host = deps.remoteHost();
          if (!host) throw new WireError(wire('wireWork.schedule.runnerUnavailable'));
          if (request.kind === 'runner-register') {
            if (typeof request.on !== 'boolean') throw new WireError(wire('wireWork.schedule.runnerOnInvalid'));
            await host.handle({ kind: 'host-options', openAtLogin: request.on });
          // The cached status still has the login item switch from before the user changed it in the OS settings.
          } else await host.handle({ kind: 'status' });
          const { openAtLogin, loginMethod } = host.status.host;
          return { openAtLogin, loginMethod,
            ...(request.kind === 'runner-register' && openAtLogin !== request.on ? { outcome: 'failed' } : {}) };
        }
        case 'remote-devices': case 'remote-device-rename': case 'remote-device-view-only': case 'remote-device-revoke':
        case 'remote-screen-off': case 'remote-screen-kick': case 'remote-host-rename': case 'remote-tailscale-serve': case 'remote-disable': case 'remote-enable':
        case 'remote-tailscale-state': case 'remote-tailscale-up':
        case 'remote-status': case 'remote-check': case 'remote-device-revoke-all': case 'remote-host-options': case 'remote-host-forget':
        case 'remote-open-permission-settings':
          // Open approval and login pages in the local browser. Omit URLs from results.
          return remoteAiAction(deps.remoteHost(), request, async url => { const { shell } = await import('electron'); await shell.openExternal(url); },
            origin.kind === 'remote' ? origin.deviceId : undefined);
        // Use the same speech.ts dictation model requests as settings.
        case 'dictation-model-status': return dictation(origin, { kind: 'status', model: request.model });
        case 'dictation-model-download': return dictation(origin, { kind: speechChange.download, model: request.model });
        case 'dictation-model-delete': return dictation(origin, { kind: speechChange.delete, model: request.model });
        case 'dictation-model-cancel': return dictation(origin, { kind: speechChange.cancel, model: request.model });
        case 'dictation-model-select': return dictation(origin, { kind: speechChange.model, model: request.model });
        case 'dictation-model-test': return dictation(origin, { kind: speechAi.test, model: request.model, file: request.file });
        case 'dictation-settings': return dictation(origin, { kind: speechAi.settings, tidy: request.tidy, words: request.words });
        // Local SSH status, activation and device keys (remote-routes/ssh-ipc.ts). Omit links, codes, passwords and key material. Restrict device keys to the current external listening port.
        case 'remote-ssh-status': case 'remote-ssh-enable': case 'remote-ssh-allow-network': case 'remote-ssh-keys': case 'remote-ssh-key-add': case 'remote-ssh-key-remove': case 'remote-ssh-connect':
        case 'remote-ssh-public-key': case 'remote-ssh-key-create':
          return sshAiAction(request, { dataDirectory: deps.dataDirectory, externalPort: () => deps.remoteHost()?.status.settings.cloudflare.port ?? null });
        // Local Cloudflare tunnel status, download, login, creation, start, stop and deletion (remote-routes/cloudflare-ipc.ts). Return only allowed codes and status.
        case 'remote-cloudflare-status': case 'remote-cloudflare-install': case 'remote-cloudflare-login': case 'remote-cloudflare-create':
        case 'remote-cloudflare-save-token':
        case 'remote-cloudflare-start': case 'remote-cloudflare-stop': case 'remote-cloudflare-delete':
          return cloudflareAiAction(request);
        case 'ui-theme': return deps.uiTheme();
        // Stage backgrounds, imported icons and notices under a temporary asset ID for 10 minutes. Return error codes for AI correction.
        case 'theme-export-file': case 'theme-import-file-inspect': case 'theme-import-file':
          return deps.themePackageAction(request, callerSessionId, callerTurnId);
        case 'theme-asset-stage': return deps.themeStage(request.path, callerSessionId, request.files, callerTurnId);
        case 'close-behavior': return closeResult(deps.closeBehavior());
        // Report unsupported when closeBehavior is null and leave settings unchanged. main-window handles renderer IPC.
        case 'set-close-behavior': return deps.closeBehavior() === null ? closeResult(null) : closeResult(await deps.setCloseBehavior(request.mode));
        case 'capture-shortcut-get': return deps.captureShortcut.state();
        case 'capture-shortcut-set': return deps.captureShortcut.set({ enabled: request.enabled, accelerator: request.accelerator, ...(request.record ? { record: request.record } : {}) });
        // The host main process captures screens and records video. request-gate rejects remote origins because it excludes the app settings table.
        case 'capture-state': case 'board-list-windows': case 'board-capture-screen': case 'board-record':
        case 'board-record-stop': case 'board-record-retry': case 'board-record-cancel': case 'board-open-capture-permission':
          return deps.captureAi().run(request, () => conversationProjectKey(input => deps.callBackend(input, deps.remoteOptions(origin)), callerSessionId));
        // Paths replace save, selection and confirmation dialogs. Reuse interactive commit without overwriting. OUTPUT_APP_CHANNELS and the gateway table define effects and remote access.
        case 'save-capture': return deps.outputs().captureOutput.saveTo({ sessionId, turnId: request.turnId, captureId: request.captureId }, request.destination);
        case 'copy-capture': {
          if (!await deps.outputs().captureOutput.copy({ sessionId, turnId: request.turnId, captureId: request.captureId })) throw new WireError(wire('wireRemote.app.captureCopyFailed'));
          return { copied: true };
        }
        case 'save-file-copy': case 'save-version-copy': case 'export-session': case 'note-export': case 'delegation-export': case 'save-diagnostics':
          return deps.outputs().saveFile(SESSION_DEFAULT_KINDS.has(request.kind) ? { ...request, sessionId } : request);
        case 'board-add-image': return deps.outputs().addBoardImage(origin, request.boardId, request.path);
        case 'provider-key-set': return deps.outputs().setProviderKey(request.accountId, request.key);
        case 'provider-key-clear': {
          deps.outputs().clearProviderKey(request.accountId);
          return { cleared: true };
        }
        case 'mcp-secret-set': return deps.outputs().setMcpSecret(request.key, request.value);
        case 'mcp-secret-clear': {
          deps.outputs().clearMcpSecret(request.key);
          return { cleared: true };
        }
        case 'link-handler-set': return setLinkHandler();
        case 'browser-print': return printTabForAi(deps.outputs().browser(request.tabId), request.tabId, callerSessionId);
        case 'browser-pdf': return pdfTabForAi(deps.outputs().browser(request.tabId), request.tabId, callerSessionId, request.destination);
        case 'records-backup': case 'records-import-inspect': case 'records-import': case 'records-result': case 'records-restore-inspect':
          return deps.outputs().records.run(origin, request);
        case 'build-diagnostics': return deps.callBackend(request, deps.remoteOptions(origin));
        // Only the main process knows key storage availability and browser storage mode. One store per data directory gives consistent results without windows.
        case 'provider-key-status': return deps.providerKeyState();
        case 'mcp-secret-status': return deps.mcpSecretState();
        case 'browser-storage-mode':
          if (request.mode === undefined) return { mode: browserStorage(deps.dataDirectory).mode() };
          if (origin.kind === 'remote' && origin.permission !== 'full') throw new WireError(wire('wireRemote.refuse.viewOnly'));
          break;
        case 'list-restore-leftovers': return pageOf(await listRestoreLeftovers(deps.dataDirectory), offsetOf(request.offset));
        case 'remove-restore-leftover': return removeLeftoverForAi(request.name);
        default:
          if (typeof request.kind !== 'string' || !request.kind.startsWith('browser-')) throw new Error(t('desktop.screen.untrusted'));
      }
      const { browserExtras } = deps.outputs();
      return browserAppAction(request, sessionId, origin.kind === 'window' ? origin.pageId : undefined, browserExtras, input =>
        deps.callBackend(input, { ...deps.remoteOptions(origin), ...(input.kind === 'import-text' || input.kind === 'import-image' ? { appAction: true } : {}) }));
    },
  };
}
