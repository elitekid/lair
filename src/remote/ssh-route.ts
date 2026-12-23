/**
 * Pure SSH route logic for link fields, tunnel arguments, known_hosts and authorized_keys entries, OS status parsing and failure classification.
 * No processes, file I/O or node: modules. Return codes only, without user-facing text.
 */

export type SshPlatform = 'posix' | 'win32';
export type SshKeyType = 'ssh-ed25519' | 'ecdsa-sha2-nistp256' | 'ssh-rsa';
export type SshFailureCode = 'auth' | 'hostkey' | 'refused' | 'timeout' | 'forward' | 'negotiate' | 'other';
export type SshOsState = 'on' | 'off' | 'missing' | 'unknown';

/** The internal gateway trusts Tailscale identity headers. Never use it as the tunnel destination. */
export const SSH_FORBIDDEN_REMOTE_PORT = 47881;

export interface SshRoute { user: string; host: string; port: number }
export interface SshPublicKey { type: SshKeyType; base64: string; /** One 'type base64' line without a comment */ line: string }

// ---------------------------------------------------------------------------
// Value validation
// ---------------------------------------------------------------------------

const USER_POSIX = /^[A-Za-z0-9._-]{1,64}$/;
/** Windows username without a domain. Allow letters, digits, ._- and spaces between words. */
const USER_WINDOWS = /^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$/u;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/;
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

/** TypeScript and Windows PowerShell (WINDOWS_KEY_LINE_MATCH_SCRIPT) share this list of accepted key types. */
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

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value);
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

// ---------------------------------------------------------------------------
// ssh arguments
// ---------------------------------------------------------------------------

export interface SshConnectInput {
  user: string;
  host: string;
  port: number;
  identityFile: string;
  knownHostsFile: string;
  /** BatchMode=yes suppresses password prompts by default. Only the initial password session uses false. */
  batchMode: boolean;
  passwordAuth: boolean;
}

export interface SshTunnelInput extends SshConnectInput {
  localPort: number;
  remotePort: number;
  /** Tailscale listener port from the link. Skip tunnel creation if it matches the destination port. */
  tailscalePort: number | null;
}

export type SshArgsResult = { ok: true; args: string[] } | { ok: false; code: 'invalid-input' | 'forbidden-remote-port' };

/** Double-quote paths in -o values to preserve spaces. Reject characters ssh interprets specially (double quotes, %, control characters). */
function quoteOptionPath(path: string): string | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024 || /["%\0\r\n]/.test(path)) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
  return `"${windows ? path.replace(/\\/g, '/') : path}"`;
}

function connectOptions(input: SshConnectInput): string[] | null {
  if (!isValidSshUser(input.user) || !isValidSshHost(input.host) || !isValidSshPort(input.port)) return null;
  const identity = quoteOptionPath(input.identityFile);
  const known = quoteOptionPath(input.knownHostsFile);
  if (!identity || !known) return null;
  return [
    '-F', 'none',
    '-o', `BatchMode=${input.batchMode ? 'yes' : 'no'}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'IdentitiesOnly=yes',
    '-o', `IdentityFile=${identity}`,
    '-o', `UserKnownHostsFile=${known}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `PasswordAuthentication=${input.passwordAuth ? 'yes' : 'no'}`,
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'ConnectTimeout=10',
  ];
}

/** Tunnel arguments for ssh. Refuse destination ports equal to tp or 47881. */
export function buildSshTunnelArgs(input: SshTunnelInput): SshArgsResult {
  if (!isValidSshPort(input.localPort) || !isValidSshPort(input.remotePort)) return { ok: false, code: 'invalid-input' };
  if (input.remotePort === SSH_FORBIDDEN_REMOTE_PORT || (input.tailscalePort !== null && input.remotePort === input.tailscalePort)) {
    return { ok: false, code: 'forbidden-remote-port' };
  }
  const options = connectOptions(input);
  if (!options) return { ok: false, code: 'invalid-input' };
  return {
    ok: true,
    args: ['-N', ...options, '-L', `127.0.0.1:${input.localPort}:127.0.0.1:${input.remotePort}`, '-p', String(input.port), `${input.user}@${input.host}`],
  };
}

/** Initial password session arguments for the caller's fixed remote command. No tunnel, -L or remote PTY. */
export function buildSshCommandArgs(input: SshConnectInput, remoteCommand: string): SshArgsResult {
  if (typeof remoteCommand !== 'string' || remoteCommand.length === 0) return { ok: false, code: 'invalid-input' };
  const options = connectOptions(input);
  if (!options) return { ok: false, code: 'invalid-input' };
  return { ok: true, args: ['-T', ...options, '-p', String(input.port), `${input.user}@${input.host}`, remoteCommand] };
}

