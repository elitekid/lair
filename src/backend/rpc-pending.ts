/** One pending RPC. Call resolve or reject on response. The caller supplies a per-request timeout timer. */
export interface PendingCall<V = unknown> { resolve(value: V): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> }

/**
 * Map engine request IDs to pending promises. Handle only ID allocation, registration, removal by ID and per-request timer cleanup.
 * Callers choose ID format, timeout policy, post-send callbacks, whether, when and how to reject at shutdown, response error data and late response handling.
 */
export class PendingCalls<K, V = unknown> {
  private readonly calls = new Map<K, PendingCall<V>>();
  private sequence = 0;
  /** Next sequential ID starting at 1. */
  next(): number { return ++this.sequence; }
  add(id: K, call: PendingCall<V>): void { this.calls.set(id, call); }
  /** Remove and return the pending entry after clearing its timer, or undefined if absent. */
  take(id: K): PendingCall<V> | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    this.calls.delete(id);
    clearTimeout(call.timer);
    return call;
  }
  /** Remove only the entry, as in a timeout callback whose timer already fired. */
  forget(id: K): void { this.calls.delete(id); }
  /** Clear all pending timers, reject each entry with the supplied error if present, then empty the table. */
  clear(error?: Error): void {
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      if (error) call.reject(error);
    }
    this.calls.clear();
  }
}
