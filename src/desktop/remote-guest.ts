/**
 * The main process loads the separate remote-guest.cjs bundle only in desktop guest mode.
 * - Register hosts and store device keys encrypted with safeStorage, keeping them out of the UI.
 * - Exchange requests with IDs, channels and arguments, replies and events over the app WebSocket.
 * - Reconnect with increasing delays from 2 to 30 seconds. Check receipts for uncertain mutations without automatic resubmission.
 */
import { SPEECH_MAX_PCM_BYTES, type SpeechResult } from '../shared/speech-types';
import { app } from 'electron';
import { safeStorage, afterSecureStorageCheck } from './secure-storage';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { join } from 'node:path';
import WebSocket, { createWebSocketStream } from 'ws';
import { GUEST_FEATURES_ANNOUNCED, GUEST_FEATURES_HEADER, guestChannelOrigin, guestTunnelOfAddress, isSshTunnelOrigin, normalizeHostAddresses, normalizePairCode, REMOTE_MIN_VERSION, REMOTE_VERSION, shortHostId, withoutSessionProject, type RemoteConnection } from '../remote/shared';
import { isValidSshHost, isValidSshPort, isValidSshUser } from '../remote/ssh-route';
import { abandonPending, commitPending, openPending } from '../backend/save-commit';
import { connectOverride } from './connect-override';
import { readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import { t } from '../shared/i18n/desktop-remote';
import type { ProjectSourceList } from '../shared/contracts';
import type { SaveTarget } from '../shared/save-target';
import type { BOARD_WEB_UPLOAD_SOURCES } from '../shared/board-types';
import { BOARD_CLIP_BUNDLE_MAX_BYTES } from '../shared/board-video';
import { REMOTE_SCREEN_CLOSE as SCREEN_CLOSE } from '../shared/schedule-lists';
import { isWireText, wireLocal, type WireText } from '../shared/i18n/wire';
import { requestNeedsFull } from '../renderer/guest-request';
import { guestBlockReason, guestMayChange } from '../renderer/view-only';

export interface GuestHost {
  hostId: string;
  hostName: string;
  hostPlatform: string;
  addresses: string[];
  /** Active route address. Users switch routes manually. */
  address: string;
  deviceId: string;
  deviceName: string;
  /** Device key as base64 safeStorage ciphertext. */
  key: string;
  /** Use service tokens only at the single registered HTTPS origin. */
  cfOrigin?: string;
  cfId?: string;
  cfSecret?: string;
  registeredAt: string;
  /** Record the first authenticated remote window connection time once and preserve it through re-registration. */
  connectedAt?: string;
  /**
   * Optional connection details for hosts reached via SSH tunnels. Omission preserves existing behavior.
   * address starts as the registration URL http://127.0.0.1:<local port>. Guest startup opens a tunnel on a free port and updates it without persisting the port.
   */
  ssh?: { user: string; host: string; port: number; remotePort: number; tailscalePort?: number };
}

export interface GuestConfig { version: 1; target: string | null; hosts: GuestHost[] }

export type GuestState = RemoteConnection;

export class RemoteCallError extends Error {
  /** Validated host message key and arguments. ipc-errors adds a marker for the local UI. */
  readonly i18n?: WireText;
  constructor(message: string, readonly code: string, readonly detail?: unknown, i18n?: unknown) {
    super(message);
    if (isWireText(i18n)) this.i18n = i18n;
  }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function readText(response: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > limit) { response.destroy(); throw new Error(t('desktopRemote.guest.tooBig')); }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function configPath(dataDir: string) { return join(dataDir, 'remote-client.json'); }

/** Discard malformed saved ssh fields alone and treat the remaining host as non-SSH. */
function readSshField(value: unknown): GuestHost['ssh'] {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  const tailscalePort = item.tailscalePort;
  if (!isValidSshUser(item.user) || !isValidSshHost(item.host) || !isValidSshPort(item.port) || !isValidSshPort(item.remotePort)) return undefined;
  if (tailscalePort !== undefined && !isValidSshPort(tailscalePort)) return undefined;
  return { user: item.user, host: item.host, port: item.port, remotePort: item.remotePort, ...(tailscalePort !== undefined ? { tailscalePort: tailscalePort as number } : {}) };
}

/** Cache validated registrations and refresh on writes. Return copies because callers mutate them. The data directory lock enforces a single local writer. */
let configCache: { path: string; config: GuestConfig } | null = null;

export function readGuestConfig(dataDir: string): GuestConfig {
  const path = configPath(dataDir);
  if (configCache?.path === path) return structuredClone(configCache.config);
  const config = readGuestConfigFile(dataDir);
  if (existsSync(path)) configCache = { path, config: structuredClone(config) };
  return config;
}

/** Files whose registrations could not be read in full during this run. Writes stay blocked so they are not replaced. */
const unreadableConfigs = new Set<string>();

function readGuestConfigFile(dataDir: string): GuestConfig {
  const path = configPath(dataDir);
  try {
    const raw = readStoredJson(path) as Partial<GuestConfig> | undefined;
    if (raw === undefined) return { version: 1, target: null, hosts: [] };
    if (raw?.version !== 1 || !Array.isArray(raw.hosts)) throw new StoredFileUnreadableError(path);
    const hosts = raw.hosts.filter(item => item && typeof item.hostId === 'string' && typeof item.key === 'string').map((item): GuestHost => {
      const { ssh: saved, ...rest } = item;
      const ssh = readSshField(saved);
      return ssh ? { ...rest, ssh } : rest;
    });
    // Keep showing the readable entries, but do not rewrite the file without the others.
    if (hosts.length !== raw.hosts.length) { unreadableConfigs.add(path); void new StoredFileUnreadableError(path); }
    const target = typeof raw.target === 'string' && hosts.some(item => item.hostId === raw.target) ? raw.target : null;
    return { version: 1, target, hosts };
  } catch {
    unreadableConfigs.add(path);
    return { version: 1, target: null, hosts: [] };
  }
}

/** Read before a change. Throws first so the user sees the file name instead of a missing registration. */
function readGuestConfigForChange(dataDir: string): GuestConfig {
  const config = readGuestConfig(dataDir);
  const path = configPath(dataDir);
  if (unreadableConfigs.has(path)) throw new StoredFileUnreadableError(path);
  return config;
}

export function writeGuestConfig(dataDir: string, config: GuestConfig): void {
  const path = configPath(dataDir);
  if (unreadableConfigs.has(path)) throw new StoredFileUnreadableError(path);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(temp, path);
  configCache = { path, config: structuredClone(config) };
}

/**
 * Record the first authenticated remote window connection to this host only once.
 * Return 'missing' without writing for unreadable settings or a missing host entry. The caller retries on the next connection
 * and treats the record as incomplete. Write failures throw.
 */
export function markHostConnected(dataDir: string, hostId: string): 'written' | 'already' | 'missing' {
  const config = readGuestConfig(dataDir);
  const entry = config.hosts.find(item => item.hostId === hostId);
  if (!entry) return 'missing';
  if (entry.connectedAt) return 'already';
  entry.connectedAt = new Date().toISOString();
  writeGuestConfig(dataDir, config);
  return 'written';
}

/** Select one target at app startup. */
export function guestTargetOf(dataDir: string): GuestHost | null {
  if (!existsSync(configPath(dataDir))) return null;
  const config = readGuestConfig(dataDir);
  return config.hosts.find(item => item.hostId === config.target) ?? null;
}

const seal = (text: string) => safeStorage.encryptString(text).toString('base64');
const open = (sealed: string) => safeStorage.decryptString(Buffer.from(sealed, 'base64'));

function tunnelOf(address: string): 'tailscale' | 'cloudflare' {
  return new URL(address).hostname.endsWith('.ts.net') ? 'tailscale' : 'cloudflare';
}

/**
 * Revalidate addresses with guestChannelOrigin immediately before sending and select HTTP or HTTPS.
 * SSH tunnels (http://localhost or http://127.0.0.1) use http/ws. Other connections use https/wss.
 * Tunnels ignore environment-based connect-override destinations, so override is always null.
 */
function guestRoute(address: string, path: string): { url: URL; tunnel: boolean; override: { host: string; port: number } | null } | null {
  const origin = guestChannelOrigin(address);
  if (!origin) return null;
  const tunnel = isSshTunnelOrigin(origin);
  const url = new URL(path, origin);
  return { url, tunnel, override: tunnel ? null : connectOverride(url) };
}

/** guestRoute uses node:http for HTTP and node:https with servername certificate checks for HTTPS. */
function guestRequest(route: { url: URL; tunnel: boolean; override: { host: string; port: number } | null }, options: https.RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
  const { url, tunnel, override } = route;
  const target = { host: override?.host ?? url.hostname, port: override?.port ?? (url.port || (tunnel ? 80 : 443)), path: url.pathname + url.search };
  return tunnel ? http.request({ ...options, ...target }, callback) : https.request({ ...options, ...target, servername: url.hostname }, callback);
}

/** Return ws: for tunnels, wss: otherwise or null for invalid addresses. Tunnel override stays null without TLS createConnection. */
function guestSocketRoute(address: string, path: string): { url: URL; override: { host: string; port: number } | null } | null {
  const route = guestRoute(address, path);
  if (!route) return null;
  route.url.protocol = route.tunnel ? 'ws:' : 'wss:';
  return { url: route.url, override: route.override };
}

/** Send service tokens only to the HTTPS origin verified during registration. */
function accessHeaders(host: GuestHost): Record<string, string> {
  if (!host.cfOrigin || host.cfOrigin !== host.address || !host.address.startsWith('https://') || !host.cfId || !host.cfSecret) return {};
  try { return { 'CF-Access-Client-Id': open(host.cfId), 'CF-Access-Client-Secret': open(host.cfSecret) }; }
  catch { return {}; }
}

function keyHeaders(key: string, host: GuestHost): Record<string, string> {
  return { ...accessHeaders(host), 'lair-device-key': key };
}

/** Report redirects or unreadable host responses outside the remote door protocol immediately without retry. */
class AnsweredError extends Error {}

/** Cloudflare Access blocked the request at the edge before it reached the remote door. */
export const accessBlockedText = (): string => t('desktopRemote.guest.accessBlocked');
class AccessBlockedError extends Error {}

/** Use normal reconnection for transient HTTP responses such as host restart or overload. */
export function transientHttpStatus(status: number): boolean {
  // Cloudflare 520–524 and 530 indicate unreachable origin app or tunnel. 530 occurs during app restart with no tunnel connected.
  return status === 502 || status === 503 || status === 504 || status === 429 || (status >= 520 && status <= 524) || status === 530;
}

/** Detect Cloudflare edge rejection or Access redirects via non-door 401/403 responses or redirects to cloudflareaccess.com. */
export function accessBlocked(address: string, status: number, headers: IncomingMessage['headers'], lair: boolean): boolean {
  let target = '';
  try { target = new URL(String(headers.location ?? ''), address).hostname.toLowerCase(); } catch { target = ''; }
  if (status >= 300 && status < 400) return target === 'cloudflareaccess.com' || target.endsWith('.cloudflareaccess.com');
  const cloudflare = headers['cf-ray'] !== undefined || /cloudflare/i.test(String(headers.server ?? ''));
  return cloudflare && !lair && (status === 401 || status === 403);
}

/** DNS, connection refusal, unreachable route and certificate errors occur before the host can register the device. */
const NOT_REACHED: Record<string, () => string> = {
  ENOTFOUND: () => t('desktopRemote.guest.nr.dns'), EAI_AGAIN: () => t('desktopRemote.guest.nr.dns'), ECONNREFUSED: () => t('desktopRemote.guest.nr.refused'),
  EHOSTUNREACH: () => t('desktopRemote.guest.nr.noRoute'), ENETUNREACH: () => t('desktopRemote.guest.nr.network'),
  ERR_TLS_CERT_ALTNAME_INVALID: () => t('desktopRemote.guest.nr.certName'), UNABLE_TO_VERIFY_LEAF_SIGNATURE: () => t('desktopRemote.guest.nr.certTrust'),
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: () => t('desktopRemote.guest.nr.certTrust'), DEPTH_ZERO_SELF_SIGNED_CERT: () => t('desktopRemote.guest.nr.certTrust'),
  SELF_SIGNED_CERT_IN_CHAIN: () => t('desktopRemote.guest.nr.certTrust'), CERT_HAS_EXPIRED: () => t('desktopRemote.guest.nr.certExpired'),
};

function postJson(address: string, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
  const route = guestRoute(address, path);
  if (!route) return Promise.reject(new Error(t('desktopRemote.guest.badAddress')));
  const { url } = route;
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = guestRequest(route, { method: 'POST', timeout: 60000, headers: { ...headers, host: url.host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; if (data.length > 1024 * 1024) request.destroy(new Error(t('desktopRemote.guest.tooBig'))); });
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        let parsed: unknown;
        try { parsed = JSON.parse(data || '{}'); } catch { parsed = undefined; }
        const error = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { error?: { code?: unknown } }).error : undefined;
        if (accessBlocked(address, status, response.headers, typeof error?.code === 'string')) { reject(new AccessBlockedError(accessBlockedText())); return; }
        // Never follow redirects.
        if (status >= 300 && status < 400) { reject(new AnsweredError(t('desktopRemote.guest.redirect'))); return; }
        if (parsed === undefined) { reject(new AnsweredError(t('desktopRemote.guest.unreadable', { status: response.statusCode ?? '' }))); return; }
        // Remote door responses must be objects. Reject JSON null, arrays and strings.
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { reject(new AnsweredError(t('desktopRemote.guest.notDoorShape', { status: response.statusCode ?? '' }))); return; }
        resolve({ status: response.statusCode ?? 0, json: parsed as Record<string, unknown> });
      });
    });
    request.on('timeout', () => request.destroy(new Error(t('desktopRemote.guest.noAnswer'))));
    request.on('error', reject);
    request.end(text);
  });
}

