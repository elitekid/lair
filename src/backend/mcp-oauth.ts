// MCP server login via OAuth 2.1 and PKCE using only Node's built-in fetch, crypto and http.
// Never include tokens, authorization codes, secrets or raw server errors in messages. Use only the error code.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { wire, type WireText } from '../shared/i18n/wire';
import type { UiLanguage } from '../shared/i18n/core';
import { t as door } from '../shared/i18n/wire-door';

export type OAuthErrorCode = 'no-metadata' | 'no-pkce' | 'no-registration' | 'issuer-mismatch' | 'insecure' | 'port-busy' | 'denied' | 'state' | 'timeout' | 'invalid-grant' | 'http' | 'cancelled' | 'redirect';

export class McpOAuthError extends Error {
  readonly code: OAuthErrorCode;
  /** Localization key and arguments for message. The service includes these as messageI18n in the login result. */
  readonly i18n?: WireText;
  constructor(code: OAuthErrorCode, message: string, i18n?: WireText) {
    super(message);
    this.name = 'McpOAuthError';
    this.code = code;
    if (i18n) this.i18n = i18n;
  }
}

export interface OAuthTokenRecord {
  access: string; refresh?: string; expiresAt?: number; scope?: string;
  issuer: string; resource: string; clientId: string; redirectUri: string;
  tokenEndpoint: string; revocationEndpoint?: string; authGen: number;
}
export interface OAuthClientRecord { issuer: string; redirectUri: string; resource?: string; clientId: string; clientSecret?: string; registeredAt: string }
export interface OAuthServerMeta {
  issuer: string; authorizationEndpoint: string; tokenEndpoint: string;
  registrationEndpoint?: string; revocationEndpoint?: string; issParameter: boolean; scopesSupported?: string[];
}
export interface OAuthDiscovery { resource: string; meta: OAuthServerMeta; scopes: string[] }
export interface OAuthTokenResponse { access: string; refresh?: string; expiresIn?: number; scope?: string }

type RecordValue = Record<string, unknown>;

const META_LIMIT = 64 * 1024;
const REQUEST_TIMEOUT = 10_000;
const REVOKE_TIMEOUT = 5000;
const PROTOCOL = '2025-11-25';
const AUTHORIZE_RESERVED = new Set(['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;

function parse(url: string): URL | undefined {
  try { return new URL(url); } catch { return undefined; }
}

export function canonicalResource(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
}

export function isLoopbackHttp(url: string): boolean {
  const parsed = parse(url);
  return !!parsed && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
}

/** Require HTTPS for metadata, authorization, token, registration and revocation URLs. Allow HTTP on the same loopback host as mcpUrl. */
function checkSecure(mcpUrl: string, target: string): URL {
  const parsed = parse(target);
  const base = parse(mcpUrl);
  const ok = !!parsed && (parsed.protocol === 'https:'
    || (isLoopbackHttp(mcpUrl) && isLoopbackHttp(target) && !!base && base.hostname === parsed.hostname));
  if (!parsed || !ok) throw new McpOAuthError('insecure', '로그인 주소가 보안 연결이 아니라 쓰지 않아.', wire('wireWork.mcp.oauth.insecure'));
  return parsed;
}

/** Without mcpUrl, require HTTPS or a local machine address for token and revocation URLs. */
function checkEndpoint(target: string): URL {
  const parsed = parse(target);
  if (!parsed || (parsed.protocol !== 'https:' && !isLoopbackHttp(target))) throw new McpOAuthError('insecure', '로그인 주소가 보안 연결이 아니라 쓰지 않아.', wire('wireWork.mcp.oauth.insecure'));
  return parsed;
}

interface Reply { status: number; headers: Headers; body: string }

/** Never follow redirects. Read at most limit bytes and time out each request. */
async function send(url: string, init: RequestInit, signal: AbortSignal | undefined, timeout = REQUEST_TIMEOUT, limit = META_LIMIT): Promise<Reply> {
  const guard = AbortSignal.timeout(timeout);
  const both = signal ? AbortSignal.any([signal, guard]) : guard;
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'manual', signal: both });
  } catch {
    if (signal?.aborted) throw new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'));
    if (guard.aborted) throw new McpOAuthError('timeout', '로그인 서버가 제때 답하지 않았어.', wire('wireWork.mcp.oauth.timeout'));
    throw new McpOAuthError('http', '로그인 서버에 연결하지 못했어.', wire('wireWork.mcp.oauth.connectFailed'));
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    response.body?.cancel().catch(() => undefined);
    throw new McpOAuthError('redirect', '로그인 서버가 다른 주소로 넘기려 해서 따르지 않았어.', wire('wireWork.mcp.oauth.redirect'));
  }
  let body = '';
  try {
    const reader = response.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new McpOAuthError('http', '로그인 서버 응답이 너무 커.', wire('wireWork.mcp.oauth.tooLarge'));
          body += decoder.decode(value, { stream: true });
        }
      } finally { reader.cancel().catch(() => undefined); }
    }
  } catch (error) {
    if (error instanceof McpOAuthError) throw error;
    if (signal?.aborted) throw new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'));
    throw new McpOAuthError(guard.aborted ? 'timeout' : 'http', guard.aborted ? '로그인 서버가 제때 답하지 않았어.' : '로그인 서버 응답을 읽지 못했어.', wire(guard.aborted ? 'wireWork.mcp.oauth.timeout' : 'wireWork.mcp.oauth.readFailed'));
  }
  return { status: response.status, headers: response.headers, body };
}

