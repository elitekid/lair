import type { UtilityProcess } from 'electron';
import { dirname } from 'node:path';
import { t } from '../shared/i18n/desktop';
import { wire, wireLocal } from '../shared/i18n/wire';
import type { IpcEventChannel } from '../shared/ipc-channels';
import type { AppBuildInfo } from './update/types';
import type { RegistryDeviceLiveAuth, RemoteStatus } from '../remote/shared';
import type { CallBackendOptions } from './backend-link';
import type { HostKeeper } from './host-keeper';
import type { IpcRegister } from './ipc-register';
import { RemoteHost, type AppRequestFromDoor, type RegistryEpochCleanupRequest, type RegistryResetBarrierRequest, type RemoteHostAction } from './remote-host';
import type { ScreenHost, screenPermissionInfo } from './screen-host';
import { macLockScreen, type ScreenSecureDesktop } from './mac-lock-screen';
import { publishHostStatus } from './remote-routes/cloudflare-run';
import { collectSshLinkInfo } from './remote-routes/ssh-ipc';
import type { registerTerminal } from './terminal';

/** Refusal for a remote device with a phone protocol reason code. */
export function remoteRefusal(code: string, message: string, detail?: unknown): Error {
  return Object.assign(new Error(message), { code, detail });
}

export function screenLockLink(): ScreenSecureDesktop | undefined {
  return process.platform === 'darwin' ? macLockScreen() : undefined;
}

/** Per-door registry generation and cleanup barrier. Reset to epoch 0 with no barrier on each onReady. */
export type RemoteDoorEpoch = {
  doorInstanceId: string;
  registryEpoch: number;
  cleanupBarrier: { cleanupId: string; staleEpoch: number } | null;
  cleanupDone: Set<string>;
  deviceAuth: Map<string, RegistryDeviceLiveAuth>;
  lastAuthRevision: number;
};

/** Store the remote door instance ID and registry generation. */
export function createDoorEpochs(): { instanceId(): string; state(instanceId?: string): RemoteDoorEpoch | null; start(doorInstanceId: string): void } {
  let remoteDoorInstanceId = '';
  let remoteDoorEpoch: RemoteDoorEpoch | null = null;
  return {
    instanceId: () => remoteDoorInstanceId,
    state: (instanceId?: string): RemoteDoorEpoch | null => {
      const id = instanceId ?? remoteDoorInstanceId;
      if (!remoteDoorEpoch || remoteDoorEpoch.doorInstanceId !== id) return null;
      return remoteDoorEpoch;
    },
    start: (doorInstanceId: string): void => {
      remoteDoorInstanceId = doorInstanceId;
      remoteDoorEpoch = { doorInstanceId, registryEpoch: 0, cleanupBarrier: null, cleanupDone: new Set(), deviceAuth: new Map(), lastAuthRevision: 0 };
    },
  };
}

export interface RemoteDoorDependencies {
  registerReverse(params: import('../remote/shared').RemoteConnectParams): Promise<unknown>;
  /** App data directory. */
  dataDirectory: string;
  /** App version (build number). */
  appBuild: AppBuildInfo['build'];
  /** Write one main process log line. */
  log(line: string): void;
  /** Remote door instance ID and registry generation store. */
  doorEpochs: ReturnType<typeof createDoorEpochs>;
  /** Register the lair:remote-host renderer request handler. */
  ipc: Pick<IpcRegister, 'handle'>;
  /** Runtime request. */
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  /** Resolve the remote connection at call time, undefined before creation. */
  remoteHost(): RemoteHost | undefined;
  /** Resolve the current runtime child at call time. */
  backend(): UtilityProcess | undefined;
  /** Read the current runtime failure message or an empty string. */
  backendFailure(): string;
  /** Check at call time whether the runtime is shutting down. */
  backendClosing(): boolean;
  /** Check at call time whether the app is quitting. */
  quitting(): boolean;
  /** Send inbound remote door status and notices to all pages targeting 'local'. */
  toLocal(channel: IpcEventChannel, args: unknown[]): unknown;
  /** Resolve the lazily created remote screen host at call time. */
  screenHost(): ScreenHost | undefined;
  /** Resolve the terminal manager at call time because it is created after this table. */
  terminals(): ReturnType<typeof registerTerminal> | undefined;
  /** Read the host status manager at call time. */
  hostKeeper(): HostKeeper | undefined;
  backendReady(): boolean;
  /** Increment and return the remote status sequence for host windows. */
  nextStatusSeq(): number;
  /** Host status manager for sleep prevention, login startup and host environment. */
  keeper: HostKeeper;
  /** Return the remote screen host, creating it if needed. */
  screens(): ScreenHost;
  /** Process app requests received by the remote door through the request gate. */
  remoteAppRequest(request: AppRequestFromDoor, accept: () => void): Promise<unknown>;
  /** Clear canvas IDs for this device. */
  forgetCanvas(deviceId: string): void;
  /** Clear picker permissions for this device. */
  forgetPicks(deviceId: string): void;
  /** Check conditions for marking a trial update healthy. */
  checkHealth(): void;
  /** Screen recording permission details. */
  screenPermissionInfo: typeof screenPermissionInfo;
}

