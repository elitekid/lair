import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { AttentionEvent } from '../shared/contracts';
import type { IpcEventChannel } from '../shared/ipc-channels';
import { REMOTE_APP_COMMAND_REPLY } from '../shared/remote-channels';
import type { RemoteCloudflareStatus, RemoteSshConnectParams, RemoteSshConnectResult, RemoteSshStateEvent } from '../remote/shared';
import { t } from '../shared/i18n/desktop';
import { t as systemText } from '../shared/i18n/desktop-system';
import { t as remoteText } from '../shared/i18n/desktop-remote';
import { guestChannelOrigin, isSshTunnelOrigin, normalizeHostAddresses, shortHostId as shortHostIdOf, type RemoteHostEntry } from '../remote/shared';
import { logLine } from '../backend/app-log';
import type { BeforeConnect, GuestHost, RegisterParams } from './remote-guest';
import { registerCloudflareIpc, registerGuestCloudflareIpc, type CloudflareController } from './remote-routes/cloudflare-ipc';
import { connectOverSsh, openKeyTunnel } from './remote-routes/ssh-connect';
import { registerGuestSshIpc, registerSshIpc, type SshConnectStart } from './remote-routes/ssh-ipc';
import { createTunnelManager, type TunnelManager, type TunnelState } from './remote-routes/tunnels';
import { openLoginPages } from './login-pages';
import { ownedMessageBox } from './message-box';
import { createGuestEventHandler } from './guest-events';
import { setRemoteForgetHost } from './remote-ai-actions';
import { readGuestPrefs, registerGuestIpc, relayAppCommand, type GuestIpc } from './guest-mode';
import { createConnectionRegistry } from './targets/connection-registry';
import type { IpcRegister } from './ipc-register';
import type { createMainWindow } from './main-window';
import type { createScreenCommandWait } from './screen-command-wait';
import type { Send } from './targets/send';
import type { PageContext, WindowRegistry } from './targets/window-registry';
import type { SpeechRequest } from './speech';

/** main.ts supplies only the required functions and values from external services. */
export interface RemoteConnectDeps {
  dataDirectory: string;
  guestModule: () => typeof import('./remote-guest');
  handle: IpcRegister['handle'];
  remote: IpcRegister['remote'];
  /** Partial work page registry and renderer messaging. Deliver connection state and events only to windows viewing the host. */
  registry: Pick<WindowRegistry, 'pages' | 'entry' | 'lastFocused' | 'onRemove' | 'fromSender'>;
  send: Pick<Send, 'toOwner' | 'toTarget'>;
  previewBrowserFor: ReturnType<typeof createMainWindow>['previewBrowserFor'];
  /** Update guest menu command availability from the focused window target's connection state. */
  refreshRemoteMenu: () => void;
  /** Configure the app menu for a connected computer when the first window targets a remote host. */
  setRemoteMenu: () => void;
  applyTitleBadge: () => void;
  /** Items needing attention reported by targetId. os is that host's notification preference for this device. */
  onAttention: (event: AttentionEvent, os: boolean, targetId: string) => void;
  onAttentionCount: (count: number, targetId: string) => void;
  sendScreenCommand: ReturnType<typeof createScreenCommandWait>['sendScreenCommand'];
  reportMainError: (kind: string, message: string) => void;
  openLogFolder: () => void;
  confirmNotifications: () => Promise<string>;
  /** Preview browser capture and selection crop bytes from the requesting page. */
  browserImage: (contents: WebContents, source: { tabId: string } | { dataUrl: string }) => Promise<Uint8Array>;
  /** Open a work window for targetId, defaulting to this computer. */
  createWindow: (targetId?: string) => void;
  /** Switch the requesting page's window in place via mainWindow.switchTarget without restarting the app. */
  switchTarget: (ctx: PageContext, targetId: string) => Promise<void>;
  /** Open a new window for the computer via mainWindow.openTargetWindow, connecting first if needed. */
  openTargetWindow: (targetId: string) => Promise<void>;
  /** Registration, removal, name or address changes refresh the computer lists in window headers and the app menu. */
  computersChanged: () => void;
  /** Resend both local and remote theme groups when the connected computer's themes or connection state change. */
  themeHostChanged?: (hostId: string) => void;
  /** Current external listener port (cloudflare.port) for permitopen in the receiving device key entry, or null until host settings load. */
  externalPort: () => number | null;
}

