/**
 * Each route has its own identity rules and must listen on a separate port.
 * - Tailscale trusts Tailscale-User-Login from Serve. Serve strips incoming identity headers and adds them only for tailnet requests.
 *   Funnel requests get Tailscale-Funnel-Request instead (see addTailscaleIdentityHeaders in Tailscale ipn/ipnlocal/serve.go).
 * - The public Cloudflare port skips Access verification and uses the edge-provided CF-Connecting-IP only to throttle failures.
 * Both ports bind to 127.0.0.1, so only the route programs and local processes can supply these headers.
 */
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Tunnel } from './shared';

export interface TunnelIdentity {
  tunnel: Tunnel;
  /** Route identity saved with the device (Tailscale login, absent for Cloudflare). */
  identity: string | null;
  /** Lowercase Tailscale login for owner checks. */
  login: string | null;
  /** Request through Tailscale Funnel without an identity. */
  funnel: boolean;
  /** Cloudflare edge client IP for throttling failures, or null for malformed IPs. */
  source: string | null;
}

function header(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
  return typeof value === 'string' ? value : null;
}

export function tailscaleIdentity(request: IncomingMessage): TunnelIdentity {
  const funnel = request.headers['tailscale-funnel-request'] !== undefined;
  const login = funnel ? null : header(request, 'tailscale-user-login')?.trim().toLowerCase() || null;
  return { tunnel: 'tailscale', identity: login ? `tailscale:${login}` : null, login, funnel, source: null };
}

/** With trustIpHeader false (custom HTTPS proxy), ignore the header and leave the source unknown (null). */
export function cloudflareIdentity(request: IncomingMessage, trustIpHeader = true): TunnelIdentity {
  if (!trustIpHeader) return { tunnel: 'cloudflare', identity: null, login: null, funnel: false, source: null };
  const ip = header(request, 'cf-connecting-ip')?.trim() ?? '';
  return { tunnel: 'cloudflare', identity: null, login: null, funnel: false, source: isIP(ip) ? ip.toLowerCase() : null };
}
