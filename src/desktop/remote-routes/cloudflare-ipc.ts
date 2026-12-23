/**
 * Host Cloudflare IPC 'lair:remote-cloudflare' maps RemoteCloudflareAction to RemoteCloudflareResult without throwing.
 * Expose the 'lair:remote-cloudflare-state' event and app.remote-cloudflare-* AI actions.
 * Return codes only. Expose only codes and allowed RemoteCloudflareStatus fields to the UI, AI and logs. Exclude tokens, certificates, credentials, login URLs and stderr.
 * Reserve reopening or cancelling login, checking the public address and forgetting for the UI.
 */
import { shell } from 'electron';
import { hostname } from 'node:os';
import { CLOUDFLARED_VERSION, cleanChildEnv, defaultSubdomain } from '../../remote/cloudflare-route';
import type { RemoteCloudflareCode, RemoteCloudflareResult, RemoteCloudflareStatus } from '../../remote/shared';
import { WireError, wire } from '../../shared/i18n/wire';
import type { IpcRegister } from '../ipc-register';
import { createCloudflareAccount, type Outcome } from './cloudflare-account';
import { createCloudflareRun, hostStatusFeed } from './cloudflare-run';
import { cloudflareHomeOf, findCloudflared, installCloudflared, type CloudflaredBinary } from './cloudflared-bin';
import type { TunnelManager } from './tunnels';

export interface CloudflareController {
  /** At startup, read app state once and schedule automatic startup if eligible. */
  begin(): Promise<void>;
  /** Handle one UI or AI action without throwing. */
  act(input: unknown): Promise<RemoteCloudflareResult>;
  /** Stop downloads, login, run subscriptions and checks on exit, restart or return to this PC. The tunnel manager's closeAll stops children. */
  close(): Promise<void>;
}

export interface CloudflareIpcDeps {
  handle: IpcRegister['handle'];
  dataDirectory: string;
  /** Shared tunnel manager from remote-connect.ts. */
  tunnels: TunnelManager;
  /** Log one code per line. */
  log: (line: string) => void;
  /** Current external listening port from cloudflare.port or null if unknown. */
  externalPort: () => number | null;
  /** Send state events to the window if present. */
  send: (status: RemoteCloudflareStatus) => void;
}

const BINARY_TTL_MS = 10_000;
const CLOSE_WAIT_MS = 5000;

const done = (): Outcome => ({ ok: true, code: null });
const failed = (code: RemoteCloudflareCode): Outcome => ({ ok: false, code });

/** Empty state for guest mode or before initialization. */
function inertStatus(): RemoteCloudflareStatus {
  return { binary: { found: false, source: null, version: null, pinned: CLOUDFLARED_VERSION, installing: false }, mode: null, loggedIn: false, loginRunning: false, loginCode: null,
    zone: null, hostname: null, tunnel: null, stage: 'none', dnsOwned: false, desiredRunning: false, run: { state: 'stopped', connections: 0, code: null },
    publicCheck: 'unknown', tokenSaved: false, pending: null, suggestedName: '' };
}

let controller: CloudflareController | null = null;

