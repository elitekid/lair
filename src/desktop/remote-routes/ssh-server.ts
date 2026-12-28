/**
 * Manage the host OS SSH server, status, activation, public host key, username and LAN addresses.
 * List, add and remove Lair device keys in authorized_keys. Return only codes without UI text.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  buildAuthorizedKeyLine, isTailscaleAddress, isValidDeviceId, isValidSshHost, MAX_ROUTES, parseLaunchctlSshd, parseSshPublicKey,
  judgeWindowsSshFirewall, parseSystemctlIsActive, parseSystemdSshUnits, parseWindowsSshStateOutput, windowsAdminAclScript, WINDOWS_KEY_LINE_MATCH_SCRIPT,
  type AuthorizedKeyEntry, type SshFirewallJudgement, type SshNetworkKind, type SshOsState, type SshPlatform,
} from '../../remote/ssh-route';
import { CAPABILITY_INSTALL_TIMEOUT_MS, type ElevateCode, type ElevateRunner } from './elevate';
import { parseAuthorizedKeyLines, removeAuthorizedKeyLines } from './ssh-authorized-keys';
import { findSshTool, parseKeyscanOutput, runKeyscan } from './ssh-keys';
import { canConnectLocal } from './tunnels';

const REMOTE_LOGIN_URL = 'x-apple.systempreferences:com.apple.Sharing-Settings.extension?Services_RemoteLogin';
const ADMIN_SID = 'S-1-5-32-544';

export interface SshServerDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  elevate: ElevateRunner;
  /** Open macOS settings via the supplied shell.openExternal. */
  openExternal: (url: string) => Promise<void> | void;
}

export interface SshServerStatus {
  state: SshOsState; listening: boolean; platform: NodeJS.Platform;
  /** Evaluate only on Windows while listening. Otherwise null, as in RemoteSshServerStatus in src/remote/shared.ts. */
  firewall: 'ok' | 'blocked' | 'unknown' | null;
  blockedProfiles: SshNetworkKind[];
}
/** ElevateCode values returned by allow-network. */
export type SshAllowNetworkResult = { code: 'done' | 'cancelled' | 'unavailable' | 'failed' };
/** Linux terminal command for missing, failed or cancelled authorization prompts (RemoteSshEnableResult.command in src/remote/shared.ts). */
export type SshEnableResult = { code: 'opened-settings' | ElevateCode; exitCode: number | null; command?: string };
export type DeviceKeysResult = { ok: true; keys: AuthorizedKeyEntry[] } | { ok: false; code: 'unreadable' | 'failed' };
export type DeviceKeyChange = { ok: true; removed: number } | { ok: false; code: 'invalid' | ElevateCode };

export interface SshServer {
  status(): Promise<SshServerStatus>;
  enable(): Promise<SshEnableResult>;
  /** Prompt for approval to extend OpenSSH-Server-In-TCP to the current network profile. Return unavailable outside Windows. */
  allowNetwork(): Promise<SshAllowNetworkResult>;
  /** Host public key line 'ssh-ed25519 AAAA…' or null if unreadable. */
  hostPublicKey(): Promise<string | null>;
  userName(): string | null;
  /** Private IPv4 addresses (10/8, 172.16/12, 192.168/16) and macOS .local name. */
  lanAddresses(): Promise<string[]>;
  listDeviceKeys(): Promise<DeviceKeysResult>;
  addDeviceKey(input: { publicKey: string; deviceId: string; deviceName: string; permitPort: number }): Promise<DeviceKeyChange>;
  removeDeviceKey(deviceId: string): Promise<DeviceKeyChange>;
}

interface Ran { code: number | string | null; out: string }

function exec(file: string, args: string[], timeout = 15_000): Promise<Ran> {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? ((error as { code?: unknown }).code as number | string | undefined) ?? 1 : 0;
      resolve({ code, out: `${String(stdout ?? '')}\n${String(stderr ?? '')}` });
    });
  });
}

async function executable(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}

