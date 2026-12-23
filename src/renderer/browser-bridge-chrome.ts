// For Chrome tabs in the connection window's browser pane, use remote Chrome if the host advertises tab viewing, otherwise local Chrome.
// Check on every call because the flag arrives after the handshake and may change on reconnect. Notify the UI to reload state and reopen active streams when switching sides.
import type { ChromeBridgeApi } from '../shared/browser-chrome.js';
import type { RemoteBrowserRequest } from '../shared/preview-bridge.js';
import { createWebChrome } from '../web/bridge-chrome.js';
import { onHostFeaturesChange } from './host-features.js';

export function createMixedChrome(own: ChromeBridgeApi | undefined, useHost: () => boolean): ChromeBridgeApi {
  // Reuse the web UI implementation for remote actions with the connection window's transport and event channel.
  const host = createWebChrome({
    call: (_channel, [request]) => window.lair.remote.guest({ kind: 'browser', request: request as RemoteBrowserRequest }),
    enabled: useHost,
    events: listener => window.lair.remote.onEvent((channel, value) => listener(channel, [value])),
  });
  const current = (): ChromeBridgeApi | undefined => (useHost() ? host : own);
  /** Track which side opened each stream. Keep routing stop, ack and input there even after switching sides. */
  const streams = new Map<string, ChromeBridgeApi>();
  const sideOf = (streamId: string): ChromeBridgeApi | undefined => streams.get(streamId) ?? current();

  /** Called when the active side changes. Returns an unsubscribe function. */
  const onSwitch = (listener: () => void): (() => void) => {
    let before = useHost();
    return onHostFeaturesChange(() => {
      const now = useHost();
      if (now === before) return;
      before = now;
      listener();
    });
  };
  /** Subscribe to both sides without filtering here. Stream IDs distinguish events. */
  const both = <L>(subscribe: (api: ChromeBridgeApi) => (listener: L) => () => void) => (listener: L): (() => void) => {
    const stopOwn = own ? subscribe(own)(listener) : undefined;
    const stopHost = subscribe(host)(listener);
    return () => { stopOwn?.(); stopHost(); };
  };

  return {
    get canShowWindow() { return !useHost() && Boolean(own) && own?.canShowWindow !== false; },
    get canDisconnect() { return !useHost() && Boolean(own) && own?.canDisconnect !== false; },
    state: async () => current()?.state() ?? { status: 'unavailable', updateNeeded: null, browsers: [], tabs: [] },
    // Forward changes and disconnects only from the active side.
    onChanged: listener => {
      const stopOwn = own?.onChanged(change => { if (!useHost()) listener(change); });
      const stopHost = host.onChanged(change => { if (useHost()) listener(change); });
      const stopSwitch = onSwitch(listener);
      return () => { stopOwn?.(); stopHost(); stopSwitch(); };
    },
    onReset: listener => {
      const stopOwn = own?.onReset?.(() => { if (!useHost()) listener(); });
      const stopHost = host.onReset?.(() => { if (useHost()) listener(); });
      const stopSwitch = onSwitch(listener);
      return () => { stopOwn?.(); stopHost?.(); stopSwitch(); };
    },
    view: async input => {
      const side = current();
      if (!side) return { ok: false };
      const result = await side.view(input);
      if (result.streamId) streams.set(result.streamId, side);
      return result;
    },
    stream: (streamId, op, frameId) => {
      sideOf(streamId)?.stream(streamId, op, frameId);
      if (op === 'stop') streams.delete(streamId);
    },
    input: input => sideOf(input.streamId)?.input(input),
    showWindow: id => current()?.showWindow(id) ?? Promise.resolve({ ok: false }),
    disconnect: (id, action) => current()?.disconnect(id, action) ?? Promise.resolve({ ok: false }),
    onFrame: both(api => api.onFrame),
    onStalled: both(api => api.onStalled),
    onPointer: both(api => api.onPointer),
    onActivated: both(api => api.onActivated),
  };
}
