/**
 * Browser registration and cookie authentication.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import { accessPasswordHash, sameAccessHash } from './access-password';
import { readTailscaleOwner } from './tailscale-cli';
import { deviceView, hashWebCredential, newDeviceKey, normalizeCode, sameHash, sha256, type DeviceRecord, type Registry, type RegistryStore, type ReissueRecord } from './registry';
import type { TunnelIdentity } from './identity';
import { t, wire, wireOf, type WireText } from '../shared/i18n/wire';
import {
  REMOTE_MIN_VERSION, REMOTE_VERSION, WEB_CONTRACT, WEB_CSRF_HEADER, WEB_DEVICE_COOKIE, WEB_DEVICE_COOKIE_DEV, WEB_PREP_COOKIE, WEB_PREP_COOKIE_DEV, WEB_PREP_COOKIE_SSH, WEB_DEVICE_COOKIE_SSH, WEB_PROTOCOL_HEADER,
  resolveWebBindings, shortHostId, sshHttpMode, webCanvasOrigin, webOriginIdOf, type RegistryAuthContext, type RemoteSettings,
  type Tunnel, type WebBinding, type WebCredentialMode,
} from './shared';
import { CONTRACT_ACCEPTS } from './phone-contract';

const PREP_MS = 5 * 60_000;
const REISSUE_MS = 5 * 60_000;
const REMEMBERED_MS = 30 * 24 * 3_600_000;
const PUBLIC_MS = 12 * 3_600_000;
const PREP_MAX = 256;
const CSRF_MAX = 512;
const REGISTER_SERIAL = new Map<string, Promise<unknown>>();
/** Keep each delay below the setTimeout limit (2^31-1 ms, about 24.8 days). Preserve expiry and reschedule the remainder on wake. */
const TIMER_CAP_MS = 24 * 3_600_000;
/** Keep up to 200 provider login tickets in memory for 10 minutes. */

export class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: unknown) { super(message); }
}

interface PrepState {
  csrf: string;
  origin: string;
  hostId: string;
  doorInstanceId: string;
  expiresAt: number;
}

interface ChangeCsrf {
  token: string;
  deviceId: string;
  keyHash: string;
  registryEpoch: number;
  expiresAt: number;
}


interface UploadMutation {
  uploadId: string;
  deviceId: string;
  keyHash: string;
  registryEpoch: number;
  expiresAt: number;
}

interface WebClient { socket: WebSocket; device: DeviceRecord; authCtx: RegistryAuthContext; tunnel: Tunnel; regEpoch: number }

export interface WebAuthDeps {
  refuse(status: number, code: string, message: string, detail?: unknown): Refusal;
  /** Add an i18n wire key to the rejection while retaining its message. */
  refuseWire(status: number, code: string, i18n: WireText, message: string, detail?: unknown): Refusal;
  needRegistry(): Registry;
  refuseIfRegistryReset(): void;
  getRegistryEpoch(): number;
  getDoorInstanceId(): string;
  getSettings(): RemoteSettings;
  getStore(): RegistryStore | null;
  getAppVersion(): string;
  getAppBuild(): string;
  getHostOs(): string;
  getPackaged(): boolean;
  identify(tunnel: Tunnel, request: IncomingMessage): TunnelIdentity;
  confirmCodeAccount(who: TunnelIdentity, name: string, response: ServerResponse): Promise<void>;
  getAccess(): { generation: number; hash: string | null };
  countWrong(source: string): void;
  getWrong(source: string): { nextAt: number } | undefined;
  deleteWrong(source: string): void;
  getPairing(): { code: string; expiresAt: number; attempts: number; used: boolean } | null;
  setPairingUsed(): void;
  incrementPairingAttempts(): number;
  decide(registry: Registry, requestId: string, hash: string): { kind: 'new' } | { kind: 'reissue'; record: ReissueRecord } | { kind: 'refuse'; error: Refusal };
  pruneReissue(registry: Registry): void;
  spend(registry: Registry, records: ReissueRecord[]): void;
  disconnectDevice(deviceId: string, reason: 'revoked' | 'rekeyed' | 'permission'): void;
  pushStatus(): void;
  notifyHost(text: string): void;
  touch(deviceId: string, tunnel: Tunnel): void;
  publishAuth(devices?: DeviceRecord[]): Promise<void>;
  ensureAuthAcked(): Promise<void>;
  readBody(request: IncomingMessage, max?: number): Promise<unknown>;
  reply(response: ServerResponse, status: number, body: unknown): void;
  webClients(): Set<WebClient>;
  runtimeFeatures(): string[];
}

const POLLUTED_HEADERS = ['host', 'origin', 'cookie', 'lair-device-key', 'lair-remote-version', WEB_CSRF_HEADER, WEB_PROTOCOL_HEADER, 'sec-websocket-protocol'];

function headerPresent(request: IncomingMessage, name: string): boolean {
  const key = name.toLowerCase();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i].toLowerCase() === key) return true;
  }
  return false;
}

function rejectMalformedHeader(request: IncomingMessage, name: string, refuseWire: WebAuthDeps['refuseWire']): void {
  if (headerPresent(request, name) && headerOne(request, name) === null) {
    throw refuseWire(400, 'invalid-headers', wire('wireDoor.web.badSecurityHeader'), '잘못된 보안 머리글이 있어.');
  }
}

function rejectMalformedSecurityHeaders(request: IncomingMessage, refuseWire: WebAuthDeps['refuseWire']): void {
  rejectPollutedHeaders(request, refuseWire);
  for (const name of POLLUTED_HEADERS) rejectMalformedHeader(request, name, refuseWire);
}

function rejectPollutedHeaders(request: IncomingMessage, refuseWire: WebAuthDeps['refuseWire']): void {
  for (const name of POLLUTED_HEADERS) {
    const key = name.toLowerCase();
    let count = 0;
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      if (request.rawHeaders[i].toLowerCase() === key) count++;
    }
    if (count > 1) throw refuseWire(400, 'invalid-headers', wire('wireDoor.web.dupSecurityHeader'), '중복된 보안 머리글이 있어.');
  }
}

