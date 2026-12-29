import type { Session } from 'node:inspector';
import type { Worker } from 'node:worker_threads';

interface Attachment {
  params: { sessionId: string; workerInfo: { workerId: string } };
}

// Local inspector sessions do not open a debugging socket. Terminating only
// the current JS execution leaves the worker and its lexical environment alive.
// Some Electron builds omit the inspector, so the main watchdog stays armed.
export function interruptScript(worker: Worker) {
  let session: Session | undefined;
  let cancelled = false;
  function disconnect() {
    cancelled = true;
    session?.disconnect();
  }
  void import('node:inspector').then(({ Session }) => {
    if (cancelled) return;
    const local = session = new Session();
    local.connect();
    local.on('NodeWorker.attachedToWorker', ({ params }: Attachment) => {
      if (cancelled || params.workerInfo.workerId !== String(worker.threadId)) return;
      local.post('NodeWorker.sendMessageToWorker', {
        sessionId: params.sessionId,
        message: JSON.stringify({ id: 1, method: 'Runtime.terminateExecution' }),
      }, () => {
        if (!cancelled) worker.postMessage({ op: 'recover' });
      });
    });
    local.post('NodeWorker.enable', { waitForDebuggerOnStart: false }, () => {});
  }).catch(disconnect);
  return disconnect;
}
