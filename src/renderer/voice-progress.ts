// What voice chat says while a run is still working: the first sentence of the newest progress line. Lines that
// arrive while it cannot speak are not queued, only the newest one is said, and never the same one twice.
import type { Turn } from '../shared/contracts.js';
import { latestProgress } from '../logic/narration.js';

export const letters = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '');

/** A run silent this long is told to be still working. */
export const STILL_WORKING_MS = 45_000;

export interface ProgressSpeech {
  readonly turnId: string;
  /** Letters of the sentences already said. */
  readonly said: Set<string>;
  /** The user stopped one: no more of them for this turn. The finished reply is still read. */
  quiet: boolean;
  /** When something was last said for this turn; 0 before the first. */
  at: number;
  /** How long a silent run lasts before saying it still works. Doubles each time. */
  patience: number;
  /** The line last looked at, kept so rendering does not parse the reply again. */
  seen: string;
  sentence: string;
}

export const progressSpeech = (turnId: string): ProgressSpeech => ({ turnId, said: new Set(), quiet: false, at: 0, patience: STILL_WORKING_MS, seen: '', sentence: '' });

/** The sentence to say now, or ''. heard: letters of reply text already handed to the voice. */
export function progressSentence(state: ProgressSpeech, turn: Turn, closed: boolean, heard: string, sentencesOf: (markdown: string) => string[]): string {
  const seen = `${closed}:${turn.activity?.length ?? 0}:${turn.activity?.at(-1)?.detail?.length ?? 0}:${turn.reply}`;
  if (seen !== state.seen) {
    state.seen = seen;
    const line = latestProgress(turn, closed);
    state.sentence = line ? sentencesOf(line)[0] ?? '' : '';
  }
  const key = letters(state.sentence);
  return key && !state.said.has(key) && !heard.includes(key) ? state.sentence : '';
}
