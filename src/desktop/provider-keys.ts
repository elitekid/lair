// Provider account key storage for the main process only.
// Store only base64 safeStorage ciphertext in <data directory>/provider-keys.json. Keep keys out of errors.
import { safeStorage } from './secure-storage'; // Avoid waiting for GNOME Keyring on the main thread.
import { chmodSync, existsSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';

const FILE = 'provider-keys.json';
const ACCOUNT_ID = /^acc_[0-9a-f]{16}$/;
const MAX_KEY = 4096;
// Call t() at use time to defer translation beyond module load.
export const keyUnavailableReason = (): string => t('desktopSystem.keys.unavailable');

export interface ProviderKeyStatus { available: boolean; reason?: string }

export function providerKeyStatus(): ProviderKeyStatus {
  try {
    if (!safeStorage.isEncryptionAvailable()) return { available: false, reason: keyUnavailableReason() };
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return { available: false, reason: keyUnavailableReason() };
    return { available: true };
  } catch { return { available: false, reason: keyUnavailableReason() }; }
}

export function validAccountId(value: unknown): value is string { return typeof value === 'string' && ACCOUNT_ID.test(value); }

/** Trim keys, require 1–4096 characters and reject newlines and control characters. */
export function cleanProviderKey(value: unknown): string {
  if (typeof value !== 'string') throw new Error(t('desktopSystem.keys.badFormat'));
  const key = value.trim();
  if (!key) throw new Error(t('desktopSystem.keys.empty'));
  if (key.length > MAX_KEY) throw new Error(t('desktopSystem.keys.tooLong', { max: MAX_KEY }));
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(key)) throw new Error(t('desktopSystem.keys.control'));
  return key;
}

export class ProviderKeyStore {
  private readonly path: string;
  /** Other key sets (realtime voice) keep their own file and IDs, so account pruning never touches them. */
  constructor(dataDirectory: string, file = FILE, private readonly valid: (id: unknown) => id is string = validAccountId) { this.path = join(dataDirectory, file); }

  /**
   * Throws when the file exists but cannot be read, so no caller writes a partial list over it.
   * A read-only caller still gets the good entries of a partly damaged file.
   */
  private readSealed(readOnly = false): Record<string, string> {
    const raw = readStoredJson(this.path) as { version?: unknown; keys?: unknown } | null | undefined;
    if (raw === undefined || lstatSync(this.path).isSymbolicLink()) return {};
    if (raw?.version !== 1 || !raw.keys || typeof raw.keys !== 'object' || Array.isArray(raw.keys)) throw new StoredFileUnreadableError(this.path);
    const keys: Record<string, string> = {};
    for (const [id, sealed] of Object.entries(raw.keys as Record<string, unknown>)) {
      if (this.valid(id) && typeof sealed === 'string') keys[id] = sealed;
    }
    // Saving would drop an entry that was not read.
    if (Object.keys(keys).length !== Object.keys(raw.keys).length) {
      const damaged = new StoredFileUnreadableError(this.path); // Constructing it also raises the notice.
      if (!readOnly) throw damaged;
    }
    return keys;
  }

  private writeSealed(keys: Record<string, string>): void {
    if (existsSync(this.path) && lstatSync(this.path).isSymbolicLink()) throw new Error(t('desktopSystem.keys.symlink'));
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, keys }), { mode: 0o600 });
      try { chmodSync(temp, 0o600); } catch { /* Windows lacks Unix mode bits. */ }
      renameSync(temp, this.path);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* Temporary file cleanup is best effort. */ }
      throw error;
    }
  }

  /** Decrypt the full bundle, treating unreadable entries as missing keys. */
  plain(): Record<string, string> {
    if (!providerKeyStatus().available) return {};
    const out: Record<string, string> = {};
    let saved: Record<string, string>;
    try { saved = this.readSealed(true); } catch { return out; }
    for (const [id, sealed] of Object.entries(saved)) {
      try { out[id] = safeStorage.decryptString(Buffer.from(sealed, 'base64')); } catch { /* Treat as missing. */ }
    }
    return out;
  }

  set(accountId: unknown, key: unknown): void {
    if (!this.valid(accountId)) throw new Error(t('desktopSystem.keys.badAccount'));
    const clean = cleanProviderKey(key);
    const status = providerKeyStatus();
    if (!status.available) throw new Error(status.reason ?? keyUnavailableReason());
    const keys = this.readSealed();
    keys[accountId] = safeStorage.encryptString(clean).toString('base64');
    this.writeSealed(keys);
  }

  /** Return true on deletion or false for a missing ID. */
  clear(accountId: unknown): boolean {
    if (!this.valid(accountId)) throw new Error(t('desktopSystem.keys.badAccount'));
    const keys = this.readSealed();
    if (!(accountId in keys)) return false;
    delete keys[accountId];
    this.writeSealed(keys);
    return true;
  }

  /** Delete keys for IDs outside the list and return whether anything changed. */
  prune(ids: readonly string[]): boolean {
    const keep = new Set(ids);
    const keys = this.readSealed();
    let changed = false;
    for (const id of Object.keys(keys)) if (!keep.has(id)) { delete keys[id]; changed = true; }
    if (changed) this.writeSealed(keys);
    return changed;
  }
}
