/**
 * Device registry used only by the remote gateway.
 * Version 2 stores unsigned JSON (0600). Serialize writes, fsync a temporary file and replace the original before updating memory.
 * Validate on read without defaulting unknown values. Migrate devices and used IDs from v1 signed envelopes without verifying signatures.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, existsSync, statSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { CODE_ALPHABET, normalizePairCode, type DeviceKind, type DevicePermission, type DeviceView, type RegisterVia, type Tunnel, type WebCredential } from './shared';
import { wire, wireOf, WireError, type WireText } from '../shared/i18n/wire';

export interface DeviceRecord {
  id: string;
  name: string;
  kind: DeviceKind;
  os: string;
  appVersion: string;
  keyHash: string;
  permission: DevicePermission;
  registeredAt: string;
  identity: string | null;
  tunnel: Tunnel | null;
  via: RegisterVia;
  /**
   * Display marker for Tailscale owner devices registered by address alone. Keep via set to code for older versions.
   * Never use this marker for authorization. Older versions safely ignore it on rollback.
   */
  admission?: DeviceView['admission'];
  revokedAt: string | null;
  /** Strictly validate optional browser credential metadata and block malformed values. */
  webCredential?: WebCredential;
  /** Exact registration origin used to revoke browser devices when removing an address. Absent in older records. */
  webOrigin?: string;
  /** Origin ID from web.originIds at registration. Cookie authentication requires a match with current settings. Absent in older records. */
  webOriginId?: number;
}


/**
 * Replay a lost registration response within five minutes. Keep the type set to code for older versions.
 * The first digest input identifies the method (pairing code, access password or Tailscale owner).
 */
export interface ReissueRecord {
  requestId: string;
  contentHash: string;
  deviceId: string;
  expiresAt: string;
  kind: 'code';
}

export interface Registry {
  /**
   * Older apps reject versions 3 and 4 as unknown.
   */
  version: 2 | 3 | 4;
  devices: DeviceRecord[];
  reissue: ReissueRecord[];
  /** Retain evicted replay request IDs for one day. Reject reuse with code-used to prevent duplicate registration. */
  spent: Array<{ requestId: string; until: string }>;
}

export type LoadResult =
  | { kind: 'ok'; registry: Registry; migrated: boolean }
  | { kind: 'fresh' }
  | { kind: 'blocked'; detail: WireText; cause?: string };