// ---------------------------------------------------------------------------
// known_hosts · authorized_keys
// ---------------------------------------------------------------------------

/** App known_hosts entry using 'address key' for port 22 or '[address]:port key' otherwise. Invalid input yields null. */
export function buildKnownHostsLine(host: string, port: number, hostKey: string): string | null {
  const key = parseSshPublicKey(hostKey);
  if (!key || !isValidSshHost(host) || !isValidSshPort(port)) return null;
  return `${port === 22 ? host : `[${host}]:${port}`} ${key.line}`;
}

/** Forced command on the key line prevents sessions from running shells or commands. */
export function exitCommandFor(platform: SshPlatform): string {
  return platform === 'win32' ? 'cmd /c exit 0' : 'exit 0';
}

/** Format the device name as one comment token of at most 64 characters. Replace whitespace with underscores, strip controls and default to 'device'. */
export function sanitizeDeviceName(name: unknown): string {
  const text = typeof name === 'string' ? name : '';
  // eslint-disable-next-line no-control-regex
  const cleaned = Array.from(text.replace(/\s/g, '_').replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 64).join('');
  return cleaned || 'device';
}

export interface AuthorizedKeyInput {
  publicKey: string;
  deviceId: string;
  deviceName: string;
  /** Only allow -L to the receiver's external listener port. Reject 47881. */
  permitPort: number;
  platform: SshPlatform;
}

export function buildAuthorizedKeyLine(input: AuthorizedKeyInput): string | null {
  const key = parseSshPublicKey(input.publicKey);
  if (!key || !isValidDeviceId(input.deviceId) || !isValidSshPort(input.permitPort) || input.permitPort === SSH_FORBIDDEN_REMOTE_PORT) return null;
  const options = `restrict,port-forwarding,permitopen="127.0.0.1:${input.permitPort}",command="${exitCommandFor(input.platform)}"`;
  return `${options} ${key.line} lair-device:${input.deviceId} ${sanitizeDeviceName(input.deviceName)}`;
}

export interface AuthorizedKeyEntry {
  id: string;
  name: string;
  keyType: SshKeyType;
  /** Base64 key body. The caller computes the SHA256 fingerprint. */
  fingerprintInput: string;
}

/** Split on spaces and tabs outside double quotes. */
function splitOutsideQuotes(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (ch === '\\' && line.charAt(i + 1) === '"') { current += '\\"'; i += 1; continue; }
    if (ch === '"') { quoted = !quoted; current += ch; continue; }
    if (!quoted && (ch === ' ' || ch === '\t')) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseAuthorizedLine(line: string): AuthorizedKeyEntry | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const tokens = splitOutsideQuotes(trimmed);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const type = tokens[i] as SshKeyType;
    const base64 = tokens[i + 1] ?? '';
    if (!isKeyType(type) || !BASE64.test(base64)) continue;
    const comment = tokens.slice(i + 2);
    const marker = comment[0];
    if (!marker || !marker.startsWith('lair-device:')) return null;
    const id = marker.slice('lair-device:'.length);
    if (!isValidDeviceId(id)) return null;
    return { id, name: comment.slice(1).join(' '), keyType: type, fingerprintInput: base64 };
  }
  return null;
}

