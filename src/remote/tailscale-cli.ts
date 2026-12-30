/**
 * Read-only Tailscale CLI queries use a fixed absolute path, skip PATH lookup and stop at 8 s or 4 MB.
 * The queries run in native/processes/tailscale.pruv.
 * Main-process readiness checks and gateway owner checks share these queries. Never alter routes.
 */
import { DISCOVERY_PORTS, DEFAULT_TAILSCALE_SERVE_PORT } from './route-guide';
import { createHash } from 'node:crypto';
import { processes } from '../backend/process-native';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

/** Value of LAIR_TAILSCALE_SOCKET, or an empty string. */
export function tailscaleSocket(): string { return process.env.LAIR_TAILSCALE_SOCKET ?? ''; }

/** Tailscale executable at a fixed absolute path without PATH lookup. */
export function tailscaleBinary(): string | null { return processes().tsBinary() || null; }

/** Run once with fixed arguments and parse the first stdout JSON object after warnings. */
export async function readTailscaleJson(args: string[]): Promise<Record<string, unknown>> {
  const native = processes();
  const result = JSON.parse(await native.tsRead(new native.PruvCancel(), tailscaleSocket(), args)) as { json?: string; key?: string; error?: string };
  if (result.error !== undefined) throw new Error(result.error);
  const parseFailed = () => new WireError(wire('wireDoor.tailscale.parseFailed'), '출력을 풀지 못했어.');
  if (result.key === 'wireDoor.tailscale.notJson') throw new WireError(wire('wireDoor.tailscale.notJson'), 'JSON이 아닌 출력이야.');
  if (result.json === undefined) throw parseFailed();
  try { return JSON.parse(result.json) as Record<string, unknown>; }
  catch { throw parseFailed(); }
}

/** unknownI18n carries the wire key for unknown. Keep the original message for host logs. */
export type TailscaleOwner = { login: string } | { unknown: string; unknownI18n?: WireText };

/**
 * Read the host user's lowercase Tailscale login afresh on each request without caching.
 * Concurrent requests share an in-flight read. Deny access if Tailscale is stopped, the device is tagged or the login is unreadable.
 */
const OWNER_UNKNOWN = {
  missing: { unknown: '테일스케일을 찾지 못함', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerMissing') },
  unread: { unknown: '테일스케일 상태를 읽지 못함', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerStatusUnread') },
  notRunning: { unknown: '테일스케일이 실행 중이 아님', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerNotRunning') },
  tagged: { unknown: '연결한 컴퓨터가 태그 기기임', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerTagged') },
  noUser: { unknown: '연결한 컴퓨터 사용자를 알 수 없음', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerNoUser') },
} satisfies Record<string, TailscaleOwner>;

let reading: Promise<TailscaleOwner> | null = null;
export function readTailscaleOwner(): Promise<TailscaleOwner> {
  reading ??= (async (): Promise<TailscaleOwner> => {
    const native = processes();
    const result = JSON.parse(await native.tsOwner(new native.PruvCancel(), tailscaleSocket())) as { login?: string; code?: keyof typeof OWNER_UNKNOWN };
    return result.login !== undefined ? { login: result.login } : OWNER_UNKNOWN[result.code!];
  })().finally(() => { reading = null; });
  return reading;
}

/** Only contact the Lair endpoint on online DNS names returned by the local daemon. */
export async function nearbyComputers(locator?: string): Promise<import('./shared').NearbyComputer[]> {
  const native = processes();
  const computers = JSON.parse(await native.tsPeers(new native.PruvCancel(), tailscaleSocket())) as import('./shared').NearbyComputer[];
  // Check the default port on every device first so slow early responses cannot exhaust the remaining devices' time.
  for (const port of DISCOVERY_PORTS) {
    const pending = computers.filter(item => !item.hostId);
    if (!pending.length) break;
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(6, pending.length) }, async () => {
      while (index < pending.length) {
        const item = pending[index++];
        const origin = port === DEFAULT_TAILSCALE_SERVE_PORT ? item.address : item.address + ':' + port;
        try {
          const response = await fetch(origin + '/lair/nearby', { signal: AbortSignal.timeout(1400), redirect: 'error' });
          const length = Number(response.headers.get('content-length'));
          if (!response.ok || !(length > 0 && length < 2048)) {
            await response.body?.cancel();
            continue;
          }
          const data = await response.json() as { locator?: string; lair?: boolean; hostId?: string; name?: string };
          if (data.lair !== true || typeof data.hostId !== 'string' || !/^[a-f0-9-]{36}$/i.test(data.hostId)) continue;
          if (locator && createHash('sha256').update(data.hostId + locator).digest('hex') !== data.locator) continue;
          item.address = origin;
          item.hostId = data.hostId;
          if (typeof data.name === 'string' && data.name) item.name = data.name.slice(0, 80);
        } catch { /* Keep as an SSH candidate even when Serve is off. */ }
      }
    }));
  }
  return computers.sort((a, b) => a.name.localeCompare(b.name));
}