/**
 * Register with the link code when present. Otherwise require an access password for Cloudflare
 * and only an address for Tailscale.
 */
export type RegisterParams = import('../remote/shared').RemoteConnectParams;

/**
 * After losing a registration reply, retain its request ID in main process memory for 5 minutes from initial send.
 * Retry matching address, code, name and expected PC ID with the same request ID to recover the same device with a new key. Never persist this state.
 * delivered means at least one attempt may have reached the host. Preserve it even after later pre-connection failures.
 */
/**
 * Retain up to eight uncertain registrations for five minutes each by address, code, local name and expected PC ID. Evict oldest first.
 * Different inputs preserve prior attempts. Matching retries reuse the same request ID to check the result.
 */
interface Attempt { requestId: string; startedAt: number; delivered: boolean }
const attempts = new Map<string, Attempt>();
const ATTEMPT_MS = 5 * 60_000;
const SECURE_STORAGE_WAIT_MS = 30_000;
function attemptFor(key: string): Attempt {
  const now = Date.now();
  for (const [item, value] of attempts) if (now - value.startedAt > ATTEMPT_MS) attempts.delete(item);
  let attempt = attempts.get(key);
  if (!attempt) {
    attempt = { requestId: randomUUID(), startedAt: now, delivered: false };
    attempts.set(key, attempt);
    while (attempts.size > 8) attempts.delete(attempts.keys().next().value as string);
  }
  return attempt;
}

/** Unknown registration outcome. The UI explains that retrying with identical input resumes verification. */
export class RegisterUnknownError extends Error {}


/** Remote door refusal codes confirming registration has ended. Preserve the attempt for other refusals. */
const DEFINITE_REFUSALS = new Set(['code-invalid', 'code-expired', 'code-used', 'code-locked', 'device-revoked', 'request-conflict',
  'invalid-args', 'password-paused', 'password-invalid', 'owner-only', 'recovery-invalid', 'identity-missing', 'identity-rejected']);

/**
 * Retry a lost registration response once with the same request ID and retain the attempt if still uncertain.
 * Success requires verifying the PC ID and storing the key locally. Keep attempts after storage failure so retries recover the same device.
 * Match attempts by address, route, proof (normalized code or password comparison value, absent for address-only), name and expected PC ID.
 */
/** Skip saving when the responding PC matches rejectHostId to prevent remote windows from registering their current host again. */
export async function registerWithHost(dataDir: string, params: RegisterParams, options: {
  reverse?: boolean; rejectHostId?: string; existing?: true; ssh?: GuestHost['ssh']; onSaved?: (hostId: string) => Promise<void>;
} = {}): Promise<{ host: GuestHost }> {
  const base = guestChannelOrigin(params.address);
  if (!base) throw new Error(t('desktopRemote.guest.badAddress'));
  readGuestConfigForChange(dataDir);
  if (options.reverse || params.invite) {
    // Preserve the existing address and key if already registered on the other side. Require manual addresses to match the saved origin exactly.
    const saved = readGuestConfig(dataDir).hosts.find(item => params.expectedHostId
      ? item.hostId.toLowerCase() === params.expectedHostId.toLowerCase()
      : !item.ssh && item.address === base);
    if (saved) {
      if (params.invite) await sendReturnInvite(saved, params.invite);
      return { host: saved };
    }
  }
  const code = normalizePairCode(params.code ?? '');
  // guestTunnelOfAddress treats SSH HTTP loopback like Cloudflare, requiring a code or password and excluding address-only registration.
  const cloudflare = guestTunnelOfAddress(base) === 'cloudflare';
  const password = !code && cloudflare ? normalizePairCode(params.password ?? '') : '';
  if (!code && cloudflare && !password) throw new Error(t('desktopRemote.guest.needPassword'));
  const branch = code ? 'code' : cloudflare ? 'password' : 'tailscale';
  const deviceName = params.deviceName.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
  if (!deviceName) throw new Error(t('desktopRemote.guest.needName'));
  const expected = params.expectedHostId && /^[0-9a-f-]{36}$/i.test(params.expectedHostId) ? params.expectedHostId.toLowerCase() : null;
  // Await the gate check to prevent premature first connection refusal.
  // Cap waiting at 30 seconds to release the remote operation lock even if the check stalls.
  await new Promise<void>(resolve => {
    let cancel: () => void = () => {};
    const timer = setTimeout(() => { cancel(); resolve(); }, SECURE_STORAGE_WAIT_MS);
    cancel = afterSecureStorageCheck(() => { clearTimeout(timer); resolve(); });
  });
  if (!safeStorage.isEncryptionAvailable()) throw new Error(t('desktopRemote.guest.noSecureStorage'));
  const headers: Record<string, string> = {};
  if (params.accessId || params.accessSecret) {
    if (!cloudflare || !base.startsWith('https://') || typeof params.accessId !== 'string' || typeof params.accessSecret !== 'string'
      || !/^[!-~]{1,512}$/.test(params.accessId) || !/^[!-~]{1,512}$/.test(params.accessSecret)) throw new Error(accessBlockedText());
    headers['CF-Access-Client-Id'] = params.accessId;
    headers['CF-Access-Client-Secret'] = params.accessSecret;
  }
  const proof = code || password ? createHash('sha256').update(`${branch}:${code || password}`).digest('hex') : '';
  const key = createHash('sha256').update(JSON.stringify([base, branch, proof, deviceName, expected ?? ''])).digest('hex');
  const attempt = attemptFor(key);
  const body = {
    requestId: attempt.requestId,
    ...(code ? { code } : {}),
    ...(password ? { password } : {}),
    deviceName,
    kind: 'desktop',
    os: { name: process.platform, version: process.getSystemVersion() },
    app: { version: app.getVersion(), build: app.isPackaged ? 'packaged' : 'dev' },
    // Desktop guests omit the phone schema dependency from the main bundle. The runtime.ts greeting checks only the shape of this version field for desktop.
    accepts: { min: 1, max: 1 },
    remote: { version: REMOTE_VERSION, min: REMOTE_MIN_VERSION },
    push: { token: null, includeTitle: false },
  };
  const drop = () => { if (attempts.get(key) === attempt) attempts.delete(key); };
  let response: { status: number; json: Record<string, unknown> } | null = null;
  // DNS, connection refusal and certificate failures precede registration. Report unreachable and discard only if no prior delivery was possible.
  // Keep attempts after post-send disconnects, timeouts, redirects or unreadable responses because the host may have received them.
  let reason = '';
  for (let tries = 0; tries < 2 && !response; tries++) {
    try { response = await postJson(base, '/lair/register', body, headers); }
    catch (error) {
      // Cloudflare Access blocked delivery at the edge. Discard and notify only if no earlier delivery was possible.
      if (error instanceof AccessBlockedError) {
        if (attempt.delivered) throw new RegisterUnknownError(`${error.message} ${t('desktopRemote.guest.mayHaveArrived')}`);
        drop();
        throw new RemoteCallError(error.message, 'access-blocked');
      }
      const known = error instanceof AnsweredError ? undefined : NOT_REACHED[String((error as NodeJS.ErrnoException).code ?? '')]?.();
      if (known) { reason = known; continue; }
      attempt.delivered = true;
      if (error instanceof AnsweredError) throw new RegisterUnknownError(`${error.message} ${t('desktopRemote.guest.mayHaveArrivedCheck')}`);
    }
  }
  if (!response && attempt.delivered) {
    throw new RegisterUnknownError(reason ? t('desktopRemote.guest.unreachedUnknown', { reason })
      : t('desktopRemote.guest.noResponseUnknown'));
  }
  if (!response) { drop(); throw new Error(t('desktopRemote.guest.unreached', { reason })); }
  // Mark delivery on reply first. Discard only on confirmed rejection, PC ID mismatch or success. Preserve on unexpected errors.
  attempt.delivered = true;
  const error = response.json.error as { code?: unknown; message?: unknown; detail?: unknown; i18n?: unknown } | undefined;
  const hello0 = response.json.hello as { pc?: { id?: unknown }; device?: { deviceId?: unknown } } | undefined;
  const succeeded = response.status === 200 && typeof response.json.deviceKey === 'string' && typeof hello0?.pc?.id === 'string' && typeof hello0.device?.deviceId === 'string';
  const refused = response.status !== 200 && typeof error?.code === 'string' && typeof error.message === 'string';
  if (!succeeded && !refused) {
    // Preserve attempts when proxy JSON errors, empty bodies or other non-door responses leave the earlier outcome uncertain.
    attempt.delivered = true;
    throw new RegisterUnknownError(t('desktopRemote.guest.notDoorUnknown', { status: response.status }));
  }
  if (refused) {
    // Discard only on definitive refusals such as incorrect, expired, locked or used codes, revocation, conflicts, obsolete methods, route identity or input errors.
    // Retain attempts on server error (500), version mismatch (426) or unknown refusals for later verification.
    const code = error!.code as string;
    if (response.status < 500 && response.status !== 426 && DEFINITE_REFUSALS.has(code)) drop();
    else attempt.delivered = true;
    throw new RemoteCallError(error!.message as string, code, error!.detail, error!.i18n);
  }
  // The host registered the device. Preserve attempts through key storage failures to recover the same device on retry.
  attempt.delivered = true;
  const hello = response.json.hello as { pc: { id: string; name: string; os: string }; device: { deviceId: string; name: string }; addresses?: string[]; hostPlatform?: string };
  if (options.rejectHostId && hello.pc.id.toLowerCase() === options.rejectHostId.toLowerCase()) {
    // An alias reached the current host. Saving would mismatch the live key and device ID with registration. The host may already have registered again.
    drop();
    throw new RemoteCallError(t('desktopRemote.guest.alreadyConnected'), 'same-host');
  }
  if (expected && hello.pc.id.toLowerCase() !== expected) {
    // If the responding host differs from the link, discard the key without saving or switching.
    drop();
    throw new RemoteCallError(t('desktopRemote.guest.hostMismatch'), 'host-mismatch');
  }
  const host: GuestHost = {
    hostId: hello.pc.id, hostName: hello.pc.name, hostPlatform: hello.hostPlatform ?? hello.pc.os,
    addresses: hello.addresses?.length ? hello.addresses : [base], address: base,
    deviceId: hello.device.deviceId, deviceName: hello.device.name, key: seal(String(response.json.deviceKey)),
    registeredAt: new Date().toISOString(),
    ...(params.accessId && params.accessSecret ? { cfOrigin: base, cfId: seal(params.accessId), cfSecret: seal(params.accessSecret) } : {}),
    ...(options.ssh ? { ssh: options.ssh } : {}),
  };
  const config = readGuestConfig(dataDir);
  // On re-registration only, skip saving if the host was removed meanwhile. Initial registration links also supply expectedHostId via pc.
  if (options.existing && expected && !config.hosts.some(item => item.hostId === expected)) {
    drop();
    throw new Error(t('desktopRemote.guest.hostGone'));
  }
  // Preserve first connection time across repeated registration to keep first-run detection stable.
  const previous = config.hosts.find(item => item.hostId === host.hostId);
  if (options.reverse && previous) {
    drop();
    return { host: previous };
  }
  if (previous?.connectedAt) host.connectedAt = previous.connectedAt;
  config.hosts = [...config.hosts.filter(item => item.hostId !== host.hostId), host];
  writeGuestConfig(dataDir, config);
  drop();
  await options.onSaved?.(host.hostId);
  if (params.invite) await sendReturnInvite(host, params.invite);
  return { host };
}

