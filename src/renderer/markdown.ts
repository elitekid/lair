// Markdown rendering uses marked 15.0.6 with breaks and GFM plus highlight.js 11.11.1.
// CSP blocks inline events, so delegate copy clicks to the document.
// Always display raw model HTML as text. Otherwise embedded scripts and event attributes could execute.
import { Marked, Renderer, Tokenizer, type Token, type TokenizerThis, type Tokens } from 'marked';
import hljs from 'highlight.js/lib/common';
import { chatRefExtension } from '../shared/chat-ref.js';
import { MCP_MENTION_SOURCE } from '../shared/mcp-mention.js';
import { icon } from './icon-render.js';
import { openContextMenu } from './context-menu.js';
import { linkTargetOf, openLinkAnywhere } from './local-link.js';
import { blockedReason, openableForms, replyLinkOf, watchReplyLinks, type ReplyLink } from './reply-link-check.js';
import { toast } from './modals.js';
import { openListedSession } from './sidebar.js';
import { openPreview, sourceBoth } from './panels.js';
import { fileLabel, findReplyPaths, replyPathOfCode, replyPathOfHref, splitPathLabel } from './reply-paths.js';
import { listedSessions } from './state.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { chatRefDisplay, hideBareChatRefs } from './chat-ref-display.js';

