import { rpcReader, type RpcChunks } from '../engine-rpc-native';
import type { EngineHandle } from '../engine-process';
import { spawnEngineProcess } from '../engine-children';
import { stdinGone } from '../engine-command';
import { reapWorkerRun, trackWorkerRun, untrackWorkerRun } from '../worker-run';
import { captureStartId, sameProcess, terminateProcessTree, type StartId, type TerminateResult } from '../process-tree';
import { attachWindowsJob } from '../win-job';
import type { AcpEngineId } from '../../shared/contracts';
import { wire, WireError, wireOf, type WireText } from '../../shared/i18n/wire';
import { PendingCalls } from '../rpc-pending';

/** Time to wait for exit after I/O disconnects. */
const LOST_GRACE_MS = 1000;
/** Time to wait for stderr to close after exit. */
const STDERR_WAIT_MS = 200;

export type RpcObject = Record<string, any>;
export const object = (value: unknown): RpcObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RpcObject : {};
export const abortError = (): Error => Object.assign(new Error('요청을 중지했습니다.'), { name: 'AbortError', i18n: wire('wireEngine.stop.acp') });
export class RpcConnectionError extends Error {
  constructor(message: string, readonly i18n?: WireText) { super(message); }
}
export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

/** Owns only this run's stdio and process group. */
export class AcpRpc {
  readonly child;
  private readonly spawnedPid: number | undefined;
  private readonly startId: Promise<StartId>;
  private trackKey: string | undefined;
  stderr = '';
  onNotification?: (method: string, params: RpcObject) => void;
  onRequest?: (method: string, params: RpcObject) => Promise<unknown>;
  chunks?: RpcChunks;
  private readonly reader;
  resetThought() { this.reader.resetThought(); }
  private failure?: Error;
  private closing?: Promise<TerminateResult | undefined>;
  private pending = new PendingCalls<number>();
  constructor(engine: AcpEngineId, binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, worker = false) {
    this.child = spawnEngineProcess(engine, binary, args, { cwd, env });
    this.spawnedPid = this.child.pid;
    // On Windows, assign the process and descendants to a job object immediately after spawn. Log failures and fall back to taskkill. Other platforms skip this.
    attachWindowsJob(this.child);
    this.startId = captureStartId(this.spawnedPid);
    // On macOS and Linux, track worker descendants even when shell tools launch in separate groups. Stop tracking after close() finishes cleanup.
    if (worker) this.trackKey = trackWorkerRun(engine, this.spawnedPid);
    const fail = (error: Error) => { this.failure ??= error; this.pending.clear(error); };
    this.child.stderr.setEncoding('utf8');
    this.reader = rpcReader(true, 8 * 1024 * 1024, {
      session: () => this.chunks?.session(),
      ignore: () => this.chunks?.ignore() ?? true,
      message: body => this.chunks?.message(body),
      thought: (body, title, trimmed, needsClip) => this.chunks?.thought?.(body, title, trimmed, needsClip),
      raw: value => this.handle(value),
      over: () => { fail(new WireError(wire('wireEngine.acp.lineTooLarge'), '엔진 응답 한 줄이 너무 큽니다.')); void this.close().catch(() => {}); },
      failed: e => { if (!(e instanceof SyntaxError)) { fail(e instanceof Error ? e : new Error(String(e))); void this.close().catch(() => {}); } },
    });
    this.child.stdout.on('data', this.reader.feed);
    this.child.stderr.on('data', (chunk: string) => { this.stderr = Buffer.from(this.stderr + chunk).subarray(-4096).toString('utf8'); });
    const disconnected = (error: Error) => fail(new RpcConnectionError(error.message, wireOf(error)));
    // Save the disconnect error while waiting for exit status and stderr. If exit arrives within LOST_GRACE_MS, settle once with exit diagnostics.
    // Otherwise settle with the original error while the process is alive. Clear the timer on exit or close.
    const lose = (error: Error) => {
      if (this.failure || this.exitSeen) return;
      this.lost ??= error;
      if (this.lostTimer) return;
      this.lostTimer = setTimeout(() => { this.lostTimer = undefined; if (!this.exitSeen && this.lost) disconnected(this.lost); }, LOST_GRACE_MS);
      this.lostTimer.unref();
    };
    this.child.on('error', disconnected);
    this.child.on('exit', (code, signal) => {
      this.exitSeen = true;
      this.clearLostTimer();
      // Start worker descendant cleanup on exit. The result handler gets the same promise from close(). Conversation runs are unaffected.
      // During cleanup, exitSeen prevents close() from settling with a generic closure message while diagnostics are built.
      if (worker) void this.close().catch(() => {});
      // Exit and stderr completion may arrive in either order. Wait for stderr or STDERR_WAIT_MS before composing diagnostics.
      void this.stderrSettled().then(() => {
        disconnected(new WireError(wire('wireEngine.acp.exitedBeforeReply', { exit: String(signal ?? code), stderr: this.stderr }), `엔진이 응답 전에 종료되었습니다(${signal ?? code}). ${this.stderr}`));
      });
    });
    this.child.stdout.on('end', () => lose(new WireError(wire('wireEngine.acp.disconnected'), '엔진 연결이 끊겼습니다.')));
    this.child.stdout.on('close', () => lose(new WireError(wire('wireEngine.acp.connectionClosed'), '엔진 연결이 닫혔습니다.')));
    this.child.stdin.on('error', error => { if (stdinGone(error)) lose(error); else disconnected(error); });
    for (const stream of [this.child.stdout, this.child.stderr]) stream.on('error', disconnected);
    this.loseInput = lose;
  }
  private loseInput?: (error: Error) => void;
  private lost?: Error;
  private lostTimer?: ReturnType<typeof setTimeout>;
  private exitSeen = false;
  private clearLostTimer(): void {
    if (this.lostTimer) clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
  }
  /** Resolve on stderr completion or after STDERR_WAIT_MS. Clear the timer on the first event. */
  private stderrSettled(): Promise<void> {
    const stream = this.child.stderr;
    if (stream.readableEnded || stream.destroyed) return Promise.resolve();
    return new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); stream.off('end', finish); stream.off('close', finish); resolve(); };
      const timer = setTimeout(finish, STDERR_WAIT_MS);
      stream.once('end', finish);
      stream.once('close', finish);
    });
  }
  /** Return true for writes and false for requests discarded pending exit diagnostics. disconnected settles discarded requests. */
  private write(value: unknown): boolean {
    // After exit or stdin loss, silently discard writes so a closure error cannot mask the exit reason.
    if (!this.failure && (this.exitSeen || (this.lost && !this.closing))) return false;
    if (this.failure || this.closing || this.child.stdin.destroyed) throw this.failure ?? new RpcConnectionError('엔진 연결이 닫혔습니다.', wire('wireEngine.acp.connectionClosed'));
    try { this.child.stdin.write(`${JSON.stringify(value)}\n`); } catch (error) {
      if (stdinGone(error) && this.loseInput) { this.loseInput(error as Error); return false; }
      throw error;
    }
    return true;
  }
  /** Throw known failures. On stdin loss, discard writes and wait for rejection with exit diagnostics. Otherwise return immediately. */
  async settleLost(): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.exitSeen || this.lost) await this.request('session/lost', {});
  }
  private handle(message: RpcObject): void {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        void Promise.resolve().then(() => {
          if (!this.onRequest) throw new RpcError(-32601, '지원하지 않는 엔진 요청입니다.');
          return this.onRequest(message.method, object(message.params));
        }).then(result => { try { this.write({ jsonrpc: '2.0', id: message.id, result }); } catch { /* Already exited */ } }, error => {
          try { this.write({ jsonrpc: '2.0', id: message.id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : '엔진 요청 처리에 실패했습니다.' } }); } catch { /* Already exited */ }
        });
      } else this.onNotification?.(message.method, object(message.params));
      return;
    }
    const pending = this.pending.take(message.id); if (!pending) return;
    if (message.error) { const e = object(message.error); pending.reject(new RpcError(e.code, String(e.message ?? '엔진 요청에 실패했습니다.'), e.data)); }
    else pending.resolve(message.result);
  }
  request(method: string, params: unknown, timeoutMs = 30_000, onSent?: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.pending.next();
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.forget(id); reject(new WireError(wire('wireEngine.acp.requestTimeout', { method }), `엔진 요청(${method}) 응답 시간이 초과되었습니다.`)); }, timeoutMs) : undefined;
      this.pending.add(id, { resolve, reject, timer });
      try { if (this.write({ jsonrpc: '2.0', id, method, params })) onSent?.(); }
      catch (e) { this.pending.take(id); reject(e); }
    });
  }
  notify(method: string, params: unknown): void { this.write({ jsonrpc: '2.0', method, params }); }
  /** Close the connection and clean up the owned group once. Reuse the promise for reaped, or undefined if spawning failed. */
  close(): Promise<TerminateResult | undefined> { return this.closing ??= this.cleanup(); }
  private async cleanup(): Promise<TerminateResult | undefined> {
    this.clearLostTimer();
    // Let pending exit diagnostics settle requests before any generic closure message.
    if (!this.exitSeen || this.failure) {
      this.failure ??= new WireError(wire('wireEngine.acp.closedByApp'), '엔진 연결을 닫았습니다.');
      this.pending.clear(this.failure);
    }
    this.child.stdin.end();
    return closeEngineProcess(this.child, this.spawnedPid, this.startId, this.trackKey);
  }
}