async function sendReturnInvite(host: GuestHost, invite: NonNullable<RegisterParams['invite']>): Promise<void> {
  const answer = await postJson(host.address, '/lair/reverse', invite, keyHeaders(open(host.key), host)).catch(() => null);
  if (answer?.json.ok !== true) throw new Error(t('desktopRemote.guest.reverseFailed'));
}

/**
 * Re-register with the same host after revocation or unknown key using the UI-selected address and proof.
 * Use the saved local name and expected PC ID (registered hostId). Skip saving if the response PC ID differs.
 */
export function reregisterWithHost(dataDir: string, host: GuestHost, proof: { address: string; code?: string; password?: string },
  options: { ssh?: GuestHost['ssh']; onSaved?: (hostId: string) => Promise<void> } = {}): Promise<{ host: GuestHost }> {
  return registerWithHost(dataDir, { ...(host.cfOrigin === guestChannelOrigin(proof.address) && host.cfId && host.cfSecret ? { accessId: open(host.cfId), accessSecret: open(host.cfSecret) } : {}), address: proof.address, deviceName: host.deviceName, code: proof.code, password: proof.password, expectedHostId: host.hostId }, { existing: true, ...options });
}

/** Registered host route addresses without keys. */
export function guestKnownAddresses(host: GuestHost, live: string[] = []): string[] {
  return normalizeHostAddresses(host, live);
}

/** Compare addresses alone to identify saved authenticated routes. */
export function isKnownGuestAddress(host: GuestHost, address: string, live: string[] = []): boolean {
  const origin = guestChannelOrigin(address);
  return origin ? guestKnownAddresses(host, live).includes(origin) : false;
}

/**
 * For an authenticated route change update only address, preserving key and registration history.
 * For unknown addresses use reregisterWithHost with code or password proof and omit the old key.
 */
export async function updateGuestAddress(dataDir: string, hostId: string, address: string,
  proof: { code?: string; password?: string; expectedHostId?: string } = {}, live: string[] = [],
  onSaved?: (hostId: string) => Promise<void>): Promise<{ host: GuestHost; reregistered: boolean }> {
  const origin = guestChannelOrigin(address);
  if (!origin) throw new Error(t('desktopRemote.guest.badAddress'));
  if (proof.expectedHostId && proof.expectedHostId.toLowerCase() !== hostId.toLowerCase()) {
    throw new RemoteCallError(t('desktopRemote.guest.hostMismatchSaved'), 'host-mismatch');
  }
  const config = readGuestConfigForChange(dataDir);
  const entry = config.hosts.find(item => item.hostId === hostId);
  if (!entry) throw new Error(t('desktopRemote.guest.notRegistered'));
  const isCurrent = config.target === hostId;
  if (isCurrent && !isKnownGuestAddress(entry, origin, live)) {
    throw new Error(t('desktopRemote.guest.currentNoChange'));
  }
  if (isKnownGuestAddress(entry, origin, live)) {
    const addresses = guestKnownAddresses({ ...entry, address: origin }, live);
    const keepSsh = isSshTunnelOrigin(origin);
    const hosts = config.hosts.map(item => {
      if (item.hostId !== hostId) return item;
      const next: GuestHost = { ...item, address: origin, addresses };
      // Clear ssh when users switch an SSH host to Tailscale or Cloudflare HTTPS to prevent reverting to SSH loopback on restart.
      // Registering again with an SSH link restores ssh.
      if (!keepSsh) delete next.ssh;
      return next;
    });
    writeGuestConfig(dataDir, { ...config, hosts });
    if (guestChannelOrigin(entry.address) !== origin || (entry.ssh && !keepSsh)) await onSaved?.(hostId);
    return { host: hosts.find(item => item.hostId === hostId)!, reregistered: false };
  }
  const cloudflare = guestTunnelOfAddress(origin) === 'cloudflare';
  const tailscale = guestTunnelOfAddress(origin) === 'tailscale';
  const code = normalizePairCode(proof.code ?? '');
  const password = !code && cloudflare ? normalizePairCode(proof.password ?? '') : '';
  if (!code && tailscale) throw new Error(t('desktopRemote.guest.needCode'));
  if (!code && cloudflare && !password) throw new Error(t('desktopRemote.guest.needPassword'));
  const latest = readGuestConfig(dataDir);
  if (!latest.hosts.some(item => item.hostId === hostId)) throw new Error(t('desktopRemote.guest.hostGone'));
  const { host } = await reregisterWithHost(dataDir, latest.hosts.find(item => item.hostId === hostId)!, { address: origin, code: proof.code, password: proof.password }, { onSaved });
  return { host, reregistered: true };
}

/** Forget a local host registration unless currently targeted. Leave host-side registration intact. */
export function forgetGuestHost(dataDir: string, hostId: string): void {
  const config = readGuestConfigForChange(dataDir);
  if (config.target === hostId) throw new Error(t('desktopRemote.guest.currentNoRemove'));
  const hosts = config.hosts.filter(item => item.hostId !== hostId);
  if (hosts.length === config.hosts.length) throw new Error(t('desktopRemote.guest.notRegistered'));
  writeGuestConfig(dataDir, { ...config, hosts });
}

