/**
 * Split large replies into messages. Browser WebSockets cannot report bytes received within a message,
 * so each arriving part signals progress on slow connections.
 */
export const REPLY_PART_MIN = 65536;
export const REPLY_PART_SIZE = 32768;

export function replyParts(id: string, text: string): string[] | null {
  if (text.length <= REPLY_PART_MIN) return null;
  const n = Math.ceil(text.length / REPLY_PART_SIZE);
  const parts: string[] = [];
  // JSON.stringify escapes lone surrogates, so rejoining the parts restores even a split surrogate pair.
  for (let i = 0; i < n; i++) {
    parts.push(JSON.stringify({ t: 'reply-part', id, i, n, d: text.slice(i * REPLY_PART_SIZE, (i + 1) * REPLY_PART_SIZE) }));
  }
  return parts;
}
