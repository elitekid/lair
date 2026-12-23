import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BROWSER_FILL_LIMITS, BROWSER_PROFILE_KINDS, type BrowserProfileKind } from '../../shared/browser-origins';
import type { PreviewProfileInput, PreviewProfileSaveResult, PreviewProfileSummary, PreviewProfileValues, PreviewVaultBackend, PreviewVaultList, PreviewVaultState } from '../../shared/preview-tab';
import type { TotpConfig } from './totp';

/**
 * Persistent login vault.
 * Scope by cookie partition to match logins. Load one file per scope asynchronously on first use and work from memory.
 * Encrypt passwords only with OS safeStorage. Never persist plaintext or include passwords in logs, errors or exceptions.
 * File version 2 adds optional encrypted two-factor settings (otp) to items and a profile array in the same file.
 * Apply the same encryption, atomic writes and serialized queue to code settings and profiles. Exclude values from logs and errors.
 */

/** Current write version. Read 1 (no profiles or codes) and 2. Treat other versions as corrupt. */
const VERSION = 2;
const READABLE_VERSIONS: readonly unknown[] = [1, 2];
const ITEM_LIMIT = 20000;
const NEVER_LIMIT = 500;
const USERNAME_LIMIT = 256;
const PASSWORD_LIMIT = 1024;
/** saveMany encryption concurrency on macOS and Windows, cancellation check interval and Linux yield interval. */
const ENCRYPT_PARALLEL = 8;
const ENCRYPT_SLICE = 20;
/** Record usage in memory immediately and batch disk writes after this delay. */
const TOUCH_DELAY_MS = 2000;

/** Subset of safeStorage used by the vault, replaceable in tests. */
export interface VaultSafeStorage {
  isEncryptionAvailable(): boolean;
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
  /** Whether the check started by isEncryptionAvailable() is pending. Provided only by the app keyring gate. */
  isChecking?(): boolean;
}

export interface VaultDeps {
  dataDirectory: string;
  platform: NodeJS.Platform;
  safeStorage: VaultSafeStorage;
  log(line: string): void;
  /** First scope load completed. Recheck scopes where count returned zero. */
  loaded?(partition: string): void;
}

/** Save failures: no-keyring means no secure OS store, unavailable means verification must wait for another attempt. */
export type VaultSaveFailure = 'no-keyring' | 'unavailable' | 'full' | 'too-long' | 'bad-origin' | 'broken' | 'save-failed';
export type VaultSaveResult = { ok: true; id: string; update: boolean } | { ok: false; reason: VaultSaveFailure };
/** no-password indicates a code-only entry. */
export type VaultRevealResult = { ok: true; secret: string } | { ok: false; reason: 'not-found' | 'changed' | 'no-password' | 'no-keyring' | 'unavailable' | 'decrypt-failed' };
/** Two-factor save failures. not-found indicates a missing itemId. */
export type VaultCodeSaveResult = { ok: true; id: string } | { ok: false; reason: 'not-found' | 'bad-origin' | 'too-long' | 'full' | 'no-keyring' | 'unavailable' | 'broken' | 'save-failed' | 'cancelled' };
export type VaultCodeRevealResult = { ok: true; config: TotpConfig } | { ok: false; reason: 'not-found' | 'changed' | 'no-code' | 'no-keyring' | 'unavailable' | 'decrypt-failed' };
export type VaultProfileRevealResult = { ok: true; values: PreviewProfileValues } | { ok: false; reason: 'not-found' | 'changed' | 'no-keyring' | 'unavailable' | 'decrypt-failed' };

/** password and code indicate presence only, without exposing values. */
export interface VaultMatch { id: string; username: string; rev: number; lastUsedAt: number | null; password: boolean; code: boolean }

/** One batch import item. The caller and saveMany share length and origin checks. */
export interface VaultImportEntry { origin: string; username: string; password: string; otp?: TotpConfig }
export type VaultImportResult =
  | { ok: true; added: number; updated: number; kept: number; full: number; tooLong: number }
  | { ok: false; reason: 'cancelled' | 'no-keyring' | 'unavailable' | 'broken' | 'save-failed' };

/** Base64 ciphertext and its encryption scheme. */
interface Cipher { secret: string; scheme: 'async' | 'sync' }

/** An empty secret requires otp. Store encrypted TotpConfig JSON in otp alongside otpScheme. */
interface VaultItem {
  id: string; origin: string; username: string; secret: string; scheme: 'async' | 'sync';
  otp?: string; otpScheme?: 'async' | 'sync';
  rev: number; createdAt: number; updatedAt: number; lastUsedAt: number | null;
}

/** data contains encrypted PreviewProfileValues JSON. kinds lists populated field types in plaintext. */
interface VaultProfile {
  id: string; label: string; kinds: BrowserProfileKind[]; data: string; scheme: 'async' | 'sync';
  rev: number; createdAt: number; updatedAt: number; lastUsedAt: number | null;
}

/**
 * broken protects an existing unreadable file by rejecting changes.
 * index maps origins to items for count, codeCount and matches. Reset to null on possible changes and rebuild on the next read.
 * touching schedules a pending usage write.
 */
