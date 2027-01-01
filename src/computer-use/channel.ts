import { isMarkedAsUntransferable, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { COMPUTER_UNCONFIRMED } from '../shared/computer-use';
import type { Bridge, Point, WindowInfo } from './bridge';
import { ABORT, Halt, RESPONSE, UNSURE } from './time';

export interface Connection {
  port: MessagePort;
  flags: Int32Array;
  platform: Bridge['platform'];
}

export interface Device extends Bridge {
  raise(window: WindowInfo): boolean;
  /** Give the front back to the window that had it, if it is still the raised one's or the program's. */
  lower(pid?: number, keepPointer?: boolean): void;
}

// One request can be in flight. The reply is queued before waking the caller.
export function connect(connection: Connection): Device;
export function connect(connection: Pick<Connection, 'port' | 'flags'>): Record<string, (...args: unknown[]) => unknown>;
export function connect({ port, flags, platform }: Omit<Connection, 'platform'> & { platform?: Connection['platform'] }): Device | Record<string, (...args: unknown[]) => unknown> {
  return new Proxy({ platform } as Device, {
    get(target, method) {
      if (method === 'platform') return target.platform;
      return (...args: unknown[]) => {
        if (Atomics.load(flags, ABORT)) throw Error('stopped');
        Atomics.store(flags, RESPONSE, 0);
        port.postMessage({ method, args });
        Atomics.wait(flags, RESPONSE, 0);
        const reply = receiveMessageOnPort(port)!.message;
        if (reply.error !== undefined) {
          const error = String(reply.error);
          if (!error.startsWith(COMPUTER_UNCONFIRMED)) throw Error(error);
          // Set here too: a stop arriving right now would replace this error.
          Atomics.store(flags, UNSURE, 1);
          throw new Halt('uncertain', `${error.slice(COMPUTER_UNCONFIRMED.length)}. It was sent but not confirmed, so nothing more was done; look before doing it again`);
        }
        return reply.value;
      };
    },
  });
}

// Keep the restoration record outside the VM's worker. Even a forced termination
// in the middle of a statement must leave the user's desktop usable.
export class Owner {
  private bridge?: Bridge;
  private restore?: { window: string; pointer: Point; pid: number };
  private create: () => Bridge;

  constructor(create: () => Bridge) {
    this.create = create;
  }

  get device() {
    return this.bridge ??= this.create();
  }

  private lower(pid?: number, keepPointer?: boolean) {
    const record = this.restore;
    this.restore = undefined;
    if (!record) return;
    // A button still held would carry what it holds to wherever the pointer and the front are moved next.
    this.device.letGo();
    const front = this.device.front();
    // A program can run a dialog in a process of its own, so the front may be its other window by now.
    if (front.pid !== record.pid && front.pid !== pid &&
      !(pid && this.device.windows(pid).some(w => w.id === front.window))) {
      // The user has moved on: closing the helper must not bring the old window over what they use.
      this.device.forgetRaise();
      return;
    }
    if (record.window) this.device.activate(record.window, true);
    if (!keepPointer) this.device.movePointer(record.pointer);
  }

  private call(method: keyof Device, args: unknown[]) {
    if (method === 'lower') return this.lower(args[0] as number | undefined, args[1] as boolean | undefined);
    const device = this.device;
    if (method === 'raise') {
      const target = args[0] as WindowInfo;
      this.restore = { window: device.front().window, pointer: device.pointer(), pid: target.pid };
      if (target.minimized) device.restore(target.id);
      const activated = device.activate(target.id);
      if (!activated) this.restore = undefined;
      return activated;
    }
    return Reflect.apply(device[method] as Function, device, args);
  }

  serve(port: MessagePort, flags: Int32Array) {
    port.on('message', ({ method, args }) => {
      try {
        if (Atomics.load(flags, ABORT)) throw Error('stopped');
        const value = this.call(method, args);
        const pixels = (method === 'capture' || method === 'nextFrame') && value?.data;
        const transfer = pixels && pixels.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(pixels.buffer) &&
          pixels.byteLength === pixels.buffer.byteLength ? [pixels.buffer] : [];
        port.postMessage({ value }, transfer);
      } catch (error) {
        port.postMessage({ error: error instanceof Error ? error.message : String(error) });
      } finally {
        Atomics.store(flags, RESPONSE, 1);
        Atomics.notify(flags, RESPONSE);
      }
    });
  }

  close() {
    if (!this.bridge) return;
    try {
      this.lower();
    } finally {
      const device = this.bridge;
      this.bridge = undefined;
      device.close();
    }
  }
}
