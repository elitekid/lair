import type { IncomingMessage } from 'node:http';
import { processes } from '../backend/process-native';
import { DOOR_REFUSALS } from '../shared/door-refusals';
import { wire, WireError, wireKo, type WireText } from '../shared/i18n/wire';
import type { DeviceRecord, RegistryWrite } from './registry';
import type { DevicePermission, DoorOutbound, RegistryAuthContext, RemoteStatus, Tunnel } from './shared';

export class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: unknown, readonly i18n?: WireText) { super(message); }
}

type Rejection = Pick<Refusal, 'status' | 'code' | 'message' | 'detail' | 'i18n'>;
function refusal(r: Rejection): Refusal {
  return new Refusal(r.status, r.code, r.message, r.detail, r.i18n);
}

export interface DoorView {
  open: boolean;
  ready: boolean;
  blocked?: RemoteStatus['blocked'];
  pairing: RemoteStatus['pairing'];
  requests?: RemoteStatus['requests'];
  controlLocked?: boolean;
  password?: { set: boolean };
  webCleanup?: RemoteStatus['webCleanup'];
}

interface DoorFront {
  canvas?: { origin: string; parents: string[]; probe: string };
  r?: Refusal;
}

interface Origin { origin: string; canvas: string | null }
interface Nearby { reply: { status: number; body: unknown } }
interface DoorGrant extends Origin {
  device: DeviceRecord;
  ctx: RegistryAuthContext;
  originId: number;
  touch: boolean;
}

type Credential = Origin & { i: string; h: string; e: number; p: DevicePermission; web: boolean; originId: number; touch: boolean };
// door_auth returns credentials for app (1), app with contract (2), web read (3),
// mutation (4), media (5), font media (6), chunk (7), upgrade (8) and cookie (10).
// Public read (9), content origin (11) and nearby (12) have separate result shapes.
type AuthKind = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 10;
type Failure = { r: Rejection; cookies?: string[] } | { hostError: { message: string; i18n?: WireText } };

export type Effect =
  | ['load' | 'owner' | 'body', number]
  | RegistryWrite
  | ['auth', number, number, number]
  | ['links', [string, number][]]
  | ['disconnect', string, 'revoked' | 'rekeyed' | 'permission']
  | ['downgrade' | 'permission', string, DevicePermission]
  | ['forget' | 'notify' | 'log', string]
  | ['devices-changed' | 'status']
  | ['touch', string, Tunnel]
  | ['send', Extract<DoorOutbound, { kind: 'password-applied' | 'disable-requested' }>]
  | ['reset-begin', number, number]
  | ['reset-commit', number]
  | ['reset-clean', number, string[] | null];

type Operation = Effect | ['devices', number, number, number, number] | ['timer', string, number] | ['clear', string]
  | ['done', number, true, unknown] | ['done', number, false, Failure];

export interface DoorHost {
  perform(effect: Effect, blob: Buffer): void | Promise<unknown>;
}

