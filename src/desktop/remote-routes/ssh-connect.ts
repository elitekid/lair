/**
 * Client SSH flow from link or manual input through host key verification, an app key tunnel and code registration.
 * If the key fails, use a temporary tunnel with the host OS password. Install the public key only after registration succeeds, then reopen with the key to verify.
 * Return result codes without throwing or supplying UI text. Keep raw links, registration codes and passwords local to this call and out of logs, errors and results.
 * The order of the attempt is decided in native/processes/ssh_guest.pruv; this module performs each effect it names.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { hostname } from 'node:os';
import { t as systemText } from '../../shared/i18n/desktop-system';
import { DEFAULT_CLOUDFLARE_PORT, normalizePairCode, shortHostId } from '../../remote/shared';
import { isValidSshHost, isValidSshPort, isValidSshUser, parseSshLink, parseSshPublicKey, type SshPublicKey, type SshRoute } from '../../remote/ssh-route';
import { processes } from '../../backend/process-native';
import type { RemoteSshConnectParams, RemoteSshConnectResult } from '../../remote/shared';
import type { GuestHost } from '../remote-guest';
import { openFirstLoginSession, type FirstLoginSession } from './ssh-first-login';
import { addKnownHost, appKnownHostsPath, buildSshArgs, ensureAppKey, findSshTool, readAppPublicKey, appKeyPath } from './ssh-keys';
import { pickFreeLocalPort, type TunnelManager, type TunnelState } from './tunnels';

type SshTarget = NonNullable<GuestHost['ssh']>;

export interface SshConnectDeps {
  dataDirectory: string;
  tunnels: TunnelManager;
  /** Load node-pty only for the initial password session. */
  loadPty: () => typeof import('node-pty');
  /** Call registerWithHost without propagating exceptions. Failures use gateway codes, 'register-unknown' or 'register-failed'. */
  register(input: { address: string; deviceName: string; code: string; expectedHostId?: string; ssh: SshTarget }): Promise<{ ok: true; host: GuestHost } | { ok: false; code: string; message?: string }>;
  /** Log one line without links, registration codes, passwords or keys. */
  log(line: string): void;
  /** Shutdown signals cancellation, terminates the initial password PTY and waits for exit. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// As in src/remote/reach-probe.ts, a Lair refusal to an unauthenticated hello confirms that the tunnel reaches Lair.
// ---------------------------------------------------------------------------

const DOOR_BODY_LIMIT = 64 * 1024;

/** Return true for a Lair refusal ({error:{code,message}}) from the gateway at 127.0.0.1:port. Ignore redirects and time out after 5 seconds. */
export function doorAnswers(port: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const finish = (value: boolean): void => { if (done) return; done = true; resolve(value); };
    const request = httpRequest({ host: '127.0.0.1', port, path: '/lair/hello', method: 'POST', agent: false, timeout: timeoutMs,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': 2 } }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > DOOR_BODY_LIMIT) { request.destroy(); finish(false); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: { code?: unknown; message?: unknown } };
          finish(typeof json.error?.code === 'string' && typeof json.error.message === 'string');
        } catch { finish(false); }
      });
      response.on('error', () => finish(false));
    });
    request.on('timeout', () => { request.destroy(); finish(false); });
    request.on('error', () => finish(false));
    request.end('{}');
  });
}

// ---------------------------------------------------------------------------
// Key tunnel shared by registration, verification and guest startup.
// ---------------------------------------------------------------------------

export type OpenKeyTunnelResult = { ok: true; state: TunnelState; localPort: number } | { ok: false; code: 'missing-ssh' | 'invalid-input' | 'forbidden-remote-port' | 'other' };

