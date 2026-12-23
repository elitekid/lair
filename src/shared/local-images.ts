// Pure helper for finding local images in Markdown replies.
// Match markdown.ts data-local-image handling by requiring a nonempty address without a scheme such as http: or data:.
// Use the marked lexer with the same inline extension and options as chat-ref.ts to ignore ![..](..) in fenced and inline code.
import { Marked } from 'marked';
import { chatRefExtension } from './chat-ref';

/** Maximum local images per reply, matching the thumbnail limit in chat.ts. */
export const REPLY_IMAGE_LIMIT = 12;

export interface LocalImageRef { src: string; alt: string }

type Token = { type: string; href?: unknown; text?: unknown; title?: unknown; tokens?: unknown; items?: unknown; header?: unknown; rows?: unknown };

let marked: Marked | null = null;

/** Detect schemes in external and data URLs as renderer.image does in markdown.ts. */
function hasScheme(src: string): boolean {
  return /^[a-z][a-z0-9+.-]+:/i.test(src);
}

/**
 * Return up to limit local images in document order. alt matches data-alt and falls back to the title.
 * Return an empty array without creating a lexer if the text lacks "![".
 */
export function findLocalImages(text: string, limit = REPLY_IMAGE_LIMIT): LocalImageRef[] {
  if (typeof text !== 'string' || !text.includes('![') || limit < 1) return [];
  const found: LocalImageRef[] = [];
  const visit = (tokens: unknown): boolean => {
    if (!Array.isArray(tokens)) return false;
    for (const value of tokens) {
      if (!value || typeof value !== 'object') continue;
      const token = value as Token;
      if (token.type === 'image') {
        const src = String(token.href || '');
        if (src && !hasScheme(src)) {
          found.push({ src, alt: String(token.text || token.title || '') });
          if (found.length >= limit) return true;
        }
      }
      if (visit(token.tokens) || visit(token.items) || visit(token.header)) return true;
      if (Array.isArray(token.rows)) for (const row of token.rows) if (visit(row)) return true;
    }
    return false;
  };
  try {
    marked ??= new Marked({ extensions: [chatRefExtension], breaks: true, gfm: true, async: false });
    visit(marked.lexer(text));
  } catch { /* Treat unparseable text as having no images. */ }
  return found;
}
