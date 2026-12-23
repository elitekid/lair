/**
 * Server backend worker thread.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { startBackendRuntime } from '../backend/runtime';
import { acceptHiddenPtyEvent, bindHiddenPty } from '../backend/hidden-pty';
import { adaptBackendParentPort } from './port-adapter';

interface BackendWorkerData {
  directory: string;
  readyMeta: { node: string; pid: number };
  hostContext?: { hostId: string; bootGeneration: number };
}

if (!parentPort) throw new Error('백엔드 작업 스레드는 부모 포트가 필요해.');
const data = workerData as BackendWorkerData;
if (!data?.directory || !data.readyMeta) throw new Error('백엔드 작업 스레드 기동 정보가 없어.');

// Send hidden PTY requests for agy in-app login to the host over the same channel. Route their events first at the backend entry point.
const parent = adaptBackendParentPort(parentPort);
bindHiddenPty(message => parent.postMessage(message));

startBackendRuntime({
  directory: data.directory,
  port: { postMessage: message => parent.postMessage(message), onMessage: callback => parent.onMessage((message, door) => { if (!acceptHiddenPtyEvent(message)) callback(message, door); }) },
  onShutdown: () => setTimeout(() => process.exit(0), 20),
  readyMeta: data.readyMeta,
  hostContext: data.hostContext,
}).catch(error => {
  parentPort!.postMessage({ kind: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
