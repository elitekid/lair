import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { engineText, type EngineLanguage, type EngineTextEntry } from '../../shared/engine-text';
import type { FrameRef } from './frames';
import { FRAME_DEPTH, FRAME_LIMIT, MD_CELL_CHARS, MD_LIST_DEPTH, MD_MAX_CHARS, MD_MAX_MS, MD_MAX_VISITS, MD_PRE_CHARS, MD_TABLE_COLS, MD_TABLE_ROWS, MD_URL_CHARS, READ_OUTPUT_BYTES } from './read-limits';

// Shared document traversal and pagination for browser_read Markdown and tab copy attachments.
// Run only in the isolated world and leave the main page world untouched.
// Inject policy limits from read-limits.ts to avoid duplicating numbers in scripts.

export type MdArea = 'main' | 'article' | 'body' | 'whole';

export interface MarkdownOptions {
  /** Use the entire body without estimating the main content area when true. */
  whole: boolean;
  /** For tab copies, read same-origin frames reachable via contentDocument and report inaccessible origins in unread. Otherwise count frames only. */
  frames: boolean;
  /** Language for field, button and frame section labels. */
  language: 'ko' | 'en';
  /** Keep sensitive input values out of button labels even after input type changes on filled tabs. */
  protectedRevision?: number;
  /** Script timeout in ms, defaulting to MD_MAX_MS. Reduce to the remaining budget across frames. */
  ms?: number;
}

export interface MarkdownRead { text: string; area: MdArea; truncated: boolean; frames: number; unread: string[] }


/**
 * One expression returns MarkdownRead or { error }. String.raw preserves the displayed script as source.
 * All elements pass through enter. Emit only labels for input, textarea, select, option and contenteditable without descending, then check visibility.
 * Apply checkVisibility options. Drop subtrees for display:none, zero opacity, hidden, aria-hidden or inert. Retain children for visibility:hidden and display:contents.
 * Clip before appending against remaining characters including the current line. Check budget and elapsed time per text node.
 */