export const SPENT_MS = 24 * 3_600_000;
const SPENT_MAX = 1000;

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function randomCode(length: number): string {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (let i = 0; out.length < length && i < bytes.length; i++) {
    // 256 is divisible by 32, so there is no bias.
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

export const normalizeCode = normalizePairCode;

export function newDeviceKey(): string {
  return randomBytes(32).toString('base64url');
}

export function hashKey(key: string): string {
  return sha256(`lair-device-key:${key}`);
}

/** Use a distinct digest prefix for browser cookie credentials and installed app keys. */
export function hashWebCredential(secret: string): string {
  return sha256(`lair-web-credential:v1:${secret}`);
}

export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export function serializeRegistry(registry: Registry): string {
  return JSON.stringify(registry);
}
export function emptyRegistry(): Registry {
  return { version: 2, devices: [], reissue: [], spent: [] };
}

export function deviceView(device: DeviceRecord, seen?: { lastSeenAt?: string; lastTunnel?: Tunnel }): DeviceView {
  return { deviceId: device.id, name: device.name, kind: device.kind, os: device.os, appVersion: device.appVersion, permission: device.permission,
    registeredAt: device.registeredAt, lastSeenAt: seen?.lastSeenAt ?? null, lastTunnel: seen?.lastTunnel ?? device.tunnel,
    identity: device.identity, via: device.via, ...(device.admission ? { admission: device.admission } : {}), revokedAt: device.revokedAt,
    ...(device.webCredential ? { webCredential: device.webCredential } : {}), ...(device.webOrigin ? { webOrigin: device.webOrigin } : {}),
    ...(device.webOriginId ? { webOriginId: device.webOriginId } : {}) };
}

// ---------------------------------------------------------------------------
// Any validation failure marks the registry as corrupt.
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;

class Invalid extends Error {}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Require UTC toISOString timestamps ending in Z. Reject date-only and local time strings. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
function time(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ISO_TIME.test(value) || !Number.isFinite(Date.parse(value))) throw new Invalid(`${what} 값이 시각 모양이 아니야.`);
  return value;
}
function text(value: unknown, max: number, what: string): string {
  if (typeof value !== 'string' || value.length > max) throw new Invalid(`${what} 값이 올바르지 않아.`);
  return value;
}

function webCredentialOf(value: unknown): WebCredential {
  if (!isObject(value) || value.version !== 1) throw new Invalid('웹 자격이 올바르지 않아.');
  if (value.mode !== 'remembered' && value.mode !== 'public') throw new Invalid('웹 자격 모드가 올바르지 않아.');
  return { version: 1, mode: value.mode, expiresAt: time(value.expiresAt, '웹 자격 만료') };
}
function device(value: unknown): DeviceRecord {
  if (!isObject(value)) throw new Invalid('기기 기록이 올바르지 않아.');
  const id = text(value.id, 64, '기기 번호');
  if (!UUID.test(id)) throw new Invalid('기기 번호가 올바르지 않아.');
  const name = text(value.name, 80, '기기 이름');
  if (!name) throw new Invalid('기기 이름이 비었어.');
  if (value.kind !== 'phone' && value.kind !== 'desktop') throw new Invalid('기기 종류가 올바르지 않아.');
  const keyHash = text(value.keyHash, 64, '열쇠 대조값');
  if (!HEX64.test(keyHash)) throw new Invalid('열쇠 대조값이 올바르지 않아.');
  if (value.permission !== 'full' && value.permission !== 'view-only') throw new Invalid('권한이 올바르지 않아.');
  if (value.tunnel !== null && value.tunnel !== 'tailscale' && value.tunnel !== 'cloudflare') throw new Invalid('통로가 올바르지 않아.');
  if (value.via !== 'code' && value.via !== 'password' && value.via !== 'recovery') throw new Invalid('등록한 방식이 올바르지 않아.');
  if (value.identity !== null && typeof value.identity !== 'string') throw new Invalid('통로 신원이 올바르지 않아.');
  const webCredential = value.webCredential === undefined ? undefined : webCredentialOf(value.webCredential);
  return {
    id, name, kind: value.kind, os: text(value.os, 200, '운영체제'), appVersion: text(value.appVersion, 80, '앱 버전'), keyHash, permission: value.permission,
    registeredAt: time(value.registeredAt, '등록 시각'), identity: value.identity as string | null, tunnel: value.tunnel as Tunnel | null, via: value.via,
    // Ignore unknown display markers. They affect neither authorization nor registry validity.
    ...(value.admission === 'tailscale' || value.admission === 'approved' ? { admission: value.admission as DeviceView['admission'] } : {}),
    revokedAt: value.revokedAt === null ? null : time(value.revokedAt, '해제 시각'),
    ...(webCredential ? { webCredential } : {}),
    ...(typeof value.webOrigin === 'string' && value.webOrigin.length <= 300 ? { webOrigin: value.webOrigin } : {}),
    ...(typeof value.webOriginId === 'number' && Number.isSafeInteger(value.webOriginId) && value.webOriginId > 0 ? { webOriginId: value.webOriginId } : {}),
  };
}

function reissueRecord(value: unknown): ReissueRecord {
  if (!isObject(value)) throw new Invalid('다시 받기 기록이 올바르지 않아.');
  if (typeof value.requestId !== 'string' || !UUID.test(value.requestId)) throw new Invalid('다시 받기 요청 번호가 올바르지 않아.');
  if (typeof value.contentHash !== 'string' || !HEX64.test(value.contentHash)) throw new Invalid('다시 받기 대조값이 올바르지 않아.');
  if (typeof value.deviceId !== 'string' || !UUID.test(value.deviceId)) throw new Invalid('다시 받기 기기 번호가 올바르지 않아.');
  if (value.kind !== 'code') throw new Invalid('다시 받기 종류가 올바르지 않아.');
  return { requestId: value.requestId, contentHash: value.contentHash, deviceId: value.deviceId, expiresAt: time(value.expiresAt, '다시 받기 만료'), kind: 'code' };
}

/** Only v1 migration accepts a missing used-ID list as empty. In v2 this would lose used IDs, so treat it as corruption. */
function spentList(value: unknown, missingOk = false): Registry['spent'] {
  if (value === undefined && missingOk) return [];
  if (!Array.isArray(value)) throw new Invalid('쓴 번호가 올바르지 않아.');
  return value.map(item => {
    if (!isObject(item) || typeof item.requestId !== 'string' || !UUID.test(item.requestId)) throw new Invalid('쓴 번호가 올바르지 않아.');
    return { requestId: item.requestId, until: time(item.until, '쓴 번호 기한') };
  });
}

function devicesOf(value: unknown): DeviceRecord[] {
  if (!Array.isArray(value)) throw new Invalid('기기 목록이 없어.');
  const devices = value.filter(item => !isObject(item) || (item.personId === undefined && item.via !== 'oidc')).map(device);
  if (new Set(devices.map(item => item.id)).size !== devices.length) throw new Invalid('같은 기기 번호가 둘 있어.');
  return devices;
}

function validRegistry(raw: unknown): Registry {
  if (!isObject(raw) || (raw.version !== 2 && raw.version !== 3 && raw.version !== 4)) throw new Invalid('모르는 등록부 버전이야.');
  if (!Array.isArray(raw.reissue)) throw new Invalid('다시 받기 기록이 없어.');
  const devices = devicesOf(raw.devices);
  const base = { devices, reissue: raw.reissue.map(reissueRecord), spent: spentList(raw.spent) };
  return { version: raw.version, ...base };
}

/**
 * Migrate devices and valid used IDs from the v1 signed body to v2. Mark remaining replay IDs as used so retries return code-used.
 * Old signing-key HMACs cannot match new digests. Drop pairing secrets, recovery data, owner accounts and generation.
 */
function migrateV1(body: unknown, now: number): Registry {
  if (!isObject(body) || body.version !== 1) throw new Invalid('1버전 등록부 모양이 아니야.');
  const devices = devicesOf(body.devices);
  const kept = spentList(body.spent, true).filter(item => Date.parse(item.until) > now);
  const reissue = Array.isArray(body.reissue) ? body.reissue : [];
  const until = new Date(now + SPENT_MS).toISOString();
  const moved = reissue.flatMap(item => isObject(item) && typeof item.requestId === 'string' && UUID.test(item.requestId) ? [{ requestId: item.requestId, until }] : []);
  const spent = [...kept.filter(item => !moved.some(next => next.requestId === item.requestId)), ...moved].slice(-SPENT_MAX);
  return { version: 2, devices, reissue: [], spent };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Registry size cap. Even hundreds of devices fit within 1 MiB. */
const SMALL_FILE_BYTES = 8 * 1024 * 1024;
/** Leave this marker after failed replaceBroken commits or recovery to prevent treating the registry as fresh. */
export const REGISTRY_RECOVERY_MARKER = 'registry.recovery-needed';
/** Write the replaceBroken intent marker before moving the original and clear it after commit. Its presence blocks fresh initialization. */
export const REGISTRY_TX_MARKER = 'registry.replace-tx';

export type ReplaceBrokenOutcome = 'ok' | 'committed-cleanup-needed';

function fsyncUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'ENOSYS';
}

async function fsyncHandle(handle: FileHandle): Promise<void> {
  try { await handle.sync(); }
  catch (error) { if (!fsyncUnsupported(error)) throw error; }
}

async function fsyncFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dir = await open(folder, 'r').catch(() => null);
  if (!dir) return;
  try { await fsyncHandle(dir); }
  finally { await dir.close(); }
}

