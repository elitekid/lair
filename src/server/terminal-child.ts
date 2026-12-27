// PTY child entry point (child_process.fork). Use IPC for control and a Unix socket for remote output.
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { emptyCleanupResult, mergeCleanupResults, type CleanupResult } from '../terminal/cleanup';
import { startTerminalRuntime, type TerminalMessagePort, type TerminalRuntimeHandle, type TerminalRuntimeParentPort } from '../terminal/runtime';
import { openTerminalOutputSocket } from './terminal-socket';

export const MODEL_WORKER_ENV = 'LAIR_TERMINAL_MODEL_WORKER';

interface BindOutputSocketCommand {
  type: 'bind-output-socket';
  socketPath: string;
  bootSecret: string;
  bootEpoch: number;
  bindId: string;
}

function isBindCommand(data: unknown): data is BindOutputSocketCommand {
  const cmd = data as BindOutputSocketCommand | null;
  return cmd?.type === 'bind-output-socket'
    && typeof cmd.socketPath === 'string' && cmd.socketPath.length > 0
    && typeof cmd.bootSecret === 'string' && cmd.bootSecret.length > 0
    && typeof cmd.bootEpoch === 'number' && Number.isFinite(cmd.bootEpoch)
    && typeof cmd.bindId === 'string' && cmd.bindId.length > 0;
}

function ipcConnected(): boolean {
  return typeof process.send === 'function' && process.connected !== false;
}

function safeSend(message: unknown): void {
  if (!ipcConnected()) return;
  try {
    process.send!(message);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_IPC_CHANNEL_CLOSED') throw error;
  }
}

function adaptParentPort(): { port: TerminalRuntimeParentPort; deliver: (data: unknown, ports?: TerminalMessagePort[]) => void } {
  const pending: Array<{ data: unknown; ports?: TerminalMessagePort[] }> = [];
  let deliver: (data: unknown, ports?: TerminalMessagePort[]) => void = (data, ports) => { pending.push({ data, ports }); };
  const port: TerminalRuntimeParentPort = {
    postMessage: message => { safeSend(message); },
    onMessage: callback => { deliver = callback; for (const item of pending.splice(0)) deliver(item.data, item.ports); },
    onClose: callback => {
      process.on('disconnect', () => { void callback(); });
      if (!process.connected) void callback();
    },
  };
  return { port, deliver: (data, ports) => deliver(data, ports) };
}

let runtime: TerminalRuntimeHandle | null = null;
let outputBinding: ReturnType<typeof openTerminalOutputSocket> | null = null;
let shuttingDown = false;
let cleanupDone: Promise<void> | null = null;
let bindChain: Promise<void> = Promise.resolve();
let resultAck: (() => void) | null = null;

/**
 * The 10-second budget from cleanup start covers 4 seconds of cleanup, socket closure and result delivery. Reserve up to one second for the ACK,
 * leaving 9 seconds for cleanup and socket closure. On parent loss, allow 8 seconds total from detection.
 */
const CLEANUP_LIMIT_MS = 10_000;
const ACK_WAIT_MS = 1_000;
const ORPHAN_BUDGET_MS = 8_000;
const ORPHAN_POLL_MS = 1_000;
const ORPHAN_KILL_MS = ORPHAN_BUDGET_MS;
const IPC_FLUSH_MS = 500;

/** Idle or planned exits return 0 only for confirmed cleanup acknowledged by the parent, otherwise 3. Errors return 1. */
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_UNCONFIRMED = 3;

/** idle and planned are expected exits. orphan skips IPC acknowledgement after parent loss. error denotes failure. */
type ExitKind = 'idle' | 'planned' | 'error' | 'orphan';

