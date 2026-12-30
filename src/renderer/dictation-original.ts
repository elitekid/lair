// After composer dictation inserts cleaned-up text, the notice above the input offers the words as heard.
// The offer lasts only while that input still holds exactly what was inserted.
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';

interface Offer {
  /** Input identity (keptKey in dictation.ts). Other conversations do not show the offer. */
  chat: string;
  /** Whole input value right after insertion. */
  value: string;
  /** Position of the inserted text within value. */
  start: number;
  text: string;
  original: string;
  /** The user asked to see the original. */
  open: boolean;
}

let offer: Offer | null = null;

/** Sending ends the offer even when the send is held and the input keeps its text. */
export function dropOriginalOffer(): void { offer = null; }

/** Call right after inserting text at or just after from (a separating space may precede it). */
export function offerOriginal(chat: string, field: HTMLTextAreaElement | HTMLInputElement, from: number, text: string, original: string): void {
  offer = null;
  if (!original || original === text) return;
  const start = field.value.indexOf(text, from);
  if (start < 0 || start - from > 1) return;
  offer = { chat, value: field.value, start, text, original, open: false };
}

/** Notice for the input currently shown, or null. replace swaps [start, end) of that input for the original. */
export function originalNote(chat: string, value: string, redraw: () => void, replace: (start: number, end: number, original: string) => void) {
  const shown = offer;
  if (!shown || shown.chat !== chat) return null;
  // Sending or editing changes the value.
  if (value !== shown.value) { offer = null; return null; }
  const close = { label: commonText('common.close'), run: () => { offer = null; redraw(); } };
  if (!shown.open) {
    return { text: composerText('composer.dict.tidied'), second: close,
      action: { label: composerText('composer.dict.showOriginal'), run: () => { shown.open = true; redraw(); } } };
  }
  return { text: composerText('composer.dict.originalText', { text: shown.original }), full: true, second: close,
    action: { label: composerText('composer.dict.useOriginal'), run: () => {
      offer = null;
      replace(shown.start, shown.start + shown.text.length, shown.original);
      redraw();
    } } };
}
