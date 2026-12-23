// Temporarily retain engine connections after a turn for reuse on the next turn.
// The service creates one table. No service or settings objects or file I/O. Log only a reason code when skipping retention, failing reuse or expiring idle connections. Omit raw text and paths.
import { createHash } from 'node:crypto';
import { freemem } from 'node:os';
import type { EngineConnection, EngineLaunch } from './engine-contract';
import type { EngineId } from '../shared/contracts';

export const KEEPALIVE_IDLE_MS = 90_000;
export const KEEPALIVE_MAX = 2;
export const KEEPALIVE_MIN_AVAILABLE_BYTES = 1024 ** 3;
export const KEEPALIVE_LONG_IDLE_MS = 300_000;
export const KEEPALIVE_LONG_IDLE_AVAILABLE_BYTES = 4 * 1024 ** 3;

/** Management operations block and drain connections by scope. Missing accountId means the default account. */
export interface KeptScope { sessionId: string; engine: EngineId; accountId?: string; projectPath: string }

export interface EngineKeepalive {
  /** Remove the entry for key either way. Return it only if fingerprint and threadId match, now() <= the original expiresAt, and reusable() and revalidate() pass. Otherwise await closure and return undefined. */
  take(key: string, launch: EngineLaunch, threadId: string | undefined, signal?: AbortSignal): Promise<EngineConnection | undefined>;
  /** Park after a turn only if launch.parkable, connection.reusable(), unblocked and at least 1 GiB available. Otherwise close asynchronously and count as closing. Sample memory once. At longIdleAvailableBytes (4 GiB) or above use longIdleMs (300 s), otherwise idleMs (90 s). If parked plus closing reaches max, close the longest idle entry. If closing alone reaches max, close the new connection instead of parking. Close any previous entry for the key. */
  park(key: string, scope: KeptScope, launch: EngineLaunch, connection: EngineConnection): void;
  /** Close an unparked connection. Count it while closing and let drain wait for it. */
  discard(scope: KeptScope, connection: EngineConnection): Promise<void>;
  /** Block future parking within match, closing those connections instead. The returned unblock function is idempotent. */
  block(match: (scope: KeptScope) => boolean): () => void;
  /** Close matching parked connections and wait for all matching closures, including those already underway. */
  drain(match: (scope: KeptScope) => boolean): Promise<void>;
  /** Combine block and drain before management work. Call the returned function when done. */
  hold(match: (scope: KeptScope) => boolean): Promise<() => void>;
  /** Parked connections matching scope.sessionId. A conversation can have several across slots. */
  parked(sessionId: string): EngineConnection[];
}

