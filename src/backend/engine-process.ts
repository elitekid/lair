// The part of ChildProcess used by the stdio engines. Signals still go to the recorded PID or group.
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { constants as os } from 'node:os';
import { Readable, Writable } from 'node:stream';
import { checkpoints } from './checkpoint-native';
import { toolCall, type Stop, type ToolCall } from './github-native';

interface EngineState { readonly __engineStdio: never }
interface EngineStep { kind: 0 | 1 | 2 | 3 | 4; data: Uint8Array; lost: boolean }
interface EngineExit { known: boolean; code: number; err: Uint8Array }
interface EngineNative {
  PruvCancel: new () => Stop;
  esNew(): EngineState;
  esStart(state: EngineState, call: ToolCall, args: string[], stdin: boolean, stderrCap: number): number;
  esPid(state: EngineState): number;
  esSend(state: EngineState, data: Uint8Array): number;
  esCloseStdin(state: EngineState): void;
  esNext(state: EngineState, flag: Stop): Promise<EngineStep>;
  esEnd(state: EngineState, ms: number): Promise<EngineExit>;
}

type ExitArgs = [code: number | null, signal: NodeJS.Signals | null];
type EngineEvents = { error: [Error]; exit: ExitArgs; close: ExitArgs };

// Both implementations support these notifications. Helpers never use the emitter returned by once/off.
export interface EngineHandle extends Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'> {
  once(event: keyof EngineEvents, listener: () => void): void;
  off(event: keyof EngineEvents, listener: () => void): void;
}
export type EngineRootProcess = Pick<EngineHandle, 'pid' | 'once'>;

/** The OS limit on the command line that these arguments certainly exceed, if any. */
function tooLong(file: string, args: string[], env: NodeJS.ProcessEnv): 'E2BIG' | 'ENAMETOOLONG' | undefined {
  if (process.platform === 'win32') return [file, ...args].join(' ').length >= 32_767 ? 'ENAMETOOLONG' : undefined;
  const sizes = [file, ...args, ...Object.entries(env).flatMap(([name, value]) => value === undefined ? [] : [`${name}=${value}`])]
    .map(text => Buffer.byteLength(text) + 1);
  // Linux limits each string, macOS their total.
  const over = process.platform === 'linux' ? sizes.some(size => size > 131_072) : sizes.reduce((sum, size) => sum + size, 0) > 1_048_576;
  return over ? 'E2BIG' : undefined;
}

// Pruv reports only that a start failed, not the OS error. Recover Node's code where the cause can still be seen.
function spawnError(file: string, cwd: string, status: number): NodeJS.ErrnoException {
  let code = 'EUNKNOWN';
  if (status === 3 || !existsSync(cwd)) code = 'ENOENT';
  else {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isDirectory()) code = 'EACCES';
    } catch (error) { code = (error as NodeJS.ErrnoException).code ?? code; }
  }
  return Object.assign(new Error(`spawn ${file} ${code}`), { code });
}

function endOutput(stream: Readable): Promise<void> {
  if (stream.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    stream.once('close', resolve);
    stream.push(null);
    if (stream.readableFlowing === null) stream.resume();
  });
}

export class EngineProcess extends EventEmitter<EngineEvents> {
  readonly pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new Readable({ read() {} });
  readonly stderr = new Readable({ read() {} });
  readonly stdin = new Writable({
    autoDestroy: false,
    write: (chunk: Buffer, _encoding, done) => this.input(chunk, done),
    final: done => this.input(undefined, done),
  });

  private readonly api = checkpoints() as unknown as EngineNative;
  private readonly state = this.api.esNew();
  private reading?: Stop;
  private waiting?: () => void;
  private cancels = 0;
  private ending = false;

  constructor(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: boolean, killAfterMs: number) {
    super();
    const status = this.api.esStart(this.state, toolCall(file, cwd, env), args, stdin, 262144);
    if (status === 1) throw new TypeError('Invalid engine process arguments');
    if (!stdin) this.stdin.end();
    if (status) {
      const limit = status === 2 ? tooLong(file, args, env) : undefined;
      // Node throws this one from spawn() instead of emitting 'error'.
      if (limit) throw Object.assign(new Error(`spawn ${limit}`), { code: limit });
      const error = spawnError(file, cwd, status);
      process.nextTick(() => {
        // Node reports a failed start as a negative errno exit code, so callers do not take the engine for running.
        this.exitCode = -(os.errno[error.code as keyof typeof os.errno] ?? 1);
        this.emit('error', error);
        this.finish();
      });
      return;
    }
    this.pid = this.api.esPid(this.state);
    process.nextTick(() => void this.read(killAfterMs));
  }

  private lost(): void {
    if (!this.stdin.destroyed) this.stdin.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  }

  // Hold one callback while reading. Writable queues all later writes and final in order.
  private input(chunk: Buffer | undefined, done: () => void): void {
    if (this.reading) {
      this.waiting = () => this.input(chunk, done);
      this.cancels++;
      this.reading.cancel();
      return;
    }
    if (this.pid && !this.ending && !this.stdin.destroyed) {
      if (!chunk) this.api.esCloseStdin(this.state);
      else if (this.api.esSend(this.state, chunk) < 0) this.lost();
    }
    done();
  }

  private flush(): void {
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.();
  }

  private async read(killAfterMs: number): Promise<void> {
    let failure: unknown;
    try {
      let flag = new this.api.PruvCancel();
      let used = this.cancels;
      for (;;) {
        // A cancelled flag stays cancelled.
        if (used !== this.cancels) { used = this.cancels; flag = new this.api.PruvCancel(); }
        this.reading = flag;
        const step = await this.api.esNext(this.state, flag);
        this.reading = undefined;
        if (step.lost) this.lost();
        // EOF, a surviving stdout holder and read failure all require immediate reaping.
        if (step.kind >= 2) break;
        this.flush();
        if (step.kind === 0 && !this.stdout.destroyed) this.stdout.push(step.data);
      }
    } catch (error) {
      // A synchronous data listener can throw. Reap the process before reporting the failure.
      failure = error;
    }
    this.ending = true;
    this.reading = undefined;
    let tail: Uint8Array | undefined;
    try {
      const { known, code, err } = await this.api.esEnd(this.state, killAfterMs);
      tail = err;
      if (!known) this.exitCode = -1;
      else if (process.platform === 'win32') this.exitCode = code >>> 0;
      else if (code >= 0) this.exitCode = code;
      else {
        const signal = Object.entries(os.signals).find(([, value]) => value === -code)?.[0];
        if (signal) this.signalCode = signal as NodeJS.Signals;
        else this.exitCode = -1;
      }
    } catch (error) {
      failure ??= error;
      this.exitCode = -1;
    }
    this.finish(tail, failure);
  }

  private finish(tail?: Uint8Array, failure?: unknown): void {
    this.stdin.destroy();
    this.flush();
    if (tail?.length && !this.stderr.destroyed) {
      try { this.stderr.push(tail); } catch (error) { failure ??= error; }
    }
    const ended = Promise.all([endOutput(this.stderr), endOutput(this.stdout)]);
    void ended.then(() => this.emit('close', this.exitCode, this.signalCode));
    if (failure) this.emit('error', failure instanceof Error ? failure : new Error(String(failure)));
    if (this.pid) this.emit('exit', this.exitCode, this.signalCode);
  }
}