function escapeText(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(value: unknown) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Skip highlighting while streaming. Repainting every block per chunk scales with answer length.
// renderMarkdown(text, { streaming: true }) sets and restores this flag.
// Highlight once when rebuilding the completed bubble.
let streaming = false;

const renderer = new Renderer();
function codeBlock(text: string, lang?: string, partial?: { html: string; lines: number }) {
  const language = lang && hljs.getLanguage(lang) ? lang : 'plaintext';
  let highlighted: string;
  if (streaming) highlighted = partial?.html ?? escapeText(text);
  else {
    try { highlighted = hljs.highlight(text, { language }).value; }
    catch { highlighted = escapeText(text); }
  }
  const codeLines = partial?.lines ?? text.replace(/\n$/, '').split('\n').length;
  const langLabel = language === 'plaintext' ? 'text' : language;
  // Omit copy controls while streaming because body replacement per chunk clears selection and copied feedback.
  const copy = streaming ? '' : `<button class="copy-btn" type="button" title="${escAttr(chatText('chat.code.copy'))}">${escAttr(commonText('common.copy'))}</button>`;
  const marker = streaming ? '' : ' data-highlighted="yes"';
  return `<div class="code-block-wrapper"><div class="code-block-header"><span class="code-lang">${escAttr(langLabel)}</span><span class="code-lines">${escAttr(chatText('chat.code.lines', { n: codeLines }))}</span>${copy}</div><pre><code class="hljs language-${escAttr(language)}"${marker}>${highlighted}</code></pre></div>`;
}
renderer.code = ({ text, lang }) => codeBlock(text, lang);
// CSP blocks external images. Retain only descriptive text.
renderer.image = ({ text, title, href }) => {
  // Keep only supplied descriptions in data-alt. Use fallback labels only for display to exclude them from narration.
  const rawAlt = String(text || title || '');
  const src = String(href || '');
  // Localize the visible prefix and store original thumbnail alt text separately for chat.ts without regex prefix removal.
  const shown = escapeText(rawAlt ? chatText('chat.image.alt', { alt: rawAlt }) : chatText('chat.image.default'));
  // Mark only local paths for runner-validated thumbnail replacement by chat.ts after completion.
  if (streaming || !src || /^[a-z][a-z0-9+.-]+:/i.test(src)) return `<span class="inline-image-alt" data-alt="${escAttr(rawAlt)}">[${shown}]</span>`;
  return `<span class="inline-image-alt" data-local-image="${escAttr(src)}" data-alt="${escAttr(rawAlt)}">[${shown}]</span>`;
};
renderer.html = token => escapeText(typeof token === 'string' ? token : String(token.text ?? token.raw ?? ''));
// Create answer file path links only on final render. Retain plain text during streaming.
// Avoid nested anchors. Escape attributes with escAttr and delegate clicks through wireCodeCopy below.
let linkDepth = 0;
function pathAnchor(path: string, inner: string, short?: string): string {
  return `<a class="md-link md-path" href="#" draggable="false" data-reply-path="${escAttr(path)}"${short ? ` data-reply-short="${escAttr(short)}"` : ''} title="${escAttr(path)}">${inner}</a>`;
}
/** Visually hide directory prefixes while keeping them accessible. Requires already escaped HTML. */
function hiddenDir(escapedDir: string): string {
  return `<span class="md-path-dir">${escapedDir}</span>`;
}
/** Match marked's default non-encoding escape for text by preserving entity ampersands. */
const LOOSE_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeLoose(text: string): string {
  return text.replace(/[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, ch => LOOSE_ESCAPES[ch] ?? ch);
}

const defaultCodespan = renderer.codespan;
renderer.codespan = function (this: Renderer, token) {
  const shown = chatRefDisplay(token.text);
  if (shown !== token.text) return defaultCodespan.call(this, { ...token, text: shown });
  const html = defaultCodespan.call(this, token);
  if (streaming || linkDepth > 0) return html;
  const path = replyPathOfCode(String(token.text ?? ''));
  if (!path) return html;
  // Show only the filename for verbatim code paths. Visually hide prefixes in place to preserve original selection and copy.
  const inner = /^<code([^>]*)>([\s\S]*)<\/code>$/.exec(html);
  if (!inner) return pathAnchor(path, html);
  const { dir, name } = splitPathLabel(inner[2]);
  return pathAnchor(path, dir ? `<code${inner[1]}>${hiddenDir(dir)}${name}</code>` : html);
};
const defaultText = renderer.text;
renderer.text = function (this: Renderer, token) {
  if (!linkDepth && !('tokens' in token && token.tokens) && !('escaped' in token && token.escaped) && token.text.includes('chat:')) {
    token = { ...token, text: hideBareChatRefs(token.text) };
  }
  const html = defaultText.call(this, token);
  if (streaming || linkDepth > 0 || ('tokens' in token && token.tokens) || ('escaped' in token && token.escaped)) return html;
  const spans = findReplyPaths(String(token.text ?? ''));
  if (!spans.length) return html;
  const text = String(token.text);
  let at = 0;
  let out = '';
  for (const span of spans) {
    const { dir, name } = splitPathLabel(text.slice(span.start, span.end));
    out += escapeLoose(text.slice(at, span.start)) + pathAnchor(span.path, `${dir ? hiddenDir(escapeLoose(dir)) : ''}${escapeLoose(name)}`, span.short);
    at = span.end;
  }
  return out + escapeLoose(text.slice(at));
};
renderer.link = function (this: Renderer, token) {
  const href = String(token.href || '');
  if (href.startsWith('chat:') && token.text === href) {
    const shown = hideBareChatRefs(href);
    if (shown !== href) return escapeText(shown);
  }
  const web = /^(https?:|mailto:)/i.test(href);
  const path = web || streaming ? null : replyPathOfHref(href);
  // Suppress inner path links only within rendered anchors. Plain-text targets still allow embedded paths to link.
  const anchored = web || path !== null;
  if (anchored) linkDepth++;
  let inner: string;
  try { inner = this.parser.parseInline(token.tokens); }
  finally { if (anchored) linkDepth--; }
  if (path !== null) {
    if (linkDepth > 0) return inner;
    // Shorten literal path labels matching the target or independently recognized as paths. Preserve descriptions. HTML escaping introduces no path separators.
    const label = String(token.text ?? '').trim();
    const plain = token.tokens.length === 1 && token.tokens[0].type === 'text';
    if (plain && (label === path || label === href.trim() || fileLabel(label))) {
      const { dir, name } = splitPathLabel(inner);
      if (dir) return pathAnchor(path, `${hiddenDir(dir)}${name}`);
    }
    return pathAnchor(path, inner);
  }
  if (!web) return inner;
  return `<a class="md-link" href="${escAttr(href)}" title="${escAttr(href)}" rel="noreferrer">${inner}</a>${linkNote(href, String(token.text || ''))}`;
};

/** Append domain and opening destination to HTTP(S) links. Omit redundant domains for URL or domain labels and omit hints for unsupported schemes such as mailto. */
function linkNote(href: string, text: string): string {
  if (!/^https?:/i.test(href)) return '';
  let url: URL;
  try { url = new URL(href); } catch { return ''; }
  const host = url.hostname.replace(/^www\./i, '');
  const strip = (value: string) => value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const same = [strip(href), strip(host)].includes(strip(text));
  const target = typeof window !== 'undefined' && window.lair ? linkTargetOf(href) : null;
  const place = target ? chatText(`chat.link.place.${target}`) : '';
  const note = [same ? '' : host, place].filter(Boolean).join(' · ');
  return note ? ` <span class="md-link-note">${escapeText(note)}</span>` : '';
}

/** Shared session reference chips for answers, request bubbles and evidence rows. */
export function chatRefChipHtml(title: string, id: string): string {
  const shown = title || chatText('chat.ref.untitled');
  return `<button type="button" class="chat-ref-chip" data-chat-ref="${escAttr(id)}" title="${escAttr(chatText('chat.ref.open'))}"><span class="chat-ref-chip-icon" aria-hidden="true">${icon('chat-circle', 14)}</span><span class="chat-ref-chip-name">${escapeText(shown)}</span></button>`;
}

/** Render @[name](mcp:id) as an inert name chip styled like a session reference without button behavior. */
export function mcpMentionChipHtml(name: string): string {
  return `<span class="chat-ref-chip mcp-mention-chip"><span class="chat-ref-chip-icon" aria-hidden="true">${icon('wrench', 14)}</span><span class="chat-ref-chip-name">${escapeText(name)}</span></span>`;
}

/** Unescape backslashes and square brackets in mention names. */
export function mcpMentionName(escaped: string): string {
  return escaped.replace(/\\([\\[\]])/g, '$1');
}

/** Match leading MCP mentions with a non-global anchored expression without lastIndex state. */
const MCP_MENTION_START = new RegExp(`^${MCP_MENTION_SOURCE}`);

/** Marked inline extension renders answer MCP mentions as name chips. Code retains literal text. */
const mcpMentionExtension = {
  name: 'mcpMention',
  level: 'inline' as const,
  start: (src: string) => { const at = src.indexOf('@['); return at < 0 ? undefined : at; },
  tokenizer(src: string) {
    const match = MCP_MENTION_START.exec(src);
    return match ? { type: 'mcpMention', raw: match[0], name: mcpMentionName(match[1]) } : undefined;
  },
  renderer: (token: Tokens.Generic) => mcpMentionChipHtml(String(token.name ?? '')),
};

/** Mark final list numbers of two or more digits for wider app.css ol[data-digits] padding. The single-digit 20px margin clipped leading digits. */
// Call the original method with this to access Marked's cloned renderer parser. Binding loses the parser and throws.
renderer.list = function (this: Renderer, token) {
  const html = Renderer.prototype.list.call(this, token);
  if (!token.ordered) return html;
  const last = (typeof token.start === 'number' ? token.start : 1) + token.items.length - 1;
  const digits = String(Math.max(1, last)).length;
  return digits >= 2 ? html.replace(/^<ol/, `<ol data-digits="${Math.min(digits, 6)}"`) : html;
};

/**
 * Wrap tables for horizontal scrolling. Set md-cell-long on long-text columns for minimum width via app.css .md-table.
 * md-table.ts adds the bar, hints and expanded view. Keep localized strings out of cached HTML.
 */
renderer.table = function (this: Renderer, token) {
  const longColumns = token.header.map((head, index) => head.text.length > 12 || token.rows.some(row => (row[index]?.text.length ?? 0) > 12));
  const cellOf = (cell: Tokens.TableCell, index: number) => {
    const html = Renderer.prototype.tablecell.call(this, cell);
    return longColumns[index] ? html.replace(/^<(th|td)/, '<$1 class="md-cell-long"') : html;
  };
  const headRow = this.tablerow({ text: token.header.map(cellOf).join('') });
  let body = token.rows.map(row => this.tablerow({ text: row.map(cellOf).join('') })).join('');
  if (body) body = `<tbody>${body}</tbody>`;
  return `<div class="md-table${streaming ? ' is-streaming' : ''}"><div class="md-table-frame"><div class="md-table-scroll"><table>\n<thead>\n${headRow}</thead>\n${body}</table>\n</div></div></div>`;
};

const marked = new Marked({ renderer, breaks: true, gfm: true, async: false });
// Require double tildes for strikethrough to preserve ranges such as 6~7 and 146~197 seconds. false delegates to defaults and undefined means no match.
/**
 * CommonMark flanking rules leave bold markers open when closing punctuation precedes the closing pair and a letter follows.
 * For bold text ending in parentheses, allow closure immediately before a CJK character only when default parsing fails.
 * The lexer consumes code spans and URLs first. maskedSrc hides nested code and links.
 */
const CJK_EMPHASIS = /^(\*\*)(?![\s*])([^\n`*\\]+?)(?<=[^\s*\\])\1(?=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])/u;
marked.use({
  tokenizer: {
    emStrong(this: TokenizerThis, src: string, maskedSrc: string, prevChar?: string) {
      const base = Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar);
      if (base) return base;
      if (!src.startsWith('**')) return undefined;
      // Find the closing position in equal-length maskedSrc with code and links masked, then slice the original.
      // Slice full-line maskedSrc to the trailing src length to handle bold mid-line.
      const match = CJK_EMPHASIS.exec(maskedSrc.slice(-src.length));
      if (!match) return undefined;
      const raw = src.slice(0, match[0].length);
      const text = raw.slice(2, -2);
      return { type: 'strong', raw, text, tokens: this.lexer.inlineTokens(text) } as Tokens.Strong;
    },
  },
});
marked.use({ tokenizer: { del(src: string) { return src.startsWith('~~') ? false : undefined; } } });
marked.use({ extensions: [{ ...chatRefExtension, renderer: (token: Tokens.Generic) => chatRefChipHtml(String(token.title ?? ''), String(token.id ?? '')) }, mcpMentionExtension] });

/**
 * CommonMark leaves local absolute link and image targets containing spaces literal, such as [text](/Users/x/Lair Outputs/f.md).
 * Emit standard link or image tokens for these cases. renderer.link and renderer.image still handle rendering and local path checks.
 * Preserve href including spaces. Scan forward once in linear time without repeated regex matching.
 */
const LOCAL_START = /^(?:\/(?!\/)|~\/|[A-Za-z]:[\\/])/;
const MAX_LINK_TEXT = 1000;
const MAX_LINK_TARGET = 1024;
/** Read [description](target) at open in src. Require a local absolute path containing spaces or an unmatched closing parenthesis, otherwise return null. */
function readSpacedLocalLink(src: string, open: number): { text: string; href: string; end: number } | null {
  let i = open + 1;
  // Require single-line descriptions without nested brackets. Skip escaped characters. Cap length and return null to avoid quadratic work on repeated unmatched opening brackets.
  const textLimit = Math.min(src.length, open + 1 + MAX_LINK_TEXT);
  for (; i < textLimit; i++) {
    const ch = src[i];
    if (ch === '\n' || ch === '[') return null;
    if (ch === '\\') { i++; continue; }
    if (ch === ']') break;
  }
  if (i >= textLimit || src[i] !== ']' || src[i + 1] !== '(') return null;
  const text = src.slice(open + 1, i);
  const targetStart = i + 2;
  if (!LOCAL_START.test(src.slice(targetStart, targetStart + 3))) return null;
  // Scan the target line once. Balanced parentheses belong to filenames like a (1).png. Unmatched closing parentheses are candidate ends.
  // Start at the first candidate. Advance only across path separators to handle folder names like 1) tasks/a.md.
  // Before the first end reject newlines, angle brackets and quotes after spaces (titles). Afterwards stop at newlines, angle brackets, opening brackets or backticks. Windows backslashes separate paths.
  // Advance only when the current final component lacks an extension and a separator follows. Stop on a new path after whitespace or a scheme delimiter (://).
  // Keep a later end only under the three rules below. Otherwise revert to the first end to avoid swallowing surrounding prose containing paths.
  // Before the first end in POSIX targets starting / or ~/, ignore escaped parentheses and backslashes when balancing and unescape href. Delegate paths without spaces to marked.
  const posix = src[targetStart] === '/' || src[targetStart] === '~';
  let depth = 0;
  let hasSpace = false;
  let end = -1;
  let firstEnd = -1;
  let moved = false;
  let sepSinceEnd = false;
  let lastSep = targetStart - 1;
  let endNoExt = false;
  const targetLimit = Math.min(src.length, targetStart + MAX_LINK_TARGET);
  for (let j = targetStart; j < targetLimit; j++) {
    const ch = src[j];
    if (ch === '\n' || ch === '\r' || ch === '<' || ch === '>') {
      if (end < 0) return null;
      break;
    }
    if (end >= 0 && (ch === '[' || ch === '`')) break;
    if (end >= 0) {
      if (ch === ':' && src.startsWith('://', j)) break;
      if (ch === ' ' && LOCAL_START.test(src.slice(j + 1, j + 4))) break;
    }
    if (end < 0 && posix && ch === '\\' && (src[j + 1] === '(' || src[j + 1] === ')' || src[j + 1] === '\\')) {
      j++;
      continue;
    }
    if (end < 0 && ch === ' ') {
      hasSpace = true;
      // Delegate quotes following whitespace to marked as titles.
      const next = src[j + 1];
      if (next === '"' || next === '\'') return null;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth > 0) depth--;
      else if (end < 0) {
        end = firstEnd = j;
        endNoExt = !/\.[A-Za-z0-9]{1,8}$/.test(src.slice(lastSep + 1, j));
      }
      else if (sepSinceEnd && endNoExt) {
        end = j; moved = true; sepSinceEnd = false;
        endNoExt = !/\.[A-Za-z0-9]{1,8}$/.test(src.slice(lastSep + 1, j));
      } else break;
    } else if (ch === '/' || ch === '\\') {
      lastSep = j;
      if (end >= 0) sepSinceEnd = true;
    }
  }
  if (end < 0) return null;
  // Keep a later end only in these three cases. Otherwise restore the first end.
  // (a) A slash immediately follows the first end (1)/README).
  // (b) The target contains spaces and a space immediately follows the first end (1) todo/README).
  // (c) No spaces separate the ends and the later final component has an extension (/Users/x/1)a/b.md).
  const afterFirst = src[firstEnd + 1];
  const keepA = afterFirst === '/';
  const keepB = hasSpace && afterFirst === ' ';
  const keepC = !endNoExt && !src.slice(firstEnd + 1, end).includes(' ');
  if (moved && !keepA && !keepB && !keepC) {
    end = firstEnd;
    moved = false;
  }
  const j = end;
  // Require spaces unless the end advanced, as in /Users/x/1)a/b.md.
  if (!moved && !hasSpace) return null;
  const href = src.slice(targetStart, j).trim();
  if (!href || (!moved && !href.includes(' '))) return null;
  // Delegate trailing parenthesized titles after spaces to marked. Keep filenames with text after parentheses like a (1).png.
  if (/\s\([^()]*\)$/.test(href)) return null;
  return { text, href: posix ? href.replace(/\\([()\\])/g, '$1') : href, end: j + 1 };
}
marked.use({
  extensions: [{
    name: 'spacedLocalPathLink',
    level: 'inline',
    start(src: string) {
      // Scan forward once, retaining only the last opening bracket on each line. Reset at newlines.
      let open = -1;
      for (let k = 0; k < src.length; k++) {
        const ch = src[k];
        if (ch === '\n') open = -1;
        else if (ch === '[') open = k;
        else if (ch === ']' && open >= 0 && src[k + 1] === '(' && LOCAL_START.test(src.slice(k + 2, k + 5))) {
          return open > 0 && src[open - 1] === '!' ? open - 1 : open;
        }
      }
      return undefined;
    },
    tokenizer(this: TokenizerThis, src: string) {
      const image = src.startsWith('![');
      if (!image && src[0] !== '[') return undefined;
      const found = readSpacedLocalLink(src, image ? 1 : 0);
      if (!found) return undefined;
      const raw = src.slice(0, found.end);
      if (image) return { type: 'image', raw, href: found.href, title: null, text: found.text };
      const lexer = this.lexer;
      const wasInLink = lexer.state.inLink;
      lexer.state.inLink = true;
      try { return { type: 'link', raw, href: found.href, title: null, text: found.text, tokens: lexer.inlineTokens(found.text) }; }
      finally { lexer.state.inLink = wasInLink; }
    },
  }],
});

/** Enable streaming only for growing answers. Skip code highlighting and copy buttons. */
export function renderMarkdown(text: string, options: { streaming?: boolean } = {}): string {
  const previous = streaming;
  streaming = Boolean(options.streaming);
  try { return marked.parse(String(text ?? '')) as string; }
  catch { return `<pre>${escapeText(String(text ?? ''))}</pre>`; }
  finally { streaming = previous; }
}

const CACHE_LIMIT = 64;
const markdownCache = new Map<string, string>();

/**
 * Cache renderMarkdown for completed follow-ups and questions. Headers and question cards rebuild on key changes,
 * so reuse by source text. Evict the first Map entry over capacity and move reused entries to the end.
 */
export function renderMarkdownCached(text: string): string {
  const key = String(text ?? '');
  const hit = markdownCache.get(key);
  if (hit !== undefined) {
    markdownCache.delete(key);
    markdownCache.set(key, hit);
    return hit;
  }
  const html = renderMarkdown(key);
  markdownCache.set(key, html);
  if (markdownCache.size > CACHE_LIMIT) markdownCache.delete(markdownCache.keys().next().value as string);
  return html;
}

/**
 * Reduce incomplete links, session mentions and images at the streaming tail to their descriptions.
 * Avoid flashing raw paths or URLs before marked recognizes a link. Leave closed links and chips intact after an unmatched closing parenthesis following any angle-bracketed target.
 * Check only the last line per chunk because targets cannot span lines. Preserve inline code after unmatched backticks.
 * Skip on final render so permanently unclosed text displays exactly as written.
 */
function withoutOpenLinkTail(text: string): string {
  const lineStart = text.lastIndexOf('\n') + 1;
  const line = text.slice(lineStart);
  const mid = line.lastIndexOf('](');
  if (mid < 0) return text;
  const target = mid + 2;
  if (line[target] === '<') {
    // A closing angle bracket alone still exposes the path. Require the following closing parenthesis, ignoring those inside titles.
    const angle = line.indexOf('>', target);
    if (angle >= 0 && /^>\s*(?:"[^"]*"|'[^']*'|\([^()]*\))?\s*\)/.test(line.slice(angle))) return text;
  } else {
    let depth = 0;
    for (let i = target; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && depth-- === 0) return text;
    }
  }
  let nested = 0;
  let open = -1;
  for (let i = mid - 1; i >= 0; i--) {
    const ch = line[i];
    if (line[i - 1] === '\\') continue;
    if (ch === ']') nested++;
    else if (ch === '[') {
      if (nested === 0) { open = i; break; }
      nested--;
    }
  }
  if (open < 0) return text;
  let ticks = 0;
  for (let i = 0; i < open; i++) if (line[i] === '`') ticks++;
  if (ticks % 2) return text;
  const start = open > 0 && (line[open - 1] === '@' || line[open - 1] === '!') ? open - 1 : open;
  // Retain the line even for empty descriptions so endsInCode distinguishes preceding closed blocks from indented code.
  return text.slice(0, lineStart + start) + (line.slice(open + 1, mid) || '\u200b');
}

/** Check for trailing code blocks including nested lists and quotes by following only final tokens. */
function endsInCode(tokens: Token[]): boolean {
  let token = tokens.at(-1) as Tokens.Generic | undefined;
  while (token && token.type !== 'code') token = (token.items ?? token.tokens)?.at(-1) as Tokens.Generic | undefined;
  return Boolean(token);
}

// Release source text with returned arrays when bubbles discard them. Different panes may stream alternately.
const openFences = new WeakMap<string[], { body: string; html: string; newlines: number }>();
const streamPrefixes = new WeakMap<string[], { text: string; count: number; language: string }>();

/**
 * Render individual top-level tokens with renderMarkdown settings so concatenation matches whole-input HTML.
 * During streaming chat.ts retains nodes for identical leading blocks
 * and replaces only changed blocks.
 */
export function renderMarkdownBlocks(text: string, options: { streaming?: boolean; previousBlocks?: string[] } = {}): string[] {
  const previous = streaming;
  streaming = Boolean(options.streaming);
  try {
    const body = String(text ?? '');
    const prior = streaming && options.previousBlocks;
    // Handle only a single leading fence. Delegate closing fences, references, CR and prefix edits to the existing parser.
    const fence = streaming && /^```([a-zA-Z0-9_+-]*)\n/.exec(body);
    if (fence) {
      const last = prior ? openFences.get(prior) : undefined;
      const start = fence[0].length;
      // marked drops one trailing newline. Include it again with the next chunk.
      const from = last ? Math.max(start, last.body.length - Number(last.body.endsWith('\n'))) : start;
      const tail = body.slice(from);
      if ((!last || body.startsWith(last.body)) && !/[`\r]/.test(tail) && !body.includes(']:', from - 1)) {
        const delta = tail.endsWith('\n') ? tail.slice(0, -1) : tail;
        // Copy only the new fragment to prevent V8 slices retaining entire previous frame sources.
        const html = (last?.html ?? '') + escapeText(structuredClone(delta));
        let newlines = last?.newlines ?? 0;
        for (let i = delta.indexOf('\n'); i >= 0; i = delta.indexOf('\n', i + 1)) newlines++;
        const text = body.slice(start, from + delta.length);
        const lines = newlines + 1 - Number(text.endsWith('\n'));
        const blocks = [codeBlock(text, fence[1], { html, lines })];
        openFences.set(blocks, { body, html, newlines });
        return blocks;
      }
    }
    const visible = streaming ? withoutOpenLinkTail(body) : body;
    const prefix = prior && streamPrefixes.get(prior);
    // Late reference definitions can change earlier links. Whitespace after blank lines can join earlier tokens.
    const matches = prefix && prefix.language === uiLanguage() && visible.startsWith(prefix.text)
      && /^\S/.test(visible.slice(prefix.text.length));
    const from = matches ? prefix.text.length : 0;
    const independent = streaming && !body.includes(']:', from)
      && (visible === body || !visible.includes(']:', visible.lastIndexOf('\n') + 1));
    const reuse = independent && matches ? prefix : undefined;
    const offset = reuse?.text.length ?? 0;
    const source = body.slice(offset);
    // Pass marked.defaults with renderer and extensions because marked.lexer and parser ignore instance defaults.
    const shown = visible.slice(offset);
    let tokens = marked.lexer(shown, marked.defaults);
    // Preserve code such as handlers[key](event literally. Reparse only trimmed frames.
    if (shown !== source && endsInCode(tokens)) tokens = marked.lexer(source, marked.defaults);
    if (marked.defaults.walkTokens) marked.walkTokens(tokens, marked.defaults.walkTokens);
    const blocks = reuse && prior ? prior.slice(0, reuse.count) : [];
    const kept = blocks.length;
    for (const token of tokens) blocks.push(marked.parser(Object.assign([token], { links: tokens.links }), marked.defaults));
    if (independent) {
      // Commit lists, quotes and tables with the next closed independent block. Lists can continue after blank lines.
      let end = 0;
      let boundary = reuse;
      let canClose = false;
      for (const [index, token] of tokens.entries()) {
        if (token.type !== 'space') {
          canClose = token.type === 'paragraph' || token.type === 'heading'
            || (token.type === 'code' && token.codeBlockStyle !== 'indented');
          if (!canClose && token.type !== 'list' && token.type !== 'blockquote' && token.type !== 'table') break;
        }
        // HTML tags can affect inline state across boundaries.
        if (token.type !== 'code' && token.raw.includes('<')) break;
        if (!source.startsWith(token.raw, end)) break;
        end += token.raw.length;
        if (canClose && token.raw.endsWith('\n\n') && end < shown.length && /\S/.test(shown[end])) {
          boundary = { text: body.slice(0, offset + end), count: kept + index + 1, language: uiLanguage() };
        }
      }
      if (boundary) streamPrefixes.set(blocks, boundary);
    }
    return blocks;
  }
  catch { return [`<pre>${escapeText(String(text ?? ''))}</pre>`]; }
  finally { streaming = previous; }
}