function headerOne(request: IncomingMessage, name: string): string | null {
  const key = name.toLowerCase();
  let value: string | undefined;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i].toLowerCase() !== key) continue;
    if (value !== undefined) return null;
    value = request.rawHeaders[i + 1];
  }
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(',')) return null;
  return trimmed;
}

function websocketProtocols(request: IncomingMessage): string[] | null {
  const key = 'sec-websocket-protocol';
  let raw: string | undefined;
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i].toLowerCase() !== key) continue;
    count++;
    raw = request.rawHeaders[i + 1];
  }
  if (count === 0) return [];
  if (count > 1) return null;
  return raw!.split(',').map(item => item.trim()).filter(Boolean);
}

function parseCookies(request: IncomingMessage): Map<string, string> | null {
  const raw = request.headers.cookie;
  if (!raw) return new Map();
  const out = new Map<string, string>();
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) return null;
    const key = part.slice(0, idx).trim();
    if (!key || out.has(key)) return null;
    const encoded = part.slice(idx + 1).trim();
    try { out.set(key, decodeURIComponent(encoded)); } catch { return null; }
  }
  return out;
}

type CookiePolicy = { device: string; prep: string; secure: boolean };

/**
 * Only development HTTP loopback origins in unpackaged builds use the unprefixed development cookie without Secure.
 * SSH tunnel bindings use a distinct cookie without __Host- or Secure even in packaged builds.
 * Otherwise use the production name and Secure. Require validated bindings and do no fallback lookup.
 */
function cookiePolicy(binding: Pick<WebBinding, 'development' | 'ssh'>, packaged: boolean): CookiePolicy {
  if (binding.ssh === true) return { device: WEB_DEVICE_COOKIE_SSH, prep: WEB_PREP_COOKIE_SSH, secure: false };
  if (!packaged && binding.development === true) return { device: WEB_DEVICE_COOKIE_DEV, prep: WEB_PREP_COOKIE_DEV, secure: false };
  return { device: WEB_DEVICE_COOKIE, prep: WEB_PREP_COOKIE, secure: true };
}

function setCookie(response: ServerResponse, name: string, value: string, opts: { maxAge?: number; session?: boolean; clear?: boolean }, secure: boolean): void {
  const parts = [`${name}=${opts.clear ? '' : encodeURIComponent(value)}`, 'Path=/', 'HttpOnly'];
  if (secure) parts.push('Secure');
  parts.push('SameSite=Lax');
  if (opts.clear) parts.push('Max-Age=0');
  else if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  const existing = response.getHeader('set-cookie');
  const next = Array.isArray(existing) ? [...existing, parts.join('; ')] : existing ? [String(existing), parts.join('; ')] : [parts.join('; ')];
  response.setHeader('set-cookie', next);
}

function clearCookie(response: ServerResponse, name: string, secure: boolean): void {
  setCookie(response, name, '', { clear: true }, secure);
}

function expiryFor(mode: WebCredentialMode, now = Date.now()): string {
  const ms = mode === 'public' ? PUBLIC_MS : REMEMBERED_MS;
  return new Date(now + ms).toISOString();
}

function webExpired(device: DeviceRecord, now = Date.now()): boolean {
  if (!device.webCredential) return true;
  return Date.parse(device.webCredential.expiresAt) <= now;
}

