import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { userInfo } from 'node:os';
import { terminalSearchPath } from '../backend/engine-path';
import { isCleanupResult, type CleanupResult } from '../terminal/cleanup';
import { readBootId, readProcessStartId, UNKNOWN_ID } from '../terminal/process-id';
import type { EngineLaunch } from '../shared/terminal-protocol';
import { hiddenPtyCommand, hiddenPtyEvent } from '../logic/hidden-pty-wire';
import { TERMINAL_ID, type HiddenPtyEventMessage, type HiddenPtyRequest } from '../shared/terminal-protocol';
import type { TerminalHostCommand, TerminalHostEvent, TerminalInfo, TerminalShell, TerminalStatus } from '../shared/terminal-protocol';

export const TERMINAL_MODEL_WORKER_ENV = 'LAIR_TERMINAL_MODEL_WORKER';

const DROPPED = new Set(['LAIR_TERMINAL_MODEL_WORKER']);

function serverDistDir(): string {
  return join(__dirname, '..');
}

function executable(file: string): boolean {
  try { statSync(file); return true; } catch { return false; }
}

function detectShells(): { shells: Array<{ id: string; label: string; file: string; args: string[]; name: string }>; defaultId: string } {
  const shells: Array<{ id: string; label: string; file: string; args: string[]; name: string }> = [];
  const add = (id: string, label: string, file: string, args: string[]) => {
    if (!shells.some(item => item.id === id) && executable(file)) shells.push({ id, label, file, args, name: basename(file) });
  };
  let login = '';
  try { login = userInfo().shell || ''; } catch { /* ignore */ }
  login ||= process.env.SHELL || '/bin/bash';
  add(basename(login), basename(login), login, ['-l']);
  try {
    for (const file of readFileSync('/etc/shells', 'utf8').split('\n').map(line => line.trim()).filter(line => line.startsWith('/'))) {
      add(basename(file), basename(file), file, ['-l']);
    }
  } catch { /* Fall back to the login shell if no list is available */ }
  return { shells, defaultId: shells[0]?.id ?? '' };
}

function terminalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || DROPPED.has(key)) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Lair';
  env.TERM_PROGRAM_VERSION = 'server';
  if (process.platform !== 'win32') env.PATH = terminalSearchPath(env.PATH);
  if (!/UTF-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) env.LANG = 'en_US.UTF-8';
  return env;
}

/** List local shells without spawning the helper so host startup leaves the terminal dormant. */
export function listTerminalShells(): { shells: TerminalShell[]; defaultId: string } {
  const detected = detectShells();
  return { shells: detected.shells.map(({ id, label }) => ({ id, label })), defaultId: detected.defaultId };
}

/** Outcome of requesting and confirming helper exit. Forced termination never counts as successful cleanup. */
export interface TerminalHelperOutcome {
  /** Whether exit was observed. False means exit remains unconfirmed even after a forced kill. */
  exited: boolean;
  /** Sent SIGKILL because the helper was still running 12 seconds after SIGTERM. */
  forced: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Exited before the host requested shutdown. Used to classify unexpected exits. */
  selfExit: boolean;
  /** Cleanup result sent on helper exit, or null if none arrived. */
  result: CleanupResult | null;
}

/** Startup errors carry the child shutdown outcome so callers can decide whether to retain the entry, warn or mark exit unconfirmed. */
export type TerminalStartupError = Error & { helper: TerminalHelperOutcome };

/** Allow 12 seconds to confirm exit after the request and one more second after a forced kill. */
const TERMINATE_WAIT_MS = 12_000;
const FORCED_WAIT_MS = 1_000;

export interface NodeTerminalHost {
  pid: number;
  startId: string;
  socketPath: string;
  bootSecret: string;
  bootEpoch: number;
  /** unavailable explains startup failure. Still return the shell list without relaunching the helper. */
  shells(): Promise<{ shells: TerminalShell[]; defaultId: string; unavailable?: string }>;
  list(): Promise<TerminalInfo[]>;
  status(): Promise<TerminalStatus[]>;
  create(id: string, request: unknown, allowFolder: (path: string) => Promise<boolean>, beforeSend: () => void): Promise<{ id: string; pid: number; shell: TerminalShell; resumed?: boolean }>;
  command(shellId: string, command: string): Promise<void>;
  kill(id: string): void;
  /** Handle one headless backend PTY request. Return events via reply and keep it out of lists, status and the output socket. */
  hiddenPty(request: HiddenPtyRequest, reply: (event: HiddenPtyEventMessage) => void): void;
  /** Check helper liveness just before exposing it. */
  alive(): boolean;
  /** Request shutdown and watch for exit. Resolve with the outcome even for unconfirmed cleanup or forced termination. */
  shutdown(): Promise<TerminalHelperOutcome>;
}

