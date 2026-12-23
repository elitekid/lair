/**
 * Pure Cloudflare routing logic without Node or Electron imports.
 * Covers pinned releases, assets, cloudflared arguments, config.yml, output parsing, names, child environments and failure classification.
 * Unrecognized output yields 'unknown' or null without assuming ownership or success. Keep cert apiToken and token secrets transient.
 */
import type { RemoteCloudflareCode, RemoteCloudflareMode } from './shared';

export const CLOUDFLARED_VERSION = '2026.10.7';
/** Require the app download if the binary on PATH or in a standard location predates this version. */
export const CLOUDFLARED_MIN_VERSION = '2025.1.0';

export interface CloudflaredAsset {
  /** Release asset filename. */
  name: string;
  sha256: string;
  url: string;
  /** tgz extracts to one cloudflared binary via system tar. A raw asset is already executable. */
  packaging: 'tgz' | 'raw';
  /** Filename of the app's copy. */
  binaryName: string;
}

const RELEASE_BASE = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/`;

/** Pinned releases with asset digests verified via the GitHub API for 2026.10.7. Review changes at release time. */
const ASSETS: Readonly<Record<string, { name: string; sha256: string; packaging: 'tgz' | 'raw'; exe: boolean }>> = {
  'darwin-x64': { name: 'cloudflared-darwin-amd64.tgz', sha256: '02f3edfd87684dd5b705607688e4eb4b323f6e777b81e7b3a85af556aa356848', packaging: 'tgz', exe: false },
  'darwin-arm64': { name: 'cloudflared-darwin-arm64.tgz', sha256: '3586ccf397e98e5f437e60e7c307ca6ac463e110580503af8bb8e6f9ebf831bd', packaging: 'tgz', exe: false },
  'win32-x64': { name: 'cloudflared-windows-amd64.exe', sha256: '2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343', packaging: 'raw', exe: true },
  // No Windows arm64 asset is available. Use amd64 under Windows 11 emulation.
  'win32-arm64': { name: 'cloudflared-windows-amd64.exe', sha256: '2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343', packaging: 'raw', exe: true },
  'linux-x64': { name: 'cloudflared-linux-amd64', sha256: '1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872', packaging: 'raw', exe: false },
  'linux-arm64': { name: 'cloudflared-linux-arm64', sha256: '3df43aedc9ff291d1735b5cb576cb97e0b157488796db2e32b28aecabb445775', packaging: 'raw', exe: false },
};

/** Select by process.platform and process.arch, returning null for unsupported-platform. */
export function pickCloudflaredAsset(platform: string, arch: string): CloudflaredAsset | null {
  const row = ASSETS[`${platform}-${arch}`];
  if (!row) return null;
  return { name: row.name, sha256: row.sha256, url: RELEASE_BASE + row.name, packaging: row.packaging, binaryName: row.exe ? 'cloudflared.exe' : 'cloudflared' };
}

/** Extract the version from cloudflared --version output ('cloudflared version 2026.10.7 (built ...)') or return null. */
export function parseCloudflaredVersion(output: string): string | null {
  const match = /version\s+(\d+\.\d+\.\d+)/i.exec(output);
  return match ? match[1] ?? null : null;
}

function versionParts(version: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** True if a is at least b. Malformed versions return false. */
export function versionAtLeast(a: string, b: string): boolean {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Arguments must never allow overwrites (--overwrite-dns, -f or --force).
// ---------------------------------------------------------------------------

export function loginArgs(): string[] { return ['tunnel', 'login']; }

export function createArgs(certPath: string, credentialsFile: string, name: string): string[] {
  return ['tunnel', '--origincert', certPath, 'create', '--credentials-file', credentialsFile, '-o', 'json', name];
}

export function routeDnsArgs(certPath: string, tunnelId: string, fqdn: string): string[] {
  return ['tunnel', '--origincert', certPath, 'route', 'dns', tunnelId, fqdn];
}

export function deleteArgs(certPath: string, tunnelId: string): string[] {
  return ['tunnel', '--origincert', certPath, 'delete', tunnelId];
}

/** Run a named tunnel with app-specific configuration. */
export function runArgs(options: { metricsPort: number; configPath: string; tunnelId: string }): string[] {
  return ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--metrics', `127.0.0.1:${options.metricsPort}`, '--config', options.configPath, 'run', options.tunnelId];
}

/** Run with a token supplied via the TUNNEL_TOKEN environment variable. Keep it out of arguments. */
export function runTokenArgs(options: { metricsPort: number }): string[] {
  return ['tunnel', '--no-autoupdate', '--loglevel', 'info', '--metrics', `127.0.0.1:${options.metricsPort}`, 'run'];
}

/** App-specific config.yml uses YAML-compatible JSON quoting to preserve backslashes and spaces in paths. */
export function configYaml(options: { tunnelId: string; credentialsFile: string; hostname: string; externalPort: number }): string {
  return [
    `tunnel: ${options.tunnelId}`,
    `credentials-file: ${JSON.stringify(options.credentialsFile)}`,
    'no-autoupdate: true',
    'ingress:',
    `  - hostname: ${JSON.stringify(options.hostname)}`,
    `    service: http://127.0.0.1:${options.externalPort}`,
    '  - service: http_status:404',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isTunnelId(value: unknown): value is string { return typeof value === 'string' && UUID.test(value); }

