import { acceptProviderKeys } from '../backend/provider-accounts';
import { logLine } from '../backend/app-log';
import { t } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import type { IpcRegister } from './ipc-register';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { ProviderKeyStore, providerKeyStatus, type ProviderKeyStatus } from './provider-keys';

// main.ts supplies the runtime process and guest mode flag as dependencies.
export interface ProviderKeyIpcDependencies {
  dataDirectory: string;
  handle: IpcRegister['handle'];
  /** Register remote window handlers. Return only a reason without accessing local secure storage. */
  remote: IpcRegister['remote'];
  /** Current runtime process from backendProcess.process() in main.ts. */
  backend: () => { postMessage(message: unknown): void } | undefined;
  /** Runtime failure message, empty on success. */
  backendFailure: () => string;
  /** Whether the runtime is shutting down. */
  backendClosing: () => boolean;
}

export function createProviderKeyIpc(deps: ProviderKeyIpcDependencies) {
  /**
   * Provider keys go directly from the main process file to runtime memory, bypassing lair:request.
   * Refresh main process redaction with the same plaintext on each bundle build to mask keys in logs.
   */
  const providerKeyStore = new ProviderKeyStore(deps.dataDirectory);
  const guestKeyReason = (): string => t('desktop.guestKeyReason');
  function sendProviderKeys(): void {
    const keys = providerKeyStore.plain();
    acceptProviderKeys(keys);
    const running = deps.backend();
    if (!running || deps.backendFailure() || deps.backendClosing()) return;
    try { running.postMessage({ kind: 'provider-keys', keys }); }
    catch { logLine('main', '연결 계정 키 묶음을 실행부에 보내지 못했어.'); }
  }
  function providerKeyState(): ProviderKeyStatus { return providerKeyStatus(); }
  function setProviderKey(accountId: unknown, key: unknown): { ok: true } {
    providerKeyStore.set(accountId, key);
    sendProviderKeys();
    return { ok: true as const };
  }
  function registerProviderKeyIpc(): void {
    deps.handle('lair:provider-key-status', () => providerKeyState());
    deps.handle('lair:provider-key-set', (_event, accountId: unknown, key: unknown) => setProviderKey(accountId, key));
    deps.handle('lair:provider-key-clear', (_event, accountId: unknown) => clearProviderKey(accountId));
    // Use the requesting page's target to keep remote machine keys out of local storage.
    deps.remote('lair:provider-key-status', (): ProviderKeyStatus => ({ available: false, reason: guestKeyReason() }));
    deps.remote('lair:provider-key-set', () => { throw new Error(guestKeyReason()); });
    deps.remote('lair:provider-key-clear', () => { throw new Error(guestKeyReason()); });
  }
  /** Clear one account key for window IPC or app.provider-key-clear (always confirmed) without inspecting or returning the value. */
  function clearProviderKey(accountId: unknown): { ok: true } {
    providerKeyStore.clear(accountId);
    sendProviderKeys();
    return { ok: true as const };
  }
  /**
   * On provider-key-store from the runtime, save the remotely supplied key in local secure storage or delete an empty value.
   * Resend the bundle and report only status via provider-key-stored. Skip remote window mode and omit values from logs and errors.
   */
  function storeProviderKeyFromRemote(id: string, accountId: unknown, value: unknown): void {
    let ok = true;
    let reason: string | undefined;
    if (!providerKeyStatus().available) { ok = false; reason = providerKeyStatus().reason ?? systemText('desktopSystem.keys.unavailable'); }
    else {
      try {
        if (value === '') providerKeyStore.clear(accountId); else providerKeyStore.set(accountId, value);
        sendProviderKeys();
      } catch (error) {
        ok = false;
        // The runtime validates length, control characters and account ID first. Return generic storage errors here and log only their type.
        reason = error instanceof StoredFileUnreadableError ? error.message : systemText('desktopSystem.secrets.saveFailed');
        logLine('main', `연결 계정 키 저장에 실패했어(원격 요청) · ${error instanceof Error ? error.constructor.name : 'error'}`);
      }
    }
    const running = deps.backend();
    if (!running || deps.backendFailure() || deps.backendClosing()) return;
    try { running.postMessage({ kind: 'provider-key-stored', id, ok, ...(ok ? {} : { error: reason }) }); }
    catch { logLine('main', '연결 계정 키 저장 결과를 실행부에 보내지 못했어.'); }
  }
  function pruneProviderKeys(ids: readonly string[]): void {
    try { if (providerKeyStore.prune(ids)) sendProviderKeys(); }
    catch (error) { logLine('main', `연결 계정 키 정리에 실패했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { setProviderKey, sendProviderKeys, providerKeyState, registerProviderKeyIpc, storeProviderKeyFromRemote, pruneProviderKeys, clearProviderKey };
}
