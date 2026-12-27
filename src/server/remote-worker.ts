/**
 * Server worker thread for the remote gateway.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { DoorPort } from '../remote/runtime';
import { startRemoteRuntime } from '../remote/runtime';
import { adaptRemoteParentPort } from './port-adapter';
import { connectTerminalSocketPort } from './socket-terminal-port';

interface RemoteWorkerData {
  webRoot?: string;
}

interface TerminalSocketConnect {
  id: string;
  /** Echo this setup attempt ID in the acknowledgement. */
  attempt: number;
  socketPath: string;
  bootSecret: string;
  bootEpoch: number;
}

if (!parentPort) throw new Error('원격 문 작업 스레드는 부모 포트가 필요해.');
const data = (workerData ?? {}) as RemoteWorkerData;

let inbound: ((data: unknown, ports?: DoorPort[]) => void) | undefined;
let terminalBinding: { close(): Promise<void> } | null = null;

const native = adaptRemoteParentPort(parentPort);
const port = {
  postMessage: native.postMessage.bind(native),
  onMessage: (callback: (data: unknown, ports?: DoorPort[]) => void) => {
    inbound = callback;
    native.onMessage(callback);
  },
};

/** Track cancellation and pending connections per attempt. Cancelled attempts cannot register a port or send an ACK. */
const attempts = new Map<number, { controller: AbortController; done: Promise<void> }>();

startRemoteRuntime({
  port,
  webRoot: data.webRoot,
  onShutdown: () => {
    for (const item of attempts.values()) item.controller.abort();
    const closing = Promise.all([...attempts.values()].map(item => item.done)).then(() => terminalBinding?.close()).catch(() => undefined);
    void closing;
    setTimeout(() => process.exit(0), 50);
  },
});

/** Latest setup attempt ID. Discard earlier connections that complete after a newer attempt arrives. */
let latestAttempt = 0;
let bindingAttempt = 0;

parentPort.on('message', (raw: unknown) => {
  const envelope = raw as { terminalSocket?: TerminalSocketConnect; terminalSocketClose?: { attempt: number } };
  const closing = envelope?.terminalSocketClose;
  if (closing) {
    // Cancel the failed attempt, including pending connections. Close its sockets and published connections before confirming closure.
    void (async () => {
      const running = attempts.get(closing.attempt);
      running?.controller.abort();
      await running?.done;
      if (terminalBinding && bindingAttempt === closing.attempt) {
        const target = terminalBinding;
        terminalBinding = null;
        await target.close().catch(() => undefined);
      }
      parentPort!.postMessage({ terminalSocketClosed: { attempt: closing.attempt } });
    })();
    return;
  }
  const connect = envelope?.terminalSocket;
  if (!connect) return;
  latestAttempt = Math.max(latestAttempt, connect.attempt);
  const controller = new AbortController();
  const { signal } = controller;
  const cancelled = () => new Error('이 연결 시도는 취소됐어.');
  const job = (async () => {
    try {
      if (terminalBinding) { const previous = terminalBinding; terminalBinding = null; await previous.close().catch(() => undefined); }
      if (signal.aborted) throw cancelled();
      const binding = await connectTerminalSocketPort({ ...connect, signal });
      if (signal.aborted) {
        await binding.close().catch(() => undefined);
        throw cancelled();
      }
      if (!inbound) {
        await binding.close().catch(() => undefined);
        throw new Error('원격 연결 프로세스가 아직 메시지를 받을 준비가 되지 않았습니다.');
      }
      if (connect.attempt !== latestAttempt) {
        await binding.close().catch(() => undefined);
        throw new Error('더 최근의 연결 시도가 있어 이 연결은 취소했습니다.');
      }
      terminalBinding = binding;
      bindingAttempt = connect.attempt;
      binding.port.start();
      // The remote runtime registers the port synchronously. Acknowledge readiness after this call returns.
      inbound({ kind: 'terminal-port' }, [binding.port]);
      parentPort!.postMessage({ terminalSocketResult: { id: connect.id, attempt: connect.attempt, ok: true } });
    } catch (error) {
      // Suppress both ACK and failure for cancelled attempts. Cleanup sends the final close response.
      if (signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      parentPort!.postMessage({ message: { kind: 'log', line: `터미널 출력 소켓을 붙이지 못했어 · ${text}` } });
      parentPort!.postMessage({ terminalSocketResult: { id: connect.id, attempt: connect.attempt, ok: false, error: text } });
    }
  })();
  attempts.set(connect.attempt, { controller, done: job });
  void job.finally(() => { if (attempts.get(connect.attempt)?.controller === controller) attempts.delete(connect.attempt); });
});
