// POSIX-only watcher for additional Codex accounts.
// A detached fork makes this watcher the process group leader. Codex joins the group with detached:false.
import { spawn, type ChildProcess } from 'node:child_process';

const KILL_AFTER_MS = 5_000;
const STREAM_END_WAIT_MS = 2_000;
const PS_OBSERVE_MS = 2_000;

interface ParentSpawn {
  type: 'spawn';
  workId: number;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface ParentStdin {
  type: 'stdin';
  workId: number;
  chunk: string;
}

interface ParentStdinEnd {
  type: 'stdin-end';
  workId: number;
}

interface ParentClose {
  type: 'close';
  workId: number;
}

type ParentMessage = ParentSpawn | ParentStdin | ParentStdinEnd | ParentClose;

interface Work {
  child: ChildProcess | undefined;
  childExited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  closing: boolean;
  cleanupPromise?: Promise<void>;
  childCloseSent: boolean;
  childDoneSent: boolean;
  childDoneDrain: 'ok' | 'timeout' | undefined;
  streamsDrained: boolean;
  stdoutDrain: 'ok' | 'timeout' | undefined;
  stderrDrain: 'ok' | 'timeout' | undefined;
  stdinQueue: Array<{ chunk?: string; end?: boolean }>;
  stdinWriting: boolean;
  spawnFailed: boolean;
  killForced: boolean;
}

const works = new Map<number, Work>();
const ownedPgid = process.pid;

function monoMs(): number {
  return performance.now();
}

type IpcMessage = Record<string, string | number | boolean | null | undefined | NodeJS.Signals>;

function send(message: IpcMessage): void {
  if (!process.send) return;
  process.send(message);
}

function sendWhenReady(message: IpcMessage): Promise<void> {
  return new Promise(resolve => {
    if (!process.send) { resolve(); return; }
    process.send(message, undefined, undefined, () => resolve());
  });
}

/** Unref only idle polling. Keep TERM-to-KILL waits referenced so cleanup survives parent IPC loss. */
function delayIdle(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms).unref(); });
}

function delayCleanup(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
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

function signalOwnedGroup(signal: NodeJS.Signals): void {
  try { process.kill(-ownedPgid, signal); } catch { /* Group already gone. */ }
}

/** Inspect ownedPgid with ps without a shell, excluding the watcher and its ps child. */
async function otherGroupMembersAlive(): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const { observePid, stdout } = await runDetachedPs();
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || /^pid/i.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number(parts[0]);
      const pgid = Number(parts[1]);
      if (!Number.isFinite(pid) || !Number.isFinite(pgid)) return 'unknown';
      if (pgid === ownedPgid && pid !== process.pid && pid !== observePid) return 'yes';
    }
    return 'no';
  } catch {
    return 'unknown';
  }
}

function runDetachedPs(): Promise<{ observePid: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ps', ['-eo', 'pid,pgid'], {
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    let settled = false;
    const finishUnknown = () => {
      if (settled) return;
      settled = true;
      reject(new Error('ps unknown'));
    };
    const timer = setTimeout(finishUnknown, PS_OBSERVE_MS);
    child.once('error', () => { clearTimeout(timer); finishUnknown(); });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.once('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const observePid = child.pid;
      if (observePid === undefined || code !== 0) {
        reject(new Error('ps unknown'));
        return;
      }
      resolve({ observePid, stdout });
    });
  });
}

const outboundQueue: Array<{ message: IpcMessage; resolve(): void }> = [];
let outboundSending = false;

async function flushOutbound(): Promise<void> {
  if (outboundSending) return;
  outboundSending = true;
  while (outboundQueue.length > 0) {
    const item = outboundQueue[0];
    await sendWhenReady(item.message);
    item.resolve();
    outboundQueue.shift();
  }
  outboundSending = false;
}

function queueOutbound(message: IpcMessage): Promise<void> {
  return new Promise(resolve => {
    outboundQueue.push({ message, resolve });
    void flushOutbound();
  });
}

async function awaitOutboundDrained(): Promise<void> {
  while (outboundQueue.length > 0 || outboundSending) {
    await flushOutbound();
    if (outboundQueue.length === 0 && !outboundSending) break;
    await delayCleanup(10);
  }
}

