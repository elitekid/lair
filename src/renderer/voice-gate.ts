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

// Silence that ends a voice chat utterance, judged from what has been transcribed so far.
export const QUIET_DEFAULT_MS = 1500;
const QUIET_DONE_MS = 800;
const QUIET_OPEN_MS = 3000;
// Connectives, particles and hesitations after which a speaker usually goes on.
const OPEN_END = /(?:,|고|서|면|며|는데|은데|던데|니까|지만|거나|랑|그리고|그래서|근데|그런데|그러니까|(?:^|[^가-힣])(?:음|어|그)|\b(?:and|but|so|because|or|then|the|a|an|to|of|um|uh))$/i;
const DONE_END = /(?:[.?!。？！]|다|요|까|죠|네|줘|해|래|봐|자)$/;

/** Wait less after a finished sentence and longer after an unfinished one. */
export function voiceQuietMs(text: string): number {
  const said = text.trim();
  if (!said) return QUIET_DEFAULT_MS;
  // Transcripts often close a fragment with a period, so look for an open ending without it.
  if (OPEN_END.test(said.replace(/[.…\s]+$/, ''))) return QUIET_OPEN_MS;
  return DONE_END.test(said) ? QUIET_DONE_MS : QUIET_DEFAULT_MS;
}

/** Whether most neighbouring word pairs of the heard text were read. A single word counts only against a very short reading, so "stop" still interrupts a long one. */
function wordEcho(heard: string, spoken: string): boolean {
  const words = (text: string) => text.toLowerCase().replace(/’/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  const said = words(heard);
  const source = words(spoken);
  if (said.length < 2) return said.length === 1 && source.length <= 3 && source.includes(said[0]);
  const read = ` ${source.join(' ')} `;
  let found = 0;
  for (let at = 0; at < said.length - 1; at++) if (read.includes(` ${said[at]} ${said[at + 1]} `)) found++;
  // A command often repeats a few words of the sentence ("merge the branch now"), so require most pairs.
  if (found / (said.length - 1) >= 0.7) return true;
  // Code names and compounds come back split or joined differently ("voiceChat", "type check"), so also compare the letters run together.
  const letters = said.join('').replace(/'/g, '');
  const run = source.join('').replace(/'/g, '');
  if (letters.length < 8) return false;
  let shared = 0;
  for (let at = 0; at < letters.length - 3; at++) if (run.includes(letters.slice(at, at + 4))) shared++;
  return shared / (letters.length - 3) >= 0.85;
}

/** Whether speech heard during playback is the played sentence picked up by the microphone. */
export function voiceEcho(heard: string, spoken: string): boolean {
  // Pairs of letters occur in almost any long English sentence, so spaced Latin text is compared by words.
  if (/\p{Script=Latin}/u.test(heard) && !/\p{Script=Hangul}/u.test(heard)) return wordEcho(heard, spoken);
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const said = plain(heard);
  const source = plain(spoken);
  if (said.length < 4) return said.length > 1 && source.includes(said);
  let found = 0;
  for (let at = 0; at < said.length - 1; at++) if (source.includes(said.slice(at, at + 2))) found++;
  return found / (said.length - 1) >= 0.6;
}