export function createCloudflareController(deps: CloudflareIpcDeps): CloudflareController {
  const { dataDirectory, log } = deps;
  const home = cloudflareHomeOf(dataDirectory);
  const env = (): Record<string, string> => cleanChildEnv(process.env, home);
  let binary: CloudflaredBinary | null = null;
  let binaryAt = 0;
  /** close emits one signal to cancel downloads, checks and run verification. */
  const lifetime = new AbortController();
  /** Capture the installation promise before the first await so a second request waits on it. */
  let installTask: Promise<Outcome> | null = null;
  const active = new Set<Promise<unknown>>();
  let closed = false;
  let scheduled = false;

  /** Select cloudflared, reusing a recent result when refresh is false. */
  async function currentBinary(refresh: boolean): Promise<CloudflaredBinary | null> {
    if (!refresh && binaryAt !== 0 && Date.now() - binaryAt < BINARY_TTL_MS) return binary;
    const found = await findCloudflared({ dataDirectory, env: env(), signal: lifetime.signal });
    if (lifetime.signal.aborted) return found;
    binary = found;
    binaryAt = Date.now();
    return binary;
  }

  async function status(refresh: 'none' | 'stale' | 'force'): Promise<RemoteCloudflareStatus> {
    const found = refresh === 'none' ? binary : await currentBinary(refresh === 'force');
    const a = account.status();
    const r = run.info();
    return {
      binary: { found: found !== null, source: found?.source ?? null, version: found?.version ?? null, pinned: CLOUDFLARED_VERSION, installing: installTask !== null },
      mode: a.mode, loggedIn: a.loggedIn, loginRunning: a.loginRunning, loginCode: a.loginCode, zone: a.zone, hostname: a.hostname, tunnel: a.tunnel,
      stage: a.stage, dnsOwned: a.dnsOwned, desiredRunning: a.desiredRunning,
      run: { state: r.state, connections: r.connections, code: r.code },
      publicCheck: r.publicCheck, tokenSaved: a.tokenSaved, pending: a.pending,
      suggestedName: defaultSubdomain(hostname(), hostStatusFeed.now()?.hostId ?? ''),
    };
  }

  /** Notify the UI once per tick for all state changes without a timer. */
  function notify(): void {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      void status('none').then(next => { if (!closed) deps.send(next); }).catch(() => undefined);
    });
  }

  const account = createCloudflareAccount({ dataDirectory, log, changed: notify, openExternal: url => shell.openExternal(url) });
  const run = createCloudflareRun({ tunnels: deps.tunnels, dataDirectory, log, changed: notify, host: hostStatusFeed, account, findBinary: () => currentBinary(true) });

  async function runInstall(): Promise<Outcome> {
    try {
      if (await currentBinary(true)) return done(); // Already installed.
      if (lifetime.signal.aborted) return failed('failed');
      const result = await installCloudflared({ dataDirectory, env: env(), signal: lifetime.signal });
      if (result.ok) {
        if (!lifetime.signal.aborted) { binary = result.binary; binaryAt = Date.now(); }
        log('cloudflare install ok');
        return done();
      }
      log(`cloudflare install ${result.code}`);
      return failed(result.code);
    } catch {
      return failed('failed');
    }
  }

  /** Share the installation promise across concurrent requests by capturing it before the first await. */
  function install(): Promise<Outcome> {
    if (closed) return Promise.resolve(failed('busy'));
    if (installTask) return installTask;
    const task: Promise<Outcome> = runInstall().finally(() => {
      if (installTask === task) installTask = null;
      notify();
    });
    installTask = task;
    notify();
    return task;
  }

  async function dispatch(value: Partial<Record<string, unknown>>): Promise<Outcome> {
    switch (value.kind) {
      case 'status': return done();
      case 'install': return install();
      case 'login': {
        const found = await currentBinary(true);
        return found ? account.startLogin(found.path, value.fresh === true) : failed('missing-binary');
      }
      case 'login-reopen': return account.reopenLogin();
      case 'login-cancel': await account.cancelLogin(); return done();
      case 'create': {
        if (typeof value.subdomain !== 'string' || (value.domain !== undefined && typeof value.domain !== 'string')) return failed('name-invalid');
        const found = await currentBinary(true);
        if (!found) return failed('missing-binary');
        return account.create({ binaryPath: found.path, subdomain: value.subdomain, ...(value.domain !== undefined ? { domain: value.domain } : {}),
          externalPort: deps.externalPort() ?? hostStatusFeed.now()?.port ?? null });
      }
      case 'save-token': {
        if (typeof value.token !== 'string' || typeof value.hostname !== 'string') return failed('token-invalid');
        return account.saveToken({ token: value.token, hostname: value.hostname });
      }
      case 'start': {
        const code = await run.start();
        return code === null ? done() : failed(code);
      }
      case 'stop': await run.stop(); return done();
      case 'check': await run.recheck(); return done();
      case 'delete': {
        if (typeof value.tunnelId !== 'string') return failed('target-changed');
        const found = await currentBinary(false);
        return account.remove({ binaryPath: found?.path ?? null, tunnelId: value.tunnelId, stopRun: () => run.stop() });
      }
      case 'forget': return account.forget({ stopRun: () => run.stop() });
      default: return failed('failed');
    }
  }

  return {
    async begin() {
      await account.init();
      if (closed) return;
      run.begin();
      void currentBinary(true).then(() => notify()).catch(() => undefined);
    },
    async act(input) {
      const value = (input !== null && typeof input === 'object' ? input : {}) as Partial<Record<string, unknown>>;
      const task = (async (): Promise<RemoteCloudflareResult> => {
        let outcome: Outcome;
        try { outcome = await dispatch(value); } catch { outcome = failed('failed'); }
        let next: RemoteCloudflareStatus;
        try { next = await status(value.kind === 'status' ? 'stale' : 'none'); } catch { next = inertStatus(); }
        return { ok: outcome.ok, code: outcome.code, status: next };
      })();
      active.add(task);
      const drop = (): void => { active.delete(task); };
      task.then(drop, drop);
      return task;
    },
    async close() {
      closed = true;
      lifetime.abort();
      // Wait up to 5 seconds for installation, actions, run cleanup and account cleanup. The shared signal already cancelled downloads, checks and HTTP probes.
      const waits: Array<Promise<unknown>> = [run.dispose(), account.close(), ...active];
      if (installTask) waits.push(installTask);
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); });
      await Promise.race([Promise.allSettled(waits), limit]);
      if (timer) clearTimeout(timer);
    },
  };
}

