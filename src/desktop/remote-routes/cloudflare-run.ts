/**
 * Keep cloudflared running through the shared tunnel manager (tunnelsOf) injected from remote-connect.ts.
 * Poll metrics /ready for up to 60 seconds at startup (HTTP 200 and readyConnections >= 1), then refresh the connection count every 15 seconds.
 * Probe publicCheck separately with reach-probe. Start when desiredRunning, the gateway and settings.cloudflare.enabled are on and via is cloudflare or unset.
 * Watch gateway port, via and enabled changes to rewrite config and restart or stop. dispose clears subscriptions, timers and children. Log only codes.
 */
import { Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { cleanChildEnv, classifyCloudflaredFailure, isPermanentRunCode, parseReady, runArgs, runTokenArgs, type CloudflareState } from '../../remote/cloudflare-route';
import { probe } from '../../remote/reach-probe';
import type { CloudflareVia, RemoteCloudflareCode, RemoteStatus } from '../../remote/shared';
import { cloudflareHomeOf } from './cloudflared-bin';
import type { RunPlan } from './cloudflare-account';
import { pickFreeLocalPort, type TunnelCode, type TunnelManager, type TunnelState } from './tunnels';

// ---------------------------------------------------------------------------
// Gateway updates come from onStatus in remote-door.ts via publishHostStatus. Keep only the last value and subscribers at module scope.
// ---------------------------------------------------------------------------

export interface HostSnapshot {
  /** Gateway status is on. */
  doorOn: boolean;
  /** settings.cloudflare.enabled */
  enabled: boolean;
  /** settings.cloudflare.port (external listening port) */
  port: number;
  /** settings.cloudflare.via defaults to cloudflare. */
  via: CloudflareVia | undefined;
  hostId: string;
}

export interface HostFeed {
  now(): HostSnapshot | null;
  /** Return an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

const hostListeners = new Set<() => void>();
let lastHost: HostSnapshot | null = null;

export function publishHostStatus(status: RemoteStatus): void {
  lastHost = { doorOn: status.state === 'on', enabled: status.settings.cloudflare.enabled === true, port: status.settings.cloudflare.port,
    via: status.settings.cloudflare.via, hostId: status.settings.hostId };
  for (const listener of [...hostListeners]) {
    try { listener(); } catch { /* Isolate listener failures so other subscribers receive updates. */ }
  }
}

export const hostStatusFeed: HostFeed = {
  now: () => lastHost,
  subscribe(listener) {
    hostListeners.add(listener);
    return () => { hostListeners.delete(listener); };
  },
};

// ---------------------------------------------------------------------------

export type PublicCheck = 'unknown' | 'checking' | 'ok' | 'protected' | 'unreachable';

export interface CloudflareRunInfo {
  state: 'stopped' | 'starting' | 'ready' | 'retrying' | 'failed';
  connections: number;
  code: RemoteCloudflareCode | null;
  publicCheck: PublicCheck;
}

export interface CloudflareRunDeps {
  /** Shared tunnel manager injected by remote-connect.ts. */
  tunnels: TunnelManager;
  dataDirectory: string;
  /** Log codes only. */
  log: (line: string) => void;
  /** Notify the UI of run changes. */
  changed: () => void;
  host: HostFeed;
  account: {
    state(): CloudflareState;
    /** True only after saving successfully. */
    setDesired(value: boolean): Promise<boolean>;
    prepareRun(externalPort: number): Promise<RunPlan>;
  };
  findBinary: () => Promise<{ path: string } | null>;
  baseEnv?: () => Readonly<Record<string, string | undefined>>;
  /** Check public reachability using reach-probe's probe by default. Stop waiting on abort. */
  probeAddress?: (address: string, signal: AbortSignal) => Promise<{ result: string }>;
}