function json(reply: Reply): RecordValue | undefined {
  try { return object(JSON.parse(reply.body)); } catch { return undefined; }
}

function challengeParam(header: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,"]+))`, 'i').exec(header);
  return match?.[1] || match?.[2] || undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : undefined;
}

const noMetadata = () => new McpOAuthError('no-metadata', '이 서버의 로그인 정보를 찾지 못했어.', wire('wireWork.mcp.oauth.noMetadata'));

async function protectedResource(mcpUrl: string, resource: string, hinted: string | undefined, signal: AbortSignal): Promise<RecordValue | undefined> {
  const canon = new URL(resource);
  const path = canon.pathname === '/' ? '' : canon.pathname;
  const urls = hinted
    ? [hinted]
    : [`${canon.origin}/.well-known/oauth-protected-resource${path}`, ...(path ? [`${canon.origin}/.well-known/oauth-protected-resource`] : [])];
  for (const url of urls) {
    checkSecure(mcpUrl, url);
    const reply = await send(url, { method: 'GET', headers: { Accept: 'application/json' } }, signal);
    if (reply.status < 200 || reply.status >= 300) continue;
    const body = json(reply);
    if (body) return body;
  }
  return undefined;
}

async function authServerMeta(mcpUrl: string, issuer: string, signal: AbortSignal): Promise<OAuthServerMeta> {
  const base = checkSecure(mcpUrl, issuer);
  const path = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');
  const urls = path
    ? [`${base.origin}/.well-known/oauth-authorization-server${path}`, `${base.origin}/.well-known/openid-configuration${path}`, `${base.origin}${path}/.well-known/openid-configuration`]
    : [`${base.origin}/.well-known/oauth-authorization-server`, `${base.origin}/.well-known/openid-configuration`];
  for (const url of urls) {
    const reply = await send(url, { method: 'GET', headers: { Accept: 'application/json' } }, signal);
    if (reply.status < 200 || reply.status >= 300) continue;
    const body = json(reply);
    if (!body) continue;
    const got = text(body.issuer);
    if (!got || got.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) throw new McpOAuthError('issuer-mismatch', '로그인 서버가 알린 주소가 달라서 쓰지 않아.', wire('wireWork.mcp.oauth.issuerMismatch'));
    const methods = stringList(body.code_challenge_methods_supported);
    if (!methods?.includes('S256')) throw new McpOAuthError('no-pkce', '이 서버는 안전한 로그인 방식(PKCE)을 지원하지 않아.', wire('wireWork.mcp.oauth.noPkce'));
    const authorization = text(body.authorization_endpoint);
    const token = text(body.token_endpoint);
    if (!authorization || !token) throw noMetadata();
    checkSecure(mcpUrl, authorization);
    checkSecure(mcpUrl, token);
    const registration = text(body.registration_endpoint);
    const revocation = text(body.revocation_endpoint);
    if (registration) checkSecure(mcpUrl, registration);
    if (revocation) checkSecure(mcpUrl, revocation);
    const scopes = stringList(body.scopes_supported);
    return {
      issuer: got, authorizationEndpoint: authorization, tokenEndpoint: token,
      ...(registration ? { registrationEndpoint: registration } : {}),
      ...(revocation ? { revocationEndpoint: revocation } : {}),
      issParameter: body.authorization_response_iss_parameter_supported === true,
      ...(scopes?.length ? { scopesSupported: scopes } : {}),
    };
  }
  throw noMetadata();
}

