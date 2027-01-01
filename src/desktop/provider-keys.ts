// Provider account key storage for the main process only.
// Store only base64 safeStorage ciphertext in <data directory>/provider-keys.json. Keep keys out of errors.
import { safeStorage } from './secure-storage'; // Avoid waiting for GNOME Keyring on the main thread.
import { join } from 'node:path';
import { t } from '../shared/i18n/desktop-system';
import { StoredFileUnreadableError } from '../backend/stored-file';
import { processes } from '../backend/process-native';
import { lifeError, type LifeFault } from '../backend/process-native-life';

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

interface Change { key: string; sealed: string; clear: boolean; failed: boolean }

// The caller supplies the ID policy, including voice stores with custom IDs.
export class SealedFile {
  constructor(private readonly path: string, private readonly valid: (key: unknown) => boolean,
    private readonly symlink: () => string) {}

  private read(readOnly: boolean) {
    const { json, damaged, fault } = processes().sealedRead(this.path);
    if (fault.call) throw lifeError(fault);
    const keys = JSON.parse(json) as Record<string, string>;
    const invalid = Object.keys(keys).filter(key => !this.valid(key));
    if (damaged || invalid.length) {
      const notice = new StoredFileUnreadableError(this.path);
      if (!readOnly) throw notice;
      for (const key of invalid) delete keys[key];
    }
    return { json, keys };
  }

  plain(): Record<string, string> {
    const out: Record<string, string> = {};
    let saved: Record<string, string>;
    try { saved = this.read(true).keys; } catch { return out; }
    for (const [key, sealed] of Object.entries(saved)) {
      try { out[key] = safeStorage.decryptString(Buffer.from(sealed, 'base64')); } catch { /* Treat as missing. */ }
    }
    return out;
  }

  // Read before encrypting. Quote IDs for lossless transport of lone UTF-16 units.
  update(prepare: () => Change[], keep?: readonly string[], batch = false) {
    const { json } = this.read(false);
    const changes = prepare().map(item => ({ ...item, key: JSON.stringify(item.key) }));
    const { stored, cleared, failed, fault } = processes().sealedUpdate(this.path, process.pid, json, changes,
      keep !== undefined, keep?.map(key => JSON.stringify(key)) ?? []);
    if (fault.call === 'unreadable') throw new StoredFileUnreadableError(this.path);
    const error = fault.call === 'symlink' ? new Error(this.symlink()) : fault.call ? lifeError(fault) : undefined;
    if (error && !batch) throw error;
    return { stored, cleared, failed: failed.map(key => JSON.parse(key) as string), ...(error ? { error: error.message } : {}) };
  }

  set(key: string, clean: string): void {
    this.update(() => [{ key, sealed: safeStorage.encryptString(clean).toString('base64'), clear: false, failed: false }]);
  }

  clear(key: string): boolean {
    return this.update(() => [{ key, sealed: '', clear: true, failed: false }]).cleared > 0;
  }

  prune(keep: readonly string[]): boolean {
    return this.update(() => [], keep).cleared > 0;
  }
}

export class ProviderKeyStore {
  private readonly file: SealedFile;
  constructor(dataDirectory: string, file = FILE, private readonly valid: (id: unknown) => id is string = validAccountId) {
    this.file = new SealedFile(join(dataDirectory, file), valid, () => t('desktopSystem.keys.symlink'));
  }

  plain(): Record<string, string> {
    return providerKeyStatus().available ? this.file.plain() : {};
  }

  set(accountId: unknown, key: unknown): void {
    if (!this.valid(accountId)) throw new Error(t('desktopSystem.keys.badAccount'));
    const clean = cleanProviderKey(key);
    const status = providerKeyStatus();
    if (!status.available) throw new Error(status.reason ?? keyUnavailableReason());
    this.file.set(accountId, clean);
  }

  clear(accountId: unknown): boolean {
    if (!this.valid(accountId)) throw new Error(t('desktopSystem.keys.badAccount'));
    return this.file.clear(accountId);
  }

  prune(ids: readonly string[]): boolean {
    return this.file.prune(ids);
  }
}
