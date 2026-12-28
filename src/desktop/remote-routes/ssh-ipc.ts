/**
 * Host SSH IPC 'lair:remote-ssh', app.remote-ssh-* AI actions and connection link SSH fields.
 * Return codes without UI text. Keep public keys, private keys and passwords out of logs. AI key lists expose only ID, name and key type.
 */
import { shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import type { SshRoute } from '../../remote/ssh-route';
import { processes } from '../../backend/process-native';
import { offsetOf, pageOf } from '../../backend/requests/ai-result';
import type { RemoteSshAction } from '../../remote/shared';
import { WireError, wire } from '../../shared/i18n/wire';
import type { IpcRegister } from '../ipc-register';
import { runElevated } from './elevate';
import { ensureAppKey, installOpenSshClient, readAppPublicKey } from './ssh-keys';
import { createSshServer, type SshServer } from './ssh-server';

let server: SshServer | null = null;

/** app.remote-ssh-connect result code indicating whether startup succeeded. */
export type SshConnectStart = 'started' | 'not-found' | 'not-ssh' | 'busy' | 'unavailable';
/**
 * Connect to a registered SSH host in a new window without restarting. remote-connect.ts registers this through registerSshIpc at local startup. Guest mode returns unavailable.
 * Keep this here to avoid adding dependencies to app-setting-actions.ts, which routes AI actions.
 */
let startHost: ((hostId: string) => Promise<SshConnectStart>) | null = null;

/** Lazily create one OS SSH server helper. Use shell.openExternal for macOS settings and runElevated from elevate.ts for admin tasks. */
export function sshServerOf(): SshServer {
  if (!server) server = createSshServer({ elevate: runElevated, openExternal: url => shell.openExternal(url) });
  return server;
}

export interface SshActionContext {
  dataDirectory: string;
  /** External listening port from remoteHost cloudflare.port or null if unknown. Device key permitopen allows only this port. */
  externalPort: () => number | null;
  /** Guest windows accept only client actions (my-public-key and install-client). Host actions return { ok: false, code: 'guest-mode' }. */
  guestMode?: boolean;
}

/** Guest mode supports only client actions. Server and device key management require this computer to be the host. */
const GUEST_MODE_KINDS: ReadonlySet<string> = new Set<RemoteSshAction['kind']>(['my-public-key', 'install-client']);

/** Handle one lair:remote-ssh request. Return refusal codes for unknown kinds and invalid values without throwing. status, enable and keys do not throw. */
export async function runSshAction(input: unknown, context: SshActionContext): Promise<unknown> {
  const value = (input !== null && typeof input === 'object' ? input : {}) as Partial<Record<string, unknown>>;
  const action = value.kind as RemoteSshAction['kind'] | undefined;
  if (context.guestMode && !(typeof action === 'string' && GUEST_MODE_KINDS.has(action))) return { ok: false, code: 'guest-mode' };
  const ssh = sshServerOf();
  switch (action) {
    case 'status': return ssh.status();
    case 'enable': return ssh.enable();
    case 'allow-network': return ssh.allowNetwork();
    case 'keys': return ssh.listDeviceKeys();
    case 'add-key': {
      const permitPort = context.externalPort();
      if (typeof value.publicKey !== 'string' || typeof value.deviceName !== 'string' || permitPort === null) return { ok: false, code: 'invalid' };
      return ssh.addDeviceKey({ publicKey: value.publicKey, deviceName: value.deviceName, deviceId: randomUUID(), permitPort });
    }
    case 'remove-key': {
      if (typeof value.id !== 'string') return { ok: false, code: 'invalid' };
      return ssh.removeDeviceKey(value.id);
    }
    case 'my-public-key': {
      // Create the app key if missing and return just the public key line without reading the private key.
      const made = await ensureAppKey({ dataDirectory: context.dataDirectory, deviceName: hostname() });
      return { publicKey: made.ok ? await readAppPublicKey(context.dataDirectory) : null };
    }
    case 'install-client': {
      // If ssh.exe is missing on Windows, prompt for admin approval to install OpenSSH Client. Other platforms require no installation.
      if (process.platform !== 'win32') return { code: 'unavailable' };
      return { code: (await installOpenSshClient(runElevated)).code };
    }
    default: return { ok: false, code: 'invalid' };
  }
}

/** Register 'lair:remote-ssh' for local windows only. app.remote-ssh-connect calls startHost. */
export function registerSshIpc(deps: { handle: IpcRegister['handle']; startHost: (hostId: string) => Promise<SshConnectStart> } & SshActionContext): void {
  startHost = deps.startHost;
  deps.handle('lair:remote-ssh', async (_event, input: unknown) => runSshAction(input, deps));
}

/** Guest 'lair:remote-ssh' accepts only my-public-key and install-client. registerSshIpc owns the same channel in mutually exclusive local mode. */
export function registerGuestSshIpc(deps: { handle: IpcRegister['handle']; dataDirectory: string }): void {
  const context: SshActionContext = { dataDirectory: deps.dataDirectory, externalPort: () => null, guestMode: true };
  deps.handle('lair:remote-ssh', async (_event, input: unknown) => runSshAction(input, context));
}

const NAME_CHARS = 80;

function textOf(value: unknown, field: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw new WireError(wire('wireRemote.app.remoteNameInvalid', { field, max }), `${field} 은 앞뒤 공백을 뺀 1~${max}자여야 합니다.`);
  return text;
}

/**
 * AI SSH actions exclude links, registration codes, passwords and private keys. keys returns ID, name and type. key-add returns only the new ID.
 * key-create and public-key expose only the app's client public key. Enable, create, add and remove pass any required approval prompt first.
 */
export async function sshAiAction(request: Record<string, unknown>, context: SshActionContext): Promise<unknown> {
  switch (request.kind) {
    case 'remote-ssh-status': return runSshAction({ kind: 'status' }, context);
    case 'remote-ssh-enable': return runSshAction({ kind: 'enable' }, context);
    case 'remote-ssh-allow-network': return runSshAction({ kind: 'allow-network' }, context);
    case 'remote-ssh-keys': {
      const result = await sshServerOf().listDeviceKeys();
      if (!result.ok) return { ok: false, code: result.code };
      const { items, ...page } = pageOf(result.keys.map(key => ({ id: key.id, name: key.name.slice(0, NAME_CHARS).replace(/[\uD800-\uDBFF]$/, ''), keyType: key.keyType })), offsetOf(request.offset));
      return { ok: true, keys: items, ...page };
    }
    // Read just the public key line without opening the private key. Only remote-ssh-key-create creates a key.
    case 'remote-ssh-public-key': return { publicKey: await readAppPublicKey(context.dataDirectory) };
    // Create only if absent, as when copying the public key in settings. Omit the private key and paths from results.
    case 'remote-ssh-key-create': {
      const made = await ensureAppKey({ dataDirectory: context.dataDirectory, deviceName: hostname() });
      if (!made.ok) return { ok: false, code: made.code };
      const publicKey = await readAppPublicKey(context.dataDirectory);
      // Fail on an empty or damaged .pub without deleting or overwriting existing keys.
      if (publicKey === null) return { ok: false, code: 'public-key-unreadable', noteI18n: wire('wireRemote.app.remoteSshPublicKeyUnreadable') };
      return { ok: true, created: made.created, publicKey };
    }
    case 'remote-ssh-key-add': {
      const deviceName = textOf(request.deviceName, 'deviceName', NAME_CHARS);
      const publicKey = typeof request.publicKey === 'string' ? request.publicKey : '';
      const permitPort = context.externalPort();
      if (permitPort === null) return { ok: false, code: 'invalid' };
      const id = randomUUID();
      const result = await sshServerOf().addDeviceKey({ publicKey, deviceName, deviceId: id, permitPort });
      return result.ok ? { ok: true, id } : { ok: false, code: result.code };
    }
    case 'remote-ssh-key-remove': {
      const result = await runSshAction({ kind: 'remove-key', id: request.id }, context) as { ok: boolean; removed?: number; code?: string };
      return result.ok ? { ok: true, removed: result.removed ?? 0 } : { ok: false, code: result.code };
    }
    case 'remote-ssh-connect': {
      // Open a registered SSH host in a new window without restarting or registering a new link. Return only the startup result code.
      const hostId = typeof request.hostId === 'string' ? request.hostId.trim() : '';
      if (!hostId) return { ok: false, code: 'not-found' };
      const code: SshConnectStart = startHost ? await startHost(hostId) : 'unavailable';
      return { ok: code === 'started', code };
    }
    default: throw new WireError(wire('wireRemote.app.remoteUnknownAction'), '알 수 없는 원격 동작입니다.');
  }
}

/** SSH link fields for the gateway init message. Return null without a usable username. Leave missing LAN addresses and host keys empty. */
export async function collectSshLinkInfo(): Promise<{ routes: Array<{ user: string; host: string; port: number }>; hostKey: string | null } | null> {
  const ssh = sshServerOf();
  const user = ssh.userName();
  if (!user) return null;
  const [addresses, hostKey] = await Promise.all([ssh.lanAddresses().catch((): string[] => []), ssh.hostPublicKey().catch((): null => null)]);
  return { routes: addresses.map(host => ({ user, host, port: 22 })), hostKey };
}

/** A linked config, under the same size rule as the native reader. */
async function readLinked(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 512 * 1024) return '';
    // Read by the size just asked for: readFile would ask again, one more round trip.
    // A file that reports no size still needs readFile to find its end.
    if (!stat.size) return await file.readFile('utf8');
    const data = Buffer.allocUnsafe(stat.size);
    let got = 0;
    while (got < data.length) {
      const { bytesRead } = await file.read(data, got, data.length - got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return data.toString('utf8', 0, got);
  } finally { await file.close(); }
}

/** Literal Host blocks only. Never evaluate Match, ProxyCommand, Include or shell substitutions. */
export async function sshCandidates(): Promise<SshRoute[]> {
  if (process.env.LAIR_OPT_DIST) return [];
  try {
    const path = join(homedir(), '.ssh', 'config');
    // The native reader does not follow a link, and a link may name something only Node can open.
    // Ask before reading, so a linked file does not cost a native round trip first.
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return [];
    const found = entry.isSymbolicLink()
      ? processes().sshConfigText(await readLinked(path))
      : await processes().sshConfigFile(path);
    const rows = found.split('\n');
    const routes: SshRoute[] = [];
    for (let i = 0; i + 2 < rows.length && routes.length < 100; i += 3) {
      const port = Number(rows[i + 2]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        routes.push({ host: rows[i], port, user: rows[i + 1] });
      }
    }
    return routes;
  } catch { return []; }
}
