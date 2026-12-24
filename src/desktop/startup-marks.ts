// Tell the backend's startup record what only the desktop sees: first paint, first usable screen, pauses of the screen and of this process, and memory of the whole app.
import { app } from 'electron';
import { watchStalls } from '../backend/stall-watch';
import { STARTUP_WATCH_MS, type StartupMark } from '../shared/startup-record';

let post: ((mark: StartupMark) => void) | undefined;
let stopWatch: (() => void) | undefined;
const seen = new Set<string>();

function once(name: 'first-paint' | 'input-ready'): void {
  if (!post || seen.has(name)) return;
  seen.add(name);
  post({ name, at: Date.now() });
}

export const startupMarks = {
  /** "process start:app code start" for the backend. */
  clock(appCodeAt: number): string {
    const created = process.getCreationTime();
    return `${Math.min(Math.round(created ?? appCodeAt), appCodeAt)}:${appCodeAt}`;
  },
  /** Send marks here until the watch ends. */
  attach(send: (mark: StartupMark) => void): void { post = send; },
  /** The backend is ready. Watch from here. */
  watch(): void {
    if (!post || stopWatch) return;
    stopWatch = watchStalls(STARTUP_WATCH_MS, (at, ms) => post?.({ name: 'stall', place: 'main', at, ms }), () => {
      post?.({ name: 'memory', bytes: app.getAppMetrics().reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0) });
      post = undefined;
    });
  },
  /** The backend that kept the record is gone. */
  stop(): void { stopWatch?.(); post = undefined; },
  firstPaint(): void { once('first-paint'); },
  inputReady(): void { once('input-ready'); },
  screenStall(at: unknown, ms: unknown): void {
    if (Number.isSafeInteger(at) && Number.isSafeInteger(ms)) post?.({ name: 'stall', place: 'screen', at: at as number, ms: ms as number });
  },
};
