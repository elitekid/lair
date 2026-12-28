import { shell } from 'electron';
import { logLine } from '../backend/app-log';
import { t } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import type { IpcRegister } from './ipc-register';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { McpSecretStore, mcpSecretStatus, screenMcpSecretKey, type McpSecretStatus } from './mcp-secrets';

// main.ts supplies backend process and guest mode state through dependencies.
export interface McpSecretKeysDependencies {
  dataDirectory: string;
  handle: IpcRegister['handle'];
  /** Register remote window handlers that return a reason without accessing local secure storage. */
  remote: IpcRegister['remote'];
  /** Current backend from main.ts backendProcess.process(). */
  backend: () => { postMessage(message: unknown): void } | undefined;
  /** Backend failure message, empty on success. */
  backendFailure: () => string;
  /** Whether the backend is shutting down. */
  backendClosing: () => boolean;
}

export function createMcpSecretKeys(deps: McpSecretKeysDependencies) {
  /**
   * Like provider keys, MCP secrets move directly from a main-process file to backend memory, bypassing lair:request.
   * Keep values out of logs and error messages.
   */
  const mcpSecretStore = new McpSecretStore(deps.dataDirectory);
  const guestSecretReason = (): string => t('desktop.guestSecretReason');
  function sendMcpSecrets(): void {
    const running = deps.backend();
    if (!running || deps.backendFailure() || deps.backendClosing()) return;
    try { running.postMessage({ kind: 'mcp-secrets', secrets: mcpSecretStore.plain() }); }
    catch { logLine('main', 'MCP 비밀 묶음을 실행부에 보내지 못했어.'); }
  }
  function mcpSecretState(): McpSecretStatus { return mcpSecretStatus(); }
  function setMcpSecret(key: unknown, value: unknown): { ok: true } {
    if (!screenMcpSecretKey(key)) throw new Error(t('desktop.mcpSecret.locked'));
    mcpSecretStore.set(key, value);
    sendMcpSecrets();
    return { ok: true as const };
  }
  function registerMcpSecretIpc(): void {
    deps.handle('lair:mcp-secret-status', () => mcpSecretState());
    deps.handle('lair:mcp-secret-set', (_event, key: unknown, value: unknown) => setMcpSecret(key, value));
    deps.handle('lair:mcp-secret-clear', (_event, key: unknown) => clearMcpSecret(key));
    // Use the requesting page's target to keep remote secrets out of local storage.
    deps.remote('lair:mcp-secret-status', (): McpSecretStatus => ({ available: false, reason: guestSecretReason() }));
    deps.remote('lair:mcp-secret-set', () => { throw new Error(guestSecretReason()); });
    deps.remote('lair:mcp-secret-clear', () => { throw new Error(guestSecretReason()); });
  }
  /** Clear one MCP secret without reading or returning it. Shared by window IPC and app.mcp-secret-clear, which always requires confirmation. */
  function clearMcpSecret(key: unknown): { ok: true } {
    if (!screenMcpSecretKey(key)) throw new Error(t('desktop.mcpSecret.locked'));
    mcpSecretStore.clear(key);
    sendMcpSecrets();
    return { ok: true as const };
  }
  function pruneMcpSecrets(keys: readonly string[]): void {
    try { if (mcpSecretStore.prune(keys)) sendMcpSecrets(); }
    catch (error) { logLine('main', `MCP 비밀 정리에 실패했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }
  function storeMcpSecrets(entries: Record<string, unknown>, id?: string): void {
    let ok = true;
    let reason: string | undefined;
    try {
      const result = mcpSecretStore.setMany(entries);
      if (result.failed.length || result.error) { ok = false; reason = result.error ?? systemText('desktopSystem.secrets.someFailed'); }
    } catch (error) {
      ok = false;
      reason = error instanceof StoredFileUnreadableError ? error.message : systemText('desktopSystem.secrets.saveFailed');
      logLine('main', `MCP 비밀 저장에 실패했어 · ${error instanceof Error ? error.message : String(error)}`);
    }
    sendMcpSecrets();
    const running = deps.backend();
    if (id === undefined || !running || deps.backendFailure() || deps.backendClosing()) return;
    try { running.postMessage({ kind: 'mcp-secret-stored', id, ok, ...(ok ? {} : { error: reason }) }); }
    catch { logLine('main', 'MCP 비밀 저장 결과를 실행부에 보내지 못했어.'); }
  }
  /** Open backend-requested login URLs only for secure connections or local addresses. */
  function openMcpOAuthUrl(url: unknown): void {
    if (typeof url !== 'string' || url.length > 8192) { logLine('main', 'MCP 로그인 주소가 맞지 않아 열지 않았어.'); return; }
    let parsed: URL;
    try { parsed = new URL(url); } catch { logLine('main', 'MCP 로그인 주소를 읽지 못해 열지 않았어.'); return; }
    const loopback = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !loopback) { logLine('main', 'MCP 로그인 주소가 보안 연결이 아니라 열지 않았어.'); return; }
    shell.openExternal(parsed.href).catch(() => logLine('main', 'MCP 로그인 주소를 열지 못했어.'));
  }
  return { setMcpSecret, sendMcpSecrets, registerMcpSecretIpc, pruneMcpSecrets, storeMcpSecrets, openMcpOAuthUrl, mcpSecretState, clearMcpSecret };
}
