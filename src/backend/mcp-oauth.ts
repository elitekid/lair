// MCP server login via OAuth 2.1 and PKCE. The requests, their judgments and the addresses are in
// native/checkpoints/mcp_oauth.pruv; this file keeps the messages and the loopback listener (node:http).
// Never include tokens, authorization codes, secrets or raw server errors in messages. Use only the error code.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { wire, type WireText } from '../shared/i18n/wire';
import type { UiLanguage } from '../shared/i18n/core';
import { t as door } from '../shared/i18n/wire-door';
import { OA_FAIL, oauthNative, type OaToken } from './mcp-oauth-native';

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

const cancelled = () => new McpOAuthError('cancelled', '로그인을 멈췄어.', wire('wireWork.mcp.oauth.cancelled'));

/** What new URL() throws. */
const invalidUrl = () => Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' });

/** The error for a failed native call (OA_FAIL). detail carries the reply status and the server's error code. */
function failure(fail: number, detail: { status?: number; code?: string } = {}): Error {
  const status = detail.status ?? 0;
  const code = detail.code ?? '';
  switch (fail) {
    case OA_FAIL.insecure: return new McpOAuthError('insecure', '로그인 주소가 보안 연결이 아니라 쓰지 않아.', wire('wireWork.mcp.oauth.insecure'));
    case OA_FAIL.cancelled: return cancelled();
    case OA_FAIL.timeout: return new McpOAuthError('timeout', '로그인 서버가 제때 답하지 않았어.', wire('wireWork.mcp.oauth.timeout'));
    case OA_FAIL.connect: return new McpOAuthError('http', '로그인 서버에 연결하지 못했어.', wire('wireWork.mcp.oauth.connectFailed'));
    case OA_FAIL.redirect: return new McpOAuthError('redirect', '로그인 서버가 다른 주소로 넘기려 해서 따르지 않았어.', wire('wireWork.mcp.oauth.redirect'));
    case OA_FAIL.tooLarge: return new McpOAuthError('http', '로그인 서버 응답이 너무 커.', wire('wireWork.mcp.oauth.tooLarge'));
    case OA_FAIL.read: return new McpOAuthError('http', '로그인 서버 응답을 읽지 못했어.', wire('wireWork.mcp.oauth.readFailed'));
    case OA_FAIL.issuer: return new McpOAuthError('issuer-mismatch', '로그인 서버가 알린 주소가 달라서 쓰지 않아.', wire('wireWork.mcp.oauth.issuerMismatch'));
    case OA_FAIL.noPkce: return new McpOAuthError('no-pkce', '이 서버는 안전한 로그인 방식(PKCE)을 지원하지 않아.', wire('wireWork.mcp.oauth.noPkce'));
    case OA_FAIL.noMetadata: return new McpOAuthError('no-metadata', '이 서버의 로그인 정보를 찾지 못했어.', wire('wireWork.mcp.oauth.noMetadata'));
    case OA_FAIL.resource: return new McpOAuthError('no-metadata', '서버가 알린 자원 주소가 이 주소와 달라.', wire('wireWork.mcp.oauth.resourceMismatch'));
    case OA_FAIL.registration: return new McpOAuthError('http', `자동 등록이 거절됐어(HTTP ${status}). 클라이언트 ID 를 넣어 줘.`, wire('wireWork.mcp.oauth.registrationRejected', { status }));
    case OA_FAIL.invalidGrant: return new McpOAuthError('invalid-grant', '로그인이 만료됐거나 거절됐어. 다시 로그인해 줘.', wire('wireWork.mcp.oauth.invalidGrant'));
    case OA_FAIL.refused: return new McpOAuthError('http', `로그인 서버가 거절했어(HTTP ${status}${code ? `, ${code}` : ''}).`,
      code ? wire('wireWork.mcp.oauth.serverRefusedCode', { status, code }) : wire('wireWork.mcp.oauth.serverRefused', { status }));
    case OA_FAIL.noAccess: return new McpOAuthError('http', '로그인 서버 응답에 접근 토큰이 없어.', wire('wireWork.mcp.oauth.noAccessToken'));
    case OA_FAIL.tokenType: return new McpOAuthError('http', '로그인 서버가 지원하지 않는 토큰 종류를 줬어.', wire('wireWork.mcp.oauth.badTokenType'));
    default: return invalidUrl();
  }
}

export function canonicalResource(url: string): string {
  const resource = oauthNative.canonical(url);
  if (!resource) throw invalidUrl();
  return resource;
}

