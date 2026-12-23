import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS, type IpcChannel } from '../shared/ipc-channels';
import { t } from '../shared/i18n/desktop-remote';
import type { GuestConnection } from './remote-guest';
import type { PageContext, WindowRegistry } from './targets/window-registry';

// Validate senders against src/shared/ipc-channels.ts and register each channel with ipcMain once.
// Local handlers (handle, on, sync) and remote handlers share one slot and can register in either order.
// Route targetId 'local' or channel target 'app' locally. For remote pages, reject 'local-only'
// and pass the target connection to the remote handler for 'both'. Each registration returns a disposer.
export interface IpcRegisterDeps {
  trusted(event: IpcMainInvokeEvent | IpcMainEvent): void;
  /** Resolve sender page context from the registry for routing. Without a resolver, treat all requests as local. */
  fromSender?: WindowRegistry['fromSender'];
  /** For 'window-sender', require registered work page contents. Reject all if the check is missing. */
  ofContents?: WindowRegistry['ofContents'];
  /** Get the hostId connection or null to reject with a localized message before calling the remote handler. */
  connection?: (hostId: string) => GuestConnection | null;
}

/** Remote window handler with the requesting page's fixed ctx and its target connection. */
export type RemoteListener = (ctx: PageContext, connection: GuestConnection, event: IpcMainInvokeEvent | IpcMainEvent, ...args: any[]) => unknown;

/** Desktop-side localized rejections for remote windows. Fall back to the generic message for unlisted channels. */
const LOCAL_ONLY_REFUSALS: Partial<Record<IpcChannel, () => string>> = {
  'lair:choose-folder': () => t('desktopRemote.mode.notYetFolder'),
  // Local picker paths are unavailable on the host. Remote windows accept pasted paths.
  'lair:choose-engine-binary': () => t('desktopRemote.mode.notYetEngineBinary'),
};

interface Slot {
  local?: (event: any, ...args: any[]) => unknown;
  remote?: RemoteListener;
  /** Sender check supplied by the local handler for a 'caller' channel. */
  accepts?: (event: IpcMainEvent) => boolean;
  /** Unregister this channel from ipcMain. */
  uninstall: () => void;
}

