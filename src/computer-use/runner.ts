import { isMainThread, MessageChannel, parentPort, Worker, workerData } from 'node:worker_threads';
import { COMPUTER_HELPER_PROTOCOL } from '../shared/computer-use';
import { connect, Owner, type Connection } from './channel';
import { interruptScript } from './interrupt';
import { createBridge, createVision } from './native';
import { Program } from './program';
import { ABORT, Clock, DEADLINE, limitMessage, RAN, UNSURE, type Emit } from './time';

interface Command {
  op: string;
  text?: string;
  image?: string;
  readonly?: boolean;
  app?: string;
}

function worker(connection: Connection) {
  const port = parentPort!;
  const emit: Emit = event => port.postMessage(event);
  const device = connect(connection);
  const clock = new Clock(connection.flags, emit, device.clock());
  const { judge, reader } = createVision();
  const program = new Program(device, clock, judge, reader);
  let running = false;
  port.on('message', (cmd: Command) => {
    try {
      switch (cmd.op) {
        case 'start':
          running = true;
          program.start();
          break;
        case 'feed':
          program.feed(cmd.text ?? '');
          break;
        case 'end':
        case 'recover':
          if (running) program.end();
          running = false;
          break;
        case 'state':
          program.state(cmd.image ?? 'auto', cmd.readonly === true, cmd.app);
          break;
      }
    } catch (error) {
      // A reply to a pending release can race the main thread closing the bridge.
      if (!clock.stopped) throw error;
      if (running) program.end();
      running = false;
    }
  });
  const guard = setInterval(() => program.guard(), 20);
  port.once('close', () => clearInterval(guard));
  emit({ ev: 'ready', protocol: COMPUTER_HELPER_PROTOCOL });
}

function main() {
  // The app runs this file with its own executable as Node. Apps that open() starts must not inherit that:
  // an Electron app would run as Node and quit.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const owner = new Owner(createBridge);
  const emit: Emit = event => process.stdout.write(JSON.stringify(event) + '\n');
  let thread: Worker | undefined;
  let flags: Int32Array;
  let active = false;
  let closed = false;
  let ready = false;
  let timer: NodeJS.Timeout | undefined;
  let disconnect: (() => void) | undefined;
  let reason = '';
  let started = 0;
  let ending = false;
  let pending: Command[] = [];

  function detach() {
    const old = thread;
    thread = undefined;
    if (old) void old.terminate();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    disconnect?.();
    process.stdin.destroy();
    if (thread) {
      Atomics.store(flags, ABORT, 1);
      Atomics.notify(flags, ABORT);
    }
    detach();
    owner.close();
  }

  function fatal(error: unknown) {
    if (closed) return;
    emit({ ev: 'fatal', m: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
    close();
  }

  function finish(event: Parameters<Emit>[0]) {
    clearTimeout(timer);
    disconnect?.();
    disconnect = undefined;
    active = false;
    ending = false;
    reason = '';
    emit(event);
    const queue = pending;
    pending = [];
    for (const cmd of queue) receive(cmd);
  }

  function launch() {
    const { port1, port2 } = new MessageChannel();
    flags = new Int32Array(new SharedArrayBuffer(20));
    const connection: Connection = {
      flags, platform: owner.device.platform, port: port2,
    };
    owner.serve(port1, flags);
    const current = thread = new Worker(__filename, {
      workerData: connection, transferList: [port2],
    });
    current.once('exit', code => {
      port1.close();
      if (thread === current) fatal(Error(`worker exited (${code})`));
    });
    current.on('error', error => {
      if (thread === current) fatal(error);
    });
    current.on('message', event => {
      if (current !== thread) return;
      if (event.ev === 'ready') {
        if (!ready) emit(event);
        ready = true;
      } else if (event.ev === 'result') {
        if (reason) {
          delete event.done;
          delete event.unfinished;
          // Why the program cut itself says more than what ended the thread.
          const { halted } = event;
          Object.assign(event, cutBy(reason), halted ? { halted } : {});
          if (!event.log.includes(reason)) event.log += (event.log ? '\n' : '') + 'ERROR Error: ' + reason;
        }
        finish(event);
      } else if (!reason) emit(event);
    });
  }

  /** What an interrupted program's result says about how it ended. */
  const cutBy = (message: string) => ({ failed: true, ...(message === limitMessage ? { halted: 'limit' } : {}) });

  function interrupt(message: string) {
    if (!active || reason) return;
    reason = message;
    clearTimeout(timer);
    Atomics.store(flags, ABORT, 1);
    Atomics.notify(flags, ABORT);
    owner.close();
    if (!ending) {
      ending = true;
      thread!.postMessage({ op: 'end' });
    }
    // A tight JavaScript loop cannot observe the shared cancellation flag.
    timer = setTimeout(() => {
      disconnect = interruptScript(thread!);
      timer = setTimeout(() => {
        detach();
        finish({ ev: 'result', ran: Atomics.load(flags, RAN), log: 'ERROR Error: ' + reason, see: false, ...cutBy(reason),
          ...(Atomics.load(flags, UNSURE) ? { halted: 'uncertain' } : {}) });
      }, 300);
    }, 80);
  }

  function watchdog() {
    const left = started + Atomics.load(flags, DEADLINE) - performance.now();
    if (left > 0) {
      const interval = performance.now() - started < 60000 ? 60000 : 1000;
      timer = setTimeout(watchdog, Math.min(interval, left + 50));
    } else interrupt(limitMessage);
  }

  function receive(cmd: Command) {
    if (closed || !cmd) return;
    if (cmd.op === 'abort') {
      interrupt('stopped');
      return;
    }
    if (ending) {
      if (cmd.op === 'state' || cmd.op === 'start' || pending.length) pending.push(cmd);
      return;
    }
    if (cmd.op === 'start' && !active) {
      if (!thread) launch();
      Atomics.store(flags, ABORT, 0);
      Atomics.store(flags, RAN, 0);
      Atomics.store(flags, UNSURE, 0);
      Atomics.store(flags, DEADLINE, 60000);
      started = performance.now();
      active = true;
      watchdog();
    } else if (cmd.op === 'state') {
      if (!thread) launch();
      Atomics.store(flags, ABORT, 0);
    } else if (!active || (cmd.op !== 'feed' && cmd.op !== 'end')) return;
    if (cmd.op === 'end') ending = true;
    thread!.postMessage(cmd);
  }

  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      let cmd: Command;
      try {
        cmd = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        receive(cmd);
      } catch (error) {
        fatal(error);
      }
    }
  });
  process.stdin.once('end', close);
  process.stdin.once('error', close);
  process.stdout.once('error', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  try {
    launch();
  } catch (error) {
    fatal(error);
  }
}

if (isMainThread) main();
else worker(workerData);