type ClosingProcess = Pick<EngineHandle, 'pid' | 'exitCode' | 'signalCode' | 'once'>;

/**
 * Clean up the owned group even if its leader exits first. Like treeReaped, reaped is true if empty, false on leftovers or verification failure, null if unchecked.
 * Without a pid, skip cleanup and return undefined. If the group persists, throw with treeReaped: false.
 */
export async function closeEngineProcess(child: ClosingProcess, spawnedPid = child.pid, startId?: Promise<StartId>, trackKey?: string): Promise<TerminateResult | undefined> {
    const pid = spawnedPid; if (!pid) { if (trackKey) untrackWorkerRun(trackKey); return undefined; }
    // After group cleanup on macOS and Linux, terminate remaining tracked worker processes and their groups, including separately grouped shells and descendants.
    if (trackKey && process.platform !== 'win32') {
      let group: TerminateResult | undefined; let thrown: unknown; let threw = false;
      try { group = await closeEngineGroup(child, pid, startId); } catch (e) { threw = true; thrown = e; }
      let left: number;
      try { left = await reapWorkerRun(trackKey); } catch { untrackWorkerRun(trackKey); left = -1; }
      if (threw) throw thrown;
      // Return false on group failure, survivors or a failed process table lookup (left < 0), regardless of other results.
      if (group?.reaped === false) return { reaped: false };
      if (left < 0) return { reaped: false };
      if (left > 0) return { reaped: false };
      // Descendants can leave the parent chain within 0.5 seconds (see process-tree.ts), so zero survivors means null, never true.
      return { reaped: null };
    }
    return closeEngineGroup(child, pid, startId);
}

