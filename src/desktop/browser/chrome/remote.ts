// Route authenticated web workspace Chrome panel actions from remote:browser chrome-* to door.ts.
// Each web connection is one ChromeOwner. Forward frames, pauses, pointers and activation only to its stream owner and change signals only to status subscribers.
// On chrome-closed or gateway shutdown stop streams via screencast.stop and unsubscribe. Reconnection creates a new owner.
// The gateway drops congested frames and sends chrome-skipped. Acknowledge immediately to keep the extension streaming.
import { CHROME_TEXT_MAX, type ChromeEventChannel, type ChromeInput } from '../../../shared/browser-chrome';
import { REMOTE_BROWSER_ACTION_GROUPS } from '../../../shared/preview-bridge';
import { wire } from '../../../shared/i18n/wire';
import type { Origin } from '../../../host/request-gate';
import { wireRefusal as doorRefusal } from '../../../host/remote-channels/common';
import type { ChromeDoor, ChromeOwner } from './door';

/** Route these remote:browser actions to Chrome and others to Lair tabs. */
export const CHROME_REMOTE_ACTIONS: ReadonlySet<string> = new Set(Object.entries(REMOTE_BROWSER_ACTION_GROUPS).filter(([, entry]) => entry.group === 'chrome').map(([action]) => action));

/** Key name and code length limit. Pasted text shares CHROME_TEXT_MAX with the UI. */
const KEY_MAX = 64;

export interface ChromeRemoteTarget { connectionId: string; doorInstanceId: string }
/** Shared with the gateway manager (remote-host.ts). */
export interface ChromeRemoteSink { skipped(connectionId: string, streamId: string, frameId: number): void; closed(connectionId: string): void; gone(): void }
/** Two operations used by remote-host.ts. */
export interface ChromeRemoteHost {
  sendChrome(target: ChromeRemoteTarget, channel: string, payload: unknown, frame?: { streamId: string; frameId: number }): void;
  setChromeSink(sink: ChromeRemoteSink | null): void;
}
export interface ChromeRemoteDeps {
  /** Chrome gateway opened alongside the Lair command gateway or undefined before startup. */
  door(): ChromeDoor | undefined;
  /** Remote gateway manager when enabled. */
  host(): ChromeRemoteHost | null | undefined;
}

interface RemoteOwner extends ChromeOwner {
  target: ChromeRemoteTarget;
  listeners: Set<() => void>;
  dead: boolean;
}

const invalid = (): Error => doorRefusal('invalid-args', wire('wireRemote.refuse.browserInvalid'), '브라우저 요청 값이 올바르지 않아.');
const str = (value: unknown, max: number, empty = false): string => {
  if (typeof value !== 'string' || value.length > max || (!empty && !value)) throw invalid();
  return value;
};
const num = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value;
};
const whole = (value: unknown, low: number, high: number): number => {
  if (!Number.isInteger(value) || (value as number) < low || (value as number) > high) throw invalid();
  return value as number;
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw invalid();
  return value as T;
};

/** Rebuild web input using only known fields, finite coordinates and bounded key and text lengths. Drop unknown fields before forwarding. */
function inputOf(raw: unknown): ChromeInput {
  const value = raw as Record<string, unknown> | null;
  if (!value || typeof value !== 'object') throw invalid();
  const id = str(value.id, 200);
  const streamId = str(value.streamId, 64, value.kind === 'return' || value.kind === 'dialog');
  const params = value.params as Record<string, unknown> | null;
  if (!params || typeof params !== 'object') throw invalid();
  const modifiers = params.modifiers === undefined ? {} : { modifiers: whole(params.modifiers, 0, 15) };
  if (value.kind === 'return') return { id, streamId, kind: 'return', params: { callId: str(params.callId, 200) } };
  if (value.kind === 'dialog') {
    if (typeof params.accept !== 'boolean') throw invalid();
    return { id, streamId, kind: 'dialog', params: {
      seq: whole(params.seq, 0, Number.MAX_SAFE_INTEGER), accept: params.accept,
      ...(params.text === undefined ? {} : { text: str(params.text, CHROME_TEXT_MAX, true) }),
    } };
  }
  if (value.kind === 'mouse') {
    const button = params.button === undefined ? undefined : oneOf(params.button, ['left', 'right', 'middle', 'none'] as const);
    return { id, streamId, kind: 'mouse', params: {
      kind: oneOf(params.kind, ['move', 'down', 'up', 'wheel'] as const), x: num(params.x), y: num(params.y),
      ...(button ? { button } : {}),
      ...(params.clickCount === undefined ? {} : { clickCount: whole(params.clickCount, 0, 100) }),
      ...(params.deltaX === undefined ? {} : { deltaX: num(params.deltaX) }),
      ...(params.deltaY === undefined ? {} : { deltaY: num(params.deltaY) }),
      ...modifiers,
    } };
  }
  if (value.kind === 'key') {
    return { id, streamId, kind: 'key', params: {
      kind: oneOf(params.kind, ['down', 'up'] as const), key: str(params.key, KEY_MAX), code: str(params.code, KEY_MAX, true),
      ...(params.text === undefined ? {} : { text: str(params.text, KEY_MAX) }),
      ...modifiers,
    } };
  }
  if (value.kind === 'text') return { id, streamId, kind: 'text', params: { text: str(params.text, CHROME_TEXT_MAX) } };
  throw invalid();
}