export async function discoverOAuth(mcpUrl: string, opts: { authServerHint?: string; signal: AbortSignal }): Promise<OAuthDiscovery> {
  const resource = canonicalResource(mcpUrl);
  const { signal } = opts;
  let hintedMetadata: string | undefined;
  let challengeScope: string | undefined;
  const probe = await send(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'lair', version: '1' } },
    }),
  }, signal, REQUEST_TIMEOUT, 4096);
  if (probe.status === 401) {
    const challenge = probe.headers.get('www-authenticate') ?? '';
    hintedMetadata = challengeParam(challenge, 'resource_metadata');
    challengeScope = challengeParam(challenge, 'scope');
  }
  const body = await protectedResource(mcpUrl, resource, hintedMetadata, signal);
  let issuer: string | undefined;
  let scopes: string[] = challengeScope ? challengeScope.split(/\s+/).filter(Boolean) : [];
  if (body) {
    const declared = text(body.resource);
    if (declared) {
      const same = (() => { try { return canonicalResource(declared) === resource; } catch { return false; } })();
      if (!same) throw new McpOAuthError('no-metadata', '서버가 알린 자원 주소가 이 주소와 달라.', wire('wireWork.mcp.oauth.resourceMismatch'));
    }
    issuer = stringList(body.authorization_servers)?.[0];
    if (!scopes.length) scopes = stringList(body.scopes_supported) ?? [];
  }
  issuer ??= opts.authServerHint;
  if (!issuer) throw noMetadata();
  const meta = await authServerMeta(mcpUrl, issuer, signal);
  return { resource, meta, scopes };
}

export async function registerClient(meta: OAuthServerMeta, redirectUri: string, signal: AbortSignal, resource?: string): Promise<OAuthClientRecord> {
  if (!meta.registrationEndpoint) throw new McpOAuthError('no-registration', '이 서버는 자동 등록이 없어. 클라이언트 ID 를 넣어 줘.', wire('wireWork.mcp.oauth.noRegistration'));
  checkEndpoint(meta.registrationEndpoint);
  const reply = await send(meta.registrationEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Lair', application_type: 'native', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
    }),
  }, signal);
  const body = json(reply);
  const clientId = text(body?.client_id);
  if (reply.status < 200 || reply.status >= 300 || !clientId) throw new McpOAuthError('http', `자동 등록이 거절됐어(HTTP ${reply.status}). 클라이언트 ID 를 넣어 줘.`, wire('wireWork.mcp.oauth.registrationRejected', { status: reply.status }));
  const secret = text(body?.client_secret);
  return { issuer: meta.issuer, redirectUri, ...(resource ? { resource } : {}), clientId, ...(secret ? { clientSecret: secret } : {}), registeredAt: new Date().toISOString() };
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function newState(): string {
  return randomBytes(24).toString('base64url');
}

