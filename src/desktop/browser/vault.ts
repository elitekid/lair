import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { browserNative, fileError } from './library-native';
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

interface ScopeRecord {
  state?: object;
  loaded: boolean;
  loading: Promise<void> | null;
  queue: Promise<unknown>;
  touching: ReturnType<typeof setTimeout> | null;
}

type Part = 'password' | 'code' | 'profile';
type Action = 'save' | 'code' | 'profile' | 'merge' | 'remove' | 'remove-code' | 'remove-profiles' | 'forget' | 'never' | 'replace' | 'flush' | 'touch-profile';
type Failure<A extends Action> = 'broken' | 'save-failed'
  | (A extends 'save' | 'profile' | 'code' | 'never' ? 'full' : never)
  | (A extends 'profile' ? 'changed' : never)
  | (A extends 'code' ? 'not-found' : never)
  | (A extends 'code' | 'merge' ? 'cancelled' : never);
interface Edit {
  part: Part | ''; id: string; supplied: boolean; rev: number; origin: string; username: string;
  secret: string; scheme: Cipher['scheme'] | ''; label: string; limit: number; skip: boolean;
}
interface Prepared extends Cipher { id: string; origin: string; username: string; otp: string; otpScheme: Cipher['scheme'] | '' }
interface Change { id: string; update: boolean; removed: number; added: number; updated: number; kept: number; full: number }
type Outcome<A extends Action> = { ok: true; value: Change; changed: boolean } | { ok: false; reason: Failure<A> };
type Missing<P extends Part> = 'not-found' | 'changed' | (P extends 'password' ? 'no-password' : P extends 'code' ? 'no-code' : never);
interface VaultEntries {
  vtLoad(dir: string, partition: string, kinds: readonly string[], profiles: number, label: number): Promise<object>;
  vtStatus(state: object): string;
  vtWrite(dir: string, partition: string, bytes: Buffer): Promise<string>;
  vtMutate<A extends Action>(state: object, edit: Edit & { action: A }, keys: string[], entries: Prepared[], now: number):
    Change & { reason: '' | Failure<A>; bytes: Buffer };
  vtFinish(state: object, written: boolean): void;
  vtTouch(state: object, id: string, now: number): boolean;
  vtList(state: object): string;
  vtCount(state: object, origin: string, codes: boolean): number;
  vtMatches(state: object, origin: string): VaultMatch[];
  vtFind(state: object, id: string): (VaultMatch & { origin: string }) | null;
  vtIsNever(state: object, origin: string): boolean;
  vtProfiles(state: object): PreviewProfileSummary[];
  vtProfileCount(state: object): number;
  vtFindProfile(state: object, id: string): PreviewProfileSummary | null;
  vtCipher<P extends Part>(state: object, part: P, id: string, rev: number): Cipher & { reason: '' | Missing<P> };
  vtOrigin(origin: string, canonical: string): boolean;
  vtCheck(origin: string, canonical: string, username: string, length: number, code: boolean): '' | 'bad-origin' | 'too-long';
  vtPlan(state: object, entries: { origin: string; username: string; length: number }[], skip: boolean):
    { indices: number[]; kept: number; tooLong: number };
  vtInput(label: string, fields: { name: string; value: string; defined: boolean; valid: boolean }[], kinds: readonly string[],
    labelLimit: number, street: number, limit: number): { label: string; kinds: BrowserProfileKind[]; values: string; reason: '' | 'bad-value' | 'too-long' };
  vtValues(text: string, kinds: readonly string[]): string;
  tpConfig(text: string): TotpConfig | null;
}

interface KeyringStatus { state: PreviewVaultState; backend: PreviewVaultBackend }

/** The module leaves an unused time out of a row; the vault's rows carry null. */
const used = <T extends { lastUsedAt?: number | null }>(row: T): T => ({ ...row, lastUsedAt: row.lastUsedAt ?? null });

function canonicalOrigin(origin: string): string {
  try { return new URL(origin).origin; } catch { return ''; }
}