async function closeEngineGroup(child: ClosingProcess, pid: number, startId?: Promise<StartId>): Promise<TerminateResult | undefined> {
    if (process.platform === 'win32') {
      // Terminate the engine and shell children via a job object or taskkill /T. Without a job object, descendants cannot be verified after the leader exits.
      const stopped = terminateProcessTree(pid, { startId, owned: () => child.exitCode === null && child.signalCode === null });
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => { const t = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
      return stopped;
    }
    // On macOS and Linux, signal only the same process (matching start time or unreaped child with unknown start time) or a surviving group after leader exit (gone). See sameProcess in process-tree.
    // On Windows, terminateProcessTree handles job objects and start time checks above.
    const recorded = startId ? await startId : null;
    const target = async () => { const looked = await sameProcess(pid, recorded); return looked === 'unknown' && child.exitCode === null && child.signalCode === null ? 'same' : looked; };
    if (!['same', 'gone'].includes(await target())) return { reaped: null };
    // macOS answers EPERM while only unreaped processes are left in the group, so EPERM means the group is still there.
    const send = (signal: NodeJS.Signals | 0) => {
      try { process.kill(-pid, signal); return true; }
      catch (e) { const { code } = e as NodeJS.ErrnoException; if (code === 'ESRCH') return false; if (code === 'EPERM') return true; throw e; }
    };
    const alive = () => send(0);
    if (!alive()) return { reaped: true };
    send('SIGTERM');
    const wait = async (ms: number) => { const until = Date.now() + ms; while (alive() && Date.now() < until) await new Promise(r => setTimeout(r, 50)); };
    await wait(3000);
    if (alive()) { if (!['same', 'gone'].includes(await target())) return { reaped: null }; send('SIGKILL'); await wait(3000); }
    if (alive()) throw Object.assign(new Error('엔진 프로세스 그룹 종료를 확인하지 못했습니다.'), { treeReaped: false });
    return { reaped: true };
}
