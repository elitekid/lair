import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CLOUDFLARE_PORT, DEFAULT_TAILSCALE_PORT, numberWebOrigins, type RemoteSettings } from '../remote/shared';

const HOST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function remoteDir(dataDirectory: string): string {
  const dir = join(dataDirectory, 'remote');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/** Return null only for a missing file. Other read failures throw so callers never overwrite the file. */
function readIfPresent(path: string): string | null {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function validPort(value: unknown, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : fallback;
}

function defaultSettings(hostId: string, hostName: string): RemoteSettings {
  return {
    enabled: true,
    hostId,
    hostName,
    tailscale: { enabled: true, port: DEFAULT_TAILSCALE_PORT },
    cloudflare: { enabled: false, port: DEFAULT_CLOUDFLARE_PORT },
    addresses: [],
    screen: { enabled: false },
    host: { preventSleep: false },
    push: { enabled: true },
  };
}

/** Always resolve server web origins in packaged mode, matching the mode host-controller reports to the gateway. */
const SERVER_PACKAGED = true;

/**
 * Normalize remote settings here on read, creation, automatic resave and explicit save to assign web origin IDs.
 * Preserve existing IDs and the running count. Assign IDs only to currently valid origins that lack one.
 */
function normalizeSettings(raw: Partial<RemoteSettings>, hostId: string, hostName: string, saved?: Partial<RemoteSettings>): RemoteSettings {
  return numberWebOrigins(normalizeFields(raw, hostId, hostName), SERVER_PACKAGED, saved?.web);
}

function normalizeFields(raw: Partial<RemoteSettings>, hostId: string, hostName: string): RemoteSettings {
  const base = defaultSettings(hostId, hostName);
  return {
    enabled: raw.enabled !== false,
    hostId,
    hostName: typeof raw.hostName === 'string' && raw.hostName.trim() ? raw.hostName.trim() : base.hostName,
    tailscale: {
      enabled: raw.tailscale?.enabled !== false,
      port: validPort(raw.tailscale?.port, DEFAULT_TAILSCALE_PORT),
    },
    cloudflare: {
      enabled: raw.cloudflare?.enabled === true,
      port: validPort(raw.cloudflare?.port, DEFAULT_CLOUDFLARE_PORT),
      ...(raw.cloudflare?.via === 'cloudflare' || raw.cloudflare?.via === 'proxy' ? { via: raw.cloudflare.via } : {}),
    },
    addresses: Array.isArray(raw.addresses) ? raw.addresses.filter(item => typeof item === 'string') : [],
    screen: { enabled: false },
    host: { preventSleep: false },
    push: { enabled: raw.push?.enabled !== false },
    ...(raw.web ? { web: raw.web } : {}),
  };
}

interface ParsedSettings { settings: RemoteSettings; parsed: Partial<RemoteSettings> | null; changed: boolean }

/** Read and normalize without writing. A missing file yields defaults and null for parsed. */
function parseSettingsFile(path: string, hostId: string, hostName: string): ParsedSettings {
  if (!HOST_ID.test(hostId)) throw new Error('serverconfig hostId 형식이 올바르지 않습니다.');
  const fixedHostId = hostId.toLowerCase();
  const text = readIfPresent(path);
  if (text === null) return { settings: numberWebOrigins(defaultSettings(fixedHostId, hostName), SERVER_PACKAGED), parsed: null, changed: true };
  let parsed: Partial<RemoteSettings>;
  try {
    parsed = JSON.parse(text) as Partial<RemoteSettings>;
  } catch {
    throw new Error('remote/settings.json 형식이 올바르지 않습니다.');
  }
  if (typeof parsed.hostId === 'string' && parsed.hostId.toLowerCase() !== fixedHostId) {
    throw new Error('remote/settings.json hostId가 serverconfig와 다릅니다. 두 값을 직접 맞춘 뒤 다시 시작해 주세요.');
  }
  const settings = normalizeSettings(parsed, fixedHostId, hostName);
  return { settings, parsed, changed: parsed.hostId !== fixedHostId || JSON.stringify(parsed) !== JSON.stringify(settings) };
}

/**
 * Preflight reads before locking must leave files untouched. Create defaults only in memory for a missing file.
 * Never save this value because newly assigned origin IDs are temporary.
 */
export function peekRemoteSettings(dataDirectory: string, hostId: string, hostName: string): RemoteSettings {
  return parseSettingsFile(join(dataDirectory, 'remote', 'settings.json'), hostId, hostName).settings;
}

/**
 * Align hostId in serverconfig and remote/settings.json. Only the host or command holding the data lock may call this because it creates or resaves settings.
 * Preserve existing IDs and the counter.
 */
export function loadRemoteSettings(dataDirectory: string, hostId: string, hostName: string): RemoteSettings {
  const path = join(remoteDir(dataDirectory), 'settings.json');
  const read = parseSettingsFile(path, hostId, hostName);
  if (read.changed) writeJson(path, read.settings);
  return read.settings;
}

let pendingTransform: ((settings: RemoteSettings) => void) | null = null;

/**
 * Transform only the next save. When the host controller rebuilds settings for address changes, this updates omitted
 * fields such as explicit web bindings in the same write. run must complete the save synchronously.
 */
export function withSettingsTransform<T>(transform: (settings: RemoteSettings) => void, run: () => T): T {
  pendingTransform = transform;
  try { return run(); } finally { pendingTransform = null; }
}

/**
 * Apply the same normalization on save, preserving IDs and the counter from disk. Copy the result back into the supplied object
 * so the host sends the gateway exactly what it saved.
 */
export function saveRemoteSettings(dataDirectory: string, settings: RemoteSettings): void {
  const path = join(remoteDir(dataDirectory), 'settings.json');
  if (pendingTransform) {
    const transform = pendingTransform;
    pendingTransform = null;
    transform(settings);
  }
  let saved: Partial<RemoteSettings> | undefined;
  const text = readIfPresent(path);
  if (text !== null) {
    try { saved = JSON.parse(text) as Partial<RemoteSettings>; } catch { saved = undefined; }
  }
  const normalized = numberWebOrigins(settings, SERVER_PACKAGED, saved?.web);
  if (normalized.web) settings.web = normalized.web;
  else delete settings.web;
  writeJson(path, settings);
}

export function defaultHostName(): string {
  return hostname().replace(/\.local$/, '') || 'Lair server';
}
