// Backend child entry for characterization tests. Load home isolation first, then mirror src/server/backend-worker.ts.
// See backend.mjs for why two SQLite copies in one process require a child process instead of a worker thread.
// Read startup JSON from argv[2] and use IPC { message } envelopes. Exit on parent disconnect.
import './isolate-home.mjs';
import { startBackendRuntime } from '../../../src/backend/runtime.ts';
import { acceptHiddenPtyEvent, bindHiddenPty } from '../../../src/backend/hidden-pty.ts';

if (!process.send) throw new Error('백엔드 자식 프로세스는 IPC 통로가 필요해.');
const data = JSON.parse(process.argv[2] ?? 'null');
if (!data?.directory || !data.readyMeta) throw new Error('백엔드 자식 프로세스 기동 정보가 없어.');
process.on('disconnect', () => process.exit(0));

const post = message => { if (process.connected) process.send({ message }); };
bindHiddenPty(post);

startBackendRuntime({
  directory: data.directory,
  port: { postMessage: post, onMessage: callback => process.on('message', raw => { const message = raw?.message ?? raw; if (!acceptHiddenPtyEvent(message)) callback(message); }) },
  onShutdown: () => setTimeout(() => process.exit(0), 20),
  readyMeta: data.readyMeta,
  hostContext: data.hostContext,
}).catch(error => {
  process.send({ kind: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