/** Read only authorized_keys entries marked lair-device: and leave unmarked user entries untouched. */
export function parseAuthorizedKeyLines(text: string): AuthorizedKeyEntry[] {
  const entries: AuthorizedKeyEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const entry = parseAuthorizedLine(line);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Remove only lines marked lair-device:<id>, preserving other lines and line endings. */
export function removeAuthorizedKeyLines(text: string, deviceId: string): { text: string; removed: number } {
  if (!isValidDeviceId(deviceId)) return { text, removed: 0 };
  const kept: string[] = [];
  let removed = 0;
  for (const line of text.split('\n')) {
    const entry = parseAuthorizedLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (entry && entry.id === deviceId) { removed += 1; continue; }
    kept.push(line);
  }
  return { text: kept.join('\n'), removed };
}

/**
 * Elevated PowerShell handles the Windows administrator key file without passing contents to the unelevated process.
 * Mirror parseAuthorizedLine and removeAuthorizedKeyLines by splitting outside quotes and matching only an exact lair-device:<id> first comment token after the first key type and base64 pair.
 * The caller supplies the validated device ID in $id.
 */
export const WINDOWS_KEY_LINE_MATCH_SCRIPT: readonly string[] = [
  'function Test-LairKeyLine([string]$line, [string]$id) {',
  '  $text = $line.Trim()',
  "  if (-not $text -or $text.StartsWith('#')) { return $false }",
  '  $tokens = @([regex]::Matches($text, \'(?:\\\\"|"(?:\\\\"|[^"])*(?:"|$)|[^\\s"])+\') | ForEach-Object { $_.Value })',
  '  for ($i = 0; $i -lt $tokens.Count - 1; $i++) {',
  `    if (@(${KEY_TYPES.map(type => `'${type}'`).join(', ')}) -ccontains $tokens[$i] -and $tokens[$i + 1] -match '${BASE64.source}') {`,
  "      return ($i + 2 -lt $tokens.Count) -and ($tokens[$i + 2] -ceq ('lair-device:' + $id))",
  '    }',
  '  }',
  '  return $false',
  '}',
];

/**
 * Restrict administrators_authorized_keys to FullControl for SYSTEM and Administrators. Disable inheritance and remove all existing explicit permissions.
 * Read the ACL back and throw unless only those two SIDs remain. pathVar names a PowerShell variable such as '$path'.
 */
export function windowsAdminAclScript(pathVar: string): string[] {
  return [
    '$aclNew = New-Object System.Security.AccessControl.FileSecurity',
    '$aclNew.SetAccessRuleProtection($true, $false)',
    "foreach ($sid in @('S-1-5-32-544', 'S-1-5-18')) { $aclNew.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'Allow'))) }",
    `Set-Acl -LiteralPath ${pathVar} -AclObject $aclNew`,
    `$aclNow = Get-Acl -LiteralPath ${pathVar}`,
    '$aclSids = @($aclNow.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)',
    "if (-not $aclNow.AreAccessRulesProtected -or $aclSids.Count -ne 2 -or ($aclSids -notcontains 'S-1-5-32-544') -or ($aclSids -notcontains 'S-1-5-18')) { throw 'acl' }",
  ];
}

// ---------------------------------------------------------------------------
// Parse OS SSH server status
// ---------------------------------------------------------------------------

/** Windows Get-Service sshd | ConvertTo-Json output may include errors. Status 4 or Running indicates an active service. */
export function parseWindowsSshdService(output: string): SshOsState {
  const text = output.trim();
  if (!text) return 'unknown';
  if (/Cannot find any service|NoServiceFoundForGivenName|ObjectNotFound/i.test(text)) return 'missing';
  try {
    const parsed: unknown = JSON.parse(text);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const status = first && typeof first === 'object' ? (first as { Status?: unknown }).Status : undefined;
    const value = typeof status === 'string' ? status.toLowerCase() : status;
    if (value === 4 || value === 'running') return 'on';
    if (value === 1 || value === 'stopped' || value === 7 || value === 'paused') return 'off';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export type SshNetworkKind = 'public' | 'private' | 'domain';
export interface SshFirewallJudgement { firewall: 'ok' | 'blocked' | 'unknown'; blockedProfiles: SshNetworkKind[] }

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Accept single objects emitted by PowerShell for one-element arrays. Return an empty array for other non-array values. */
function recordListOf(value: unknown): Array<Record<string, unknown>> {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  return list.map(recordOf).filter((item): item is Record<string, unknown> => item !== null);
}

/** Parse JSON from the first '{' through the last '}' in possibly combined stdout and stderr. Return undefined on failure. */
function parseJsonObject(output: string): unknown {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) return undefined;
  try { return JSON.parse(output.slice(start, end + 1)); } catch { return undefined; }
}

/**
 * Extract the service from a single PowerShell status response { service, serviceError, profiles, rule, firewall } for parseWindowsSshdService.
 * Fall back to treating the entire output as service text for non-JSON responses.
 */
export function parseWindowsSshStateOutput(output: string): SshOsState {
  const root = recordOf(parseJsonObject(output));
  if (!root || !('service' in root || 'serviceError' in root)) return parseWindowsSshdService(output);
  if (root.service !== null && root.service !== undefined) return parseWindowsSshdService(JSON.stringify(root.service));
  return parseWindowsSshdService(typeof root.serviceError === 'string' ? root.serviceError : '');
}

const NETWORK_KIND_OF_CATEGORY: Record<string, SshNetworkKind> = { public: 'public', private: 'private', domainauthenticated: 'domain' };

/**
 * Determine whether Windows Firewall allows SSH port 22 on current networks from status JSON. Return codes only.
 * Prefer profiles with IPv4 or IPv6 Connectivity 'Internet' to avoid offline virtual adapters. Fall back to all connected profiles. Missing profiles or invalid JSON yield unknown.
 * A network category passes if its firewall profile is off or an enabled Allow rule covers Any or names the category.
 * If a category fails but rule lookup failed (ruleError) or firewall profiles were unreadable, return unknown.
 */
export function judgeWindowsSshFirewall(jsonText: string): SshFirewallJudgement {
  const unknown: SshFirewallJudgement = { firewall: 'unknown', blockedProfiles: [] };
  const root = recordOf(parseJsonObject(jsonText));
  if (!root) return unknown;
  const connections = recordListOf(root.profiles);
  const internet = connections.filter(item => item.IPv4Connectivity === 'Internet' || item.IPv6Connectivity === 'Internet');
  const considered = internet.length > 0 ? internet : connections;
  const kinds: SshNetworkKind[] = [];
  for (const item of considered) {
    const category = typeof item.NetworkCategory === 'string' ? item.NetworkCategory.toLowerCase() : '';
    const kind = NETWORK_KIND_OF_CATEGORY[category];
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  }
  if (kinds.length === 0) return unknown;

  const rule = recordOf(root.rule);
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const ruleOn = rule !== null && text(rule.Enabled).toLowerCase() === 'true' && text(rule.Action).toLowerCase() === 'allow';
  const ruleNames = rule ? text(rule.Profile).toLowerCase().split(/[\s,]+/).filter(Boolean) : [];
  const firewallProfiles = recordListOf(root.firewall);

  const blocked = kinds.filter(kind => {
    const own = firewallProfiles.find(item => text(item.Name).toLowerCase() === kind);
    if (own && (own.Enabled === false || text(own.Enabled).toLowerCase() === 'false')) return false;
    return !(ruleOn && (ruleNames.includes('any') || ruleNames.includes(kind)));
  });
  if (blocked.length === 0) return { firewall: 'ok', blockedProfiles: [] };
  // A failed rule query differs from a missing rule. Neither query errors nor unreadable firewall profiles prove blocking.
  const firewallUnread = !Array.isArray(root.firewall) && recordOf(root.firewall) === null;
  if (root.ruleError === true || firewallUnread) return unknown;
  return { firewall: 'blocked', blockedProfiles: blocked };
}

/** Linux systemctl is-active ssh.socket ssh sshd emits one line per unit. Any active unit counts. */
export function parseSystemctlIsActive(output: string): SshOsState {
  const words = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (words.length === 0) return 'unknown';
  if (words.includes('active')) return 'on';
  if (words.some(word => word === 'inactive' || word === 'failed' || word === 'activating' || word === 'deactivating')) return 'off';
  return 'unknown';
}

/** Find installed Linux units in ssh.socket, ssh.service, sshd.service order from systemctl list-unit-files ssh.socket ssh.service sshd.service --no-legend. */
export function parseSystemdSshUnits(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const name = line.trim().split(/\s+/)[0];
    if (name === 'ssh.socket' || name === 'ssh.service' || name === 'sshd.service') found.add(name);
  }
  return ['ssh.socket', 'ssh.service', 'sshd.service'].filter(unit => found.has(unit));
}

/** macOS launchctl print system/com.openssh.sshd exits with 0 when enabled or 113 when disabled (service absent). */
export function parseLaunchctlSshd(exitCode: number | null): SshOsState {
  if (exitCode === 0) return 'on';
  if (exitCode === 113) return 'off';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Classify ssh failures from stderr using codes only
// ---------------------------------------------------------------------------

export function classifySshFailure(stderr: string): SshFailureCode {
  const text = stderr ?? '';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return 'hostkey';
  if (/forwarding failed|Address already in use|open failed|cannot listen to port|Could not request local forwarding/i.test(text)) return 'forward';
  if (/Permission denied|Too many authentication failures/i.test(text)) return 'auth';
  if (/Connection refused/i.test(text)) return 'refused';
  // The SSH server was reachable but negotiation failed. Switching networks will not help.
  if (/Unable to negotiate|no matching (key exchange|host key type|cipher|MAC)|kex_exchange_identification|Connection (closed|reset) by/i.test(text)) return 'negotiate';
  if (/timed out|timeout/i.test(text)) return 'timeout';
  return 'other';
}