const ORPHAN_NEW = /^registry\.[0-9a-f-]{36}\.new$/i;

/** Only ENOENT means absent. Other failures throw so they never pass as a fresh install. */
function present(path: string): boolean {
  try { statSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Keep temp and backup files referenced by the transaction marker until commit. */
async function txMarkerProtect(folder: string): Promise<{ temp?: string; backup?: string | null }> {
  const tx = join(folder, REGISTRY_TX_MARKER);
  if (!existsSync(tx)) return {};
  try {
    const raw = JSON.parse(await readSmallFile(tx)) as { temp?: unknown; backup?: unknown };
    return {
      temp: typeof raw.temp === 'string' ? raw.temp : undefined,
      backup: typeof raw.backup === 'string' ? raw.backup : raw.backup === null ? null : undefined,
    };
  } catch { return {}; }
}

/** After commit, remove only leftover registry.<uuid>.new files. Preserve registry.broken-*.json backups. */
async function cleanupOrphanRegistryArtifacts(folder: string, protect: { temp?: string; backup?: string | null } = {}): Promise<void> {
  const names = await readdir(folder);
  for (const name of names) {
    const path = join(folder, name);
    if (ORPHAN_NEW.test(name) && path !== protect.temp) await rm(path, { force: true });
  }
}

/** Write atomically with fsync and propagate failures. */
async function writeAtomicMarker(path: string, payload: string): Promise<void> {
  const handle = await open(path, 'w', 0o600);
  try {
    await handle.writeFile(payload, 'utf8');
    await fsyncHandle(handle);
  } finally { await handle.close(); }
}

/**
 * Reject non-regular files such as pipes and devices without waiting. Limit file size and allow five seconds for reads.
 * A stalled read would block the write queue and prevent revocations.
 */
async function readSmallFile(path: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  const read = (async () => {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) throw new WireError(wire('wireDoor.status.registryNotFile'));
    if (info.size > SMALL_FILE_BYTES) throw new WireError(wire('wireDoor.status.registryTooLarge'));
    return handle.readFile('utf8');
  })();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new WireError(wire('wireDoor.status.registryReadTimeout'))), 5000); })]);
  } finally {
    clearTimeout(timer);
    // Closing waits for unfinished reads. Schedule it without waiting, including for files that open late.
    void read.catch(() => undefined).finally(() => { void (handle as { close(): Promise<void> } | null)?.close().catch(() => undefined); });
  }
}

