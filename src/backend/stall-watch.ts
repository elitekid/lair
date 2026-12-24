// Notice when this process stopped responding, by how late a short timer fires.
import { STARTUP_STALL_MS } from '../shared/startup-record';

const TICK_MS = 50;

/** Report every pause over the limit for `forMs`, then call `done`. `tick` runs after each check. The returned function stops early without `done`. */
export function watchStalls(forMs: number, stalled: (at: number, ms: number) => void, done: () => void, tick?: () => void): () => void {
  const until = performance.now() + forMs;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    // The pause began somewhere within the tick before it. Take the middle.
    const ms = Math.round(now - last - TICK_MS / 2);
    last = now;
    if (ms > STARTUP_STALL_MS) stalled(Date.now() - ms, ms);
    tick?.();
    if (now < until) return;
    clearInterval(timer);
    done();
  }, TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
