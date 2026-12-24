/** View and control Chrome extension tabs on the browser pane's host via the chrome-* actions of remote:browser. */
/** Keep the bridge available before hello and across capability changes on reconnect. Without remote-browser-chrome, state() returns 'unavailable' so the UI hides the Chrome pane. */
import { CHROME_EVENT_CHANNELS, type ChromeActivated, type ChromeActivityChange, type ChromeBridgeApi, type ChromeBridgeState, type ChromeFrame, type ChromePointer, type ChromeStalled } from '../shared/browser-chrome';
import type { RemoteBrowserRequest } from '../shared/preview-bridge';

type Call = (channel: string, args: unknown[], override?: { mutate: boolean; long?: boolean }) => Promise<unknown>;

/** Host Chrome viewer events scoped to this web connection. Forward only these names to the viewer. */
export const WEB_CHROME_EVENT_CHANNELS: ReadonlySet<string> = new Set(Object.values(CHROME_EVENT_CHANNELS));

export interface WebChromeDeps {
  call: Call;
  /** Check for remote-browser-chrome and exclude participants on each call since features arrive after connection. */
  enabled(): boolean;
  /** Subscribe to host Chrome viewer events and remote:hello. Return an unsubscribe function. */
  events(listener: (channel: string, args: unknown[]) => void): () => void;
}

export function createWebChrome(deps: WebChromeDeps): ChromeBridgeApi {
  const changedListeners = new Set<(change?: ChromeActivityChange) => void>();
  const resetListeners = new Set<() => void>();
  const frameListeners = new Set<(frame: ChromeFrame) => void>();
  const stalledListeners = new Set<(stalled: ChromeStalled) => void>();
  const pointerListeners = new Set<(pointer: ChromePointer) => void>();
  const activatedListeners = new Set<(activated: ChromeActivated) => void>();
  const all = [changedListeners, resetListeners, frameListeners, stalledListeners, pointerListeners, activatedListeners];
  let off: (() => void) | undefined;

  /** Send view and control requests without retry prompts to preserve input order. The host table classifies requests and both ends block read-only input. */
  const send = (request: RemoteBrowserRequest): Promise<unknown> => deps.call('remote:browser', [request], { mutate: false });
  /** Send acknowledgments and stops without waiting for replies. Ignore failures. */
  const fire = (request: RemoteBrowserRequest): void => { void send(request).catch(() => undefined); };
  const objectArg = (args: unknown[]): Record<string, unknown> | null => {
    const value = args[0];
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  };

  const onEvent = (channel: string, args: unknown[]): void => {
    if (channel === 'remote:permission') {
      changedListeners.forEach(listener => listener());
      return;
    }
    if (channel === 'remote:hello') {
      // The host stopped the old stream. Reopen the viewed tab and refresh state in case capabilities changed on reconnect.
      resetListeners.forEach(listener => listener());
      changedListeners.forEach(listener => listener());
      return;
    }
    const value = objectArg(args);
    if (channel === CHROME_EVENT_CHANNELS.changed) {
      const change = value && typeof value.id === 'string' ? value as unknown as ChromeActivityChange : undefined;
      changedListeners.forEach(listener => listener(change));
      return;
    }
    if (!value || typeof value.streamId !== 'string') return;
    if (channel === CHROME_EVENT_CHANNELS.frame) frameListeners.forEach(listener => listener(value as unknown as ChromeFrame));
    else if (channel === CHROME_EVENT_CHANNELS.stalled) stalledListeners.forEach(listener => listener(value as unknown as ChromeStalled));
    else if (channel === CHROME_EVENT_CHANNELS.pointer) pointerListeners.forEach(listener => listener(value as unknown as ChromePointer));
    else if (channel === CHROME_EVENT_CHANNELS.activated) activatedListeners.forEach(listener => listener(value as unknown as ChromeActivated));
  };

  /** Subscribe on the first listener and unsubscribe when the last one leaves. */
  const watch = <L>(set: Set<L>) => (listener: L): (() => void) => {
    set.add(listener);
    off ??= deps.events(onEvent);
    return () => {
      set.delete(listener);
      if (all.some(item => item.size)) return;
      off?.();
      off = undefined;
    };
  };

  return {
    canShowWindow: false,
    canDisconnect: false,
    state: async (): Promise<ChromeBridgeState> => {
      if (!deps.enabled()) return { status: 'unavailable', updateNeeded: null, browsers: [], tabs: [] };
      return await send({ action: 'chrome-state' }) as ChromeBridgeState;
    },
    onChanged: watch(changedListeners),
    onReset: watch(resetListeners),
    view: async input => {
      if (!deps.enabled()) return { ok: false };
      const result = await send({ action: 'chrome-view', id: input.id, maxWidth: input.maxWidth, maxHeight: input.maxHeight, ...(input.front === true ? { front: true } : {}) }) as { ok?: unknown; streamId?: unknown } | null;
      return result?.ok === true && typeof result.streamId === 'string' ? { ok: true, streamId: result.streamId } : { ok: false };
    },
    stream: (streamId, op, frameId) => {
      if (op === 'ack') { if (typeof frameId === 'number') fire({ action: 'chrome-ack', streamId, frameId }); }
      else fire({ action: 'chrome-stop', streamId });
    },
    input: input => {
      void send({ action: 'chrome-input', input }).catch(() => {
        if (input.kind === 'return' || input.kind === 'dialog') changedListeners.forEach(listener => listener());
        else stalledListeners.forEach(listener => listener({ streamId: input.streamId, reason: 'input_failed' }));
      });
    },
    // Open Chrome windows on the machine that owns the browser pane.
    showWindow: () => Promise.resolve({ ok: false }),
    // Disconnect on that machine too. There is no remote action for this.
    disconnect: () => Promise.resolve({ ok: false }),
    onFrame: watch(frameListeners),
    onStalled: watch(stalledListeners),
    onPointer: watch(pointerListeners),
    onActivated: watch(activatedListeners),
  };
}
