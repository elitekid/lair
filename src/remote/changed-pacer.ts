/**
 * Throttle notifications per key to one per interval with leading and trailing delivery.
 * Send immediately for a new key and start a timer. Keep only the latest notification while it runs.
 * On expiry, send any pending notification and restart the timer, or drop the entry. New arrivals never postpone delivery.
 * Only the sender and interval are required. dispose cancels all timers and discards pending notifications.
 */
export interface ChangedPacer<T> {
  push(key: string, message: T): void;
  dispose(): void;
}

/** Change notification interval in milliseconds shared by the remote gateway and local window. */
export const CHANGED_PACE_MS = 250;

/** Global changes without a session ID fire immediately, then deliver the latest every 500 ms during bursts. */
export const GLOBAL_CHANGED_PACE_MS = 500;

interface Slot<T> {
  timer: ReturnType<typeof setTimeout>;
  pending: { message: T } | null;
}

export function createChangedPacer<T>(send: (message: T) => void, intervalMs: number): ChangedPacer<T> {
  const slots = new Map<string, Slot<T>>();

  const arm = (key: string, slot: Slot<T>): void => {
    slot.timer = setTimeout(() => {
      if (slots.get(key) !== slot) return;
      const next = slot.pending;
      if (!next) { slots.delete(key); return; }
      slot.pending = null;
      arm(key, slot);
      send(next.message);
    }, intervalMs);
    slot.timer.unref?.();
  };

  return {
    push(key, message) {
      const slot = slots.get(key);
      if (slot) { slot.pending = { message }; return; }
      const created: Slot<T> = { timer: undefined as unknown as ReturnType<typeof setTimeout>, pending: null };
      slots.set(key, created);
      arm(key, created);
      send(message);
    },
    dispose() {
      for (const slot of slots.values()) clearTimeout(slot.timer);
      slots.clear();
    },
  };
}
