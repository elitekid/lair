// Pure speech onset detection for continuous listening without DOM or Node dependencies.
// Detect onset when at least 10 of the last 17 frames (about 0.3 of 0.5 seconds) contain speech with an in-range zero-crossing rate.
// Filter keystrokes (one or two frames), hiss and wind (high crossing rate) and low hum (low rate). Avoid per-frame allocations.

const WINDOW = 17;
const NEEDED = 10;

export const VOICED_ZCR_MIN = 0.01;
export const VOICED_ZCR_MAX = 0.35;

export interface VoiceGate {
  /** Circular buffer of speech flags for the latest 17 frames. */
  spoken: Uint8Array;
  /** Next write position. */
  at: number;
  /** Speech frame count in the buffer. */
  count: number;
}

export function newVoiceGate(): VoiceGate {
  return { spoken: new Uint8Array(WINDOW), at: 0, count: 0 };
}

export function resetVoiceGate(g: VoiceGate): void {
  g.spoken.fill(0);
  g.at = 0;
  g.count = 0;
}

/** Add one frame and return true on confirmed onset. voiced indicates speech with an in-range zero-crossing rate. */
export function feedVoiceGate(g: VoiceGate, voiced: boolean): boolean {
  const value = voiced ? 1 : 0;
  g.count += value - g.spoken[g.at];
  g.spoken[g.at] = value;
  g.at = g.at + 1 === WINDOW ? 0 : g.at + 1;
  return g.count >= NEEDED;
}

/** Zero-crossing rate (0 to 1) over samples[start, start+length). Return zero for lengths below two. */
export function zeroCrossRate(samples: Float32Array, start: number, length: number): number {
  if (length < 2) return 0;
  let crossings = 0;
  let previous = samples[start];
  for (let index = start + 1; index < start + length; index++) {
    const value = samples[index];
    if ((previous < 0) !== (value < 0)) crossings++;
    previous = value;
  }
  return crossings / (length - 1);
}

/** Median of levels[from..] for speech intensity, or zero if empty. */
export function medianLevel(levels: number[], from: number): number {
  const count = levels.length - Math.max(0, from);
  if (count <= 0) return 0;
  const sorted = levels.slice(Math.max(0, from)).sort((a, b) => a - b);
  return sorted[count >> 1];
}
