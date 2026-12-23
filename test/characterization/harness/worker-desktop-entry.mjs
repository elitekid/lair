// The server characterization entry (worker-entry.mjs) omits previewBrowser, causing provider account and key storage refusals.
// Enable desktop paths in the same child process setup by passing previewBrowser: true to startBackendRuntime.
// Read startup JSON from argv[2] and use IPC { message } envelopes as in backend.mjs. Exit on parent disconnect.
import './isolate-home.mjs';
import { startBackendRuntime } from '../../../src/backend/runtime.ts';

if (!process.send) throw new Error('백엔드 자식 프로세스는 IPC 통로가 필요해.');
const data = JSON.parse(process.argv[2] ?? 'null');
if (!data?.directory || !data.readyMeta) throw new Error('백엔드 자식 프로세스 기동 정보가 없어.');
process.on('disconnect', () => process.exit(0));

startBackendRuntime({
  directory: data.directory,
  port: { postMessage: message => { if (process.connected) process.send({ message }); }, onMessage: callback => process.on('message', raw => callback(raw?.message ?? raw)) },
  onShutdown: () => setTimeout(() => process.exit(0), 20),
  readyMeta: data.readyMeta,
  hostContext: data.hostContext,
  previewBrowser: true,
}).catch(error => {
  process.send({ kind: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