export function authorizeUrl(p: { meta: OAuthServerMeta; clientId: string; redirectUri: string; challenge: string; state: string; scopes: string[]; resource: string; extraParams?: Record<string, string> }): string {
  const url = new URL(p.meta.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', p.redirectUri);
  url.searchParams.set('code_challenge', p.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', p.state);
  if (p.scopes.length) url.searchParams.set('scope', p.scopes.join(' '));
  url.searchParams.set('resource', p.resource);
  // Add preset parameters (e.g. Google refresh tokens) without overriding names set above.
  for (const [name, value] of Object.entries(p.extraParams ?? {})) {
    if (!AUTHORIZE_RESERVED.has(name)) url.searchParams.set(name, value);
  }
  return url.toString();
}

async function tokenRequest(endpoint: string, params: Record<string, string>, clientSecret: string | undefined, signal: AbortSignal): Promise<OAuthTokenResponse> {
  checkEndpoint(endpoint);
  const form = new URLSearchParams(params);
  if (clientSecret) form.set('client_secret', clientSecret);
  const reply = await send(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  }, signal);
  const body = json(reply);
  if (reply.status < 200 || reply.status >= 300) {
    const code = text(body?.error);
    if (reply.status === 400 && code === 'invalid_grant') throw new McpOAuthError('invalid-grant', '로그인이 만료됐거나 거절됐어. 다시 로그인해 줘.', wire('wireWork.mcp.oauth.invalidGrant'));
    const shownCode = code && /^[a-z_]{1,40}$/.test(code) ? code : '';
    throw new McpOAuthError('http', `로그인 서버가 거절했어(HTTP ${reply.status}${shownCode ? `, ${shownCode}` : ''}).`,
      shownCode ? wire('wireWork.mcp.oauth.serverRefusedCode', { status: reply.status, code: shownCode }) : wire('wireWork.mcp.oauth.serverRefused', { status: reply.status }));
  }
  const access = text(body?.access_token);
  if (!access) throw new McpOAuthError('http', '로그인 서버 응답에 접근 토큰이 없어.', wire('wireWork.mcp.oauth.noAccessToken'));
  const type = text(body?.token_type);
  if (!type || type.toLowerCase() !== 'bearer') throw new McpOAuthError('http', '로그인 서버가 지원하지 않는 토큰 종류를 줬어.', wire('wireWork.mcp.oauth.badTokenType'));
  const refresh = text(body?.refresh_token);
  const scope = text(body?.scope);
  const expiresIn = typeof body?.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : undefined;
  return { access, ...(refresh ? { refresh } : {}), ...(expiresIn !== undefined ? { expiresIn } : {}), ...(scope ? { scope } : {}) };
}

export function exchangeCode(p: { meta: OAuthServerMeta; clientId: string; clientSecret?: string; code: string; verifier: string; redirectUri: string; resource: string; signal: AbortSignal }): Promise<OAuthTokenResponse> {
  return tokenRequest(p.meta.tokenEndpoint, {
    grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri,
    client_id: p.clientId, code_verifier: p.verifier, resource: p.resource,
  }, p.clientSecret, p.signal);
}

export function refreshAccess(p: { tokenEndpoint: string; clientId: string; clientSecret?: string; refresh: string; resource: string; signal: AbortSignal }): Promise<OAuthTokenResponse> {
  return tokenRequest(p.tokenEndpoint, {
    grant_type: 'refresh_token', refresh_token: p.refresh, client_id: p.clientId, resource: p.resource,
  }, p.clientSecret, p.signal);
}

export async function revokeToken(p: { endpoint: string; token: string; clientId: string; clientSecret?: string }): Promise<void> {
  try {
    checkEndpoint(p.endpoint);
    const form = new URLSearchParams({ token: p.token, client_id: p.clientId });
    if (p.clientSecret) form.set('client_secret', p.clientSecret);
    const reply = await send(p.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    }, undefined, REVOKE_TIMEOUT, 4096);
    void reply;
  } catch { /* Ignore revocation failures. */ }
}

// ───────────────────────── Callback URL ─────────────────────────

const MAX_PARAM = 4096;
/** Explicit fallback when the initiating UI language is unknown (legacy request or no pending login). Never substitute the global backend language. */
const DEFAULT_LANGUAGE: UiLanguage = 'en';