/** File preview change highlighting only. Return type, source and HTML per top-level token excluding spaces with streaming off. */
export function markdownBlocks(text: string): { type: string; raw: string; html: string }[] {
  const previous = streaming;
  streaming = false;
  try {
    const tokens = marked.lexer(String(text ?? ''), marked.defaults);
    if (marked.defaults.walkTokens) marked.walkTokens(tokens, marked.defaults.walkTokens);
    return tokens
      .filter(token => token.type !== 'space')
      .map(token => ({
        type: token.type,
        raw: token.raw,
        html: marked.parser(Object.assign([token], { links: tokens.links }), marked.defaults),
      }));
  }
  catch { return [{ type: 'code', raw: String(text ?? ''), html: `<pre>${escapeText(String(text ?? ''))}</pre>` }]; }
  finally { streaming = previous; }
}

/** File viewer code display. Keep unknown languages plain without guessing. */
export function highlightCode(text: string, language: string): string {
  if (!hljs.getLanguage(language)) return escapeText(text);
  try { return hljs.highlight(text, { language }).value; }
  catch { return escapeText(text); }
}

/** Open paths relative to the originating session and request in the file viewer. Shared by answers and question cards. */
export function openReplyPath(path: string, opener: HTMLElement, sessionId: string, turnId: string, delegationId?: string): void {
  void openPreview({ sessionId, turnId, replyPath: path, ...(delegationId ? { delegationId } : {}) }, opener, { sessionId, turnId, ...sourceBoth(language => chatText.in(language, 'chat.path.source')) });
}