export interface CloudflareRun {
  /** Subscribe to gateway and tunnel state once at startup and start automatically if eligible. */
  begin(): void;
  /** Save desiredRunning and start. Return a blocking reason such as door-off or null. */
  start(): Promise<RemoteCloudflareCode | null>;
  /** Save desiredRunning as false and stop the child. */
  stop(): Promise<void>;
  /** Recheck public reachability. */
  recheck(): Promise<void>;
  info(): CloudflareRunInfo;
  /** Remove subscriptions, clear timers and stop the child. */
  dispose(): Promise<void>;
}

const TUNNEL_ID = 'cloudflare';
const START_GRACE_MS = 60_000;
const POLL_MS = 15_000;
const REQUEST_MS = 5000;
/** Retry count at 15-second intervals while public DNS propagates. */
const UNREACHABLE_RETRIES = 4;

/** Active connections from 127.0.0.1:<metrics>/ready or null on non-200 or missing responses. Apply a timeout per request. */
function readyConnections(port: number, timeoutMs: number, signal?: AbortSignal): Promise<number | null> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(null); return; }
    let done = false;
    const onAbort = (): void => finish(null);
    const finish = (value: number | null): void => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      request.destroy();
      resolve(value);
    };
    const request = httpRequest({ host: '127.0.0.1', port, path: '/ready', method: 'GET', agent: false, timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; if (body.length > 4096) finish(null); });
      response.on('end', () => finish(parseReady(response.statusCode ?? 0, body)));
      response.on('error', () => finish(null));
    });
    request.on('timeout', () => finish(null));
    request.on('error', () => finish(null));
    signal?.addEventListener('abort', onAbort, { once: true });
    request.end();
  });
}

/** Map manager codes to UI codes. SSH categories do not apply to cloudflared and map to failed. */
function toRunCode(code: TunnelCode | null): RemoteCloudflareCode | null {
  if (code === null) return null;
  if (code === 'not-ready') return 'edge-down';
  if (code === 'spawn') return 'binary-broken';
  if (code === 'exited' || code === 'auth' || code === 'hostkey' || code === 'refused' || code === 'timeout' || code === 'forward' || code === 'negotiate' || code === 'other') return 'failed';
  return code;
}

/**
 * Local DNS (router, Tailscale MagicDNS, etc.) may cache a negative response for a new hostname.
 * For example, 100.100.100.100 returned an empty answer while 1.1.1.1 and 8.8.8.8 resolved it. Only on local resolution failure,
 * retry once via public DNS and probe the address directly with the original certificate name to verify the public route.
 */
async function probeWithPublicDns(address: string): Promise<{ result: string }> {
  const first = await probe(address);
  if (first.result !== 'none' || first.detailI18n?.key !== 'wireDoor.reach.nameNotFound') return first;
  let host: string;
  try { host = new URL(address).hostname; } catch { return first; }
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const ips = await resolver.resolve4(host).catch(() => [] as string[]);
  if (!ips.length) return first;
  return probe(address, url => ({ host: ips[0]!, port: Number(url.port) || 443 }));
}

