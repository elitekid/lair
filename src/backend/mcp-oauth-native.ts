// MCP login requests and addresses built in native/checkpoints/mcp_oauth.pruv.
import { network, type NetworkSettings as OaNet } from '../host/network';
import { checkpoints } from './checkpoint-native';
import type { Stop } from './github-native';

/** fail: OA_FAIL. supported and scopes are lists, the other texts "" when absent. */
export interface OaDiscovery {
  fail: number; resource: string; issuer: string; authorization: string; token: string; registration: string; revocation: string;
  issParameter: boolean; supported: string[]; scopes: string[];
}
export interface OaClient { fail: number; status: number; clientId: string; secret: string }
/** code is the server's error code when it is safe to show. expiresIn is 0 when the server gives none. */
export interface OaToken { fail: number; status: number; code: string; access: string; refresh: string; scope: string; expiresIn: number }

interface OauthNative {
  PruvCancel: new () => Stop;
  oaDiscover(flag: Stop, net: OaNet, mcpUrl: string, hint: string): Promise<OaDiscovery>;
  oaRegister(flag: Stop, net: OaNet, endpoint: string, redirectUri: string): Promise<OaClient>;
  oaExchange(flag: Stop, net: OaNet, endpoint: string, code: string, redirectUri: string, clientId: string, verifier: string, resource: string, secret: string): Promise<OaToken>;
  oaRefresh(flag: Stop, net: OaNet, endpoint: string, refresh: string, clientId: string, resource: string, secret: string): Promise<OaToken>;
  oaRevoke(flag: Stop, net: OaNet, endpoint: string, token: string, clientId: string, secret: string): Promise<number>;
  oaCanonical(url: string): string;
  oaLoopbackHttp(url: string): boolean;
  oaAuthorizeUrl(endpoint: string, clientId: string, redirectUri: string, challenge: string, state: string, scopes: string[], resource: string, extra: string[]): string;
  oaPkce(): { verifier: string; challenge: string };
  oaState(): string;
}

export const OA_FAIL = {
  none: 0, insecure: 1, cancelled: 2, timeout: 3, connect: 4, redirect: 5, tooLarge: 6, read: 7, issuer: 8, noPkce: 9,
  noMetadata: 10, resource: 11, registration: 12, invalidGrant: 13, refused: 14, noAccess: 15, tokenType: 16, badUrl: 17,
} as const;

const native = (): OauthNative => checkpoints() as unknown as OauthNative;

/** Run one request under a stop flag that follows signal. */
async function stoppable<T>(signal: AbortSignal | undefined, run: (flag: Stop, net: OaNet) => Promise<T>): Promise<T> {
  const flag = new (native().PruvCancel)();
  const stop = () => flag.cancel();
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  try { return await run(flag, network()); } finally { signal?.removeEventListener('abort', stop); }
}

export const oauthNative = {
  discover: (signal: AbortSignal, mcpUrl: string, hint: string): Promise<OaDiscovery> =>
    stoppable(signal, (flag, net) => native().oaDiscover(flag, net, mcpUrl, hint)),
  register: (signal: AbortSignal, endpoint: string, redirectUri: string): Promise<OaClient> =>
    stoppable(signal, (flag, net) => native().oaRegister(flag, net, endpoint, redirectUri)),
  exchange: (signal: AbortSignal, p: { endpoint: string; code: string; redirectUri: string; clientId: string; verifier: string; resource: string; secret: string }): Promise<OaToken> =>
    stoppable(signal, (flag, net) => native().oaExchange(flag, net, p.endpoint, p.code, p.redirectUri, p.clientId, p.verifier, p.resource, p.secret)),
  refresh: (signal: AbortSignal, p: { endpoint: string; refresh: string; clientId: string; resource: string; secret: string }): Promise<OaToken> =>
    stoppable(signal, (flag, net) => native().oaRefresh(flag, net, p.endpoint, p.refresh, p.clientId, p.resource, p.secret)),
  revoke: (endpoint: string, token: string, clientId: string, secret: string): Promise<number> =>
    stoppable(undefined, (flag, net) => native().oaRevoke(flag, net, endpoint, token, clientId, secret)),
  canonical: (url: string): string => native().oaCanonical(url),
  loopbackHttp: (url: string): boolean => native().oaLoopbackHttp(url),
  authorizeUrl: (endpoint: string, clientId: string, redirectUri: string, challenge: string, state: string, scopes: string[], resource: string, extra: string[]): string =>
    native().oaAuthorizeUrl(endpoint, clientId, redirectUri, challenge, state, scopes, resource, extra),
  pkce: (): { verifier: string; challenge: string } => native().oaPkce(),
  state: (): string => native().oaState(),
};
