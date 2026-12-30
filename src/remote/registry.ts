/** File I/O only. DoorState owns the registry and serializes all writes. */
import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getSystemErrorMap } from 'node:util';
import { processes } from '../backend/process-native';
import type { RegistryResult } from '../backend/process-native-remote';
import type { DeviceKind, DevicePermission, DeviceView, RegisterVia, Tunnel, WebCredential } from './shared';
import { wire, wireKo } from '../shared/i18n/wire';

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

export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export function deviceView(device: DeviceRecord, seen?: { lastSeenAt?: string; lastTunnel?: Tunnel }): DeviceView {
  return { deviceId: device.id, name: device.name, kind: device.kind, os: device.os, appVersion: device.appVersion, permission: device.permission,
    registeredAt: device.registeredAt, lastSeenAt: seen?.lastSeenAt ?? null, lastTunnel: seen?.lastTunnel ?? device.tunnel,
    identity: device.identity, via: device.via, ...(device.admission ? { admission: device.admission } : {}), revokedAt: device.revokedAt,
    ...(device.webCredential ? { webCredential: device.webCredential } : {}), ...(device.webOrigin ? { webOrigin: device.webOrigin } : {}),
    ...(device.webOriginId ? { webOriginId: device.webOriginId } : {}) };
}

const REGISTRY_RECOVERY_MARKER = 'registry.recovery-needed';
const REGISTRY_TX_MARKER = 'registry.replace-tx';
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

export async function registryLoad(folder: string, signal: AbortSignal) {
  const now = Date.now();
  const timeout = new AbortController();
  try {
    const read = processes().registryLoad(folder, now, new Date(now + 86_400_000).toISOString());
    const limit = delay(LOAD_MS, null, { signal: AbortSignal.any([signal, timeout.signal]) });
    const result = await Promise.race([read, limit]);
    if (!result) return { kind: 3, key: 'registryReadTimeout', message: wireKo(wire('wireDoor.status.registryReadTimeout')), registry: '' };
    if (result.kind < 3) return { kind: result.kind, registry: result.registry };
    const { kind, key, cause } = result;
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
    return { kind, key, cause, reason, message: wireKo(detail), registry: '' };
  } catch (error) {
    const reason = reasonOf(error);
    return { kind: 4, key: 'registryUnreadable', reason, message: wireKo(wire('wireDoor.status.registryUnreadable', { reason })), registry: '' };
  } finally { timeout.abort(); }
}

/** Development-only delay before each queued registry write. Packaged builds ignore it. */
function registryWriteDelayMs(): number {
  if (process.env.LAIR_NEXT_PACKAGED === '1') return 0;
  const ms = Number(process.env.LAIR_NEXT_TEST_REGISTRY_WRITE_DELAY_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
}

export type RegistryWrite = ['write', number, boolean, number, number] | ['replace', number, string, string] | ['finish', number];

export async function registryWrite(folder: string, op: RegistryWrite, blob: Buffer, signal: AbortSignal) {
  try {
    let result: RegistryResult;
    if (op[0] === 'replace') result = await processes().registryReplace(folder, op[2], op[3]);
    else if (op[0] === 'finish') result = await processes().registryFinish(folder);
    else {
      const ms = op[2] ? 0 : registryWriteDelayMs();
      if (ms) await delay(ms, undefined, { signal });
      result = await processes().registryWrite(folder, blob.toString('utf8', op[3], op[3] + op[4]), op[2]);
    }
    const error = result.code ? fileError(result) : null;
    return { kind: result.kind, ok: !error, message: error?.message ?? '', code: error?.code ?? '' };
  } catch (error) {
    return { kind: 2, ok: false, message: reasonOf(error), code: (error as NodeJS.ErrnoException)?.code ?? '' };
  }
}