/** /ID and ID_LIKE from /etc/os-release. */
export function parseOsRelease(text: string): string[] {
  const ids: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(ID|ID_LIKE)=(.*)$/.exec(line.trim());
    if (!match) continue;
    for (const word of (match[2] ?? '').replace(/^["']|["']$/g, '').toLowerCase().split(/\s+/)) if (word) ids.push(word);
  }
  return ids;
}

export type PackageManager = 'apt-get' | 'dnf' | 'zypper' | 'pacman';

/** Prefer an installed package manager matching the os-release family, then the first available manager or null. */
export function pickPackageManager(osIds: string[], available: PackageManager[]): PackageManager | null {
  const hints: Array<[PackageManager, string[]]> = [
    ['apt-get', ['debian', 'ubuntu']],
    ['dnf', ['fedora', 'rhel', 'centos', 'rocky', 'almalinux']],
    ['zypper', ['suse', 'opensuse', 'sles']],
    ['pacman', ['arch', 'manjaro']],
  ];
  for (const [manager, names] of hints) {
    if (available.includes(manager) && osIds.some(id => names.some(name => id.includes(name)))) return manager;
  }
  return available[0] ?? null;
}

const WINDOWS_ENABLE_SCRIPT = [
  "$name = 'OpenSSH.Server~~~~0.0.1.0'",
  "$cap = Get-WindowsCapability -Online -Name $name",
  "if ($cap.State -ne 'Installed') { Add-WindowsCapability -Online -Name $name | Out-Null }",
  'Start-Service sshd',
  'Set-Service -Name sshd -StartupType Automatic',
  "if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {",
  "  New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null",
  '}',
].join('\n');

/**
 * Extend 'OpenSSH-Server-In-TCP' to current network profiles only on explicit user request. Enabling the server leaves profiles unchanged.
 * Match judgeWindowsSshFirewall in ssh-route.ts by preferring Internet connections or using all if none qualify. Merge with existing Profile without switching to Any.
 */
const WINDOWS_ALLOW_NETWORK_SCRIPT = [
  '$conns = @(Get-NetConnectionProfile)',
  "$net = @($conns | Where-Object { $_.IPv4Connectivity.ToString() -eq 'Internet' -or $_.IPv6Connectivity.ToString() -eq 'Internet' })",
  'if ($net.Count -eq 0) { $net = $conns }',
  "$names = @($net | ForEach-Object { switch ($_.NetworkCategory.ToString()) { 'Public' { 'Public' } 'Private' { 'Private' } 'DomainAuthenticated' { 'Domain' } } } | Sort-Object -Unique)",
  "if ($names.Count -eq 0) { throw 'no-network' }",
  "$rule = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue | Select-Object -First 1",
  'if ($rule) {',
  "  $current = @($rule.Profile.ToString() -split '[,\\s]+' | Where-Object { $_ })",
  "  if ($current -contains 'Any') {",
  "    Set-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -Enabled True",
  '  } else {',
  "    $merged = @($current + $names | Where-Object { $_ -and $_ -ne 'NotApplicable' } | Sort-Object -Unique)",
  "    Set-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -Profile ($merged -join ',') -Enabled True",
  '  }',
  '} else {',
  "  New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -Profile ($names -join ',') | Out-Null",
  '}',
].join('\n');

/**
 * Read Windows service (service, serviceError) and firewall (profiles, rule, firewall) data in one PowerShell invocation as a single JSON object.
 * Use only unprivileged reads. Failed cmdlets set only their own field to null. Serialize enums with .ToString().
 */
const WINDOWS_STATUS_SCRIPT = [
  '$svc = $null; $svcErr = $null',
  "try { $svc = Get-Service -Name sshd -ErrorAction Stop | Select-Object Name,Status } catch { $svcErr = [string]$_.FullyQualifiedErrorId + ' ' + $_.Exception.Message }",
  '$profiles = $null',
  'try { $profiles = @(Get-NetConnectionProfile -ErrorAction Stop | ForEach-Object { @{ NetworkCategory = $_.NetworkCategory.ToString(); IPv4Connectivity = $_.IPv4Connectivity.ToString(); IPv6Connectivity = $_.IPv6Connectivity.ToString() } }) } catch { $profiles = $null }',
  '$rule = $null; $ruleErr = $false',
  "try { $r = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction Stop | Select-Object -First 1; if ($r) { $rule = @{ Enabled = $r.Enabled.ToString(); Action = $r.Action.ToString(); Profile = $r.Profile.ToString() } } } catch { $rule = $null; $ruleErr = ($_.CategoryInfo.Category.ToString() -ne 'ObjectNotFound') }",
  '$fw = $null',
  'try { $fw = @(Get-NetFirewallProfile -ErrorAction Stop | ForEach-Object { @{ Name = $_.Name.ToString(); Enabled = $_.Enabled.ToString() } }) } catch { $fw = $null }',
  '@{ service = $svc; serviceError = $svcErr; profiles = $profiles; rule = $rule; ruleError = $ruleErr; firewall = $fw } | ConvertTo-Json -Compress -Depth 4',
].join('; ');

/** $1 is the package manager and $2 the systemd unit, both from allowlists. */
const LINUX_ENABLE_SCRIPT = [
  'set -e',
  'if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ] && [ ! -x /usr/bin/sshd ]; then',
  '  case "$1" in',
  '    apt-get) DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server ;;',
  '    dnf) dnf install -y openssh-server ;;',
  '    zypper) zypper --non-interactive install openssh ;;',
  '    pacman) pacman -S --noconfirm openssh ;;',
  '    *) exit 3 ;;',
  '  esac',
  'fi',
  'systemctl enable --now "$2"',
].join('\n');

/**
 * For Windows administrator keys, add or remove lair-device lines or list UTF-8 text to $d.outFile. Read inputs only from $d.mode, $d.id and $d.line.
 * Use UTF-8 without a BOM. As in removeAuthorizedKeyLines, the first comment word after the public key must match lair-device:<id> exactly.
 * Write a unique random temporary file, restrict and verify its ACL for SYSTEM and Administrators SIDs only, then move it into place.
 */
const WINDOWS_ADMIN_KEYS_SCRIPT = [
  "$path = Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys'",
  '$dir = Split-Path -Parent $path',
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  "$text = ''",
  // Only a missing file reads as empty. Test-Path can report false for a file it may not inspect, so any other read error must stop the script.
  'try {',
  '  $text = [System.IO.File]::ReadAllText($path, $utf8)',
  '} catch [System.IO.FileNotFoundException] {',
  "  $text = ''",
  '} catch [System.IO.DirectoryNotFoundException] {',
  "  $text = ''",
  '}',
  "if ($d.mode -eq 'list') { [System.IO.File]::WriteAllText($d.outFile, $text, $utf8); return }",
  'if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
  ...WINDOWS_KEY_LINE_MATCH_SCRIPT,
  '$kept = New-Object System.Collections.Generic.List[string]',
  "foreach ($row in [regex]::Split($text, '\\r?\\n')) { if (-not (Test-LairKeyLine $row $d.id)) { $kept.Add($row) } }",
  "while ($kept.Count -gt 0 -and $kept[$kept.Count - 1] -eq '') { $kept.RemoveAt($kept.Count - 1) }",
  "if ($d.mode -eq 'add') { $kept.Add($d.line) }",
  "$body = ''",
  '$nl = [string][char]10',
  'if ($kept.Count -gt 0) { $body = [string]::Join($nl, $kept) + $nl }',
  "$tmp = $path + '.lair-tmp-' + [guid]::NewGuid().ToString('N')",
  'try {',
  '  [System.IO.File]::WriteAllText($tmp, $body, $utf8)',
  ...windowsAdminAclScript('$tmp').map(line => `  ${line}`),
  '  Move-Item -LiteralPath $tmp -Destination $path -Force',
  '} catch {',
  '  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue',
  '  throw',
  '}',
].join('\n');

const INSTALL_COMMANDS: Record<PackageManager, string> = {
  'apt-get': 'sudo apt-get install -y openssh-server',
  dnf: 'sudo dnf install -y openssh-server',
  zypper: 'sudo zypper --non-interactive install openssh',
  pacman: 'sudo pacman -S --noconfirm openssh',
};

/** Terminal command using only allowlisted values. Install the server if missing, then enable the systemd unit. */
export function buildLinuxEnableCommand(manager: PackageManager | null, installed: boolean, unit: string): string | null {
  const name = unit.replace(/\.service$/, '');
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(name)) return null;
  const start = `sudo systemctl enable --now ${name}`;
  if (installed) return start;
  return manager ? `${INSTALL_COMMANDS[manager]} && ${start}` : null;
}

export function createSshServer(deps: SshServerDeps): SshServer {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const keyPlatform: SshPlatform = platform === 'win32' ? 'win32' : 'posix';
  const systemRoot = env.SystemRoot ?? 'C:\\Windows';
  const programData = env.ProgramData ?? 'C:\\ProgramData';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Pending Windows OpenSSH server installation, cleared on completion.
  let windowsEnableRunning: ReturnType<ElevateRunner> | null = null;
  // Pending approval to allow this network, cleared on completion.
  let windowsAllowRunning: ReturnType<ElevateRunner> | null = null;

  const noFirewall: SshFirewallJudgement = { firewall: 'unknown', blockedProfiles: [] };

  const osState = async (): Promise<{ state: SshOsState; judgement: SshFirewallJudgement }> => {
    if (platform === 'win32') {
      // Run PowerShell once and parse service and firewall data separately from the same JSON.
      const ran = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_STATUS_SCRIPT]);
      return { state: parseWindowsSshStateOutput(ran.out), judgement: judgeWindowsSshFirewall(ran.out) };
    }
    if (platform === 'darwin') {
      const ran = await exec('/bin/launchctl', ['print', 'system/com.openssh.sshd']);
      return { state: parseLaunchctlSshd(typeof ran.code === 'number' ? ran.code : null), judgement: noFirewall };
    }
    if (platform === 'linux') {
      const listed = await exec('systemctl', ['list-unit-files', 'ssh.socket', 'ssh.service', 'sshd.service', '--no-legend', '--no-pager']);
      if (listed.code === 'ENOENT') return { state: 'unknown', judgement: noFirewall };
      const active = await exec('systemctl', ['is-active', 'ssh.socket', 'ssh', 'sshd']);
      const state = parseSystemctlIsActive(active.out);
      if (state !== 'on' && parseSystemdSshUnits(listed.out).length === 0) return { state: 'missing', judgement: noFirewall };
      return { state, judgement: noFirewall };
    }
    return { state: 'unknown', judgement: noFirewall };
  };

  const enableLinux = async (): Promise<SshEnableResult> => {
    try { await access('/run/systemd/system'); } catch { return { code: 'unavailable', exitCode: null }; }
    let osText = '';
    try { osText = await readFile('/etc/os-release', 'utf8'); } catch { /* Check executables alone if unavailable. */ }
    const available: PackageManager[] = [];
    for (const manager of ['apt-get', 'dnf', 'zypper', 'pacman'] as const) {
      for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
        if (await executable(join(dir, manager))) { available.push(manager); break; }
      }
    }
    const manager = pickPackageManager(parseOsRelease(osText), available);
    let installed = false;
    for (const path of ['/usr/sbin/sshd', '/usr/bin/sshd', '/sbin/sshd']) if (await executable(path)) { installed = true; break; }
    if (!installed && !manager) return { code: 'unavailable', exitCode: null };
    const listed = await exec('systemctl', ['list-unit-files', 'ssh.socket', 'ssh.service', 'sshd.service', '--no-legend', '--no-pager']);
    const unit = parseSystemdSshUnits(listed.out)[0] ?? (manager === 'apt-get' ? 'ssh.service' : 'sshd.service');
    const result = await deps.elevate({ linux: { script: LINUX_ENABLE_SCRIPT, args: [manager ?? 'none', unit] } });
    // If pkexec is unavailable, fails or is cancelled, include a terminal command for the UI's copy button.
    const command = result.ok ? null : buildLinuxEnableCommand(manager, installed, unit);
    return { code: result.code, exitCode: result.exitCode, ...(command ? { command } : {}) };
  };

  // --- authorized_keys location ---
  type Target = { kind: 'user'; path: string } | { kind: 'admin'; path: string };

  const windowsIsAdminTarget = async (): Promise<boolean> => {
    let config = '';
    try { config = await readFile(join(programData, 'ssh', 'sshd_config'), 'utf8'); } catch { return false; }
    if (!/^\s*Match\s+Group\s+administrators\b/im.test(config)) return false;
    const ran = await exec(join(systemRoot, 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh']);
    return ran.code === 0 && ran.out.includes(ADMIN_SID);
  };

  const target = async (): Promise<Target> => {
    if (platform === 'win32') {
      if (await windowsIsAdminTarget()) return { kind: 'admin', path: join(programData, 'ssh', 'administrators_authorized_keys') };
      return { kind: 'user', path: join(env.USERPROFILE ?? homedir(), '.ssh', 'authorized_keys') };
    }
    return { kind: 'user', path: join(homedir(), '.ssh', 'authorized_keys') };
  };

  /**
   * Serialize read-modify-write operations per path through a promise chain. Continue after earlier failures.
   * Concurrent additions and removals preserve each other's changes. Remove finished chains from the map.
   */
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return run;
  };

  /** Within serial, edit the UTF-8 user file without a BOM via a unique random temporary file and rename (0700 directory, 0600 file). */
  const rewriteUserFile = async (path: string, transform: (text: string) => string): Promise<void> => {
    const folder = join(path, '..');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700).catch(() => undefined);
    let existing = '';
    try { existing = (await readFile(path, 'utf8')).replace(/^﻿/, ''); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let next = transform(existing);
    if (next && !next.endsWith('\n')) next += '\n';
    const temp = `${path}.lair-tmp-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(temp, next, { encoding: 'utf8', mode: 0o600 });
      await chmod(temp, 0o600).catch(() => undefined);
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const adminChange = async (mode: 'add' | 'remove', id: string, line: string): Promise<DeviceKeyChange> => {
    const result = await deps.elevate({ windows: { script: WINDOWS_ADMIN_KEYS_SCRIPT, data: { mode, id, line } } });
    return result.ok ? { ok: true, removed: 0 } : { ok: false, code: result.code };
  };

  /** Read administrator keys directly if possible, otherwise prompt for elevation. Parse public data only. Cancellation yields unreadable. */
  const adminList = async (path: string): Promise<DeviceKeysResult> => {
    try { return { ok: true, keys: parseAuthorizedKeyLines((await readFile(path, 'utf8')).replace(/^﻿/, '')) }; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { ok: true, keys: [] };
      if (code !== 'EACCES' && code !== 'EPERM') return { ok: false, code: 'failed' };
    }
    const result = await deps.elevate({ windows: { script: WINDOWS_ADMIN_KEYS_SCRIPT, data: { mode: 'list', id: '', line: '' } } });
    if (!result.ok) return { ok: false, code: result.code === 'cancelled' ? 'unreadable' : 'failed' };
    return { ok: true, keys: parseAuthorizedKeyLines(result.output ?? '') };
  };

  return {
    async status() {
      const [listening, os] = await Promise.all([
        canConnectLocal(22, 1000),
        osState().catch((): { state: SshOsState; judgement: SshFirewallJudgement } => ({ state: 'unknown', judgement: noFirewall })),
      ]);
      // Check only Windows firewalls. macOS allows built-in Remote Login by default and Linux firewalls typically default to disabled or allow SSH.
      const judged = listening && platform === 'win32';
      return {
        state: listening ? 'on' : os.state, listening, platform,
        firewall: judged ? os.judgement.firewall : null,
        blockedProfiles: judged ? os.judgement.blockedProfiles : [],
      };
    },

    async allowNetwork() {
      if (platform !== 'win32') return { code: 'unavailable' };
      // Share an identical pending request's result.
      if (!windowsAllowRunning) {
        const running = deps.elevate({ windows: { script: WINDOWS_ALLOW_NETWORK_SCRIPT } });
        windowsAllowRunning = running;
        const clear = (): void => { if (windowsAllowRunning === running) windowsAllowRunning = null; };
        void running.then(clear, clear);
      }
      const result = await windowsAllowRunning!;
      return { code: result.code };
    },

    async enable() {
      if (platform === 'darwin') {
        try { await deps.openExternal(REMOTE_LOGIN_URL); return { code: 'opened-settings', exitCode: null }; } catch { return { code: 'failed', exitCode: null }; }
      }
      if (platform === 'win32') {
        // Share the pending installation result.
        if (!windowsEnableRunning) {
          const running = deps.elevate({ timeoutMs: CAPABILITY_INSTALL_TIMEOUT_MS, windows: { script: WINDOWS_ENABLE_SCRIPT } });
          windowsEnableRunning = running;
          const clear = (): void => { if (windowsEnableRunning === running) windowsEnableRunning = null; };
          void running.then(clear, clear);
        }
        const result = await windowsEnableRunning!;
        return { code: result.code, exitCode: result.exitCode };
      }
      if (platform === 'linux') return enableLinux();
      return { code: 'unavailable', exitCode: null };
    },

    async hostPublicKey() {
      const path = platform === 'win32' ? join(programData, 'ssh', 'ssh_host_ed25519_key.pub') : '/etc/ssh/ssh_host_ed25519_key.pub';
      try {
        return parseSshPublicKey(await readFile(path, 'utf8'))?.line ?? null;
      } catch {
        // Windows standard users may lack access even to the public key file. Query only this computer's SSH server.
        if (platform !== 'win32') return null;
        const tool = await findSshTool('ssh-keyscan', { platform, env });
        if (!tool.found) return null;
        const output = await runKeyscan(tool.path, '127.0.0.1', 22);
        return output ? parseKeyscanOutput(output)?.line ?? null : null;
      }
    },

    userName() {
      try { return userInfo().username || null; } catch { return null; }
    },

    async lanAddresses() {
      const found: string[] = [];
      // Identify Tailscale addresses by range (100.64.0.0/10) since interface names vary by OS.
      const tailscale: string[] = [];
      for (const list of Object.values(networkInterfaces())) {
        for (const entry of list ?? []) {
          const family = entry.family as string | number;
          if ((family !== 'IPv4' && family !== 4) || entry.internal) continue;
          const parts = entry.address.split('.').map(Number);
          const [a = 0, b = 0] = parts;
          const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
          if (isPrivate && !found.includes(entry.address)) found.push(entry.address);
          if (isTailscaleAddress(entry.address) && !tailscale.includes(entry.address)) tailscale.push(entry.address);
        }
      }
      if (platform === 'darwin') {
        const ran = await exec('/usr/sbin/scutil', ['--get', 'LocalHostName'], 5000);
        const name = ran.code === 0 ? ran.out.trim().split(/\s+/)[0] : '';
        const host = name ? `${name}.local` : '';
        if (host && isValidSshHost(host)) found.push(host);
      }
      // Reserve up to two of the link's MAX_ROUTES SSH slots for Tailscale even with many LAN and .local entries.
      const tailKept = tailscale.slice(0, 2);
      return [...found.slice(0, MAX_ROUTES - tailKept.length), ...tailKept];
    },

    async listDeviceKeys() {
      try {
        const where = await target();
        // An ACL restricted to SYSTEM and Administrators may require elevation to read administrator keys. Prompt via adminList.
        if (where.kind === 'admin') return await serial(where.path, () => adminList(where.path));
        let text = '';
        try { text = (await readFile(where.path, 'utf8')).replace(/^﻿/, ''); } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return { ok: true, keys: [] };
          return { ok: false, code: code === 'EACCES' || code === 'EPERM' ? 'unreadable' : 'failed' };
        }
        return { ok: true, keys: parseAuthorizedKeyLines(text) };
      } catch {
        return { ok: false, code: 'failed' };
      }
    },

    async addDeviceKey(input) {
      const line = buildAuthorizedKeyLine({ ...input, platform: keyPlatform });
      if (!line || !isValidDeviceId(input.deviceId)) return { ok: false, code: 'invalid' };
      try {
        const where = await target();
        if (where.kind === 'admin') return await serial(where.path, () => adminChange('add', input.deviceId, line));
        await serial(where.path, () => rewriteUserFile(where.path, text => {
          const base = removeAuthorizedKeyLines(text, input.deviceId).text.replace(/\n+$/, '');
          return base ? `${base}\n${line}\n` : `${line}\n`;
        }));
        return { ok: true, removed: 0 };
      } catch {
        return { ok: false, code: 'failed' };
      }
    },

    async removeDeviceKey(deviceId) {
      if (!isValidDeviceId(deviceId)) return { ok: false, code: 'invalid' };
      try {
        const where = await target();
        if (where.kind === 'admin') return await serial(where.path, () => adminChange('remove', deviceId, ''));
        let removed = 0;
        await serial(where.path, () => rewriteUserFile(where.path, text => {
          const result = removeAuthorizedKeyLines(text, deviceId);
          removed = result.removed;
          return result.text;
        }));
        return { ok: true, removed };
      } catch {
        return { ok: false, code: 'failed' };
      }
    },
  };
}
