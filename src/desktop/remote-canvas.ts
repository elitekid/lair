import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute } from 'node:path';
import type { ThumbnailSource } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import type { RegistryAuthContext } from '../remote/shared';
import type { Origin } from '../host/request-gate';
import { wireRefusal as doorRefusal, type RemoteChannel } from '../host/remote-channels/common';
import type { CallBackendOptions } from './backend-link';
import { canvasSource } from './canvas';

export interface RemoteCanvasDependencies {
  /** Runtime request. */
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  /** Runtime options for remote requests. */
  remoteOptions(origin: Origin, remoteBeforePost?: () => void): CallBackendOptions | undefined;
  /** Files outside the workspace require remote external viewing settings and audit checks. */
  remoteOutsideGate(origin: Origin, result: { outside?: true; path?: unknown } | null | undefined): void;
  /** Verify the remote device's registry generation and credentials are still current. */
  assertRemoteRegistryContext(ctx: RegistryAuthContext, doorInstanceId?: string): void;
  /** Read external file viewing settings for every resource. Undefined without a remote connection. */
  outsideFilesEnabled(): boolean | undefined;
}

/** Each factory call creates one canvas ID table, an HTML canvas channel and cleanup for disconnected or revoked devices. */
export function createRemoteCanvas(deps: RemoteCanvasDependencies): { channels: Record<'lair:file-canvas' | 'lair:canvas-internet' | 'internal:canvas-source', RemoteChannel>; forgetDevice(deviceId: string): void } {
  const remoteCanvases = new Map<string, { deviceId: string; root: string; internet: boolean; outside?: true }>();
  const channels: Record<'lair:file-canvas' | 'lair:canvas-internet' | 'internal:canvas-source', RemoteChannel> = {
    // Scope HTML canvas IDs per device, rejecting other devices' IDs. Serve only web assets under the HTML file's directory.
    'lair:file-canvas': { run: async (origin, [target]) => {
      if (origin.kind !== 'remote') return null;
      const source = await deps.callBackend({ kind: 'thumbnail-source', target }, deps.remoteOptions(origin)).catch(() => null) as (ThumbnailSource & { outside?: true }) | null;
      deps.remoteOutsideGate(origin, source);
      if (!source || typeof source.path !== 'string' || !isAbsolute(source.path) || !/\.html?$/i.test(source.path)) return null;
      deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
      const canvasId = randomUUID();
      remoteCanvases.set(canvasId, { deviceId: origin.deviceId, root: dirname(source.path), internet: false, ...(source.outside ? { outside: true as const } : {}) });
      const mine = [...remoteCanvases].filter(([, item]) => item.deviceId === origin.deviceId);
      if (mine.length > 32) remoteCanvases.delete(mine[0][0]);
      return { canvasId, entry: basename(source.path) };
    } },
    'lair:canvas-internet': { run: async (origin, [canvasId, on]) => {
      const item = typeof canvasId === 'string' ? remoteCanvases.get(canvasId) : undefined;
      if (!item || origin.kind !== 'remote' || item.deviceId !== origin.deviceId || typeof on !== 'boolean') return false;
      item.internet = on;
      return true;
    } },
    'internal:canvas-source': { run: async (origin, [canvasId, pathname]) => {
      if (origin.kind === 'remote') deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
      const item = typeof canvasId === 'string' ? remoteCanvases.get(canvasId) : undefined;
      if (!item || origin.kind !== 'remote' || item.deviceId !== origin.deviceId || typeof pathname !== 'string') throw doorRefusal('not-found', wire('wireRemote.refuse.canvasNotFound'), '캔버스 번호를 찾지 못했어.');
      // Recheck external file settings per resource so disabling access also blocks existing canvas IDs.
      if (item.outside && !deps.outsideFilesEnabled()) throw new WireError(wire('wireRemote.refuse.outsideFilesOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');
      const file = await canvasSource(item.root, pathname);
      if (origin.kind === 'remote') deps.assertRemoteRegistryContext(origin.ctx, origin.doorInstanceId);
      if (!file) throw doorRefusal('not-found', wire('wireRemote.refuse.canvasFileNotFound'), '캔버스 파일을 찾지 못했어.');
      return { ...file, internet: item.internet };
    } },
  };
  return {
    channels,
    forgetDevice: deviceId => {
      for (const [canvasId, item] of remoteCanvases) if (item.deviceId === deviceId) remoteCanvases.delete(canvasId);
    },
  };
}
