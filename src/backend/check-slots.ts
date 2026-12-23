// Limit concurrent engine and additional account checks at startup.
// Register checks in the active map before waiting for a slot. Use promote to bypass the queue when a user joins a check.

/** Initial startup concurrency limit, pending measurement. */
export const BOOT_CHECK_LIMIT = 3;

export interface CheckSlots {
  /** Run task once a slot is available and release it afterward. AbortError indicates cancellation while waiting. */
  run<T>(key: string, signal: AbortSignal, task: () => Promise<T>): Promise<T>;
  /** Start a queued key immediately without a slot when a user joins the check. */
  promote(key: string): void;
  /** On shutdown reject all waiters with AbortError and reject future run calls immediately. */
  clear(): void;
}

export function createCheckSlots(limit = BOOT_CHECK_LIMIT): CheckSlots {
  let used = 0;
  let closed = false;
  const queue: Array<{ key: string; start: (counted: boolean) => void; stop: () => void }> = [];
  const abortError = () => Object.assign(new Error(/* i18n-keep: internal AbortError localized by the check handler */ '상태 확인을 멈췄어.'), { name: 'AbortError' });
  const next = () => {
    const waiter = queue.shift();
    if (waiter) waiter.start(true); else used -= 1;
  };
  return {
    async run(key, signal, task) {
      if (closed || signal.aborted) throw abortError();
      let counted = true;
      if (used >= limit) {
        counted = await new Promise<boolean>((resolve, reject) => {
          const onAbort = () => { remove(); reject(abortError()); };
          const remove = () => { const at = queue.indexOf(entry); if (at >= 0) queue.splice(at, 1); signal.removeEventListener('abort', onAbort); };
          const entry = { key, start: (taken: boolean) => { remove(); resolve(taken); }, stop: onAbort };
          signal.addEventListener('abort', onAbort, { once: true });
          queue.push(entry);
        });
      } else used += 1;
      // A slot handed down the queue is already counted. Promoted tasks consume no slot.
      try { return await task(); } finally { if (counted) next(); }
    },
    promote(key) {
      for (const waiter of queue.filter(item => item.key === key)) waiter.start(false);
    },
    clear() {
      closed = true;
      for (const waiter of [...queue]) waiter.stop();
    },
  };
}