export function isLoopbackHttp(url: string): boolean {
  return oauthNative.loopbackHttp(url);
}

export async function discoverOAuth(mcpUrl: string, opts: { authServerHint?: string; signal: AbortSignal }): Promise<OAuthDiscovery> {
  const found = await oauthNative.discover(opts.signal, mcpUrl, opts.authServerHint ?? '');
  if (found.fail !== OA_FAIL.none) throw failure(found.fail);
  return {
    resource: found.resource,
    meta: {
      issuer: found.issuer, authorizationEndpoint: found.authorization, tokenEndpoint: found.token,
      ...(found.registration ? { registrationEndpoint: found.registration } : {}),
      ...(found.revocation ? { revocationEndpoint: found.revocation } : {}),
      issParameter: found.issParameter,
      ...(found.supported.length ? { scopesSupported: found.supported } : {}),
    },
    scopes: found.scopes,
  };
}

export async function registerClient(meta: OAuthServerMeta, redirectUri: string, signal: AbortSignal, resource?: string): Promise<OAuthClientRecord> {
  if (!meta.registrationEndpoint) throw new McpOAuthError('no-registration', '이 서버는 자동 등록이 없어. 클라이언트 ID 를 넣어 줘.', wire('wireWork.mcp.oauth.noRegistration'));
  const reply = await oauthNative.register(signal, meta.registrationEndpoint, redirectUri);
  if (reply.fail !== OA_FAIL.none) throw failure(reply.fail, { status: reply.status });
  return { issuer: meta.issuer, redirectUri, ...(resource ? { resource } : {}), clientId: reply.clientId, ...(reply.secret ? { clientSecret: reply.secret } : {}), registeredAt: new Date().toISOString() };
}

export function pkcePair(): { verifier: string; challenge: string } {
  const pair = oauthNative.pkce();
  if (!pair.verifier) throw new Error('random source failed');
  return { verifier: pair.verifier, challenge: pair.challenge };
}

export function newState(): string {
  const state = oauthNative.state();
  if (!state) throw new Error('random source failed');
  return state;
}

/** extraParams are preset parameters (e.g. Google refresh tokens); they cannot replace the names the app sets. */
export function authorizeUrl(p: { meta: OAuthServerMeta; clientId: string; redirectUri: string; challenge: string; state: string; scopes: string[]; resource: string; extraParams?: Record<string, string> }): string {
  const url = oauthNative.authorizeUrl(p.meta.authorizationEndpoint, p.clientId, p.redirectUri, p.challenge, p.state, p.scopes, p.resource, Object.entries(p.extraParams ?? {}).flat());
  if (!url) throw invalidUrl();
  return url;
}

function tokensOf(reply: OaToken): OAuthTokenResponse {
  if (reply.fail !== OA_FAIL.none) throw failure(reply.fail, { status: reply.status, code: reply.code });
  return {
    access: reply.access, ...(reply.refresh ? { refresh: reply.refresh } : {}),
    ...(reply.expiresIn > 0 ? { expiresIn: reply.expiresIn } : {}), ...(reply.scope ? { scope: reply.scope } : {}),
  };
}

export async function exchangeCode(p: { meta: OAuthServerMeta; clientId: string; clientSecret?: string; code: string; verifier: string; redirectUri: string; resource: string; signal: AbortSignal }): Promise<OAuthTokenResponse> {
  return tokensOf(await oauthNative.exchange(p.signal, {
    endpoint: p.meta.tokenEndpoint, code: p.code, redirectUri: p.redirectUri, clientId: p.clientId, verifier: p.verifier,
    resource: p.resource, secret: p.clientSecret ?? '',
  }));
}

export async function refreshAccess(p: { tokenEndpoint: string; clientId: string; clientSecret?: string; refresh: string; resource: string; signal: AbortSignal }): Promise<OAuthTokenResponse> {
  return tokensOf(await oauthNative.refresh(p.signal, {
    endpoint: p.tokenEndpoint, refresh: p.refresh, clientId: p.clientId, resource: p.resource, secret: p.clientSecret ?? '',
  }));
}

export async function revokeToken(p: { endpoint: string; token: string; clientId: string; clientSecret?: string }): Promise<void> {
  try { await oauthNative.revoke(p.endpoint, p.token, p.clientId, p.clientSecret ?? ''); } catch { /* Ignore revocation failures. */ }
}

// ───────────────────────── Callback URL ─────────────────────────

function parse(url: string): URL | undefined {
  try { return new URL(url); } catch { return undefined; }
}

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