/** Login URL from tunnel login stderr or stdout, or null if missing. Keep in memory only and never log it. */
export function parseLoginUrl(text: string): string | null {
  const match = /https:\/\/dash\.cloudflare\.com\/argotunnel[^\s"'<>]*/.exec(text);
  return match ? match[0] : null;
}

/** Revalidate the URL before reopening it. Allow only HTTPS Cloudflare dashboard URLs. */
export function isLoginUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'dash.cloudflare.com' && url.pathname.startsWith('/argotunnel');
  } catch { return false; }
}

/** Tunnel ID from tunnel create -o json stdout. Return null for invalid JSON or a non-UUID ID. */
export function parseCreateId(stdout: string): string | null {
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stdout.slice(start, end + 1)) as { id?: unknown };
    return isTunnelId(parsed.id) ? parsed.id.toLowerCase() : null;
  } catch { return null; }
}

/** TunnelID from tunnel-<UUID>.json credentials, used only if parsing create output fails. */
export function parseCredentialsTunnelId(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { TunnelID?: unknown };
    return isTunnelId(parsed.TunnelID) ? parsed.TunnelID.toLowerCase() : null;
  } catch { return null; }
}

export type RouteDnsResult = 'new' | 'unchanged' | 'updated' | 'unknown';

/**
 * Parse the result and FQDN of a successful route dns command. Only known messages count. Other formats yield 'unknown'.
 * Recognize 'Added CNAME <fqdn> which will route to this tunnel' (new), '<fqdn> is already configured to route to your tunnel' (unchanged), and 'Updated CNAME <fqdn> ...' (updated).
 * An unexpected FQDN yields 'unknown' and establishes no ownership.
 */
export function parseRouteDns(output: string, expectedFqdn: string): { result: RouteDnsResult; fqdn: string | null } {
  const expected = expectedFqdn.toLowerCase();
  const added = /\bAdded CNAME\s+(\S+)/i.exec(output);
  if (added) return fqdnMatches('new', added[1], expected);
  const updated = /\bUpdated CNAME\s+(\S+)/i.exec(output);
  if (updated) return fqdnMatches('updated', updated[1], expected);
  const same = /(\S+)\s+is already configured to route to your tunnel/i.exec(output);
  if (same) return fqdnMatches('unchanged', same[1], expected);
  return { result: 'unknown', fqdn: null };
}

function fqdnMatches(result: RouteDnsResult, found: string | undefined, expected: string): { result: RouteDnsResult; fqdn: string | null } {
  const name = (found ?? '').replace(/[.,;]+$/, '').toLowerCase();
  return name === expected ? { result, fqdn: name } : { result: 'unknown', fqdn: name || null };
}

export interface OriginCert { zoneId: string; accountId: string; apiToken: string }

