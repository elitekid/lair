// Owned runner for additional Codex accounts.
// On POSIX a watcher launches Codex and cleans up its process tree. On Windows a PowerShell helper cleans up the Job tree.
import { execFile, fork, spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { wire, wireKo, WireError, type WireText } from '../shared/i18n/wire';
import { assertEngineFree, trackEngineProcess } from './engine-children';
import { systemPowerShellPath } from './windows-system';
import { sameProcess } from './process-tree';

const KILL_AFTER_MS = 5_000;
const STREAM_END_WAIT_MS = 2_000;
// Match the bootstrap startup timeout to allow for slow first-run script scans.
const WATCHER_READY_MS = 20_000;
const SETTLE_CAP_MS = KILL_AFTER_MS + STREAM_END_WAIT_MS + 5_000;
const WINDOWS_CLEANUP_CAP_MS = 12_000;
const WINDOWS_STDIN_WRITE_READY_MS = 10_000;
const STDIN_BYTE_LIMIT = 1_048_576;

export type CodexTreeGone = true | 'unknown';

export interface CodexOwnedCloseResult {
  childDone: boolean;
  treeGone: CodexTreeGone;
  cleanupError?: string;
  /** Present only for a built-in cleanupError message matching the first error. Omit raw OS or engine errors. */
  cleanupI18n?: WireText;
  /** Ended before sending the Codex launch request. cleanupError explains why startup failed. No processes remain, so leave the account unlocked. */
  notStarted?: true;
}

export interface CodexOwnedSpawn {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface CodexOwnedRun {
  write(chunk: string): void;
  endStdin(): void;
  onStdout(handler: (chunk: string) => void): void;
  onStderr(handler: (chunk: string) => void): void;
  onChildClose(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  /** Start cleanup and return its completion promise, always the same promise for this operation. */
  close(): Promise<CodexOwnedCloseResult>;
  /** Child exit, close and error all settle after automatic cleanup. Observing this promise has no side effects. */
  readonly done: Promise<CodexOwnedCloseResult>;
  /** Resolves when pipes drain or the two-second limit expires. On timeout, done settles with cleanupError. */
  readonly childDone: Promise<void>;
  /** Recheck for surviving Codex processes after abnormal exit. Report the root PID/PGID if known. Return gone:false if unverifiable. */
  leftover(): Promise<{ gone: true } | { gone: false; pid?: number }>;
}

interface WatcherHandle {
  child: ChildProcess;
  workId: number;
  ready: Promise<void>;
}

let nextWorkId = 1;
const posixEnabled = process.platform !== 'win32';

function watcherScript(): string {
  return join(__dirname, 'codex-account-watcher.cjs');
}

function windowsHelperScript(): string {
  return join(__dirname, 'codex-account-windows-helper.ps1');
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms).unref(); });
}

function monoMs(): number {
  return performance.now();
}

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function streamSettled(stream: ChildProcess['stdout']): Promise<'ok' | 'timeout'> {
  if (!stream) return Promise.resolve('ok');
  if (stream.readableEnded || stream.destroyed) return Promise.resolve('ok');
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      cleanup();
      resolve('timeout');
    }, STREAM_END_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      cleanup();
      resolve('ok');
    };
    const cleanup = () => {
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      stream.removeListener('error', done);
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

function sendIpc(child: ChildProcess, message: Record<string, unknown>): Promise<void> {
  return new Promise(resolve => {
    if (!child.connected || !child.send) { resolve(); return; }
    child.send(message, undefined, undefined, () => resolve());
  });
}

function createCloseHandlerGate(
  handlers: Set<(code: number | null, signal: NodeJS.Signals | null) => void>,
): (code: number | null, signal: NodeJS.Signals | null) => void {
  let fired = false;
  return (code, signal) => {
    if (fired) return;
    fired = true;
    for (const handler of handlers) handler(code, signal);
  };
}

function spawnWatcher(): WatcherHandle {
  assertEngineFree('codex');
  const workId = nextWorkId++;
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  let child: ChildProcess;
  try {
    child = fork(watcherScript(), [], { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], env: { ...process.env } });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  trackEngineProcess('codex', child);
  const timer = setTimeout(() => {
    try { child.disconnect(); } catch { /* Already disconnected. */ }
    try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
    readyReject(new WireError(wire('wireEngine.account.cleanup.watcherNotReady'), 'Codex 감시 프로세스가 준비되지 않았어.'));
  }, WATCHER_READY_MS);
  child.once('message', (message: { type?: string }) => {
    if (message?.type === 'ready') { clearTimeout(timer); readyResolve(); }
  });
  child.once('error', error => { clearTimeout(timer); readyReject(error); });
  child.once('exit', () => {
    clearTimeout(timer);
    readyReject(new WireError(wire('wireEngine.account.cleanup.watcherEarlyExit'), 'Codex 감시 프로세스가 예상 없이 끝났어.'));
  });
  return { child, workId, ready };
}

function createDeferredDone(): {
  done: Promise<CodexOwnedCloseResult>;
  resolve(result: CodexOwnedCloseResult): void;
} {
  let resolve!: (result: CodexOwnedCloseResult) => void;
  const done = new Promise<CodexOwnedCloseResult>(r => { resolve = r; });
  return { done, resolve };
}

function writeHelperLine(child: ChildProcess, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) { resolve(); return; }
    stdin.write(`${line}\n`, error => { if (error) reject(error); else resolve(); });
  });
}