export function createIpcRegister(deps: IpcRegisterDeps) {
  const slots = new Map<IpcChannel, Slot>();

  const expect = (channel: IpcChannel, kind: 'invoke' | 'send' | 'sync'): (typeof IPC_CHANNELS)[IpcChannel] => {
    const row = IPC_CHANNELS[channel];
    if (row.kind !== kind) throw new Error(`IPC channel ${channel} is registered as ${row.kind}, not ${kind}`);
    return row;
  };

  type Route = { remote: false } | { remote: true; ctx: PageContext; connection: GuestConnection };
  /** Central dispatch throws on rejection. invoke reports an error and send silently drops the message. */
  const route = (channel: IpcChannel, row: (typeof IPC_CHANNELS)[IpcChannel], slot: Slot, event: IpcMainInvokeEvent | IpcMainEvent): Route => {
    const ctx = row.sender === 'window' ? deps.fromSender?.(event) ?? null : null;
    if (!ctx || ctx.targetId === 'local' || row.target === 'app') {
      if (!slot.local) throw new Error(`No handler registered for '${channel}'`);
      return { remote: false };
    }
    if (row.target === 'local-only') throw new Error((LOCAL_ONLY_REFUSALS[channel] ?? (() => t('desktopRemote.mode.notAllowed')))());
    if (!slot.remote) throw new Error(t('desktopRemote.mode.notAllowed'));
    const connection = deps.connection?.(ctx.targetId) ?? null;
    if (!connection) throw new Error(t('desktopRemote.mode.notConnected'));
    return { remote: true, ctx, connection };
  };

  const release = (channel: IpcChannel): void => {
    const slot = slots.get(channel);
    if (!slot || slot.local || slot.remote) return;
    slot.uninstall();
    slots.delete(channel);
  };

  // Look up ipcMain.handle at call time to keep the ipc-errors.ts wrapper outermost.
  const slotOf = (channel: IpcChannel, kind: 'invoke' | 'send' | 'sync'): Slot => {
    const existing = slots.get(channel);
    if (existing) return existing;
    const row = expect(channel, kind);
    const slot: Slot = { uninstall: () => undefined };
    slots.set(channel, slot);
    if (kind === 'invoke') {
      ipcMain.handle(channel, (event, ...args) => {
        if (row.sender === 'window') deps.trusted(event);
        const picked = route(channel, row, slot, event);
        return picked.remote ? slot.remote!(picked.ctx, picked.connection, event, ...args) : slot.local!(event, ...args);
      });
      slot.uninstall = () => ipcMain.removeHandler(channel);
    } else {
      const wrapped = (event: IpcMainEvent, ...args: any[]): void => {
        if (row.sender === 'window') {
          try { deps.trusted(event); } catch { return; }
        } else if (row.sender === 'window-sender') {
          if (!deps.ofContents?.(event.sender)) return;
        } else if (row.sender === 'caller' && !slot.accepts?.(event)) return;
        let picked: Route;
        try { picked = route(channel, row, slot, event); } catch { return; }
        if (picked.remote) slot.remote!(picked.ctx, picked.connection, event, ...args);
        else slot.local!(event, ...args);
      };
      ipcMain.on(channel, wrapped);
      slot.uninstall = () => { ipcMain.removeListener(channel, wrapped); };
    }
    return slot;
  };

  const handle = (channel: IpcChannel, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): (() => void) => {
    const slot = slotOf(channel, 'invoke');
    if (slot.local) throw new Error(`IPC channel ${channel} already has a local handler`);
    slot.local = listener;
    return () => { if (slot.local === listener) { slot.local = undefined; release(channel); } };
  };

  const listen = (channel: IpcChannel, kind: 'send' | 'sync', listener: (event: IpcMainEvent, ...args: any[]) => void, accepts?: (event: IpcMainEvent) => boolean): (() => void) => {
    const { sender } = expect(channel, kind);
    if (sender === 'caller' && !accepts) throw new Error(`IPC channel ${channel} needs an accepts check`);
    const slot = slotOf(channel, kind);
    if (slot.local) throw new Error(`IPC channel ${channel} already has a local listener`);
    slot.local = listener;
    slot.accepts = accepts;
    return () => { if (slot.local === listener) { slot.local = undefined; slot.accepts = undefined; release(channel); } };
  };

  /**
   * Register remote invoke and send handlers only for channels marked 'both'.
   * Throw at startup for 'app' or 'local-only' to expose a mismatch between policy and registration.
   */
  const remote = (channel: IpcChannel, listener: RemoteListener): (() => void) => {
    const row = IPC_CHANNELS[channel];
    if (row.kind === 'sync') throw new Error(`IPC channel ${channel} is sync and cannot have a remote handler`);
    if (row.target !== 'both') throw new Error(`IPC channel ${channel} has target ${row.target} in the channel table, so it cannot have a remote handler`);
    const slot = slotOf(channel, row.kind);
    if (slot.remote) throw new Error(`IPC channel ${channel} already has a remote handler`);
    slot.remote = listener;
    return () => { if (slot.remote === listener) { slot.remote = undefined; release(channel); } };
  };

  return {
    handle,
    remote,
    on: (channel: IpcChannel, listener: (event: IpcMainEvent, ...args: any[]) => void, accepts?: (event: IpcMainEvent) => boolean) => listen(channel, 'send', listener, accepts),
    sync: (channel: IpcChannel, listener: (event: IpcMainEvent, ...args: any[]) => void) => listen(channel, 'sync', listener),
  };
}

export type IpcRegister = ReturnType<typeof createIpcRegister>;
