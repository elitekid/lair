import { t } from '../../shared/i18n/desktop';
import { t as remoteText } from '../../shared/i18n/desktop-remote';
import type { BeforeConnect, GuestConnection, GuestHost, GuestState } from '../remote-guest';

/** Connection state subscriber. Null state means close or closeAll. previous holds the preceding state or null initially. */
export type ConnectionListener = (hostId: string, state: GuestState | null, previous: GuestState | null) => void;

/** Inject only the functions the registry uses. */
export interface ConnectionRegistryDeps {
  /** Local registration from remote-client.json or null if absent. */
  findHost(hostId: string): GuestHost | null;
  /** For host.ssh, open a key tunnel and return the host with a local port address and beforeConnect. Otherwise leave it unchanged. */
  prepare(host: GuestHost, signal: AbortSignal): Promise<{ host: GuestHost; beforeConnect?: BeforeConnect }>;
  /** Create a connection for the registry to start. The registry uses onState to notify subscribers. */
  create(host: GuestHost, options: { beforeConnect?: BeforeConnect; onState(state: GuestState): void }): GuestConnection;
  /** Stop only this host's tunnel. */
  closeHostTunnel(hostId: string): Promise<void>;
  log(line: string): void;
}

interface Entry {
  abort: AbortController;
  opening: Promise<GuestConnection>;
  waiting?: { result: Promise<boolean>; check: () => void };
  ready?: { host: GuestHost; connection: GuestConnection; state: GuestState };
  background?: { calls: number; idleTimer?: ReturnType<typeof setTimeout> };
}

const AI_CONNECT_WAIT_MS = 30_000;
const AI_IDLE_MS = 120_000;

/** The socket becomes connected before the peer's greeting supplies permissions. */
const authenticated = (state: GuestState): boolean =>
  state.phase === 'connected' && (state.permission === 'full' || state.permission === 'view-only');

