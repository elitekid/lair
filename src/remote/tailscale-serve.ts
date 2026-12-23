/**
 * Query, enable and disable Tailscale Serve through the CLI.
 * Use only tailscaleBinary's fixed absolute path. Manage only "/" on the selected HTTPS port. Never reset or disable an entire port.
 * Record app-owned entries in remote/tailscale-serve-owned.json. Disable only on a current match or user-confirmed force.
 * Use Node without Electron. Verify success by rereading Serve configuration independently of exit status.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { t } from '../shared/i18n/desktop-remote';
import { TAILSCALE_CANVAS_SERVE_PORT, type TailscaleServePhase, type TailscaleServeState } from './shared';
import { SUGGEST_PORTS, DEFAULT_TAILSCALE_SERVE_PORT, isValidServePort, tailscaleServeArgs, tailscaleServeCommand, tailscaleServeOffArgs, tailscaleServeOffCommand } from './route-guide';
import { tailscaleBinary } from './tailscale-cli';

const READ_LIMIT_MS = 8000;
const ON_LIMIT_MS = 60_000;
const OFF_LIMIT_MS = 20_000;
const OUTPUT_LIMIT = 1024 * 1024;
const KILL_GRACE_MS = 3000;

interface RunResult { out: string; err: string; code: number | null; timedOut: boolean; approvalUrl: string | null }

/** Only accept HTTPS approval and login URLs on login.tailscale.com. */
export function isApprovalUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'login.tailscale.com';
  } catch { return false; }
}

/**
 * Run with fixed arguments. In watch mode, stop our child as soon as isApprovalUrl detects an approval URL.
 * Wait for close before returning and send SIGKILL after 3 s.
 */
function run(file: string, args: string[], limitMs: number, watch: boolean): Promise<RunResult> {
  const socket = process.env.LAIR_TAILSCALE_SOCKET;
  return new Promise(resolve => {
    let out = '';
    let err = '';
    let approvalUrl: string | null = null;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let capTimer: NodeJS.Timeout | null = null;
    const child = spawn(file, [...(socket ? [`--socket=${socket}`] : []), ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TAILSCALE_BE_CLI: '1' } });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (capTimer) clearTimeout(capTimer);
      resolve({ out, err, code, timedOut, approvalUrl });
    };
    // Send kill, then SIGKILL if close takes over 3 s. Give up after another 3 s. finish clears all timers.
    const terminate = () => {
      try { child.kill(); } catch { /* Already exited */ }
      if (killTimer) return;
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* Already exited */ }
        capTimer = setTimeout(() => finish(null), KILL_GRACE_MS);
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, limitMs);
    const take = (target: 'out' | 'err') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (target === 'out') { if (out.length < OUTPUT_LIMIT) out += text; } else if (err.length < OUTPUT_LIMIT) err += text;
      if (watch && !approvalUrl) {
        const found = (out + '\n' + err).match(/https:\/\/[^\s"'<>]+/g)?.map(url => url.replace(/[.,;)]+$/, ''))
          .find(isApprovalUrl);
        if (found) {
          approvalUrl = found;
          // Confirm exit before returning. Force termination after 3 s.
          terminate();
        }
      }
    };
    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    child.on('error', error => { err += error.message; finish(null); });
    child.on('close', code => finish(code));
  });
}

function target(port: number): string { return `http://127.0.0.1:${port}`; }

function addressOf(dns: string, servePort: number): string {
  return servePort === DEFAULT_TAILSCALE_SERVE_PORT ? `https://${dns}` : `https://${dns}:${servePort}`;
}

function baseState(port: number, servePort: number, phase: TailscaleServePhase, patch: Partial<TailscaleServeState> = {}): TailscaleServeState {
  return {
    phase, servePort, address: null,
    command: tailscaleServeCommand(port, servePort),
    offCommand: tailscaleServeOffCommand(servePort),
    existingProxy: null, approvalUrl: null, hint: null, detail: null, ...patch,
  };
}

