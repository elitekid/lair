import { Buffer } from 'node:buffer';

// The cross-origin canvas preview document cannot inherit the app's thin scrollbar rules.
// Insert a style near the start of the HTML response after any doctype, <html> and <head> opening tags.
// Declaring @layer first gives all page layers and unlayered rules precedence.
// Appending would override page layers and change selectors such as body>*:last-child by adding a final body child.
// Preserve standards mode and explicit html and head attributes. The UTF-8 Content-Type makes meta charset placement irrelevant.
// Omit scrollbar-width and scrollbar-color because Chromium on Windows would ignore ::-webkit-scrollbar styling.
// Inherit track and corner backgrounds. Transparency exposes a 6px white preview strip on dark pages.
// Chromium uses body scrollbar styles for the document, including its background. Pages coloring only html retain the white strip.
export const CANVAS_SCROLLBAR_STYLE: Buffer = Buffer.from('<style>@layer lair-canvas-scrollbar{*::-webkit-scrollbar{width:6px;height:6px}*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background-color:inherit}*::-webkit-scrollbar-thumb{background:rgba(128,128,128,.55);border-radius:3px}*::-webkit-scrollbar-thumb:hover{background:rgba(128,128,128,.8)}}</style>', 'utf8');

export function canvasStyleFor(type: string): Buffer | null {
  return type.toLowerCase().startsWith('text/html') ? CANVAS_SCROLLBAR_STYLE : null;
}

/** Prefix byte count to scan for the insertion point. */
export const CANVAS_STYLE_SCAN = 1024;

/**
 * Find the insertion byte offset in head (up to CANVAS_STYLE_SCAN bytes). complete indicates the entire file is present.
 * Skip any BOM, doctype, <html …> and <head …> in order, including closing angle brackets and intervening whitespace and comments.
 * Inserting before an explicit <head> creates an implicit attribute-free head and loses the explicit attributes.
 * Return null to skip insertion if an incomplete prefix ends before a decision or within a comment or tag.
 */
export function canvasStyleOffset(head: Uint8Array, complete: boolean): number | null {
  const text = Buffer.from(head.buffer, head.byteOffset, head.byteLength).toString('latin1');
  const space = ' \t\r\n\f';
  /** Return 1 for a case-insensitive literal match at pos, 0 for a mismatch and -1 for an inconclusive truncated prefix. */
  const match = (literal: string, pos: number): number => {
    const part = text.slice(pos, pos + literal.length).toLowerCase();
    if (part === literal) return 1;
    if (part.length < literal.length && literal.startsWith(part)) return complete ? 0 : -1;
    return 0;
  };
  /** Skip whitespace and comments. Return null on an incomplete prefix boundary or unterminated comment. */
  const skip = (from: number): number | null => {
    let pos = from;
    for (;;) {
      while (pos < text.length && space.includes(text[pos])) pos++;
      if (pos >= text.length) return complete ? pos : null;
      const found = match('<!--', pos);
      if (found < 0) return null;
      if (!found) return pos;
      const close = text.indexOf('-->', pos + 4);
      if (close < 0) return null;
      pos = close + 3;
    }
  };
  /** For '<name' followed by whitespace, '>' or '/', return the offset after the first unquoted '>'. Return -1 for mismatch or null if uncertain. */
  const tagEnd = (name: string, pos: number): number | null => {
    const found = match(`<${name}`, pos);
    if (found < 0) return null;
    if (!found) return -1;
    let at = pos + name.length + 1;
    if (at >= text.length) return complete ? -1 : null;
    if (!(space.includes(text[at]) || text[at] === '>' || text[at] === '/')) return -1;
    let quote = '';
    for (; at < text.length; at++) {
      const char = text[at];
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') return at + 1;
    }
    return null;
  };
  let pos = 0;
  if (text.startsWith('\xEF\xBB\xBF')) pos = 3;
  else if (!complete && text.length < 3 && '\xEF\xBB\xBF'.startsWith(text)) return null;
  let next = skip(pos);
  if (next === null) return null;
  pos = next;
  const doctype = match('<!doctype', pos);
  if (doctype < 0) return null;
  if (doctype) {
    const end = text.indexOf('>', pos + 9);
    if (end < 0) return null;
    next = skip(end + 1);
    if (next === null) return null;
    pos = next;
  }
  const html = tagEnd('html', pos);
  if (html === null) return null;
  if (html < 0) return pos;
  next = skip(html);
  if (next === null) return null;
  pos = next;
  const headEnd = tagEnd('head', pos);
  if (headEnd === null) return null;
  return headEnd < 0 ? pos : headEnd;
}