/** PTY child process. Never pass a MessagePort over fork IPC. */
export async function startNodeTerminalHost(options: {
  dataDirectory: string;
  bootEpoch: number;
  log(line: string): void;
  /** The caller classifies unsolicited exits after startup as idle, planned or erroneous. */
  onChildExit?: (code: number | null, signal: NodeJS.Signals | null, info: { kind: string | null; result: CleanupResult | null }) => void;
  /** Called immediately after fork with UNKNOWN_ID if the start marker is unavailable. On throw, reap the child and fail startup. */
  onSpawn?(entry: { pid: number; startId: string; bootId: string }): void;
  /** Called on every helper exit so the caller can remove the lock entry. */
  onExit?(): void;
  /** Helper cleanup result for process exit or a single terminal close. Withhold acknowledgement if recording the exit result throws. */
  onCleanupResult?(result: CleanupResult, source: 'exit' | 'close'): void;
  /** Used to cancel startup during host shutdown. */
  signal?: AbortSignal;
  engineGuard?(sessionId: string): Promise<void>;
  engineLaunch?(sessionId: string): Promise<EngineLaunch>;
  engineClosed?(sessionId: string): void;
  engineExited?(sessionId: string, run: number): void;
}): Promise<NodeTerminalHost> {
  const bootSecret = randomBytes(32).toString('hex');
  // Keep the name no longer than manage.sock so a data folder the server accepts also fits this socket within the OS path limit.
  const socketPath = join(options.dataDirectory, 'private', `t${options.bootEpoch.toString(36).slice(-5)}.sock`);
  const childPath = join(serverDistDir(), 'server', 'terminal-child.cjs');
  const modelWorkerPath = join(serverDistDir(), 'server', 'model-worker.cjs');
  const detected = detectShells();
  const child: ChildProcess = fork(childPath, [], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, [TERMINAL_MODEL_WORKER_ENV]: modelWorkerPath },
  });
  // Track the child immediately after fork. Check for exit before reporting failure at any subsequent step.
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let exitKind: string | null = null;
  let helperResult: CleanupResult | null = null;
  let established = false;
  let forced = false;
  let selfExit = false;
  /** Exclude host-requested shutdown from child exit errors. */
  let hostOrdered = false;
  const exitedPromise = new Promise<void>(resolve => {
    child.once('exit', (code, signal) => {
      exited = true;
      selfExit = !hostOrdered;
      exitCode = code;
      exitSignal = signal;
      options.onExit?.();
      // Early exits become startup failures below. Notify the main flow only of exits after startup.
      if (established && !hostOrdered) options.onChildExit?.(code, signal, { kind: exitKind, result: helperResult });
      resolve();
    });
    child.once('error', () => { if (child.pid === undefined) { exited = true; resolve(); } });
  });
  child.on('message', (data: unknown) => {
    const event = data as { type?: string; kind?: string; result?: unknown } | null;
    if (event?.type === 'exit-result' && isCleanupResult(event.result)) {
      // Acknowledge only after the parent records the result in the host log. On failure, withhold the ACK
      // so the child exits with code 3. Code 0 would falsely indicate that the result was saved.
      helperResult = event.result;
      exitKind = typeof event.kind === 'string' ? event.kind : null;
      try {
        options.onCleanupResult?.(event.result, 'exit');
      } catch (error) {
        options.log(`터미널 정리 결과를 기록하지 못해 수신 확인을 보내지 않았어 · ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      try { if (child.connected) child.send({ type: 'exit-result-ack' }); } catch { /* Child already exited */ }
    } else if (event?.type === 'kill-result' && isCleanupResult(event.result)) {
      try { options.onCleanupResult?.(event.result, 'close'); } catch { /* Close results are advisory, so logging failures can be ignored */ }
    }
  });
  child.stdout?.on('data', chunk => options.log(`터미널 · ${String(chunk).trim()}`));
  child.stderr?.on('data', chunk => options.log(`터미널 오류 · ${String(chunk).trim()}`));

  const outcome = (): TerminalHelperOutcome => ({ exited, forced, code: exitCode, signal: exitSignal, selfExit, result: helperResult });

  /**
   * Wait for the child's exit event for 12 seconds from SIGTERM. If still running, send SIGKILL and wait
   * one more second from that signal. Run once across repeated calls and use monotonic timers.
   */
  let terminating: Promise<TerminalHelperOutcome> | null = null;
  const terminate = (): Promise<TerminalHelperOutcome> => {
    terminating ??= (async () => {
      hostOrdered = true;
      if (exited) return outcome();
      const wait = (ms: number) => new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), ms);
        void exitedPromise.then(() => { clearTimeout(timer); resolve(true); });
      });
      try { child.kill('SIGTERM'); } catch { /* May have exited */ }
      if (!await wait(TERMINATE_WAIT_MS)) {
        forced = true;
        try { child.kill('SIGKILL'); } catch { /* May have exited */ }
        await wait(FORCED_WAIT_MS);
      }
      return outcome();
    })();
    return terminating;
  };

  const failStartup = async (error: Error): Promise<never> => {
    const helper = await terminate();
    const detail = helper.exited ? '' : ` 하위 프로세스(PID ${child.pid ?? '?'})의 종료를 확인하지 못했습니다.`;
    throw Object.assign(new Error(`${error.message}${detail}`), { helper }) as TerminalStartupError;
  };

  if (!child.pid) return failStartup(new Error('터미널 하위 프로세스의 PID를 확인하지 못했습니다.'));
  const pid = child.pid;
  // Register immediately after fork. If the start marker is unavailable, record that and continue startup.
  const startId = readProcessStartId(pid) ?? UNKNOWN_ID;
  try {
    options.onSpawn?.({ pid, startId, bootId: readBootId() });
  } catch (error) {
    // If the initial write fails, reap the untracked child and fail startup.
    return failStartup(new Error(`잠금 기록에 보조 프로세스 항목을 저장하지 못했습니다 ·${error instanceof Error ? error.message : String(error)}`));
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('터미널 하위 프로세스 준비 시간이 초과되었습니다.')), 30_000);
      const onAbort = () => { clearTimeout(timer); reject(new Error('이 서버가 종료 중이어서 터미널 하위 프로세스의 시작을 중단했습니다.')); };
      if (options.signal?.aborted) { onAbort(); return; }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const onMessage = (data: unknown) => {
        if ((data as TerminalHostEvent)?.type === 'ready') {
          clearTimeout(timer);
          child.off('message', onMessage);
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        }
      };
      child.on('message', onMessage);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`터미널 하위 프로세스가 준비 전에 종료되었습니다(${code}).`)); });
    });

    const bindId = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('터미널 출력 소켓 연결 시간이 초과되었습니다.')), 15_000);
      const onAbort = () => { clearTimeout(timer); reject(new Error('이 서버가 종료 중이어서 터미널 하위 프로세스의 시작을 중단했습니다.')); };
      if (options.signal?.aborted) { onAbort(); return; }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const onBind = (data: unknown) => {
        const event = data as { type?: string; bindId?: string };
        if (event.type === 'log') return;
        if (event.type !== 'output-socket-ready' || event.bindId !== bindId) return;
        clearTimeout(timer);
        child.off('message', onBind);
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      child.on('message', onBind);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`터미널 하위 프로세스가 출력 소켓 연결 전에 종료되었습니다(${code}).`)); });
      child.send({ type: 'bind-output-socket', socketPath, bootSecret, bootEpoch: options.bootEpoch, bindId });
    });
  } catch (error) {
    return failStartup(error instanceof Error ? error : new Error(String(error)));
  }
  established = true;

  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  /** Map hidden PTY IDs to event recipients. Remove on completion, failure or child exit. */
  const hidden = new Map<string, (event: HiddenPtyEventMessage) => void>();
  child.once('exit', () => {
    for (const [id, reply] of [...hidden]) { hidden.delete(id); reply({ kind: 'hidden-pty-event', id, event: 'exit', code: -1, signal: 0 }); }
  });

  child.on('message', (data: TerminalHostEvent) => {
    const hiddenEvent = hiddenPtyEvent(data);
    if (hiddenEvent) {
      const reply = hidden.get(hiddenEvent.id);
      if (hiddenEvent.event !== 'data') hidden.delete(hiddenEvent.id);
      reply?.(hiddenEvent);
      return;
    }
    if (data.type === 'status') {
      const item = pending.get(data.requestId);
      if (!item) return;
      pending.delete(data.requestId);
      clearTimeout(item.timer);
      item.resolve(data.terminals);
      return;
    }
    if (data.type === 'list') {
      const item = pending.get(data.requestId);
      if (!item) return;
      pending.delete(data.requestId);
      clearTimeout(item.timer);
      item.resolve(data.terminals);
      return;
    }
    if (data.type === 'created') {
      const item = pending.get(data.id);
      if (!item) return;
      pending.delete(data.id);
      clearTimeout(item.timer);
      item.resolve(data.pid);
      return;
    }
    if (data.type === 'create-failed') {
      const item = pending.get(data.id);
      if (!item) return;
      pending.delete(data.id);
      clearTimeout(item.timer);
      item.reject(new Error(data.error));
    }
  });

  const send = (command: TerminalHostCommand) => {
    if (!child.connected) throw new Error('터미널 하위 프로세스와 연결이 끊어졌습니다.');
    child.send(command);
  };

  const ask = <T,>(requestId: string, timeoutMs: number): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('터미널 응답 시간이 초과되었습니다.'));
    }, timeoutMs);
    pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject, timer });
  });

  const createEngine = async (id: string, sessionId: unknown, cols: number, rows: number, allowFolder: (path: string) => Promise<boolean>, beforeSend: () => void): Promise<{ id: string; pid: number; shell: TerminalShell; resumed?: boolean }> => {
    if (typeof sessionId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(sessionId)) throw new Error('엔진 터미널 대화 번호가 올바르지 않습니다.');
    if (!options.engineGuard || !options.engineLaunch) throw new Error('엔진 터미널을 이 서버에서 열 수 없습니다.');
    await options.engineGuard(sessionId);
    const launch = await options.engineLaunch(sessionId);
    if (!await allowFolder(launch.cwd)) throw new Error('이 폴더에서 터미널을 열 수 없습니다.');
    beforeSend();
    const env = terminalEnv();
    for (const [key, value] of Object.entries(launch.set)) env[key] = value;
    for (const key of launch.unset) delete env[key];
    send({
      type: 'create', id,
      file: launch.file, args: launch.args, cwd: launch.cwd, env, cols, rows,
      shellName: launch.engine, kind: 'engine', shellId: launch.engine, label: launch.label,
      engine: launch.engine, sessionId: launch.sessionId, run: launch.run,
    });
    const pid = await ask<number>(id, 30_000);
    return { id, pid, shell: { id: launch.engine, label: launch.label }, resumed: launch.resumed };
  };

  return {
    pid,
    startId,
    socketPath,
    bootSecret,
    bootEpoch: options.bootEpoch,
    shells: async () => listTerminalShells(),
    list: async () => {
      const requestId = randomUUID();
      send({ type: 'list', requestId });
      return ask<TerminalInfo[]>(requestId, 10_000);
    },
    status: async () => {
      const requestId = randomUUID();
      send({ type: 'status', requestId });
      return ask<TerminalStatus[]>(requestId, 10_000);
    },
    create: async (id, request, allowFolder, beforeSend) => {
      const req = request as { cwd?: unknown; shellId?: unknown; cols?: unknown; rows?: unknown; sessionId?: unknown };
      if (typeof id !== 'string' || !TERMINAL_ID.test(id)) throw new Error('터미널 번호가 올바르지 않습니다.');
      const cols = req.cols === undefined ? 80 : Number(req.cols);
      const rows = req.rows === undefined ? 24 : Number(req.rows);
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 500) throw new Error('터미널 크기가 올바르지 않습니다.');
      if (req.sessionId !== undefined) return createEngine(id, req.sessionId, cols, rows, allowFolder, beforeSend);
      const entry = detected.shells.find(item => item.id === req.shellId) ?? detected.shells.find(item => item.id === detected.defaultId);
      if (!entry) throw new Error('이 컴퓨터에서 쓸 수 있는 셸을 찾지 못했습니다.');
      if (typeof req.cwd !== 'string' || !req.cwd) throw new Error('터미널을 열 폴더가 없습니다.');
      let cwd: string;
      try { cwd = realpathSync(req.cwd); } catch { throw new Error('터미널을 열 폴더를 찾지 못했습니다.'); }
      if (!statSync(cwd).isDirectory()) throw new Error('터미널은 폴더에서만 열 수 있습니다.');
      if (!await allowFolder(cwd)) throw new Error('앱 작업 폴더나 등록한 프로젝트 안에서만 터미널을 열 수 있습니다.');
      beforeSend();
      send({
        type: 'create', id,
        file: entry.file, args: entry.args, cwd, env: terminalEnv(), cols, rows,
        shellName: entry.name, kind: 'shell', shellId: entry.id, label: entry.label,
      });
      const pid = await ask<number>(id, 30_000);
      return { id, pid, shell: { id: entry.id, label: entry.label } };
    },
    command: async () => { throw new Error('연결한 컴퓨터에서는 터미널 명령 전달을 아직 지원하지 않습니다.'); },
    kill: id => send({ type: 'kill', id }),
    hiddenPty: (request, reply) => {
      const failed = (error: string) => { hidden.delete(request.id); reply({ kind: 'hidden-pty-event', id: request.id, event: 'failed', error }); };
      if (request.op !== 'start') { if (hidden.has(request.id)) { try { send(hiddenPtyCommand(request)); } catch { /* Child exiting */ } } return; }
      if (hidden.has(request.id)) { failed('같은 번호의 숨김 터미널이 이미 있습니다.'); return; }
      hidden.set(request.id, reply);
      try { send(hiddenPtyCommand(request)); } catch (error) { failed(error instanceof Error ? error.message : String(error)); }
    },
    alive: () => !exited && child.connected,
    shutdown: terminate,
  };
}
