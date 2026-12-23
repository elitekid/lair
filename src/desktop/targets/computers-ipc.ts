import { app } from 'electron';
import { createTransferCoordinator } from '../transfer/coordinator';
import { registerTransferIpc } from '../transfer/ipc';
import { createSettingsCompareCoordinator } from '../transfer/settings-compare';
import { registerSettingsCompareIpc } from '../transfer/settings-compare-ipc';
import { hostname } from 'node:os';
import { t } from '../../shared/i18n/desktop';
import type { ComputerEntry } from '../../shared/window-bridge';
import type { IpcRegister } from '../ipc-register';
import type { GuestHost } from '../remote-guest';
import { computerPageForAi, createAiComputerRoute } from './ai-computer-route';
import { registerComputerResourcesIpc } from './computer-resources-ipc';
import type { ConnectionRegistry } from './connection-registry';
import { createSendToComputer } from './send-to-computer-ipc';
import type { Send } from './send';
import { createSendToLocal, registerLocalRequestIpc, type SendToLocal, type SendToLocalDeps } from './send-to-local';

/** Functions supplied by main.ts for the computer list. */
export interface ComputersDeps {
  handle: IpcRegister['handle'];
  themeTransfer(owner: string, request: unknown): Promise<unknown>;
  connections: Pick<ConnectionRegistry, 'state' | 'close' | 'subscribe' | 'get' | 'withConnection'>;
  /** Hosts registered on this computer in remote-client.json or an empty list if missing or unreadable. */
  hosts(): GuestHost[];
  /** Pending items for this target or 0 if unknown. */
  attentionCount(targetId: string): number;
  /** Number of workspace windows (pages) viewing this host. */
  viewers(hostId: string): number;
  send: Pick<Send, 'toAll'>;
  /** Refresh the app menu for opening another computer's window after list changes. */
  listChanged(): void;
  log(line: string): void;
}

/** Coalesce changes over this interval in ms so successive connection and pending count updates trigger one UI query. */
const COALESCE_MS = 80;

/**
 * The window header computer list uses lair:computers and lair:computer-disconnect, both app-wide regardless of the sender's target.
 * Broadcast one coalesced lair:computers-changed notification to all workspace windows.
 */
