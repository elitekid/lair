// Enter non-ASCII characters on Linux X11 hosts.
// Use a Node socket to communicate directly with the X server because robotjs X11 unicodeTap truncates code points to char.
// Assign a keysym to an empty keycode row and press it via XTEST FakeInput, as xdotool does.
// Retain rows for the session in X11Text.rows. Busy apps may process keymap notifications after an immediately cleared row
// has been emptied or reassigned, causing dropped or repeated characters. Reuse rows for identical characters.
// When rows run out, reassign the least recently used row only after REUSE_AFTER_MS since its last use.
// Call clear() at session end. This reduces errors but cannot bound application read delays.
// Pure Node module independent of Electron. Serialize operations with one connection per operation and no retries or timers.
// Keep input characters and cookies out of error messages.
import { readFile } from 'node:fs/promises';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

// Provisional maximum number of retained character rows pending Linux measurements.
const MAX_ROWS = 24;
// Provisional delay after last use before row reassignment, allowing busy apps to read the keymap. Tune with Linux measurements.
const REUSE_AFTER_MS = 1000;
// Split row reuse waits into intervals to check cancellation and skip remaining delays.
const CANCEL_POLL_MS = 50;
// Minimum keypress interval. Gaps below about 3 ms dropped subsequent characters in XIM applications using ibus-x11 and xterm.
// A busy host dropped one at 4 ms and passed from 8 ms onward. Allow a provisional margin pending Linux measurements.
const PRESS_GAP_MS = 20;
const REPLY_TIMEOUT_MS = 2000;
const COOKIE_NAME = 'MIT-MAGIC-COOKIE-1';

const pad = (n: number): number => (n + 3) & ~3;

function toKeysym(cp: number): number | null {
  if (cp === 0x0a || cp === 0x0d) return 0xff0d;
  if (cp === 0x09) return 0xff09;
  if (cp < 0x20 || cp === 0x7f) return null;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return (0x01000000 | cp) >>> 0;
}

// Select the first matching MIT-MAGIC-COOKIE-1 cookie from .Xauthority or return null.
async function readCookie(display: string): Promise<Buffer | null> {
  let file: Buffer;
  try { file = await readFile(process.env.XAUTHORITY || join(homedir(), '.Xauthority')); } catch { return null; }
  const host = hostname();
  let pos = 0;
  const field = (): Buffer | null => {
    if (pos + 2 > file.length) return null;
    const len = file.readUInt16BE(pos);
    if (pos + 2 + len > file.length) return null;
    const value = file.subarray(pos + 2, pos + 2 + len);
    pos += 2 + len;
    return value;
  };
  while (pos + 2 <= file.length) {
    const family = file.readUInt16BE(pos);
    pos += 2;
    const address = field(); const number = field(); const name = field(); const data = field();
    if (!address || !number || !name || !data) break;
    if (name.toString('latin1') !== COOKIE_NAME) continue;
    const num = number.toString('latin1');
    if (num !== '' && num !== display) continue;
    if (family === 65535 || (family === 256 && address.toString('latin1') === host)) return Buffer.from(data);
  }
  return null;
}