export function createRemoteConnect(deps: RemoteConnectDeps) {
  const { dataDirectory, guestModule } = deps;

/**
 * Serialize registration until key storage, re-registration until reconnection and target switching
 * from before writing the target file through restart or rollback.
 */
let remoteOp: string | null = null;
async function remoteExclusive<T>(what: string, run: () => Promise<T>): Promise<T> {
  if (remoteOp) throw new Error(t('desktop.remote.busy', { op: remoteOp }));
  remoteOp = what;
  try { return await run(); } finally { remoteOp = null; }
}

/** Local registered host entry in remote-client.json, or null if missing or unreadable. */
function findHost(hostId: string): GuestHost | null {
  if (!existsSync(join(dataDirectory, 'remote-client.json'))) return null;
  try { return guestModule().readGuestConfig(dataDirectory).hosts.find(item => item.hostId === hostId) ?? null; } catch { return null; }
}

/** Saved first window target for the next launch for remote-only users, or null. */
function savedTargetId(): string | null {
  if (!existsSync(join(dataDirectory, 'remote-client.json'))) return null;
  try {
    const config = guestModule().readGuestConfig(dataDirectory);
    return config.target && config.hosts.some(item => item.hostId === config.target) ? config.target : null;
  } catch { return null; }
}

/** Locally registered hosts for connection settings, excluding device keys. current identifies the requesting remote window's host. */
function guestHostList(current: string | null, live: string[] = []): Array<RemoteHostEntry & { current: boolean }> {
  if (!existsSync(join(dataDirectory, 'remote-client.json'))) return [];
  return guestModule().readGuestConfig(dataDirectory).hosts.map(item => ({ hostId: item.hostId, hostName: item.hostName, shortId: shortHostIdOf(item.hostId),
    address: item.address, registeredAt: item.registeredAt, deviceName: item.deviceName, ...(typeof item.connectedAt === 'string' ? { connectedAt: item.connectedAt } : {}),
    knownAddresses: normalizeHostAddresses(item, item.hostId === current ? live : []), current: item.hostId === current }));
}

/** Reconnect only the host viewed in this window. */
function reconnectHost(hostId: string): Promise<void> {
  if (!connections.get(hostId)) throw new Error(t('desktop.remote.onlyCurrent'));
  return remoteExclusive(t('desktop.remote.opReconnect'), () => connections.reopen(hostId, true));
}

/** Retire the old connection immediately after saving to use only the new address and device key. */
async function refreshRegisteredConnection(hostId: string): Promise<void> {
  try { await connections.reopen(hostId); }
  catch (error) { logLine('main', `등록한 호스트 다시 연결 실패 · ${error instanceof Error ? error.message : String(error)}`); }
}

function reregisterHost(hostId: string, proof: { address: string; code?: string; password?: string }): Promise<void> {
  return remoteExclusive(t('desktop.remote.opReregister'), async () => {
    const host = connections.host(hostId);
    if (!host) throw new Error(t('desktop.remote.notRegistered'));
    const origin = guestChannelOrigin(proof.address);
    const ssh = origin && isSshTunnelOrigin(origin) ? host.ssh : undefined;
    const { host: next } = await guestModule().reregisterWithHost(dataDirectory, host, proof, { ssh, onSaved: refreshRegisteredConnection });
    logLine('main', `호스트에 다시 등록 · ${next.hostName} · ${next.address}`);
  });
}

/** Remove a locally registered host unless it still holds a connection. */
async function forgetGuestHostFromWindow(hostId: string): Promise<void> {
  await remoteExclusive(t('desktop.remote.opDeleteLocal'), async () => {
    const config = guestModule().readGuestConfig(dataDirectory);
    if (!config.hosts.some(item => item.hostId === hostId)) throw new Error(t('desktop.remote.notRegistered'));
    if (connections.has(hostId)) throw new Error(remoteText('desktopRemote.guest.currentNoRemove'));
    guestModule().forgetGuestHost(dataDirectory, hostId);
    deps.computersChanged();
  });
}

/** Change the registered address and reconnect any open connection to that host without restarting. */
async function updateGuestAddressFromWindow(hostId: string, address: string, proof: { code?: string; password?: string; expectedHostId?: string }): Promise<void> {
  await remoteExclusive(t('desktop.remote.opChangeAddress'), async () => {
    const { updateGuestAddress } = guestModule();
    const open = connections.get(hostId);
    await updateGuestAddress(dataDirectory, hostId, address, proof, open?.addresses, refreshRegisteredConnection);
    deps.computersChanged();
  });
}

/** Register with another computer in the local main process. Keep device keys out of the UI and exclude the remote window's currentId. */
async function registerFromWindow(params: unknown, currentId: string | null, reverse = false): Promise<{ hostId: string; hostName: string; shortId: string; address: string }> {
  const value = (params ?? {}) as Partial<RegisterParams>;
  const optional = (item: unknown) => item === undefined || typeof item === 'string';
  if (typeof value.address !== 'string' || typeof value.deviceName !== 'string'
    || !optional(value.code) || !optional(value.password) || !optional(value.expectedHostId)) throw new Error(t('desktop.remote.needAddress'));
  const current = currentId ? connections.host(currentId) : null;
  if (current) {
    // Before sending, filter using all addresses advertised by the current host and the connection link's PC ID.
    // Include both addresses saved at registration and later additions received in this connection's greeting.
    const origin = guestChannelOrigin(value.address);
    const known = new Set([current.address, ...current.addresses, ...(connections.get(current.hostId)?.addresses ?? [])].map(item => guestChannelOrigin(item)).filter(Boolean));
    if ((origin && known.has(origin)) || (value.expectedHostId && value.expectedHostId.toLowerCase() === current.hostId.toLowerCase())) {
      throw new Error(t('desktop.remote.alreadyCurrent'));
    }
  }
  // Use the OS computer name when the local name is blank.
  const deviceName = value.deviceName.trim() || hostname().replace(/\.local$/, '') || systemText('desktopSystem.device.thisComputer');
  return remoteExclusive(t('desktop.remote.opRegister'), async () => {
    const params: RegisterParams = { accessId: value.accessId, accessSecret: value.accessSecret, invite: currentId ? undefined : value.invite, address: value.address as string, deviceName, code: value.code, password: value.password, expectedHostId: value.expectedHostId };
    const { host } = await guestModule().registerWithHost(dataDirectory, params, { reverse, rejectHostId: current?.hostId, onSaved: async hostId => {
      deps.computersChanged();
      await refreshRegisteredConnection(hostId);
    } });
    logLine('main', `호스트 등록 · ${host.hostId}`);
    return { hostId: host.hostId, hostName: host.hostName, shortId: shortHostIdOf(host.hostId), address: host.address };
  });
}

/**
 * Switch the requesting window to the target computer without restarting or writing a target file.
 * The registry opens or reuses a connection. Swap only when the new page is ready and silently stop if the requesting page is no longer active.
 */
function switchRequestPage(ctx: PageContext | null, targetId: string): Promise<void> {
  if (!ctx) return Promise.reject(new Error(t('desktop.switch.noWindow')));
  return deps.switchTarget(ctx, targetId);
}

// ---------------------------------------------------------------------------
// Shared SSH tunnel manager, outbound connections and per-host key tunnel lifecycle
// ---------------------------------------------------------------------------

/**
 * registerLocalIpc creates the SSH child manager once at startup after acquiring the single-instance lock. Creation cleans up orphaned tunnels,
 * so defer it beyond module load to prevent a second instance stopping the first one's tunnels. Both connection directions share it.
 */
let tunnelManager: TunnelManager | null = null;
function tunnelsOf(): TunnelManager {
  if (!tunnelManager) tunnelManager = createTunnelManager({ dataDirectory, log: line => logLine('main', line) });
  return tunnelManager;
}

/**
 * Key tunnel per connected host with host.ssh. id names the tunnel in the manager. broken indicates a disabled or unavailable tunnel,
 * so beforeConnect returns false. unsubscribe releases status updates and last caches state for late windows on the next connection update.
 */
interface HostTunnel { id: string; broken: boolean; unsubscribe: (() => void) | null; last: RemoteSshStateEvent | null }
const hostTunnels = new Map<string, HostTunnel>();

function sendSshState(hostId: string, event: RemoteSshStateEvent): void {
  const tunnel = hostTunnels.get(hostId);
  if (tunnel) tunnel.last = event;
  deps.send.toTarget(hostId, 'lair:remote-ssh-state', [event]);
}

/** Local runtime's inbound Cloudflare interface. closeTunnels cleans up downloads, login, run subscriptions and checks. */
let cloudflare: CloudflareController | null = null;

function sendCloudflareState(status: RemoteCloudflareStatus): void {
  deps.send.toTarget('local', 'lair:remote-cloudflare-state', [status]);
}

/** Keep the sole active lair:remote-ssh-connect controller and completion promise to cancel the initial password PTY on exit. */
let sshRun: { abort: AbortController; done: Promise<unknown> } | null = null;
const SSH_ABORT_WAIT_MS = 5000;

/**
 * On exit or restart cancel the initial password session, wait up to 5 seconds for PTY exit, unsubscribe all host tunnels and close all children.
 * The manager cancels timers, kills and awaits exit, then blocks new children. For single disconnects connections.close uses closeHostTunnel.
 */
async function closeTunnels(): Promise<void> {
  const running = sshRun;
  if (running) {
    running.abort.abort();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, SSH_ABORT_WAIT_MS); });
    try { await Promise.race([running.done.then(() => undefined, () => undefined), limit]); } finally { if (timer) clearTimeout(timer); }
  }
  for (const tunnel of hostTunnels.values()) { tunnel.broken = true; tunnel.unsubscribe?.(); tunnel.unsubscribe = null; }
  // Cancel Cloudflare downloads, login and checks and release run subscriptions. closeAll stops children below.
  const closingCloudflare = cloudflare;
  cloudflare = null;
  await closingCloudflare?.close().catch(error => logLine('main', `cloudflare close error · ${error instanceof Error ? error.message : String(error)}`));
  await tunnelManager?.closeAll().catch(error => logLine('main', `터널 닫기 오류 · ${error instanceof Error ? error.message : String(error)}`));
}