/** Comparison target with trailing slash removed and localhost normalized to 127.0.0.1 */
function sameTarget(value: string, port: number): boolean {
  const norm = (text: string) => text.trim().toLowerCase().replace(/\/+$/, '').replace('//localhost', '//127.0.0.1');
  return norm(value) === norm(target(port));
}

function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  try { const value = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) as unknown; return value && typeof value === 'object' ? value as Record<string, unknown> : null; }
  catch { return null; }
}

function reason(text: string): string { return text.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''); }

/**
 * Store one ownership record for app-created entries under remote/tailscale-serve-owned.json in the data directory.
 * canvasPort records the separate HTTPS origin for web HTML canvases only when opened by the app.
 */
export interface ServeOwnedMark { nodeId: string; servePort: number; path: '/'; target: string; canvasPort?: number }

/** Return null for a missing or corrupt ownership record. */
export async function readOwnedMark(markerPath: string): Promise<ServeOwnedMark | null> {
  try {
    const raw = JSON.parse(await readFile(markerPath, 'utf8')) as Partial<ServeOwnedMark> | null;
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.nodeId !== 'string' || !raw.nodeId || !isValidServePort(raw.servePort) || raw.path !== '/' || typeof raw.target !== 'string' || !raw.target) return null;
    return { nodeId: raw.nodeId, servePort: raw.servePort, path: '/', target: raw.target, ...(isValidServePort(raw.canvasPort) ? { canvasPort: raw.canvasPort } : {}) };
  } catch { return null; }
}

