/**
 * Shared SSH values for the screens and the backend: link fields and the user, host, port and public key rules.
 * Processes, files, output judgements and the connection order are in native/processes/ssh_*.pruv; this
 * module has no processes, file I/O or node: modules.
 */

export type SshPlatform = 'posix' | 'win32';
export type SshKeyType = 'ssh-ed25519' | 'ecdsa-sha2-nistp256' | 'ssh-rsa';
export type SshFailureCode = 'auth' | 'hostkey' | 'refused' | 'timeout' | 'forward' | 'negotiate' | 'other';
export type SshOsState = 'on' | 'off' | 'missing' | 'unknown';
export type SshNetworkKind = 'public' | 'private' | 'domain';

export interface SshRoute { user: string; host: string; port: number }
export interface AuthorizedKeyEntry {
  id: string;
  name: string;
  keyType: SshKeyType;
  /** Base64 key body. The caller computes the SHA256 fingerprint. */
  fingerprintInput: string;
}

export interface SshPublicKey { type: SshKeyType; base64: string; /** One 'type base64' line without a comment */ line: string }

// ---------------------------------------------------------------------------
// Value validation
// ---------------------------------------------------------------------------

const USER_POSIX = /^[A-Za-z0-9._-]{1,64}$/;
/** Windows username without a domain. Allow letters, digits, ._- and spaces between words. */
const USER_WINDOWS = /^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$/u;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_PREFIX: Record<SshKeyType, string> = {
  'ssh-ed25519': 'AAAAC3NzaC1lZDI1NTE5',
  'ecdsa-sha2-nistp256': 'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY',
  'ssh-rsa': 'AAAAB3NzaC1yc2E',
};
/** Maximum SSH address fields (s=) per link. Also caps the receiver's address list. */
export const MAX_ROUTES = 8;

/** SSH link keys (s=address, k=host public key, sp=external listener port, tp=Tailscale listener port). */
export const SSH_LINK_KEY = { route: 's', hostKey: 'k', externalPort: 'sp', tailscalePort: 'tp' } as const;
export const SSH_LINK_KEYS: readonly string[] = Object.values(SSH_LINK_KEY);

/** Is this IPv4 address in Tailscale's 100.64.0.0/10 range? */
export function isTailscaleAddress(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 100 && b >= 64 && b <= 127;
}

/** Accepted public key types; native/processes/ssh_files.pruv reads the same list from authorized_keys. */
const KEY_TYPES = Object.keys(KEY_PREFIX) as SshKeyType[];

function isKeyType(value: unknown): value is SshKeyType {
  return typeof value === 'string' && (KEY_TYPES as string[]).includes(value);
}

export function isValidSshUser(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || value.startsWith('-')) return false;
  return USER_POSIX.test(value) || USER_WINDOWS.test(value);
}

function isIpv4(value: string): boolean {
  const parts = value.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** IPv4 or hostname including .local. Reject a leading hyphen, whitespace and colons. */
export function isValidSshHost(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false;
  if (/^[\d.]+$/.test(value)) return isIpv4(value);
  return value.split('.').every(label => HOST_LABEL.test(label));
}

export function isValidSshPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text)) return null;
  const value = Number(text);
  return isValidSshPort(value) ? value : null;
}

/** Validate one 'type base64 [comment]' line and discard the comment. Return null for multiple lines, unknown types or malformed base64. */
export function parseSshPublicKey(text: unknown): SshPublicKey | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 8192 || /[\r\n\0]/.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/);
  const type = parts[0] as SshKeyType;
  const base64 = parts[1];
  if (!isKeyType(type) || !base64 || base64.length > 8000 || !BASE64.test(base64) || base64.length % 4 !== 0) return null;
  if (!base64.startsWith(KEY_PREFIX[type])) return null;
  return { type, base64, line: `${type} ${base64}` };
}

// ---------------------------------------------------------------------------
// SSH link fields s=<user>@<address>[:<port>] (repeatable), k=<host public key>, sp=<external port>, tp=<Tailscale port>
// ---------------------------------------------------------------------------

export interface SshLinkInfo {
  routes: SshRoute[];
  hostKey: SshPublicKey | null;
  /** Receiver's external listener port (tunnel destination) */
  externalPort: number | null;
  tailscalePort: number | null;
}

export interface SshLinkParams { get(name: string): string | null; getAll(name: string): string[] }

export function formatSshRoute(route: SshRoute): string | null {
  if (!isValidSshUser(route.user) || !isValidSshHost(route.host) || !isValidSshPort(route.port)) return null;
  return route.port === 22 ? `${route.user}@${route.host}` : `${route.user}@${route.host}:${route.port}`;
}

export function parseSshRoute(text: unknown): SshRoute | null {
  if (typeof text !== 'string') return null;
  const at = text.indexOf('@');
  if (at <= 0) return null;
  const user = text.slice(0, at);
  let host = text.slice(at + 1);
  let port = 22;
  const colon = host.lastIndexOf(':');
  if (colon >= 0) {
    const parsed = parsePort(host.slice(colon + 1));
    if (parsed === null) return null;
    port = parsed;
    host = host.slice(0, colon);
  }
  return isValidSshUser(user) && isValidSshHost(host) ? { user, host, port } : null;
}

/** Parse link fields, retaining only valid values. */
export function parseSshLink(params: SshLinkParams): SshLinkInfo {
  const routes: SshRoute[] = [];
  const seen = new Set<string>();
  for (const text of params.getAll(SSH_LINK_KEY.route)) {
    const route = parseSshRoute(text);
    if (!route) continue;
    const key = `${route.user}@${route.host}:${route.port}`;
    if (seen.has(key) || routes.length >= MAX_ROUTES) continue;
    seen.add(key);
    routes.push(route);
  }
  const hostKey = parseSshPublicKey(params.get(SSH_LINK_KEY.hostKey));
  const sp = params.get(SSH_LINK_KEY.externalPort);
  const tp = params.get(SSH_LINK_KEY.tailscalePort);
  return { routes, hostKey, externalPort: sp === null ? null : parsePort(sp), tailscalePort: tp === null ? null : parsePort(tp) };
}

/** Encoded 'name=value' segments to append to the link. Omit invalid values. */
export function buildSshLinkPairs(info: { routes: SshRoute[]; hostKey: SshPublicKey | string | null; externalPort: number | null; tailscalePort: number | null }): string[] {
  const pairs: string[] = [];
  for (const route of info.routes.slice(0, MAX_ROUTES)) {
    const text = formatSshRoute(route);
    if (text) pairs.push(`${SSH_LINK_KEY.route}=${encodeURIComponent(text)}`);
  }
  const key = typeof info.hostKey === 'string' ? parseSshPublicKey(info.hostKey) : info.hostKey ? parseSshPublicKey(info.hostKey.line) : null;
  if (key) pairs.push(`${SSH_LINK_KEY.hostKey}=${encodeURIComponent(key.line)}`);
  if (isValidSshPort(info.externalPort)) pairs.push(`${SSH_LINK_KEY.externalPort}=${info.externalPort}`);
  if (isValidSshPort(info.tailscalePort)) pairs.push(`${SSH_LINK_KEY.tailscalePort}=${info.tailscalePort}`);
  return pairs;
}
