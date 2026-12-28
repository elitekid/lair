/**
 * Device registry used only by the remote gateway.
 * Version 2 stores unsigned JSON (0600). Writes are queued here; native/processes/registry.pruv flushes a temporary file and replaces the original.
 * It validates on read without defaulting unknown values and migrates devices and used IDs from v1 signed envelopes without verifying signatures.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { processes } from '../backend/process-native';
import type { RegistryResult } from '../backend/process-native-remote';
import { CODE_ALPHABET, normalizePairCode, type DeviceKind, type DevicePermission, type DeviceView, type RegisterVia, type Tunnel, type WebCredential } from './shared';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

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
// Validation, v1 migration and file handling are in native/processes/registry.pruv.
// ---------------------------------------------------------------------------

/** Leave this marker after failed replaceBroken commits or recovery to prevent treating the registry as fresh. */
export const REGISTRY_RECOVERY_MARKER = 'registry.recovery-needed';
/** Write the replaceBroken intent marker before moving the original and clear it after commit. Its presence blocks fresh initialization. */
export const REGISTRY_TX_MARKER = 'registry.replace-tx';

export type ReplaceBrokenOutcome = 'ok' | 'committed-cleanup-needed';

/** A stalled read would hold startup, so give up on it after this long. */
const LOAD_MS = 5000;

/** Indexed by the native file call number. */
const FILE_CALLS = ['', 'open', 'write', 'rename', 'lstat', 'read', 'mkdir', 'chmod', 'unlink', 'scandir', 'realpath', 'stat', 'fsync'];
/** Calls on an open file, whose Node messages name no path. */
const PATHLESS = new Set(['write', 'read', 'fsync']);

/** Word a failed native file call as Node does. */
function fileError(result: RegistryResult): NodeJS.ErrnoException {
  const errors = getSystemErrorMap();
  const [code, text] = (result.name ? [...errors.values()].find(([name]) => name === result.name) : errors.get(-result.os))
    ?? [result.name || 'EIO', 'unknown error'];
  const call = FILE_CALLS[result.call] ?? 'open';
  const where = PATHLESS.has(call) ? '' : ` '${result.path}'${result.dest ? ` -> '${result.dest}'` : ''}`;
  return Object.assign(new Error(`${code}: ${text}, ${call}${where}`), { code });
}

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

function blockedOf(result: RegistryResult): LoadResult {
  const reason = result.code ? fileError(result).message : result.reason;
  const marker = result.key.startsWith('registryRecovery') ? REGISTRY_RECOVERY_MARKER : REGISTRY_TX_MARKER;
  const detail = (() => {
    switch (result.key) {
      case 'registryRecovery': return wire('wireDoor.status.registryRecovery', { marker });
      case 'registryRecoveryDetail': return wire('wireDoor.status.registryRecoveryDetail', { reason, marker });
      case 'registryReplaceCut': return wire('wireDoor.status.registryReplaceCut', { marker });
      case 'registryReplaceCutPhase': return wire('wireDoor.status.registryReplaceCutPhase', { phase: reason, marker });
      case 'registryLeftBoth': return wire('wireDoor.status.registryLeftBoth');
      case 'registryLeftTemp': return wire('wireDoor.status.registryLeftTemp');
      case 'registryLeftBackup': return wire('wireDoor.status.registryLeftBackup');
      case 'registryNotFile': return wire('wireDoor.status.registryNotFile');
      case 'registryTooLarge': return wire('wireDoor.status.registryTooLarge');
      case 'registryInvalid': return wire('wireDoor.status.registryInvalid');
      case 'registryInvalidSyntax': return wire('wireDoor.status.registryInvalidSyntax', { reason });
      default: return wire('wireDoor.status.registryUnreadable', { reason });
    }
  })();
  return { kind: 'blocked', detail, ...(result.cause ? { cause: result.cause } : {}) };
}

/** Development-only delay before each queued registry write. Packaged builds ignore it. */
function registryWriteDelayMs(): number {
  if (process.env.LAIR_NEXT_PACKAGED === '1') return 0;
  const ms = Number(process.env.LAIR_NEXT_TEST_REGISTRY_WRITE_DELAY_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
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
    const now = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const read = processes().registryLoad(this.folder, now, new Date(now + SPENT_MS).toISOString());
    const result = await Promise.race([read, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), LOAD_MS); })])
      .finally(() => clearTimeout(timer));
    if (!result) return { kind: 'blocked', detail: wire('wireDoor.status.registryReadTimeout') };
    if (result.kind === 0) return { kind: 'fresh' };
    if (result.kind === 3) return blockedOf(result);
    if (result.kind === 4) throw fileError(result);
    const registry = JSON.parse(result.registry) as Registry;
    if (result.kind === 1) {
      this.registryValue = registry;
      return { kind: 'ok', registry, migrated: false };
    }
    try { await this.adopt(registry); }
    catch (error) { return { kind: 'blocked', detail: wire('wireDoor.status.registryMigrateFailed', { reason: reasonOf(error) }) }; }
    return { kind: 'ok', registry, migrated: true };
  }

  /** Write a temporary file, flush it and replace the original. */
  private async write(registry: Registry, makeFolder: boolean): Promise<void> {
    const result = await processes().registryWrite(this.folder, serializeRegistry(registry), makeFolder);
    if (result.kind) throw fileError(result);
  }

  /** Queue the initial commit for first use or v1 migration alongside other writes. */
  adopt(registry: Registry): Promise<void> {
    const step = this.queue.then(async () => {
      await this.write(registry, true);
      this.registryValue = registry;
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /**
   * Move the unreadable registry to registry.broken-<timestamp>.json and start with an empty registry.
   * Leave everything intact if marker creation fails.
   * If marker removal or directory fsync is uncertain after commit, return committed-cleanup-needed with the new registry in memory.
   */
  replaceBroken(): Promise<ReplaceBrokenOutcome> {
    const step = this.queue.then(async () => {
      const at = new Date().toISOString();
      const result = await processes().registryReplace(this.folder, at.replace(/[:.]/g, '-'), at);
      if (result.kind <= 1) {
        this.registryValue = emptyRegistry();
        return result.kind ? 'committed-cleanup-needed' : 'ok';
      }
      const failed = fileError(result);
      if (result.kind === 3) throw new WireError(wire('wireDoor.status.registryRecoveryDetail', { reason: failed.message, marker: REGISTRY_RECOVERY_MARKER }), `등록부를 복구하지 못했어(${failed.message}). ${REGISTRY_RECOVERY_MARKER} 표식을 남겼어.`);
      throw failed;
    });
    this.queue = step.catch(() => undefined);
    return step;
  }

  /** After committed-cleanup-needed, clear marker and recovery state once orphan temps are gone. Preserve registry contents. */
  finishReplaceMarkerCleanup(): Promise<void> {
    const step = this.queue.then(async () => {
      const result = await processes().registryFinish(this.folder);
      if (result.kind) throw fileError(result);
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
        await this.write(next, false);
        this.registryValue = next;
      }
      return value;
    });
    this.queue = step.catch(() => undefined);
    return step;
  }
}
