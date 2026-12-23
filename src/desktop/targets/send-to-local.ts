import type { IpcMainInvokeEvent } from 'electron';
import type { Origin } from '../../host/request-gate';
import { windowOrigin } from '../app-action-origin';
import type { IpcRegister } from '../ipc-register';
import type { PageContext } from './window-registry';

/**
 * Local backend route used by send-to-computer-ipc when a connected computer window sends to this computer.
 * Report the sender's target and forward lair:request and session searches to the local backend. Wired by main.ts.
 */
export interface SendToLocal {
  /** Sending window target ('local' or connected host ID) or null for unregistered workspace windows. */
  senderTarget(event: IpcMainInvokeEvent): string | null;
  /** Apply the local lair:request gate and {via:'local'} origin. Omit sender page ID to avoid redirecting destination session commands to the connected window. */
  request(request: unknown): Promise<unknown>;
  /** Search local sessions with the same backend request as lair:search-sessions. */
  search(query: string): Promise<unknown>;
}

export interface SendToLocalDeps {
  appRequest(origin: Origin, request: unknown): Promise<unknown>;
  callBackend(request: { kind: 'search-sessions'; query: string }): Promise<unknown>;
  fromSender(event: IpcMainInvokeEvent): Pick<PageContext, 'pageId' | 'targetId'> | null;
}

const WINDOW_ORIGIN: Origin = { kind: 'window' };

/** Register local window lair:request with the sender page ID in windowOrigin from app-action-origin.ts. Return an unregister function. */
export function registerLocalRequestIpc(handle: IpcRegister['handle'], deps: Pick<SendToLocalDeps, 'appRequest' | 'fromSender'>): () => void {
  return handle('lair:request', async (event, request: unknown) => deps.appRequest(windowOrigin(deps.fromSender(event)), request));
}

export function createSendToLocal(deps: SendToLocalDeps): SendToLocal {
  return {
    senderTarget: event => deps.fromSender(event)?.targetId ?? null,
    request: request => deps.appRequest(WINDOW_ORIGIN, request),
    search: query => deps.callBackend({ kind: 'search-sessions', query }),
  };
}