function attachStreamBackpressure(stream: NonNullable<ChildProcess['stdout']>, workId: number, channel: 'stdout' | 'stderr'): void {
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    stream.pause();
    void queueOutbound({ type: channel, workId, chunk }).then(() => {
      if (!stream.destroyed && !stream.readableEnded) stream.resume();
    });
  });
}

async function drainStreamsOnce(work: Work): Promise<'ok' | 'timeout'> {
  if (work.streamsDrained) {
    return work.stdoutDrain === 'timeout' || work.stderrDrain === 'timeout' ? 'timeout' : 'ok';
  }
  work.streamsDrained = true;
  const child = work.child;
  if (!child) {
    work.stdoutDrain = 'ok';
    work.stderrDrain = 'ok';
    return 'ok';
  }
  work.stdoutDrain = await streamSettled(child.stdout);
  work.stderrDrain = await streamSettled(child.stderr);
  return work.stdoutDrain === 'timeout' || work.stderrDrain === 'timeout' ? 'timeout' : 'ok';
}

async function emitChildDone(workId: number, work: Work, drain: 'ok' | 'timeout'): Promise<'ok' | 'timeout'> {
  if (work.childDoneSent) return work.childDoneDrain ?? 'ok';
  work.childDoneSent = true;
  work.childDoneDrain = drain;
  await queueOutbound({ type: 'child-done', workId, drain });
  return drain;
}

async function notifyChildExit(workId: number, work: Work): Promise<'ok' | 'timeout'> {
  const waitCap = monoMs() + KILL_AFTER_MS + STREAM_END_WAIT_MS;
  while (!work.childExited && work.child && monoMs() < waitCap) await delayCleanup(50);
  const drain = await drainStreamsOnce(work);
  await awaitOutboundDrained();
  if (work.killForced) return 'timeout';
  if (!work.childCloseSent) {
    work.childCloseSent = true;
    await queueOutbound({ type: 'child-close', workId, code: work.exitCode, signal: work.exitSignal });
  }
  return emitChildDone(workId, work, drain);
}

async function flushStdin(workId: number, work: Work): Promise<void> {
  if (work.stdinWriting) return;
  work.stdinWriting = true;
  while (work.stdinQueue.length > 0) {
    const item = work.stdinQueue[0];
    const stdin = work.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      work.stdinQueue.shift();
      continue;
    }
    if (item.end) {
      work.stdinQueue.shift();
      try { stdin.end(); } catch { /* Check on close. */ }
      continue;
    }
    if (item.chunk !== undefined) {
      const ok = stdin.write(item.chunk);
      if (!ok) {
        await new Promise<void>(resolve => {
          const done = () => { cleanup(); resolve(); };
          const cleanup = () => {
            stdin.removeListener('drain', done);
            stdin.removeListener('error', done);
            stdin.removeListener('close', done);
          };
          stdin.once('drain', done);
          stdin.once('error', done);
          stdin.once('close', done);
        });
      }
      work.stdinQueue.shift();
      continue;
    }
    work.stdinQueue.shift();
  }
  work.stdinWriting = false;
}

function queueStdin(workId: number, work: Work, chunk?: string, end?: boolean): void {
  work.stdinQueue.push(end ? { end: true } : { chunk });
  void flushStdin(workId, work);
}

async function finishCleanup(workId: number, work: Work): Promise<boolean> {
  signalOwnedGroup('SIGTERM');
  const drainPromise = notifyChildExit(workId, work);

  let outcome: 'pending' | 'gone' | 'killed' = 'pending';
  const killTimer = setTimeout(() => {
    if (outcome !== 'pending') return;
    outcome = 'killed';
    work.killForced = true;
    void queueOutbound({ type: 'killing', workId });
    signalOwnedGroup('SIGKILL');
  }, KILL_AFTER_MS);

  while (outcome === 'pending') {
    const members = await otherGroupMembersAlive();
    if (members === 'no') {
      outcome = 'gone';
      clearTimeout(killTimer);
      break;
    }
    await delayCleanup(50);
  }

  if (outcome === 'gone') {
    const drain = await drainPromise;
    return drain === 'ok';
  }
  await delayCleanup(100);
  return false;
}