interface ScopeRecord {
  items: VaultItem[]; never: string[]; profiles: VaultProfile[]; broken: boolean; loaded: boolean; loading: Promise<void> | null; queue: Promise<unknown>;
  index: Map<string, { items: VaultItem[]; codes: number }> | null; touching: ReturnType<typeof setTimeout> | null;
}

interface KeyringStatus { state: PreviewVaultState; backend: PreviewVaultBackend }

/** Save and fill only for exact HTTP(S) origins including ports. Reject opaque, empty and other origins. */
export function isStorableOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || origin === 'null') return false;
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch { return false; }
}

/** Flag unencrypted HTTP except loopback (localhost, 127.0.0.1, [::1]). Ignore parse failures. */
export function isPlainHttpOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    return !(parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  } catch { return false; }
}

/** Show the first two username characters followed by *** in results and approval cards. This is not secret. */
export function maskUsername(username: string): string {
  return `${Array.from(username).slice(0, 2).join('')}***`;
}

export interface Vault {
  /** Check the keyring on first user list, save or fill. Cache ready and no-keyring. Retry failures and pending checks later. */
  status(): Promise<KeyringStatus>;
  /** Return cached status without starting a check, or null if unknown. */
  knownState(): PreviewVaultState | null;
  load(partition: string): Promise<void>;
  list(partition: string): Promise<PreviewVaultList>;
  /** Read memory only. For unloaded scopes return zero and start loading, then call deps.loaded. */
  count(partition: string, origin: string): number;
  matches(partition: string, origin: string): VaultMatch[];
  /** Look up public item fields by ID after scope load, or return null. */
  find(partition: string, id: string): (VaultMatch & { origin: string }) | null;
  isNever(partition: string, origin: string): boolean;
  save(partition: string, entry: { origin: string; username: string; password: string }): Promise<VaultSaveResult>;
  remove(partition: string, ids: string[]): Promise<number>;
  forget(partition: string, origins: string[]): Promise<number>;
  never(partition: string, origin: string): Promise<boolean>;
  /** Decrypt passwords only during fill. Return changed for rev mismatch or no-password for code-only items. */
  reveal(partition: string, id: string, rev: number): Promise<VaultRevealResult>;
  /** Update usage in memory immediately and batch writes per scope after 2 s. Ignore broken scopes and missing items. */
  touch(partition: string, id: string): Promise<void>;
  /**
   * Import passwords in one write. The last entry wins for duplicate site and username pairs.
   * Check valid during encryption and immediately before mutation. Return cancelled on false. Once mutation begins it stands.
   */
  saveMany(partition: string, entries: VaultImportEntry[], options: { conflict: 'skip' | 'overwrite'; valid: () => boolean }): Promise<VaultImportResult>;

  /**
   * Attach a code to itemId (rev+1) if supplied. Otherwise match a storable origin and username (default '')
   * or create a code-only item.
   */
  /** Check optional valid after encryption and queuing, just before mutation. Return cancelled without changes on false. */
  saveCode(partition: string, entry: { itemId?: string; origin?: string; username?: string; config: TotpConfig; valid?: () => boolean }): Promise<VaultCodeSaveResult>;
  /** Delete code-only entries or clear just the code (rev+1). Return true if anything was removed. */
  removeCode(partition: string, id: string): Promise<boolean>;
  /** Decrypt code settings only for fill or copy. As with reveal, return changed for rev mismatch or no-code if absent. */
  revealCode(partition: string, id: string, rev: number): Promise<VaultCodeRevealResult>;
  /** Count items with codes for the origin in memory. For unloaded scopes return zero and start loading. */
  codeCount(partition: string, origin: string): number;

  /** Read memory only. For unloaded scopes return an empty array and start loading, then call deps.loaded. */
  profiles(partition: string): PreviewProfileSummary[];
  profileCount(partition: string): number;
  /** Look up public profile fields by ID after scope load, or return null. */
  findProfile(partition: string, id: string): PreviewProfileSummary | null;
  /** Validate and save. For existing IDs require matching rev or return changed. */
  saveProfile(partition: string, input: PreviewProfileInput): Promise<PreviewProfileSaveResult>;
  removeProfiles(partition: string, ids: string[]): Promise<number>;
  /** Decrypt profile values only for fill or edit forms. Return changed for rev mismatch. */
  revealProfile(partition: string, id: string, rev: number): Promise<VaultProfileRevealResult>;
  touchProfile(partition: string, id: string): Promise<void>;
}

const OPTIONAL_CIPHER_SCHEMES: readonly unknown[] = ['async', 'sync'];