export function markdownScript(options: MarkdownOptions): string {
  const word = engineText(RT.mdWord, options.language);
  const config = JSON.stringify({ whole: options.whole, frames: options.frames, protectedRevision: options.protectedRevision, words: { field: word('field'), button: word('button'), frame: word('frame') },
    visits: MD_MAX_VISITS, chars: MD_MAX_CHARS, ms: options.ms ?? MD_MAX_MS,
    lim: { url: MD_URL_CHARS, cols: MD_TABLE_COLS, rows: MD_TABLE_ROWS, listDepth: MD_LIST_DEPTH, frames: FRAME_LIMIT, frameDepth: FRAME_DEPTH, pre: MD_PRE_CHARS, cell: MD_CELL_CHARS } });
  return String.raw`(() => {
  const OPTS = ${config};
  const t0 = performance.now();
  const NL = String.fromCharCode(10);
  const TICK = String.fromCharCode(96);
  const LIM = OPTS.lim;
  const VIS = { checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true };
  const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'object', 'embed', 'head', 'link', 'meta', 'datalist']);
  const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'form', 'fieldset', 'figure', 'figcaption', 'address', 'details', 'summary', 'dl', 'dt', 'dd', 'body', 'html', 'li', 'tr', 'caption', 'legend', 'center', 'menu']);
  let visits = 0, stopped = false, total = 0, frames = 0, framesRead = 0, frameDepth = 0;
  let lines = [], cur = '', quote = 0, listDepth = 0, marker = null;
  const unread = [], parts = [];
  let ticks = 0;
  // Count visits only when element is true. Text nodes check only budget and time. Include the current line (cur) in output size.
  const over = (element) => {
    if (stopped) return true;
    if (element) visits++;
    ticks++;
    if (visits > OPTS.visits || total + cur.length > OPTS.chars || ((ticks & 63) === 0 && performance.now() - t0 > OPTS.ms)) stopped = true;
    return stopped;
  };
  // Remaining output characters
  const room = () => OPTS.chars - total - cur.length;
  // Trim text to the remaining budget before appending to the current line. Stop if it does not fit.
  const add = (s) => {
    const left = room();
    if (left <= 0) { stopped = true; return; }
    if (s.length > left) { s = s.slice(0, left).replace(/[\uD800-\uDBFF]$/, ''); stopped = true; }
    cur += s;
  };
  const prefix = () => {
    let pre = '';
    for (let i = 0; i < quote; i++) pre += '> ';
    if (listDepth > 0) pre += '  '.repeat(listDepth - 1) + (marker || '  ');
    return pre;
  };
  const flush = () => {
    let s = cur.replace(/\s+/g, ' ').trim();
    cur = '';
    if (!s) return;
    const pre = prefix();
    marker = null;
    const left = OPTS.chars - total - pre.length;
    if (left <= 0) { stopped = true; return; }
    if (s.length > left) { s = s.slice(0, left).replace(/[\uD800-\uDBFF]$/, ''); stopped = true; }
    lines.push(pre + s);
    total += pre.length + s.length;
  };
  const raw = (s) => {
    let pre = '';
    for (let i = 0; i < quote; i++) pre += '> ';
    if (listDepth > 0) pre += '  '.repeat(listDepth);
    const left = OPTS.chars - total - cur.length - pre.length;
    if (left <= 0) { stopped = true; return; }
    if (s.length > left) { s = s.slice(0, left).replace(/[\uD800-\uDBFF]$/, ''); stopped = true; }
    lines.push(pre + s);
    total += pre.length + s.length;
  };
  const blank = () => {
    if (listDepth > 0 || quote > 0) return;
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
  };
  const view = (el) => (el.ownerDocument && el.ownerDocument.defaultView) || window;
  // 0: drop the whole subtree, 1: visible, 2: skip own text but keep the children
  const seen = (el) => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.inert) return 0;
    let cs = null;
    try { cs = view(el).getComputedStyle(el); } catch (e) { cs = null; }
    if (cs && (cs.display === 'none' || cs.opacity === '0' || cs.contentVisibility === 'hidden')) return 0;
    if (cs && (cs.visibility === 'hidden' || cs.display === 'contents')) return 2;
    try { return el.checkVisibility(VIS) ? 1 : 2; } catch (e) { return 1; }
  };
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const plain = (s) => String(s || '').replace(/[\u0001\u0002]/g, '');
  // Bound label traversal instead of cloning or reading textContent. Skip controls and hidden text.
  const labelText = (label) => {
    let out = '';
    let steps = 0;
    const visit = (node) => {
      for (let c = node.firstChild; c && out.length < 80 && steps < 200; c = c.nextSibling) {
        steps++;
        if (c.nodeType === 3) out += plain(c.nodeValue).slice(0, 80 - out.length).replace(/[\uD800-\uDBFF]$/, '');
        else if (c.nodeType === 1 && enter(c) === 1) visit(c);
      }
    };
    visit(label);
    return out;
  };
  const labelOf = (el) => {
    let s = clean(plain(el.getAttribute('aria-label')));
    if (!s && el.labels && el.labels.length) s = clean(labelText(el.labels[0]));
    if (!s) s = clean(plain(el.getAttribute('placeholder'))) || clean(plain(el.getAttribute('title'))) || clean(plain(el.getAttribute('name')));
    return s.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
  };
  // Emit labels for visible controls and contenteditable regions. Return empty text for hidden elements, options and hidden inputs.
  const FORMS = new Set(['input', 'textarea', 'select', 'option', 'optgroup']);
  const controlText = (el) => {
    const name = el.localName;
    if (name === 'option' || name === 'optgroup' || seen(el) !== 1) return '';
    if (name === 'input') {
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return '';
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const protectedButton = OPTS.protectedRevision !== undefined;
        const label = protectedButton ? labelOf(el) : el.getAttribute('value') || el.getAttribute('aria-label');
        return ' [' + OPTS.words.button + ': ' + clean(label).slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') + '] ';
      }
    }
    return ' [' + OPTS.words.field + ': ' + labelOf(el) + '] ';
  };
  // All elements enter here, including cells, list items and descendants of pre. Check form exclusions before visibility.
  // 0 drops the subtree, 1 is visible, 2 skips own text but visits children, 3 emits only controlText without descending.
  const enter = (el) => {
    if (DROP.has(el.localName)) return 0;
    if (FORMS.has(el.localName) || el.isContentEditable === true) return 3;
    return seen(el);
  };
  const inlineOf = (el, own = true) => {
    const sl = lines, sc = cur, sq = quote, sd = listDepth, sm = marker, st = total;
    lines = []; cur = ''; quote = 0; listDepth = 0; marker = null;
    try { walkChildren(el, own); flush(); return lines.join(' '); }
    finally { lines = sl; cur = sc; quote = sq; listDepth = sd; marker = sm; total = st; }
  };
  // In pre, check each descendant to exclude hidden content and controls. Preserve text node line breaks instead of reading all textContent.
  const preText = (el) => {
    let out = '';
    const visit = (node, own) => {
      for (let c = node.firstChild; c && !stopped && out.length <= LIM.pre; c = c.nextSibling) {
        if (c.nodeType === 3) { if (own && !over(false)) out += plain(c.nodeValue).slice(0, LIM.pre + 1 - out.length).replace(/[\uD800-\uDBFF]$/, ''); }
        else if (c.nodeType === 1) {
          if (over(true)) return;
          const v = enter(c);
          if (v === 0) continue;
          if (v === 3) { out += controlText(c); continue; }
          visit(c, own && v === 1);
        }
      }
    };
    visit(el, true);
    return out;
  };
  const wrap = (s, mark) => {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    if (!m || !m[2]) return s;
    return m[1] + mark + m[2] + mark + m[3];
  };
  // Wrap raw URLs in U+0001 and U+0002. The receiver (settleMarkdownUrls) redacts before truncating or replacing parentheses.
  const safeUrl = (u) => String.fromCharCode(1) + String(u).replace(/[\u0001\u0002]/g, '') + String.fromCharCode(2);
  // Give opaque origins (srcdoc, sandbox, data: and other null URL.origin values) a readable name instead of null.
  const originOf = (el) => {
    const sandbox = el.hasAttribute('sandbox') ? ' (sandbox)' : '';
    if (el.hasAttribute('srcdoc')) return 'about:srcdoc' + sandbox;
    try {
      const url = new URL(el.getAttribute('src') || 'about:blank', el.ownerDocument.baseURI);
      return (url.origin !== 'null' ? url.origin : url.protocol) + sandbox;
    } catch (e) { return 'about:blank' + sandbox; }
  };
  const render = (root) => {
    const sl = lines, sc = cur, sq = quote, sd = listDepth, sm = marker;
    lines = []; cur = ''; quote = 0; listDepth = 0; marker = null;
    try { walkEl(root); flush(); return lines.join(NL).replace(/\n{3,}/g, NL + NL).trim(); }
    finally { lines = sl; cur = sc; quote = sq; listDepth = sd; marker = sm; }
  };
  const frameEl = (el) => {
    frames++;
    if (!OPTS.frames) return;
    let doc = null;
    try { doc = el.contentDocument; } catch (e) { doc = null; }
    if (!doc || !(doc.body || doc.documentElement) || frameDepth >= LIM.frameDepth || framesRead >= LIM.frames) { unread.push(originOf(el)); return; }
    framesRead++;
    frameDepth++;
    try { const area = pickArea(doc); parts.push({ origin: originOf(el), text: render(area.el) }); }
    finally { frameDepth--; }
  };
  const table = (el) => {
    flush(); blank();
    // Check cells and rows too. Emit only labels for controls, blanks for hidden cells and only children when just the cell text is hidden.
    const cellText = (c) => {
      const v = enter(c);
      const s = v === 0 ? '' : v === 3 ? controlText(c) : inlineOf(c, v === 1);
      const cut = clean(s).replace(/\|/g, '/').slice(0, LIM.cell).replace(/[\uD800-\uDBFF]$/, '');
      const open = cut.lastIndexOf(String.fromCharCode(1)); // Drop the entire URL if truncated inside it.
      return open > cut.lastIndexOf(String.fromCharCode(2)) ? cut.slice(0, open) : cut;
    };
    let shown = 0;
    for (const row of Array.from(el.rows)) {
      if (over(true)) break;
      if (shown >= LIM.rows) { raw('...'); break; }
      // Check intervening groups (thead, tbody, tfoot) too. Skip rows in hidden groups.
      const section = row.parentElement;
      if (section && section !== el && enter(section) !== 1) continue;
      const rowKind = enter(row);
      if (rowKind === 0) continue;
      const cells = [];
      if (rowKind === 3) cells.push(clean(controlText(row)));
      else for (let i = 0; i < row.cells.length && cells.length < LIM.cols; i++) cells.push(cellText(row.cells[i]));
      raw('| ' + cells.join(' | ') + ' |');
      if (shown === 0) raw('| ' + cells.map(() => '---').join(' | ') + ' |');
      shown++;
    }
    blank();
  };
  const list = (el) => {
    flush(); blank();
    const saved = listDepth;
    listDepth = Math.min(saved + 1, LIM.listDepth);
    const ordered = el.localName === 'ol';
    let n = ordered && Number.isFinite(el.start) ? el.start : 1;
    for (let c = el.firstElementChild; c && !stopped; c = c.nextElementSibling) {
      if (c.localName !== 'li') { walkEl(c); continue; }
      if (over(true)) break;
      const v = enter(c);
      if (v === 0) continue;
      flush();
      marker = ordered ? n + '. ' : '- ';
      n++;
      if (v === 3) add(controlText(c)); else walkChildren(c, v === 1);
      flush();
      marker = null;
    }
    listDepth = saved;
    flush(); blank();
  };
  const walkChildren = (parent, own) => {
    for (let c = parent.firstChild; c; c = c.nextSibling) {
      if (stopped) return;
      if (c.nodeType === 3) { if (own) { if (over(false)) return; add(plain(c.nodeValue)); } }
      else if (c.nodeType === 1) walkEl(c);
    }
  };
  const walkEl = (el) => {
    if (over(true)) return;
    const name = el.localName;
    const v = enter(el);
    if (v === 0) return;
    if (v === 3) { add(controlText(el)); return; }
    if (v === 2) { walkChildren(el, false); return; }
    if (name === 'iframe' || name === 'frame') { frameEl(el); return; }
    if (/^h[1-6]$/.test(name)) {
      const s = clean(inlineOf(el));
      flush(); blank();
      if (s) { add('#'.repeat(Number(name.slice(1))) + ' ' + s); flush(); }
      blank();
      return;
    }
    if (name === 'br') { flush(); return; }
    if (name === 'hr') { flush(); blank(); cur = '---'; flush(); blank(); return; }
    if (name === 'ul' || name === 'ol' || name === 'menu') { list(el); return; }
    if (name === 'blockquote') { flush(); blank(); quote++; walkChildren(el, true); flush(); quote--; blank(); return; }
    if (name === 'pre') {
      flush(); blank();
      const body = preText(el).replace(/\r/g, '').replace(/\s+$/, '').slice(0, Math.max(0, Math.min(LIM.pre, room()))).replace(/[\uD800-\uDBFF]$/, '');
      let fence = TICK + TICK + TICK;
      while (body.includes(fence)) fence += TICK;
      raw(fence);
      for (const row of body.split(NL)) { if (stopped) break; raw(row); }
      raw(fence);
      blank();
      return;
    }
    if (name === 'table') { table(el); return; }
    if (name === 'code') { const s = inlineOf(el); add(s.trim() ? wrap(s, TICK) : ''); return; }
    if (name === 'strong' || name === 'b') { add(wrap(inlineOf(el), '**')); return; }
    if (name === 'em' || name === 'i') { add(wrap(inlineOf(el), '*')); return; }
    if (name === 'a') {
      const s = clean(inlineOf(el)) || clean(plain(el.getAttribute('aria-label'))) || clean(plain(el.getAttribute('title')));
      if (!s) return;
      let href = '';
      try { href = el.getAttribute('href') ? el.href : ''; } catch (e) { href = ''; }
      if (!href || /^(javascript|vbscript|data):/i.test(href)) { add(' ' + s + ' '); return; }
      add('[' + s.replace(/[\[\]]/g, '') + '](' + safeUrl(href) + ')');
      return;
    }
    if (name === 'img') {
      const alt = clean(plain(el.getAttribute('alt'))).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      if (!alt) return;
      const src = el.currentSrc || el.src || '';
      if (!src || /^(data|blob):/i.test(src)) { add(' ' + alt + ' '); return; }
      add('![' + alt.replace(/[\[\]]/g, '') + '](' + safeUrl(src) + ')');
      return;
    }
    if (name === 'p') { flush(); blank(); walkChildren(el, true); flush(); blank(); return; }
    if (BLOCK.has(name)) { flush(); walkChildren(el, true); flush(); return; }
    walkChildren(el, true);
  };
  const pickArea = (doc) => {
    const body = doc.body || doc.documentElement;
    if (OPTS.whole) return { el: body, area: 'whole' };
    const vis = (e) => { try { return e.checkVisibility(VIS); } catch (x) { return true; } };
    const mains = Array.from(doc.querySelectorAll('main, [role="main"]')).filter(vis);
    if (mains.length === 1) return { el: mains[0], area: 'main' };
    const articles = Array.from(doc.querySelectorAll('article')).filter(vis);
    if (articles.length === 1) return { el: articles[0], area: 'article' };
    return { el: body, area: 'body' };
  };
  try {
    const top = pickArea(document);
    let text = render(top.el);
    for (const part of parts) text += NL + NL + '## ' + OPTS.words.frame + ': ' + part.origin + NL + NL + part.text;
    let truncated = stopped;
    if (text.length > OPTS.chars) { text = text.slice(0, OPTS.chars).replace(/[\uD800-\uDBFF]$/, ''); truncated = true; }
    return { text, area: top.area, truncated, frames, unread };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
})()`;
}