interface Pending {
  id: string;
  channel: string;
  requestId?: string;
  /** Channel and argument fingerprint for identifying repeated mutations with unknown results and prompting before resubmission. */
  key?: string;
  sentAt: number;
  /** Detect folderless new conversations without paths. Translate host workspace selection refusals into guidance for older hosts. */
  noFolderNew?: true;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** Open the socket on true. Stop retrying on false or failure text. */
export type BeforeConnect = (signal: AbortSignal) => Promise<true | false | string>;

interface Hooks {
  onEvent(channel: string, args: unknown[]): void;
  onState(state: GuestState): void;
  log(line: string): void;
  /** Ask before resending the same mutation after an uncertain result. Send on true. */
  confirmRepeat?(channel: string): Promise<boolean>;
  /**
   * Await prerequisites such as SSH tunnel readiness before every initial socket connection and reconnect.
   * stop() aborts signal. Release subscriptions and timers on abort. Treat exceptions as transient and retry after backoff.
   */
  beforeConnect?: BeforeConnect;
}

/** Retention period for unknown outcomes. Prompt before repeating the same request within it. */
const UNKNOWN_MEMORY_MS = 600_000;

/** Wait only while an incomplete response is arriving. Complete events, pings and other replies do not count as progress. */
const READ_PROGRESS_BYTES = 8192;
const READ_PROGRESS_RECHECK_MS = 10000;
/** Brief grace period before rechecking a low incomplete byte count. */
const READ_PROGRESS_GRACE_MS = 1000;

/** One app channel connection to a single host. */
export class GuestConnection {
  private socket: WebSocket | null = null;
  private receivedBytes = 0;
  private messageMark = 0;
  private readonly pending = new Map<string, Pending>();
  private backoff = 2000;
  private stopped = false;
  private cancelStartWait: (() => void) | null = null;
  /** stop() cancels pending beforeConnect via this controller. Prevent concurrent open calls while waiting. */
  private gate: AbortController | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  /** Host time minus local time for receipt lookup since. */
  private hostOffset = 0;
  private stateValue: GuestState;
  /** Reuse for scene chunks and video ranges on the currently authenticated socket. */
  private themeHeaders: Record<string, string> | null = null;
  /** Host addresses from this greeting, including additions since registration. */
  private helloAddresses: string[] = [];
  /** Mutations with unknown outcomes by fingerprint and time. */
  private readonly unknownRecent = new Map<string, number>();

  constructor(private host: GuestHost, private readonly hooks: Hooks) {
    this.stateValue = { phase: 'connecting', hostId: host.hostId, hostName: host.hostName, shortId: shortHostId(host.hostId), address: host.address,
      tunnel: tunnelOf(host.address), detail: null, permission: null, hostPlatform: host.hostPlatform, deviceName: host.deviceName, since: new Date().toISOString(),
      hostVersion: '', hostBuild: '' };
  }

  get state(): GuestState { return this.stateValue; }
  /** Check whether mutations are currently allowed using the same view-only rule as request. */
  get mayChange(): boolean { return guestMayChange(this.stateValue); }
  /** Host-advertised addresses, empty before the greeting arrives. */
  get addresses(): string[] { return [...this.helloAddresses]; }