export function createChromeRemote(deps: ChromeRemoteDeps): { run(origin: Origin, request: Record<string, unknown>): Promise<unknown> } {
  /** Index recipients by connection ID for dropped frame and closure notifications. */
  const owners = new Map<string, RemoteOwner>();
  let bound: ChromeRemoteHost | null = null;

  /** Stop streams and unsubscribe this connection once. */
  const drop = (owner: RemoteOwner): void => {
    if (owner.dead) return;
    owner.dead = true;
    if (owners.get(owner.target.connectionId) === owner) owners.delete(owner.target.connectionId);
    deps.door()?.release(owner);
    const left = [...owner.listeners];
    owner.listeners.clear();
    for (const listener of left) listener();
  };
  const sink: ChromeRemoteSink = {
    skipped: (connectionId, streamId, frameId) => {
      const owner = owners.get(connectionId);
      if (owner) deps.door()?.stream(owner, streamId, 'ack', frameId);
    },
    // Defer cleanup one turn since the gateway may be iterating streams during delivery.
    closed: connectionId => {
      const owner = owners.get(connectionId);
      if (owner) queueMicrotask(() => drop(owner));
    },
    gone: () => { for (const owner of [...owners.values()]) drop(owner); },
  };
  /** Register notification handlers only when the gateway manager changes. */
  const bind = (): ChromeRemoteHost | null => {
    const host = deps.host() ?? null;
    if (host && host !== bound) { host.setChromeSink(sink); bound = host; }
    return host;
  };

  const frameOf = (payload: unknown): { streamId: string; frameId: number } | undefined => {
    const value = payload as { streamId?: unknown; frameId?: unknown } | null;
    return value && typeof value.streamId === 'string' && typeof value.frameId === 'number' ? { streamId: value.streamId, frameId: value.frameId } : undefined;
  };

  const ownerFor = (connectionId: string, doorInstanceId: string): RemoteOwner => {
    const known = owners.get(connectionId);
    if (known && known.target.doorInstanceId === doorInstanceId) return known;
    if (known) drop(known);
    const target: ChromeRemoteTarget = { connectionId, doorInstanceId };
    const owner: RemoteOwner = {
      target,
      listeners: new Set(),
      dead: false,
      remote: true,
      send: (channel: ChromeEventChannel, payload?: unknown) => {
        if (owner.dead) return;
        const host = bind();
        if (!host) { queueMicrotask(() => drop(owner)); return; }
        host.sendChrome(target, channel, payload ?? null, channel === 'lair:browser-chrome-frame' ? frameOf(payload) : undefined);
      },
      alive: () => !owner.dead,
      onGone: listener => { if (!owner.dead) owner.listeners.add(listener); },
      offGone: listener => { owner.listeners.delete(listener); },
    };
    owners.set(connectionId, owner);
    return owner;
  };

  async function run(origin: Origin, request: Record<string, unknown>): Promise<unknown> {
    // Used by authenticated web connections and desktop windows connected from other computers.
    if (origin.kind !== 'remote' || !(origin.ctx.webTrusted || origin.deviceKind === 'desktop') || !origin.connectionId) throw doorRefusal('unsupported', wire('wireDoor.refuse.unsupported'), '연결한 컴퓨터에서 지원하지 않는 기능이야.');
    const door = deps.door();
    if (!door) throw doorRefusal('rejected', wire('wireRemote.refuse.browserUnavailable'), '이 컴퓨터에서 브라우저 칸을 쓸 수 없어.');
    if (!bind()) throw doorRefusal('rejected', wire('wireRemote.refuse.browserUnavailable'), '이 컴퓨터에서 브라우저 칸을 쓸 수 없어.');
    const owner = ownerFor(origin.connectionId, origin.doorInstanceId);
    switch (request.action) {
      case 'chrome-state': {
        const state = await door.state(owner);
        return origin.permission === 'full' ? state : { ...state, viewOnly: true };
      }
      case 'chrome-view': {
        const id = str(request.id, 200);
        const view = { id, maxWidth: num(request.maxWidth), maxHeight: num(request.maxHeight), ...(request.front === true && origin.permission === 'full' ? { front: true } : {}) };
        // Require the supplied tab ID to be in the current list of Lair-opened or attached tabs.
        if (!door.listed(id)) return { ok: false };
        return await door.view(owner, view);
      }
      case 'chrome-ack': door.stream(owner, str(request.streamId, 64), 'ack', num(request.frameId)); return { ok: true };
      case 'chrome-stop': door.stream(owner, str(request.streamId, 64), 'stop'); return { ok: true };
      // Verify stream ownership and tab for input. For handback verify the subscribed connection and current handoff ID.
      case 'chrome-input': door.input(owner, inputOf(request.input)); return { ok: true };
      default: throw invalid();
    }
  }

  return { run };
}
