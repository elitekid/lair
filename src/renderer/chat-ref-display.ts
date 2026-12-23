import { CHAT_REF_SOURCE } from '../shared/chat-ref.js';
import { t } from '../shared/i18n/chat.js';

// Hide only whitespace-delimited references. Preserve matching text in URL paths and queries.
const BARE_CHAT_REF = /(^|\s)([("'`\[]*)chat:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=[)"'`\],.!?;:]*(?:\s|$))/g;

const DISPLAY_REF = new RegExp(`https?://[^\\s]+|${CHAT_REF_SOURCE}`, 'g');

export function hideBareChatRefs(text: string): string {
  return text.replace(BARE_CHAT_REF, (_ref, space: string, opening: string) => `${space}${opening}@…`);
}

/** Apply only to displayed text. Save, copy and send the original to the engine. */
export function chatRefDisplay(text: string): string {
  if (!text.includes('chat:')) return text;
  const titled = text.replace(DISPLAY_REF, (match, title?: string) => {
    if (title === undefined) return match;
    return `@${title.replace(/\\([\\[\]])/g, '$1') || t('chat.ref.untitled')}`;
  });
  return hideBareChatRefs(titled);
}