function spawnWindowsHelper(): WatcherHandle & { resolveReady(): void; rejectReady(error: Error): void } {
  assertEngineFree('codex');
  const workId = nextWorkId++;
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  let child: ChildProcess;
  try {
    // Fresh Windows installations use the Restricted execution policy, which blocks running the bundled helper via -File.
    child = spawn(systemPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowsHelperScript(),
    ], {
      env: { ...process.env, LAIR_CODEX_PARENT_PID: String(process.pid) },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  trackEngineProcess('codex', child);
  child.stdin?.on('error', () => { /* The writeHelperLine callback handles write failures and the exit handler determines termination. */ });
  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* Already gone. */ }
    readyReject(new WireError(wire('wireEngine.account.cleanup.helperNotReady'), 'Codex helper가 준비되지 않았어.'));
  }, WATCHER_READY_MS);
  child.once('error', error => { clearTimeout(timer); readyReject(error); });
  child.once('exit', () => {
    clearTimeout(timer);
    readyReject(new WireError(wire('wireEngine.account.cleanup.helperEarlyExit'), 'Codex helper가 예상 없이 끝났어.'));
  });
  return {
    child, workId, ready,
    resolveReady: () => { clearTimeout(timer); readyResolve(); },
    rejectReady: (error: Error) => { clearTimeout(timer); readyReject(error); },
  };
}

