import type { ComputerHalt } from '../shared/computer-use';

export const limitMessage = 'time limit reached: 60 s of work, or 10 minutes of waiting. Go on from here: what say() returned until now is above, and the variables of the program are still there. For something slow use wait(q, ms) or gone(q, ms), and look at something long in several programs of less than a minute';
export const ABORT = 0;
export const RESPONSE = 1;
export const RAN = 2;
export const DEADLINE = 3;
/** Set once an input went out unconfirmed: it must also reach a result the program can no longer give. */
export const UNSURE = 4;
export type Emit = (event: { ev: string; [field: string]: unknown }) => void;

export function num(value: unknown, fallback: number) {
  return typeof value === 'number' && Math.abs(value) < 1e9 ? value : fallback;
}

export function short(text: string, limit: number) {
  const line = text.replaceAll('\n', '⏎');
  if (line.length <= limit) return line;
  const chars = Array.from(line);
  return chars.length <= limit ? line : chars.slice(0, limit).join('') + '…';
}

/** Cuts a program for good: nothing in it may act after this, also not from catch or finally. */
export class Halt extends Error {
  readonly kind: ComputerHalt;
  constructor(kind: ComputerHalt, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class Clock {
  readonly flags: Int32Array;
  readonly emit: Emit;
  private startTime = 0;
  private deadline = Infinity;
  private spare = 0;
  private waiting?: number;
  private beat = 0;
  private offset: number;
  inspect = () => {};

  constructor(flags: Int32Array, emit: Emit, now: number) {
    this.flags = flags;
    this.emit = emit;
    this.offset = now - performance.now();
  }

  now = () => performance.now() + this.offset;

  finish() {
    this.deadline = Infinity;
    this.waiting = undefined;
  }

  start() {
    this.waiting = undefined;
    this.startTime = this.beat = this.now();
    this.deadline = this.startTime + 60000;
    this.spare = 600000;
    this.publish();
  }

  private publish() {
    const allowance = this.waiting === undefined ? 0 : this.spare;
    Atomics.store(this.flags, DEADLINE, Math.ceil(this.deadline + allowance - this.startTime));
  }

  get stopped() {
    return Atomics.load(this.flags, ABORT) !== 0;
  }

  check() {
    if (this.stopped) throw Error('stopped');
    const now = this.now();
    const idle = this.waiting === undefined ? 0 : Math.min(this.spare, now - this.waiting);
    if (now > this.deadline + idle) throw new Halt('limit', limitMessage);
    if (this.waiting !== undefined && now - this.beat >= 5000) {
      this.beat = now;
      this.emit({ ev: 'waiting' });
    }
    this.inspect();
  }

  pause(ms: number) {
    const end = this.now() + ms;
    while (this.now() < end) {
      this.check();
      Atomics.wait(this.flags, ABORT, 0, Math.max(0, Math.min(20, end - this.now())));
    }
  }

  patient<T>(fn: () => T): T {
    if (this.waiting !== undefined) return fn();
    this.waiting = this.now();
    this.publish();
    try {
      return fn();
    } finally {
      const idle = Math.min(this.spare, this.now() - this.waiting);
      this.deadline += idle;
      this.spare -= idle;
      this.waiting = undefined;
      this.publish();
    }
  }

  // A minute at most: the call then comes back and says why, and the model decides whether to go on waiting.
  user(why: string, ready: () => boolean) {
    const end = this.now() + Math.min(60000, this.spare - (this.waiting === undefined ? 0 : this.now() - this.waiting));
    this.patient(() => {
      this.beat = this.now() - 5000;
      while (!ready()) {
        if (this.now() > end) throw new Halt('user', why + ', so nothing more was done for now; call again to go on');
        this.pause(100);
      }
    });
  }

  until(ms: number, condition: () => boolean, gap = 12) {
    const end = this.now() + ms;
    while (!condition()) {
      if (this.now() >= end) return false;
      this.pause(gap);
    }
    return true;
  }
}
