// Electron utilityProcess entry point for the terminal helper.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { startTerminalRuntime, type TerminalMessagePort, type TerminalRuntimeParentPort } from './runtime';
import type { TerminalHostEvent, TerminalPortOutbound } from '../shared/terminal-protocol';

interface ElectronParentPort {
  postMessage(message: TerminalHostEvent): void;
  on(event: 'message', callback: (event: { data: unknown; ports: ElectronMessagePortLike[] }) => void): void;
}
interface ElectronMessagePortLike {
  postMessage(message: TerminalPortOutbound): void;
  on(event: 'message', callback: (event: { data: unknown }) => void): void;
  on(event: 'close', callback: () => void): void;
  start(): void;
  close(): void;
}

function wrapPort(native: ElectronMessagePortLike): TerminalMessagePort {
  return {
    postMessage: message => native.postMessage(message),
    onMessage: callback => native.on('message', event => callback(event.data)),
    onClose: callback => native.on('close', callback),
    start: () => native.start(),
    close: () => native.close(),
  };
}

function adaptParentPort(electron: ElectronParentPort): TerminalRuntimeParentPort {
  return {
    postMessage: message => electron.postMessage(message),
    onMessage: callback => {
      electron.on('message', event => {
        const ports = event.ports?.[0] ? [wrapPort(event.ports[0])] : undefined;
        callback(event.data, ports);
      });
    },
  };
}

const electronParent = (process as typeof process & { parentPort?: ElectronParentPort }).parentPort;
if (!electronParent) throw new Error('터미널은 Lair 앱에서만 시작할 수 있습니다.');

startTerminalRuntime({
  parentPort: adaptParentPort(electronParent),
  modelWorkerPath: join(__dirname, 'model-worker.cjs'),
  loadPty: () => createRequire(__filename)('node-pty') as typeof import('node-pty'),
  onIdleExit: () => process.exit(0),
});