/** Allow parent IPC messages to flush briefly because immediate exit can truncate them. */
function sendFlushed(message: unknown): Promise<void> {
  return new Promise(resolve => {
    if (!ipcConnected()) { resolve(); return; }
    const timer = setTimeout(resolve, IPC_FLUSH_MS);
    try {
      process.send!(message, undefined, undefined, () => { clearTimeout(timer); resolve(); });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/** Send the result to the parent and return true if it acknowledges within one second. */
async function deliverResult(kind: ExitKind, result: CleanupResult, waitMs: number): Promise<boolean> {
  if (!ipcConnected() || waitMs <= 0) return false;
  const acked = new Promise<true>(resolve => { resultAck = () => resolve(true); });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.min(ACK_WAIT_MS, waitMs)); });
  void sendFlushed({ type: 'exit-result', kind, result });
  try { return await Promise.race([acked, timeout]); } finally { clearTimeout(timer); resultAck = null; }
}

/**
 * Exit after cleanup, retaining the first exit kind across repeated calls. Never report unconfirmed cleanup as success.
 * Idle or planned exits require confirmed cleanup and a parent ACK for code 0, otherwise use 3. Errors use 1.
 */
async function finishExit(kind: ExitKind): Promise<void> {
  if (shuttingDown) return cleanupDone ?? Promise.resolve();
  shuttingDown = true;
  const began = performance.now();
  // A disconnected parent IPC channel makes any exit an orphan exit. Skip the ACK and use the 8-second budget.
  const orphan = kind === 'orphan' || !ipcConnected();
  const cleanupLimit = orphan ? ORPHAN_BUDGET_MS : CLEANUP_LIMIT_MS - ACK_WAIT_MS;
  let result: CleanupResult | null = null;
  let cleanupError: string | null = null;
  cleanupDone = (async () => {
    if (runtime) {
      try { result = await runtime.killAll(); } catch (error) { cleanupError = `정리 중 오류 · ${error instanceof Error ? error.message : String(error)}`; }
    } else result = emptyCleanupResult();
    if (outputBinding) {
      try { await outputBinding.close(); } catch { /* Socket cleanup failures leave the exit code unchanged */ }
    }
  })();
  let limitTimer: NodeJS.Timeout | undefined;
  const limit = new Promise<'limit'>(resolve => { limitTimer = setTimeout(() => resolve('limit'), cleanupLimit); });
  let code = EXIT_UNCONFIRMED;
  try {
    const outcome = await Promise.race([cleanupDone.then(() => 'done' as const), limit]);
    clearTimeout(limitTimer);
    let final: CleanupResult;
    if (outcome === 'limit' || !result) {
      final = mergeCleanupResults([], [cleanupError ?? `정리가 ${Math.round(cleanupLimit / 1000)}초 안에 끝나지 않았습니다`]);
    } else final = result;
    if (cleanupError) final = mergeCleanupResults([final], [cleanupError]);
    if (kind === 'error') {
      // Report available results even on error, without waiting for an ACK.
      if (ipcConnected()) await sendFlushed({ type: 'exit-result', kind, result: final });
      code = EXIT_ERROR;
    } else if (orphan) {
      // No parent can receive the result. The next host rechecks the entry and records a missing-result warning.
      process.stderr.write(`부모 소실 종료 · 정리 결과 ${final.confirmed ? '확인됨' : `확인되지 않음(${final.reasons.join('; ')})`}\n`);
      code = EXIT_UNCONFIRMED;
    } else {
      const remaining = CLEANUP_LIMIT_MS - (performance.now() - began);
      const acked = await deliverResult(kind, final, Math.min(ACK_WAIT_MS, remaining));
      code = final.confirmed && acked ? EXIT_OK : EXIT_UNCONFIRMED;
    }
  } finally {
    clearTimeout(limitTimer);
    process.exit(code);
  }
}

/**
 * A separate watchdog thread runs even when the main event loop stalls. It kills the orphan after 8 seconds
 * without a parent so it cannot keep consuming CPU while unable to handle shutdown signals.
 * Signal termination guarantees neither exit code 3 nor a recorded result.
 */
function watchParent(parentPid: number): void {
  const code = `
    const { workerData } = require('node:worker_threads');
    // Only ESRCH means the parent died. On EPERM, assume it lives if the parent PID is unchanged.
    const gone = () => {
      if (process.ppid !== workerData.parentPid) return true;
      try { process.kill(workerData.parentPid, 0); return false; } catch (error) { return Boolean(error) && error.code === 'ESRCH'; }
    };
    // Measure from the first monotonic detection time (H0) so delayed callbacks still count all elapsed time.
    let firstSeen = null;
    setInterval(() => {
      if (!gone()) { firstSeen = null; return; }
      firstSeen ??= performance.now();
      if (performance.now() - firstSeen >= workerData.killMs) process.kill(process.pid, 'SIGKILL');
    }, workerData.pollMs);
  `;
  const worker = new Worker(code, { eval: true, workerData: { parentPid, pollMs: ORPHAN_POLL_MS, killMs: ORPHAN_KILL_MS } });
  worker.unref();
  worker.on('error', () => { /* The main thread still checks below if the watchdog fails */ });
  const timer = setInterval(() => {
    if (!process.connected || process.ppid !== parentPid) void finishExit('orphan');
  }, ORPHAN_POLL_MS);
  timer.unref();
}

async function bindOutputSocket(command: BindOutputSocketCommand): Promise<void> {
  if (!runtime) return;
  bindChain = bindChain.then(async () => {
    const binding = openTerminalOutputSocket({
      socketPath: command.socketPath,
      bootSecret: command.bootSecret,
      bootEpoch: command.bootEpoch,
    });
    await binding.whenListening();
    const previous = outputBinding;
    outputBinding = binding;
    binding.port.start();
    runtime!.connectRemotePort(binding.port);
    if (previous) await previous.close();
    safeSend({ type: 'output-socket-ready', bindId: command.bindId });
  });
  await bindChain;
}

function start(): void {
  if (!process.send) throw new Error('terminal-child는 fork로만 시작할 수 있어.');
  const modelWorkerPath = process.env[MODEL_WORKER_ENV];
  if (!modelWorkerPath) throw new Error('모형 작업 스레드 경로가 없어.');

  const parentPid = process.ppid;
  const { port, deliver } = adaptParentPort();
  runtime = startTerminalRuntime({
    parentPort: port,
    modelWorkerPath,
    loadPty: () => createRequire(__filename)('node-pty') as typeof import('node-pty'),
    // This can run after parent IPC disconnects and killAll completes. Classify that as planned instead of idle.
    onIdleExit: () => { if (!shuttingDown) void finishExit(ipcConnected() ? 'idle' : 'planned'); },
    onFatal: () => { if (!shuttingDown) void finishExit('error'); },
  });

  process.on('message', (data: unknown) => {
    if (isBindCommand(data)) {
      void bindOutputSocket(data).catch(error => {
        safeSend({ type: 'log', text: `터미널 출력 소켓을 열지 못했어 · ${error instanceof Error ? error.message : String(error)}` });
      });
      return;
    }
    const cmd = data as { type?: string } | null;
    if (cmd?.type === 'exit-result-ack') { resultAck?.(); return; }
    if (cmd?.type === 'remote-port') {
      if (!outputBinding) {
        safeSend({ type: 'log', text: '터미널 출력 소켓이 아직 없어. bind-output-socket을 먼저 보내 줘.' });
        return;
      }
      return;
    }
    deliver(data);
  });

  process.on('error', error => {
    if ((error as NodeJS.ErrnoException).code === 'ERR_IPC_CHANNEL_CLOSED') return;
    void finishExit('error');
  });

  // Parent IPC disconnect also signals parent loss and starts the 8-second budget.
  process.on('disconnect', () => { void finishExit('orphan'); });
  process.on('SIGTERM', () => { void finishExit('planned'); });
  process.on('SIGINT', () => { void finishExit('planned'); });
  watchParent(parentPid);
}

start();
