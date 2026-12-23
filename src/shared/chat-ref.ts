// Chat reference syntax @[title](chat:lowercaseUUID).
// The composer inserts references, the runner resolves them and messages and replies render chips. Both use the same marked Lexer inline extension
// to exclude fenced blocks, indented code and inline code delimited by multiple backticks.
import { Marked, type TokenizerExtension } from 'marked';
import { MCP_MENTION_SOURCE } from './mcp-mention';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const CHAT_REF_SOURCE = `@\\[((?:\\\\[\\\\\\[\\]]|[^\\\\\\[\\]\\n])*)\\]\\(chat:(${UUID})\\)`;
const REF_START = new RegExp(`^${CHAT_REF_SOURCE}`);
const REF_ANY = new RegExp(CHAT_REF_SOURCE, 'g');
const MCP_MENTION_ANY = new RegExp(MCP_MENTION_SOURCE, 'g');

export interface ChatRefTarget { title: string; id: string }
export type ChatRefPiece = { text: string } | ChatRefTarget;

const unescapeTitle = (value: string): string => value.replace(/\\([\\[\]])/g, '$1');

/** Composer reference. Escape backslashes and square brackets in titles with a backslash and replace line breaks with spaces. */
export function chatRefText(title: string, id: string): string {
  const clean = title.replace(/\s*[\r\n]+\s*/g, ' ').replace(/[\\[\]]/g, '\\$&');
  return `@[${clean}](chat:${id})`;
}

/** marked inline extension. The UI supplies the renderer in markdown.ts. */
export const chatRefExtension: TokenizerExtension = {
  name: 'chatRef',
  level: 'inline',
  start: (src: string) => { const at = src.indexOf('@['); return at < 0 ? undefined : at; },
  tokenizer(src: string) {
    const match = REF_START.exec(src);
    if (!match) return undefined;
    return { type: 'chatRef', raw: match[0], title: unescapeTitle(match[1]), id: match[2] };
  },
};

/** Walk tokens in text order, including paragraphs, lists, quotes, tables and emphasis. */
function walk(tokens: unknown, visit: (token: { type: string; [key: string]: unknown }) => void): void {
  if (!Array.isArray(tokens)) return;
  for (const token of tokens) {
    if (!token || typeof token !== 'object') continue;
    const item = token as { type: string; tokens?: unknown; items?: unknown; header?: unknown; rows?: unknown };
    visit(item);
    walk(item.tokens, visit);
    walk(item.items, visit);
    walk(item.header, visit);
    if (Array.isArray(item.rows)) for (const row of item.rows) walk(row, visit);
  }
}

function lex(text: string, extension: TokenizerExtension): { type: string; [key: string]: unknown }[] {
  const out: { type: string; [key: string]: unknown }[] = [];
  try {
    const marked = new Marked({ extensions: [extension], breaks: true, gfm: true, async: false });
    walk(marked.lexer(text), token => { if (token.type === 'chatRef') out.push(token); });
  } catch { /* Treat parse failures as no references. */ }
  return out;
}

/** Return references outside code in source order, preserving repeated IDs. */
export function parseChatRefs(text: string): ChatRefTarget[] {
  if (!text.includes('@[')) return [];
  return lex(text, chatRefExtension).map(token => ({ title: String(token.title), id: String(token.id) }));
}

export function hasChatRef(text: string): boolean {
  return parseChatRefs(text).length > 0;
}

/** Private-use marker (U+E000 plus candidate index) supports 6,400 values per digit. */
// Two private-use characters encode a base-6400 index, avoiding practical candidate limits and preserving trailing text.
const MARK_BASE = 0xE000;
const MARK_RADIX = 6400;
const MARK_START = /[\uE000-\uF8FF]{2}@\[/;
const MARK_REF = new RegExp(`^([\\uE000-\\uF8FF])([\\uE000-\\uF8FF])${CHAT_REF_SOURCE}`);

/**
 * For request bubbles, split only at references while preserving source text. Prefix candidates with two private-use index characters and run the same Lexer extension.
 * Split original positions only for recognized indices. Preserve backticks, tildes, indentation and newlines used for code detection.
 */
export function splitChatRefs(text: string): ChatRefPiece[] {
  if (!text.includes('@[')) return text ? [{ text }] : [];
  const found: { at: number; raw: string; title: string; id: string }[] = [];
  let marked = '';
  let last = 0;
  for (const match of text.matchAll(REF_ANY)) {
    const at = match.index ?? 0;
    // An odd run of preceding backslashes escapes @. Inserting markers would break the escape.
    let slashes = 0;
    while (at - 1 - slashes >= 0 && text[at - 1 - slashes] === '\\') slashes += 1;
    if (slashes % 2 === 1) continue;
    marked += text.slice(last, at) + String.fromCharCode(MARK_BASE + Math.floor(found.length / MARK_RADIX), MARK_BASE + found.length % MARK_RADIX);
    last = at;
    found.push({ at, raw: match[0], title: unescapeTitle(match[1]), id: match[2] });
  }
  if (!found.length) return [{ text }];
  marked += text.slice(last);
  const hold: TokenizerExtension = {
    name: 'chatRef', level: 'inline',
    start: (src: string) => { const at = src.search(MARK_START); return at < 0 ? undefined : at; },
    tokenizer(src: string) {
      const match = MARK_REF.exec(src);
      if (!match) return undefined;
      const index = (match[1].charCodeAt(0) - MARK_BASE) * MARK_RADIX + match[2].charCodeAt(0) - MARK_BASE;
      return index < found.length ? { type: 'chatRef', raw: match[0], index } : undefined;
    },
  };
  const real = new Set(lex(marked, hold).map(token => Number(token.index)));
  const pieces: ChatRefPiece[] = [];
  let cursor = 0;
  found.forEach((item, index) => {
    if (!real.has(index)) return;
    if (item.at > cursor) pieces.push({ text: text.slice(cursor, item.at) });
    pieces.push({ title: item.title, id: item.id });
    cursor = item.at + item.raw.length;
  });
  if (cursor < text.length) pieces.push({ text: text.slice(cursor) });
  return pieces;
}

/** Replace references with @title for surfaces such as automatic chat titles that should hide raw IDs. */
export function chatRefPlain(text: string): string {
  // Keep only the name from MCP references @[name](mcp:id) in chat titles and queue text.
  return splitChatRefs(text).map(piece => 'text' in piece ? piece.text : `@${piece.title}`).join('')
    .replace(MCP_MENTION_ANY, (_whole, name: string) => `@${unescapeTitle(name)}`);
}
