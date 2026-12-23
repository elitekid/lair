// Desktop preload strips ipc-errors.ts wire markers from main-process rejection messages and localizes the text.
// contextBridge drops custom Error properties. Map localized messages to wire text here for renderer wireOfError lookups.
import { isWireText, MARKED_MESSAGE, wireLocal, type WireText } from '../shared/i18n/wire';

/** Mark conflicting wire texts for one message as null so the UI keeps a single string. Evict oldest first. */
const recentWire = new Map<string, WireText | null>();
const RECENT_MAX = 32;

function remember(message: string, i18n: WireText): void {
  const known = recentWire.get(message);
  const next = known === undefined || (known && JSON.stringify(known) === JSON.stringify(i18n)) ? i18n : null;
  recentWire.delete(message);
  recentWire.set(message, next);
  if (recentWire.size > RECENT_MAX) recentWire.delete(recentWire.keys().next().value as string);
}

/** Strip the marker, localize the message and remember its wire text. Return unmarked messages unchanged. */
export function localizeMarkedMessage(message: string): string {
  let i18n: WireText | undefined;
  const text = message.replace(MARKED_MESSAGE, (_whole, json: string, sentence: string) => {
    let parsed: unknown;
    try { parsed = JSON.parse(json); } catch { return sentence; }
    if (isWireText(parsed)) i18n = parsed;
    return wireLocal(parsed, sentence);
  });
  if (i18n) remember(text, i18n);
  return text;
}

/** Look up wire text by renderer error message. Return undefined for unknown or ambiguous messages. */
export const wireOfMarkedMessage = (message: string): WireText | undefined => recentWire.get(message) ?? undefined;