/** Register local window IPC 'lair:remote-cloudflare' and return the controller shared with cloudflareAiAction. */
export function registerCloudflareIpc(deps: CloudflareIpcDeps): CloudflareController {
  const created = createCloudflareController(deps);
  controller = created;
  deps.handle('lair:remote-cloudflare', async (_event, input: unknown) => created.act(input));
  return created;
}

/** Guest windows cannot run local cloudflared because this computer is not the host. Reject all 'lair:remote-cloudflare' actions with guest-mode. */
export function registerGuestCloudflareIpc(deps: { handle: IpcRegister['handle'] }): void {
  controller = null;
  deps.handle('lair:remote-cloudflare', async (): Promise<RemoteCloudflareResult> => ({ ok: false, code: 'guest-mode', status: inertStatus() }));
}

/** Select allowed AI status fields explicitly even though tokens, URLs, certificates and stderr are already absent. */
function aiStatus(status: RemoteCloudflareStatus): Record<string, unknown> {
  return {
    binary: { found: status.binary.found, source: status.binary.source, version: status.binary.version, pinned: status.binary.pinned, installing: status.binary.installing },
    mode: status.mode, loggedIn: status.loggedIn, loginRunning: status.loginRunning, loginCode: status.loginCode ?? null,
    zone: status.zone, hostname: status.hostname, tunnel: status.tunnel ? { id: status.tunnel.id, name: status.tunnel.name } : null,
    stage: status.stage, dnsOwned: status.dnsOwned, desiredRunning: status.desiredRunning,
    run: { state: status.run.state, connections: status.run.connections, code: status.run.code },
    publicCheck: status.publicCheck, tokenSaved: status.tokenSaved, pending: status.pending,
  };
}

/**
 * AI actions cover remote-cloudflare-status, install, login, create, start, stop and delete. Mutations pass any required approval prompt first.
 * Login returns after spawning the child so the user can choose in the browser. Delete returns target-changed if tunnelId differs from the current tunnel.
 */
export async function cloudflareAiAction(request: Record<string, unknown>): Promise<unknown> {
  let action: Record<string, unknown>;
  switch (request.kind) {
    case 'remote-cloudflare-save-token': action = { kind: 'save-token', token: request.token, hostname: request.hostname }; break;
    case 'remote-cloudflare-status': action = { kind: 'status' }; break;
    case 'remote-cloudflare-install': action = { kind: 'install' }; break;
    case 'remote-cloudflare-login': action = { kind: 'login' }; break;
    case 'remote-cloudflare-create': action = { kind: 'create', subdomain: request.subdomain, ...(request.domain !== undefined ? { domain: request.domain } : {}) }; break;
    case 'remote-cloudflare-start': action = { kind: 'start' }; break;
    case 'remote-cloudflare-stop': action = { kind: 'stop' }; break;
    case 'remote-cloudflare-delete': action = { kind: 'delete', tunnelId: request.tunnelId }; break;
    default: throw new WireError(wire('wireRemote.app.remoteUnknownAction'), '알 수 없는 원격 동작입니다.');
  }
  if (!controller) return { ok: false, code: 'guest-mode' };
  const result = await controller.act(action);
  return { ok: result.ok, code: result.code, status: aiStatus(result.status) };
}