// Buffer server packets and deliver replies individually to a single waiter.
class Replies {
  private buf = Buffer.alloc(0);
  private ready = false;
  private waiter: { resolve: (b: Buffer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; sequence?: number } | null = null;
  // Remember disconnections or timeouts and immediately reject all subsequent next() calls.
  private closed: Error | null = null;
  // Save X errors arriving without a waiter. Reject the next next() call once and clear the error.
  private pending: Error | null = null;

  constructor(socket: Socket) {
    socket.on('data', chunk => { this.buf = Buffer.concat([this.buf, chunk]); this.pump(); });
    socket.on('error', () => this.close(new Error('X11 connection error')));
    socket.on('close', () => this.close(new Error('X11 connection closed')));
  }

  // Accept only matching replies when sequence is supplied. Connection setup waits without a sequence.
  next(sequence?: number): Promise<Buffer> {
    if (this.closed) return Promise.reject(this.closed);
    if (this.pending) { const error = this.pending; this.pending = null; return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('X11 reply timed out')), REPLY_TIMEOUT_MS);
      this.waiter = { resolve, reject, timer, sequence: sequence === undefined ? undefined : sequence & 0xffff };
    });
  }

  // X error packets leave the connection usable.
  private failRequest(error: Error): void {
    const waiter = this.waiter;
    if (waiter) { clearTimeout(waiter.timer); this.waiter = null; waiter.reject(error); }
    else if (!this.pending) this.pending = error;
  }

  // Remember socket errors, closures and timeouts and reject any pending waiter.
  private close(error: Error): void {
    if (!this.closed) this.closed = error;
    const waiter = this.waiter;
    if (waiter) { clearTimeout(waiter.timer); this.waiter = null; waiter.reject(this.closed); }
  }

  private deliver(packet: Buffer): void {
    const waiter = this.waiter;
    if (!waiter) return;
    if (waiter.sequence !== undefined && packet.readUInt16LE(2) !== waiter.sequence) return;
    clearTimeout(waiter.timer);
    this.waiter = null;
    waiter.resolve(packet);
  }

  private pump(): void {
    for (;;) {
      if (!this.ready) {
        if (this.buf.length < 8) return;
        const total = 8 + 4 * this.buf.readUInt16LE(6);
        if (this.buf.length < total) return;
        const packet = this.buf.subarray(0, total);
        this.buf = this.buf.subarray(total);
        this.ready = true;
        this.deliver(packet);
        continue;
      }
      if (this.buf.length < 32) return;
      const kind = this.buf[0];
      const total = kind === 1 ? 32 + 4 * this.buf.readUInt32LE(4) : 32;
      if (this.buf.length < total) return;
      const packet = this.buf.subarray(0, total);
      this.buf = this.buf.subarray(total);
      if (kind === 0) this.failRequest(new Error('X11 request failed'));
      else if (kind === 1) this.deliver(packet);
    }
  }
}

interface Link {
  socket: Socket;
  send: (request: Buffer, count?: number) => void;
  focus: () => Promise<Buffer>;
  minKey: number;
  maxKey: number;
  xtest: number;
  perKey: number;
  map: Buffer;
}

const remapRequest = (code: number, keysym: number): Buffer => {
  const request = Buffer.alloc(16);
  request[0] = 100; request[1] = 1;
  request.writeUInt16LE(4, 2);
  request[4] = code; request[5] = 2;
  request.writeUInt32LE(keysym, 8);
  request.writeUInt32LE(keysym, 12);
  return request;
};

