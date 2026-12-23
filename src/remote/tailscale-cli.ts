/**
 * Read-only Tailscale CLI queries use a fixed absolute path, skip PATH lookup and stop at 8 s or 4 MB.
 * Main-process readiness checks and gateway owner checks share these queries. Never alter routes.
 */
import { DISCOVERY_PORTS, DEFAULT_TAILSCALE_SERVE_PORT } from './route-guide';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

const LIMIT_MS = 8000;

/** Tailscale executable at a fixed absolute path without PATH lookup. */
export function tailscaleBinary(): string | null {
  const candidates = process.platform === 'win32' ? ['C:\\Program Files\\Tailscale\\tailscale.exe']
    : process.platform === 'darwin' ? ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
      : ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale'];
  return candidates.find(file => existsSync(file)) ?? null;
}

/** Run once with fixed arguments and parse the first stdout JSON object after warnings. Use LAIR_TAILSCALE_SOCKET if set. */
export function readTailscaleJson(file: string, args: string[]): Promise<Record<string, unknown>> {
  const socket = process.env.LAIR_TAILSCALE_SOCKET;
  return new Promise((resolve, reject) => execFile(file, [...(socket ? [`--socket=${socket}`] : []), ...args], { timeout: LIMIT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, TAILSCALE_BE_CLI: '1' } },
    (error, stdout, stderr) => {
      if (error) { reject(new Error(String(stderr || error.message).trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))); return; }
      const text = String(stdout);
      const start = text.indexOf('{');
      if (start < 0) { if (!text.trim()) resolve({}); else reject(new WireError(wire('wireDoor.tailscale.notJson'), 'JSON이 아닌 출력이야.')); return; }
      try { resolve(JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) as Record<string, unknown>); }
      catch { reject(new WireError(wire('wireDoor.tailscale.parseFailed'), '출력을 풀지 못했어.')); }
    }));
}

/** unknownI18n carries the wire key for unknown. Keep the original message for host logs. */
export type TailscaleOwner = { login: string } | { unknown: string; unknownI18n?: WireText };

interface StatusShape {
  Peer?: Record<string, { DNSName?: string; UserID?: number | string; Online?: boolean; Tags?: string[] }>;
  BackendState?: unknown;
  Self?: { UserID?: unknown; Tags?: unknown };
  User?: Record<string, { LoginName?: unknown }>;
}

/**
 * Read the host user's lowercase Tailscale login afresh on each request without caching.
 * Concurrent requests share an in-flight read. Deny access if Tailscale is stopped, the device is tagged or the login is unreadable.
 */
let reading: Promise<TailscaleOwner> | null = null;
export function readTailscaleOwner(): Promise<TailscaleOwner> {
  reading ??= (async (): Promise<TailscaleOwner> => {
    const file = tailscaleBinary();
    if (!file) return { unknown: '테일스케일을 찾지 못함', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerMissing') };
    let status: StatusShape;
    try { status = await readTailscaleJson(file, ['status', '--json']) as StatusShape; }
    catch { return { unknown: '테일스케일 상태를 읽지 못함', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerStatusUnread') }; }
    if (status.BackendState !== 'Running') return { unknown: '테일스케일이 실행 중이 아님', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerNotRunning') };
    if (Array.isArray(status.Self?.Tags) && status.Self!.Tags.length) return { unknown: '연결한 컴퓨터가 태그 기기임', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerTagged') };
    const id = status.Self?.UserID;
    const login = (typeof id === 'number' || typeof id === 'string') ? status.User?.[String(id)]?.LoginName : undefined;
    if (typeof login !== 'string' || !login.trim()) return { unknown: '연결한 컴퓨터 사용자를 알 수 없음', unknownI18n: wire('wireDoor.refuse.tailscaleOwnerNoUser') };
    return { login: login.trim().toLowerCase() };
  })().finally(() => { reading = null; });
  return reading;
}

/** Only contact the Lair endpoint on online DNS names returned by the local daemon. */
export async function nearbyComputers(locator?: string): Promise<import('./shared').NearbyComputer[]> {
  const file = tailscaleBinary();
  if (!file) return [];
  const status: StatusShape = await readTailscaleJson(file, ['status', '--json']).catch(() => ({}));
  if (status.BackendState !== 'Running') return [];
  const self = status.Self;
  const candidates = Object.values(status.Peer ?? {}).filter(peer => peer.Online && typeof peer.DNSName === 'string'
    && /^[a-z0-9-]+[.][a-z0-9.-]+[.]ts[.]net[.]?$/i.test(peer.DNSName));
  const computers: import('./shared').NearbyComputer[] = candidates.map(peer => {
    const name = peer.DNSName!.replace(/[.]$/, '');
    const sameOwner = !!self?.UserID && !(Array.isArray(self.Tags) && self.Tags.length) && !peer.Tags?.length && self.UserID === peer.UserID
      && !!status.User?.[String(self.UserID)]?.LoginName;
    return { name, address: 'https://' + name, sameOwner };
  });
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