function readItem(value: unknown): VaultItem | null {
  const row = value as Partial<VaultItem> | null;
  if (!row || typeof row.id !== 'string' || typeof row.origin !== 'string' || typeof row.username !== 'string' || typeof row.secret !== 'string'
    || (row.scheme !== 'async' && row.scheme !== 'sync') || typeof row.rev !== 'number' || typeof row.createdAt !== 'number' || typeof row.updatedAt !== 'number'
    || (row.lastUsedAt !== null && typeof row.lastUsedAt !== 'number')) return null;
  // Code ciphertext and scheme must occur together. Require at least a password or code.
  if ((row.otp === undefined) !== (row.otpScheme === undefined)) return null;
  if (row.otp !== undefined && (typeof row.otp !== 'string' || !row.otp || !OPTIONAL_CIPHER_SCHEMES.includes(row.otpScheme))) return null;
  if (!row.secret && row.otp === undefined) return null;
  const item: VaultItem = { id: row.id, origin: row.origin, username: row.username, secret: row.secret, scheme: row.scheme, rev: row.rev,
    createdAt: row.createdAt, updatedAt: row.updatedAt, lastUsedAt: row.lastUsedAt };
  if (row.otp !== undefined && row.otpScheme !== undefined) { item.otp = row.otp; item.otpScheme = row.otpScheme; }
  return item;
}

function readProfile(value: unknown): VaultProfile | null {
  const row = value as Partial<VaultProfile> | null;
  if (!row || typeof row.id !== 'string' || typeof row.label !== 'string' || !Array.isArray(row.kinds) || typeof row.data !== 'string' || !row.data
    || (row.scheme !== 'async' && row.scheme !== 'sync') || typeof row.rev !== 'number' || typeof row.createdAt !== 'number' || typeof row.updatedAt !== 'number'
    || (row.lastUsedAt !== null && typeof row.lastUsedAt !== 'number')) return null;
  if (Array.from(row.label).length > BROWSER_FILL_LIMITS.label) return null;
  const kinds = row.kinds as unknown[];
  if (kinds.some(kind => !BROWSER_PROFILE_KINDS.includes(kind as BrowserProfileKind)) || new Set(kinds).size !== kinds.length) return null;
  return { id: row.id, label: row.label, kinds: kinds as BrowserProfileKind[], data: row.data, scheme: row.scheme, rev: row.rev,
    createdAt: row.createdAt, updatedAt: row.updatedAt, lastUsedAt: row.lastUsedAt };
}

const summaryOf = (profile: VaultProfile): PreviewProfileSummary => ({ id: profile.id, label: profile.label, kinds: [...profile.kinds], rev: profile.rev, updatedAt: profile.updatedAt, lastUsedAt: profile.lastUsedAt });

/** Validate decrypted code settings. Return null for malformed data. */
function readConfig(text: string): TotpConfig | null {
  try {
    const row = JSON.parse(text) as Partial<TotpConfig> | null;
    if (!row || typeof row.secret !== 'string' || !/^[A-Z2-7]+$/.test(row.secret)
      || (row.algorithm !== 'SHA1' && row.algorithm !== 'SHA256' && row.algorithm !== 'SHA512')
      || (row.digits !== 6 && row.digits !== 7 && row.digits !== 8)
      || typeof row.period !== 'number' || !Number.isInteger(row.period) || row.period < 15 || row.period > 120) return null;
    return { secret: row.secret, algorithm: row.algorithm, digits: row.digits, period: row.period };
  } catch { return null; }
}

/** Validate decrypted profile values. Reject unknown fields or nonstrings with null. */
function readValues(text: string): PreviewProfileValues | null {
  try {
    const row = JSON.parse(text) as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const values: PreviewProfileValues = {};
    for (const kind of BROWSER_PROFILE_KINDS) {
      const each = row[kind];
      if (each === undefined) continue;
      if (typeof each !== 'string') return null;
      values[kind] = each;
    }
    return Object.keys(row).every(key => (BROWSER_PROFILE_KINDS as readonly string[]).includes(key)) ? values : null;
  } catch { return null; }
}