export function createCloudflareRun(deps: CloudflareRunDeps): CloudflareRun {
  const { tunnels, account, host, log } = deps;
  const baseEnv = deps.baseEnv ?? ((): Readonly<Record<string, string | undefined>> => process.env);
  const lifetime = new AbortController();
  const probeAddress = deps.probeAddress ?? ((address: string, signal: AbortSignal): Promise<{ result: string }> => new Promise((resolve, reject) => {
    // reach-probe accepts no signal. Stop waiting on abort and discard its result when it finishes under its own timeout.
    const onAbort = (): void => reject(new Error('aborted'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    probeWithPublicDns(address).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  }));
  const home = cloudflareHomeOf(deps.dataDirectory);

  let info: CloudflareRunInfo = { state: 'stopped', connections: 0, code: null, publicCheck: 'unknown' };
  /** Key for the running or starting configuration. Matching keys avoid restarts. */
  let key: string | null = null;
  /** Do not retry a permanently failed key until start(). */
  let blocked: string | null = null;
  let metricsPort = 0;
  let pollTimer: NodeJS.Timeout | null = null;
  let polling = false;
  let checkSeq = 0;
  let unreachableTries = 0;
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeTunnel: (() => void) | null = null;

  function setInfo(next: CloudflareRunInfo): void {
    if (next.state === info.state && next.connections === info.connections && next.code === info.code && next.publicCheck === info.publicCheck) return;
    info = next;
    deps.changed();
  }

  function stopPoll(): void {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  /** Return the external listening port if eligible to run or the reason to stop. */
  function wanted(): { run: true; port: number; mode: 'named' | 'token'; tunnelId: string } | { run: false; code: RemoteCloudflareCode | null } {
    const state = account.state();
    if (!state.desiredRunning || !state.tunnelId) return { run: false, code: null };
    const runnable = (state.mode === 'named' && state.stage === 'routed' && state.pending !== 'dns-cleanup-failed') || state.mode === 'token';
    if (!runnable || state.mode === null) return { run: false, code: null };
    const snapshot = host.now();
    if (!snapshot || !snapshot.doorOn || !snapshot.enabled || (snapshot.via !== undefined && snapshot.via !== 'cloudflare')) return { run: false, code: 'door-off' };
    return { run: true, port: snapshot.port, mode: state.mode, tunnelId: state.tunnelId };
  }

  async function closeChild(): Promise<void> {
    key = null;
    stopPoll();
    checkSeq += 1;
    await tunnels.close(TUNNEL_ID).catch(() => undefined);
  }

  async function openChild(port: number, nextKey: string): Promise<void> {
    const block = (code: RemoteCloudflareCode): void => {
      key = nextKey;
      blocked = nextKey;
      setInfo({ state: 'failed', connections: 0, code, publicCheck: 'unknown' });
      log(`cloudflare run ${code}`);
    };
    const binary = await deps.findBinary();
    if (disposed) return;
    if (!binary) { block('missing-binary'); return; }
    const plan = await account.prepareRun(port);
    if (disposed) return;
    if (!plan.ok) { block(plan.code); return; }
    let chosen: number;
    try { chosen = await pickFreeLocalPort(); } catch { block('failed'); return; }
    if (disposed) return;
    metricsPort = chosen;
    const env = plan.mode === 'token' ? cleanChildEnv(baseEnv(), home, { TUNNEL_TOKEN: plan.token }) : cleanChildEnv(baseEnv(), home);
    const args = plan.mode === 'token' ? runTokenArgs({ metricsPort: chosen }) : runArgs({ metricsPort: chosen, configPath: plan.configPath, tunnelId: plan.tunnelId });
    key = nextKey;
    blocked = null;
    setInfo({ state: 'starting', connections: 0, code: null, publicCheck: 'unknown' });
    // Manager events report ready, failed or retrying asynchronously.
    void tunnels.open(TUNNEL_ID, {
      command: binary.path, args, env, replaceEnv: true, localPort: chosen,
      ready: async () => { const count = await readyConnections(chosen, REQUEST_MS, lifetime.signal); return count !== null && count >= 1; },
      readyGraceMs: START_GRACE_MS,
      classify: tail => { const code = classifyCloudflaredFailure(tail, 'run'); return code === 'failed' ? 'other' : code; },
      permanent: code => isPermanentRunCode(code),
    }).catch(() => undefined);
  }

  async function reconcileNow(): Promise<void> {
    if (disposed) return;
    const want = wanted();
    if (!want.run) {
      if (key !== null || info.state !== 'stopped') await closeChild();
      setInfo({ state: 'stopped', connections: 0, code: want.code, publicCheck: 'unknown' });
      return;
    }
    const nextKey = `${want.mode}|${want.tunnelId}|${want.port}`;
    if (key === nextKey || blocked === nextKey) return;
    if (key !== null) await closeChild(); // Port changed. Stop, rewrite config and restart.
    await openChild(want.port, nextKey);
  }

  function enqueue(): Promise<void> {
    queue = queue.then(() => reconcileNow()).catch(() => undefined);
    return queue;
  }

  async function runPublicCheck(): Promise<void> {
    const hostname = account.state().hostname;
    if (!hostname || disposed) return;
    checkSeq += 1;
    const seq = checkSeq;
    setInfo({ ...info, publicCheck: 'checking' });
    let result = 'none';
    try { result = (await probeAddress(`https://${hostname}`, lifetime.signal)).result; } catch { result = 'none'; }
    if (disposed || seq !== checkSeq) return; // Ignore stale results.
    const publicCheck: PublicCheck = result === 'lair' ? 'ok' : result === 'guarded' ? 'protected' : 'unreachable';
    setInfo({ ...info, publicCheck });
  }

  async function pollOnce(): Promise<void> {
    if (polling || !pollTimer) return;
    polling = true;
    try {
      const count = await readyConnections(metricsPort, REQUEST_MS, lifetime.signal);
      if (disposed || !pollTimer) return; // Ignore late responses after stop or disposal.
      if (count === null || count < 1) setInfo({ ...info, state: 'retrying', connections: 0, code: 'edge-down' });
      else setInfo({ ...info, state: 'ready', connections: count, code: null });
    } finally {
      polling = false;
    }
    if (info.state === 'ready' && info.publicCheck === 'unreachable' && unreachableTries < UNREACHABLE_RETRIES) {
      unreachableTries += 1;
      void runPublicCheck();
    }
  }

  function onTunnelState(id: string, state: TunnelState): void {
    if (id !== TUNNEL_ID || disposed) return;
    switch (state.state) {
      case 'starting':
        stopPoll();
        setInfo({ state: 'starting', connections: 0, code: null, publicCheck: 'unknown' });
        break;
      case 'ready':
        setInfo({ ...info, state: 'ready', code: null });
        if (!pollTimer) { pollTimer = setInterval(() => { void pollOnce(); }, POLL_MS); pollTimer.unref(); }
        unreachableTries = 0;
        void readyConnections(metricsPort, REQUEST_MS, lifetime.signal).then(count => {
          if (disposed || !pollTimer || count === null) return;
          setInfo({ ...info, connections: count });
        });
        void runPublicCheck();
        break;
      case 'retrying':
        stopPoll();
        setInfo({ state: 'retrying', connections: 0, code: toRunCode(state.code), publicCheck: 'unknown' });
        break;
      case 'failed':
        stopPoll();
        blocked = key;
        setInfo({ state: 'failed', connections: 0, code: toRunCode(state.code) ?? 'failed', publicCheck: 'unknown' });
        break;
      case 'closed':
        stopPoll();
        if (info.state !== 'failed') setInfo({ ...info, state: 'stopped', connections: 0, publicCheck: 'unknown' });
        break;
    }
    log(`cloudflare tunnel ${state.state}${state.code ? ` ${state.code}` : ''}`);
  }

  return {
    begin() {
      if (disposed || unsubscribeTunnel) return;
      unsubscribeTunnel = tunnels.onState(onTunnelState);
      unsubscribeHost = host.subscribe(() => { void enqueue(); });
      void enqueue();
    },
    async start() {
      const state = account.state();
      const runnable = state.tunnelId !== null && ((state.mode === 'named' && state.stage === 'routed' && state.pending !== 'dns-cleanup-failed') || state.mode === 'token');
      if (!runnable) return 'failed';
      if (!(await account.setDesired(true))) return 'failed';
      if (info.state === 'failed' || info.state === 'stopped') { key = null; blocked = null; }
      await enqueue();
      const want = wanted();
      return want.run ? null : want.code;
    },
    async stop() {
      await account.setDesired(false);
      await enqueue();
    },
    async recheck() {
      if (info.state !== 'ready') return;
      unreachableTries = 0;
      await runPublicCheck();
    },
    info: () => info,
    async dispose() {
      disposed = true;
      lifetime.abort();
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeTunnel?.();
      unsubscribeTunnel = null;
      stopPoll();
      checkSeq += 1;
      await tunnels.close(TUNNEL_ID).catch(() => undefined);
    },
  };
}