/** Development-only delay before each queued registry write. Packaged builds ignore it. */
function registryWriteDelayMs(): number {
  if (process.env.LAIR_NEXT_PACKAGED === '1') return 0;
  const ms = Number(process.env.LAIR_NEXT_TEST_REGISTRY_WRITE_DELAY_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
}

/** Write and fsync the temporary file before replacing the original. */
async function writeDurable(path: string, value: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(value, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temp, path);
  if (process.platform !== 'win32') {
    const folder = await open(join(path, '..'), 'r').catch(() => null);
    if (folder) { try { await folder.sync(); } catch { /* This filesystem lacks directory fsync. */ } finally { await folder.close(); } }
  }
}

export class RegistryStore {
  readonly folder: string;
  readonly path: string;
  private registryValue: Registry | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.folder = join(dataDir, 'remote');
    this.path = join(this.folder, 'registry.json');
  }


  get registry(): Registry {
    if (!this.registryValue) throw new WireError(wire('wireDoor.web.registryNotReady'), '등록부가 아직 준비되지 않았어.');
    return this.registryValue;
  }

  get ready(): boolean { return this.registryValue !== null; }

  /** Return active device IDs without the registry getter. Return an empty list before initialization or pending registry recovery. */
  knownDeviceIds(): string[] {
    if (!this.registryValue) return [];
    return this.registryValue.devices.filter(item => !item.revokedAt).map(item => item.id);
  }

  /** Load at startup. For v1, enable only after successfully writing the migrated v2 registry. */
  async load(): Promise<LoadResult> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    try {
      const interrupted = await this.blockedByReplaceArtifacts();
      if (interrupted) return interrupted;
      if (!present(this.path)) return { kind: 'fresh' };
    } catch (error) { return { kind: 'blocked', detail: wire('wireDoor.status.registryUnreadable', { reason: error instanceof Error ? error.message : String(error) }) }; }
    let raw: unknown;
    try { raw = JSON.parse(await readSmallFile(this.path)); }
    catch (error) { return { kind: 'blocked', detail: wireOf(error) ?? wire('wireDoor.status.registryUnreadable', { reason: error instanceof Error ? error.message : String(error) }) }; }
    try {
      if (isObject(raw) && typeof raw.body === 'string') {
        const registry = migrateV1(JSON.parse(raw.body), Date.now());
        await this.adopt(registry);
        return { kind: 'ok', registry, migrated: true };
      }
      const registry = validRegistry(raw);
      this.registryValue = registry;
      return { kind: 'ok', registry, migrated: false };
    } catch (error) {
      if (error instanceof Invalid) return { kind: 'blocked', detail: wire('wireDoor.status.registryInvalid'), cause: error.message };
      if (error instanceof SyntaxError) return { kind: 'blocked', detail: wire('wireDoor.status.registryInvalidSyntax', { reason: error.message }) };
      return { kind: 'blocked', detail: wire('wireDoor.status.registryMigrateFailed', { reason: error instanceof Error ? error.message : String(error) }) };
    }
  }

  /** Queue the initial commit for first use or v1 migration alongside other writes. */
  adopt(registry: Registry): Promise<void> {
    const step = this.queue.then(async () => {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await writeDurable(this.path, serializeRegistry(registry));
      this.registryValue = registry;
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /** Transaction markers or leftover temp or backup files block fresh initialization. */
  private async blockedByReplaceArtifacts(): Promise<LoadResult | null> {
    const recovery = join(this.folder, REGISTRY_RECOVERY_MARKER);
    if (present(recovery)) {
      let detail = wire('wireDoor.status.registryRecovery', { marker: REGISTRY_RECOVERY_MARKER });
      try {
        const raw = JSON.parse(await readSmallFile(recovery)) as { detail?: unknown };
        if (typeof raw.detail === 'string' && raw.detail) detail = wire('wireDoor.status.registryRecoveryDetail', { reason: raw.detail, marker: REGISTRY_RECOVERY_MARKER });
      } catch { /* The marker alone blocks initialization. */ }
      return { kind: 'blocked', detail };
    }
    const tx = join(this.folder, REGISTRY_TX_MARKER);
    if (present(tx)) {
      let detail = wire('wireDoor.status.registryReplaceCut', { marker: REGISTRY_TX_MARKER });
      try {
        const raw = JSON.parse(await readSmallFile(tx)) as { phase?: unknown; temp?: unknown; backup?: unknown };
        if (typeof raw.phase === 'string') detail = wire('wireDoor.status.registryReplaceCutPhase', { phase: raw.phase, marker: REGISTRY_TX_MARKER });
      } catch { /* The marker alone blocks initialization. */ }
      return { kind: 'blocked', detail };
    }
    // An unlisted folder may hide a backup, so a listing failure blocks too.
    const names = await readdir(this.folder);
    const hasRegistry = present(this.path);
    const orphanNew = names.some(name => ORPHAN_NEW.test(name));
    const orphanBackup = names.some(name => name.startsWith('registry.broken-') && name.endsWith('.json'));
    const backupOnly = orphanBackup && !hasRegistry;
    if (orphanNew || backupOnly) {
      if (orphanNew && backupOnly) return { kind: 'blocked', detail: wire('wireDoor.status.registryLeftBoth') };
      if (orphanNew) return { kind: 'blocked', detail: wire('wireDoor.status.registryLeftTemp') };
      return { kind: 'blocked', detail: wire('wireDoor.status.registryLeftBackup') };
    }
    return null;
  }

  /**
   * Move the unreadable registry to registry.broken-<timestamp>.json and start with an empty registry.
   * Write the marker, fsync the temp file, move the backup and commit by rename. Leave everything intact if marker creation fails.
   * If marker removal or directory fsync is uncertain after commit, return committed-cleanup-needed with the new registry in memory.
   */
  replaceBroken(): Promise<ReplaceBrokenOutcome> {
    const step = this.queue.then(async () => {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      const registry = emptyRegistry();
      const payload = serializeRegistry(registry);
      const temp = join(this.folder, `registry.${randomUUID()}.new`);
      const txMarker = join(this.folder, REGISTRY_TX_MARKER);
      const recoveryMarker = join(this.folder, REGISTRY_RECOVERY_MARKER);
      // Check before creating anything: a failed check must not skip the backup or leave a temp file.
      const hadExisting = present(this.path);
      const tempHandle = await open(temp, 'w', 0o600);
      try {
        await tempHandle.writeFile(payload, 'utf8');
        await fsyncHandle(tempHandle);
      } finally { await tempHandle.close(); }
      const backup = hadExisting ? join(this.folder, `registry.broken-${new Date().toISOString().replace(/[:.]/g, '-')}.json`) : null;
      await writeAtomicMarker(txMarker, JSON.stringify({ phase: 'pre-backup', temp, backup, at: new Date().toISOString() }));
      let backedUp = false;
      let cleanupNeeded = false;
      try {
        if (backup) {
          await rename(this.path, backup);
          backedUp = true;
          await writeAtomicMarker(txMarker, JSON.stringify({ phase: 'post-backup', temp, backup, at: new Date().toISOString() }));
        }
        await rename(temp, this.path);
        this.registryValue = registry;
        try { await fsyncFolder(this.folder); }
        catch (error) { if (!fsyncUnsupported(error)) cleanupNeeded = true; }
        const protect = await txMarkerProtect(this.folder);
        try { await cleanupOrphanRegistryArtifacts(this.folder, protect); }
        catch { cleanupNeeded = true; }
        if (!cleanupNeeded) {
          try {
            if (existsSync(txMarker)) await rm(txMarker);
            if (existsSync(recoveryMarker)) await rm(recoveryMarker);
            try { await fsyncFolder(this.folder); }
            catch (error) { if (!fsyncUnsupported(error)) cleanupNeeded = true; }
          } catch { cleanupNeeded = true; }
        }
        return cleanupNeeded ? 'committed-cleanup-needed' : 'ok';
      } catch (error) {
        if (existsSync(temp) && !existsSync(this.path)) await rm(temp, { force: true }).catch(() => undefined);
        if (backedUp && backup && !existsSync(this.path)) {
          try { await rename(backup, this.path); }
          catch (restoreError) {
            const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
            await writeFile(recoveryMarker, JSON.stringify({ at: new Date().toISOString(), backup, temp, detail,
              cause: error instanceof Error ? error.message : String(error) }), { mode: 0o600 });
            throw new WireError(wire('wireDoor.status.registryRecoveryDetail', { reason: detail, marker: REGISTRY_RECOVERY_MARKER }), `등록부를 복구하지 못했어(${detail}). ${REGISTRY_RECOVERY_MARKER} 표식을 남겼어.`);
          }
        }
        if (existsSync(txMarker)) await rm(txMarker, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /** After committed-cleanup-needed, clear marker and recovery state once orphan temps are gone. Preserve registry contents. */
  finishReplaceMarkerCleanup(): Promise<void> {
    const step = this.queue.then(async () => {
      const protect = await txMarkerProtect(this.folder);
      await cleanupOrphanRegistryArtifacts(this.folder, protect);
      const txMarker = join(this.folder, REGISTRY_TX_MARKER);
      const recoveryMarker = join(this.folder, REGISTRY_RECOVERY_MARKER);
      if (existsSync(txMarker)) await rm(txMarker);
      if (existsSync(recoveryMarker)) await rm(recoveryMarker);
      await fsyncFolder(this.folder);
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /** Recheck preconditions inside the write queue. If the operation returns a modified registry, commit before returning its result. */
  run<T>(task: (current: Registry) => Promise<{ next: Registry | null; value: T }> | { next: Registry | null; value: T }): Promise<T> {
    const step = this.queue.then(async () => {
      const current = structuredClone(this.registry);
      const { next, value } = await task(current);
      if (next) {
        next.devices = next.devices.filter(item => !item.revokedAt || Date.now() - Date.parse(item.revokedAt) <= 365 * 24 * 60 * 60 * 1000);
        const delayMs = registryWriteDelayMs();
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        await writeDurable(this.path, serializeRegistry(next));
        this.registryValue = next;
      }
      return value;
    });
    this.queue = step.catch(() => undefined);
    return step;
  }
}
