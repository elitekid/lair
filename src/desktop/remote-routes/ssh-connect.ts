/**
 * Client SSH flow from link or manual input through host key verification, an app key tunnel and code registration.
 * If the key fails, use a temporary tunnel with the host OS password. Install the public key only after registration succeeds, then reopen with the key to verify.
 * Return result codes without throwing or supplying UI text. Keep raw links, registration codes and passwords local to this call and out of logs, errors and results.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { hostname } from 'node:os';
import { t as systemText } from '../../shared/i18n/desktop-system';
import { DEFAULT_CLOUDFLARE_PORT, normalizePairCode, shortHostId } from '../../remote/shared';
import {
  buildAuthorizedKeyLine, buildSshTunnelArgs, isValidSshHost, isValidSshPort, isValidSshUser, parseSshLink,
  SSH_FORBIDDEN_REMOTE_PORT, type SshPublicKey, type SshRoute,
} from '../../remote/ssh-route';
import type { RemoteSshConnectParams, RemoteSshConnectResult } from '../../remote/shared';
import type { GuestHost } from '../remote-guest';
import { openFirstLoginSession } from './ssh-first-login';
import { addKnownHost, appKnownHostsPath, ensureAppKey, findSshTool, parseKeyscanOutput, runKeyscan, readAppPublicKey, appKeyPath } from './ssh-keys';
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
  const built = buildSshTunnelArgs({
    user: target.user, host: target.host, port: target.port, identityFile: appKeyPath(deps.dataDirectory), knownHostsFile: appKnownHostsPath(deps.dataDirectory),
    batchMode: true, passwordAuth: false, localPort, remotePort: target.remotePort, tailscalePort: target.tailscalePort ?? null,
  });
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

/** Skip repeat confirmation if the app's known_hosts already has this key for the host and port. */
async function knownHostsHas(dataDirectory: string, route: SshRoute, key: SshPublicKey): Promise<boolean> {
  let text = '';
  try { text = await readFile(appKnownHostsPath(dataDirectory), 'utf8'); } catch { return false; }
  const pattern = route.port === 22 ? route.host : `[${route.host}]:${route.port}`;
  return text.split(/\r?\n/).some(line => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 3 && parts[0]?.split(',').includes(pattern) === true && parts[1] === key.type && parts[2] === key.base64;
  });
}

// ---------------------------------------------------------------------------
// Parse input.
// ---------------------------------------------------------------------------