/** Cancelling one call preserves preparation for other calls and windows. */
async function untilCancelled<T>(waiting: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return waiting;
  signal.throwIfAborted();
  let cancel: () => void;
  try {
    return await Promise.race([waiting, new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', cancel!);
  }
}

/**
 * Windows and AI calls share one connection per host.
 * Once opened by a window, a connection persists until user disconnect or app shutdown.
 */
export function createConnectionRegistry(deps: ConnectionRegistryDeps) {
  const entries = new Map<string, Entry>();
  const closing = new Map<string, Promise<void>>();
  const listeners = new Set<ConnectionListener>();
  let stopped = false;

  const notify = (hostId: string, state: GuestState | null, previous: GuestState | null): void => {
    for (const listener of [...listeners]) {
      try { listener(hostId, state, previous); }
      catch (error) { deps.log(`연결 상태 구독자 오류 · ${error instanceof Error ? error.message : String(error)}`); }
    }
  };

  function get(hostId: string): GuestConnection | null {
    return entries.get(hostId)?.ready?.connection ?? null;
  }

  function ensure(hostId: string, background: boolean): Entry {
    if (stopped) throw new Error(remoteText('desktopRemote.guest.quitting'));
    const existing = entries.get(hostId);
    if (existing) return existing;
    const pendingClose = closing.get(hostId);
    const entry: Entry = {
      abort: new AbortController(),
      ...(background ? { background: { calls: 0 } } : {}),
      // Register first so arriving windows and AI calls share the same setup.
      opening: Promise.resolve(pendingClose).then(async () => {
        if (entries.get(hostId) !== entry) throw new Error(remoteText('desktopRemote.guest.cutOff'));
        const found = deps.findHost(hostId);
        if (!found) throw new Error(t('desktop.remote.notRegistered'));
        deps.log(`손님 연결 · 호스트 ${found.hostName} · ${found.address}`);
        const { host, beforeConnect } = await deps.prepare(found, entry.abort.signal);
        if (entries.get(hostId) !== entry) throw new Error(remoteText('desktopRemote.guest.cutOff'));
        const connection = deps.create(host, {
          ...(beforeConnect ? { beforeConnect } : {}),
          onState: state => {
            const ready = entry.ready;
            if (entries.get(hostId) !== entry || !ready) return;
            const previous = ready.state;
            ready.state = state;
            entry.waiting?.check();
            notify(hostId, state, previous);
          },
        });
        entry.ready = { host, connection, state: connection.state };
        connection.start();
        return connection;
      }),
    };
    entries.set(hostId, entry);
    return entry;
  }

  /** Apply window connection lifetime as soon as a window starts opening. */
  async function open(hostId: string): Promise<GuestConnection> {
    const entry = ensure(hostId, false);
    clearTimeout(entry.background?.idleTimer);
    delete entry.background;
    try { return await entry.opening; }
    catch (error) {
      if (entries.get(hostId) === entry) void close(hostId);
      throw error;
    }
  }

  function waitForConnection(hostId: string, entry: Entry): Promise<boolean> | false {
    const finished = () => {
      if (entries.get(hostId) !== entry) return true;
      const state = entry.ready?.connection.state;
      return !!state && state.phase !== 'connecting' && state.phase !== 'reconnecting' && (state.phase !== 'connected' || authenticated(state));
    };
    if (finished()) return false;
    if (entry.waiting) return entry.waiting.result;
    let check = (): void => undefined;
    const result = new Promise<boolean>((resolve, reject) => {
      let done = false;
      const finish = (answer: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        delete entry.waiting;
        answer();
      };
      check = () => { if (finished()) finish(() => resolve(false)); };
      const timer = setTimeout(() => finish(() => resolve(true)), AI_CONNECT_WAIT_MS);
      void entry.opening.then(check, error => finish(() => reject(error)));
    });
    entry.waiting = { result, check };
    return result;
  }

  /** Defer idle closure while an AI call awaits connection and the actual result. */
  async function withConnection<T>(hostId: string, openIfNeeded: boolean, use: (connection: GuestConnection | null, reason?: string, timedOut?: boolean, closed?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let entry: Entry | undefined;
    let connection: GuestConnection | null = null;
    let timedOut = false;
    signal?.throwIfAborted();
    try {
      try {
        entry = openIfNeeded ? ensure(hostId, true) : entries.get(hostId);
        if (entry?.background) {
          clearTimeout(entry.background.idleTimer);
          entry.background.calls++;
        }
        if (openIfNeeded && entry) timedOut = await untilCancelled(Promise.resolve(waitForConnection(hostId, entry)), signal);
        connection = entry && entries.get(hostId) === entry ? entry.ready?.connection ?? null : null;
      } catch (error) {
        signal?.throwIfAborted();
        return await use(null, error instanceof Error ? error.message : String(error));
      }
      signal?.throwIfAborted();
      return await use(connection, undefined, timedOut, entry?.abort.signal);
    } finally {
      const background = entry?.background;
      if (background && --background.calls === 0 && entries.get(hostId) === entry) {
        if (entry?.ready && authenticated(entry.ready.connection.state)) {
          background.idleTimer = setTimeout(() => { void close(hostId); }, AI_IDLE_MS);
        } else {
          void close(hostId);
        }
      }
    }
  }

  /** Stop the socket and remove its tunnel before preparing the next connection to the same host. */
  function close(hostId: string): Promise<void> {
    const entry = entries.get(hostId);
    const previous = closing.get(hostId);
    if (!entry) return previous ?? Promise.resolve();
    entries.delete(hostId);
    entry.waiting?.check();
    clearTimeout(entry.background?.idleTimer);
    entry.abort.abort();
    const socketClosed = entry.ready?.connection.stop();
    const done = entry.opening.catch(() => undefined).then(async () => {
      await socketClosed;
      await deps.closeHostTunnel(hostId).catch(error => deps.log(`호스트 터널 닫기 오류 · ${error instanceof Error ? error.message : String(error)}`));
    }).finally(() => { if (closing.get(hostId) === done) closing.delete(hostId); });
    closing.set(hostId, done);
    notify(hostId, null, entry.ready?.state ?? null);
    return done;
  }

  /** Saving settings reopens only window connections. Explicit reconnect also retries AI connections once. */
  async function reopen(hostId: string, reconnectBackground = false): Promise<void> {
    const entry = entries.get(hostId);
    if (!entry) return;
    const done = close(hostId);
    // Changing registration during setup ends the original window request. Avoid creating a persistent replacement connection.
    if (!entry.background && entry.ready) { await open(hostId); return; }
    if (!reconnectBackground) { await done; return; }
    await withConnection(hostId, true, async (connection, reason) => {
      if (!connection || !authenticated(connection.state)) {
        throw new Error(reason ?? connection?.state.detail ?? remoteText('desktopRemote.guest.connectFailed'));
      }
    });
  }

  /** Close all connections and tunnels on quit or restart. */
  async function closeAll(): Promise<void> {
    stopped = true;
    const ids = new Set([...entries.keys(), ...closing.keys()]);
    await Promise.all([...ids].map(close));
  }

  function list(): Array<{ hostId: string; state: GuestState }> {
    const connected: Array<{ hostId: string; state: GuestState }> = [];
    for (const [hostId, entry] of entries) {
      if (entry.ready) connected.push({ hostId, state: entry.ready.connection.state });
    }
    return connected;
  }

  function state(hostId: string): GuestState | null {
    return get(hostId)?.state ?? null;
  }

  /** Host record used for connection with the tunnel address substituted. Fall back to the registered record if disconnected. */
  function host(hostId: string): GuestHost | null {
    return entries.get(hostId)?.ready?.host ?? deps.findHost(hostId);
  }

  /** Subscribe to state changes and return an unsubscribe function. */
  function subscribe(listener: ConnectionListener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return { get, open, withConnection, close, reopen, closeAll, list, state, host, subscribe,
    has: (hostId: string) => entries.has(hostId), isBackground: (hostId: string) => entries.get(hostId)?.background !== undefined };
}

export type ConnectionRegistry = ReturnType<typeof createConnectionRegistry>;