/** On disconnect stop only this host's tunnel, preserving other hosts and inbound tunnels. */
async function closeHostTunnel(hostId: string): Promise<void> {
  const tunnel = hostTunnels.get(hostId);
  if (!tunnel) return;
  hostTunnels.delete(hostId);
  tunnel.broken = true;
  tunnel.unsubscribe?.();
  tunnel.unsubscribe = null;
  await tunnelManager?.close(tunnel.id);
}

/** On exit or restart close connections and tunnels, including inbound endpoints and tunnels left after registry.closeAll. */
async function closeAll(): Promise<void> {
  await connections.closeAll();
  await closeTunnels();
}

/** Update the saved tunnel address to the local connection port for future comparisons. Preserve advertised addresses on other routes. */
function saveTunnelAddress(hostId: string, address: string): void {
  try {
    const { readGuestConfig, writeGuestConfig } = guestModule();
    const config = readGuestConfig(dataDirectory);
    const entry = config.hosts.find(item => item.hostId === hostId);
    if (!entry) return;
    entry.address = address;
    entry.addresses = [address, ...entry.addresses.filter(item => { const origin = guestChannelOrigin(item); return origin !== null && !isSshTunnelOrigin(origin); })];
    writeGuestConfig(dataDirectory, config);
  } catch (error) { logLine('main', `터널 주소를 손님 설정에 적지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
}

/** Call registerWithHost without throwing. Return only door refusal codes, register-unknown for uncertain outcomes or register-failed. Omit error text. */
async function registerForSsh(input: { address: string; deviceName: string; code: string; expectedHostId?: string; ssh: NonNullable<GuestHost['ssh']> }, currentId: string | null) {
  const { registerWithHost, RemoteCallError, RegisterUnknownError } = guestModule();
  try {
    const { host } = await registerWithHost(dataDirectory, { address: input.address, deviceName: input.deviceName, code: input.code, expectedHostId: input.expectedHostId },
      { rejectHostId: currentId ?? undefined, ssh: input.ssh, onSaved: refreshRegisteredConnection });
    logLine('main', `호스트 등록(SSH) · ${host.hostId}`);
    return { ok: true as const, host };
  } catch (error) {
    const message = error instanceof Error ? error.message : undefined;
    if (error instanceof RemoteCallError) return { ok: false as const, code: error.code, message };
    return { ok: false as const, code: error instanceof RegisterUnknownError ? 'register-unknown' : 'register-failed', message };
  }
}

/** lair:remote-ssh-connect returns typed outcomes without throwing. Serialize calls with separate initial password and fingerprint confirmation steps. */
async function sshConnectFromWindow(params: unknown, currentId: string | null): Promise<RemoteSshConnectResult> {
  if (remoteOp) return { kind: 'failed', code: 'busy' };
  // Retain the sole controller and completion promise so closeTunnels can cancel the initial password session on exit.
  const abort = new AbortController();
  const run = (async (): Promise<RemoteSshConnectResult> => {
    try {
      return await remoteExclusive(t('desktop.remote.opRegister'), () => connectOverSsh({
        dataDirectory, tunnels: tunnelsOf(), log: line => logLine('main', line), signal: abort.signal,
        loadPty: () => createRequire(join(__dirname, '../terminal/index.cjs'))('node-pty') as typeof import('node-pty'),
        register: input => registerForSsh(input, currentId),
      }, (params !== null && typeof params === 'object' ? params : {}) as RemoteSshConnectParams));
    } catch { return { kind: 'failed', code: 'other' }; }
  })();
  sshRun = { abort, done: run };
  try { return await run; } finally { if (sshRun?.done === run) sshRun = null; }
}

/**
 * app.remote-ssh-connect starts a new window for a registered SSH host without restart or changing the caller's window. Return only the startup code immediately.
 * Leave new code and password link registration to the user interface.
 */
async function startSshHost(hostId: string): Promise<SshConnectStart> {
  if (remoteOp) return 'busy';
  let found: GuestHost | undefined;
  try { found = guestModule().readGuestConfig(dataDirectory).hosts.find(item => item.hostId === hostId); } catch { return 'unavailable'; }
  if (!found) return 'not-found';
  if (!found.ssh) return 'not-ssh';
  // On connection failure log only and skip window creation.
  void deps.openTargetWindow(hostId).catch(error => logLine('main', `SSH 호스트 창 열기 실패 · ${error instanceof Error ? error.message : String(error)}`));
  return 'started';
}

/**
 * For host.ssh open a key tunnel on a free local port before connecting. Set the returned host copy's address to this port and persist it.
 * Start at that address even while retrying so socket reconnection can recover. Report failed auth, hostkey or forward events without manager restart.
 * If SSH is unavailable or input invalid, beforeConnect returns false because socket retries cannot open the tunnel.
 */
async function prepareHost(host: GuestHost, signal: AbortSignal): Promise<{ host: GuestHost; beforeConnect?: BeforeConnect }> {
  const target = host.ssh;
  if (!target) return { host };
  const hostId = host.hostId;
  const beforeConnect: BeforeConnect = signal => guestTunnelReady(hostId, signal);
  const manager = tunnelsOf();
  const tunnel: HostTunnel = { id: `guest-${hostId}`, broken: false, unsubscribe: null, last: null };
  hostTunnels.get(hostId)?.unsubscribe?.();
  hostTunnels.set(hostId, tunnel);
  tunnel.unsubscribe = manager.onState((changed, state) => { if (changed === tunnel.id) sendSshState(hostId, { state: state.state, code: state.code }); });
  try {
    const opened = await openKeyTunnel({ dataDirectory, tunnels: manager, signal }, tunnel.id, target);
    signal.throwIfAborted();
    if (!opened.ok) { tunnel.broken = true; sendSshState(hostId, { state: 'failed', code: opened.code }); return { host, beforeConnect }; }
    const address = `http://127.0.0.1:${opened.localPort}`;
    saveTunnelAddress(hostId, address);
    return { host: { ...host, address }, beforeConnect };
  } catch (error) {
    signal.throwIfAborted();
    logLine('main', `손님 터널을 열지 못했어 · ${error instanceof Error ? error.message : String(error)}`);
    tunnel.broken = true;
    sendSshState(hostId, { state: 'failed', code: 'other' });
    return { host, beforeConnect };
  }
}

/** Include failure codes in connection results and wait while preparing or retrying. */
function tunnelVerdict(state: TunnelState | null): true | false | string | null {
  if (state?.state === 'ready') return true;
  if (state?.state === 'failed') return state.code ? `SSH (${state.code})` : false;
  if (state?.state === 'closed') return false;
  return null;
}

/**
 * GuestConnection.beforeConnect waits for the host tunnel to be ready before opening sockets on initial connection and every reconnect.
 * Stop socket retries and retain the reason for permanent tunnel failures such as auth, hostkey or forward.
 * Release the temporary status subscription on completion or signal cancellation via GuestConnection.stop.
 */
function guestTunnelReady(hostId: string, signal: AbortSignal): ReturnType<BeforeConnect> {
  const tunnel = hostTunnels.get(hostId);
  if (!tunnel) return Promise.resolve(true);
  if (tunnel.broken) return Promise.resolve(tunnel.last?.code ? `SSH (${tunnel.last.code})` : false);
  const id = tunnel.id;
  const manager = tunnelsOf();
  const now = tunnelVerdict(manager.state(id));
  if (now !== null) return Promise.resolve(now);
  return new Promise(resolve => {
    let unsubscribe: () => void = () => undefined;
    const finish = (value: true | false | string): void => { unsubscribe(); signal.removeEventListener('abort', onAbort); resolve(value); };
    const onAbort = (): void => finish(false);
    unsubscribe = manager.onState((changed, state) => {
      if (changed !== id) return;
      const verdict = tunnelVerdict(state);
      if (verdict !== null) finish(verdict);
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

// ---------------------------------------------------------------------------
// One connection per hostId and window updates for connection state and events
// ---------------------------------------------------------------------------

/** Most recently focused window viewing this host for parenting retry prompts, or null. */
const ownerWindowOf = (hostId: string) => deps.registry.lastFocused(hostId)?.window ?? null;

/** Handle one host's events and notify only windows viewing it. */
function eventsFor(hostId: string): (channel: string, args: unknown[]) => void {
  const handle = createGuestEventHandler({
    attention: event => deps.onAttention(event, readGuestPrefs(dataDirectory, hostId).notifications, hostId),
    attentionCount: count => deps.onAttentionCount(count, hostId),
    speechChanged: () => guestIpc?.speechChanged(hostId, true),
    permissionChanged: () => deps.refreshRemoteMenu(),
    toTarget: (channel, args) => deps.send.toTarget(hostId, channel as IpcEventChannel, args),
    themeChanged: () => deps.themeHostChanged?.(hostId),
    // Shared validation preserves the host's remainingMs. Cap guest waiting at that duration and give the UI a deadline on the local clock.
    // Send late confirmations only on the original connection because the host discards replies from subsequent connections.
    appCommand: call => {
      const received = connections.get(hostId);
      relayAppCommand(call, { run: (command, onLate) => deps.sendScreenCommand(command, hostId, onLate),
        reply: (callId, result) => connections.get(hostId)?.call(REMOTE_APP_COMMAND_REPLY, [callId, result], { mutate: false }) ?? Promise.resolve(),
        lateReply: (callId, result) => received?.call(REMOTE_APP_COMMAND_REPLY, [callId, result], { mutate: false }) ?? Promise.resolve(),
        log: line => logLine('main', line) });
    },
  });
  return (channel, args) => {
    // In protocol 31 route watch events with a trailing echoed page subscription ID only to that page. Drop if gone because page disposal releases subscriptions.
    // Broadcast events without IDs from older hosts to all windows viewing that host.
    if (channel === 'lair:file-changed' || channel === 'lair:workspace-changed') {
      const pageId = args[1];
      if (typeof pageId === 'number' && Number.isInteger(pageId) && pageId >= 1) {
        const page = deps.registry.pages(hostId).find(item => item.ctx.pageId === pageId);
        if (page) deps.send.toOwner(page.ctx, channel, args[0]);
        return;
      }
    }
    if (channel === 'lair:error' && (args[2] as { key?: unknown } | undefined)?.key === 'wireRemote.restart.failed') guestIpc?.restartFailed(hostId);
    handle(channel, args);
  };
}

const connections = createConnectionRegistry({
  findHost,
  prepare: prepareHost,
  create: (host, options) => {
    const { GuestConnection } = guestModule();
    return new GuestConnection(host, {
      log: line => logLine('main', line),
      // With host.ssh wait for tunnel readiness on initial connection and retries. Stop reconnecting on permanent tunnel failure.
      ...(options.beforeConnect ? { beforeConnect: options.beforeConnect } : {}),
      // Ask before resending a mutation with an unknown outcome.
      confirmRepeat: async () => {
        const messageOptions: Electron.MessageBoxOptions = { type: 'warning', message: t('desktop.remote.retryTitle'),
          detail: t('desktop.remote.retryDetail'), buttons: [t('desktop.remote.retryAnyway'), t('desktop.dialog.cancel')], defaultId: 1, cancelId: 1 };
        const answer = await ownedMessageBox(messageOptions, ownerWindowOf(host.hostId));
        return answer.response === 0;
      },
      onState: options.onState,
      onEvent: eventsFor(host.hostId),
    });
  },
  closeHostTunnel,
  log: line => logLine('main', line),
});

// The target session manager (targets/target-sessions.ts) installs guest lair-media per session using mediaTarget.
/** Hosts with a recorded first authenticated connection time for first-run routing. Retry failed writes on the next connection. */
const markedHosts = new Set<string>();
/** Reflect connection changes in host windows, menus and browsers. Clear flows and cached state on close (null state). */
const unsubscribeState = connections.subscribe((hostId, state, previous) => {
  if (!state) {
    guestIpc?.closeHost(hostId);
    markedHosts.delete(hostId);
    deps.onAttentionCount(0, hostId);
    deps.refreshRemoteMenu();
    deps.themeHostChanged?.(hostId);
    return;
  }
  const connectedNow = state.phase === 'connected' && previous?.phase !== 'connected';
  const authenticatedNow = state.phase === 'connected' && state.permission !== null && previous?.permission == null;
  const reconnected = previous !== null && previous.phase !== 'connected' && state.phase === 'connected';
  // Retry on the next connection if writing fails or unreadable settings prevent locating the host.
  if (authenticatedNow && !markedHosts.has(hostId) && !connections.host(hostId)?.connectedAt) {
    try {
      if (guestModule().markHostConnected(dataDirectory, hostId) !== 'missing') markedHosts.add(hostId);
      else logLine('main', '처음 연결 시각을 적을 호스트 줄을 손님 설정 파일에서 찾지 못했어. 다음 연결에서 다시 적어');
    } catch (error) { logLine('main', `처음 연결 시각을 적지 못했어. 다음 연결에서 다시 적어 · ${error instanceof Error ? error.message : String(error)}`); }
  }
  // Exclude disconnected hosts from attention totals because their counts are unknown.
  if (state.phase !== 'connected') deps.onAttentionCount(0, hostId);
  deps.refreshRemoteMenu();
  // Refresh remote theme groups across windows including local windows on connection or disconnection.
  if (connectedNow || (state.phase !== 'connected' && previous?.phase === 'connected')) deps.themeHostChanged?.(hostId);
  if (connections.isBackground(hostId)) return;
  for (const page of deps.registry.pages(hostId)) deps.previewBrowserFor(page.contents)?.hostLink(state.phase === 'connected');
  deps.applyTitleBadge();
  // Request restore results and dictation status on every connection including the first after launch.
  if (connectedNow) guestIpc?.connected(hostId);
  deps.send.toTarget(hostId, 'lair:remote-connection', [state]);
  // Resend tunnel state on the next connection update for windows created after the event.
  const lastSsh = hostTunnels.get(hostId)?.last;
  if (lastSsh) deps.send.toTarget(hostId, 'lair:remote-ssh-state', [lastSsh]);
  // On reconnection refresh all pages viewing the host and renew watch subscriptions.
  if (reconnected) { deps.send.toTarget(hostId, 'lair:changed', [null]); guestIpc?.resubscribe(hostId); }
});

/** Remote window handlers initialized once by registerLocalIpc. */
let guestIpc: GuestIpc | null = null;

/**
 * At startup open the first window for the target saved in remote-client.json for remote-only users. Fall back to a local window on missing target or connection failure.
 * Keep remote windows independent of the local first-run flow. The local runtime has already started.
 */
function openFirstWindow(): void {
  const saved = savedTargetId();
  if (!saved) { deps.createWindow(); return; }
  void connections.open(saved).then(() => { deps.setRemoteMenu(); deps.createWindow(saved); }, error => {
    logLine('main', `저장된 대상 연결을 열지 못해 이 컴퓨터 창으로 열어 · ${error instanceof Error ? error.message : String(error)}`);
    deps.createWindow();
  });
}

/**
 * Register local host enrollment (lair:remote-connect and lair:remote-ssh-connect), target switching (lair:remote-guest), inbound SSH (lair:remote-ssh),
 * inbound Cloudflare and all remote window handlers (guest-mode.ts and ipc-register remote). Create the tunnel manager once at startup here.
 * This includes local handlers for 'lair:remote-connect' and 'lair:remote-guest'.
 */
function registerLocalIpc(extras: { pair: import('./update/pair-restart').PairRestart; speech: { handle(request: SpeechRequest | null): Promise<unknown> } }): void {
  tunnelsOf();
  deps.handle('lair:remote-connect', async (_event, params: unknown) => registerFromWindow(params, null));
  deps.handle('lair:remote-ssh-connect', async (_event, params: unknown) => sshConnectFromWindow(params, null));
  // In remote windows exclude the viewed host when adding a new SSH host.
  deps.remote('lair:remote-ssh-connect', async (ctx, _connection, _event, params: unknown) => sshConnectFromWindow(params, ctx.targetId));
  registerSshIpc({ handle: deps.handle, dataDirectory, externalPort: deps.externalPort, startHost: startSshHost });
  // app.remote-host-forget uses the same function as 'forget' below.
  setRemoteForgetHost(forgetGuestHostFromWindow);
  // Remote variants of local channels allow only outbound lair:remote-ssh actions (copy public key or install OpenSSH client) and return refusal codes for inbound Cloudflare.
  const remoteHandle: IpcRegister['handle'] = (channel, listener) => deps.remote(channel, (_ctx, _connection, event, ...args) => listener(event as IpcMainInvokeEvent, ...args));
  registerGuestSshIpc({ handle: remoteHandle, dataDirectory });
  registerGuestCloudflareIpc({ handle: remoteHandle });
  // Load app-specific inbound Cloudflare state at startup. Auto-start when desiredRunning and door and route conditions permit. Subscribe to door changes.
  cloudflare = registerCloudflareIpc({ handle: deps.handle, dataDirectory, tunnels: tunnelsOf(), log: line => logLine('main', line), externalPort: deps.externalPort, send: sendCloudflareState });
  void cloudflare.begin().catch(error => logLine('main', `cloudflare begin error · ${error instanceof Error ? error.message : String(error)}`));
  deps.handle('lair:remote-guest', async (event, action: unknown) => {
    const value = (action ?? {}) as { kind?: unknown; hostId?: unknown; address?: unknown; code?: unknown; password?: unknown; expectedHostId?: unknown };
    if (value.kind === 'state') return null;
    if (value.kind === 'hosts') return guestHostList(null);
    // Switch targets in place for both the connection screen and the computer pill list.
    if (value.kind === 'switch' && typeof value.hostId === 'string') { await switchRequestPage(deps.registry.fromSender(event), value.hostId); return null; }
    // Local windows have no current host. Reconnection applies to remote windows.
    if (value.kind === 'reconnect') throw new Error(t('desktop.remote.noTarget'));
    if (value.kind === 'forget' && typeof value.hostId === 'string') { await forgetGuestHostFromWindow(value.hostId); return null; }
    if (value.kind === 'update-address' && typeof value.hostId === 'string' && typeof value.address === 'string') {
      const proof = { code: typeof value.code === 'string' ? value.code : undefined, password: typeof value.password === 'string' ? value.password : undefined,
        expectedHostId: typeof value.expectedHostId === 'string' ? value.expectedHostId : undefined };
      await updateGuestAddressFromWindow(value.hostId, value.address, proof);
      return null;
    }
    throw new Error(t('desktop.screen.notAllowed'));
  });
  guestIpc = registerGuestIpc({ pair: extras.pair, dataDirectory, remote: deps.remote, connections, registry: deps.registry, send: deps.send, speech: extras.speech,
    browserImage: deps.browserImage, openLogins: openLoginPages, openLogFolder: deps.openLogFolder, confirmNotifications: deps.confirmNotifications,
    log: line => logLine('main', line),
    // After revocation or unknown key, re-register with the same host and reconnect with the new key without restarting. Block other connection work until then.
    reregister: reregisterHost,
    hosts: currentHostId => guestHostList(currentHostId, connections.get(currentHostId)?.addresses ?? []),
    reconnect: hostId => reconnectHost(hostId),
    forget: id => forgetGuestHostFromWindow(id),
    updateAddress: (_currentHostId, hostId, address, proof) => updateGuestAddressFromWindow(hostId, address, proof),
    switchTarget: (ctx, targetId) => switchRequestPage(ctx, targetId),
    register: (currentHostId, params) => registerFromWindow(params, currentHostId) });
  // Release page disposal subscriptions and close flows on app exit.
  app.once('will-quit', () => { unsubscribeState(); guestIpc?.dispose(); });
}

/** Bind generated remote window text (tab copy) to its target connection for host conversation attachment via the remote handler in browser/ipc.ts. */
const attachBuilt: GuestIpc['attachBuilt'] = (ctx, connection, sessionId, make) => {
  if (!guestIpc) throw new Error(t('desktop.quitting'));
  return guestIpc.attachBuilt(ctx, connection, sessionId, make);
};

  async function registerRemote(request: Record<string, unknown>) {
    if (request.kind === 'remote-reconnect' || request.kind === 'remote-update-address' || request.kind === 'remote-reregister') {
      const { hostId, address, expectedHostId, code, password } = request;
      if (typeof hostId !== 'string' || !hostId) throw new Error(t('desktop.remote.notRegistered'));
      if (request.kind === 'remote-reconnect') await reconnectHost(hostId);
      else {
        if (typeof address !== 'string' || (expectedHostId !== undefined && typeof expectedHostId !== 'string')
          || (code !== undefined && typeof code !== 'string') || (password !== undefined && typeof password !== 'string')) throw new Error(t('desktop.remote.needAddress'));
        if (request.kind === 'remote-update-address') await updateGuestAddressFromWindow(hostId, address, { expectedHostId, code, password });
        else await reregisterHost(hostId, { address, code, password });
      }
      return { hostId };
    }
    if (request.kind === 'remote-ssh-register') {
      const { link, manual, code, deviceName, password, hostKeyConfirmed } = request;
      const result = await sshConnectFromWindow({ link, manual, code, deviceName, password, hostKeyConfirmed }, null);
      if (result.kind === 'failed') return { ok: false, code: result.code };
      if (result.kind === 'registered') return { kind: result.kind, hostId: result.hostId };
      return result;
    }
    const { hostId } = await registerFromWindow(request, null);
    return { hostId };
  }

  const registerReverse = (params: RegisterParams) => registerFromWindow(params, null, true);
  return { registerRemote, registerReverse, openFirstWindow, registerLocalIpc, closeAll, connections, attachBuilt,
    /** Check for pages downloading host files locally during quit confirmation. */
    isSaving: () => guestIpc?.isSaving() ?? false,
    /** Resend merged voice state to all connected host windows after local voice changes. */
    speechChanged: () => guestIpc?.speechChanged(null),
    /** Resolve a remote window's lair-media ID to a host file target for the target session protocol. */
    mediaTarget: (hostId: string, token: string) => guestIpc?.mediaTarget(hostId, token) };
}
