/**
 * Electron utilityProcess entry point for the remote gateway.
 */
import { join } from 'node:path';
import { startRemoteRuntime, type DoorPort, type ParentPort } from './runtime';

interface ElectronParentPort {
  postMessage(message: unknown, transfer?: ElectronDoorPort[]): void;
  on(event: 'message', callback: (event: { data: unknown; ports?: ElectronDoorPort[] }) => void): void;
}
interface ElectronDoorPort {
  postMessage(message: unknown): void;
  on(event: 'message', callback: (event: { data: unknown }) => void): void;
  on(event: 'close', callback: () => void): void;
  start(): void;
  close(): void;
}

function wrapDoorPort(native: ElectronDoorPort): DoorPort {
  return {
    postMessage: message => native.postMessage(message),
    onMessage: callback => native.on('message', event => callback(event.data)),
    onClose: callback => native.on('close', callback),
    start: () => native.start(),
    close: () => native.close(),
  };
}

function adaptParentPort(electron: ElectronParentPort): ParentPort {
  return {
    postMessage: (message, transfer) => {
      const ports = transfer?.map(port => port as unknown as ElectronDoorPort);
      electron.postMessage(message, ports?.length ? ports : undefined);
    },
    onMessage: callback => {
      electron.on('message', event => {
        const ports = event.ports?.map(wrapDoorPort);
        callback(event.data, ports?.length ? ports : undefined);
      });
    },
  };
}

const electronParent = (process as typeof process & { parentPort?: ElectronParentPort }).parentPort;
if (!electronParent) throw new Error('원격 문은 Lair 앱에서만 시작할 수 있어.');

startRemoteRuntime({
  port: adaptParentPort(electronParent),
  webRoot: join(__dirname, '..', 'web'),
  onShutdown: () => setTimeout(() => process.exit(0), 50),
});