async function writeOwnedMark(markerPath: string, mark: ServeOwnedMark): Promise<boolean> {
  const temp = `${markerPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(mark, null, 2), { mode: 0o600 });
    await rename(temp, markerPath);
    return true;
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
    return false;
  }
}

async function removeOwnedMark(markerPath: string): Promise<void> {
  await rm(markerPath, { force: true }).catch(() => undefined);
}

export interface ServeReadOptions {
  /** Ownership file under remote/tailscale-serve-owned.json in the data directory */
  markerPath: string;
  /** Configured servePort defaults to 443. A matching device record takes precedence. */
  settingsServePort?: number;
  /** Explicit port for opening a new port or closing the old one. Overrides ownership and settings. */
  viewPort?: number;
}

interface ServeConfigShape {
  TCP?: Record<string, { HTTPS?: unknown; TCPForward?: unknown }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown; Path?: unknown; Text?: unknown }> }>;
  /** Session ID → configuration for foreground Serve sessions */
  Foreground?: Record<string, ServeConfigShape | null>;
  AllowFunnel?: Record<string, unknown>;
}

function usesPort(config: ServeConfigShape | null | undefined, servePort: number): boolean {
  if (!config || typeof config !== 'object') return false;
  return !!config.TCP?.[String(servePort)] || Object.keys(config.Web ?? {}).some(key => key.endsWith(`:${servePort}`));
}

/** All ports in use across TCP, Web, Foreground and AllowFunnel */
function usedPorts(config: ServeConfigShape): Set<number> {
  const used = new Set<number>();
  const portOfKey = (key: string) => Number(key.slice(key.lastIndexOf(':') + 1));
  const collect = (item: ServeConfigShape | null | undefined) => {
    if (!item || typeof item !== 'object') return;
    for (const key of Object.keys(item.TCP ?? {})) used.add(Number(key));
    for (const key of Object.keys(item.Web ?? {})) used.add(portOfKey(key));
    for (const key of Object.keys(item.AllowFunnel ?? {})) used.add(portOfKey(key));
  };
  collect(config);
  for (const session of Object.values(config.Foreground ?? {})) collect(session);
  return used;
}

function firstFreePort(config: ServeConfigShape, current: number): number | undefined {
  const used = usedPorts(config);
  return SUGGEST_PORTS.find(candidate => candidate !== current && !used.has(candidate));
}

/** vacant means 'ready' with no routes or TCP entries on this port. Only used when opening the canvas port. */
interface Inspected { state: TailscaleServeState; nodeId: string | null; vacant?: boolean }

/** Read status and Self.ID together so enabling Serve can record the device ID. */
async function inspect(port: number, options: ServeReadOptions): Promise<Inspected> {
  const provisional = options.viewPort ?? options.settingsServePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const file = tailscaleBinary();
  if (!file) return { state: baseState(port, provisional, 'missing', { detail: t('desktopRemote.tsServe.missing') }), nodeId: null };
  const status = await run(file, ['status', '--json'], READ_LIMIT_MS, false);
  const parsed = parseJson(status.out);
  if (!parsed) {
    // Failures or timeouts without JSON leave daemon status uncertain. Report error instead of stopped.
    return { state: baseState(port, provisional, 'error', { detail: t('desktopRemote.tsServe.readFailed', { reason: reason(status.err) || 'status' }) }), nodeId: null };
  }
  const selfShape = parsed.Self as { ID?: unknown; DNSName?: unknown; CapMap?: unknown } | undefined;
  const nodeId = typeof selfShape?.ID === 'string' && selfShape.ID ? selfShape.ID : null;
  const mark = await readOwnedMark(options.markerPath);
  const ownedHere = mark && nodeId && mark.nodeId === nodeId ? mark : null;
  const servePort = options.viewPort ?? ownedHere?.servePort ?? options.settingsServePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const make = (phase: TailscaleServePhase, patch: Partial<TailscaleServeState> = {}): Inspected => ({ state: baseState(port, servePort, phase, patch), nodeId });

  const backend = parsed.BackendState;
  if (backend === 'NeedsLogin') return make('needs-login', { detail: t('desktopRemote.tsServe.needsLogin') });
  if (backend === 'NeedsMachineAuth') return make('needs-machine-auth', { detail: t('desktopRemote.tsServe.needsMachineAuth') });
  if (backend === 'Stopped') return make('stopped', { detail: t('desktopRemote.tsServe.stopped') });
  if (backend !== 'Running') return make('error', { detail: t('desktopRemote.tsServe.notReady', { state: typeof backend === 'string' ? backend : 'unknown' }) });

  const capMap = selfShape?.CapMap;
  const httpsAllowed = !!capMap && typeof capMap === 'object' && Object.prototype.hasOwnProperty.call(capMap, 'https');
  const dns = typeof selfShape?.DNSName === 'string' ? selfShape.DNSName.trim().replace(/\.+$/, '') : '';
  if (!dns) return make('error', { httpsAllowed, detail: t('desktopRemote.tsServe.noDns') });
  const address = addressOf(dns, servePort);
  const shown = { address, httpsAllowed };

  const serve = await run(file, ['serve', 'status', '--json'], READ_LIMIT_MS, false);
  if (serve.timedOut || (serve.code !== 0 && serve.code !== null)) {
    return make('error', { ...shown, detail: t('desktopRemote.tsServe.readFailed', { reason: reason(serve.err) || 'serve status' }) });
  }
  const text = serve.out.trim();
  const config = (text && text !== 'null' ? parseJson(text) : {}) as ServeConfigShape | null;
  if (!config) return make('error', { ...shown, detail: t('desktopRemote.tsServe.readFailed', { reason: 'serve status' }) });

  const conflict = (existingProxy: string, detail: string): Inspected => {
    const suggestedPort = firstFreePort(config, servePort);
    return make('conflict', { ...shown, existingProxy, detail, ...(suggestedPort ? { suggestedPort } : {}) });
  };
  const foreground = config.Foreground && typeof config.Foreground === 'object' ? Object.values(config.Foreground) : [];
  if (foreground.some(item => usesPort(item, servePort))) {
    return conflict('foreground', t('desktopRemote.tsServe.foregroundConflict', { port: servePort }));
  }
  if (config.AllowFunnel?.[`${dns}:${servePort}`] === true) {
    return conflict('funnel', t('desktopRemote.tsServe.funnelConflict', { port: servePort }));
  }
  const tcp = config.TCP?.[String(servePort)];
  if (tcp && (tcp.HTTPS !== true || tcp.TCPForward)) {
    return conflict(typeof tcp.TCPForward === 'string' ? `TCP ${tcp.TCPForward}` : 'TCP', t('desktopRemote.tsServe.tcpConflict', { port: servePort }));
  }
  const handler = config.Web?.[`${dns}:${servePort}`]?.Handlers?.['/'];
  if (handler) {
    const proxy = typeof handler.Proxy === 'string' ? handler.Proxy : '';
    if (proxy && sameTarget(proxy, port)) {
      // Require a matching ownership record even if the target is identical.
      const owned = !!ownedHere && ownedHere.servePort === servePort && ownedHere.path === '/' && sameTarget(ownedHere.target, port);
      return make('on', { ...shown, owned });
    }
    const existing = proxy || (typeof handler.Path === 'string' ? handler.Path : '') || (typeof handler.Text === 'string' ? 'text' : '/');
    return conflict(existing, t('desktopRemote.tsServe.conflict', { existing, port: servePort }));
  }
  // Clear stale ownership on an empty port so an externally recreated entry stays unowned.
  if (ownedHere && ownedHere.servePort === servePort) await removeOwnedMark(options.markerPath);
  const handlers = config.Web?.[`${dns}:${servePort}`]?.Handlers;
  return { ...make('ready', shown), vacant: !tcp && (!handlers || Object.keys(handlers).length === 0) };
}

/** Read status once on opening the view and once after each enable or disable operation. */
export async function readState(port: number, options: ServeReadOptions): Promise<TailscaleServeState> {
  return (await inspect(port, options)).state;
}

let inflight: { on: boolean; promise: Promise<TailscaleServeState> } | null = null;

/** Serialize changes. Share identical in-flight operations and reject conflicting ones. */
function exclusive(on: boolean, work: () => Promise<TailscaleServeState>): Promise<TailscaleServeState> {
  if (inflight) {
    if (inflight.on === on) return inflight.promise;
    return Promise.reject(new Error(t('desktopRemote.tsServe.busy')));
  }
  const promise = work().finally(() => { inflight = null; });
  inflight = { on, promise };
  return promise;
}

function deniedHint(): string | null { return process.platform === 'win32' ? null : 'sudo tailscale set --operator=$USER'; }

/** Enable only when 'ready' to preserve other configurations. Record ownership only after verifying the result. */
export function serveOn(port: number, options: ServeReadOptions): Promise<TailscaleServeState> {
  return exclusive(true, async () => {
    const { state: before, nodeId: beforeNode } = await inspect(port, options);
    // For existing app entries predating canvas support, reconcile only the canvas port.
    if (before.phase === 'on' && before.owned === true && beforeNode) { await openCanvas(port, options, before.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT, beforeNode); return before; }
    if (before.phase !== 'ready') return before;
    const servePort = before.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
    const file = tailscaleBinary();
    if (!file) return baseState(port, servePort, 'missing', { detail: t('desktopRemote.tsServe.missing') });
    const result = await run(file, tailscaleServeArgs(port, servePort), ON_LIMIT_MS, true);
    if (result.approvalUrl) return { ...before, phase: 'needs-approval', approvalUrl: result.approvalUrl, detail: t('desktopRemote.tsServe.approval') };
    const errText = `${result.err}\n${result.out}`;
    if (/Access denied|serve config denied/i.test(errText)) {
      return { ...before, phase: 'denied', hint: deniedHint(), detail: t('desktopRemote.tsServe.denied') };
    }
    const { state: after, nodeId } = await inspect(port, { ...options, viewPort: servePort });
    if (after.phase === 'on') {
      if (!nodeId) return { ...after, owned: false };
      const written = await writeOwnedMark(options.markerPath, { nodeId, servePort, path: '/', target: target(port) });
      if (written) await openCanvas(port, options, servePort, nodeId);
      return { ...after, owned: written };
    }
    return { ...after, phase: 'error', detail: t('desktopRemote.tsServe.failed', { reason: reason(result.err || result.out) || (result.timedOut ? 'timeout' : `exit ${result.code}`) }) };
  });
}

/**
 * Disable only "/" on this port when it targets the Lair port and is owned or the user confirmed force.
 * Clear ownership after verifying success by rereading the configuration.
 */
export function serveOff(port: number, options: ServeReadOptions & { force?: boolean }): Promise<TailscaleServeState> {
  return exclusive(false, async () => {
    const { state: before } = await inspect(port, options);
    if (before.phase !== 'on') return before;
    // Save the canvas port first because inspect clears ownership when it sees an empty port after shutdown.
    const markBefore = await readOwnedMark(options.markerPath);
    if (before.owned !== true && options.force !== true) return { ...before, detail: t('desktopRemote.tsServe.notOwned', { port: before.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT }) };
    const servePort = before.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
    const file = tailscaleBinary();
    if (!file) return baseState(port, servePort, 'missing', { detail: t('desktopRemote.tsServe.missing') });
    // Close the canvas port first. On failure preserve the workspace port and ownership record so disabling can be retried.
    const ownMark = markBefore && markBefore.servePort === servePort ? markBefore : null;
    if (ownMark?.canvasPort !== undefined && !(await closeCanvas(port, options, ownMark))) {
      return { ...before, phase: 'error', detail: t('desktopRemote.tsServe.offFailed', { reason: `${ownMark.canvasPort}` }) };
    }
    const result = await run(file, tailscaleServeOffArgs(servePort), OFF_LIMIT_MS, false);
    const { state: after } = await inspect(port, { ...options, viewPort: servePort });
    if (after.phase === 'ready') {
      if (ownMark) await removeOwnedMark(options.markerPath);
      return after;
    }
    if (/Access denied|serve config denied/i.test(`${result.err}\n${result.out}`)) {
      return { ...after, phase: 'denied', hint: deniedHint(), detail: t('desktopRemote.tsServe.denied') };
    }
    return { ...after, phase: 'error', detail: t('desktopRemote.tsServe.offFailed', { reason: reason(result.err || result.out) || (result.timedOut ? 'timeout' : `exit ${result.code}`) }) };
  });
}

/**
 * Route the dedicated web HTML canvas origin (same hostname, separate HTTPS port) to the same gateway port only if completely vacant.
 * Record canvasPort on success. Never claim an existing entry or disable it without ownership.
 * Failure leaves workspace access enabled. The web client falls back to an isolated canvas if probing fails.
 */
async function openCanvas(port: number, options: ServeReadOptions, servePort: number, nodeId: string): Promise<void> {
  const canvasPort = TAILSCALE_CANVAS_SERVE_PORT;
  const file = tailscaleBinary();
  const mark = await readOwnedMark(options.markerPath);
  if (servePort === canvasPort || !file || !mark || mark.servePort !== servePort || mark.nodeId !== nodeId) return;
  const { state, vacant } = await inspect(port, { ...options, viewPort: canvasPort });
  if (state.phase !== 'ready' || vacant !== true) return;
  await run(file, tailscaleServeArgs(port, canvasPort), ON_LIMIT_MS, false);
  const { state: after } = await inspect(port, { ...options, viewPort: canvasPort });
  if (after.phase === 'on') await writeOwnedMark(options.markerPath, { ...mark, canvasPort });
}

/**
 * Disable the app's canvas port only if the device matches and "/" still targets the Lair gateway. Verify the port is empty afterward.
 * Return true if another device owns it, the port is empty or the entry belongs to someone else. Return false on read or disable failure.
 */
async function closeCanvas(port: number, options: ServeReadOptions, mark: ServeOwnedMark): Promise<boolean> {
  const file = tailscaleBinary();
  if (mark.canvasPort === undefined) return true;
  if (!file) return false;
  const { state, nodeId } = await inspect(port, { ...options, viewPort: mark.canvasPort });
  if (state.phase !== 'on') return state.phase === 'ready' || state.phase === 'conflict';
  if (nodeId !== mark.nodeId) return true;
  await run(file, tailscaleServeOffArgs(mark.canvasPort), OFF_LIMIT_MS, false);
  const { state: after } = await inspect(port, { ...options, viewPort: mark.canvasPort });
  return after.phase === 'ready';
}