/** What a path link opens, for clicks and context menus. Null until the link is confirmed to open something. */
export function replyPathOf(link: Element): ReplyLink | null {
  const found = replyLinkOf(link);
  const [path] = openableForms(link);
  return found && path ? { ...found, path } : null;
}

/** Open a confirmed path link. A written group lists its files to pick from. */
export function openReplyLink(link: HTMLElement): void {
  const found = replyPathOf(link);
  if (!found) {
    const reason = blockedReason(link);
    if (reason) toast(reason);
    return;
  }
  const open = (path: string) => openReplyPath(path, link, found.sessionId, found.turnId, found.delegationId);
  const forms = openableForms(link);
  if (forms.length > 1) openContextMenu([forms.map(path => ({ label: path, run: () => open(path) }))], link);
  else open(found.path);
}

let copyWired = false;
/** Wire code copy buttons through event listeners because CSP blocks inline onclick. */
export function wireCodeCopy(root: Document = document) {
  if (copyWired) return;
  copyWired = true;
  root.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest?.('.copy-btn') as HTMLButtonElement | null;
    if (!button) return;
    const code = button.closest('.code-block-wrapper')?.querySelector('pre code');
    if (!code) return;
    const done = (ok: boolean) => {
      button.textContent = ok ? chatText('chat.action.copied') : chatText('chat.action.copyFailed');
      setTimeout(() => { button.textContent = commonText('common.copy'); }, 1500);
    };
    // The app denies all web permissions including renderer clipboard writes. Copy verbatim in the main process.
    // Copying selections from hidden inputs previously collapsed whitespace and lost indentation.
    void window.lair.copyText(code.textContent || '').then(() => done(true), () => done(false));
  });
  // Open listed session references or report unavailable sessions.
  root.addEventListener('click', event => {
    const chip = (event.target as Element | null)?.closest?.<HTMLElement>('.chat-ref-chip');
    const id = chip?.dataset.chatRef;
    if (!chip || !id) return;
    event.preventDefault();
    if (listedSessions().some(item => item.id === id)) openListedSession(id);
    else toast(chatText('chat.ref.notFound'));
  });
  // Resolve answer paths using nearest ancestor session and request IDs in the app file viewer. Ignore clicks without IDs.
  root.addEventListener('click', event => {
    const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a.md-path');
    if (!link) return;
    event.preventDefault();
    openReplyLink(link);
  });
  watchReplyLinks(root);
  // Block navigation inside the app window. Show addresses in tooltips.
  root.addEventListener('click', event => {
    const link = (event.target as Element | null)?.closest?.('a.md-link:not(.md-path)');
    if (!link) return;
    event.preventDefault();
    // Open local addresses in a new browser panel tab for that session pane. Open other HTTP(S) URLs in the viewer's external browser.
    // Never navigate the app window.
    openLinkAnywhere((link as HTMLAnchorElement).getAttribute('href') ?? '', { paneId: link.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId }, (message, link) => toast(message, link ? 10000 : 4000, undefined, undefined, link));
  });
}
