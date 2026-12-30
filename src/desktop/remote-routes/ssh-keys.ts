/**
 * Manage client app SSH keys and known_hosts and locate ssh and ssh-keygen.
 * Only check private key existence or creation. Never read or log contents. Use 0700 directories and 0600 files.
 * The file and process work is in native/processes/ssh_guest.pruv; user, host, port and key rules are applied here.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidSshHost, isValidSshPort, isValidSshUser, parseSshPublicKey } from '../../remote/ssh-route';
import { CAPABILITY_INSTALL_TIMEOUT_MS, type ElevateRunner } from './elevate';
import { processes } from '../../backend/process-native';
import { StoredFileUnreadableError } from '../../backend/stored-file';

export type SshToolName = 'ssh' | 'ssh-keygen' | 'ssh-keyscan';
export type SshToolLookup = { found: true; path: string } | { found: false; code: 'missing' };

export interface SshToolEnv { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }

/** Where to look for a tool: system folder on Windows, then PATH (PATHEXT on Windows). */
function toolSearch(options: SshToolEnv): [windows: boolean, systemRoot: string, path: string, extensions: string] {
  const windows = (options.platform ?? process.platform) === 'win32';
  const env = options.env ?? process.env;
  return [windows, env.SystemRoot ?? 'C:\\Windows', (windows ? env.PATH ?? env.Path : env.PATH) ?? '', env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'];
}

/** Look for ssh and ssh-keygen in /usr/bin on macOS and Linux or System32\OpenSSH on Windows, then PATH (PATHEXT on Windows). Return { code: 'missing' } if absent. */
export async function findSshTool(name: SshToolName, options: SshToolEnv = {}): Promise<SshToolLookup> {
  const path = await processes().shFindTool(name, ...toolSearch(options));
  return path ? { found: true, path } : { found: false, code: 'missing' };
}

export function sshDirectory(dataDirectory: string): string { return join(dataDirectory, 'remote', 'ssh'); }
export function appKeyPath(dataDirectory: string): string { return join(sshDirectory(dataDirectory), 'id_ed25519'); }
export function appKnownHostsPath(dataDirectory: string): string { return join(sshDirectory(dataDirectory), 'known_hosts'); }

export type EnsureKeyResult = { ok: true; created: boolean; keyPath: string } | { ok: false; code: 'missing' | 'failed' };

/** Create the app key with ssh-keygen -t ed25519 -N "" only if missing. */
export async function ensureAppKey(options: { dataDirectory: string; deviceName: string; sshKeygenPath?: string; tool?: SshToolEnv }): Promise<EnsureKeyResult> {
  const keyPath = appKeyPath(options.dataDirectory);
  try {
    const native = processes();
    const made = JSON.parse(await native.shAppKey(new native.PruvCancel(), sshDirectory(options.dataDirectory), keyPath, options.deviceName,
      options.sshKeygenPath ?? '', ...toolSearch(options.tool ?? {}))) as { ok: boolean; created?: boolean; code?: 'missing' | 'failed' };
    return made.ok ? { ok: true, created: made.created === true, keyPath } : { ok: false, code: made.code ?? 'failed' };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

/** One app public key line 'ssh-ed25519 AAAA…' without a comment or null if missing or malformed. */
export async function readAppPublicKey(dataDirectory: string): Promise<string | null> {
  try {
    return parseSshPublicKey(await readFile(`${appKeyPath(dataDirectory)}.pub`, 'utf8'))?.line ?? null;
  } catch {
    return null;
  }
}

export type KnownHostResult = { ok: true } | { ok: false; code: 'invalid' | 'failed' };

/** Replace only this host's entry in the app's known_hosts, preserving other hosts. */
export async function addKnownHost(options: { dataDirectory: string; host: string; port: number; hostKey: string }): Promise<KnownHostResult> {
  const key = parseSshPublicKey(options.hostKey);
  if (!key || !isValidSshHost(options.host) || !isValidSshPort(options.port)) return { ok: false, code: 'invalid' };
  const path = appKnownHostsPath(options.dataDirectory);
  try {
    const done = await processes().shKnownAdd(sshDirectory(options.dataDirectory), path, options.host, options.port, key.line);
    // Only a missing file reads as empty. Any other read failure is reported, so other hosts' trust records are not replaced.
    if (done === 'unreadable') throw new StoredFileUnreadableError(path);
    return done === 'ok' ? { ok: true } : { ok: false, code: 'failed' };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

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

export type SshArgsResult = { ok: true; args: string[] } | { ok: false; code: 'invalid-input' | 'forbidden-remote-port' };

/**
 * ssh arguments for a -L tunnel (refused to the link's tp or 47881), or for the initial password session's
 * fixed remote command without tunnel or remote PTY.
 */
export function buildSshArgs(input: SshConnectInput, mode: { localPort: number; remotePort: number; tailscalePort: number | null } | { command: string }): SshArgsResult {
  const port = (value: number | null): number => isValidSshPort(value) ? value : -1;
  const valid = isValidSshUser(input.user) && isValidSshHost(input.host) && isValidSshPort(input.port);
  const tunnel = 'command' in mode ? null : mode;
  return JSON.parse(processes().shSshArgs(valid, valid ? input.user : '', valid ? input.host : '', port(input.port),
    input.identityFile, input.knownHostsFile, input.batchMode, input.passwordAuth,
    port(tunnel?.localPort ?? null), port(tunnel?.remotePort ?? null), port(tunnel?.tailscalePort ?? null), 'command' in mode ? mode.command : '')) as SshArgsResult;
}

/** Install OpenSSH.Client via UAC with a fixed script if Windows lacks ssh.exe. */
export function installOpenSshClient(elevate: ElevateRunner): ReturnType<ElevateRunner> {
  // Share the pending installation result across callers.
  if (openSshClientInstall) return openSshClientInstall;
  const running = elevate({ timeoutMs: CAPABILITY_INSTALL_TIMEOUT_MS, windows: { script: processes().shScript('windows-client') } });
  openSshClientInstall = running;
  const clear = (): void => { if (openSshClientInstall === running) openSshClientInstall = null; };
  void running.then(clear, clear);
  return running;
}

/** Pending OpenSSH.Client installation, cleared on completion. */
let openSshClientInstall: ReturnType<ElevateRunner> | null = null;