function runWindowsHelper(options: CodexOwnedSpawn): CodexOwnedRun {
  const helper = spawnWindowsHelper();
  const { done, resolve: resolveDone } = createDeferredDone();
  const stdoutHandlers = new Set<(chunk: string) => void>();
  const stderrHandlers = new Set<(chunk: string) => void>();
  const closeHandlers = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  const fireCloseHandlers = createCloseHandlerGate(closeHandlers);
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let spawned = false;
  // Codex root process reported by the helper via 'spawned'. Used only to recheck for leftovers after abnormal exit.
  let rootPid: number | undefined;
  let rootStartId: string | undefined;
  let helperAlive = true;
  let helperExitCode: number | null = null;
  let childDoneSettled = false;
  let childDoneReceived = false;
  let childDoneResolve!: () => void;
  const childDone = new Promise<void>(resolve => { childDoneResolve = resolve; });
  let treeGone: CodexTreeGone | undefined;
  let treeGoneMessageOk = false;
  let cleanupError: string | undefined;
  let cleanupI18n: WireText | undefined;
  let drainTimedOut = false;
  let doneSettled = false;
  let cleanupStarted = false;
  let cleanupCapTimer: NodeJS.Timeout | undefined;
  let childClosed = false;
  let closeCode: number | null = null;
  let closeSignal: NodeJS.Signals | null = null;
  let closeRequested = false;
  let spawnSent = false;
  let notStarted = false;
  const settleCap = monoMs() + WATCHER_READY_MS + WINDOWS_CLEANUP_CAP_MS;

  type StdinItem = { kind: 'write'; chunk: string } | { kind: 'end' };
  const stdinQueue: StdinItem[] = [];
  let stdinProcessing = false;
  let stdinEnded = false;
  let stdinBytes = 0;
  let pendingStdinAckBytes = 0;
  let lineBuf = '';
  let stdinAckWait: Promise<void> | undefined;
  let stdinAckResolve: (() => void) | undefined;
  let helperExited = false;
  let helperClosed = false;
  let decoderFinalized = false;

  const markChildDone = () => {
    if (childDoneSettled) return;
    childDoneSettled = true;
    childDoneResolve();
  };

  /** Keep the first error (??=). Store wire text only for built-in reasons. */
  const noteCleanup = (message: string, i18n?: WireText) => {
    if (cleanupError !== undefined) return;
    cleanupError = message;
    cleanupI18n = i18n;
  };

  const noteStdinFailure = (message: string, i18n: WireText) => {
    noteCleanup(message, i18n);
    requestTerminalClose();
  };

  const settlePreSpawnClose = () => {
    treeGone = true;
    childDoneReceived = true;
    markChildDone();
    fireCloseHandlers(null, null);
    void startCleanup();
  };

  const requestTerminalClose = () => {
    if (closeRequested) return;
    closeRequested = true;
    if (spawned) {
      fireCloseHandlers(closeCode, closeSignal);
      void startCleanup();
      return;
    }
    if (spawnSent) {
      void writeHelperLine(helper.child, `@${JSON.stringify({ type: 'close', workId: helper.workId })}`).catch(() => {
        noteCleanup('Codex helper에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.helperCloseSend'));
      });
      void startCleanup();
      return;
    }
    abortHelperBeforeSpawn();
    settlePreSpawnClose();
  };

  const waitStdinAck = (): Promise<void> => {
    if (stdinAckWait) return stdinAckWait;
    stdinAckWait = new Promise<void>(resolve => { stdinAckResolve = resolve; });
    return stdinAckWait;
  };

  const releaseStdinAck = (): void => {
    if (stdinAckResolve) {
      stdinAckResolve();
      stdinAckResolve = undefined;
      stdinAckWait = undefined;
    }
  };

  const finalizeDecoders = (): void => {
    if (decoderFinalized) return;
    decoderFinalized = true;
    const tailOut = stdoutDecoder.end();
    const tailErr = stderrDecoder.end();
    if (tailOut) { for (const handler of stdoutHandlers) handler(tailOut); }
    if (tailErr) { for (const handler of stderrHandlers) handler(tailErr); }
    if (lineBuf.length > 0) onHelperLine(lineBuf.replace(/\r$/, ''));
    lineBuf = '';
  };

  const processStdinQueue = async (): Promise<void> => {
    if (stdinProcessing) return;
    stdinProcessing = true;
    const writeDeadline = monoMs() + WINDOWS_STDIN_WRITE_READY_MS;
    try {
      while (stdinQueue.length > 0) {
        const item = stdinQueue[0];
        if (item.kind === 'end') {
          if (!stdinEnded) stdinEnded = true;
          if (!spawned) {
            if (monoMs() >= writeDeadline) {
              stdinQueue.shift();
              noteStdinFailure('Codex helper가 준비되지 않았어.', wire('wireEngine.account.cleanup.helperNotReady'));
              return;
            }
            break;
          }
          if (!helperAlive) {
            stdinQueue.shift();
            continue;
          }
          try {
            await writeHelperLine(helper.child, 'N');
            stdinQueue.shift();
          } catch {
            noteStdinFailure('Codex 입력 전달에 실패했어.', wire('wireEngine.account.cleanup.stdinFailed'));
            return;
          }
          continue;
        }
        if (stdinEnded) {
          stdinQueue.shift();
          continue;
        }
        const chunkBytes = Buffer.byteLength(item.chunk, 'utf8');
        if (stdinBytes + chunkBytes > STDIN_BYTE_LIMIT) {
          stdinQueue.shift();
          noteStdinFailure('Codex 입력이 너무 커서 전달하지 않았어.', wire('wireEngine.account.cleanup.stdinTooLarge'));
          return;
        }
        if (!spawned) {
          if (monoMs() >= writeDeadline) {
            stdinQueue.shift();
            noteStdinFailure('Codex helper가 준비되지 않았어.', wire('wireEngine.account.cleanup.helperNotReady'));
            return;
          }
          break;
        }
        if (!helperAlive) break;
        try {
          const data = Buffer.from(item.chunk, 'utf8').toString('base64');
          pendingStdinAckBytes = chunkBytes;
          const ackPromise = waitStdinAck();
          await writeHelperLine(helper.child, `I\t${data}`);
          stdinBytes += chunkBytes;
          await ackPromise;
          stdinQueue.shift();
        } catch {
          noteStdinFailure('Codex 입력 전달에 실패했어.', wire('wireEngine.account.cleanup.stdinFailed'));
          return;
        }
      }
    } finally {
      stdinProcessing = false;
    }
  };

  const resultValue = (): CodexOwnedCloseResult => {
    const ok = childDoneReceived && !drainTimedOut;
    if (!ok) {
      if (childDoneReceived && drainTimedOut) noteCleanup('Codex 출력 배출을 끝내지 못했어.', wire('wireEngine.account.cleanup.drainIncomplete'));
      else noteCleanup('Codex 출력 배출을 확인하지 못했어.', wire('wireEngine.account.cleanup.drainUnconfirmed'));
    }
    return {
      childDone: ok,
      treeGone: treeGone ?? 'unknown',
      ...(cleanupError ? { cleanupError, ...(cleanupI18n ? { cleanupI18n } : {}) } : {}),
      ...(notStarted ? { notStarted: true as const } : {}),
    };
  };

  const finalizeTreeGone = (): void => {
    if (treeGone !== undefined) return;
    if (treeGoneMessageOk) {
      treeGone = helperExitCode === 0 ? true : 'unknown';
      if (treeGone === 'unknown') noteCleanup('Codex 프로세스 트리가 끝났는지 확인하지 못했어.', wire('wireEngine.account.cleanup.treeUnconfirmed'));
      return;
    }
    treeGone = 'unknown';
    noteCleanup('Codex 프로세스 트리가 끝났는지 확인하지 못했어.', wire('wireEngine.account.cleanup.treeUnconfirmed'));
  };

  const settleDone = (result: CodexOwnedCloseResult) => {
    if (doneSettled) return;
    doneSettled = true;
    if (cleanupCapTimer) {
      clearTimeout(cleanupCapTimer);
      cleanupCapTimer = undefined;
    }
    resolveDone(result);
  };

  const finishDone = (): CodexOwnedCloseResult => {
    if (drainTimedOut) noteCleanup('Codex 출력 배출을 끝내지 못했어.', wire('wireEngine.account.cleanup.drainIncomplete'));
    finalizeTreeGone();
    return resultValue();
  };

  const capTimeoutResult = (): CodexOwnedCloseResult => {
    try { helper.child.kill(); } catch { /* Check on close. */ }
    fireCloseHandlers(closeCode, closeSignal);
    if (!childDoneReceived) noteCleanup('Codex 정리가 시간 안에 끝나지 않았어.', wire('wireEngine.account.cleanup.cleanupTimeout'));
    if (!childDoneSettled) markChildDone();
    if (!decoderFinalized) finalizeDecoders();
    helperClosed = true;
    if (notStarted || (!spawnSent && closeRequested)) return resultValue();
    treeGone = 'unknown';
    noteCleanup('Codex 정리가 시간 안에 끝나지 않았어.', wire('wireEngine.account.cleanup.cleanupTimeout'));
    return resultValue();
  };

  const trySettleCleanup = (): void => {
    if (doneSettled || !cleanupStarted) return;
    if (helperExited && helperClosed && treeGone === undefined) finalizeTreeGone();
    if (!helperExited || !helperClosed || !childDoneSettled || treeGone === undefined) return;
    settleDone(finishDone());
  };

  const runCleanup = async (): Promise<void> => {
    if (spawned || stdinEnded) {
      await helper.ready.catch(() => undefined);
      if (helperAlive) {
        try {
          await writeHelperLine(helper.child, `@${JSON.stringify({ type: 'close', workId: helper.workId })}`);
        } catch {
          noteCleanup('Codex helper에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.helperCloseSend'));
        }
      }
    }
    trySettleCleanup();
  };

  const startCleanup = (): void => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    cleanupCapTimer = setTimeout(() => {
      if (!doneSettled) settleDone(capTimeoutResult());
    }, WINDOWS_CLEANUP_CAP_MS);
    void runCleanup();
  };

  const abortHelperBeforeSpawn = () => {
    if (spawned) return;
    try { helper.child.kill(); } catch { /* Already gone. */ }
    helperAlive = false;
  };

  const handleControl = (message: Record<string, unknown>) => {
    if (message.type === 'ready') {
      helper.resolveReady();
      return;
    }
    if (message.type === 'setup-failed') {
      helper.rejectReady(typeof message.message === 'string'
        ? new Error(message.message)
        : new WireError(wire('wireEngine.account.cleanup.helperSetupFailed'), 'Codex helper 준비에 실패했어.'));
      return;
    }
    const workId = message.workId;
    if (workId !== helper.workId) return;
    switch (message.type) {
      case 'spawned':
        if (closeRequested || monoMs() >= settleCap) break;
        spawned = true;
        rootPid = typeof message.pid === 'number' ? message.pid : undefined;
        rootStartId = typeof message.startId === 'string' ? message.startId : undefined;
        void processStdinQueue();
        break;
      case 'stdin-ack':
        if (pendingStdinAckBytes > 0) {
          stdinBytes = Math.max(0, stdinBytes - pendingStdinAckBytes);
          pendingStdinAckBytes = 0;
        }
        releaseStdinAck();
        void processStdinQueue();
        break;
      case 'spawn-failed':
        if (typeof message.message === 'string') noteCleanup(message.message);
        else noteCleanup('Codex 연결을 열지 못했어.', wire('wireEngine.account.cleanup.openFailed'));
        treeGone = true;
        notStarted = true;
        fireCloseHandlers(null, null);
        childDoneReceived = true;
        markChildDone();
        abortHelperBeforeSpawn();
        void startCleanup();
        trySettleCleanup();
        break;
      case 'child-close':
        childClosed = true;
        closeCode = typeof message.code === 'number' || message.code === null ? message.code as number | null : null;
        closeSignal = typeof message.signal === 'string' ? message.signal as NodeJS.Signals : null;
        fireCloseHandlers(closeCode, closeSignal);
        void startCleanup();
        break;
      case 'child-done':
        childDoneReceived = true;
        if (message.drain === 'timeout') drainTimedOut = true;
        markChildDone();
        trySettleCleanup();
        break;
      case 'tree-gone':
        treeGoneMessageOk = message.ok === true;
        if (message.ok !== true) {
          noteCleanup('Codex 프로세스 트리 정리를 확인하지 못했어.', wire('wireEngine.account.cleanup.treeCleanupUnconfirmed'));
        }
        trySettleCleanup();
        break;
      case 'error':
        if (typeof message.message === 'string') noteCleanup(message.message);
        else noteCleanup('Codex helper 오류', wire('wireEngine.account.cleanup.helperError'));
        fireCloseHandlers(closeCode, closeSignal);
        break;
    }
  };

  const onHelperLine = (line: string) => {
    if (line.length === 0) return;
    if (line[0] === '@') {
      try { handleControl(JSON.parse(line.slice(1)) as Record<string, unknown>); }
      catch { noteCleanup('Codex helper 메시지를 읽지 못했어.', wire('wireEngine.account.cleanup.helperMessageUnreadable')); }
      return;
    }
    const tab = line.indexOf('\t');
    if (tab < 0) return;
    const tag = line.slice(0, tab);
    const b64 = line.slice(tab + 1);
    let bytes: Buffer;
    try { bytes = Buffer.from(b64, 'base64'); }
    catch { return; }
    if (tag === 'O') {
      const chunk = stdoutDecoder.write(bytes);
      if (chunk) { for (const handler of stdoutHandlers) handler(chunk); }
      void writeHelperLine(helper.child, `@${JSON.stringify({ type: 'out-ack', workId: helper.workId, stream: 'O' })}`).catch(() => undefined);
      return;
    }
    if (tag === 'E') {
      const chunk = stderrDecoder.write(bytes);
      if (chunk) { for (const handler of stderrHandlers) handler(chunk); }
      void writeHelperLine(helper.child, `@${JSON.stringify({ type: 'out-ack', workId: helper.workId, stream: 'E' })}`).catch(() => undefined);
    }
  };

  const pumpHelperLines = (chunk: string) => {
    lineBuf += chunk;
    let idx: number;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).replace(/\r$/, '');
      lineBuf = lineBuf.slice(idx + 1);
      onHelperLine(line);
    }
  };

  const onHelperStdoutDrained = (): void => {
    if (!decoderFinalized) finalizeDecoders();
    helperClosed = true;
    trySettleCleanup();
  };

  helper.child.stdout?.setEncoding('utf8');
  helper.child.stdout?.on('data', (chunk: string) => { pumpHelperLines(chunk); });
  helper.child.stdout?.on('end', onHelperStdoutDrained);
  helper.child.stdout?.on('close', onHelperStdoutDrained);
  helper.child.stderr?.setEncoding('utf8');
  helper.child.stderr?.on('data', () => undefined);

  helper.child.once('exit', (code) => {
    helperAlive = false;
    helperExited = true;
    helperExitCode = code;
    startCleanup();
    trySettleCleanup();
  });

  void helper.ready.then(() => {
    if (closeRequested) return;
    spawnSent = true;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined) env[key] = value;
    }
    void writeHelperLine(helper.child, `@${JSON.stringify({
      type: 'spawn',
      workId: helper.workId,
      command: options.command,
      args: [...options.args],
      cwd: options.cwd,
      env,
    })}`).then(() => {
      if (closeRequested && !spawned && helperAlive) {
        void writeHelperLine(helper.child, `@${JSON.stringify({ type: 'close', workId: helper.workId })}`).catch(() => {
          noteCleanup('Codex helper에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.helperCloseSend'));
        });
      }
    }).catch(() => {
      const text = wire('wireEngine.account.cleanup.stdinFailed');
      noteCleanup(wireKo(text), text);
    });
  }).catch(error => {
    // If cancellation already cleaned up, rejection during helper shutdown is not a failure.
    if (!spawnSent && closeRequested) return;
    cleanupError = error instanceof Error ? error.message : String(error);
    cleanupI18n = error instanceof WireError ? error.i18n : undefined;
    if (spawnSent) treeGone = 'unknown';
    else {
      // The Codex request was never sent, so no processes remain. Do not lock the account for uncertain cleanup.
      notStarted = true;
      treeGone = true;
      childDoneReceived = true;
    }
    closeRequested = true;
    fireCloseHandlers(null, null);
    markChildDone();
    abortHelperBeforeSpawn();
    void startCleanup();
    trySettleCleanup();
  });

  const close = (): Promise<CodexOwnedCloseResult> => {
    requestTerminalClose();
    return done;
  };

  return {
    write(chunk) {
      if (stdinEnded) return;
      stdinQueue.push({ kind: 'write', chunk });
      void processStdinQueue();
    },
    endStdin() {
      stdinQueue.push({ kind: 'end' });
      void processStdinQueue();
    },
    onStdout(handler) { stdoutHandlers.add(handler); },
    onStderr(handler) { stderrHandlers.add(handler); },
    onChildClose(handler) { closeHandlers.add(handler); },
    close,
    done,
    childDone,
    async leftover() {
      // Codex runs in a nested Job created by the helper with KILL_ON_JOB_CLOSE and no breakaway. Only the helper holds its handle.
      // The kernel terminates Job members when the helper exits. If the helper has exited and the root is gone, assume no descendants remain. Do not enumerate them by parent PID.
      // Without a start time to verify process identity, omit the PID and report that verification was impossible.
      if (rootPid === undefined || rootStartId === undefined) return { gone: false };
      if (!helperExited) return { gone: false, pid: rootPid };
      const state = await sameProcess(rootPid, rootStartId);
      if (state === 'gone' || state === 'other') return { gone: true };
      return state === 'same' ? { gone: false, pid: rootPid } : { gone: false };
    },
  };
}