interface KeptEntry {
  scope: KeptScope;
  launch: EngineLaunch;
  connection: EngineConnection;
  /** Wall clock time (now()). */
  parkedAt: number;
  /** Wall clock expiration (now() plus the chosen idle duration), shared by the timer and take. */
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export function createEngineKeepalive(options: { idleMs?: number; longIdleMs?: number; longIdleAvailableBytes?: number; max?: number; minAvailableBytes?: number; now?: () => number; availableMemory?: () => number; log?: (line: string) => void; onRelease?: (scope: KeptScope, connection: EngineConnection) => void } = {}): EngineKeepalive {
  const idleMs = options.idleMs ?? KEEPALIVE_IDLE_MS;
  const longIdleMs = options.longIdleMs ?? KEEPALIVE_LONG_IDLE_MS;
  const longIdleAvailableBytes = options.longIdleAvailableBytes ?? KEEPALIVE_LONG_IDLE_AVAILABLE_BYTES;
  const logLine = options.log ?? ((line: string) => console.log(line));
  /** Log one diagnostic line without affecting behavior on failure. */
  const diag = (line: string): void => {
    try { logLine(`engine-keepalive ${line}`); } catch { /* Ignore diagnostic failures. */ }
  };
  const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)}GiB`;
  const secs = (ms: number): number => Math.floor(ms / 1000);
  const max = options.max ?? KEEPALIVE_MAX;
  const minAvailableBytes = options.minAvailableBytes ?? KEEPALIVE_MIN_AVAILABLE_BYTES;
  const now = options.now ?? (() => Date.now());
  const availableMemory = options.availableMemory ?? (() => {
    const available = (process as NodeJS.Process & { availableMemory?: () => number }).availableMemory;
    return typeof available === 'function' ? available.call(process) : freemem();
  });

  const kept = new Map<string, KeptEntry>();
  const closing = new Map<EngineConnection, { scope: KeptScope; promise: Promise<void> }>();
  const blocks = new Set<{ match: (scope: KeptScope) => boolean }>();
  /** Connections already watched for exit. Avoid attaching again on reuse. */
  const watched = new WeakSet<EngineConnection>();
  /** Parked connections and scopes. Remove on take or release notification to prevent duplicate notifications. */
  const held = new WeakMap<EngineConnection, KeptScope>();

  /** Notify once when a parked connection leaves without take. Callback exceptions leave the table unchanged. */
  const notifyRelease = (connection: EngineConnection): void => {
    const scope = held.get(connection);
    if (!scope) return;
    held.delete(connection);
    try { options.onRelease?.(scope, connection); } catch { /* Ignore notification failures. */ }
  };

  const isBlocked = (scope: KeptScope): boolean => {
    for (const entry of blocks) {
      try { if (entry.match(scope)) return true; } catch { /* Treat predicate errors as nonblocking. */ }
    }
    return false;
  };

  /** Remove the entry and clear its timer only if it is still in the table. */
  const release = (key: string, entry: KeptEntry): void => {
    if (kept.get(key) === entry) kept.delete(key);
    clearTimeout(entry.timer);
  };

  const discard = (scope: KeptScope, connection: EngineConnection): Promise<void> => {
    const existing = closing.get(connection);
    if (existing) return existing.promise;
    for (const [key, entry] of [...kept]) if (entry.connection === connection) release(key, entry);
    notifyRelease(connection);
    const promise: Promise<void> = (async () => {
      try { await connection.close(); } catch { /* Ignore close failures and finish. */ }
    })().then(() => {
      if (closing.get(connection)?.promise === promise) closing.delete(connection);
    });
    closing.set(connection, { scope, promise });
    return promise;
  };

  const discardEntry = (key: string, entry: KeptEntry): Promise<void> => {
    release(key, entry);
    return discard(entry.scope, entry.connection);
  };

  const block = (match: (scope: KeptScope) => boolean): (() => void) => {
    const entry = { match };
    blocks.add(entry);
    return () => { blocks.delete(entry); };
  };

  const drain = async (match: (scope: KeptScope) => boolean): Promise<void> => {
    for (const [key, entry] of [...kept]) if (match(entry.scope)) void discardEntry(key, entry);
    const waits: Promise<void>[] = [];
    for (const item of closing.values()) if (match(item.scope)) waits.push(item.promise);
    await Promise.all(waits);
  };

  /**
   * Wait for closing connections holding the same engine threadId to exit. If a new process calls thread/resume before
   * the previous writer releases its lock, Codex rejects it with 'already has an active writer', failing immediate follow-ups and stalling the queue.
   * Close stdin, signal termination (SIGTERM/SIGKILL at 1/3 seconds for Codex and 5/8 for Claude) and await actual exit without a separate timeout.
   * Opening another connection while the old process lives risks the same lock failure. Stop waiting on cancellation, which the runner checks.
   */
  const settleClosing = async (threadId: string | undefined, signal?: AbortSignal): Promise<void> => {
    if (typeof threadId !== 'string') return;
    const waits: Promise<void>[] = [];
    for (const [connection, item] of closing) if (connection.threadId === threadId) waits.push(item.promise);
    if (!waits.length || signal?.aborted) return;
    diag(`take waits closing count=${waits.length}`);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>(resolve => { onAbort = resolve; signal?.addEventListener('abort', onAbort, { once: true }); });
    try { await Promise.race([Promise.all(waits), aborted]); }
    finally { if (onAbort) signal?.removeEventListener('abort', onAbort); }
  };

  return {
    async take(key, launch, threadId, signal) {
      const entry = kept.get(key);
      // With nothing to take, wait for any closing connection holding this thread before opening a new one.
      if (!entry) { await settleClosing(threadId, signal); return undefined; }
      release(key, entry);
      const connection = entry.connection;
      // Never reuse a parked connection for an ineligible launch configuration, such as a newly added user SessionEnd hook.
      const engine = entry.scope.engine;
      const nowAt = now();
      const age = secs(nowAt - entry.parkedAt);
      let fail: string | undefined;
      if (!launch.parkable) fail = 'not-parkable';
      else if (launch.fingerprint !== connection.fingerprint) fail = 'fingerprint';
      else if (!(typeof threadId === 'string' && typeof connection.threadId === 'string' && connection.threadId === threadId)) fail = 'thread';
      else if (!(nowAt <= entry.expiresAt)) fail = `expired age=${age}s`;
      else if (!connection.reusable()) fail = 'not-reusable';
      else if (connection.revalidate) {
        let ok: boolean;
        try { ok = (await connection.revalidate(signal)) === true; } catch { ok = false; }
        if (!ok) fail = 'revalidate';
        // Recheck for new blocks or an unusable connection after waiting.
        else if (isBlocked(entry.scope)) fail = 'blocked';
        else if (!connection.reusable()) fail = 'not-reusable';
      }
      if (fail === undefined) {
        held.delete(connection);
        return connection;
      }
      const [code, ...rest] = fail.split(' ');
      diag(`take ${code} engine=${engine}${rest.length ? ` ${rest.join(' ')}` : ''}`);
      await discard(entry.scope, connection);
      await settleClosing(threadId, signal);
      return undefined;
    },

    park(key, scope, launch, connection) {
      const previous = kept.get(key);
      if (previous) {
        release(key, previous);
        if (previous.connection !== connection) {
          diag(`park replaced previous engine=${previous.scope.engine}`);
          void discard(previous.scope, previous.connection);
        }
      }
      const engine = scope.engine;
      const reject = (code: string, extra = ''): void => {
        diag(`park ${code} engine=${engine}${extra}`);
        void discard(scope, connection);
      };
      if (!launch.parkable) return reject('not-parkable');
      if (!connection.reusable()) return reject('not-reusable');
      if (isBlocked(scope)) return reject('blocked');
      // Read available memory once for both the minimum check and idle duration.
      const mem = availableMemory();
      if (!(mem >= minAvailableBytes)) return reject('memory', ` mem=${Number.isFinite(mem) ? gib(mem) : 'unknown'}`);
      const chosenIdleMs = mem >= longIdleAvailableBytes ? longIdleMs : idleMs;
      // Count closures too. If they alone fill capacity, close the new connection. Otherwise evict the longest idle entries first.
      // Only connections evicted to make room by this park surrender their slots for this calculation (closingBefore predates eviction).
      // Count all earlier closures, including idle expiry, blocking, direct discard and eviction by a previous park.
      const closingBefore = closing.size;
      if (closingBefore >= max) return reject('full');
      while (kept.size + closingBefore >= max && kept.size > 0) {
        let oldestKey: string | undefined;
        let oldest: KeptEntry | undefined;
        for (const [entryKey, entry] of kept) {
          if (!oldest || entry.parkedAt < oldest.parkedAt) { oldestKey = entryKey; oldest = entry; }
        }
        if (oldestKey === undefined || !oldest) break;
        diag(`park evicted oldest engine=${oldest.scope.engine}`);
        void discardEntry(oldestKey, oldest);
      }
      const parkedAt = now();
      const entry: KeptEntry = {
        scope, launch, connection, parkedAt, expiresAt: parkedAt + chosenIdleMs,
        timer: setTimeout(() => {
          if (kept.get(key) === entry) {
            diag(`idle expired engine=${entry.scope.engine}`);
            void discardEntry(key, entry);
          }
        }, chosenIdleMs),
      };
      entry.timer.unref?.();
      kept.set(key, entry);
      held.set(connection, scope);
      // On engine exit, remove the entry and clear its timer. Subscribe once per connection and look up its entry at exit time.
      if (!watched.has(connection)) {
        watched.add(connection);
        const onClosed = () => {
          for (const [entryKey, current] of [...kept]) {
            if (current.connection !== connection) continue;
            diag(`idle exited engine=${current.scope.engine}`);
            release(entryKey, current);
          }
          notifyRelease(connection);
        };
        connection.closed.then(onClosed, onClosed);
      }
    },

    discard,
    block,
    drain,

    parked(sessionId) {
      const found: EngineConnection[] = [];
      for (const entry of kept.values()) if (entry.scope.sessionId === sessionId) found.push(entry.connection);
      return found;
    },

    async hold(match) {
      const unblock = block(match);
      try {
        await drain(match);
      } catch (error) {
        unblock();
        throw error;
      }
      return unblock;
    },
  };
}

/** Stable JSON with sorted keys. Preserve array order, omit undefined fields and throw on functions, symbols or bigints. */
function stableJson(value: unknown, path: unknown[]): string {
  if (value === undefined || value === null) return 'null';
  switch (typeof value) {
    case 'string': case 'boolean': return JSON.stringify(value);
    case 'number': return JSON.stringify(value);
    case 'function': case 'symbol': case 'bigint':
      throw new Error(/* i18n-keep: Internal invariant error never shown to users */ `지문에 넣을 수 없는 값(${typeof value})이야.`);
    default: break;
  }
  const object = value as Record<string, unknown>;
  if (path.includes(object)) throw new Error(/* i18n-keep: Internal invariant error never shown to users */ '지문에 넣을 값이 순환해.');
  if (typeof (object as { toJSON?: unknown }).toJSON === 'function') {
    return stableJson((object as { toJSON(): unknown }).toJSON(), [...path, object]);
  }
  const next = [...path, object];
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item, next)).join(',')}]`;
  const parts: string[] = [];
  for (const key of Object.keys(object).sort()) {
    const item = object[key];
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableJson(item, next)}`);
  }
  return `{${parts.join(',')}}`;
}

/** Fingerprint as SHA-256 hex of key-sorted JSON. Omit undefined fields and throw on functions. */
export function fingerprintOf(spec: unknown): string {
  return createHash('sha256').update(stableJson(spec, [])).digest('hex');
}