/** Open a managed BatchMode ssh -L tunnel by ID using the app key and a free local port. Check the gateway response for readiness and return the first ready, failed or retrying state. */
export async function openKeyTunnel(deps: { dataDirectory: string; tunnels: TunnelManager; signal?: AbortSignal }, id: string, target: SshTarget): Promise<OpenKeyTunnelResult> {
  const { signal } = deps;
  signal?.throwIfAborted();
  const tool = await findSshTool('ssh');
  signal?.throwIfAborted();
  if (!tool.found) return { ok: false, code: 'missing-ssh' };
  let localPort: number;
  try { localPort = await pickFreeLocalPort(target.remotePort); } catch { return { ok: false, code: 'other' }; }
  const built = buildSshArgs({
    user: target.user, host: target.host, port: target.port, identityFile: appKeyPath(deps.dataDirectory), knownHostsFile: appKnownHostsPath(deps.dataDirectory),
    batchMode: true, passwordAuth: false,
  }, { localPort, remotePort: target.remotePort, tailscalePort: target.tailscalePort ?? null });
  if (!built.ok) return { ok: false, code: built.code };
  signal?.throwIfAborted();
  let closing: Promise<void> | undefined;
  const close = () => { closing = deps.tunnels.close(id); };
  signal?.addEventListener('abort', close, { once: true });
  try {
    const state = await deps.tunnels.open(id, { command: tool.path, args: built.args, localPort, ready: () => doorAnswers(localPort) }, signal);
    signal?.throwIfAborted();
    return { ok: true, state, localPort };
  } finally {
    signal?.removeEventListener('abort', close);
    await closing;
  }
}

// ---------------------------------------------------------------------------
// Store the link's k= directly in known_hosts. Manual entries require fingerprint confirmation after ssh-keyscan.
// ---------------------------------------------------------------------------