export function createVault(deps: VaultDeps): Vault {
  const directory = join(deps.dataDirectory, 'browser-vault');
  const scopes = new Map<string, ScopeRecord>();
  const storage = deps.safeStorage;
  let known: KeyringStatus | null = null;
  let probing: Promise<KeyringStatus> | null = null;

  const fileOf = (partition: string): string => join(directory, `${createHash('sha256').update(partition).digest('hex').slice(0, 32)}.json`);
  const errorCode = (error: unknown): string => String((error as NodeJS.ErrnoException)?.code ?? 'error');

  function backendOf(): PreviewVaultBackend {
    if (deps.platform === 'darwin') return 'keychain';
    if (deps.platform === 'win32') return 'dpapi';
    if (deps.platform !== 'linux') return 'unknown';
    let name = '';
    try { name = storage.getSelectedStorageBackend?.() ?? ''; } catch { name = ''; }
    if (name === 'gnome_libsecret') return 'libsecret';
    if (name.startsWith('kwallet')) return 'kwallet';
    return 'unknown';
  }

  const matchOf = (item: VaultItem): VaultMatch => ({ id: item.id, username: item.username, rev: item.rev, lastUsedAt: item.lastUsedAt, password: !!item.secret, code: !!item.otp });

  const hasKeyringHead =(data: Buffer): boolean => data.subarray(0, 3).toString('latin1') === 'v11';

  async function probe(): Promise<KeyringStatus> {
    const backend = backendOf();
    try {
      if (deps.platform === 'darwin' || deps.platform === 'win32') {
        return { state: (await storage.isAsyncEncryptionAvailable()) ? 'ready' : 'unavailable', backend };
      }
      if (deps.platform !== 'linux') return { state: 'no-keyring', backend };
      const name = storage.getSelectedStorageBackend?.() ?? 'unknown';
      if (name === 'basic_text' || name === 'unknown') return { state: 'no-keyring', backend };
      // Order matters. isEncryptionAvailable() starts verification, so check pending status afterward.
      if (!storage.isEncryptionAvailable()) return { state: storage.isChecking?.() ? 'waiting' : 'unavailable', backend };
      // Require a v11 prefix. Fixed-key v10 lacks keyring protection. Never fall back to plaintext.
      return { state: hasKeyringHead(storage.encryptString('lair')) ? 'ready' : 'no-keyring', backend };
    } catch { return { state: 'unavailable', backend }; }
  }

  function status(): Promise<KeyringStatus> {
    if (known) return Promise.resolve(known);
    probing ??= probe().then(result => {
      if (result.state !== 'unavailable' && result.state !== 'waiting') known = result;
      return result;
    }).finally(() => { probing = null; });
    return probing;
  }

  async function encrypt(text: string): Promise<{ ok: true; secret: string; scheme: 'async' | 'sync' } | { ok: false; reason: 'no-keyring' | 'unavailable' }> {
    const current = await status();
    if (current.state !== 'ready') return { ok: false, reason: current.state === 'no-keyring' ? 'no-keyring' : 'unavailable' };
    try {
      if (deps.platform === 'linux') {
        const data = storage.encryptString(text);
        if (!hasKeyringHead(data)) return { ok: false, reason: 'no-keyring' };
        return { ok: true, secret: data.toString('base64'), scheme: 'sync' };
      }
      return { ok: true, secret: (await storage.encryptStringAsync(text)).toString('base64'), scheme: 'async' };
    } catch { return { ok: false, reason: 'unavailable' }; }
  }

  async function decrypt(cipher: Cipher): Promise<{ ok: true; text: string; reEncrypt: boolean } | { ok: false }> {
    try {
      const data = Buffer.from(cipher.secret, 'base64');
      if (cipher.scheme === 'async') {
        const done = await storage.decryptStringAsync(data);
        return { ok: true, text: done.result, reEncrypt: done.shouldReEncrypt };
      }
      return { ok: true, text: storage.decryptString(data), reEncrypt: false };
    } catch { return { ok: false }; }
  }

  async function readScope(partition: string, record: ScopeRecord): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(fileOf(partition), 'utf8')) as { version?: unknown; items?: unknown; never?: unknown; profiles?: unknown } | null;
      if (raw && READABLE_VERSIONS.includes(raw.version) && Array.isArray(raw.items)) {
        // Preserve readable items but block overwrites on malformed entries, duplicate IDs, excess items or nonstring exclusions.
        let intact = true;
        const seen = new Set<string>();
        for (const value of raw.items) {
          const item = readItem(value);
          if (!item || seen.has(item.id) || record.items.length >= ITEM_LIMIT) { intact = false; continue; }
          seen.add(item.id);
          record.items.push(item);
        }
        if (Array.isArray(raw.never)) {
          const texts = raw.never.filter((value): value is string => typeof value === 'string');
          if (texts.length !== raw.never.length || texts.length > NEVER_LIMIT) intact = false;
          record.never = texts.slice(0, NEVER_LIMIT);
        } else if (raw.never !== undefined) intact = false;
        // Only v2 has profiles. Treat v1 as empty and apply the same partial corruption rule for invalid profiles, duplicate IDs or excess entries.
        if (raw.version === 2 && Array.isArray(raw.profiles)) {
          const seenProfiles = new Set<string>();
          for (const value of raw.profiles) {
            const profile = readProfile(value);
            if (!profile || seenProfiles.has(profile.id) || record.profiles.length >= BROWSER_FILL_LIMITS.profiles) { intact = false; continue; }
            seenProfiles.add(profile.id);
            record.profiles.push(profile);
          }
        } else if (raw.version === 2 && raw.profiles !== undefined) intact = false;
        if (!intact) {
          record.broken = true;
          deps.log('금고 파일의 일부가 올바르지 않아 원본을 지키려고 바꾸기를 막았어');
        }
      } else {
        record.broken = true;
        deps.log('금고 파일의 모양을 알 수 없어 원본을 지키려고 바꾸기를 막았어');
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        record.broken = true;
        deps.log(`금고를 읽지 못해 원본을 지키려고 바꾸기를 막았어 · ${errorCode(error)}`);
      }
    }
    record.index = null;
    record.loaded = true;
  }

  function scopeOf(partition: string): ScopeRecord {
    let record = scopes.get(partition);
    if (!record) {
      record = { items: [], never: [], profiles: [], broken: false, loaded: false, loading: null, queue: Promise.resolve(), index: null, touching: null };
      scopes.set(partition, record);
    }
    return record;
  }

  /** Build the origin index on demand in one pass, preserving item order. */
  function indexOf(record: ScopeRecord): Map<string, { items: VaultItem[]; codes: number }> {
    if (record.index) return record.index;
    const index = new Map<string, { items: VaultItem[]; codes: number }>();
    for (const item of record.items) {
      let bucket = index.get(item.origin);
      if (!bucket) { bucket = { items: [], codes: 0 }; index.set(item.origin, bucket); }
      bucket.items.push(item);
      if (item.otp) bucket.codes += 1;
    }
    record.index = index;
    return index;
  }

  function load(partition: string): Promise<void> {
    const record = scopeOf(partition);
    if (record.loaded) return Promise.resolve();
    record.loading ??= readScope(partition, record).then(() => { record.loading = null; deps.loaded?.(partition); });
    return record.loading;
  }

  /** Write the scope via temporary file and rename. Use 0700 for directories and 0600 for files. */
  async function write(partition: string, record: ScopeRecord): Promise<boolean> {
    const file = fileOf(partition);
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ version: VERSION, items: record.items, never: record.never, profiles: record.profiles }), { mode: 0o600 });
      await rename(temporary, file);
      return true;
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      deps.log(`금고를 쓰지 못했어 · ${errorCode(error)}`);
      return false;
    }
  }

  /** Serialize changes and writes per scope. Restore memory on write failure and skip writes when change returns false. */
  function mutate<T, F extends string = VaultSaveFailure>(partition: string, record: ScopeRecord, change: () => { changed: boolean; value: T } | { fail: F }): Promise<{ ok: true; value: T } | { ok: false; reason: F | 'broken' | 'save-failed' }> {
    const run = async (): Promise<{ ok: true; value: T } | { ok: false; reason: F | 'broken' | 'save-failed' }> => {
      await load(partition);
      if (record.broken) return { ok: false, reason: 'broken' };
      const before = { items: record.items.map(item => ({ ...item })), never: [...record.never], profiles: record.profiles.map(profile => ({ ...profile, kinds: [...profile.kinds] })) };
      const outcome = change();
      record.index = null;
      if ('fail' in outcome) return { ok: false, reason: outcome.fail };
      if (outcome.changed && !(await write(partition, record))) {
        record.items = before.items;
        record.never = before.never;
        record.profiles = before.profiles;
        record.index = null;
        return { ok: false, reason: 'save-failed' };
      }
      return { ok: true, value: outcome.value };
    };
    const next = record.queue.then(run, run);
    record.queue = next.catch(() => undefined);
    return next;
  }

  /** Reencrypt legacy ciphertext detected during decryption. Replace only after successful encryption and if apply permits it. Preserve original data on failure. */
  function refresh(partition: string, record: ScopeRecord, text: string, apply: (made: Cipher) => boolean): void {
    void encrypt(text).then(made => {
      if (!made.ok) return undefined;
      return mutate(partition, record, () => (apply(made) ? { changed: true, value: null } : { changed: false, value: null }));
    }).catch(() => undefined);
  }

  return {
    status,
    knownState: () => known?.state ?? null,
    load,

    async list(partition) {
      const [current] = await Promise.all([status(), load(partition)]);
      const record = scopeOf(partition);
      return {
        // The list API lacks a corruption flag. Report protected scopes as 'unavailable' and block changes.
        state: record.broken && current.state === 'ready' ? 'unavailable' : current.state, backend: current.backend,
        items: record.items.map(item => ({ id: item.id, origin: item.origin, username: item.username, createdAt: item.createdAt, lastUsedAt: item.lastUsedAt, password: !!item.secret, code: !!item.otp })),
        never: [...record.never],
        profiles: record.profiles.map(summaryOf),
      };
    },

    count(partition, origin) {
      const record = scopeOf(partition);
      if (!record.loaded) { void load(partition); return 0; }
      return indexOf(record).get(origin)?.items.length ?? 0;
    },

    matches(partition, origin) {
      const record = scopeOf(partition);
      if (!record.loaded) { void load(partition); return []; }
      return (indexOf(record).get(origin)?.items ?? []).map(matchOf);
    },

    codeCount(partition, origin) {
      const record = scopeOf(partition);
      if (!record.loaded) { void load(partition); return 0; }
      return indexOf(record).get(origin)?.codes ?? 0;
    },

    find(partition, id) {
      const item = scopeOf(partition).items.find(each => each.id === id);
      return item ? { ...matchOf(item), origin: item.origin } : null;
    },

    profiles(partition) {
      const record = scopeOf(partition);
      if (!record.loaded) { void load(partition); return []; }
      return record.profiles.map(summaryOf);
    },

    profileCount(partition) {
      const record = scopeOf(partition);
      if (!record.loaded) { void load(partition); return 0; }
      return record.profiles.length;
    },

    findProfile(partition, id) {
      const profile = scopeOf(partition).profiles.find(each => each.id === id);
      return profile ? summaryOf(profile) : null;
    },

    isNever(partition, origin) {
      return scopeOf(partition).never.includes(origin);
    },

    async save(partition, entry) {
      if (!isStorableOrigin(entry.origin)) return { ok: false, reason: 'bad-origin' };
      if (entry.username.length > USERNAME_LIMIT || entry.password.length > PASSWORD_LIMIT || !entry.password) return { ok: false, reason: 'too-long' };
      const made = await encrypt(entry.password);
      if (!made.ok) return made;
      const record = scopeOf(partition);
      const result = await mutate<{ id: string; update: boolean }>(partition, record, () => {
        const time = Date.now();
        const same = record.items.find(item => item.origin === entry.origin && item.username === entry.username);
        if (same) {
          same.secret = made.secret;
          same.scheme = made.scheme;
          same.rev += 1;
          same.updatedAt = time;
          return { changed: true, value: { id: same.id, update: true } };
        }
        if (record.items.length >= ITEM_LIMIT) return { fail: 'full' as const };
        const item: VaultItem = { id: randomUUID(), origin: entry.origin, username: entry.username, secret: made.secret, scheme: made.scheme, rev: 1, createdAt: time, updatedAt: time, lastUsedAt: null };
        record.items.push(item);
        return { changed: true, value: { id: item.id, update: false } };
      });
      return result.ok ? { ok: true, id: result.value.id, update: result.value.update } : result;
    },

    async remove(partition, ids) {
      const record = scopeOf(partition);
      const result = await mutate(partition, record, () => {
        const drop = new Set(ids);
        const before = record.items.length;
        record.items = record.items.filter(item => !drop.has(item.id));
        return { changed: record.items.length !== before, value: before - record.items.length };
      });
      return result.ok ? result.value : 0;
    },

    async forget(partition, origins) {
      const record = scopeOf(partition);
      const result = await mutate(partition, record, () => {
        const drop = new Set(origins);
        const before = record.never.length;
        record.never = record.never.filter(origin => !drop.has(origin));
        return { changed: record.never.length !== before, value: before - record.never.length };
      });
      return result.ok ? result.value : 0;
    },

    async never(partition, origin) {
      if (!isStorableOrigin(origin)) return false;
      const record = scopeOf(partition);
      const result = await mutate(partition, record, () => {
        if (record.never.includes(origin)) return { changed: false, value: true };
        if (record.never.length >= NEVER_LIMIT) return { fail: 'full' as const };
        record.never.push(origin);
        return { changed: true, value: true };
      });
      return result.ok;
    },

    async reveal(partition, id, rev) {
      await load(partition);
      const record = scopeOf(partition);
      const item = record.items.find(each => each.id === id);
      if (!item) return { ok: false, reason: 'not-found' };
      if (item.rev !== rev) return { ok: false, reason: 'changed' };
      if (!item.secret) return { ok: false, reason: 'no-password' };
      const current = await status();
      if (current.state !== 'ready') return { ok: false, reason: current.state === 'no-keyring' ? 'no-keyring' : 'unavailable' };
      const opened = await decrypt(item);
      if (!opened.ok) return { ok: false, reason: 'decrypt-failed' };
      if (opened.reEncrypt) {
        refresh(partition, record, opened.text, made => {
          const live = record.items.find(each => each.id === id);
          if (!live || live.rev !== rev || !live.secret) return false;
          live.secret = made.secret;
          live.scheme = made.scheme;
          return true;
        });
      }
      return { ok: true, secret: opened.text };
    },

    async saveCode(partition, entry) {
      const record = scopeOf(partition);
      const username = entry.username ?? '';
      if (entry.itemId === undefined) {
        if (!entry.origin || !isStorableOrigin(entry.origin)) return { ok: false, reason: 'bad-origin' };
        if (username.length > USERNAME_LIMIT) return { ok: false, reason: 'too-long' };
      } else {
        await load(partition);
        if (!record.items.some(each => each.id === entry.itemId)) return { ok: false, reason: 'not-found' };
      }
      const made = await encrypt(JSON.stringify(entry.config));
      if (!made.ok) return made;
      const result = await mutate<{ id: string } | null, 'full' | 'cancelled'>(partition, record, () => {
        if (entry.valid && !entry.valid()) return { fail: 'cancelled' as const };
        const time = Date.now();
        const same = entry.itemId !== undefined
          ? record.items.find(item => item.id === entry.itemId)
          : record.items.find(item => item.origin === entry.origin && item.username === username);
        if (same) {
          same.otp = made.secret;
          same.otpScheme = made.scheme;
          same.rev += 1;
          same.updatedAt = time;
          return { changed: true, value: { id: same.id } };
        }
        if (entry.itemId !== undefined) return { changed: false, value: null };
        if (record.items.length >= ITEM_LIMIT) return { fail: 'full' as const };
        const item: VaultItem = { id: randomUUID(), origin: entry.origin ?? '', username, secret: '', scheme: made.scheme, otp: made.secret, otpScheme: made.scheme,
          rev: 1, createdAt: time, updatedAt: time, lastUsedAt: null };
        record.items.push(item);
        return { changed: true, value: { id: item.id } };
      });
      if (!result.ok) return result;
      return result.value ? { ok: true, id: result.value.id } : { ok: false, reason: 'not-found' };
    },

    async removeCode(partition, id) {
      const record = scopeOf(partition);
      const result = await mutate(partition, record, () => {
        const item = record.items.find(each => each.id === id);
        if (!item || !item.otp) return { changed: false, value: false };
        if (!item.secret) {
          record.items = record.items.filter(each => each !== item);
        } else {
          delete item.otp;
          delete item.otpScheme;
          item.rev += 1;
          item.updatedAt = Date.now();
        }
        return { changed: true, value: true };
      });
      return result.ok && result.value;
    },

    async revealCode(partition, id, rev) {
      await load(partition);
      const record = scopeOf(partition);
      const item = record.items.find(each => each.id === id);
      if (!item) return { ok: false, reason: 'not-found' };
      if (item.rev !== rev) return { ok: false, reason: 'changed' };
      if (!item.otp || !item.otpScheme) return { ok: false, reason: 'no-code' };
      const current = await status();
      if (current.state !== 'ready') return { ok: false, reason: current.state === 'no-keyring' ? 'no-keyring' : 'unavailable' };
      const opened = await decrypt({ secret: item.otp, scheme: item.otpScheme });
      if (!opened.ok) return { ok: false, reason: 'decrypt-failed' };
      const config = readConfig(opened.text);
      if (!config) return { ok: false, reason: 'decrypt-failed' };
      if (opened.reEncrypt) {
        refresh(partition, record, opened.text, made => {
          const live = record.items.find(each => each.id === id);
          if (!live || live.rev !== rev || !live.otp) return false;
          live.otp = made.secret;
          live.otpScheme = made.scheme;
          return true;
        });
      }
      return { ok: true, config };
    },

    async saveProfile(partition, input) {
      const label = input.label.trim();
      if (!label) return { ok: false, reason: 'bad-value' };
      if (Array.from(label).length > BROWSER_FILL_LIMITS.label) return { ok: false, reason: 'too-long' };
      const source = input.values as Record<string, unknown>;
      if (!source || typeof source !== 'object' || Object.keys(source).some(key => !(BROWSER_PROFILE_KINDS as readonly string[]).includes(key))) return { ok: false, reason: 'bad-value' };
      const values: PreviewProfileValues = {};
      const kinds: BrowserProfileKind[] = [];
      for (const kind of BROWSER_PROFILE_KINDS) {
        const each = source[kind];
        if (each === undefined) continue;
        if (typeof each !== 'string') return { ok: false, reason: 'bad-value' };
        const text = each.trim();
        if (!text) continue;
        const limit = kind === 'address-line1' || kind === 'address-line2' ? BROWSER_FILL_LIMITS.street : BROWSER_FILL_LIMITS.value;
        if (Array.from(text).length > limit) return { ok: false, reason: 'too-long' };
        if (kind === 'country' && !/^[A-Z]{2}$/.test(text)) return { ok: false, reason: 'bad-value' };
        values[kind] = text;
        kinds.push(kind);
      }
      if (!kinds.length) return { ok: false, reason: 'bad-value' };
      const made = await encrypt(JSON.stringify(values));
      if (!made.ok) return made;
      const record = scopeOf(partition);
      const result = await mutate<{ id: string } | 'changed', 'full'>(partition, record, () => {
        const time = Date.now();
        if (input.id !== undefined) {
          const same = record.profiles.find(profile => profile.id === input.id);
          if (!same || same.rev !== input.rev) return { changed: false, value: 'changed' as const };
          same.label = label;
          same.kinds = kinds;
          same.data = made.secret;
          same.scheme = made.scheme;
          same.rev += 1;
          same.updatedAt = time;
          return { changed: true, value: { id: same.id } };
        }
        if (record.profiles.length >= BROWSER_FILL_LIMITS.profiles) return { fail: 'full' as const };
        const profile: VaultProfile = { id: randomUUID(), label, kinds, data: made.secret, scheme: made.scheme, rev: 1, createdAt: time, updatedAt: time, lastUsedAt: null };
        record.profiles.push(profile);
        return { changed: true, value: { id: profile.id } };
      });
      if (!result.ok) return result;
      return result.value === 'changed' ? { ok: false, reason: 'changed' } : { ok: true, id: result.value.id };
    },

    async removeProfiles(partition, ids) {
      const record = scopeOf(partition);
      const result = await mutate(partition, record, () => {
        const drop = new Set(ids);
        const before = record.profiles.length;
        record.profiles = record.profiles.filter(profile => !drop.has(profile.id));
        return { changed: record.profiles.length !== before, value: before - record.profiles.length };
      });
      return result.ok ? result.value : 0;
    },

    async revealProfile(partition, id, rev) {
      await load(partition);
      const record = scopeOf(partition);
      const profile = record.profiles.find(each => each.id === id);
      if (!profile) return { ok: false, reason: 'not-found' };
      if (profile.rev !== rev) return { ok: false, reason: 'changed' };
      const current = await status();
      if (current.state !== 'ready') return { ok: false, reason: current.state === 'no-keyring' ? 'no-keyring' : 'unavailable' };
      const opened = await decrypt({ secret: profile.data, scheme: profile.scheme });
      if (!opened.ok) return { ok: false, reason: 'decrypt-failed' };
      const values = readValues(opened.text);
      if (!values) return { ok: false, reason: 'decrypt-failed' };
      if (opened.reEncrypt) {
        refresh(partition, record, opened.text, made => {
          const live = record.profiles.find(each => each.id === id);
          if (!live || live.rev !== rev) return false;
          live.data = made.secret;
          live.scheme = made.scheme;
          return true;
        });
      }
      return { ok: true, values };
    },

    async touchProfile(partition, id) {
      const record = scopeOf(partition);
      await mutate(partition, record, () => {
        const profile = record.profiles.find(each => each.id === id);
        if (!profile) return { changed: false, value: null };
        profile.lastUsedAt = Date.now();
        return { changed: true, value: null };
      });
    },

    async touch(partition, id) {
      const record = scopeOf(partition);
      await load(partition);
      if (record.broken) return;
      const item = record.items.find(each => each.id === id);
      if (!item) return;
      item.lastUsedAt = Date.now();
      if (record.touching) return;
      // Queue one write. The timer allows app exit.
      record.touching = setTimeout(() => {
        record.touching = null;
        void mutate(partition, record, () => ({ changed: true, value: null }));
      }, TOUCH_DELAY_MS);
      record.touching.unref();
    },

    async saveMany(partition, entries, options) {
      const record = scopeOf(partition);
      await load(partition);
      if (record.broken) return { ok: false, reason: 'broken' };
      const keyOf = (origin: string, username: string): string => `${origin}\n${username}`;
      // Last duplicate wins within the batch.
      const unique = new Map<string, VaultImportEntry>();
      for (const entry of entries) unique.set(keyOf(entry.origin, entry.username), entry);
      const present = new Set<string>();
      for (const item of record.items) present.add(keyOf(item.origin, item.username));
      let tooLong = 0;
      let kept = 0;
      const todo: VaultImportEntry[] = [];
      for (const [key, entry] of unique) {
        if (entry.username.length > USERNAME_LIMIT || entry.password.length > PASSWORD_LIMIT || !entry.password) { tooLong += 1; continue; }
        // Skip encryption for excluded items.
        if (options.conflict === 'skip' && present.has(key)) { kept += 1; continue; }
        todo.push(entry);
      }
      type Made = { entry: VaultImportEntry; secret: Cipher; otp: Cipher | null };
      type Failure = { ok: false; reason: 'no-keyring' | 'unavailable' };
      const prepare = async (entry: VaultImportEntry): Promise<{ ok: true; made: Made } | Failure> => {
        const secret = await encrypt(entry.password);
        if (!secret.ok) return secret;
        if (!entry.otp) return { ok: true, made: { entry, secret, otp: null } };
        const otp = await encrypt(JSON.stringify(entry.otp));
        return otp.ok ? { ok: true, made: { entry, secret, otp } } : otp;
      };
      const prepared: Made[] = [];
      const width = deps.platform === 'linux' ? 1 : ENCRYPT_PARALLEL;
      for (let start = 0; start < todo.length; start += ENCRYPT_SLICE) {
        if (!options.valid()) return { ok: false, reason: 'cancelled' };
        const slice = todo.slice(start, start + ENCRYPT_SLICE);
        for (let from = 0; from < slice.length; from += width) {
          const done = await Promise.all(slice.slice(from, from + width).map(prepare));
          for (const each of done) {
            if (!each.ok) return { ok: false, reason: each.reason };
            prepared.push(each.made);
          }
        }
        // Linux encryption is synchronous, so yield after each chunk.
        if (deps.platform === 'linux') await new Promise<void>(resolve => { setImmediate(resolve); });
      }
      const result = await mutate<{ added: number; updated: number; kept: number; full: number }, 'cancelled'>(partition, record, () => {
        if (!options.valid()) return { fail: 'cancelled' as const };
        const time = Date.now();
        const byKey = new Map<string, VaultItem>();
        for (const item of record.items) byKey.set(keyOf(item.origin, item.username), item);
        const counts = { added: 0, updated: 0, kept: 0, full: 0 };
        for (const { entry, secret, otp } of prepared) {
          const key = keyOf(entry.origin, entry.username);
          const same = byKey.get(key);
          if (same) {
            if (options.conflict === 'skip') { counts.kept += 1; continue; }
            same.secret = secret.secret;
            same.scheme = secret.scheme;
            if (otp) { same.otp = otp.secret; same.otpScheme = otp.scheme; }
            same.rev += 1;
            same.updatedAt = time;
            counts.updated += 1;
            continue;
          }
          if (record.items.length >= ITEM_LIMIT) { counts.full += 1; continue; }
          const item: VaultItem = { id: randomUUID(), origin: entry.origin, username: entry.username, secret: secret.secret, scheme: secret.scheme,
            rev: 1, createdAt: time, updatedAt: time, lastUsedAt: null };
          if (otp) { item.otp = otp.secret; item.otpScheme = otp.scheme; }
          record.items.push(item);
          byKey.set(key, item);
          counts.added += 1;
        }
        return { changed: counts.added + counts.updated > 0, value: counts };
      });
      if (!result.ok) return result;
      return { ok: true, added: result.value.added, updated: result.value.updated, kept: kept + result.value.kept, full: result.value.full, tooLong };
    },
  };
}