export function createDoor(init: { instance: string; config: unknown }, host: DoorHost) {
  const native = processes();
  const state = native.doorNew(init.instance, Date.now(), JSON.stringify(init.config));
  const io = new AbortController();
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: unknown): void }>();
  const timers = new Map<string, NodeJS.Timeout>();
  const queue: { json: string; payload: string; shutdown: boolean }[] = [];
  let running = false;
  let stopped = false;
  let serial = 0;
  let devices: readonly DeviceRecord[] = [];
  let epoch = 0;
  let phase = 0;
  const [status, code, key, message] = DOOR_REFUSALS.doorFailed;
  const failed = wire(key);
  const internal = () => new Refusal(status, code, message, undefined, failed);

  function stop(fault?: string): void {
    if (stopped) return;
    stopped = true;
    io.abort();
    queue.length = 0;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const waiter of pending.values()) waiter.reject(internal());
    pending.clear();
    devices = [];
    // Never include exceptions, input headers, bodies or the native frame in logs.
    if (fault) host.perform(['log', fault + ': ' + message], Buffer.alloc(0))?.catch(() => {});
  }

  function perform(op: Operation, blob: Buffer): void {
    switch (op[0]) {
      case 'devices':
        devices = JSON.parse(blob.toString('utf8', op[3], op[3] + op[4]));
        epoch = op[1];
        phase = op[2];
        return;
      case 'done': {
        const waiter = pending.get(op[1]);
        if (!waiter) return;
        if (op[2]) waiter.resolve(op[3]);
        else if ('r' in op[3]) waiter.reject(Object.assign(refusal(op[3].r), { cookies: op[3].cookies }));
        else {
          const { message, i18n } = op[3].hostError;
          waiter.reject(i18n ? new WireError(i18n, message) : new Error(message));
        }
        pending.delete(op[1]);
        return;
      }
      case 'timer':
      case 'clear': {
        const name = op[1];
        clearTimeout(timers.get(name));
        timers.delete(name);
        if (op[0] === 'timer') {
          const timer = setTimeout(() => {
            timers.delete(name);
            event({ t: 'timer', name });
          }, op[2]);
          timer.unref();
          timers.set(name, timer);
        }
        return;
      }
      default:
        // I/O results come back as events. Waiting here would block ACKs and other jobs.
        host.perform(op, blob)?.catch(() => stop('door effect ' + op[0]));
    }
  }

  function event(ev: object, payload = ''): void {
    if (stopped) return;
    queue.push({ json: JSON.stringify({ ...ev, now: Date.now() }), payload, shutdown: 't' in ev && ev.t === 'shutdown' });
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const next = queue.shift()!;
        const bytes = native.doorStep(state, next.json, next.payload);
        const frame = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const line = frame.indexOf(10);
        const offset = line + 1 + Number(frame.toString('ascii', 0, line));
        if (line < 1 || !Number.isSafeInteger(offset) || offset > frame.length) throw internal();
        const ops: Operation[] = JSON.parse(frame.toString('utf8', line + 1, offset));
        const blob = frame.subarray(offset);
        for (const op of ops) {
          if (stopped) break;
          perform(op, blob);
        }
        if (next.shutdown) stop();
      }
    } catch { stop('door_step'); }
    finally { running = false; }
  }

  // Bind the HTTP body reader or post-reply callback before the first synchronous effect.
  function call(ev: object, payload = '', bind?: (id: number) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (stopped) throw internal();
      const id = ++serial;
      bind?.(id);
      pending.set(id, { resolve, reject });
      try { event({ ...ev, call: id }, payload); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }

  function bodyFailed(id: number, error: unknown): void {
    pending.get(id)?.reject(error);
    pending.delete(id);
    event({ t: 'closed', call: id });
  }

  function front(tunnel: Tunnel, path: string, request: IncomingMessage): DoorFront {
    if (stopped) throw internal();
    try {
      const result = JSON.parse(native.doorFront(state, tunnel === 'tailscale', path, request.rawHeaders.join('\n')));
      return result.r ? { r: refusal(result.r) } : result;
    } catch { stop('door_front'); throw internal(); }
  }

  function auth(kind: AuthKind, tunnel: Tunnel, request: IncomingMessage, target?: string): Promise<DoorGrant>;
  function auth(kind: 9 | 11, tunnel: Tunnel, request: IncomingMessage): Promise<Origin>;
  function auth(kind: 12, tunnel: Tunnel, request: IncomingMessage): Promise<Nearby>;
  async function auth(kind: AuthKind | 9 | 11 | 12, tunnel: Tunnel, request: IncomingMessage, target = ''): Promise<DoorGrant | Origin | Nearby> {
    const raw = request.rawHeaders.join('\n');
    let after = 0;
    for (;;) {
      if (stopped) throw internal();
      let result: Credential | Origin | Nearby | { wait: number } | { r: Rejection; seen?: string };
      try { result = JSON.parse(native.doorAuth(state, Date.now(), kind, tunnel === 'tailscale', target, after, raw)); }
      catch { stop('door_auth'); throw internal(); }
      if ('r' in result) {
        if (result.seen) host.perform(['touch', result.seen, tunnel], Buffer.alloc(0))?.catch(() => {});
        throw refusal(result.r);
      }
      if ('wait' in result) {
        after = result.wait;
        await call({ t: 'ack-wait', revision: after });
        continue;
      }
      if (!('i' in result)) return result;
      const { i, h, p, e, web, origin, originId, canvas, touch } = result;
      const device = devices.find(item => item.id === i);
      if (!device) throw internal();
      const ctx = { deviceId: i, keyHash: h, permission: p, registryEpoch: e, ...(web ? { webTrusted: true } : {}) };
      return { device, ctx, origin, originId, canvas, touch };
    }
  }

  function check(ctx: RegistryAuthContext): DeviceRecord {
    if (stopped) throw internal();
    let rejected: Rejection | undefined;
    try {
      const row = native.doorCheck(state, Date.now(), ctx.registryEpoch, ctx.deviceId, ctx.keyHash);
      if (row) rejected = JSON.parse(native.doorRefusal(row));
    } catch { stop('door_check'); throw internal(); }
    if (rejected) throw refusal(rejected);
    const device = devices.find(item => item.id === ctx.deviceId);
    if (!device) throw internal();
    return device;
  }

  function view(): DoorView {
    if (!stopped) {
      try { return JSON.parse(native.doorView(state, Date.now())); }
      catch { stop('door_view'); }
    }
    return { open: false, ready: false, pairing: null, blocked: { reason: 'unreadable', detail: wireKo(failed), detailI18n: failed } };
  }

  return { event, call, bodyFailed, front, auth, check, view, signal: io.signal,
    get devices() { return devices; }, get epoch() { return epoch; }, get phase() { return phase; } };
}
