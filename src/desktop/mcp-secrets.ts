// Main-process-only storage for MCP connection secrets.
// Store only base64 safeStorage ciphertext in <data directory>/mcp-secrets.json. Keep values out of errors.
import { safeStorage } from './secure-storage';
import { chmodSync, existsSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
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
  private readonly path: string;
  constructor(dataDirectory: string) { this.path = join(dataDirectory, FILE); }

  /**
   * Throws when the file exists but cannot be read, so no caller writes a partial list over it.
   * A read-only caller still gets the good entries of a partly damaged file.
   */
  private readSealed(readOnly = false): Record<string, string> {
    const raw = readStoredJson(this.path) as { version?: unknown; keys?: unknown } | null | undefined;
    if (raw === undefined || lstatSync(this.path).isSymbolicLink()) return {};
    if (raw?.version !== 1 || !raw.keys || typeof raw.keys !== 'object' || Array.isArray(raw.keys)) throw new StoredFileUnreadableError(this.path);
    const keys: Record<string, string> = {};
    for (const [key, sealed] of Object.entries(raw.keys as Record<string, unknown>)) {
      if (validMcpSecretKey(key) && typeof sealed === 'string') keys[key] = sealed;
    }
    // Saving would drop an entry that was not read.
    if (Object.keys(keys).length !== Object.keys(raw.keys).length) {
      const damaged = new StoredFileUnreadableError(this.path); // Constructing it also raises the notice.
      if (!readOnly) throw damaged;
    }
    return keys;
  }

  private writeSealed(keys: Record<string, string>): void {
    if (existsSync(this.path) && lstatSync(this.path).isSymbolicLink()) throw new Error(t('desktopSystem.secrets.symlink'));
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, keys }), { mode: 0o600 });
      try { chmodSync(temp, 0o600); } catch { /* Windows lacks Unix permission bits. */ }
      renameSync(temp, this.path);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* Best-effort temporary file cleanup. */ }
      throw error;
    }
  }

  /** Decrypt all entries, skipping those that fail. */
  plain(): Record<string, string> {
    if (!mcpSecretStatus().available) return {};
    const out: Record<string, string> = {};
    let saved: Record<string, string>;
    try { saved = this.readSealed(true); } catch { return out; }
    for (const [key, sealed] of Object.entries(saved)) {
      try { out[key] = safeStorage.decryptString(Buffer.from(sealed, 'base64')); } catch { /* Treat as missing. */ }
    }
    return out;
  }

  set(key: unknown, value: unknown): void {
    if (!validMcpSecretKey(key)) throw new Error(t('desktopSystem.secrets.badSlot'));
    const clean = cleanMcpSecret(value, key);
    const status = mcpSecretStatus();
    if (!status.available) throw new Error(status.reason ?? mcpSecretUnavailableReason());
    const keys = this.readSealed();
    keys[key] = safeStorage.encryptString(clean).toString('base64');
    this.writeSealed(keys);
  }

  /** Save import or login values in bulk. Empty strings delete keys. Report unsaved keys in failed. */
  setMany(entries: Record<string, unknown>): McpSecretSetResult {
    const status = mcpSecretStatus();
    const failed: string[] = [];
    const keys = this.readSealed();
    let stored = 0;
    let cleared = 0;
    for (const [key, value] of Object.entries(entries)) {
      if (!validMcpSecretKey(key)) { failed.push(key); continue; }
      if (value === '') {
        if (key in keys) { delete keys[key]; cleared += 1; }
        continue;
      }
      if (!status.available) { failed.push(key); continue; }
      try { keys[key] = safeStorage.encryptString(cleanMcpSecret(value, key)).toString('base64'); stored += 1; } catch { failed.push(key); }
    }
    let error: string | undefined;
    if (stored || cleared) {
      try { this.writeSealed(keys); }
      catch (caught) { error = caught instanceof Error ? caught.message : String(caught); failed.push(...Object.keys(entries).filter(key => !failed.includes(key))); stored = 0; cleared = 0; }
    }
    if (!error && failed.length) error = status.available ? t('desktopSystem.secrets.someFailed') : (status.reason ?? mcpSecretUnavailableReason());
    return { stored, cleared, failed, ...(error ? { error } : {}) };
  }

  /** Return true on deletion and false for an absent key. */
  clear(key: unknown): boolean {
    if (!validMcpSecretKey(key)) throw new Error(t('desktopSystem.secrets.badSlot'));
    const keys = this.readSealed();
    if (!(key in keys)) return false;
    delete keys[key];
    this.writeSealed(keys);
    return true;
  }

  /** Remove ciphertext for unlisted keys. Return true if anything changed. */
  prune(live: readonly string[]): boolean {
    const keep = new Set(live);
    const keys = this.readSealed();
    let changed = false;
    for (const key of Object.keys(keys)) if (!keep.has(key)) { delete keys[key]; changed = true; }
    if (changed) this.writeSealed(keys);
    return changed;
  }
}