export function isStorableOrigin(origin: string): boolean {
  return browserNative<VaultEntries>().vtOrigin(origin, canonicalOrigin(origin));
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

export function createVault(deps: VaultDeps): Vault {
  const directory = join(deps.dataDirectory, 'browser-vault');
  const scopes = new Map<string, ScopeRecord>();
  const storage = deps.safeStorage;
  let known: KeyringStatus | null = null;
  let probing: Promise<KeyringStatus> | null = null;

  const native = browserNative<VaultEntries>();
  const limits = BROWSER_FILL_LIMITS;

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

  function scopeOf(partition: string): ScopeRecord {
    let record = scopes.get(partition);
    if (!record) {
      record = { loaded: false, loading: null, queue: Promise.resolve(), touching: null };
      scopes.set(partition, record);
    }
    return record;
  }

  async function readScope(partition: string, record: ScopeRecord): Promise<void> {
    let error: string;
    try {
      record.state = await native.vtLoad(directory, partition, BROWSER_PROFILE_KINDS, limits.profiles, limits.label);
      error = native.vtStatus(record.state);
    } catch {
      record.state = undefined;
      error = 'error';
    }
    if (error === 'partial') deps.log('금고 파일의 일부가 올바르지 않아 원본을 지키려고 바꾸기를 막았어');
    else if (error === 'format') deps.log('금고 파일의 모양을 알 수 없어 원본을 지키려고 바꾸기를 막았어');
    else if (error) deps.log(`금고를 읽지 못해 원본을 지키려고 바꾸기를 막았어 · ${fileError(error)}`);
    record.loaded = true;
  }

  function load(partition: string): Promise<void> {
    const record = scopeOf(partition);
    if (record.loaded) return Promise.resolve();
    record.loading ??= readScope(partition, record).then(() => { record.loading = null; deps.loaded?.(partition); });
    return record.loading;
  }

  function memory(partition: string): object | undefined {
    const record = scopeOf(partition);
    if (!record.loaded) void load(partition);
    return record.state;
  }

  // Only the serialized ciphertext goes to the worker. Reads can see the tentative state until rollback.
  function mutate<A extends Action>(partition: string, action: A, edit: Partial<Edit> = {}, keys: string[] = [],
    entries: Prepared[] = [], valid?: () => boolean): Promise<Outcome<A>> {
    const record = scopeOf(partition);
    const run = async (): Promise<Outcome<A>> => {
      await load(partition);
      const state = record.state;
      if (!state || native.vtStatus(state)) return { ok: false, reason: 'broken' };
      if (valid && !valid()) return { ok: false, reason: 'cancelled' as Failure<A> };
      const { reason, bytes, ...value } = native.vtMutate(state, {
        action, part: '', id: '', supplied: false, rev: 0, origin: '', username: '', secret: '', scheme: '',
        label: '', limit: limits.profiles, skip: false, ...edit,
      }, keys, entries, Date.now());
      if (reason) return { ok: false, reason };
      if (!bytes.length) return { ok: true, value, changed: false };
      let error: string;
      try { error = await native.vtWrite(directory, partition, bytes); }
      catch { error = 'error'; }
      native.vtFinish(state, !error);
      if (error) {
        deps.log(`금고를 쓰지 못했어 · ${fileError(error)}`);
        return { ok: false, reason: 'save-failed' };
      }
      return { ok: true, value, changed: true };
    };
    const next = record.queue.then(run, run);
    record.queue = next.catch(() => undefined);
    return next;
  }

  async function reveal<P extends Part, T>(partition: string, part: P, id: string, rev: number, read: (text: string) => T | null):
    Promise<{ ok: true; value: T } | { ok: false; reason: Missing<P> | 'no-keyring' | 'unavailable' | 'decrypt-failed' }> {
    await load(partition);
    const state = scopeOf(partition).state;
    if (!state) return { ok: false, reason: 'not-found' };
    const cipher = native.vtCipher(state, part, id, rev);
    if (cipher.reason) return { ok: false, reason: cipher.reason };
    const current = await status();
    if (current.state !== 'ready') return { ok: false, reason: current.state === 'no-keyring' ? 'no-keyring' : 'unavailable' };
    const opened = await decrypt(cipher);
    if (!opened.ok) return { ok: false, reason: 'decrypt-failed' };
    const value = read(opened.text);
    if (value === null) return { ok: false, reason: 'decrypt-failed' };
    if (opened.reEncrypt) {
      void encrypt(opened.text).then(made => {
        if (made.ok) return mutate(partition, 'replace', { part, id, rev, secret: made.secret, scheme: made.scheme });
      }).catch(() => undefined);
    }
    return { ok: true, value };
  }

  return {
    status,
    knownState: () => known?.state ?? null,
    load,

    async list(partition) {
      const [current] = await Promise.all([status(), load(partition)]);
      const state = scopeOf(partition).state;
      const broken = !state || native.vtStatus(state);
      const list = state ? JSON.parse(native.vtList(state)) as Pick<PreviewVaultList, 'items' | 'never' | 'profiles'> : { items: [], never: [], profiles: [] };
      return { state: broken && current.state === 'ready' ? 'unavailable' : current.state, backend: current.backend, ...list };
    },

    count(partition, origin) {
      const state = memory(partition);
      return state ? native.vtCount(state, origin, false) : 0;
    },
    codeCount(partition, origin) {
      const state = memory(partition);
      return state ? native.vtCount(state, origin, true) : 0;
    },
    matches(partition, origin) {
      const state = memory(partition);
      return state ? native.vtMatches(state, origin).map(used) : [];
    },
    find(partition, id) {
      const state = scopeOf(partition).state;
      const found = state ? native.vtFind(state, id) : null;
      return found && used(found);
    },
    isNever(partition, origin) {
      const state = scopeOf(partition).state;
      return state ? native.vtIsNever(state, origin) : false;
    },
    profiles(partition) {
      const state = memory(partition);
      return state ? native.vtProfiles(state).map(used) : [];
    },
    profileCount(partition) {
      const state = memory(partition);
      return state ? native.vtProfileCount(state) : 0;
    },
    findProfile(partition, id) {
      const state = scopeOf(partition).state;
      const found = state ? native.vtFindProfile(state, id) : null;
      return found && used(found);
    },

    async save(partition, { origin, username, password }) {
      const reason = native.vtCheck(origin, canonicalOrigin(origin), username, password.length, false);
      if (reason) return { ok: false, reason };
      const made = await encrypt(password);
      if (!made.ok) return made;
      const result = await mutate(partition, 'save', { id: randomUUID(), origin, username, secret: made.secret, scheme: made.scheme });
      return result.ok ? { ok: true, id: result.value.id, update: result.value.update } : result;
    },

    async remove(partition, ids) {
      const result = await mutate(partition, 'remove', {}, ids);
      return result.ok ? result.value.removed : 0;
    },
    async forget(partition, origins) {
      const result = await mutate(partition, 'forget', {}, origins);
      return result.ok ? result.value.removed : 0;
    },
    async never(partition, origin) {
      if (!isStorableOrigin(origin)) return false;
      return (await mutate(partition, 'never', { origin })).ok;
    },

    async reveal(partition, id, rev) {
      const result = await reveal(partition, 'password', id, rev, text => text);
      return result.ok ? { ok: true, secret: result.value } : result;
    },

    async saveCode(partition, entry) {
      const username = entry.username ?? '';
      const origin = entry.origin ?? '';
      if (entry.itemId === undefined) {
        const reason = native.vtCheck(origin, canonicalOrigin(origin), username, 0, true);
        if (reason) return { ok: false, reason };
      } else {
        await load(partition);
        const state = scopeOf(partition).state;
        if (!state || !native.vtFind(state, entry.itemId)) return { ok: false, reason: 'not-found' };
      }
      const made = await encrypt(JSON.stringify(entry.config));
      if (!made.ok) return made;
      const result = await mutate(partition, 'code', {
        id: entry.itemId ?? randomUUID(), supplied: entry.itemId !== undefined, origin, username, secret: made.secret, scheme: made.scheme,
      }, [], [], entry.valid);
      return result.ok ? { ok: true, id: result.value.id } : result;
    },
    async removeCode(partition, id) {
      const result = await mutate(partition, 'remove-code', { id });
      return result.ok && result.changed;
    },
    async revealCode(partition, id, rev) {
      const result = await reveal(partition, 'code', id, rev, text => native.tpConfig(text));
      return result.ok ? { ok: true, config: result.value } : result;
    },

    async saveProfile(partition, input) {
      const fields = Object.entries(input.values && typeof input.values === 'object' ? input.values : {}).map(([name, value]) =>
        ({ name, value: typeof value === 'string' ? value : '', defined: value !== undefined, valid: typeof value === 'string' }));
      const { reason, label, kinds, values } = native.vtInput(input.label, fields, BROWSER_PROFILE_KINDS, limits.label, limits.street, limits.value);
      if (reason) return { ok: false, reason };
      const made = await encrypt(values);
      if (!made.ok) return made;
      const result = await mutate(partition, 'profile', {
        id: input.id ?? randomUUID(), supplied: input.id !== undefined, rev: input.rev ?? NaN, label, secret: made.secret, scheme: made.scheme,
      }, kinds);
      return result.ok ? { ok: true, id: result.value.id } : result;
    },
    async removeProfiles(partition, ids) {
      const result = await mutate(partition, 'remove-profiles', {}, ids);
      return result.ok ? result.value.removed : 0;
    },
    async revealProfile(partition, id, rev) {
      const result = await reveal(partition, 'profile', id, rev, text => {
        const json = native.vtValues(text, BROWSER_PROFILE_KINDS);
        return json ? JSON.parse(json) as PreviewProfileValues : null;
      });
      return result.ok ? { ok: true, values: result.value } : result;
    },
    async touchProfile(partition, id) {
      await mutate(partition, 'touch-profile', { id });
    },
    async touch(partition, id) {
      const record = scopeOf(partition);
      await load(partition);
      if (!record.state || !native.vtTouch(record.state, id, Date.now()) || record.touching) return;
      record.touching = setTimeout(() => {
        record.touching = null;
        void mutate(partition, 'flush');
      }, TOUCH_DELAY_MS);
      record.touching.unref();
    },

    async saveMany(partition, entries, options) {
      await load(partition);
      const state = scopeOf(partition).state;
      if (!state || native.vtStatus(state)) return { ok: false, reason: 'broken' };
      const skip = options.conflict === 'skip';
      const { indices, kept, tooLong } = native.vtPlan(state, entries.map(({ origin, username, password }) =>
        ({ origin, username, length: password.length })), skip);
      const prepare = async (index: number) => {
        const { origin, username, password, otp } = entries[index];
        const secret = await encrypt(password);
        if (!secret.ok) return secret;
        const code = otp ? await encrypt(JSON.stringify(otp)) : null;
        if (code && !code.ok) return code;
        const made: Prepared = { id: randomUUID(), origin, username, secret: secret.secret, scheme: secret.scheme,
          otp: code?.secret ?? '', otpScheme: code?.scheme ?? '' };
        return { ok: true as const, made };
      };
      const prepared: Prepared[] = [];
      const width = deps.platform === 'linux' ? 1 : ENCRYPT_PARALLEL;
      for (let start = 0; start < indices.length; start += ENCRYPT_SLICE) {
        if (!options.valid()) return { ok: false, reason: 'cancelled' };
        const slice = indices.slice(start, start + ENCRYPT_SLICE);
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
      const result = await mutate(partition, 'merge', { skip }, [], prepared, options.valid);
      if (!result.ok) return result;
      const { added, updated, full } = result.value;
      return { ok: true, added, updated, kept: kept + result.value.kept, full, tooLong };
    },
  };
}