  /**
   * Open a preview tunnel (/lair/preview-tunnel) to one host loopback port. Return a raw byte stream and
   * the listener process name supplied by the host. Throw host refusal text and reject unauthenticated connections immediately.
   */
  openPreviewTunnel(name: string, port: number): Promise<{ stream: Duplex; process: string | null }> {
    return new Promise((resolve, reject) => {
      if (this.stopped || this.stateValue.phase !== 'connected') { reject(new Error(t('desktopRemote.guest.cutOff'))); return; }
      const route = guestSocketRoute(this.host.address, '/lair/preview-tunnel');
      if (!route) { reject(new Error(t('desktopRemote.guest.badAddress'))); return; }
      const { url, override } = route;
      url.searchParams.set('host', name);
      url.searchParams.set('port', String(port));
      let key: string;
      try { key = open(this.host.key); } catch { reject(new Error(t('desktopRemote.guest.keyUnreadable'))); return; }
      const socket = new WebSocket(url, {
        headers: { ...keyHeaders(key, this.host), 'lair-remote-version': String(REMOTE_VERSION) },
        handshakeTimeout: 20000, maxPayload: 32 * 1024 * 1024, followRedirects: false, perMessageDeflate: false,
        ...(override ? { createConnection: () => tls.connect({ host: override.host, port: override.port, servername: url.hostname, ALPNProtocols: ['http/1.1'] }) } : {}),
      });
      let owner: string | null = null;
      socket.on('unexpected-response', (_request, response) => {
        let data = '';
        response.on('data', chunk => { data += chunk; });
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          let message = '';
          let lair = false;
          // Localize host refusal JSON with i18n when available, otherwise retain the host message.
          try { const error = (JSON.parse(data) as { error?: { code?: string; message?: string; i18n?: unknown } }).error; if (error?.code) { lair = true; message = error.i18n ? wireLocal(error.i18n, error.message ?? '') : error.message ?? ''; } } catch { /* Response outside the remote door protocol. */ }
          if (accessBlocked(this.host.address, status, response.headers, lair)) message = accessBlockedText();
          else if (!message) message = status === 404 ? t('desktopRemote.guest.previewUnsupported') : t('desktopRemote.guest.previewRefused', { status });
          socket.terminate();
          reject(new Error(message));
        });
      });
      socket.on('upgrade', response => {
        const header = response.headers['lair-tunnel-process'];
        if (typeof header === 'string' && header) { try { owner = decodeURIComponent(header); } catch { owner = header; } }
      });
      socket.once('error', error => reject(error));
      socket.once('open', () => { socket.removeAllListeners('error'); resolve({ stream: createWebSocketStream(socket), process: owner }); });
    });
  }

  private setState(patch: Partial<GuestState>): void {
    this.stateValue = { ...this.stateValue, ...patch, since: patch.phase && patch.phase !== this.stateValue.phase ? new Date().toISOString() : this.stateValue.since };
    this.hooks.onState(this.stateValue);
  }

  // Wait for GNOME Keyring readiness so device key reads can succeed. open skips startup if stopped meanwhile.
  // stop() releases the wait. Repeated start calls first release the previous wait.
  start(): void {
    this.cancelStartWait?.();
    this.cancelStartWait = afterSecureStorageCheck(() => { this.cancelStartWait = null; this.open(); });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.themeHeaders = null;
    this.cancelStartWait?.();
    this.cancelStartWait = null;
    this.gate?.abort();
    this.gate = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const item of this.pending.values()) {
      const error = item.requestId
        ? { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('desktopRemote.guest.unknownLong')}` }
        : { code: 'disconnected', message: t('desktopRemote.guest.disconnected') };
      this.settle(item, { ok: false, error });
    }
    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      socket.once('close', resolve);
      socket.terminate();
    });
  }

  /** Open initial and reconnect sockets only after any beforeConnect hook returns true. */
  private open(): void {
    if (this.stopped || this.gate) return;
    const before = this.hooks.beforeConnect;
    if (!before) { this.connectNow(); return; }
    const gate = new AbortController();
    this.gate = gate;
    const done = (): boolean => { if (this.gate === gate) this.gate = null; return !this.stopped && !gate.signal.aborted; };
    void before(gate.signal).then(ok => {
      if (!done()) return;
      if (ok === true) { this.connectNow(); return; }
      // Stop reopening sockets on permanent failures such as SSH authentication, host key or allowed port errors.
      this.stopped = true;
      this.setState({ phase: 'failed', detail: ok || t('desktopRemote.guest.connectFailed') });
    }, (error: unknown) => {
      if (!done()) return;
      this.hooks.log(`연결 준비 오류 · ${error instanceof Error ? error.message : String(error)}`);
      this.reconnectTimer = setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    });
  }

  private connectNow(): void {
    if (this.stopped) return;
    const route = guestSocketRoute(this.host.address, '/lair/app');
    if (!route) { this.setState({ phase: 'failed', detail: t('desktopRemote.guest.badAddress') }); return; }
    const { url, override } = route;
    let key: string;
    try { key = open(this.host.key); } catch { this.setState({ phase: 'failed', detail: t('desktopRemote.guest.keyUnreadable') }); return; }
    const socket = new WebSocket(url, {
      headers: { ...keyHeaders(key, this.host), 'lair-remote-version': String(REMOTE_VERSION), [GUEST_FEATURES_HEADER]: GUEST_FEATURES_ANNOUNCED },
      handshakeTimeout: 20000, maxPayload: 64 * 1024 * 1024, followRedirects: false, perMessageDeflate: true,
      ...(override ? { createConnection: () => tls.connect({ host: override.host, port: override.port, servername: url.hostname, ALPNProtocols: ['http/1.1'] }) } : {}),
    });
    this.socket = socket;
    let rawSocket: Duplex | null = null;
    const countBytes = (chunk: Buffer): void => {
      if (this.socket !== socket) return;
      this.receivedBytes += chunk.length;
      // Incoming bytes indicate liveness even during slow large responses.
      this.lastMessageAt = Date.now();
    };
    socket.on('upgrade', response => { rawSocket = response.socket; });
    socket.on('unexpected-response', (_request, response) => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        let error: { code?: string; message?: string; detail?: unknown } = {};
        try { error = (JSON.parse(data) as { error?: typeof error }).error ?? {}; } catch { /* Response outside the remote door protocol. */ }
        const status = response.statusCode ?? 0;
        const lair = typeof error.code === 'string';
        if (accessBlocked(this.host.address, status, response.headers, lair)) {
          this.stopped = true;
          this.setState({ phase: 'failed', detail: accessBlockedText() });
        } else if (error.code === 'device-revoked' || error.code === 'not-registered') {
          this.stopped = true;
          this.setState({ phase: 'revoked', detail: error.code === 'device-revoked' ? t('desktopRemote.guest.revoked') : t('desktopRemote.guest.unknownDevice') });
        } else if (error.code === 'version-mismatch') {
          // Silently retry version mismatches every 5 minutes to reconnect after peer upgrades. close schedules the timer and stop() clears it.
          this.backoff = 5 * 60000;
          const info = (error.detail && typeof error.detail === 'object' ? error.detail : {}) as { appVersion?: unknown; appBuild?: unknown };
          this.setState({ phase: 'version-mismatch', detail: error.message ?? t('desktopRemote.guest.versionMismatchDetail'),
            hostVersion: typeof info.appVersion === 'string' ? info.appVersion.slice(0, 40) : '', hostBuild: typeof info.appBuild === 'string' ? info.appBuild.slice(0, 64) : '' });
        } else if (!lair && !transientHttpStatus(status)) {
          this.stopped = true;
          this.setState({ phase: 'failed', detail: error.message ?? t('desktopRemote.guest.connectRefused', { status }) });
        } else {
          this.setState({ phase: 'reconnecting', detail: error.message ?? t('desktopRemote.guest.reconnectRefused', { status }) });
        }
        socket.terminate();
      });
    });
    socket.on('open', () => {
      this.themeHeaders = keyHeaders(key, this.host);
      this.backoff = 2000;
      this.lastMessageAt = Date.now();
      // Prepend after ws installs its receiver to count bytes first. Installing at upgrade could prevent head reaching ws.
      // This limits discrepancies with messageMark to undercounts.
      if (rawSocket) rawSocket.prependListener('data', countBytes);
      this.setState({ phase: 'connected', detail: null });
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Cloudflare closes connections idle for 100 seconds. Reconnect after 60 seconds without incoming traffic.
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastMessageAt > 60000) { socket.terminate(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
      }, 25000);
      void this.resync();
    });
    socket.on('message', data => {
      if (this.stopped || this.socket !== socket) return;
      this.messageMark = this.receivedBytes;
      this.lastMessageAt = Date.now();
      let message: { t?: string; id?: string; ok?: boolean; value?: unknown; error?: { code: string; message: string; detail?: unknown; i18n?: unknown }; channel?: string; args?: unknown[]; reason?: string };
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.t === 'hello') {
        const hello = message.value as { now?: string; device?: { permission?: 'full' | 'view-only'; name?: string }; hostPlatform?: string; hostBuild?: string; pc?: { name?: string; appVersion?: string }; addresses?: unknown; features?: unknown; remote?: { deviceAdmin?: unknown } };
        if (hello.now) this.hostOffset = Date.parse(hello.now) - Date.now();
        // Include addresses added since registration when filtering the current host before sending new host registrations.
        if (Array.isArray(hello.addresses)) this.helloAddresses = hello.addresses.filter((item): item is string => typeof item === 'string').slice(0, 16);
        this.setState({ permission: hello.device?.permission ?? null, hostPlatform: hello.hostPlatform ?? this.stateValue.hostPlatform, hostName: hello.pc?.name ?? this.stateValue.hostName,
          deviceName: hello.device?.name ?? this.stateValue.deviceName,
          // Host version and build for the UI. Leave build blank for older hosts omitting it.
          hostVersion: typeof hello.pc?.appVersion === 'string' ? hello.pc.appVersion.slice(0, 40) : '', hostBuild: typeof hello.hostBuild === 'string' ? hello.hostBuild.slice(0, 64) : '',
          hostDeviceAdmin: hello.remote?.deviceAdmin === true,
          // Allow ample room for more than 200 greeting capabilities (220 observed) to avoid truncating later entries.
          hostFeatures: Array.isArray(hello.features) ? hello.features.filter((item): item is string => typeof item === 'string').slice(0, 1000) : [] });
        this.hooks.onEvent('remote:hello', [hello]);
        return;
      }
      if (message.t === 'reply' && message.id) {
        const item = this.pending.get(message.id);
        if (!item) return;
        this.settle(item, message.ok ? { ok: true, value: message.value } : { ok: false, error: message.error });
        return;
      }
      if (message.t === 'event' && typeof message.channel === 'string') {
        if (message.channel === 'remote:permission') this.setState({ permission: message.args?.[0] as 'full' | 'view-only' });
        this.hooks.onEvent(message.channel, Array.isArray(message.args) ? message.args : []);
        return;
      }
      if (message.t === 'bye' && message.reason === 'revoked') {
        this.stopped = true;
        this.setState({ phase: 'revoked', detail: t('desktopRemote.guest.revoked') });
      }
    });
    socket.on('close', (code, reasonBuffer) => {
      if (rawSocket) rawSocket.off('data', countBytes);
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (this.socket === socket) {
        this.socket = null;
        this.themeHeaders = null;
      }
      // Populate permissions only from this connection's greeting. Clear on disconnect to prevent stale permissions enabling input before the next greeting.
      if (this.stateValue.permission !== null) this.setState({ permission: null });
      if (code === 4001 && reasonBuffer.toString() === 'registry-reset') {
        this.stopped = true;
        this.setState({ phase: 'revoked', detail: t('desktopRemote.guest.registryRebuilt') });
      }
      // The UI refreshes reads on reconnect. Retain mutations for receipt lookup after reconnecting.
      for (const item of [...this.pending.values()]) if (!item.requestId) this.settle(item, { ok: false, error: { code: 'disconnected', message: t('desktopRemote.guest.disconnected') } });
      if (this.stopped) return;
      if (this.stateValue.phase !== 'revoked' && this.stateValue.phase !== 'version-mismatch') this.setState({ phase: 'reconnecting', detail: this.stateValue.detail });
      this.reconnectTimer = setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    });
    socket.on('error', error => { this.hooks.log(`원격 연결 오류 · ${error.message}`); });
  }

  private settle(item: Pending, result: { ok: boolean; value?: unknown; error?: { code: string; message: string; detail?: unknown; i18n?: unknown } }): void {
    if (!this.pending.has(item.id)) return;
    this.pending.delete(item.id);
    clearTimeout(item.timer);
    if (item.key) {
      if (!result.ok && result.error?.code === 'unknown') this.unknownRecent.set(item.key, Date.now());
      else this.unknownRecent.delete(item.key);
    }
    if (result.ok) item.resolve(result.value);
    else if (item.noFolderNew && isWireText(result.error?.i18n) && result.error.i18n.key === 'wireDoor.gate.chooseWorkFolder') item.reject(new RemoteCallError(t('desktopRemote.guest.noFolderOutdated'), 'rejected'));
    else item.reject(new RemoteCallError(result.error?.message ?? t('desktopRemote.guest.rejected'), result.error?.code ?? 'rejected', result.error?.detail, result.error?.i18n));
  }

  /** Check receipts for mutations with unknown outcomes. */
  private async resync(): Promise<void> {
    const unknown = [...this.pending.values()].filter(item => item.requestId);
    if (!unknown.length || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const since = new Date(Math.min(...unknown.map(item => item.sentAt)) + this.hostOffset - 1000).toISOString();
    const id = randomUUID();
    const reply = await new Promise<{ ok: boolean; value?: unknown }>(resolve => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false }); }, 20000);
      this.pending.set(id, { id, channel: 'status', sentAt: Date.now(), timer, resolve: value => resolve({ ok: true, value }), reject: () => resolve({ ok: false }) });
      this.socket!.send(JSON.stringify({ t: 'status', id, ids: unknown.map(item => item.requestId), since }));
    });
    if (!reply.ok) return;
    for (const entry of (reply.value as Array<{ id: string; state: string; result?: { ok: boolean; value?: unknown; error?: { code: string; message: string; i18n?: unknown } } }>) ?? []) {
      const item = unknown.find(candidate => candidate.requestId === entry.id);
      if (!item) continue;
      if (entry.state === 'done' && entry.result) this.settle(item, entry.result);
      else if (entry.state === 'not-received') this.settle(item, { ok: false, error: { code: 'not-received', message: `LAIR_REMOTE_NOT_RECEIVED:${t('desktopRemote.guest.notReceived')}` } });
      else if (entry.state === 'unknown') this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('desktopRemote.guest.unknownLost')}` } });
      // Wait while processing. The next receipt lookup returns the completed result.
    }
    if ([...this.pending.values()].some(item => item.requestId)) setTimeout(() => { void this.resync(); }, 3000);
  }

  /** Call one remote door endpoint without following redirects. Revalidate immediately before sending over HTTP for tunnels and HTTPS otherwise. */
  private send(method: string, path: string, headers: Record<string, string>, body?: Buffer, timeout = 60000, signal?: AbortSignal, auth?: Record<string, string>): Promise<IncomingMessage> {
    if (this.stopped) return Promise.reject(new RemoteCallError(t('desktopRemote.guest.disconnected'), 'disconnected'));
    const route = guestRoute(this.host.address, path);
    if (!route) return Promise.reject(new Error(t('desktopRemote.guest.badAddress')));
    const { url } = route;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled')); return; }
      const request = guestRequest(route, { method, timeout, headers: { ...(auth ?? keyHeaders(open(this.host.key), this.host)), host: url.host, ...headers } }, resolve);
      // Abort active requests immediately even during response delivery. Unsubscribe on close.
      const onAbort = () => request.destroy(new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled'));
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        request.once('close', () => signal.removeEventListener('abort', onAbort));
      }
      request.on('timeout', () => request.destroy(new Error(t('desktopRemote.guest.noAnswer'))));
      request.on('error', reject);
      request.end(body);
    });
  }

  /** Read a remote door { ok, result } reply. Refusals raise RemoteCallError and connection issues raise ordinary errors. */
  private async answer(method: string, path: string, body?: { json?: unknown; raw?: Buffer; headers?: Record<string, string> }, timeout = 60000, signal?: AbortSignal): Promise<unknown> {
    const payload = body?.raw ?? (body && 'json' in body ? Buffer.from(JSON.stringify(body.json)) : undefined);
    const headers: Record<string, string> = { ...(body?.headers ?? {}),
      ...(payload ? { 'content-type': body?.raw ? 'application/octet-stream' : 'application/json', 'content-length': String(payload.length) } : {}) };
    const response = await this.send(method, path, headers, payload, timeout, signal);
    const text = await readText(response, 1024 * 1024);
    let parsed: { ok?: boolean; result?: unknown; error?: { code?: string; message?: string; detail?: unknown; i18n?: unknown } };
    try { parsed = JSON.parse(text); } catch { throw new Error(t('desktopRemote.guest.unreadableBody', { status: response.statusCode ?? '' })); }
    if (parsed.ok) return parsed.result;
    throw new RemoteCallError(parsed.error?.message ?? t('desktopRemote.guest.rejectedStatus', { status: response.statusCode ?? '' }), parsed.error?.code ?? 'rejected', parsed.error?.detail, parsed.error?.i18n);
  }

  /**
   * Resume guest file uploads at the host's reported offset after disconnect and commit as stored attachments.
   * Repeat lost commits to recover the original attachment ID. Stop and cancel the upload on refusal (RemoteCallError).
   */
  async uploadFile(path: string, name: string, size: number, sessionId: string): Promise<string> {
    return (await this.upload(path, name, size, { sessionId }) as { attachmentId: string }).attachmentId;
  }

  /** Upload a project file with host purpose 'source' and return the committed ProjectSourceList. */
  async uploadSourceFile(path: string, name: string, size: number, projectId: string): Promise<ProjectSourceList> {
    return await this.upload(path, name, size, { purpose: 'source', projectId }) as ProjectSourceList;
  }

  /** Upload terminal copies to the host's per-device temporary directory without a conversation and return the host path. */
  async uploadTerminalCopy(path: string, name: string, size: number): Promise<string> {
    return (await this.upload(path, name, size, { purpose: 'terminal' }) as { path: string }).path;
  }

  /** Attach an in-memory merged or resized PNG directly because uploadFile requires a file path. */
  async uploadBytes(bytes: Buffer, name: string, sessionId: string): Promise<string> {
    return (await this.upload(bytes, name, bytes.length, { sessionId }) as { attachmentId: string }).attachmentId;
  }

  /**
   * For purpose 'board' commit the WebP thumbnail first. Commit the original PNG with card position, pixels, source and thumbnail upload ID
   * so the host can create the card. Cancel the thumbnail on original commit failure and return the committed card on success.
   */
  async uploadBoardImage(boardId: string, input: { original: Buffer; thumb: Buffer | null; pxW: number; pxH: number; source: (typeof BOARD_WEB_UPLOAD_SOURCES)[number];
    x?: number; y?: number; w?: number; h?: number }): Promise<unknown> {
    let thumbUploadId = null as string | null;
    if (input.thumb && input.thumb.length > 0) {
      await this.upload(input.thumb, 'thumb.webp', input.thumb.length, { purpose: 'board', part: 'thumb' }, undefined, id => { thumbUploadId = id; });
    }
    try {
      return await this.upload(input.original, 'original.png', input.original.length, { purpose: 'board', part: 'original' }, {
        boardId, pxW: input.pxW, pxH: input.pxH, source: input.source, thumbUploadId,
        ...(input.x !== undefined ? { x: input.x } : {}), ...(input.y !== undefined ? { y: input.y } : {}),
        ...(input.w !== undefined ? { w: input.w } : {}), ...(input.h !== undefined ? { h: input.h } : {}) });
    } catch (error) {
      if (thumbUploadId) void this.answer('DELETE', `/lair/upload/${thumbUploadId}`).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Resume the entire board video bundle as one file with purpose 'board' and part 'clip'.
   * Commit with boardId for host card creation and return the card. The caller handles deletion.
   */
  async uploadBoardClip(boardId: string, path: string, size: number): Promise<unknown> {
    if (!Number.isSafeInteger(size) || size < 1 || size > BOARD_CLIP_BUNDLE_MAX_BYTES) throw new Error(t('desktopRemote.guest.tooBig'));
    return this.upload(path, 'clip.bin', size, { purpose: 'board', part: 'clip' }, { boardId });
  }

  /**
   * Fetch host board images and video (GET /lair/board/<card ID>/<version>/<variant>) using board.ts validated URLs. Forward video range headers.
   * Use fetchFile's default 60-second socket idle timeout. Abort active requests on cancellation.
   */
  fetchBoardImage(path: string, range?: string | null, ifRange?: string, signal?: AbortSignal): Promise<IncomingMessage> {
    return this.send('GET', path, { ...(range ? { range } : {}), ...(ifRange ? { 'if-range': ifRange } : {}) }, undefined, undefined, signal);
  }

  /** Device-authenticated theme images, fonts, icons, scenes and videos. Forward video ranges and read cancellation. */
  fetchThemeFile(path: string, request: Request): Promise<IncomingMessage> {
    if (!this.themeHeaders) return Promise.reject(new RemoteCallError(t('desktopRemote.guest.disconnected'), 'disconnected'));
    const range = request.headers.get('range');
    return this.send(request.method === 'HEAD' ? 'HEAD' : 'GET', path, range ? { range } : {}, undefined, undefined, request.signal, this.themeHeaders);
  }

  /** A string source is a file path and a Buffer holds in-memory bytes. commit is the JSON request body for board originals. */
  async uploadTransfer(path: string, packageId: string, size: number, signal?: AbortSignal, onProgress?: (done: number, total: number) => void, themeTransfer?: boolean): Promise<void> {
    await this.upload(path, packageId, size, { purpose: 'transfer', packageId, ...(themeTransfer ? { themeTransfer } : {}) }, undefined, undefined, signal, onProgress);
  }

  private async upload(source: string | Buffer, name: string, size: number, kind: { sessionId: string } | { purpose: 'terminal' } | { purpose: 'board'; part: 'original' | 'thumb' | 'clip' } | { purpose: 'source'; projectId: string } | { purpose: 'transfer'; packageId: string; themeTransfer?: boolean },
    commit?: unknown, onStarted?: (uploadId: string) => void, signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<unknown> {
    const started = await this.answer('POST', '/lair/upload', { json: { ...kind, name, size } }, undefined, signal) as { uploadId: string; chunkSize?: number };
    const uploadId = started.uploadId;
    onStarted?.(uploadId);
    const chunk = Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Number(started.chunkSize) || 1024 * 1024));
    const file = typeof source === 'string' ? await openFile(source, 'r') : null;
    let offset = 0;
    let failures = 0;
    try {
      while (offset < size) {
        // On cancellation skip the next chunk and abort the upload via DELETE in catch below.
        if (signal?.aborted) throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled');
        const length = Math.min(chunk, size - offset);
        let bytes: Buffer;
        if (file) {
          bytes = Buffer.alloc(length);
          const { bytesRead } = await file.read(bytes, 0, length, offset);
          if (bytesRead !== length) throw new RemoteCallError(t('desktopRemote.guest.uploadChanged'), 'invalid-args');
        } else bytes = (source as Buffer).subarray(offset, offset + length);
        try {
          offset = (await this.answer('PUT', `/lair/upload/${uploadId}?offset=${offset}`, { raw: bytes }, 120000, signal) as { received: number }).received;
          failures = 0;
          onProgress?.(offset, size);
        } catch (error) {
          const received = (error as RemoteCallError).detail as { received?: unknown } | undefined;
          if (error instanceof RemoteCallError && error.code === 'conflict' && Number.isSafeInteger(received?.received)) { offset = received!.received as number; continue; }
          if (error instanceof RemoteCallError && error.code !== 'throttled') throw error;
          if (++failures > 6) throw new Error(t('desktopRemote.guest.uploadFlaky'));
          await delay(Math.min(30000, 1000 * 2 ** failures));
          const state = await this.answer('GET', `/lair/upload/${uploadId}`, undefined, undefined, signal).catch(() => null) as { received?: unknown } | null;
          if (Number.isSafeInteger(state?.received)) offset = state!.received as number;
        }
      }
    } catch (error) {
      void this.answer('DELETE', `/lair/upload/${uploadId}`).catch(() => undefined);
      throw error;
    } finally { await file?.close(); }
    for (let attempt = 1; ; attempt++) {
      try { return await this.answer('POST', `/lair/upload/${uploadId}/commit`, commit === undefined ? undefined : { json: commit }, 300000, signal); }
      catch (error) {
        if (error instanceof RemoteCallError || attempt > 5) throw error;
        await delay(Math.min(30000, 1000 * 2 ** attempt));
      }
    }
  }

  /** Send one 16kHz mono 16-bit little-endian PCM chunk and UTF-8 base64url hint to host dictation (POST /lair/dictation). */
  async dictate(pcm: unknown, prompt: unknown, onPartial?: (text: string) => void): Promise<SpeechResult> {
    const bytes = pcm instanceof ArrayBuffer ? Buffer.from(pcm) : ArrayBuffer.isView(pcm) ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) : null;
    if (!bytes || !bytes.length || bytes.length % 2 || bytes.length > SPEECH_MAX_PCM_BYTES) throw new Error(t('desktopRemote.guest.badAudio'));
    if (typeof prompt !== 'string' || prompt.length > 2000) throw new Error(t('desktopRemote.guest.badHint'));
    const prompted = { 'lair-prompt': Buffer.from(prompt, 'utf8').toString('base64url') };
    if (!onPartial) return await this.answer('POST', '/lair/dictation', { raw: bytes, headers: prompted }, 70000) as SpeechResult;
    // With Lair-Partial: 1 the host streams NDJSON. Older hosts ignore the header and return ordinary JSON.
    const response = await this.send('POST', '/lair/dictation', { ...prompted, 'lair-partial': '1', 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) }, bytes, 70000);
    if (!String(response.headers['content-type'] ?? '').includes('ndjson')) {
      const text = await readText(response, 1024 * 1024);
      let parsed: { ok?: boolean; result?: unknown; error?: { code?: string; message?: string; detail?: unknown; i18n?: unknown } };
      try { parsed = JSON.parse(text); } catch { throw new Error(t('desktopRemote.guest.unreadableBody', { status: response.statusCode ?? '' })); }
      if (parsed.ok) return parsed.result as SpeechResult;
      throw new RemoteCallError(parsed.error?.message ?? t('desktopRemote.guest.rejectedStatus', { status: response.statusCode ?? '' }), parsed.error?.code ?? 'rejected', parsed.error?.detail, parsed.error?.i18n);
    }
    const done: { final: SpeechResult | null } = { final: null };
    const readLine = (line: string): void => {
      if (!line.trim()) return;
      let item: { partial?: unknown; final?: unknown; text?: unknown; raw?: unknown; ms?: unknown; error?: { code?: string; message?: string; detail?: unknown; i18n?: unknown } };
      try { item = JSON.parse(line); } catch { return; }
      if (item.error) throw new RemoteCallError(item.error.message ?? t('desktopRemote.guest.rejected'), item.error.code ?? 'rejected', item.error.detail, item.error.i18n);
      if (item.final === true) done.final = { text: typeof item.text === 'string' ? item.text : '', ms: Number(item.ms) || 0, ...(typeof item.raw === 'string' ? { raw: item.raw } : {}) };
      else if (typeof item.partial === 'string') { try { onPartial(item.partial); } catch { /* UI callback failures must not interrupt dictation. */ } }
    };
    let buffered = '';
    let size = 0;
    try {
      // Stream as text to preserve multibyte characters such as Hangul across chunk boundaries.
      response.setEncoding('utf8');
      for await (const chunk of response) {
        size += Buffer.byteLength(chunk as string);
        if (size > 4 * 1024 * 1024) throw new Error(t('desktopRemote.guest.tooBig'));
        buffered += chunk as string;
        for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) { readLine(buffered.slice(0, end)); buffered = buffered.slice(end + 1); }
      }
      readLine(buffered);
    } catch (error) { response.destroy(); throw error; }
    if (!done.final) throw new Error(t('desktopRemote.guest.unreadableBody', { status: response.statusCode ?? '' }));
    return done.final;
  }

  /** Fetch host file bytes (GET /lair/file?t=target). Forward range requests unchanged. The host repeats checks on every request. */
  fetchFile(target: unknown, range: string | null, ifRange?: string, signal?: AbortSignal): Promise<IncomingMessage> {
    const encoded = Buffer.from(JSON.stringify(target)).toString('base64url');
    return this.send('GET', `/lair/file?t=${encoded}`, { ...(range ? { range } : {}), ...(ifRange ? { 'if-range': ifRange } : {}) }, undefined, undefined, signal);
  }

  /** Fetch files for canvas IDs assigned to this device (GET /lair/canvas/<id>/<path>). Preserve per-segment URL encoding. */
  fetchCanvas(canvasId: string, pathname: string, range: string | null): Promise<IncomingMessage> {
    return this.send('GET', `/lair/canvas/${canvasId}${pathname}`, range ? { range } : {});
  }

  /** Fetch a temporary file created for this device by the host (GET /lair/download/<id>). */
  fetchDownload(downloadId: string, range: string | null, ifRange?: string): Promise<IncomingMessage> {
    return this.send('GET', `/lair/download/${downloadId}`, { ...(range ? { range } : {}), ...(ifRange ? { 'if-range': ifRange } : {}) });
  }

  /**
   * Resume host downloads into guest files via range requests at the received offset. Stop if the host file changes (ETag).
   * Write to a same-directory temporary file and verify length before committing per target. create requires a free name and replace uses save-commit identity checks.
   * On failure delete only the new temporary file, preserving existing files.
   */
  async receiveTo(fetch: (range: string | null, ifRange?: string) => Promise<IncomingMessage>, destination: string, target: SaveTarget, signal?: AbortSignal, onProgress?: (done: number, total: number) => void, expected?: { bytes: number; max: number }): Promise<{ path: string; size: number; sha256: string }> {
    if (expected && (!Number.isSafeInteger(expected.bytes) || expected.bytes < 1 || expected.bytes > expected.max)) {
      throw Object.assign(new Error('invalid-transfer-size'), { code: expected.bytes > expected.max ? 'too-large' : 'invalid-args' });
    }
    const mismatch = () => new RemoteCallError(t('desktopRemote.guest.lengthMismatch'), 'invalid-args');
    const pending = await openPending(destination, target, 0o644);
    const handle = pending.handle;
    const hash = createHash('sha256');
    let received = 0;
    let total = -1;
    let tag: string | undefined;
    let failures = 0;
    const maxFailures = expected ? 2 : 6;
    try {
      for (;;) {
        if (signal?.aborted) throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled');
        let response: IncomingMessage;
        try { response = await fetch(received ? `bytes=${received}-` : null, tag); }
        catch (error) { if (signal?.aborted) throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled'); if (++failures > maxFailures) throw error; await delay(Math.min(30000, 1000 * 2 ** failures)); continue; }
        const status = response.statusCode ?? 0;
        if (status !== 200 && status !== 206) {
          const text = await readText(response, 64 * 1024).catch(() => '');
          let error: { code?: string; message?: string; i18n?: unknown } | undefined;
          try { error = (JSON.parse(text) as { error?: { code?: string; message?: string; i18n?: unknown } }).error; } catch { /* No body. */ }
          throw new RemoteCallError(error?.message ?? t('desktopRemote.guest.fileFailed', { status }), error?.code ?? 'rejected', undefined, error?.i18n);
        }
        const etag = typeof response.headers.etag === 'string' ? response.headers.etag : undefined;
        if (received && (status !== 206 || (tag ? etag !== tag : expected !== undefined))) { response.resume(); throw new RemoteCallError(t('desktopRemote.guest.fileChanged'), 'conflict'); }
        tag ??= etag;
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers['content-range'] ?? ''));
        const declared = status === 206 ? Number(expected ? range?.[3] : /\/(\d+)$/.exec(String(response.headers['content-range'] ?? ''))?.[1]) : Number(response.headers['content-length']);
        if (expected && (declared !== expected.bytes || (status === 206 &&
          (Number(range?.[1]) !== received || Number(range?.[2]) !== expected.bytes - 1)))) {
          response.destroy();
          throw mismatch();
        }
        if (total < 0) total = declared;
        let writing = false;
        try {
          for await (const chunk of response) {
            if (signal?.aborted) { response.destroy(); throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled'); }
            const bytes = chunk as Buffer;
            if (expected && received + bytes.length > expected.bytes) {
              response.destroy();
              throw mismatch();
            }
            writing = true;
            await handle.writeFile(bytes);
            writing = false;
            hash.update(bytes);
            received += bytes.length;
            onProgress?.(received, total > 0 ? total : 0);
          }
        } catch (error) {
          if (signal?.aborted) throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled');
          if (writing || (error instanceof RemoteCallError && (error.code === 'cancelled' || error.code === 'invalid-args'))) throw error;
          if (++failures > maxFailures) throw error;
          await delay(Math.min(30000, 1000 * 2 ** failures));
          continue;
        }
        if (!Number.isFinite(total) || received >= total) break;
        if (++failures > maxFailures) throw new Error(t('desktopRemote.guest.downloadFlaky'));
      }
      if (Number.isFinite(total) && total >= 0 && received !== total) throw new Error(t('desktopRemote.guest.lengthMismatch'));
      await commitPending(pending, received, target);
      return { path: destination, size: received, sha256: hash.digest('hex') };
    } finally { await abandonPending(pending); }
  }

  /** One terminal stream WebSocket per host. */
  terminalStream(hooks: TerminalStreamHooks): TerminalStream { return new TerminalStream(this.host, hooks); }

  /** Keep the remote screen WebSocket only while the UI displays it. */
  screenStream(hooks: ScreenStreamHooks): ScreenStream { return new ScreenStream(this.host, hooks); }

  /** Forward one channel call to the host. Assign request IDs to mutations. */
  call(channel: string, args: unknown[], options: { mutate: boolean; long?: boolean; /** Called immediately before sending, after the retry confirmation prompt. */ beforeSend?: () => void }): Promise<unknown> {
    // Reject host mutations locally with a localized reason until full access is confirmed.
    if (requestNeedsFull(channel, args, options.mutate) && !guestMayChange(this.stateValue)) {
      return Promise.reject(new RemoteCallError(guestBlockReason(this.stateValue), 'view-only'));
    }
    if (!options.mutate) { options.beforeSend?.(); return this.dispatch(channel, args, options); }
    const key = createHash('sha256').update(JSON.stringify([channel, args])).digest('hex');
    const at = this.unknownRecent.get(key);
    if (at === undefined || Date.now() - at > UNKNOWN_MEMORY_MS) { this.unknownRecent.delete(key); options.beforeSend?.(); return this.dispatch(channel, args, options, key); }
    // Ask before resending the same request after an unknown outcome.
    return (this.hooks.confirmRepeat?.(channel) ?? Promise.resolve(true)).then(ok => {
      if (!ok) throw new RemoteCallError(t('desktopRemote.guest.notRetried'), 'cancelled');
      this.unknownRecent.delete(key);
      options.beforeSend?.();
      return this.dispatch(channel, args, options, key);
    });
  }

  private dispatch(channel: string, args: unknown[], options: { mutate: boolean; long?: boolean }, key?: string): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      // Avoid reporting reconnection when retries are inactive due to revocation, version mismatch or connection failure.
      const phase = this.stateValue.phase;
      const text = phase === 'revoked' ? t('desktopRemote.guest.revoked')
        : phase === 'version-mismatch' ? t('desktopRemote.guest.versionMismatchState')
          : phase === 'failed' ? t('desktopRemote.guest.connectFailed') : t('desktopRemote.guest.reconnecting');
      return Promise.reject(new RemoteCallError(text, 'disconnected'));
    }
    // Recheck the same permission category immediately before sending because permissions may shrink during prompts.
    if (requestNeedsFull(channel, args, options.mutate) && !guestMayChange(this.stateValue)) {
      return Promise.reject(new RemoteCallError(guestBlockReason(this.stateValue), 'view-only'));
    }
    const id = randomUUID();
    const requestId = options.mutate ? randomUUID() : undefined;
    // Resolve as unknown after this long disconnected.
    // Match the initial wait to local requests that allow up to 30 minutes, such as skill description translation.
    const waitKind = channel === 'lair:request' ? String((args[0] as { kind?: unknown } | undefined)?.kind ?? '') : '';
    const firstWait = waitKind === 'skill-translate-run' ? 1_800_000 : options.long ? 300000 : 30000;
    const deadline = Date.now() + (firstWait > 300000 ? firstWait + 300000 : options.long ? 1_800_000 : 600_000);
    return new Promise((resolve, reject) => {
      const onTimer = (grace = false) => {
        const item = this.pending.get(id);
        if (!item) return;
        if (item.requestId) {
          if (this.socket?.readyState === WebSocket.OPEN) {
            // While connected check receipts and report unknown after another 60 seconds. Switch to the disconnected path below if disconnected meanwhile.
            if (grace) { this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('desktopRemote.guest.unknownLate')}` } }); return; }
            item.timer = setTimeout(() => onTimer(true), 60000);
            void this.resync();
          } else if (Date.now() >= deadline) {
            this.settle(item, { ok: false, error: { code: 'unknown', message: `LAIR_REMOTE_UNKNOWN:${t('desktopRemote.guest.unknownLong')}` } });
          } else {
            // Preserve pending results while disconnected. Check receipts on reconnection.
            item.timer = setTimeout(() => onTimer(), 15000);
          }
          return;
        }
        if (this.socket?.readyState === WebSocket.OPEN && this.receivedBytes - bytesMark >= READ_PROGRESS_BYTES && Date.now() < deadline) {
          if (this.receivedBytes - this.messageMark >= READ_PROGRESS_BYTES) {
            bytesMark = this.receivedBytes;
            graced = false;
            item.timer = setTimeout(() => onTimer(), READ_PROGRESS_RECHECK_MS);
            return;
          }
          if (!graced) {
            // Recheck once because delayed compressed message boundaries can cause temporary undercounts.
            graced = true;
            item.timer = setTimeout(() => onTimer(), READ_PROGRESS_GRACE_MS);
            return;
          }
        }
        this.settle(item, { ok: false, error: { code: 'timeout', message: t('desktopRemote.guest.slow') } });
      };
      let bytesMark = this.receivedBytes;
      let graced = false;
      const timer = setTimeout(() => onTimer(), firstWait);
      const first = channel === 'lair:request' ? args[0] as { kind?: unknown; noFolder?: unknown; projectPath?: unknown } | undefined : undefined;
      const noFolderNew = first?.kind === 'create-session' && first.noFolder === true && first.projectPath === undefined;
      this.pending.set(id, { id, channel, requestId, key, sentAt: Date.now(), ...(noFolderNew ? { noFolderNew: true as const } : {}), resolve, reject, timer });
      // Omit projectId from new conversations when the host lacks conversation membership support.
      socket.send(JSON.stringify({ t: 'call', id, channel, args: withoutSessionProject(channel, args, this.stateValue.hostFeatures ?? []), ...(requestId ? { requestId } : {}) }));
    });
  }
}

export interface TerminalStreamHooks {
  onMessage(message: Record<string, unknown>): void;
  /** Initial connection or reconnection. Resynchronize previously connected terminals with a snapshot. */
  onOpen(): void;
  log(line: string): void;
}

/**
 * Open /lair/terminal WebSocket on UI demand. Reconnect with increasing delays from 1 to 15 seconds.
 * Drop input during disconnection to prevent replaying uncertain keystrokes. Resynchronize output from a snapshot after reconnect.
 */
export class TerminalStream {
  private socket: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private timer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;

  constructor(private readonly host: GuestHost, private readonly hooks: TerminalStreamHooks) {}

  start(): void { this.stopped = false; this.connect(); }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.socket?.close(1000, 'bye');
    this.socket = null;
  }

  /** Send while connected, otherwise discard and return false. */
  send(message: unknown): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    const route = guestSocketRoute(this.host.address, '/lair/terminal');
    if (!route) { this.hooks.log('터미널 흐름 · 연결한 컴퓨터 주소가 맞지 않아'); return; }
    const { url, override } = route;
    let key: string;
    try { key = open(this.host.key); } catch { this.hooks.log('터미널 흐름 · 기기 열쇠를 읽지 못했어'); return; }
    const socket = new WebSocket(url, {
      headers: { ...keyHeaders(key, this.host), 'lair-remote-version': String(REMOTE_VERSION) },
      handshakeTimeout: 20000, maxPayload: 64 * 1024 * 1024, followRedirects: false, perMessageDeflate: true,
      ...(override ? { createConnection: () => tls.connect({ host: override.host, port: override.port, servername: url.hostname, ALPNProtocols: ['http/1.1'] }) } : {}),
    });
    this.socket = socket;
    socket.on('unexpected-response', (_request, response) => {
      let refused: { code: string; message: string } | undefined;
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        let lair = false;
        try {
          const error = (JSON.parse(data) as { error?: { code?: string; message?: string } }).error;
          if (error?.code) { refused = { code: error.code, message: error.message ?? '' }; lair = true; }
        } catch { /* Response outside the remote door protocol. */ }
        if (accessBlocked(this.host.address, status, response.headers, lair)) {
          this.stopped = true;
          this.hooks.log(`터미널 흐름 · ${accessBlockedText()}`);
        } else if (!refused) {
          refused = { code: `http-${status}`, message: t('desktopRemote.guest.termRefused', { status }) };
        }
        if (!this.stopped) {
          if (['device-revoked', 'not-registered'].includes(refused!.code)) {
            this.stopped = true;
            this.hooks.log(`터미널 흐름 · ${refused!.message || refused!.code}`);
          } else if (!lair && !transientHttpStatus(status)) {
            this.stopped = true;
            this.hooks.log(`터미널 흐름 · ${refused!.message}`);
          } else {
            this.hooks.log(`터미널 흐름 · 호스트가 연결을 받지 않았어(${status})`);
          }
        }
        socket.terminate();
      });
    });
    socket.on('open', () => {
      this.backoff = 1000;
      this.lastMessageAt = Date.now();
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Cloudflare closes connections idle for 100 seconds. Reconnect after 60 seconds without incoming traffic.
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastMessageAt > 60000) { socket.terminate(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
      }, 25000);
      this.hooks.onOpen();
    });
    socket.on('message', data => {
      this.lastMessageAt = Date.now();
      let message: Record<string, unknown>;
      try { message = JSON.parse(data.toString()) as Record<string, unknown>; } catch { return; }
      if (message && typeof message === 'object' && message.t !== 'pong') this.hooks.onMessage(message);
    });
    socket.on('close', (code, reasonBuffer) => {
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (this.socket === socket) this.socket = null;
      const reason = reasonBuffer.toString();
      if (this.stopped) return;
      if (code === 4001 && reason === 'registry-reset') {
        this.stopped = true;
        this.hooks.log('터미널 흐름 · 호스트 등록부가 새로 만들어져 다시 등록해야 해.');
        return;
      }
      if (code === 4001 && (reason === 'revoked' || reason === 'rekeyed')) {
        this.stopped = true;
        this.hooks.log(`터미널 흐름 · ${reason === 'revoked' ? '이 기기는 해제됐어.' : '기기 열쇠가 바뀌었어. 다시 등록해 줘.'}`);
        return;
      }
      if (code === 4005 && reason === 'permission') {
        this.backoff = 1000;
        this.timer = setTimeout(() => { this.timer = null; this.connect(); }, this.backoff);
        return;
      }
      this.timer = setTimeout(() => { this.timer = null; this.connect(); }, this.backoff);
      this.backoff = Math.min(this.backoff * 2, 15000);
    });
    socket.on('error', error => { this.hooks.log(`터미널 흐름 오류 · ${error.message}`); });
  }
}

export interface ScreenStreamHooks {
  /** Text message. bytes is the raw received size matching the remote door count. */
  onJson(message: Record<string, unknown>, bytes: number): void;
  onBinary(data: Buffer): void;
  onOpen(): void;
  /** Disconnected. again enables automatic reconnection and refused supplies the door's refusal reason. */
  onClosed(info: { code: number; reason: string; again: boolean; refused?: { code: string; message: string } }): void;
  log(line: string): void;
}

/** Stop retries on revocation (4001), takeover (4002), host termination or screen disablement (4004) and permission changes (4005). Retry cleanup timeout (4003) immediately. */
const SCREEN_FINAL = new Set<number>([SCREEN_CLOSE.revoked, SCREEN_CLOSE.taken, SCREEN_CLOSE.ended, SCREEN_CLOSE.permission]);

/**
 * Forward /lair/screen WebSocket chunks directly to the UI without buffering. Skip WebSocket compression for already compressed video.
 * Reconnect with increasing delays from 1 to 15 seconds. Start each new session with a zero count.
 */
export class ScreenStream {
  private socket: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private timer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;

  constructor(private readonly host: GuestHost, private readonly hooks: ScreenStreamHooks) {}

  start(): void { this.stopped = false; this.connect(); }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    this.socket?.close(1000, 'bye');
    this.socket = null;
  }

  /** Discard the current connection and reconnect on reclaim or retry. */
  restart(): void {
    this.stop();
    this.backoff = 1000;
    this.start();
  }

  send(message: unknown): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    const route = guestSocketRoute(this.host.address, '/lair/screen');
    if (!route) { this.hooks.onClosed({ code: 0, reason: 'address', again: false, refused: { code: 'address', message: t('desktopRemote.guest.badAddress') } }); return; }
    const { url, override } = route;
    let key: string;
    try { key = open(this.host.key); } catch { this.hooks.onClosed({ code: 0, reason: 'key', again: false, refused: { code: 'key', message: t('desktopRemote.guest.keyUnreadable') } }); return; }
    const socket = new WebSocket(url, {
      headers: { ...keyHeaders(key, this.host), 'lair-remote-version': String(REMOTE_VERSION) },
      handshakeTimeout: 20000, maxPayload: 32 * 1024 * 1024, followRedirects: false, perMessageDeflate: false,
      ...(override ? { createConnection: () => tls.connect({ host: override.host, port: override.port, servername: url.hostname, ALPNProtocols: ['http/1.1'] }) } : {}),
    });
    this.socket = socket;
    let refused: { code: string; message: string } | undefined;
    socket.on('unexpected-response', (_request, response) => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        const status = response.statusCode ?? 0;
        let lair = false;
        try { const error = (JSON.parse(data) as { error?: { code?: string; message?: string } }).error; if (error?.code) { refused = { code: error.code, message: error.message ?? '' }; lair = true; } } catch { /* Response outside the remote door protocol. */ }
        if (accessBlocked(this.host.address, status, response.headers, lair)) {
          this.stopped = true;
          refused = { code: 'access-blocked', message: accessBlockedText() };
        } else if (!refused) {
          refused = { code: `http-${status}`, message: status === 404 ? t('desktopRemote.guest.screenUnsupported') : t('desktopRemote.guest.screenRefused', { status }) };
        }
        const httpCode = refused!.code.startsWith('http-') ? Number(refused!.code.slice(5)) : 0;
        if (['screen-off', 'view-only', 'device-revoked', 'not-registered', 'version-mismatch', 'http-404', 'access-blocked'].includes(refused!.code)
          || (!lair && refused!.code.startsWith('http-') && !transientHttpStatus(httpCode))) this.stopped = true;
        socket.terminate();
      });
    });
    socket.on('open', () => {
      this.backoff = 1000;
      this.lastMessageAt = Date.now();
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Static screens send no chunks. Reconnect after 60 seconds of silence before Cloudflare's 100-second cutoff.
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastMessageAt > 60000) { socket.terminate(); return; }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'ping' }));
      }, 20000);
      this.hooks.onOpen();
    });
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      this.lastMessageAt = Date.now();
      if (isBinary) { this.hooks.onBinary(data); return; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(data.toString()) as Record<string, unknown>; } catch { return; }
      if (!message || typeof message !== 'object' || message.t === 'pong') return;
      // Echo round-trip probes immediately with the same id, bypassing decoding and rendering.
      if (message.t === 'rtt') {
        const id = message.id;
        if (typeof id === 'number' && Number.isInteger(id) && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'rtt', id }));
        return;
      }
      if (message.t === 'kicked') this.stopped = true;
      this.hooks.onJson(message, data.length);
    });
    socket.on('close', (code, reasonBuffer) => {
      // Connection discarded by stop or reclaim.
      if (this.socket !== socket) return;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      this.socket = null;
      if (SCREEN_FINAL.has(code)) this.stopped = true;
      if (code === SCREEN_CLOSE.revoked && reasonBuffer.toString() === 'registry-reset') {
        this.stopped = true;
      }
      const again = !this.stopped;
      this.hooks.onClosed({ code, reason: reasonBuffer.toString(), again, ...(refused ? { refused } : {}) });
      if (!again) return;
      const delay = code === SCREEN_CLOSE.stale ? 0 : this.backoff;
      this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
      if (code !== SCREEN_CLOSE.stale) this.backoff = Math.min(this.backoff * 2, 15000);
    });
    socket.on('error', error => { this.hooks.log(`원격 화면 흐름 오류 · ${error.message}`); });
  }
}
