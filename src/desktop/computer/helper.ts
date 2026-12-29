// The computer use helper: one process per use, JSON lines in both directions. macOS runs native/computer-use/helper.swift,
// Windows and Linux run src/computer-use/runner.ts, which speaks the same protocol.
import { spawn } from 'node:child_process';
import { COMPUTER_HELPER_PROTOCOL, type ComputerHalt, type ComputerState } from '../../shared/computer-use';

const READY_MS = 20_000;
/** A program ends itself after 60 seconds of work. While it waits for something slow it sends 'waiting' every 5 seconds, which starts this time again. */
const RUN_MS = 90_000;
/** A program may wait ten minutes for something slow on top of its 60 seconds of work. No answer is awaited longer than this, whatever the helper sends. */
const LONGEST_MS = 12 * 60_000;
/** On an abort the running statement throws at once. */
const ABORT_MS = 1_000;
/** The helper releases held keys and gives apps their settings back before it exits. */
const EXIT_MS = 2_500;

/** acted: the program may have sent input to an app. failed: it ended with an error, or its done() was not taken. */
export interface HelperRun { log: string; see: boolean; acted: boolean; failed?: boolean; halted?: ComputerHalt; done?: string; unfinished?: string }
export interface ComputerHelper {
  ready: Promise<void>;
  /** Settles once the process is gone. It never rejects. */
  exited: Promise<void>;
  run(code: string): Promise<HelperRun>;
  /** readonly moves nothing on the screen. app: the one to read in a helper that has none yet. */
  state(image: 'yes' | 'auto', readonly?: boolean, app?: string): Promise<ComputerState>;
  /** Stop the running program. End the process if it does not answer. */
  abort(): void;
  close(): void;
}

type Event = Record<string, unknown> & { ev: string };

export interface HelperCommand { file: string; args: string[]; env: Record<string, string> }

export function startHelper(command: HelperCommand, onExit: () => void): ComputerHelper {
  // Always work behind the user's windows.
  const child = spawn(command.file, command.args, { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...command.env, CUH_BACK: '1' } });
  const waits = new Map<string, { resolve(event: Event): void; reject(error: Error): void; extend(): void }>();
  let gone = false;
  let closing: NodeJS.Timeout | undefined;
  let aborting: NodeJS.Timeout | undefined;
  let left = (): void => undefined;
  const exit = new Promise<void>(resolve => { left = resolve; });

  const fail = (message: string): void => { for (const wait of [...waits.values()]) wait.reject(new Error(message)); };
  const exited = (message: string): void => {
    if (gone) return;
    gone = true;
    clearTimeout(closing);
    clearTimeout(aborting);
    fail(message);
    left();
    onExit();
  };
  child.once('error', error => exited(error.message));
  child.once('exit', code => exited(`helper exited (${code ?? 'signal'})`));
  child.stdin.on('error', () => undefined);
  const receive = (line: string): void => {
    let event: Event;
    try { event = JSON.parse(line) as Event; } catch { return; }
    if (event.ev === 'fatal') { fail(String(event.m ?? 'fatal')); return; }
    if (event.ev === 'result') clearTimeout(aborting);
    if (event.ev === 'waiting') { waits.get('result')?.extend(); return; }
    waits.get(event.ev)?.resolve(event);
  };
  // Split at \n only. node:readline also splits at U+2028 and U+2029, which text from a window can contain.
  let rest = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0]!;
    rest = lines.pop()!;
    lines.forEach(receive);
  });

  const send = (op: string, extra: Record<string, unknown> = {}): void => { if (!gone) child.stdin.write(`${JSON.stringify({ op, ...extra })}\n`); };
  const wait = (ev: string, ms: number): Promise<Event> => new Promise((resolve, reject) => {
    if (gone) { reject(new Error('helper exited')); return; }
    const until = Date.now() + LONGEST_MS;
    const start = (): NodeJS.Timeout => {
      const left = until - Date.now();
      return setTimeout(() => entry.reject(new Error(left < ms ? `no ${ev} after ${LONGEST_MS / 60_000} minutes` : `no ${ev} in ${ms / 1000} s`)), Math.min(ms, left));
    };
    let timer = start();
    const settle = (): void => { waits.delete(ev); clearTimeout(timer); };
    const entry = { resolve: (event: Event) => { settle(); resolve(event); }, reject: (error: Error) => { settle(); reject(error); }, extend: () => { clearTimeout(timer); timer = start(); } };
    waits.set(ev, entry);
  });
  const kill = (): void => { if (!gone) child.kill('SIGKILL'); };
  const close = (): void => {
    if (gone || closing) return;
    send('abort');
    child.stdin.end();
    closing = setTimeout(kill, EXIT_MS);
  };

  return {
    ready: wait('ready', READY_MS).then(event => {
      if (event.protocol !== COMPUTER_HELPER_PROTOCOL) throw new Error('the computer helper is from another build of Lair');
    }),
    exited: exit,
    async run(code) {
      const result = wait('result', RUN_MS);
      send('start');
      send('feed', { text: `${code}\n` });
      send('end');
      const event = await result;
      return { log: String(event.log ?? ''), see: event.see === true, acted: event.acted !== false, failed: event.failed === true,
        ...(typeof event.halted === 'string' ? { halted: event.halted as ComputerHalt } : {}),
        ...(event.done !== undefined ? { done: String(event.done) } : {}),
        ...(event.unfinished !== undefined ? { unfinished: String(event.unfinished) } : {}) };
    },
    async state(image, readonly, app) {
      const reply = wait('state', READY_MS);
      send('state', { image, ...(readonly ? { readonly } : {}), ...(app ? { app } : {}) });
      const event = await reply;
      const shot = event.image as { type?: unknown; data?: unknown; scale?: unknown } | undefined;
      return { app: String(event.app ?? ''), title: String(event.title ?? ''), size: String(event.size ?? ''), tree: String(event.tree ?? ''),
        ...(typeof shot?.data === 'string' ? { image: { type: String(shot.type), data: shot.data, scale: Number(shot.scale) || 1 } } : {}) };
    },
    abort() {
      send('abort');
      if (waits.has('result')) { clearTimeout(aborting); aborting = setTimeout(close, ABORT_MS); }
    },
    close,
  };
}