/** Create the connection to the remote door child process, register lair:remote-host for remote settings and return the connection. */
export function createRemoteDoor(deps: RemoteDoorDependencies): RemoteHost {
  const applyRegistryResetBarrier = (request: RegistryResetBarrierRequest): boolean => {
    const state = deps.doorEpochs.state(request.doorInstanceId);
    if (!state || request.doorInstanceId !== deps.doorEpochs.instanceId()) return false;
    state.cleanupBarrier = { cleanupId: request.barrierId, staleEpoch: request.staleEpoch };
    return true;
  };
  const cleanupRemoteRegistryEpoch = async (request: RegistryEpochCleanupRequest): Promise<boolean> => {
    const state = deps.doorEpochs.state(request.doorInstanceId);
    if (!state || request.doorInstanceId !== deps.doorEpochs.instanceId()) return false;
    const key = `${request.cleanupId}:${request.epoch}`;
    if (state.cleanupDone.has(key)) return true;
    state.cleanupBarrier = { cleanupId: request.cleanupId, staleEpoch: request.epoch };
    try {
      for (const { deviceId } of request.devices) {
        if (deps.doorEpochs.state(request.doorInstanceId) !== state) return false;
        deps.forgetCanvas(deviceId);
        deps.forgetPicks(deviceId);
        if (!deps.backendFailure() && !deps.backendClosing()) {
          await deps.callBackend({ kind: 'watch-workspace', scope: null, subscriber: deviceId });
          await deps.callBackend({ kind: 'watch-file', target: null, subscriber: deviceId });
        }
      }
      if (deps.doorEpochs.state(request.doorInstanceId) !== state) return false;
      state.cleanupDone.add(key);
      state.registryEpoch = Math.max(state.registryEpoch, request.epoch + 1);
      state.cleanupBarrier = null;
      return true;
    } catch {
      if (deps.doorEpochs.state(request.doorInstanceId) === state) return false;
      return false;
    }
  };
  const host = new RemoteHost({ dataDirectory: deps.dataDirectory, appBuild: deps.appBuild, log: line => deps.log(line),
    hostEnvironment: preventSleep => deps.keeper.environment(preventSleep),
    registerReverse: deps.registerReverse,
    sshLinkInfo: collectSshLinkInfo,
    hostChanged: state => deps.keeper.update(state),
    setOpenAtLogin: enabled => deps.keeper.setOpenAtLogin(enabled),
    readLoginSwitch: () => deps.keeper.readLoginSwitch(),
    onScreen: message => deps.screens().onDoor(message),
    onDoorExit: () => {
      // Release previous door page watches in the runtime before starting a new door.
      if (!deps.backendFailure() && !deps.backendClosing()) {
        void deps.callBackend({ kind: 'unwatch-remote-pages' }).catch(() => undefined);
      }
      deps.screenHost()?.doorGone();
    },
    // Show service status in settings even before the first viewer creates the screen host.
    screenInfo: () => deps.screenHost()?.info() ?? deps.screenPermissionInfo(),
    openScreenPermission: which => deps.screens().openPermission(which),
    onStatus: status => { publishHostStatus(status); deps.toLocal('lair:remote-status', [status, deps.nextStatusSeq()]); setImmediate(deps.checkHealth); },
    onAppRequest: (request, accept) => deps.remoteAppRequest(request, accept),
    // Notify host windows and log a summary of hard-to-reverse actions performed on the phone.
    onRemoteNotice: text => {
      deps.log(`원격 · ${text}`);
      deps.toLocal('lair:error', [text, false]);
    },
    onAppConnectionClosed: connectionId => {
      if (!deps.backendFailure() && !deps.backendClosing()) {
        void deps.callBackend({ kind: 'unwatch-connection', connectionId }).catch(() => undefined);
      }
    },
    onDeviceGone: (deviceId, registryEpoch, doorInstanceId) => {
      const state = deps.doorEpochs.state(doorInstanceId);
      if (!state || doorInstanceId !== deps.doorEpochs.instanceId()) return;
      if (registryEpoch < state.registryEpoch) return;
      deps.forgetCanvas(deviceId);
      if (!deps.backendFailure() && !deps.backendClosing()) {
        void deps.callBackend({ kind: 'watch-workspace', scope: null, subscriber: deviceId }).catch(() => undefined);
        void deps.callBackend({ kind: 'watch-file', target: null, subscriber: deviceId }).catch(() => undefined);
      }
    },
    onRegistryEpochCleanup: request => cleanupRemoteRegistryEpoch(request),
    onRegistryResetBarrier: request => applyRegistryResetBarrier(request),
    // Rebuild channels to the terminal child and remote screen capture window whenever the remote door starts or restarts.
    onReady: doorInstanceId => {
      deps.doorEpochs.start(doorInstanceId);
      deps.terminals()?.connectRemote(); deps.screenHost()?.doorReady();
      const backend = deps.backend();
      if (backend && deps.backendReady() && !deps.backendFailure()) host.connectBackend(backend);
    },
    onDeviceAuth: (devices, doorInstanceId, revision) => {
      const state = deps.doorEpochs.state(doorInstanceId);
      if (!state || doorInstanceId !== deps.doorEpochs.instanceId()) return;
      if (revision <= state.lastAuthRevision) return;
      state.lastAuthRevision = revision;
      state.deviceAuth.clear();
      for (const item of devices) state.deviceAuth.set(item.deviceId, item);
      deps.remoteHost()!.ackDeviceAuth(revision, doorInstanceId);
    } });
  deps.ipc.handle('lair:remote-host', async (_event, action: unknown) => {
    if (deps.quitting()) throw new Error(t('desktop.quitting'));
    const value = action !== null && typeof action === 'object' ? action as { kind?: unknown } : {};
    if (!['status', 'nearby', 'enable', 'disable', 'save-settings', 'host', 'suggest', 'screen', 'screen-permission', 'screen-kick', 'host-options', 'check', 'password', 'password-copy', 'tailscale-serve-state', 'tailscale-serve', 'tailscale-up'].includes(String(value.kind))) throw new Error(t('desktop.screen.notAllowed'));
    // Refresh FileVault and automatic login status when opening settings.
    if (value.kind === 'status') await deps.hostKeeper()?.refresh();
    return deps.remoteHost()!.handle(value as RemoteHostAction);
  });
  return host;
}
