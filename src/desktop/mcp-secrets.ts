// Main-process-only storage for MCP connection secrets.
// Store only base64 safeStorage ciphertext in <data directory>/mcp-secrets.json. Keep values out of errors.
import { safeStorage } from './secure-storage';
import { join } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { SealedFile } from './provider-keys';
import { MCP_OAUTH_KEY, MCP_OAUTH_SECRET_MAX_BYTES, MCP_SECRET_BAD_CHAR, MCP_SECRET_MAX_BYTES, validMcpSecretKey } from '../logic/mcp-secret-key';

// Re-export the shared key validator from src/logic/mcp-secret-key.ts for main.ts.
export { screenMcpSecretKey, validMcpSecretKey } from '../logic/mcp-secret-key';

const FILE = 'mcp-secrets.json';
// Call t() at use time so module loading does not freeze translations.
export const mcpSecretUnavailableReason = (): string => t('desktopSystem.secrets.unavailable');

export interface McpSecretStatus { available: boolean; reason?: string }

export function mcpSecretStatus(): McpSecretStatus {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, reason: mcpSecretUnavailableReason() };
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return { available: false, reason: mcpSecretUnavailableReason() };
    return { available: true };
  } catch { return { available: false, reason: mcpSecretUnavailableReason() }; }
}

export interface McpSecretSetResult { stored: number; cleared: number; failed: string[]; error?: string }

/** Require at least 1 byte. Limit environment and header values to 8 KB and OAuth keys to 16 KB. Reject NUL and newlines. */
export function cleanMcpSecret(value: unknown, key?: string): string {
  if (typeof value !== 'string') throw new Error(t('desktopSystem.secrets.badValue'));
  if (!value) throw new Error(t('desktopSystem.secrets.empty'));
  const oauth = key !== undefined && MCP_OAUTH_KEY.test(key);
  if (Buffer.byteLength(value, 'utf8') > (oauth ? MCP_OAUTH_SECRET_MAX_BYTES : MCP_SECRET_MAX_BYTES)) throw new Error(oauth ? t('desktopSystem.secrets.tooBig16') : t('desktopSystem.secrets.tooBig8'));
  if (MCP_SECRET_BAD_CHAR.test(value)) throw new Error(t('desktopSystem.secrets.newline'));
  return value;
}

export class McpSecretStore {
  private readonly file: SealedFile;
  constructor(dataDirectory: string) {
    this.file = new SealedFile(join(dataDirectory, FILE), validMcpSecretKey, () => t('desktopSystem.secrets.symlink'));
  }

  plain(): Record<string, string> {
    return mcpSecretStatus().available ? this.file.plain() : {};
  }

  set(key: unknown, value: unknown): void {
    if (!validMcpSecretKey(key)) throw new Error(t('desktopSystem.secrets.badSlot'));
    const clean = cleanMcpSecret(value, key);
    const status = mcpSecretStatus();
    if (!status.available) throw new Error(status.reason ?? mcpSecretUnavailableReason());
    this.file.set(key, clean);
  }

  setMany(entries: Record<string, unknown>): McpSecretSetResult {
    const status = mcpSecretStatus();
    const result = this.file.update(() => Object.entries(entries).map(([key, value]) => {
      if (validMcpSecretKey(key)) {
        if (value === '') return { key, sealed: '', clear: true, failed: false };
        if (status.available) {
          try {
            const sealed = safeStorage.encryptString(cleanMcpSecret(value, key)).toString('base64');
            return { key, sealed, clear: false, failed: false };
          } catch { /* Report the ID only. */ }
        }
      }
      return { key, sealed: '', clear: false, failed: true };
    }), undefined, true);
    if (!result.error && result.failed.length) result.error = status.available
      ? t('desktopSystem.secrets.someFailed') : (status.reason ?? mcpSecretUnavailableReason());
    return result;
  }

  clear(key: unknown): boolean {
    if (!validMcpSecretKey(key)) throw new Error(t('desktopSystem.secrets.badSlot'));
    return this.file.clear(key);
  }

  prune(live: readonly string[]): boolean {
    return this.file.prune(live);
  }
}