/**
 * Parse zoneID, accountID and apiToken from cert.pem (base64 JSON under '-----BEGIN ARGO TUNNEL TOKEN-----'). Return null on malformed input.
 * apiToken grants account-wide tunnel management. Keep it out of logs, operation results and state files.
 */
export function parseOriginCert(text: string): OriginCert | null {
  const match = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/.exec(text);
  if (!match) return null;
  const body = (match[1] ?? '').replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/=_-]+$/.test(body)) return null;
  const json = decodeBase64Json(body);
  if (!json) return null;
  const { zoneID, accountID, apiToken } = json as { zoneID?: unknown; accountID?: unknown; apiToken?: unknown };
  if (typeof zoneID !== 'string' || typeof accountID !== 'string' || typeof apiToken !== 'string') return null;
  if (!zoneID || !accountID || !apiToken) return null;
  return { zoneId: zoneID, accountId: accountID, apiToken };
}

function decodeBase64Json(body: string): Record<string, unknown> | null {
  try {
    const normal = body.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

/** Validate the dashboard tunnel token (base64 JSON with account a, tunnel ID t and secret s). Return only the two nonsecret fields. */
export function parseTunnelToken(token: string): { accountId: string; tunnelId: string } | null {
  const body = token.replace(/\s+/g, '');
  if (!body || body.length > 4096 || !/^[A-Za-z0-9+/=_-]+$/.test(body)) return null;
  const json = decodeBase64Json(body);
  if (!json) return null;
  const { a, t, s } = json as { a?: unknown; t?: unknown; s?: unknown };
  if (typeof a !== 'string' || !a || typeof s !== 'string' || !s || !isTunnelId(t)) return null;
  return { accountId: a, tunnelId: t.toLowerCase() };
}

// ---------------------------------------------------------------------------
// Cloudflare management API request construction and response parsing. The desktop sends requests.
// ---------------------------------------------------------------------------

const API_BASE = 'https://api.cloudflare.com/client/v4/zones/';

export function zoneUrl(zoneId: string): string { return `${API_BASE}${encodeURIComponent(zoneId)}`; }

export function dnsListUrl(zoneId: string, fqdn: string): string {
  return `${API_BASE}${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(fqdn)}`;
}

export function dnsRecordUrl(zoneId: string, recordId: string): string {
  return `${API_BASE}${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`;
}

/** CNAME target for the tunnel. */
export function tunnelCnameTarget(tunnelId: string): string { return `${tunnelId.toLowerCase()}.cfargotunnel.com`; }

/** Domain name from GET zones/<id>, or null for an invalid response. */
export function parseZoneName(json: unknown): string | null {
  const name = ((json as { result?: { name?: unknown } } | null)?.result)?.name;
  return typeof name === 'string' && isDomainName(name.trim().toLowerCase()) ? name.trim().toLowerCase() : null;
}

export interface DnsRecordRow { id: string; name: string; content: string }

/** Records from GET dns_records, skipping malformed rows. */
export function parseDnsRecords(json: unknown): DnsRecordRow[] {
  const rows = (json as { result?: unknown } | null)?.result;
  if (!Array.isArray(rows)) return [];
  const out: DnsRecordRow[] = [];
  for (const row of rows) {
    const { id, name, content } = (row ?? {}) as { id?: unknown; name?: unknown; content?: unknown };
    if (typeof id === 'string' && typeof name === 'string' && typeof content === 'string') out.push({ id, name, content });
  }
  return out;
}

/** Delete only if the current record name matches this address and its target matches this tunnel. */
export function dnsRecordIsOurs(row: DnsRecordRow, fqdn: string, tunnelId: string): boolean {
  return row.name.toLowerCase().replace(/\.$/, '') === fqdn.toLowerCase() && row.content.toLowerCase().replace(/\.$/, '') === tunnelCnameTarget(tunnelId);
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** DNS label of 1–63 lowercase letters, digits or hyphens, with no leading or trailing hyphen. */
export function isSubdomainLabel(name: string): boolean { return typeof name === 'string' && LABEL.test(name); }

/** Dot-separated domain with at least two labels, up to 253 characters total and 63 per label. */
export function isDomainName(value: string): boolean {
  if (typeof value !== 'string' || value.length < 3 || value.length > 253) return false;
  const labels = value.split('.');
  return labels.length >= 2 && labels.every(label => LABEL.test(label));
}

/** Shared UI and desktop public hostname check. Require at least two labels, up to 253 characters total and 63 per label. */
export function isPublicHostname(host: string): boolean { return isDomainName(host); }

/** Normalize a user-supplied domain or public hostname to lowercase and return null if invalid. */
export function cleanDomain(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase().replace(/\.$/, '');
  return isDomainName(text) ? text : null;
}

/** Default label is lair-<sanitized computer name>-<first 4 hostId characters>, capped at 63 characters. */
export function defaultSubdomain(computerName: string, hostId: string): string {
  const suffix = hostId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4);
  const tail = suffix ? `-${suffix}` : '';
  const room = 63 - 'lair-'.length - tail.length;
  const cleaned = computerName.toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, room).replace(/-+$/g, '');
  return `lair-${cleaned || 'pc'}${tail}`;
}

export function fqdnOf(subdomain: string, zone: string): string { return `${subdomain}.${zone}`; }

// ---------------------------------------------------------------------------
// Child environment cleanup
// ---------------------------------------------------------------------------

/**
 * For every cloudflared child, strip inherited TUNNEL_*, CLOUDFLARED_* and NO_AUTOUPDATE case-insensitively and point HOME and USERPROFILE to the app directory.
 * Add extra entries such as TUNNEL_TOKEN after cleanup. Drop entries without values.
 */
export function cleanChildEnv(base: Readonly<Record<string, string | undefined>>, home: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('TUNNEL_') || upper.startsWith('CLOUDFLARED_') || upper === 'NO_AUTOUPDATE') continue;
    if (upper === 'HOME' || upper === 'USERPROFILE') continue;
    out[key] = value;
  }
  out.HOME = home;
  out.USERPROFILE = home;
  return { ...out, ...extra };
}

