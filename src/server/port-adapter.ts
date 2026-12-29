/**
 * MessagePort adapter for Node workers and child processes.
 * Use a { message, port? } envelope and transfer list in place of Electron's event.data/event.ports.
 */
import type { MessagePort } from 'node:worker_threads';
import { withJsonReplies } from '../backend/door-json';
import type { DoorPort as BackendDoorPort, ParentPort as BackendParentPort } from '../backend/runtime';
import type { DoorPort as RemoteDoorPort, ParentPort as RemoteParentPort } from '../remote/runtime';

export interface WrappedDoorPort {
  port: BackendDoorPort;
  native: MessagePort;
}

function wrapNativePort(native: MessagePort): BackendDoorPort {
  return {
    postMessage: message => native.postMessage({ message }),
    onMessage: callback => native.on('message', data => {
      const envelope = data as { message?: unknown };
      callback(envelope?.message ?? data);
    }),
    onClose: callback => native.on('close', callback),
    start: () => native.start(),
    close: () => native.close(),
  };
}

export function wrapDoorPort(native: MessagePort): WrappedDoorPort {
  return { port: withJsonReplies(wrapNativePort(native)), native };
}

function extractPorts(data: unknown): MessagePort[] {
  const envelope = data as { port?: MessagePort; ports?: MessagePort[] } | null;
  if (envelope?.ports?.length) return envelope.ports;
  if (envelope?.port) return [envelope.port];
  return [];
}

export function adaptBackendParentPort(native: MessagePort): BackendParentPort {
  return {
    postMessage: message => { native.postMessage({ message }); },
    onMessage: callback => {
      native.on('message', (data: unknown) => {
        const envelope = data as { message?: unknown };
        const ports = extractPorts(data).map(item => wrapDoorPort(item).port);
        callback(envelope?.message ?? data, ports[0]);
      });
    },
  };
}

export function adaptRemoteParentPort(native: MessagePort): RemoteParentPort {
  return {
    postMessage: (message, transfer) => {
      const ports = transfer?.map(item => (item as unknown as Partial<WrappedDoorPort>).native ?? item as unknown as MessagePort);
      native.postMessage({ message, ports }, ports?.length ? ports : undefined);
    },
    onMessage: callback => {
      native.on('message', (data: unknown) => {
        if ((data as { terminalSocket?: unknown }).terminalSocket) return;
        const envelope = data as { message?: unknown };
        const ports = extractPorts(data).map(item => wrapRemoteDoorPort(item).port);
        callback(envelope?.message ?? data, ports.length ? ports : undefined);
      });
    },
  };
}

export type RemoteWrappedDoorPort = { port: RemoteDoorPort; native: MessagePort };

export function wrapRemoteDoorPort(native: MessagePort): RemoteWrappedDoorPort {
  return { port: wrapNativePort(native) as RemoteDoorPort, native };
}
