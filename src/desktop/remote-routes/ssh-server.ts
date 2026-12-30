/**
 * Manage the host OS SSH server, status, activation, public host key, username and LAN addresses.
 * List, add and remove Lair device keys in authorized_keys. Return only codes without UI text.
 * Commands, OS output and the key file are read and judged in native/processes/ssh_host.pruv; this module
 * runs administrator prompts, opens settings and reads what only Node knows.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  isTailscaleAddress, isValidSshHost, isValidSshPort, MAX_ROUTES, parseSshPublicKey,
  type AuthorizedKeyEntry, type SshNetworkKind, type SshOsState,
} from '../../remote/ssh-route';
import { processes } from '../../backend/process-native';
import { CAPABILITY_INSTALL_TIMEOUT_MS, type ElevateCode, type ElevateRunner } from './elevate';
import { findSshTool } from './ssh-keys';
import { canConnectLocal } from './tunnels';

const REMOTE_LOGIN_URL = 'x-apple.systempreferences:com.apple.Sharing-Settings.extension?Services_RemoteLogin';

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

function localHostName(): Promise<string> {
  return new Promise(resolve => {
    execFile('/usr/sbin/scutil', ['--get', 'LocalHostName'], { timeout: 5000, encoding: 'utf8' }, (error, stdout) => resolve(error ? '' : String(stdout ?? '').trim().split(/\s+/)[0] ?? ''));
  });
}

interface OsStatus { state: SshOsState; firewall: 'ok' | 'blocked' | 'unknown'; blockedProfiles: SshNetworkKind[] }
type KeyFileAnswer = DeviceKeysResult | DeviceKeyChange | { elevate: true; line: string };

export function createSshServer(deps: SshServerDeps): SshServer {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const systemRoot = env.SystemRoot ?? 'C:\\Windows';
  const programData = env.ProgramData ?? 'C:\\ProgramData';
  // Pending Windows OpenSSH server installation, cleared on completion.
  let windowsEnableRunning: ReturnType<ElevateRunner> | null = null;
  // Pending approval to allow this network, cleared on completion.
  let windowsAllowRunning: ReturnType<ElevateRunner> | null = null;
  // Device key changes wait for each other, including the administrator prompt of an elevated change.
  let keyQueue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = keyQueue.then(work, work);
    keyQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  const elevatedScript = (name: string, timeoutMs?: number, data?: Record<string, string>): ReturnType<ElevateRunner> =>
    deps.elevate({ ...(timeoutMs ? { timeoutMs } : {}), windows: { script: processes().shScript(name), ...(data ? { data } : {}) } });

  const enableLinux = async (): Promise<SshEnableResult> => {
    const plan = JSON.parse(await processes().shLinuxPlan(new (processes().PruvCancel)())) as { code: 'unavailable' } | { code?: undefined; script: string; manager: string; unit: string; command: string };
    if (plan.code) return { code: plan.code, exitCode: null };
    const result = await deps.elevate({ linux: { script: plan.script, args: [plan.manager, plan.unit] } });
    // If pkexec is unavailable, fails or is cancelled, include a terminal command for the UI's copy button.
    const command = result.ok ? null : plan.command;
    return { code: result.code, exitCode: result.exitCode, ...(command ? { command } : {}) };
  };

  const keyFile = async (op: 'list' | 'add' | 'remove', input: { key?: string; deviceId?: string; deviceName?: string; permitPort?: number }): Promise<KeyFileAnswer> => {
    const home = platform === 'win32' ? env.USERPROFILE ?? homedir() : homedir();
    return JSON.parse(await processes().shKeys(new (processes().PruvCancel)(), op, platform, systemRoot, programData, home,
      input.key ?? '', input.deviceId ?? '', input.deviceName ?? '', input.permitPort ?? -1)) as KeyFileAnswer;
  };

  /** The administrator key file is edited by a fixed elevated script. */
  const adminChange = async (mode: 'add' | 'remove', id: string, line: string): Promise<DeviceKeyChange> => {
    const result = await elevatedScript('windows-admin', undefined, { mode, id, line });
    return result.ok ? { ok: true, removed: 0 } : { ok: false, code: result.code };
  };

  return {
    async status() {
      const [listening, os] = await Promise.all([
        canConnectLocal(22, 1000),
        processes().shProbe(new (processes().PruvCancel)(), platform, systemRoot).then(text => JSON.parse(text) as OsStatus)
          .catch((): OsStatus => ({ state: 'unknown', firewall: 'unknown', blockedProfiles: [] })),
      ]);
      // Check only Windows firewalls. macOS allows built-in Remote Login by default and Linux firewalls typically default to disabled or allow SSH.
      const judged = listening && platform === 'win32';
      return {
        state: listening ? 'on' : os.state, listening, platform,
        firewall: judged ? os.firewall : null,
        blockedProfiles: judged ? os.blockedProfiles : [],
      };
    },

    async allowNetwork() {
      if (platform !== 'win32') return { code: 'unavailable' };
      // Share an identical pending request's result.
      if (!windowsAllowRunning) {
        const running = elevatedScript('windows-allow');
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
          const running = elevatedScript('windows-enable', CAPABILITY_INSTALL_TIMEOUT_MS);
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
        return parseSshPublicKey(await processes().shKeyscan(new (processes().PruvCancel)(), tool.path, '127.0.0.1', 22))?.line ?? null;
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
        const name = await localHostName();
        const host = name ? `${name}.local` : '';
        if (host && isValidSshHost(host)) found.push(host);
      }
      // Reserve up to two of the link's MAX_ROUTES SSH slots for Tailscale even with many LAN and .local entries.
      const tailKept = tailscale.slice(0, 2);
      return [...found.slice(0, MAX_ROUTES - tailKept.length), ...tailKept];
    },

    async listDeviceKeys() {
      try {
        return await serial(async (): Promise<DeviceKeysResult> => {
          const answer = await keyFile('list', {});
          if (!('elevate' in answer)) return answer as DeviceKeysResult;
          // An ACL restricted to SYSTEM and Administrators needs elevation to read administrator keys. Cancellation yields unreadable.
          const result = await elevatedScript('windows-admin', undefined, { mode: 'list', id: '', line: '' });
          if (!result.ok) return { ok: false, code: result.code === 'cancelled' ? 'unreadable' : 'failed' };
          return JSON.parse(processes().shParseKeys(result.output ?? '')) as { ok: true; keys: AuthorizedKeyEntry[] };
        });
      } catch {
        return { ok: false, code: 'failed' };
      }
    },

    async addDeviceKey(input) {
      const key = parseSshPublicKey(input.publicKey);
      if (!key || !isValidSshPort(input.permitPort)) return { ok: false, code: 'invalid' };
      try {
        return await serial(async (): Promise<DeviceKeyChange> => {
          const answer = await keyFile('add', { key: key.line, deviceId: input.deviceId, deviceName: input.deviceName, permitPort: input.permitPort });
          return 'elevate' in answer ? adminChange('add', input.deviceId, answer.line) : answer as DeviceKeyChange;
        });
      } catch {
        return { ok: false, code: 'failed' };
      }
    },

    async removeDeviceKey(deviceId) {
      if (typeof deviceId !== 'string') return { ok: false, code: 'invalid' };
      try {
        return await serial(async (): Promise<DeviceKeyChange> => {
          const answer = await keyFile('remove', { deviceId });
          return 'elevate' in answer ? adminChange('remove', deviceId, '') : answer as DeviceKeyChange;
        });
      } catch {
        return { ok: false, code: 'failed' };
      }
    },
  };
}