function beginCleanup(workId: number, work: Work): void {
  if (work.cleanupPromise) return;
  work.closing = true;
  work.cleanupPromise = (async () => {
    const ok = await finishCleanup(workId, work);
    await queueOutbound({ type: 'tree-gone', workId, ok });
    works.delete(workId);
    if (works.size === 0) process.exit(0);
  })();
}

function attachWork(workId: number, work: Work, child: ChildProcess): void {
  work.child = child;
  if (child.stdout) attachStreamBackpressure(child.stdout, workId, 'stdout');
  if (child.stderr) attachStreamBackpressure(child.stderr, workId, 'stderr');
  child.stdin?.on('error', () => undefined);

  child.on('error', error => {
    if (work.spawnFailed || work.childExited) return;
    work.spawnFailed = true;
    works.delete(workId);
    void (async () => {
      await queueOutbound({
        type: 'spawn-failed', workId, treeGone: true,
        message: (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'EACCES'
          ? error.message : 'Codex 연결을 열지 못했어.',
      });
      if (works.size === 0) process.exit(0);
    })();
  });

  child.on('exit', (code, signal) => {
    if (work.childExited) return;
    work.childExited = true;
    work.exitCode = code;
    work.exitSignal = signal;
    beginCleanup(workId, work);
  });
}

async function sendSpawnFailed(workId: number, message: string): Promise<void> {
  works.delete(workId);
  await queueOutbound({ type: 'spawn-failed', workId, treeGone: true, message });
  if (works.size === 0) process.exit(0);
}

function spawnWork(message: ParentSpawn): void {
  const { workId, command, args, cwd, env } = message;
  if (works.has(workId)) {
    void queueOutbound({ type: 'error', workId, message: '같은 작업 번호가 이미 있다.' });
    return;
  }
  const work: Work = {
    child: undefined, childExited: false, exitCode: null, exitSignal: null, closing: false,
    childCloseSent: false, childDoneSent: false, childDoneDrain: undefined,
    streamsDrained: false, stdoutDrain: undefined, stderrDrain: undefined,
    stdinQueue: [], stdinWriting: false, spawnFailed: false, killForced: false,
  };
  works.set(workId, work);
  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd, env, shell: false, detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const messageText = error instanceof Error ? error.message : String(error);
    void sendSpawnFailed(workId, code === 'ENOENT' || code === 'EACCES' ? messageText : 'Codex 연결을 열지 못했어.');
    return;
  }

  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdin || !stdout || !stderr) {
    try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
    void sendSpawnFailed(workId, 'Codex 연결을 열지 못했어.');
    return;
  }

  void queueOutbound({ type: 'spawned', workId, pgid: ownedPgid });
  attachWork(workId, work, child);
  void flushStdin(workId, work);
}

async function closeWork(workId: number, work: Work): Promise<void> {
  if (work.cleanupPromise) return work.cleanupPromise;
  work.closing = true;
  queueStdin(workId, work, undefined, true);
  work.cleanupPromise = (async () => {
    const ok = await finishCleanup(workId, work);
    await queueOutbound({ type: 'tree-gone', workId, ok });
    works.delete(workId);
  })();
  return work.cleanupPromise;
}

function requestClose(workId: number): void {
  const work = works.get(workId);
  if (!work) {
    void queueOutbound({ type: 'tree-gone', workId, ok: true });
    if (works.size === 0) process.exit(0);
    return;
  }
  void closeWork(workId, work).then(() => {
    if (works.size === 0) process.exit(0);
  });
}

async function shutdownAll(): Promise<void> {
  await Promise.all([...works.entries()].map(([workId, work]) => closeWork(workId, work)));
  if (works.size === 0) process.exit(0);
}

function onParentMessage(message: ParentMessage): void {
  switch (message.type) {
    case 'spawn': spawnWork(message); break;
    case 'stdin': {
      const work = works.get(message.workId);
      if (work) queueStdin(message.workId, work, message.chunk);
      break;
    }
    case 'stdin-end': {
      const work = works.get(message.workId);
      if (work) queueStdin(message.workId, work, undefined, true);
      break;
    }
    case 'close': requestClose(message.workId); break;
  }
}

process.on('SIGTERM', () => { void shutdownAll(); });
process.on('message', (message: ParentMessage) => onParentMessage(message));
process.on('disconnect', () => { void shutdownAll(); });
void queueOutbound({ type: 'ready' });