// ---------------------------------------------------------------------------
// Readiness (/ready) and failure classification
// ---------------------------------------------------------------------------

/** Active edge connections from cloudflared /ready. Return readyConnections for HTTP 200 when present, otherwise null (unready or unknown format). */
export function parseReady(status: number, body: string): number | null {
  if (status !== 200) return null;
  try {
    const parsed = JSON.parse(body) as { readyConnections?: unknown };
    return typeof parsed.readyConnections === 'number' && Number.isFinite(parsed.readyConnections) ? Math.max(0, Math.floor(parsed.readyConnections)) : null;
  } catch { return null; }
}

export type CloudflaredStep = 'login' | 'create' | 'route' | 'delete' | 'run' | 'other';

/** Treat a failed delete as success if the tunnel was already deleted. */
export function isTunnelGone(stderr: string): boolean { return /not found|does not exist|no such tunnel|tunnel.*(?:was|is) not/i.test(stderr); }

const FAILURE_RULES: ReadonlyArray<{ test: RegExp; code: RemoteCloudflareCode; steps?: readonly CloudflaredStep[] }> = [
  { test: /already exists.*(?:tunnel|name)|tunnel with name .* already exists|tunnel.*name.*already/i, code: 'name-taken', steps: ['create'] },
  { test: /record with that host already exists|already exists|code:\s*1003|CNAME.*already/i, code: 'dns-conflict', steps: ['route'] },
  { test: /active connection|cleanup-connections|still has connection|in use by/i, code: 'delete-busy', steps: ['delete'] },
  { test: /Invalid tunnel secret|invalid.*token|tunnel token.*(?:invalid|malformed)|Unauthorized: Invalid/i, code: 'token-invalid', steps: ['run'] },
  { test: /Cannot determine default origin certificate|Error locating origin cert|origin cert.*(?:not found|no such file)|cert\.pem.*(?:not found|no such file)/i, code: 'login-needed' },
  { test: /error parsing.*cert|invalid.*origin cert|origin cert.*(?:invalid|malformed|corrupt)|failed to parse.*cert/i, code: 'cert-invalid' },
  { test: /\b(?:401|403)\b|Authentication error|not authorized|Forbidden|permission denied|Unauthorized/i, code: 'permission' },
  { test: /Unable to establish connection|no more connections|failed to connect to the edge|edge.*(?:unreachable|unavailable)|Register tunnel error/i, code: 'edge-down', steps: ['run'] },
  { test: /no such host|dial tcp|i\/o timeout|connection refused|network is unreachable|TLS handshake|context deadline exceeded|ENOTFOUND|ETIMEDOUT/i, code: 'network' },
];

