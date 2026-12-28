/**
 * Manage client app SSH keys and known_hosts and locate ssh and ssh-keygen.
 * Only check private key existence or creation. Never read or log contents. Use 0700 directories and 0600 files.
 */
import { execFile } from 'node:child_process';
import { chmod, access, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { buildKnownHostsLine, isValidSshHost, isValidSshPort, parseSshPublicKey, type SshPublicKey } from '../../remote/ssh-route';
import { CAPABILITY_INSTALL_TIMEOUT_MS, type ElevateRunner } from './elevate';
import { readStoredText } from '../../backend/stored-file';

export type SshToolName = 'ssh' | 'ssh-keygen' | 'ssh-keyscan';
export type SshToolLookup = { found: true; path: string } | { found: false; code: 'missing' };

export interface SshToolEnv { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }

async function isFile(path: string, executable: boolean): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (executable) await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Look for ssh and ssh-keygen in /usr/bin on macOS and Linux or System32\OpenSSH on Windows, then PATH (PATHEXT on Windows). Return { code: 'missing' } if absent. */
export async function findSshTool(name: SshToolName, options: SshToolEnv = {}): Promise<SshToolLookup> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const candidates: string[] = [];
  if (platform === 'win32') {
    const root = env.SystemRoot ?? 'C:\\Windows';
    candidates.push(join(root, 'System32', 'OpenSSH', `${name}.exe`));
    const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
      for (const ext of extensions) candidates.push(join(dir, `${name}${ext.toLowerCase()}`));
    }
  } else {
    candidates.push(join('/usr/bin', name));
    for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) candidates.push(join(dir, name));
  }
  for (const path of candidates) {
    if (await isFile(path, platform !== 'win32')) return { found: true, path };
  }
  return { found: false, code: 'missing' };
}

/** Read one ssh-ed25519 key from ssh-keyscan output, skipping '#' comments. */
export function parseKeyscanOutput(output: string): SshPublicKey | null {
  for (const line of output.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const parts = text.split(/\s+/);
    if (parts.length >= 3 && parts[1] === 'ssh-ed25519') return parseSshPublicKey(`${parts[1]} ${parts[2]}`);
  }
  return null;
}

export function runKeyscan(path: string, host: string, port: number): Promise<string | null> {
  return new Promise(resolve => {
    execFile(path, ['-T', '5', '-t', 'ed25519', '-p', String(port), host], { windowsHide: true, timeout: 15_000, encoding: 'utf8' }, (error, stdout) => resolve(error ? null : String(stdout ?? '')));
  });
}

export function sshDirectory(dataDirectory: string): string { return join(dataDirectory, 'remote', 'ssh'); }
export function appKeyPath(dataDirectory: string): string { return join(sshDirectory(dataDirectory), 'id_ed25519'); }
export function appKnownHostsPath(dataDirectory: string): string { return join(sshDirectory(dataDirectory), 'known_hosts'); }

async function ensureDirectory(dataDirectory: string): Promise<string> {
  const folder = sshDirectory(dataDirectory);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700).catch(() => undefined);
  return folder;
}

function run(file: string, args: string[], timeout: number): Promise<boolean> {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout }, error => resolve(!error));
  });
}

export type EnsureKeyResult = { ok: true; created: boolean; keyPath: string } | { ok: false; code: 'missing' | 'failed' };

/** Create the app key with ssh-keygen -t ed25519 -N "" only if missing. */
export async function ensureAppKey(options: { dataDirectory: string; deviceName: string; sshKeygenPath?: string; tool?: SshToolEnv }): Promise<EnsureKeyResult> {
  const keyPath = appKeyPath(options.dataDirectory);
  try {
    await ensureDirectory(options.dataDirectory);
    if (await isFile(keyPath, false) && await isFile(`${keyPath}.pub`, false)) {
      await chmod(keyPath, 0o600).catch(() => undefined);
      return { ok: true, created: false, keyPath };
    }
    let keygen = options.sshKeygenPath;
    if (!keygen) {
      const found = await findSshTool('ssh-keygen', options.tool);
      if (!found.found) return { ok: false, code: 'missing' };
      keygen = found.path;
    }
    // Report an incomplete pair and leave the remaining key untouched until the user removes it.
    if (await isFile(keyPath, false) || await isFile(`${keyPath}.pub`, false)) return { ok: false, code: 'failed' };
    const comment = `lair-${options.deviceName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) || 'device'}`;
    if (!(await run(keygen, ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath], 30_000))) return { ok: false, code: 'failed' };
    await chmod(keyPath, 0o600).catch(() => undefined);
    return { ok: true, created: true, keyPath };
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
  if (!isValidSshHost(options.host) || !isValidSshPort(options.port)) return { ok: false, code: 'invalid' };
  const line = buildKnownHostsLine(options.host, options.port, options.hostKey);
  if (!line) return { ok: false, code: 'invalid' };
  const pattern = options.port === 22 ? options.host : `[${options.host}]:${options.port}`;
  const path = appKnownHostsPath(options.dataDirectory);
  try {
    await ensureDirectory(options.dataDirectory);
    // Empty only on first use. Any other read failure fails here so other hosts' trust records are not replaced.
    const existing = readStoredText(path) ?? '';
    const kept = existing.split(/\r?\n/).flatMap(text => {
      if (!text.trim()) return [];
      const [names = '', ...rest] = text.trim().split(/\s+/);
      const aliases = names.split(',');
      if (!aliases.includes(pattern)) return [text];
      // Keep the trust of plain alias names sharing the line. Lines with wildcard or negated names are dropped as a whole.
      const others = aliases.filter(name => name !== pattern);
      return others.length && !others.some(name => /[*?!]/.test(name)) ? [[others.join(','), ...rest].join(' ')] : [];
    });
    kept.push(line);
    const temp = `${path}.tmp`;
    await writeFile(temp, `${kept.join('\n')}\n`, { mode: 0o600 });
    await chmod(temp, 0o600).catch(() => undefined);
    await rename(temp, path);
    return { ok: true };
  } catch {
    return { ok: false, code: 'failed' };
  }
}

/** Install OpenSSH.Client via UAC with a fixed script if Windows lacks ssh.exe. */
export function installOpenSshClient(elevate: ElevateRunner): ReturnType<ElevateRunner> {
  // Share the pending installation result across callers.
  if (openSshClientInstall) return openSshClientInstall;
  const running = elevate({
    timeoutMs: CAPABILITY_INSTALL_TIMEOUT_MS,
    windows: {
      script: [
        "$cap = Get-WindowsCapability -Online -Name 'OpenSSH.Client~~~~0.0.1.0'",
        "if ($cap.State -ne 'Installed') { Add-WindowsCapability -Online -Name 'OpenSSH.Client~~~~0.0.1.0' | Out-Null }",
      ].join('\n'),
    },
  });
  openSshClientInstall = running;
  const clear = (): void => { if (openSshClientInstall === running) openSshClientInstall = null; };
  void running.then(clear, clear);
  return running;
}

/** Pending OpenSSH.Client installation, cleared on completion. */
let openSshClientInstall: ReturnType<ElevateRunner> | null = null;