function runPosixOwned(options: CodexOwnedSpawn): CodexOwnedRun {
  const watcher = spawnWatcher();
  const { done, resolve: resolveDone } = createDeferredDone();
  const stdoutHandlers = new Set<(chunk: string) => void>();
  const stderrHandlers = new Set<(chunk: string) => void>();
  const closeHandlers = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  const fireCloseHandlers = createCloseHandlerGate(closeHandlers);
  let spawned = false;
  let pgid: number | undefined;
  let watcherAlive = true;
  let watcherExitCode: number | null = null;
  let childDoneSettled = false;
  let childDoneReceived = false;
  let childDoneResolve!: () => void;
  const childDone = new Promise<void>(resolve => { childDoneResolve = resolve; });
  let treeGone: CodexTreeGone | undefined;
  let treeGoneMessageOk = false;
  let cleanupError: string | undefined;
  let cleanupI18n: WireText | undefined;
  let drainTimedOut = false;
  let doneSettled = false;
  let childClosed = false;
  let closeCode: number | null = null;
  let closeSignal: NodeJS.Signals | null = null;
  let closeRequested = false;
  let spawnSent = false;
  let notStarted = false;
  const settleCap = monoMs() + WATCHER_READY_MS + SETTLE_CAP_MS;

  type StdinItem = { kind: 'write'; chunk: string } | { kind: 'end' };
  const stdinQueue: StdinItem[] = [];
  let stdinProcessing = false;
  let stdinEnded = false;
  let stdinBytes = 0;

  const markChildDone = () => {
    if (childDoneSettled) return;
    childDoneSettled = true;
    childDoneResolve();
  };

  /** Keep the first error (??=). Store wire text only for built-in reasons. */
  const noteCleanup = (message: string, i18n?: WireText) => {
    if (cleanupError !== undefined) return;
    cleanupError = message;
    cleanupI18n = i18n;
  };

  const noteStdinFailure = (message: string, i18n: WireText) => {
    noteCleanup(message, i18n);
    requestTerminalClose();
  };

  const settlePreSpawnClose = () => {
    treeGone = true;
    childDoneReceived = true;
    markChildDone();
    fireCloseHandlers(null, null);
    void startCleanup();
  };

  const requestTerminalClose = () => {
    if (closeRequested) return;
    closeRequested = true;
    if (spawned) {
      fireCloseHandlers(closeCode, closeSignal);
      void startCleanup();
      return;
    }
    if (spawnSent) {
      void sendIpc(watcher.child, { type: 'close', workId: watcher.workId }).catch(() => {
        noteCleanup('Codex 감시 프로세스에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.watcherCloseSend'));
      });
      void startCleanup();
      return;
    }
    abortWatcherBeforeSpawn();
    settlePreSpawnClose();
  };

  const processStdinQueue = async (): Promise<void> => {
    if (stdinProcessing) return;
    stdinProcessing = true;
    try {
      while (stdinQueue.length > 0) {
        const item = stdinQueue[0];
        if (item.kind === 'end') {
          stdinQueue.shift();
          stdinEnded = true;
          if (!spawned || !watcherAlive || !watcher.child.connected) continue;
          try {
            await sendIpc(watcher.child, { type: 'stdin-end', workId: watcher.workId });
          } catch {
            noteStdinFailure('Codex 입력 전달에 실패했어.', wire('wireEngine.account.cleanup.stdinFailed'));
            return;
          }
          continue;
        }
        if (stdinEnded) {
          stdinQueue.shift();
          continue;
        }
        if (stdinBytes + item.chunk.length > STDIN_BYTE_LIMIT) {
          stdinQueue.shift();
          noteStdinFailure('Codex 입력이 너무 커서 전달하지 않았어.', wire('wireEngine.account.cleanup.stdinTooLarge'));
          return;
        }
        if (!spawned) break;
        if (!watcherAlive || !watcher.child.connected) break;
        stdinBytes += item.chunk.length;
        stdinQueue.shift();
        try {
          await sendIpc(watcher.child, { type: 'stdin', workId: watcher.workId, chunk: item.chunk });
        } catch {
          noteStdinFailure('Codex 입력 전달에 실패했어.', wire('wireEngine.account.cleanup.stdinFailed'));
          return;
        }
      }
    } finally {
      stdinProcessing = false;
    }
  };

  const resultValue = (): CodexOwnedCloseResult => {
    const ok = childDoneReceived && !drainTimedOut;
    if (!ok) {
      if (childDoneReceived && drainTimedOut) noteCleanup('Codex 출력 배출을 끝내지 못했어.', wire('wireEngine.account.cleanup.drainIncomplete'));
      else noteCleanup('Codex 출력 배출을 확인하지 못했어.', wire('wireEngine.account.cleanup.drainUnconfirmed'));
    }
    return {
      childDone: ok,
      treeGone: treeGone ?? 'unknown',
      ...(cleanupError ? { cleanupError, ...(cleanupI18n ? { cleanupI18n } : {}) } : {}),
      ...(notStarted ? { notStarted: true as const } : {}),
    };
  };

  const observePgidAfterWatcher = (): CodexTreeGone => {
    if (pgid === undefined) return 'unknown';
    if (!groupAlive(pgid)) return true;
    return 'unknown';
  };

  const finalizeTreeGone = (): void => {
    if (treeGone !== undefined) return;
    if (treeGoneMessageOk && watcherExitCode === 0) {
      treeGone = true;
      return;
    }
    const observed = observePgidAfterWatcher();
    if (observed === true) {
      treeGone = true;
      return;
    }
    treeGone = 'unknown';
    noteCleanup('Codex 프로세스 트리가 끝났는지 확인하지 못했어.', wire('wireEngine.account.cleanup.treeUnconfirmed'));
  };

  const settleDone = (result: CodexOwnedCloseResult) => {
    if (doneSettled) return;
    doneSettled = true;
    resolveDone(result);
  };

  const finishDone = (): CodexOwnedCloseResult => {
    if (drainTimedOut) noteCleanup('Codex 출력 배출을 끝내지 못했어.', wire('wireEngine.account.cleanup.drainIncomplete'));
    finalizeTreeGone();
    return resultValue();
  };

  const runCleanup = async (): Promise<CodexOwnedCloseResult> => {
    const cap = monoMs() + SETTLE_CAP_MS;
    if (spawned || stdinEnded) {
      await watcher.ready.catch(() => undefined);
      if (watcherAlive && watcher.child.connected) {
        try {
          await sendIpc(watcher.child, { type: 'close', workId: watcher.workId });
        } catch {
          noteCleanup('Codex 감시 프로세스에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.watcherCloseSend'));
        }
      }
    }
    while (monoMs() < cap && (treeGone === undefined || !childDoneSettled || watcherAlive)) await delay(50);
    if (monoMs() >= cap) {
      fireCloseHandlers(closeCode, closeSignal);
      if (!childDoneReceived) noteCleanup('Codex 정리가 시간 안에 끝나지 않았어.', wire('wireEngine.account.cleanup.cleanupTimeout'));
    }
    if (treeGone === undefined) finalizeTreeGone();
    if (!childDoneSettled) markChildDone();
    if (!watcherAlive && treeGone === undefined) finalizeTreeGone();
    if (monoMs() >= cap && treeGone === undefined) {
      treeGone = 'unknown';
      noteCleanup('Codex 프로세스 트리가 끝났는지 확인하지 못했어.', wire('wireEngine.account.cleanup.treeUnconfirmed'));
    }
    return finishDone();
  };

  let cleanupPromise: Promise<CodexOwnedCloseResult> | undefined;
  const startCleanup = (): Promise<CodexOwnedCloseResult> => {
    if (!cleanupPromise) {
      cleanupPromise = runCleanup().then(result => {
        settleDone(result);
        return result;
      });
    }
    return cleanupPromise;
  };

  const abortWatcherBeforeSpawn = () => {
    if (spawned) return;
    try { watcher.child.disconnect(); } catch { /* Already disconnected. */ }
    try { watcher.child.kill('SIGKILL'); } catch { /* Already gone. */ }
    watcherAlive = false;
  };

  watcher.child.on('message', (message: Record<string, unknown>) => {
    const workId = message.workId;
    if (workId !== watcher.workId) return;
    switch (message.type) {
      case 'spawned':
        if (closeRequested || monoMs() >= settleCap) break;
        spawned = true;
        pgid = typeof message.pgid === 'number' ? message.pgid : undefined;
        void processStdinQueue();
        break;
      case 'spawn-failed':
        if (typeof message.message === 'string') noteCleanup(message.message);
        else noteCleanup('Codex 연결을 열지 못했어.', wire('wireEngine.account.cleanup.openFailed'));
        treeGone = message.treeGone === true ? true : 'unknown';
        if (treeGone === true) notStarted = true;
        fireCloseHandlers(null, null);
        childDoneReceived = true;
        markChildDone();
        void startCleanup();
        break;
      case 'stdout':
        if (typeof message.chunk === 'string') { for (const handler of stdoutHandlers) handler(message.chunk); }
        break;
      case 'stderr':
        if (typeof message.chunk === 'string') { for (const handler of stderrHandlers) handler(message.chunk); }
        break;
      case 'child-close':
        childClosed = true;
        closeCode = typeof message.code === 'number' || message.code === null ? message.code as number | null : null;
        closeSignal = typeof message.signal === 'string' ? message.signal as NodeJS.Signals : null;
        fireCloseHandlers(closeCode, closeSignal);
        void startCleanup();
        break;
      case 'child-done':
        childDoneReceived = true;
        if (message.drain === 'timeout') drainTimedOut = true;
        markChildDone();
        break;
      case 'tree-gone':
        treeGoneMessageOk = message.ok === true;
        if (message.ok !== true) {
          treeGone = 'unknown';
          noteCleanup('Codex 프로세스 트리 정리를 확인하지 못했어.', wire('wireEngine.account.cleanup.treeCleanupUnconfirmed'));
        }
        break;
      case 'error':
        if (typeof message.message === 'string') noteCleanup(message.message);
        else noteCleanup('Codex 감시 프로세스 오류', wire('wireEngine.account.cleanup.watcherError'));
        fireCloseHandlers(closeCode, closeSignal);
        break;
    }
  });

  watcher.child.once('exit', (code) => {
    watcherAlive = false;
    watcherExitCode = code;
    // For exit before readiness, let the ready rejection handler decide the outcome. Starting cleanup here would commit an unknown result first.
    if (!spawnSent && !closeRequested) return;
    if (!childClosed) fireCloseHandlers(null, null);
    if (!childDoneReceived) noteCleanup('Codex 출력 배출을 확인하지 못했어.', wire('wireEngine.account.cleanup.drainUnconfirmed'));
    markChildDone();
    if (treeGone === undefined) finalizeTreeGone();
    void startCleanup();
  });

  watcher.child.once('disconnect', () => {
    watcherAlive = false;
    if (!spawnSent && !closeRequested) return;
    if (!childClosed) fireCloseHandlers(null, null);
    if (!childDoneReceived) noteCleanup('Codex 출력 배출을 확인하지 못했어.', wire('wireEngine.account.cleanup.drainUnconfirmed'));
    markChildDone();
    void startCleanup();
  });

  void watcher.ready.then(() => {
    if (closeRequested) return;
    spawnSent = true;
    void sendIpc(watcher.child, {
      type: 'spawn',
      workId: watcher.workId,
      command: options.command,
      args: [...options.args],
      cwd: options.cwd,
      env: options.env,
    }).then(() => {
      if (closeRequested && !spawned && watcherAlive && watcher.child.connected) {
        void sendIpc(watcher.child, { type: 'close', workId: watcher.workId }).catch(() => {
          noteCleanup('Codex 감시 프로세스에 종료를 보내지 못했어.', wire('wireEngine.account.cleanup.watcherCloseSend'));
        });
      }
    });
  }).catch(error => {
    // If cancellation already cleaned up, rejection during watcher shutdown is not a failure.
    if (!spawnSent && closeRequested) return;
    cleanupError = error instanceof Error ? error.message : String(error);
    cleanupI18n = error instanceof WireError ? error.i18n : undefined;
    if (spawnSent) treeGone = 'unknown';
    else {
      // The Codex request was never sent, so no processes remain. Do not lock the account for uncertain cleanup.
      notStarted = true;
      treeGone = true;
      childDoneReceived = true;
    }
    closeRequested = true;
    fireCloseHandlers(null, null);
    markChildDone();
    abortWatcherBeforeSpawn();
    void startCleanup();
  });

  const close = (): Promise<CodexOwnedCloseResult> => {
    requestTerminalClose();
    return startCleanup();
  };

  return {
    write(chunk) {
      if (stdinEnded) return;
      stdinQueue.push({ kind: 'write', chunk });
      void processStdinQueue();
    },
    endStdin() {
      stdinQueue.push({ kind: 'end' });
      void processStdinQueue();
    },
    onStdout(handler) { stdoutHandlers.add(handler); },
    onStderr(handler) { stderrHandlers.add(handler); },
    onChildClose(handler) { closeHandlers.add(handler); },
    close,
    done,
    childDone,
    async leftover() {
      // Verification is impossible without a PGID if the watcher died before spawned. Group IDs cannot be reused while members remain.
      // Reuse can only cause a false positive, keeping the block in place (see sameProcess in process-tree.ts).
      if (pgid === undefined) return { gone: false };
      if (!groupAlive(pgid)) return { gone: true };
      // The group ID is the exited watcher's PID. Report a surviving member's PID, or report unverifiable status without a PID if unreadable.
      const group = pgid;
      const member = await new Promise<number | undefined>(resolve => {
        execFile('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL' }, (error, stdout) => {
          if (error) { resolve(undefined); return; }
          const pids = stdout.split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(([pid, owner]) => owner === group && pid > 0).map(([pid]) => pid);
          resolve(pids.length ? Math.min(...pids) : undefined);
        });
      });
      return member === undefined ? { gone: false } : { gone: false, pid: member };
    },
  };
}

/** Run Codex for an additional account via a PowerShell helper on Windows or a watcher on POSIX. */
export function spawnCodexOwned(options: CodexOwnedSpawn): CodexOwnedRun {
  if (!posixEnabled) return runWindowsHelper(options);
  return runPosixOwned(options);
}

export function codexOwnedRunnerPosix(): boolean {
  return posixEnabled;
}