/**
 * Map stderr to a failure code. Expose only the code and select the fallback by step.
 * Unrecognized text uses the step default (login-failed, create-failed, route-failed, delete-failed or failed).
 */
export function classifyCloudflaredFailure(stderr: string, step: CloudflaredStep = 'other'): RemoteCloudflareCode {
  for (const rule of FAILURE_RULES) {
    if (rule.steps && !rule.steps.includes(step)) continue;
    if (rule.test.test(stderr)) return rule.code;
  }
  switch (step) {
    case 'login': return 'login-failed';
    case 'create': return 'create-failed';
    case 'route': return 'route-failed';
    case 'delete': return 'delete-failed';
    default: return 'failed';
  }
}

/** Stop supervisor retries for persistent failures due to invalid tokens or permissions. */
export function isPermanentRunCode(code: string): boolean {
  return code === 'token-invalid' || code === 'permission' || code === 'login-needed' || code === 'cert-invalid';
}

// ---------------------------------------------------------------------------
// App-specific state (state.json contains no secrets)
// ---------------------------------------------------------------------------

export interface CloudflareState {
  version: 1;
  mode: RemoteCloudflareMode | null;
  accountId: string | null;
  zoneId: string | null;
  zone: string | null;
  tunnelId: string | null;
  tunnelName: string | null;
  hostname: string | null;
  stage: 'none' | 'created' | 'routed';
  dnsOwned: boolean;
  dnsRecordId: string | null;
  desiredRunning: boolean;
  pending: RemoteCloudflareCode | null;
  /** Temporary filename used by create for credentials inside the app directory until moved. Store only the name. */
  credentialsTemp: string | null;
}

export function emptyCloudflareState(): CloudflareState {
  return { version: 1, mode: null, accountId: null, zoneId: null, zone: null, tunnelId: null, tunnelName: null, hostname: null,
    stage: 'none', dnsOwned: false, dnsRecordId: null, desiredRunning: false, pending: null, credentialsTemp: null };
}

const PENDING_CODES: ReadonlySet<string> = new Set(['dns-cleanup-failed', 'delete-failed', 'delete-busy', 'create-failed']);
const CREDENTIALS_TEMP = /^tunnel-pending-[0-9a-f]{12}\.json$/;

function textOrNull(value: unknown, max: number): string | null { return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null; }

/** Validate state read from disk, clearing individual malformed fields. */
export function readCloudflareState(raw: unknown): CloudflareState {
  const base = emptyCloudflareState();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const value = raw as Record<string, unknown>;
  const tunnelId = isTunnelId(value.tunnelId) ? value.tunnelId.toLowerCase() : null;
  const stage = value.stage === 'created' || value.stage === 'routed' ? value.stage : 'none';
  return {
    version: 1,
    mode: value.mode === 'named' || value.mode === 'token' ? value.mode : null,
    accountId: textOrNull(value.accountId, 128),
    zoneId: textOrNull(value.zoneId, 128),
    zone: cleanDomain(value.zone),
    tunnelId,
    tunnelName: textOrNull(value.tunnelName, 253),
    hostname: cleanDomain(value.hostname),
    stage: tunnelId ? stage : 'none',
    dnsOwned: value.dnsOwned === true && tunnelId !== null,
    dnsRecordId: textOrNull(value.dnsRecordId, 128),
    desiredRunning: value.desiredRunning === true,
    pending: typeof value.pending === 'string' && PENDING_CODES.has(value.pending) ? value.pending as RemoteCloudflareCode : null,
    credentialsTemp: tunnelId && typeof value.credentialsTemp === 'string' && CREDENTIALS_TEMP.test(value.credentialsTemp) ? value.credentialsTemp : null,
  };
}
