export const RELAY_FAST_MS = 30;
export const RELAY_SAME_MS = 100;
export const RELAY_MS = 1000;
export const RELAY_RETRY_MS = 3000;

const RELAY_LIVE_MS = 40;
const RELAY_ACTIVE_MS = 2000;
const RELAY_FRAME_MS = 1000 / 12;

/** Without recent input, cap moving images at 12 frames per second including transfer and decoding. */
export function relayCaptureDelay(startedAt: number, fast: boolean, same: number, inputAt: number): number {
  if (fast) return RELAY_FAST_MS;
  if (same) return Math.min(RELAY_MS, RELAY_SAME_MS * 2 ** (same - 1));
  if (Date.now() - inputAt < RELAY_ACTIVE_MS) return RELAY_LIVE_MS;
  return Math.max(0, Math.ceil(RELAY_FRAME_MS - (performance.now() - startedAt)));
}