export function createWebAuth(deps: WebAuthDeps) {
  const prepByToken = new Map<string, PrepState>();
  const changeCsrf = new Map<string, ChangeCsrf>();
  const uploadMutations = new Map<string, UploadMutation>();
  const expiryTimers = new Map<string, NodeJS.Timeout>();

  function bindings(): WebBinding[] {
    const settings = deps.getSettings();
    const normalized = resolveWebBindings(settings.web?.bindings, settings.addresses, settings.tailscale.port, settings.cloudflare.port, deps.getPackaged(), sshHttpMode(settings));
    return normalized.ok ? normalized.bindings : [];
  }


  function resolveHostBinding(tunnel: Tunnel, request: IncomingMessage): WebBinding {
    const host = headerOne(request, 'host')?.toLowerCase() ?? '';
    if (!host) throw deps.refuseWire(400, 'origin-mismatch', wire('wireDoor.web.hostMissing'), 'Host가 없어.');
    const list = bindings().filter(item => item.tunnel === tunnel);
    if (!list.length) throw deps.refuseWire(503, 'web-unconfigured', wire('wireDoor.web.originUnset'), '브라우저 출처가 아직 설정되지 않았어.');
    const binding = list.find(item => item.upstreamHost === host);
    if (!binding) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.hostMismatch'), '저장한 Host와 맞지 않아.');
    return binding;
  }

  /**
   * Rebuild the dedicated canvas origin map only when the settings object changes to avoid normalizing bindings on every request.
   * Exclude workspace Hosts. List all workspace origins sharing a canvas origin in parents.
   */
  let canvasMemo: { settings: RemoteSettings; probe: string; byHost: Map<string, { origin: string; parents: string[] }>; byChannel: Map<string, string> } | null = null;
  function canvasRoutes(): NonNullable<typeof canvasMemo> {
    const settings = deps.getSettings();
    if (canvasMemo?.settings === settings) return canvasMemo;
    const list = bindings();
    const workHosts = new Set(list.map(item => `${item.tunnel} ${item.upstreamHost}`));
    const byHost = new Map<string, { origin: string; parents: string[] }>();
    const byChannel = new Map<string, string>();
    for (const item of list) {
      const origin = webCanvasOrigin(item);
      if (!origin) continue;
      const key = `${item.tunnel} ${new URL(origin).host}`;
      if (workHosts.has(key)) continue;
      const entry = byHost.get(key) ?? { origin, parents: [] };
      entry.parents.push(item.channelOrigin);
      byHost.set(key, entry);
      byChannel.set(`${item.tunnel} ${item.channelOrigin}`, origin);
    }
    canvasMemo = { settings, probe: sha256(JSON.stringify(['lair-canvas-probe', settings.hostId])).slice(0, 24), byHost, byChannel };
    return canvasMemo;
  }

  /** Return the dedicated canvas origin and its workspace origins for this Host. Workspace Hosts take precedence on overlap. */
  function canvasHostOf(tunnel: Tunnel, request: IncomingMessage): { origin: string; parents: string[] } | null {
    const host = headerOne(request, 'host')?.toLowerCase() ?? '';
    return host ? canvasRoutes().byHost.get(`${tunnel} ${host}`) ?? null : null;
  }

  /** Dedicated canvas origin for this workspace binding, or null for an isolated canvas. */
  function canvasOriginOf(binding: WebBinding): string | null {
    return canvasRoutes().byChannel.get(`${binding.tunnel} ${binding.channelOrigin}`) ?? null;
  }

  /**
   * The web client probes the dedicated canvas origin for this gateway identifier. Derive it from the host ID so tabs
   * reconnecting with old session values can match it across restarts. It is public and grants no access.
   */
  function canvasProbe(): string {
    return canvasRoutes().probe;
  }

  function verifyWebPublicRead(tunnel: Tunnel, request: IncomingMessage): { binding: WebBinding; origin: string } {
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    const originHeader = headerOne(request, 'origin');
    if (originHeader !== null) {
      if (originHeader !== binding.channelOrigin) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originMismatch'), 'Origin이 저장한 출처와 맞지 않아.');
      return { binding, origin: binding.channelOrigin };
    }
    const site = headerOne(request, 'sec-fetch-site');
    const dest = headerOne(request, 'sec-fetch-dest');
    if (site === 'same-origin') return { binding, origin: binding.channelOrigin };
    // Links from a dashboard on the same registrable domain or another tailnet machine can be same-site. Document navigation carries the same risk as cross-site.
    if ((site === 'none' || site === 'cross-site' || site === 'same-site') && dest === 'document') return { binding, origin: binding.channelOrigin };
    throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.fetchSiteMismatch'), '브라우저 표지가 맞지 않아.');
  }

  function verifyWebApiRead(tunnel: Tunnel, request: IncomingMessage): { binding: WebBinding; origin: string } {
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    const originHeader = headerOne(request, 'origin');
    if (originHeader !== null) {
      if (originHeader === 'null' || originHeader !== binding.channelOrigin) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originMismatch'), 'Origin이 저장한 출처와 맞지 않아.');
      return { binding, origin: binding.channelOrigin };
    }
    const proto = headerOne(request, WEB_PROTOCOL_HEADER);
    const site = headerOne(request, 'sec-fetch-site');
    if (proto === WEB_CONTRACT && site === 'same-origin') return { binding, origin: binding.channelOrigin };
    throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.fetchSiteMismatch'), '브라우저 표지가 맞지 않아.');
  }

  function requireMutationOrigin(request: IncomingMessage, binding: WebBinding): string {
    const origin = headerOne(request, 'origin');
    if (origin === null || origin === 'null') throw deps.refuseWire(403, 'origin-required', wire('wireDoor.web.originRequired'), 'Origin이 필요해.');
    if (origin !== binding.channelOrigin) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originMismatch'), 'Origin이 저장한 출처와 맞지 않아.');
    return origin;
  }

  function requireMutationCsrf(request: IncomingMessage, device: DeviceRecord, ctx: RegistryAuthContext): void {
    const csrf = headerOne(request, WEB_CSRF_HEADER);
    const entry = csrf ? changeCsrf.get(csrf) : undefined;
    if (!entry || entry.deviceId !== device.id || entry.keyHash !== ctx.keyHash || entry.registryEpoch !== ctx.registryEpoch || entry.expiresAt <= Date.now()) {
      throw deps.refuseWire(403, 'csrf-invalid', wire('wireDoor.web.csrfInvalid'), '변경 보호값이 맞지 않아.');
    }
    changeCsrf.delete(csrf!);
  }

  function bindUploadMutation(uploadId: string, deviceId: string, keyHash: string, registryEpoch: number, expiresAt: number): void {
    uploadMutations.set(uploadId, { uploadId, deviceId, keyHash, registryEpoch, expiresAt });
    while (uploadMutations.size > 512) {
      const first = uploadMutations.keys().next().value;
      if (first === undefined) break;
      uploadMutations.delete(first);
    }
  }

  function clearUploadMutation(uploadId: string): void {
    uploadMutations.delete(uploadId);
  }

  /** POST /lair/web/upload binds uploadId, device and registry epoch. CSRF protection still applies. */
  function verifyUploadBinding(uploadId: string, device: DeviceRecord, ctx: RegistryAuthContext): void {
    const entry = uploadMutations.get(uploadId);
    if (!entry || entry.deviceId !== device.id || entry.keyHash !== ctx.keyHash || entry.registryEpoch !== ctx.registryEpoch || entry.expiresAt <= Date.now()) {
      throw deps.refuseWire(403, 'csrf-invalid', wire('wireDoor.web.csrfInvalid'), '변경 보호값이 맞지 않아.');
    }
  }

  function verifyUploadMutation(request: IncomingMessage, uploadId: string, device: DeviceRecord, ctx: RegistryAuthContext, binding: WebBinding): void {
    requireMutationOrigin(request, binding);
    verifyUploadBinding(uploadId, device, ctx);
  }

  /** Require exact Origin, cookie, one-time mutation token and registry epoch for POST, regular PUT, DELETE and logout. */
  function verifyWebMutation(tunnel: Tunnel, request: IncomingMessage): { device: DeviceRecord; ctx: RegistryAuthContext; binding: WebBinding } {
    deps.refuseIfRegistryReset();
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    requireMutationOrigin(request, binding);
    const auth = authenticateCookie(tunnel, request, true);
    requireMutationCsrf(request, auth.device, auth.ctx);
    return auth;
  }

  /** For media GETs without custom headers (img/video/audio), check only same-origin Fetch Metadata and cookies. */
  function verifyWebMediaRead(tunnel: Tunnel, request: IncomingMessage, allowFont = false): { binding: WebBinding } {
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    const policy = cookiePolicy(binding, deps.getPackaged());
    const originHeader = headerOne(request, 'origin');
    if (originHeader !== null) {
      if (originHeader === 'null' || originHeader !== binding.channelOrigin) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originMismatch'), 'Origin이 저장한 출처와 맞지 않아.');
      return { binding };
    }
    const site = headerOne(request, 'sec-fetch-site');
    const dest = headerOne(request, 'sec-fetch-dest');
    if (site !== 'same-origin') throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.fetchSiteMismatch'), '브라우저 표지가 맞지 않아.');
    if (dest !== 'image' && dest !== 'video' && dest !== 'audio' && dest !== 'empty' && !(allowFont && dest === 'font')) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.fetchSiteMismatch'), '브라우저 표지가 맞지 않아.');
    const secret = cookieSecret(request, policy);
    if (!secret) throw deps.refuseWire(401, 'no-cookie', wire('wireDoor.web.noCookie'), '브라우저 자격 쿠키가 없어.');
    return { binding };
  }

  function rejectLegacyBrowser(request: IncomingMessage): void {
    rejectMalformedSecurityHeaders(request, deps.refuseWire);
    if (headerOne(request, 'origin') !== null) throw deps.refuseWire(403, 'web-only', wire('wireDoor.web.webPathOnly'), '브라우저는 /lair/web 경로만 써.');
    const site = headerOne(request, 'sec-fetch-site');
    if (site !== null && site !== 'none') throw deps.refuseWire(403, 'web-only', wire('wireDoor.web.webPathOnly'), '브라우저는 /lair/web 경로만 써.');
    if (headerPresent(request, 'cookie')) {
      const cookies = parseCookies(request);
      if (!cookies) throw deps.refuseWire(400, 'invalid-cookie', wire('wireDoor.web.cookieMalformed'), '쿠키 형식이 올바르지 않아.');
      throw deps.refuseWire(403, 'web-only', wire('wireDoor.web.cookieWebPathOnly'), '브라우저 쿠키 인증은 /lair/web 경로만 써.');
    }
  }

  function rejectMixedAuth(request: IncomingMessage): void {
    rejectMalformedSecurityHeaders(request, deps.refuseWire);
    if (headerOne(request, 'lair-device-key') !== null) throw deps.refuseWire(403, 'mixed-auth', wire('wireDoor.web.mixedDeviceKey'), '브라우저 쿠키와 기기 열쇠를 함께 쓸 수 없어.');
    if (headerOne(request, 'lair-remote-version') !== null) throw deps.refuseWire(403, 'mixed-auth', wire('wireDoor.web.mixedAppHeader'), '브라우저 쿠키와 앱 머리글을 함께 쓸 수 없어.');
  }

  function prunePrep(now = Date.now()): void {
    for (const [token, item] of prepByToken) if (item.expiresAt <= now) prepByToken.delete(token);
    while (prepByToken.size > PREP_MAX) {
      const first = prepByToken.keys().next().value;
      if (first === undefined) break;
      prepByToken.delete(first);
    }
  }

  function webRegistrationHash(mode: WebCredentialMode, origin: string, branch: string, payload: unknown): string {
    return sha256(JSON.stringify([WEB_CONTRACT, deps.getSettings().hostId, origin, mode, branch, payload]));
  }

  function clearExpiryTimer(deviceId: string): void {
    const timer = expiryTimers.get(deviceId);
    if (timer) { clearTimeout(timer); expiryTimers.delete(deviceId); }
  }

  function scheduleExpiry(deviceId: string, expiresAt: string): void {
    clearExpiryTimer(deviceId);
    const run = () => {
      const delay = Date.parse(expiresAt) - Date.now();
      if (!Number.isFinite(delay) || delay <= 0) { void expireDevice(deviceId, expiresAt); return; }
      const step = Math.min(delay, TIMER_CAP_MS);
      const timer = setTimeout(() => {
        expiryTimers.delete(deviceId);
        // Skip rescheduling devices revoked in the meantime.
        try {
          const target = deps.needRegistry().devices.find(item => item.id === deviceId);
          if (!target || target.revokedAt) return;
        } catch { /* Fall back to expiry alone if the registry is unreadable. */ }
        const remain = Date.parse(expiresAt) - Date.now();
        if (remain <= 0) void expireDevice(deviceId, expiresAt);
        else scheduleExpiry(deviceId, expiresAt);
      }, step);
      timer.unref();
      expiryTimers.set(deviceId, timer);
    };
    run();
  }

  async function expireDevice(deviceId: string, expectedExpiresAt: string): Promise<void> {
    if (Date.parse(expectedExpiresAt) > Date.now()) return;
    const store = deps.getStore();
    if (!store) return;
    await store.run(current => {
      const device = current.devices.find(item => item.id === deviceId && !item.revokedAt);
      if (!device?.webCredential) return { next: null, value: null };
      if (device.webCredential.expiresAt !== expectedExpiresAt) return { next: null, value: null };
      if (Date.parse(device.webCredential.expiresAt) > Date.now()) return { next: null, value: null };
      device.revokedAt = new Date().toISOString();
      return { next: current, value: null };
    }).catch(() => undefined);
    clearExpiryTimer(deviceId);
    deps.disconnectDevice(deviceId, 'revoked');
    await deps.publishAuth();
  }

  function cookieSecret(request: IncomingMessage, policy: CookiePolicy): string | null {
    const cookies = parseCookies(request);
    if (!cookies) throw deps.refuseWire(400, 'invalid-cookie', wire('wireDoor.web.cookieMalformed'), '쿠키 형식이 올바르지 않아.');
    const value = cookies.get(policy.device);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  }

  function findWebDevice(registry: Registry, secret: string): DeviceRecord {
    const hash = hashWebCredential(secret);
    const device = registry.devices.find(item => item.webCredential && sameHash(item.keyHash, hash));
    if (!device) throw deps.refuseWire(401, 'not-registered', wire('wireDoor.web.browserCredentialMissing'), '브라우저 자격이 없어. 다시 등록해 줘.');
    if (!device.webCredential) throw deps.refuseWire(401, 'not-registered', wire('wireDoor.web.browserCredentialMissing'), '브라우저 자격이 없어. 다시 등록해 줘.');
    if (device.revokedAt) throw deps.refuseWire(401, 'device-revoked', wire('wireDoor.web.browserRevoked'), '이 브라우저는 해제됐어.');
    if (webExpired(device)) throw deps.refuseWire(401, 'device-expired', wire('wireDoor.web.browserCredentialExpiredRegister'), '브라우저 자격이 만료됐어. 다시 등록해 줘.');
    return device;
  }

  /** Current origin ID, or null if the origin is no longer valid. */
  function currentOriginId(origin: string): number | null {
    return webOriginIdOf(deps.getSettings(), origin, deps.getPackaged());
  }

  /**
   * Bind web credentials to a currently valid request origin matching the device record and require the stored origin ID to match current settings.
   * Reject credentials missing either the origin or its ID.
   */
  function requireWebOrigin(device: DeviceRecord, requestOrigin: string): void {
    const id = currentOriginId(requestOrigin);
    if (id === null || !device.webOrigin || !device.webOriginId || device.webOrigin !== requestOrigin || device.webOriginId !== id) {
      throw deps.refuseWire(401, 'not-registered', wire('wireDoor.refuse.browserOriginDiffers'), '이 브라우저 자격은 지금 주소로 등록한 것이 아니야. 다시 등록해 줘.');
    }
  }

  function authenticateCookie(tunnel: Tunnel, request: IncomingMessage, record = true): { device: DeviceRecord; ctx: RegistryAuthContext; binding: WebBinding } {
    deps.refuseIfRegistryReset();
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    const secret = cookieSecret(request, cookiePolicy(binding, deps.getPackaged()));
    if (!secret) throw deps.refuseWire(401, 'no-cookie', wire('wireDoor.web.noCookie'), '브라우저 자격 쿠키가 없어.');
    const registry = deps.needRegistry();
    const device = findWebDevice(registry, secret);
    requireWebOrigin(device, binding.channelOrigin);
    const ctx: RegistryAuthContext = { registryEpoch: deps.getRegistryEpoch(), deviceId: device.id, keyHash: device.keyHash, permission: device.permission, webTrusted: true };
    if (record) deps.touch(device.id, tunnel);
    return { device, ctx, binding };
  }

  async function handleBootstrap(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
    deps.refuseIfRegistryReset();
    rejectMixedAuth(request);
    const { binding, origin } = verifyWebPublicRead(tunnel, request);
    if ((request.method ?? 'GET') !== 'GET') throw deps.refuseWire(405, 'method-not-allowed', wire('wireDoor.web.getOnly'), 'GET만 허용해.');
    const now = Date.now();
    prunePrep(now);
    const token = randomBytes(24).toString('base64url');
    const csrf = randomBytes(24).toString('base64url');
    prepByToken.set(token, { csrf, origin: binding.channelOrigin, hostId: deps.getSettings().hostId, doorInstanceId: deps.getDoorInstanceId(), expiresAt: now + PREP_MS });
    const policy = cookiePolicy(binding, deps.getPackaged());
    setCookie(response, policy.prep, token, { maxAge: PREP_MS / 1000 }, policy.secure);
    deps.reply(response, 200, {
      hostId: deps.getSettings().hostId,
      shortHostId: shortHostId(deps.getSettings().hostId),
      hostName: deps.getSettings().hostName,
      webBuild: deps.getAppBuild(),
      contract: WEB_CONTRACT,
      origin,
      tunnel,
      registration: {
        tailscale: tunnel === 'tailscale',
        password: tunnel === 'cloudflare' && Boolean(deps.getAccess().hash),
        code: Boolean(deps.getPairing()),
      },
      csrf,
      expiresAt: new Date(now + PREP_MS).toISOString(),
    });
  }

  interface ClientInfo {
    deviceName: string;
    os: { name: string; version: string };
    app: { version: string; build: string };
    accepts: { min: number; max: number };
  }

  function clientInfo(body: Record<string, unknown>): ClientInfo {
    if (body.kind === 'web') throw deps.refuseWire(400, 'invalid-args', wire('wireDoor.web.kindWebRefused'), 'kind=web는 거절해. 브라우저 등록 경로를 써.');
    const os = body.os as { name?: unknown; version?: unknown } | undefined;
    const app = body.app as { version?: unknown; build?: unknown } | undefined;
    const accepts = body.accepts as { min?: unknown; max?: unknown } | undefined;
    if (!os || typeof os.name !== 'string' || typeof os.version !== 'string' || !app || typeof app.version !== 'string'
      || !accepts || !Number.isInteger(accepts.min) || !Number.isInteger(accepts.max)) throw deps.refuseWire(400, 'invalid-args', wire('wireDoor.refuse.deviceInfoInvalid'), '기기 정보가 올바르지 않아.');
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.normalize('NFC').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : '';
    if (!deviceName) throw deps.refuseWire(400, 'invalid-args', wire('wireDoor.web.deviceNameRequired'), '기기 이름을 넣어 줘.');
    return { deviceName, os: { name: os.name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, ''), version: os.version.slice(0, 80) },
      app: { version: app.version.slice(0, 40), build: String(app.build ?? 'web').slice(0, 40) },
      accepts: { min: Number(accepts.min), max: Number(accepts.max) } };
  }

  async function registerWebDevice(tunnel: Tunnel, info: ClientInfo, mode: WebCredentialMode,
    branch: 'code' | 'password' | 'tailscale', who: TunnelIdentity, requestId: string, hash: string, startEpoch: number, origin: string, originId: number,
    pairingGuard?: { current: { code: string; expiresAt: number; attempts: number; used: boolean }; code: string }): Promise<{ device: DeviceRecord; secret: string; fresh: boolean }> {
    const store = deps.getStore();
    if (!store) throw deps.refuseWire(503, 'registry-blocked', wire('wireDoor.web.registryNotReady'), '등록부가 준비되지 않았어.');
    let claimed = false;
    const pairingRef = pairingGuard?.current;
    const done = await store.run(current => {
      if (deps.getRegistryEpoch() !== startEpoch) throw deps.refuseWire(503, 'registry-blocked', wire('wireDoor.refuse.registryRebuilding'), '등록부를 새로 만드는 중이야. 잠시 뒤 다시 해 줘.');
      // Reject if the origin was removed and re-added with a different ID while this request waited.
      if (currentOriginId(origin) !== originId) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.webAddressChanged'), '등록하는 사이 웹 주소 설정이 바뀌었어. 다시 등록해 줘.');
      const decision = deps.decide(current, requestId, hash);
      if (decision.kind === 'refuse') throw decision.error;
      if (decision.kind === 'reissue') {
        const device = current.devices.find(entry => entry.id === decision.record.deviceId)!;
        // Reissue credentials only when both stored origin and ID still match. Never upgrade an old ID to the current one.
        if (device.webOrigin !== origin || device.webOriginId !== originId) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.refuse.browserOriginDiffers'), '이 브라우저 자격은 지금 주소로 등록한 것이 아니야. 다시 등록해 줘.');
        const secret = newDeviceKey();
        device.keyHash = hashWebCredential(secret);
        let priorExpiry = device.webCredential?.expiresAt ?? expiryFor(mode);
        device.webCredential = { version: 1, mode, expiresAt: priorExpiry };
        deps.pruneReissue(current);
        return { next: current, value: { device: structuredClone(device), secret, fresh: false } };
      }
      if (pairingRef) {
        if (pairingRef !== deps.getPairing() || pairingRef.used || pairingRef.expiresAt <= Date.now()) throw deps.refuseWire(401, 'code-used', wire('wireDoor.refuse.codeUsedOrExpired'), '연결 코드를 이미 썼거나 만료됐어.');
        if (pairingRef.attempts >= 5) throw deps.refuseWire(401, 'code-locked', wire('wireDoor.web.codeLocked'), '연결 코드를 잠갔어.');
        if (!sameHash(sha256(pairingGuard!.code), sha256(pairingRef.code))) throw deps.refuseWire(401, 'code-invalid', wire('wireDoor.web.codeInvalid'), '연결 코드가 맞지 않아.');
        pairingRef.used = true;
        claimed = true;
      }
      deps.pruneReissue(current);
      const secret = newDeviceKey();
      const expiresAt = expiryFor(mode);
      const device: DeviceRecord = {
        id: randomUUID(), name: info.deviceName, kind: 'desktop', os: `${info.os.name} ${info.os.version}`.trim(), appVersion: info.app.version,
        keyHash: hashWebCredential(secret), permission: 'full', registeredAt: new Date().toISOString(), identity: who.identity, tunnel: who.tunnel,
        via: branch === 'password' ? 'password' : 'code', ...(branch === 'tailscale' ? { admission: 'tailscale' as const } : {}), revokedAt: null,
        webCredential: { version: 1, mode, expiresAt }, webOrigin: origin, webOriginId: originId,
      };
      current.devices.push(device);
      current.reissue.push({ requestId, contentHash: hash, deviceId: device.id, expiresAt: new Date(Date.now() + REISSUE_MS).toISOString(), kind: 'code' });
      return { next: current, value: { device: structuredClone(device), secret, fresh: true } };
    }).catch(error => { if (claimed && pairingRef) pairingRef.used = false; throw error; });
    // Persistence succeeded. Schedule old connection cleanup and expiry even if the apply response fails.
    try {
      await deps.publishAuth();
    } finally {
      if (!done.fresh) deps.disconnectDevice(done.device.id, 'rekeyed');
      scheduleExpiry(done.device.id, done.device.webCredential!.expiresAt);
      deps.pushStatus();
    }
    if (done.fresh) deps.notifyHost(`새 브라우저 "${done.device.name}" 기기를 연결했습니다.`);
    return done;
  }

  async function handleRegister(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
    deps.refuseIfRegistryReset();
    rejectMixedAuth(request);
    const { binding } = verifyWebApiRead(tunnel, request);
    requireMutationOrigin(request, binding);
    // Capture the origin ID on initial validation and recheck it in the registry write callback.
    const originId = currentOriginId(binding.channelOrigin);
    if (originId === null) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originNotValid'), '지금 유효한 웹 출처가 아니야.');
    const cookies = parseCookies(request);
    if (!cookies) throw deps.refuseWire(400, 'invalid-cookie', wire('wireDoor.web.cookieMalformed'), '쿠키 형식이 올바르지 않아.');
    const policy = cookiePolicy(binding, deps.getPackaged());
    const prepToken = cookies.get(policy.prep);
    if (!prepToken) throw deps.refuseWire(403, 'prep-required', wire('wireDoor.web.prepRequired'), '등록 준비가 필요해.');
    const prep = prepByToken.get(prepToken);
    if (!prep || prep.expiresAt <= Date.now() || prep.origin !== binding.channelOrigin || prep.hostId !== deps.getSettings().hostId
      || prep.doorInstanceId !== deps.getDoorInstanceId()) throw deps.refuseWire(403, 'prep-invalid', wire('wireDoor.web.prepInvalid'), '등록 준비가 만료됐거나 출처가 맞지 않아.');
    const csrf = headerOne(request, WEB_CSRF_HEADER);
    if (!csrf || csrf !== prep.csrf) throw deps.refuseWire(403, 'csrf-invalid', wire('wireDoor.web.registerCsrfInvalid'), '등록 보호값이 맞지 않아.');
    const body = await deps.readBody(request) as Record<string, unknown> | null;
    const prepNow = prepByToken.get(prepToken);
    if (!prepNow || prepNow.expiresAt <= Date.now() || prepNow.origin !== binding.channelOrigin || prepNow.hostId !== deps.getSettings().hostId
      || prepNow.doorInstanceId !== deps.getDoorInstanceId()) throw deps.refuseWire(403, 'prep-invalid', wire('wireDoor.web.prepInvalid'), '등록 준비가 만료됐거나 출처가 맞지 않아.');
    if (!body || typeof body !== 'object') throw deps.refuseWire(400, 'invalid-args', wire('wireDoor.refuse.registerEmpty'), '등록 요청이 비어 있어.');
    const requestId = typeof body.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(body.requestId) ? body.requestId.toLowerCase() : '';
    if (!requestId) throw deps.refuseWire(400, 'invalid-args', wire('wireDoor.web.requestIdInvalid'), '요청 번호가 올바르지 않아.');
    const mode: WebCredentialMode = body.mode === 'public' ? 'public' : 'remembered';
    const info = clientInfo(body);
    const startEpoch = deps.getRegistryEpoch();
    const who = deps.identify(tunnel, request);
    const run = async () => {
      let branch: 'code' | 'password' | 'tailscale';
      let hash: string;
      let pairingGuard: { current: { code: string; expiresAt: number; attempts: number; used: boolean }; code: string } | undefined;
      if (typeof body.code === 'string' && body.code.trim()) {
        branch = 'code';
        const code = normalizeCode(body.code);
        hash = webRegistrationHash(mode, binding.channelOrigin, 'code', ['code', sha256(code), info]);
        const current = deps.getPairing();
        if (!current || current.expiresAt <= Date.now()) throw deps.refuseWire(401, 'code-invalid', wire('wireDoor.web.codeInvalid'), '연결 코드가 맞지 않아.');
        if (current.attempts >= 5) throw deps.refuseWire(401, 'code-locked', wire('wireDoor.web.codeLocked'), '연결 코드를 잠갔어.');
        const preDecision = deps.decide(deps.needRegistry(), requestId, hash);
        if (preDecision.kind === 'refuse') throw preDecision.error;
        if (preDecision.kind === 'new') {
          if (!sameHash(sha256(code), sha256(current.code))) {
            const attempts = deps.incrementPairingAttempts();
            throw attempts >= 5 ? deps.refuseWire(401, 'code-locked', wire('wireDoor.web.codeLocked'), '연결 코드를 잠갔어.') : deps.refuseWire(401, 'code-invalid', wire('wireDoor.web.codeInvalid'), '연결 코드가 맞지 않아.');
          }
          if (!current.used && who.login) await deps.confirmCodeAccount(who, info.deviceName, response);
          pairingGuard = { current, code };
        }
      } else if (tunnel === 'cloudflare') {
        branch = 'password';
        hash = webRegistrationHash(mode, binding.channelOrigin, 'password', ['password', info]);
        const state = deps.getAccess();
        if (!state.hash) throw deps.refuseWire(403, 'password-paused', wire('wireDoor.web.passwordPaused'), '접속 암호가 없어.');
        const source = who.source ?? 'unknown';
        const limit = deps.getWrong(source);
        if (limit && Date.now() < limit.nextAt) throw deps.refuseWire(429, 'throttled', wire('wireDoor.web.tryLater'), '잠시 뒤 다시 해 줘.');
        const given = typeof body.password === 'string' ? body.password : '';
        if (!given || !sameAccessHash(accessPasswordHash(given), state.hash)) { deps.countWrong(source); throw deps.refuseWire(401, 'password-invalid', wire('wireDoor.refuse.passwordWrong'), '접속 암호가 맞지 않아.'); }
        deps.deleteWrong(source);
      } else {
        branch = 'tailscale';
        hash = webRegistrationHash(mode, binding.channelOrigin, 'tailscale', ['tailscale', info, who.login]);
        if (who.funnel || !who.login) throw deps.refuseWire(403, 'owner-only', wire('wireDoor.web.ownerCheckRequired'), '테일스케일 주인 확인이 필요해.');
        const owner = await readTailscaleOwner();
        if ('unknown' in owner) throw deps.refuseWire(403, 'owner-only', wire('wireDoor.web.ownerUnknown'), '연결한 컴퓨터의 테일스케일 계정을 확인하지 못했어.');
        if (owner.login !== who.login) throw deps.refuseWire(403, 'owner-only', wire('wireDoor.web.ownerDiffers'), '테일스케일 계정이 연결한 컴퓨터와 달라.');
      }
      const outcome = await registerWebDevice(tunnel, info, mode, branch, who, requestId, hash, startEpoch, binding.channelOrigin, originId, pairingGuard);
      prepByToken.delete(prepToken);
      clearCookie(response, policy.prep, policy.secure);
      const expiresAt = outcome.device.webCredential!.expiresAt;
      if (mode === 'public') setCookie(response, policy.device, outcome.secret, { session: true }, policy.secure);
      else setCookie(response, policy.device, outcome.secret, { maxAge: Math.max(1, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)) }, policy.secure);
      deps.reply(response, 200, {
        ok: true,
        device: { deviceId: outcome.device.id, name: outcome.device.name, permission: outcome.device.permission },
        mode,
        expiresAt,
        contract: WEB_CONTRACT,
      });
    };
    const pending = REGISTER_SERIAL.get(requestId) ?? Promise.resolve();
    const next = pending.then(run, run).finally(() => { if (REGISTER_SERIAL.get(requestId) === next) REGISTER_SERIAL.delete(requestId); });
    REGISTER_SERIAL.set(requestId, next);
    await next;
  }

  /** Display-only route in the session response. A verified local origin is direct, bypassing tunnels and proxies. */
  function sessionTunnelLabel(tunnel: Tunnel, channelOrigin: string, via: string | undefined): 'tailscale' | 'cloudflare' | 'proxy' | 'direct' {
    if (tunnel === 'tailscale') return 'tailscale';
    let host = '';
    try { host = new URL(channelOrigin).hostname.toLowerCase(); } catch { /* Use the configured value for non-URL origins. */ }
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return 'direct';
    return via === 'proxy' ? 'proxy' : 'cloudflare';
  }

  async function handleSession(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
    await deps.ensureAuthAcked();
    const { device, binding } = authenticateCookie(tunnel, request, false);
    const token = randomBytes(24).toString('base64url');
    changeCsrf.set(token, { token, deviceId: device.id, keyHash: device.keyHash, registryEpoch: deps.getRegistryEpoch(), expiresAt: Date.now() + PREP_MS });
    while (changeCsrf.size > CSRF_MAX) {
      const first = changeCsrf.keys().next().value;
      if (first === undefined) break;
      changeCsrf.delete(first);
    }
    const registry = deps.needRegistry();
    deps.reply(response, 200, {
      contract: WEB_CONTRACT,
      origin: binding.channelOrigin,
      canvasOrigin: canvasOriginOf(binding),
      canvasProbe: canvasProbe(),
      host: { id: deps.getSettings().hostId, name: deps.getSettings().hostName, build: deps.getAppBuild(), os: deps.getHostOs() },
      remote: { version: REMOTE_VERSION, min: REMOTE_MIN_VERSION },
      pcAccepts: CONTRACT_ACCEPTS,
      features: deps.runtimeFeatures(),
      device: deviceView(device, undefined),
      changeCsrf: token,
      tunnel: sessionTunnelLabel(tunnel, binding.channelOrigin, deps.getSettings().cloudflare.via),
      expiresAt: device.webCredential?.expiresAt ?? null,
      devices: registry.devices.filter(item => !item.revokedAt).map(item => deviceView(item, undefined)),
      ws: { app: '/lair/web/app', terminal: '/lair/web/terminal', screen: '/lair/web/screen', protocol: WEB_CONTRACT },
    });
  }

  async function handleLogout(tunnel: Tunnel, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { device, ctx } = authenticateCookie(tunnel, request, false);
    const { binding } = verifyWebApiRead(tunnel, request);
    requireMutationOrigin(request, binding);
    const csrf = headerOne(request, WEB_CSRF_HEADER);
    const entry = csrf ? changeCsrf.get(csrf) : undefined;
    if (!entry || entry.deviceId !== device.id || entry.keyHash !== ctx.keyHash || entry.registryEpoch !== ctx.registryEpoch || entry.expiresAt <= Date.now()) {
      throw deps.refuseWire(403, 'csrf-invalid', wire('wireDoor.web.csrfInvalid'), '변경 보호값이 맞지 않아.');
    }
    const store = deps.getStore();
    if (!store) throw deps.refuseWire(503, 'registry-blocked', wire('wireDoor.web.registryNotReady'), '등록부가 준비되지 않았어.');
    await store.run(current => {
      const target = current.devices.find(item => item.id === device.id && !item.revokedAt);
      if (!target) return { next: null, value: null };
      target.revokedAt = new Date().toISOString();
      return { next: current, value: null };
    });
    changeCsrf.delete(csrf!);
    const policy = cookiePolicy(binding, deps.getPackaged());
    clearCookie(response, policy.device, policy.secure);
    clearExpiryTimer(device.id);
    deps.disconnectDevice(device.id, 'revoked');
    await deps.publishAuth();
    deps.reply(response, 200, { ok: true });
  }

  function verifyWebUpgrade(tunnel: Tunnel, request: IncomingMessage): { device: DeviceRecord; ctx: RegistryAuthContext } {
    rejectMalformedSecurityHeaders(request, deps.refuseWire);
    const origin = headerOne(request, 'origin');
    if (origin === null) throw deps.refuseWire(403, 'origin-required', wire('wireDoor.web.originRequired'), 'Origin이 필요해.');
    rejectMixedAuth(request);
    const binding = resolveHostBinding(tunnel, request);
    if (origin !== binding.channelOrigin) throw deps.refuseWire(403, 'origin-mismatch', wire('wireDoor.web.originMismatch'), 'Origin이 저장한 출처와 맞지 않아.');
    const protocols = websocketProtocols(request);
    if (protocols === null) throw deps.refuseWire(400, 'invalid-headers', wire('wireDoor.web.dupSecurityHeader'), '중복된 보안 머리글이 있어.');
    if (protocols.length !== 1 || protocols[0] !== WEB_CONTRACT) throw deps.refuseWire(426, 'version-mismatch', wire('wireDoor.web.webContractMismatch'), '웹 계약 버전이 맞지 않아.');
    const { device, ctx } = authenticateCookie(tunnel, request, false);
    return { device, ctx: { ...ctx, webTrusted: true } };
  }

  return {
    rejectLegacyBrowser,
    rejectMixedAuth,
    verifyWebPublicRead,
    canvasHostOf,
    canvasOriginOf,
    canvasProbe,
    /** Match the isolated scene's Host against web bindings without checking cookies or Origin. */
    contentOrigin: (tunnel: Tunnel, request: IncomingMessage): string => resolveHostBinding(tunnel, request).channelOrigin,
    verifyWebApiRead,
    verifyWebMediaRead,
    authenticateCookie,
    requireMutationOrigin,
    requireMutationCsrf,
    verifyWebMutation,
    bindUploadMutation,
    clearUploadMutation,
    verifyUploadBinding,
    verifyUploadMutation,
    verifyWebUpgrade,
    handleBootstrap,
    handleRegister,
    handleSession,
    handleLogout,
    clearExpiry(deviceId: string) { clearExpiryTimer(deviceId); },
    /** Reschedule devices with changed expiry times. Revoke already expired devices through expireDevice. */
    rescheduleExpiry(deviceId: string, expiresAt: string) { scheduleExpiry(deviceId, expiresAt); },
    scheduleAllExpiries() {
      const registry = deps.needRegistry();
      const now = Date.now();
      for (const device of registry.devices) {
        if (!device.webCredential || device.revokedAt) continue;
        if (Date.parse(device.webCredential.expiresAt) <= now) {
          device.revokedAt = new Date().toISOString();
          continue;
        }
        scheduleExpiry(device.id, device.webCredential.expiresAt);
      }
    },
    shutdown() {
      for (const timer of expiryTimers.values()) clearTimeout(timer);
      expiryTimers.clear();
      uploadMutations.clear();
    },
  };
}

export type WebAuth = ReturnType<typeof createWebAuth>;
