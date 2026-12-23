import { dateKey } from './util.js';

const ONE_SECOND = 1000;

/** Refresh Today and Yesterday separators when the date changes while running. Return a cleanup function. */
export function wireDateRollover(rerender: () => void): () => void {
  let seen = dateKey(new Date().toISOString());
  let timer: number | undefined;
  const check = () => {
    const now = dateKey(new Date().toISOString());
    if (now === seen) return;
    seen = now;
    rerender();
  };
  const arm = () => {
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    timer = window.setTimeout(() => { check(); arm(); }, Math.max(ONE_SECOND, midnight - now.getTime() + ONE_SECOND));
  };
  // Sleep may delay timers. Repeat the same check on wake and reschedule.
  const wake = () => {
    if (document.visibilityState === 'hidden') return;
    check();
    window.clearTimeout(timer);
    arm();
  };
  arm();
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('focus', wake);
  };
}