interface Plan {
  routes: SshRoute[];
  hostKey: SshPublicKey | null;
  remotePort: number;
  tailscalePort: number | null;
  code: string;
  expectedHostId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function planOf(params: RemoteSshConnectParams): Plan | { code: string } {
  const fromParams = typeof params.code === 'string' ? normalizePairCode(params.code) : '';
  if (typeof params.link === 'string' && params.link.trim()) {
    const text = params.link.trim();
    if (!/^lair:\/\/pair\?/i.test(text)) return { code: 'invalid-input' };
    const query = new URLSearchParams(text.slice(text.indexOf('?') + 1));
    const info = parseSshLink(query);
    if (info.routes.length === 0) return { code: 'no-route' };
    // Require the link's sp for the remote port. Reject the Tailscale identity header port (47881) and the link's tp.
    if (info.externalPort === null) return { code: 'no-port' };
    if (info.externalPort === SSH_FORBIDDEN_REMOTE_PORT || info.externalPort === info.tailscalePort) return { code: 'forbidden-remote-port' };
    const code = normalizePairCode(query.get('c') ?? '') || fromParams;
    if (!/^[0-9A-Z]{10}$/.test(code)) return { code: 'no-code' };
    const pc = query.get('pc') ?? '';
    return { routes: info.routes, hostKey: info.hostKey, remotePort: info.externalPort, tailscalePort: info.tailscalePort, code, ...(UUID.test(pc) ? { expectedHostId: pc.toLowerCase() } : {}) };
  }
  const manual = params.manual;
  if (manual && isValidSshUser(manual.user) && isValidSshHost(manual.host) && isValidSshPort(manual.port)) {
    if (!/^[0-9A-Z]{10}$/.test(fromParams)) return { code: 'no-code' };
    // Without a link, assume the default external port. A different host setting causes a forward failure.
    return { routes: [{ user: manual.user, host: manual.host, port: manual.port }], hostKey: null, remotePort: DEFAULT_CLOUDFLARE_PORT, tailscalePort: null, code: fromParams };
  }
  return { code: 'invalid-input' };
}

// ---------------------------------------------------------------------------
// Connect.
// ---------------------------------------------------------------------------

type RouteOutcome =
  | { kind: 'done'; result: RemoteSshConnectResult }
  | { kind: 'auth' }
  | { kind: 'stop'; code: string }
  | { kind: 'next'; code: string };

export async function connectOverSsh(deps: SshConnectDeps, params: RemoteSshConnectParams): Promise<RemoteSshConnectResult> {
  // Default an empty computer name to the OS hostname, as in registerFromWindow in remote-connect.ts.
  const deviceName = (typeof params.deviceName === 'string' ? params.deviceName.trim() : '') || hostname().replace(/\.local$/, '') || systemText('desktopSystem.device.thisComputer');
  if (deps.signal?.aborted) return { kind: 'failed', code: 'cancelled' };
  const plan = planOf(params);
  if (!('routes' in plan)) return { kind: 'failed', code: plan.code };
  const ssh = await findSshTool('ssh');
  if (!ssh.found) return { kind: 'failed', code: 'missing-ssh' };

  // Establish the host key before sending a password.
  const hostKeyStep = await prepareHostKey(deps, plan, params.hostKeyConfirmed);
  if ('stop' in hostKeyStep) return hostKeyStep.stop;
  // Start with the address that returned the key to avoid repeating earlier timeouts.
  const reached = hostKeyStep.reached;
  const routes = reached ? [reached, ...plan.routes.filter(route => route !== reached)] : plan.routes;

  const key = await ensureAppKey({ dataDirectory: deps.dataDirectory, deviceName });
  if (!key.ok) return { kind: 'failed', code: key.code === 'missing' ? 'missing-ssh' : 'key-failed' };
  const publicKey = await readAppPublicKey(deps.dataDirectory);
  if (!publicKey) return { kind: 'failed', code: 'key-failed' };

  const targetOf = (route: SshRoute): SshTarget => ({ ...route, remotePort: plan.remotePort, ...(plan.tailscalePort !== null ? { tailscalePort: plan.tailscalePort } : {}) });
  const registerAt = (route: SshRoute, localPort: number) =>
    deps.register({ address: `http://127.0.0.1:${localPort}`, deviceName, code: plan.code, expectedHostId: plan.expectedHostId, ssh: targetOf(route) });

  // 1) Try the app key tunnel. Advance to the next address on refusal, timeout or other reachability failures.
  let authRoute: SshRoute | null = null;
  let lastCode = 'other';
  for (const route of routes) {
    const id = `register-${randomUUID()}`;
    const outcome: RouteOutcome = await (async (): Promise<RouteOutcome> => {
      try {
        const opened = await openKeyTunnel(deps, id, targetOf(route));
        if (!opened.ok) return { kind: 'stop', code: opened.code };
        if (opened.state.state === 'ready') {
          const registered = await registerAt(route, opened.localPort);
          if (!registered.ok) return { kind: 'done', result: { kind: 'failed', code: registered.code, ...(registered.message ? { message: registered.message } : {}) } };
          return { kind: 'done', result: { kind: 'registered', hostId: registered.host.hostId, hostName: registered.host.hostName, shortId: shortHostId(registered.host.hostId) } };
        }
        const code = opened.state.code ?? 'other';
        // Negotiation failures reached the SSH server. Report the cause even while retrying and keep the same address.
        if (code === 'negotiate') return { kind: 'stop', code };
        if (opened.state.state === 'failed') return code === 'auth' ? { kind: 'auth' } : code === 'hostkey' || code === 'forward' ? { kind: 'stop', code } : { kind: 'next', code };
        return { kind: 'next', code };
      } catch {
        return { kind: 'next', code: 'other' };
      } finally {
        await deps.tunnels.close(id);
      }
    })();
    if (outcome.kind === 'done') return outcome.result;
    if (outcome.kind === 'stop') return { kind: 'failed', code: outcome.code };
    if (outcome.kind === 'auth') { authRoute = route; break; }
    lastCode = outcome.code;
  }
  if (!authRoute) return { kind: 'failed', code: lastCode };

  // 2) The key failed. Only the user can supply the host OS account password for initial login.
  if (typeof params.password !== 'string' || params.password.length === 0) return { kind: 'need-password' };
  return passwordFlow(deps, { plan, route: authRoute, password: params.password, publicKey, ssh: ssh.path, deviceName, target: targetOf(authRoute), registerAt });
}

/** Prepare known_hosts. Return stop if confirmation is needed, otherwise the address that supplied the key or null if none. */
async function prepareHostKey(deps: SshConnectDeps, plan: Plan, confirmed: string | undefined): Promise<{ stop: RemoteSshConnectResult } | { reached: SshRoute | null }> {
  const write = async (hostKey: SshPublicKey): Promise<RemoteSshConnectResult | null> => {
    for (const route of plan.routes) {
      const added = await addKnownHost({ dataDirectory: deps.dataDirectory, host: route.host, port: route.port, hostKey: hostKey.line });
      if (!added.ok) return { kind: 'failed', code: added.code === 'invalid' ? 'invalid-input' : 'key-failed' };
    }
    return null;
  };
  const wrap = (failed: RemoteSshConnectResult | null, reached: SshRoute | null) => failed ? { stop: failed } : { reached };
  // Trust a full host public key in the link because the link already carries the secret registration code.
  if (plan.hostKey) return wrap(await write(plan.hostKey), null);
  // For manual input or links without a key, require fingerprint confirmation after ssh-keyscan.
  const tool = await findSshTool('ssh-keyscan');
  if (!tool.found) return { stop: { kind: 'failed', code: 'missing-ssh' } };
  // Try later addresses if the first (such as a home LAN) is unreachable. Use the first to return a key.
  let scanned: SshPublicKey | null = null;
  let scannedRoute: SshRoute | null = null;
  for (const route of plan.routes) {
    const output = await runKeyscan(tool.path, route.host, route.port);
    const key = output === null ? null : parseKeyscanOutput(output);
    if (key) { scanned = key; scannedRoute = route; break; }
  }
  if (!scanned || !scannedRoute) return { stop: { kind: 'failed', code: 'hostkey-scan' } };
  const fingerprint = sshFingerprint(scanned);
  if (!(await knownHostsHas(deps.dataDirectory, scannedRoute, scanned)) && confirmed !== fingerprint) return { stop: { kind: 'confirm-hostkey', fingerprint } };
  return wrap(await write(scanned), scannedRoute);
}

interface PasswordInput {
  plan: Plan;
  route: SshRoute;
  password: string;
  publicKey: string;
  ssh: string;
  deviceName: string;
  target: SshTarget;
  registerAt(route: SshRoute, localPort: number): Promise<{ ok: true; host: GuestHost } | { ok: false; code: string; message?: string }>;
}

/** Register through a temporary password tunnel. Only on success install the public key, close and verify by reopening with the key. Keep the password local. */
async function passwordFlow(deps: SshConnectDeps, input: PasswordInput): Promise<RemoteSshConnectResult> {
  const { plan, route } = input;
  let localPort: number;
  try { localPort = await pickFreeLocalPort(plan.remotePort); } catch { return { kind: 'failed', code: 'other' }; }
  const opened = await openFirstLoginSession({
    sshPath: input.ssh, user: route.user, host: route.host, port: route.port, identityFile: appKeyPath(deps.dataDirectory), knownHostsFile: appKnownHostsPath(deps.dataDirectory),
    localPort, remotePort: plan.remotePort, tailscalePort: plan.tailscalePort, password: input.password, loadPty: deps.loadPty, signal: deps.signal,
  });
  if (!opened.ok) return { kind: 'failed', code: opened.code === 'invalid' ? 'invalid-input' : opened.code };
  const session = opened.session;
  // On shutdown cancellation, kill the PTY. close waits for exit and can overlap the finally block's close.
  const onAbort = (): void => { void session.close(); };
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  if (deps.signal?.aborted) onAbort();
  let registered: { hostId: string; hostName: string; shortId: string } | null = null;
  try {
    const result = await input.registerAt(route, session.localPort);
    // Skip key installation if registration fails, for example due to an incorrect code.
    if (!result.ok) return { kind: 'failed', code: result.code, ...(result.message ? { message: result.message } : {}) };
    registered = { hostId: result.host.hostId, hostName: result.host.hostName, shortId: shortHostId(result.host.hostId) };
    const platform = result.host.hostPlatform === 'win32' ? 'win32' : 'posix';
    const line = buildAuthorizedKeyLine({ publicKey: input.publicKey, deviceId: randomUUID(), deviceName: input.deviceName, permitPort: plan.remotePort, platform });
    const installed = line ? await session.installKey(line, platform) : 'invalid';
    if (installed !== 'done') {
      // Registration and SSH settings are saved. Pasting the public key into the host app's device key field enables connection on next startup.
      deps.log(`SSH 키 넣기 실패 · ${installed}`);
      return { kind: 'failed', code: 'key-install-failed' };
    }
  } finally {
    deps.signal?.removeEventListener('abort', onAbort);
    await session.close();
  }
  if (deps.signal?.aborted) return { kind: 'failed', code: 'cancelled' };
  // Reopen in BatchMode with the key to verify.
  const id = `register-${randomUUID()}`;
  try {
    const verified = await openKeyTunnel(deps, id, input.target);
    if (!verified.ok) return { kind: 'failed', code: verified.code };
    if (verified.state.state !== 'ready') return { kind: 'failed', code: verified.state.code ?? 'not-ready' };
    return registered ? { kind: 'registered', ...registered } : { kind: 'failed', code: 'other' };
  } finally {
    await deps.tunnels.close(id);
  }
}