function page(language: UiLanguage, message: string): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>Lair</title></head><body style="font:16px system-ui,sans-serif;margin:3em"><p>${message}</p></body></html>`;
}

interface Waiter { language: UiLanguage; resolve(value: { code: string; iss?: string }): void; reject(error: Error): void; cleanup(): void }

export class OAuthCallbackServer {
  private readonly port: number;
  private servers: Server[] = [];
  private readonly bound = new Set<string>();
  private readonly waiters = new Map<string, Waiter>();

  constructor(port: number) { this.port = port; }

  /** Listen on 127.0.0.1 and also ::1 for localhost requests. Proceed if either succeeds. Add only missing listeners if already open. */
  async listen(host: '127.0.0.1' | 'localhost'): Promise<void> {
    const wanted = host === 'localhost' ? ['127.0.0.1', '::1'] : ['127.0.0.1'];
    const hosts = wanted.filter(at => !this.bound.has(at));
    if (!hosts.length) return;
    const started: Server[] = [];
    for (const at of hosts) {
      const server = createServer((req, res) => this.handle(req, res));
      server.on('clientError', (_error, socket) => { socket.destroy(); });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port: this.port, host: at, exclusive: true }, () => { server.off('error', reject); resolve(); });
        });
        server.on('error', () => undefined);
        started.push(server);
        this.bound.add(at);
      } catch { try { server.close(); } catch { /* Never opened. */ } }
    }
    this.servers.push(...started);
    if (!this.servers.length) throw new McpOAuthError('port-busy', `로그인 돌려받는 포트(${this.port})를 다른 프로그램이 쓰고 있어.`, wire('wireWork.mcp.oauth.portBusy', { port: this.port }));
  }

  wait(state: string, signal: AbortSignal, language: UiLanguage = DEFAULT_LANGUAGE): Promise<{ code: string; iss?: string }> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'))); return; }
      if (this.waiters.has(state)) { reject(new McpOAuthError('state', '같은 로그인이 이미 기다리고 있어.', wire('wireWork.mcp.oauth.alreadyWaiting'))); return; }
      const onAbort = () => { this.waiters.delete(state); reject(new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'))); };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(state, {
        language, resolve, reject,
        cleanup: () => signal.removeEventListener('abort', onAbort),
      });
    });
  }

  closeIfIdle(): void {
    if (!this.waiters.size) this.close();
  }

  close(): void {
    for (const [state, waiter] of [...this.waiters]) {
      this.waiters.delete(state);
      waiter.cleanup();
      waiter.reject(new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled')));
    }
    const servers = this.servers;
    this.servers = [];
    this.bound.clear();
    for (const server of servers) {
      try { server.close(); server.closeAllConnections(); } catch { /* Already closed. */ }
    }
  }

  private hostAllowed(header: string | undefined): boolean {
    if (!header) return false;
    const host = header.toLowerCase();
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}` || host === `[::1]:${this.port}`;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const reply = (status: number, type: string, body: string) => {
      res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
      res.end(body);
    };
    if (!this.hostAllowed(req.headers.host)) { reply(400, 'text/plain', door.in(DEFAULT_LANGUAGE, 'wireDoor.mcpCallback.badRequest')); return; }
    const url = parse(`http://${req.headers.host}${req.url ?? '/'}`);
    if (req.method !== 'GET' || !url || url.pathname !== '/oauth/callback') { reply(404, 'text/plain', door.in(DEFAULT_LANGUAGE, 'wireDoor.mcpCallback.notFound')); return; }
    // Get this attempt's language before deliver removes the pending login.
    const language = this.waiterOf(url.searchParams)?.language ?? DEFAULT_LANGUAGE;
    const outcome = this.deliver(url.searchParams);
    if (outcome === 'unknown') { reply(400, 'text/plain', door.in(language, 'wireDoor.mcpCallback.notWaiting')); return; }
    reply(200, 'text/html', page(language, door.in(language, outcome === 'ok' ? 'wireDoor.mcpCallback.ok' : 'wireDoor.mcpCallback.failed')));
  }

  private waiterOf(params: URLSearchParams): Waiter | undefined {
    const state = params.get('state') ?? '';
    return state && state.length <= MAX_PARAM ? this.waiters.get(state) : undefined;
  }

  /**
   * Pass callback parameters (state, code, error, iss) to the pending login. Browser callbacks to the local listener
   * and URLs pasted into the remote UI share this code. 'unknown' means no pending login and changes nothing.
   */
  deliver(params: URLSearchParams): 'ok' | 'failed' | 'unknown' {
    const state = params.get('state') ?? '';
    const waiter = state && state.length <= MAX_PARAM ? this.waiters.get(state) : undefined;
    if (!waiter) return 'unknown';
    this.waiters.delete(state);
    waiter.cleanup();
    const code = params.get('code') ?? '';
    const iss = params.get('iss') ?? undefined;
    if (params.has('error')) {
      waiter.reject(new McpOAuthError('denied', '로그인이 거절됐어.', wire('wireWork.mcp.oauth.denied')));
      return 'failed';
    }
    if (!code || code.length > MAX_PARAM || (iss !== undefined && iss.length > MAX_PARAM)) {
      waiter.reject(new McpOAuthError('http', '로그인 서버가 코드를 주지 않았어.', wire('wireWork.mcp.oauth.noCode')));
      return 'failed';
    }
    waiter.resolve({ code, ...(iss ? { iss } : {}) });
    return 'ok';
  }
}