export class X11Text {
  // Map keysyms to rows in least-recently-used order. Delete and reinsert on access to move a row to the end.
  private rows = new Map<number, { code: number; at: number }>();
  // Serialize type and clear operations.
  private tail: Promise<unknown> = Promise.resolve();
  // Track the last keypress with performance.now to enforce spacing across operations and connections.
  private lastPress = 0;

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job);
    // Handle prior failures to keep the queue running without unhandled rejections. Callers receive their own result via run.
    this.tail = run.catch(() => undefined);
    return run;
  }

  // Connect and prepare setup, authentication, XTEST and the keymap. Close and throw on failure. The caller closes socket on success.
  private async open(): Promise<Link> {
    const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(process.env.DISPLAY ?? '');
    if (!match) throw new Error('DISPLAY is not a local X11 display');
    const cookie = await readCookie(match[1]);

    const socket = connect(`/tmp/.X11-unix/X${match[1]}`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', () => reject(new Error('Could not connect to the X11 socket')));
      });
      const replies = new Replies(socket);
      // Increment sequence for every request except connection setup. count is the number written together.
      let sequence = 0;
      // Errors for requests without replies surface during the next reply wait.
      const send = (request: Buffer, count = 1): void => { sequence += count; socket.write(request); };
      const roundTrip = async (request: Buffer, setupRequest = false): Promise<Buffer> => {
        if (setupRequest) {
          const reply = replies.next();
          socket.write(request);
          return reply;
        }
        sequence += 1;
        const reply = replies.next(sequence);
        socket.write(request);
        return reply;
      };
      const focus = (): Promise<Buffer> => roundTrip(Buffer.from([43, 0, 1, 0]));

      // Connection setup
      const name = cookie ? Buffer.from(COOKIE_NAME, 'latin1') : Buffer.alloc(0);
      const data = cookie ?? Buffer.alloc(0);
      const hello = Buffer.alloc(12 + pad(name.length) + pad(data.length));
      hello[0] = 0x6c;
      hello.writeUInt16LE(11, 2);
      hello.writeUInt16LE(name.length, 6);
      hello.writeUInt16LE(data.length, 8);
      name.copy(hello, 12);
      data.copy(hello, 12 + pad(name.length));
      const setup = await roundTrip(hello, true);
      if (setup[0] !== 1) throw new Error('X11 server refused the connection');
      const minKey = setup[34];
      const maxKey = setup[35];

      // XTEST
      const extName = Buffer.from('XTEST', 'latin1');
      const query = Buffer.alloc(8 + pad(extName.length));
      query[0] = 98;
      query.writeUInt16LE(2 + pad(extName.length) / 4, 2);
      query.writeUInt16LE(extName.length, 4);
      extName.copy(query, 8);
      const ext = await roundTrip(query);
      if (ext[8] === 0) throw new Error('XTEST extension is not available');
      const xtest = ext[9];

      // Keymap
      const mapRequest = Buffer.from([101, 0, 2, 0, minKey, maxKey - minKey + 1, 0, 0]);
      const map = await roundTrip(mapRequest);
      return { socket, send, focus, minKey, maxKey, xtest, perKey: map[1], map };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  // First-column keysym for this row or null if out of range.
  private firstColumn(link: Link, code: number): number | null {
    if (code < link.minKey || code > link.maxKey) return null;
    return link.map.readUInt32LE(32 + 4 * ((code - link.minKey) * link.perKey));
  }

  type(text: string, cancelled: () => boolean): Promise<void> {
    return this.enqueue(() => this.runType(text, cancelled));
  }

  clear(): Promise<void> {
    return this.enqueue(() => this.runClear());
  }

  private async runType(text: string, cancelled: () => boolean): Promise<void> {
    const keysyms: number[] = [];
    for (const ch of text) {
      const keysym = toKeysym(ch.codePointAt(0) as number);
      if (keysym !== null) keysyms.push(keysym);
    }
    if (!keysyms.length) return;

    const link = await this.open();
    try {
      if (cancelled()) return;
      const { send, focus, map, minKey, maxKey, perKey, xtest } = link;

      // Relinquish rows changed by another client.
      for (const [keysym, row] of [...this.rows]) {
        if (this.firstColumn(link, row.code) !== keysym) this.rows.delete(keysym);
      }
      const free: number[] = [];
      for (let code = maxKey; code >= minKey; code--) {
        let empty = true;
        for (let i = 0; i < perKey; i++) if (map.readUInt32LE(32 + 4 * ((code - minKey) * perKey + i)) !== 0) { empty = false; break; }
        if (empty) free.push(code);
      }

      const fake = (type: number, code: number): Buffer => {
        const request = Buffer.alloc(36);
        request[0] = xtest; request[1] = 2;
        request.writeUInt16LE(9, 2);
        request[4] = type; request[5] = code;
        return request;
      };

      for (const keysym of keysyms) {
        if (cancelled()) return;
        let row = this.rows.get(keysym);
        if (row) {
          // Move an existing row to the end without changing the keymap.
          this.rows.delete(keysym);
          this.rows.set(keysym, row);
        } else {
          let code: number | undefined;
          if (this.rows.size < MAX_ROWS && free.length) code = free.shift();
          else {
            const oldest = this.rows.entries().next().value as [number, { code: number; at: number }] | undefined;
            if (!oldest) throw new Error('No free keycode in the X11 keyboard map');
            const until = oldest[1].at + REUSE_AFTER_MS;
            while (performance.now() < until) {
              if (cancelled()) return;
              await sleep(Math.min(CANCEL_POLL_MS, until - performance.now()));
            }
            if (cancelled()) return;
            this.rows.delete(oldest[0]);
            code = oldest[1].code;
          }
          row = { code: code as number, at: performance.now() };
          this.rows.set(keysym, row);
          send(remapRequest(row.code, keysym));
          await focus();
        }
        const gap = this.lastPress + PRESS_GAP_MS - performance.now();
        if (gap > 0) await sleep(gap);
        if (cancelled()) return;
        send(Buffer.concat([fake(2, row.code), fake(3, row.code)]), 2);
        await focus();
        this.lastPress = row.at = performance.now();
      }
    } finally {
      link.socket.destroy();
    }
  }

  private async runClear(): Promise<void> {
    if (!this.rows.size) return;
    try {
      const link = await this.open();
      try {
        for (const [keysym, row] of this.rows) {
          if (this.firstColumn(link, row.code) === keysym) link.send(remapRequest(row.code, 0));
        }
        await link.focus();
      } finally {
        link.socket.destroy();
      }
    } finally {
      this.rows.clear();
    }
  }
}