/** OpenSSH public key fingerprint ('SHA256:' plus unpadded base64). */
export function sshFingerprint(key: SshPublicKey): string {
  return `SHA256:${createHash('sha256').update(Buffer.from(key.base64, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

// ---------------------------------------------------------------------------
// Read the link or manual input with the shared rules.
// ---------------------------------------------------------------------------

interface Input {
  /** 1 link, 2 manual, 0 neither. */
  kind: number;
  pairUrl: boolean;
  routes: SshRoute[];
  hostKey: SshPublicKey | null;
  externalPort: number | null;
  tailscalePort: number | null;
  linkCode: string;
  pc: string;
}

function inputOf(params: RemoteSshConnectParams): Input {
  const none: Input = { kind: 0, pairUrl: false, routes: [], hostKey: null, externalPort: null, tailscalePort: null, linkCode: '', pc: '' };
  if (typeof params.link === 'string' && params.link.trim()) {
    const text = params.link.trim();
    if (!/^lair:\/\/pair\?/i.test(text)) return { ...none, kind: 1 };
    const query = new URLSearchParams(text.slice(text.indexOf('?') + 1));
    const info = parseSshLink(query);
    return { kind: 1, pairUrl: true, ...info, linkCode: normalizePairCode(query.get('c') ?? ''), pc: query.get('pc') ?? '' };
  }
  const manual = params.manual;
  return manual && isValidSshUser(manual.user) && isValidSshHost(manual.host) && isValidSshPort(manual.port)
    ? { ...none, kind: 2, routes: [{ user: manual.user, host: manual.host, port: manual.port }] } : none;
}

// ---------------------------------------------------------------------------
// Connect.
// ---------------------------------------------------------------------------

type Effect =
  | { do: 'findSsh'; code: string; expectedHostId: string; remotePort: number; tailscalePort: number }
  | { do: 'findKeyscan' | 'scan' | 'trust' | 'trustLink' | 'trustScanned' | 'appKey' | 'open' | 'register' | 'firstLogin' | 'registerSession' | 'install' | 'closeSession' | 'verify'; route: number; close: boolean }
  | { do: 'done'; kind: 'failed' | 'registered' | 'need-password' | 'confirm-hostkey'; code: string; register: boolean; close: boolean };

type Registration = { ok: true; host: GuestHost } | { ok: false; code: string; message?: string };

export async function connectOverSsh(deps: SshConnectDeps, params: RemoteSshConnectParams): Promise<RemoteSshConnectResult> {
  // Default an empty computer name to the OS hostname, as in registerFromWindow in remote-connect.ts.
  const deviceName = (typeof params.deviceName === 'string' ? params.deviceName.trim() : '') || hostname().replace(/\.local$/, '') || systemText('desktopSystem.device.thisComputer');
  const native = processes();
  const input = inputOf(params);
  const password = typeof params.password === 'string' ? params.password : '';
  const state = native.shConnectNew(deps.signal?.aborted === true, input.kind, input.pairUrl, input.routes.length, input.hostKey !== null,
    input.externalPort ?? -1, input.tailscalePort ?? -1, input.linkCode, input.pc,
    typeof params.code === 'string' ? normalizePairCode(params.code) : '', DEFAULT_CLOUDFLARE_PORT, password.length > 0);
  const step = (event: string, ok = false, code = '', tunnelState = '', failure = ''): Effect =>
    JSON.parse(native.shConnectStep(state, event, ok, code, tunnelState, failure)) as Effect;

  let plan = { code: '', expectedHostId: '', remotePort: 0, tailscalePort: -1 };
  let ssh = '';
  let keyscan = '';
  let scanned: SshPublicKey | null = null;
  let fingerprint = '';
  let publicKey = '';
  let localPort = 0;
  let registration: Registration | null = null;
  let tunnel: string | null = null;
  let session: FirstLoginSession | null = null;
  // On shutdown cancellation, kill the PTY. close waits for exit and can overlap the close below.
  const onAbort = (): void => { void session?.close(); };

  const targetOf = (route: SshRoute): SshTarget => ({ ...route, remotePort: plan.remotePort, ...(plan.tailscalePort >= 0 ? { tailscalePort: plan.tailscalePort } : {}) });
  const registerAt = (route: SshRoute, port: number) =>
    deps.register({ address: `http://127.0.0.1:${port}`, deviceName, code: plan.code, expectedHostId: plan.expectedHostId || undefined, ssh: targetOf(route) });
  const closeTunnel = async (): Promise<void> => {
    const id = tunnel;
    tunnel = null;
    if (id) await deps.tunnels.close(id);
  };
  const closeSession = async (): Promise<void> => {
    const open = session;
    if (!open) return;
    deps.signal?.removeEventListener('abort', onAbort);
    await open.close();
    session = null;
  };
  const openAt = async (route: SshRoute): Promise<Effect> => {
    tunnel = `register-${randomUUID()}`;
    const opened = await openKeyTunnel(deps, tunnel, targetOf(route));
    if (!opened.ok) return step('opened', false, opened.code);
    localPort = opened.localPort;
    return step('opened', true, '', opened.state.state, opened.state.code ?? '');
  };

  let effect = step('start');
  try {
    for (;;) {
      if ('close' in effect && effect.close) await closeTunnel();
      switch (effect.do) {
        case 'done': {
          await closeSession();
          await closeTunnel();
          if (effect.kind === 'need-password') return { kind: 'need-password' };
          if (effect.kind === 'confirm-hostkey') return { kind: 'confirm-hostkey', fingerprint };
          if (effect.kind === 'registered') {
            const host = (registration as Extract<Registration, { ok: true }> | null)?.host;
            return host ? { kind: 'registered', hostId: host.hostId, hostName: host.hostName, shortId: shortHostId(host.hostId) } : { kind: 'failed', code: 'other' };
          }
          const refused = effect.register && registration && !(registration as Registration).ok ? registration as Extract<Registration, { ok: false }> : null;
          return refused ? { kind: 'failed', code: refused.code, ...(refused.message ? { message: refused.message } : {}) } : { kind: 'failed', code: effect.code };
        }
        case 'findSsh': {
          plan = effect;
          const tool = await findSshTool('ssh');
          ssh = tool.found ? tool.path : '';
          effect = step('ssh', tool.found);
          break;
        }
        case 'findKeyscan': {
          const tool = await findSshTool('ssh-keyscan');
          keyscan = tool.found ? tool.path : '';
          effect = step('keyscan', tool.found);
          break;
        }
        case 'scan': {
          const route = input.routes[effect.route];
          scanned = parseSshPublicKey(await native.shKeyscan(new native.PruvCancel(), keyscan, route.host, route.port));
          effect = step('scanned', scanned !== null);
          break;
        }
        case 'trust': {
          // Skip repeat confirmation if the app's known_hosts already has this key for the host and port.
          const route = input.routes[effect.route];
          fingerprint = sshFingerprint(scanned!);
          const known = await native.shKnownHas(appKnownHostsPath(deps.dataDirectory), route.host, route.port, scanned!.type, scanned!.base64);
          effect = step('trusted', known || params.hostKeyConfirmed === fingerprint);
          break;
        }
        // Trust a full host public key in the link because the link already carries the secret registration code.
        case 'trustLink': case 'trustScanned': {
          const hostKey = (effect.do === 'trustLink' ? input.hostKey : scanned)!;
          let failed = '';
          for (const route of input.routes) {
            const added = await addKnownHost({ dataDirectory: deps.dataDirectory, host: route.host, port: route.port, hostKey: hostKey.line });
            if (!added.ok) { failed = added.code; break; }
          }
          effect = step('wrote', !failed, failed);
          break;
        }
        case 'appKey': {
          const key = await ensureAppKey({ dataDirectory: deps.dataDirectory, deviceName });
          publicKey = key.ok ? await readAppPublicKey(deps.dataDirectory) ?? '' : '';
          effect = step('appKey', publicKey !== '', key.ok ? 'failed' : key.code);
          break;
        }
        // 1) Try the app key tunnel. Advance to the next address on refusal, timeout or other reachability failures.
        case 'open': {
          try { effect = await openAt(input.routes[effect.route]); } catch { effect = step('thrown'); }
          break;
        }
        case 'register': {
          try {
            registration = await registerAt(input.routes[effect.route], localPort);
            effect = step('registered', registration.ok);
          } catch {
            effect = step('thrown');
          }
          break;
        }
        // 2) The key failed. Only the user can supply the host OS account password for initial login.
        case 'firstLogin': {
          const route = input.routes[effect.route];
          let port: number;
          try { port = await pickFreeLocalPort(plan.remotePort); } catch { effect = step('session', false, 'other'); break; }
          const opened = await openFirstLoginSession({
            sshPath: ssh, user: route.user, host: route.host, port: route.port, identityFile: appKeyPath(deps.dataDirectory), knownHostsFile: appKnownHostsPath(deps.dataDirectory),
            localPort: port, remotePort: plan.remotePort, tailscalePort: plan.tailscalePort >= 0 ? plan.tailscalePort : null, password, loadPty: deps.loadPty, signal: deps.signal,
          });
          if (!opened.ok) { effect = step('session', false, opened.code); break; }
          session = opened.session;
          deps.signal?.addEventListener('abort', onAbort, { once: true });
          if (deps.signal?.aborted) onAbort();
          effect = step('session', true);
          break;
        }
        case 'registerSession': {
          // Skip key installation if registration fails, for example due to an incorrect code.
          registration = await registerAt(input.routes[effect.route], session!.localPort);
          effect = step('registered', registration.ok);
          break;
        }
        case 'install': {
          const platform = (registration as Extract<Registration, { ok: true }>).host.hostPlatform === 'win32' ? 'win32' : 'posix';
          const line = native.shKeyLine(publicKey, randomUUID(), deviceName, plan.remotePort, platform === 'win32');
          const installed = line ? await session!.installKey(line, platform) : 'invalid';
          // Registration and SSH settings are saved. Pasting the public key into the host app's device key field enables connection on next startup.
          if (installed !== 'done') deps.log(`SSH 키 넣기 실패 · ${installed}`);
          effect = step('installed', false, installed);
          break;
        }
        case 'closeSession': {
          await closeSession();
          effect = step('closed', deps.signal?.aborted !== true);
          break;
        }
        // Reopen in BatchMode with the key to verify.
        case 'verify': {
          effect = await openAt(input.routes[effect.route]);
          break;
        }
      }
    }
  } finally {
    await closeSession();
    await closeTunnel();
  }
}
