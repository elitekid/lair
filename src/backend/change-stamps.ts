// The service spreads fields() into snapshots and remote headers so clients know when to reload shared memory and rules.
// Start the rules counter at startup time in ms and increment it to avoid reusing stale values after restart or reconnect.
// Preserve the shared memory counter's initial zero and omit it while zero.

import { EXPIRY_TIMER_MAX_DELAY_MS } from '../shared/common-memory';
import type { ChangeStampFields } from '../shared/common-memory-types';

export type { ChangeStampFields };

/** Increment shared memory once at expiry so older windows and phones unaware of expiration reload even without writes. */
export interface ExpiryEdge {
  /** ISO timestamp of the next memory expiration. */
  next(): string | undefined;
  /** Notify clients of a new snapshot after incrementing. */
  notify(): void;
  /** True during shutdown. If awakened then, skip store reads and rescheduling. The unref timer permits exit. */
  closed(): boolean;
}

export function createChangeStamps(start: number = Date.now(), edge?: ExpiryEdge) {
  let commonMemory = 0;
  // Count expiry increments separately. Clients handling expiry locally use commonMemory - edges as the write counter.
  let edges = 0;
  let rules = start;
  // Keep one expiry timer. Mark changes and reschedule once on the next fields() call to avoid querying on every change.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stale = true;
  let disposed = false;
  const disarm = () => { if (timer) clearTimeout(timer); timer = undefined; };
  const arm = () => {
    stale = false;
    disarm();
    if (!edge || disposed || edge.closed()) return;
    let next: string | undefined;
    try { next = edge.next(); } catch { return; }
    const at = next ? Date.parse(next) : NaN;
    if (!Number.isFinite(at)) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || edge.closed()) return;
      // Reschedule without incrementing if the timer reached its maximum delay (about 24.8 days).
      if (Date.now() >= at) { commonMemory++; edges++; stale = true; try { edge.notify(); } catch { /* Retry notification on the next change. */ } }
      else arm();
    }, Math.min(EXPIRY_TIMER_MAX_DELAY_MS, Math.max(0, at - Date.now() + 50)));
    timer.unref?.();
  };
  return {
    /** Reload candidate state and the memory panel on shared memory changes. Count expiry-only changes as edges so newer clients skip reloading. */
    memoryChanged(edge?: boolean): void { commonMemory++; if (edge) edges++; stale = true; },
    /** Refresh the visible rules panel when shared rules, instruction files or memory files change. */
    rulesChanged(): void { rules++; },
    /** Always include the rules counter. Reschedule expiry only on the first call after memory changes. */
    fields(): ChangeStampFields {
      if (stale) arm();
      return { ...(commonMemory ? { commonMemoryStamp: commonMemory } : {}), ...(edges ? { commonMemoryEdges: edges } : {}), rulesStamp: rules };
    },
    /** Cancel the expiry timer permanently on confirmed shutdown. */
    dispose(): void { disposed = true; disarm(); },
  };
}

export type ChangeStamps = ReturnType<typeof createChangeStamps>;