/**
 * Redact marked URLs before truncating and replacing ')' and spaces so transformations cannot obscure sensitive values.
 * Drop URLs missing their closing marker after clipping to avoid exposing partial secrets.
 */
export function settleMarkdownUrls(text: string, redactUrlPart: (url: string) => string, redactRest: (text: string) => string = value => value): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(/\u0001([^\u0001\u0002]*)(\u0002|$)/g)) {
    out += redactRest(text.slice(last, match.index));
    if (match[2]) out += redactUrlPart(match[1]!).slice(0, MD_URL_CHARS).replace(/\)/g, '%29').replace(/ /g, '%20');
    last = match.index + match[0].length;
  }
  return out + redactRest(text.slice(last));
}

/** Validate the script result. Return null for malformed values or { error }. */
export function parseMarkdownRead(value: unknown): MarkdownRead | null {
  if (value === null || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (typeof item.text !== 'string' || (item.area !== 'main' && item.area !== 'article' && item.area !== 'body' && item.area !== 'whole')) return null;
  const unread = Array.isArray(item.unread) ? item.unread.filter((origin): origin is string => typeof origin === 'string').slice(0, 20) : [];
  return { text: item.text, area: item.area, truncated: item.truncated === true, frames: typeof item.frames === 'number' ? item.frames : 0, unread };
}

/**
 * Keep an immutable tab snapshot from the initial read and slice it for continuation only when keys match.
 * frameRefs identifies contributing frames. Reject the snapshot if any document changes or a session disappears.
 */
export interface MdCopy { sessionId: string; doc: number; whole: boolean; secretRevision?: number; area: MdArea; text: string; truncated: boolean; frames: number; frameRefs?: readonly FrameRef[] }

export const mdCopyFits = (copy: MdCopy | null, key: Pick<MdCopy, 'sessionId' | 'doc' | 'whole' | 'secretRevision'>): copy is MdCopy =>
  copy !== null && copy.sessionId === key.sessionId && copy.doc === key.doc && copy.whole === key.whole && (copy.secretRevision ?? 0) === (key.secretRevision ?? 0);

/** Return up to 8 KB including the header from character offset. Append the next snapshot offset=N unless at the end. */
export function mdPage(copy: MdCopy, offset: number, head: string, language: EngineLanguage): string {
  const say = <V>(entry: EngineTextEntry<V>): V => engineText(entry, language);
  const top = [head, say(RT.mdNotInstruction), say(RT.mdArea)(copy.area)].join('\n');
  // Reserve space for continuation and truncation notices.
  const room = READ_OUTPUT_BYTES - Buffer.byteLength(top) - 160;
  let start = Math.min(Math.max(0, Math.floor(offset)), copy.text.length);
  if (start > 0 && (copy.text.charCodeAt(start) & 0xfc00) === 0xdc00 && (copy.text.charCodeAt(start - 1) & 0xfc00) === 0xd800) start--;
  let low = start;
  let high = copy.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(copy.text.slice(start, mid)) <= room) low = mid; else high = mid - 1;
  }
  let end = low;
  if (end < copy.text.length) {
    // Preserve surrogate pairs and prefer a nearby line ending.
    const code = copy.text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    const newline = copy.text.lastIndexOf('\n', end - 1);
    if (newline > start + (end - start) * 0.75) end = newline + 1;
    if (end <= start) end = start + (copy.text.codePointAt(start)! > 0xffff ? 2 : 1);
  }
  const body = copy.text.slice(start, end);
  const tail = end < copy.text.length ? say(RT.mdNext)(end) : copy.truncated ? say(RT.truncated) : say(RT.mdEnd);
  const frames = start === 0 && copy.frames > 0 ? [say(RT.mdFrames)(copy.frames)] : [];
  return [top, '', body.length ? body : say(RT.mdEmpty), ...frames, tail].join('\n');
}