export function createComputers(deps: ComputersDeps) {
  /** Localized route and address summary. Prefer SSH when configured, otherwise distinguish Tailscale and Cloudflare by hostname. */
  function routeText(host: GuestHost): string {
    if (host.ssh) return t('desktop.computers.routeSsh', { target: `${host.ssh.user}@${host.ssh.host}` });
    let name = host.address;
    try { name = new URL(host.address).hostname; } catch { /* Display the original address if parsing fails. */ }
    return name.endsWith('.ts.net') ? t('desktop.computers.routeTailscale', { host: name }) : t('desktop.computers.routeCloudflare', { host: name });
  }

  function stateOf(hostId: string): ComputerEntry['state'] {
    const phase = deps.connections.state(hostId)?.phase;
    if (!phase) return 'idle';
    if (phase === 'connected') return 'connected';
    return phase === 'connecting' || phase === 'reconnecting' ? 'connecting' : 'disconnected';
  }

  /** List this computer first, then registered computers in order. Disconnected computers have a null pending count because it is unknown. */
  function list(): ComputerEntry[] {
    const local: ComputerEntry = { targetId: 'local', name: t('desktop.computers.thisComputer'), detail: hostname().replace(/\.local$/, ''), state: 'connected', waiting: deps.attentionCount('local') };
    const others = deps.hosts().map((host): ComputerEntry => {
      const state = stateOf(host.hostId);
      return { targetId: host.hostId, name: deps.connections.state(host.hostId)?.hostName || host.hostName, detail: routeText(host), state,
        waiting: state === 'connected' ? deps.attentionCount(host.hostId) : null };
    });
    return [local, ...others];
  }

  /** App menu data contains only host IDs and names in registration order, omitting state and counts. */
  const menuKey = (): string => deps.hosts().map(host => `${host.hostId}\u0000${deps.connections.state(host.hostId)?.hostName || host.hostName}`).join('\u0001');
  let lastMenuKey = menuKey();
  let timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Coalesce connection, pending count and registration changes into one notification for all workspaces. Windows query again only while the list is open.
   * Refresh the app menu only when registrations or names change.
   */
  function changed(): void {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      deps.send.toAll('lair:computers-changed');
      const key = menuKey();
      if (key === lastMenuKey) return;
      lastMenuKey = key;
      try { deps.listChanged(); } catch (error) { deps.log(`컴퓨터 목록 메뉴 갱신 오류 · ${error instanceof Error ? error.message : String(error)}`); }
    }, COALESCE_MS);
  }

  const unsubscribe = deps.connections.subscribe(() => changed());
  /** Only AI calls with a computer argument open connections without a window. */
  const aiRoute = createAiComputerRoute({ computers: list, withConnection: (hostId, use, signal) => deps.connections.withConnection(hostId, true, use, signal) });
  const currentRoute = createAiComputerRoute({ computers: list, withConnection: (hostId, use) => deps.connections.withConnection(hostId, false, use) });
  /** Route connected windows to this computer. After creating the request gate, the main process supplies functions via bindLocal and registers local lair:request. */
  let sendLocal: SendToLocal | null = null;
  const transfer = createTransferCoordinator({
    theme: deps.themeTransfer,
    dataDirectory: () => app.getPath('userData'), computers: list, connection: hostId => deps.connections.get(hostId), route: currentRoute,
    withConnection: (hostId, use) => deps.connections.withConnection(hostId, false, (connection, _reason, _timedOut, closed) => {
      if (!connection || !closed) throw Object.assign(new Error('peer-offline'), { transferError: 'peer-offline' });
      return use(closed);
    }),
    local: request => sendLocal ? sendLocal.request(request) : Promise.reject(new Error('peer-offline')),
  });
  const stopTransfer = registerTransferIpc({ handle: deps.handle, transfer, senderTarget: event => sendLocal?.senderTarget(event) ?? null });
  const settingsCompare = createSettingsCompareCoordinator({
    computers: list, connection: hostId => deps.connections.get(hostId), route: currentRoute,
    local: request => sendLocal ? sendLocal.request(request) : Promise.reject(new Error('peer-offline')),
  });
  const stopSettingsCompare = registerSettingsCompareIpc({ handle: deps.handle, settings: settingsCompare });
  const stopSend = createSendToComputer({ handle: deps.handle, route: currentRoute, local: () => sendLocal });
  const stopComputerResources = registerComputerResourcesIpc({ handle: deps.handle, route: currentRoute, hostName: hostId => deps.connections.state(hostId)?.hostName || hostId, local: () => sendLocal,
    // Match call() in remote-guest.ts by requiring a live connection and full access.
    mayChange: hostId => deps.connections.get(hostId)?.mayChange === true });
  const stops = [
    deps.handle('lair:computers', () => list()),
    deps.handle('lair:computer-disconnect', async (_event, input: unknown) => {
      const hostId = (input as { hostId?: unknown } | null)?.hostId;
      if (typeof hostId !== 'string' || !deps.hosts().some(host => host.hostId === hostId)) throw Object.assign(new Error(t('desktop.switch.unknownTarget')), { code: 'computer-unknown' });
      // Require windows viewing this computer to switch targets first so none are left disconnected.
      if (deps.viewers(hostId) > 0) throw Object.assign(new Error(t('desktop.computers.inUse')), { code: 'computer-in-use' });
      await deps.connections.close(hostId);
    }),
  ];

  /** Unsubscribe and discard queued signals at shutdown. */
  function dispose(): void {
    unsubscribe();
    stopSend();
    stopTransfer();
    stopSettingsCompare();
    stopComputerResources();
    sendLocal = null;
    for (const stop of stops) stop();
    if (timer) { clearTimeout(timer); timer = null; }
  }

  /** Read the AI computer list once per request. Derive supported operations using the same connection, capability and permission checks as transfers and settings comparison. */
  const listForAi = (offset: unknown): Record<string, unknown> =>
    computerPageForAi(list(), computer => ({ transferKinds: transfer.usableKinds(computer), settingsCompare: settingsCompare.usable(computer) }), offset);

  return { list, changed, dispose, aiRoute: { ...aiRoute, transfer: transfer.ai, settings: settingsCompare.ai, listForAi }, bindLocal: (next: SendToLocalDeps): void => { sendLocal = createSendToLocal(next); stops.push(registerLocalRequestIpc(deps.handle, next)); } };
}

export type Computers = ReturnType<typeof createComputers>;
