// Recognize email blocks in replies (recipient, subject and body) and offer a card for copying or opening a mail app.
// Labels come from model replies and can be compared directly. Preserve the original reply and append only the card below.
import { t } from '../shared/i18n/reply-extras.js';
import { toast } from './modals.js';
import { copyReplyText, mailActions } from './reply-extras-menu.js';

/** Marker line for a block boundary at the end of a blockquote or code block */
const END = '';
const BODY_LIMIT = 1800;
const URL_LIMIT = 3500;
const LEAD = String.raw`^[\s>\-*•]*\**\s*`;
const SUBJECT = new RegExp(/* i18n-keep: Literal pattern for Korean email headers in model output */ `${LEAD}(?:제목|Subject)\\s*\\**\\s*[:：]\\s*\\**\\s*(.*)$`, 'i');
const SUBJECT_HINT = new RegExp(/* i18n-keep: Literal pattern for Korean email headers in model output */ '(?:제목|Subject)\\s*\\**\\s*[:：]', 'i');
const TO = new RegExp(/* i18n-keep: Literal pattern for Korean email headers in model output */ `${LEAD}(?:받는\\s*사람|받는\\s*이|수신(?:자|인)?|To)\\s*\\**\\s*[:：]\\s*\\**\\s*(.*)$`, 'i');
const OTHER_HEADER = new RegExp(/* i18n-keep: Literal pattern for Korean email headers in model output */ `${LEAD}(?:참조|숨은\\s*참조|보내는\\s*사람|보내는\\s*이|Cc|Bcc|From)\\s*\\**\\s*[:：]`, 'i');
const BODY_LABEL = /^[\s>\-*•]*\**\s*(?:본문|내용|Body)\s*\**\s*[:：]?\s*\**\s*$/i;
const GREETING = new RegExp(/* i18n-keep: Literal pattern for Korean email greetings in model output */ '^[\\s>\\-*•]*\\**\\s*(?:안녕하세요|안녕하십니까|(?:Dear|Hello|Hi)\\b[^\\n]{0,30}[,，]|[^\\n]{1,30}님(?:께서|께)?\\s*(?:[,，]|\\n|$))', 'i');
const CLOSING = new RegExp(/* i18n-keep: Literal pattern for Korean email closings in model output */ '(?:감사합니다|감사드립니다|(?<![가-힣])드림|(?<![가-힣])올림|Best regards|Regards|Sincerely|Thanks)[.!,\\s*]*(?:\\n[^\\n.!?。]{1,20})?$', 'i');
// Recognize standalone thanks or short signed closings and subsequent signature lines. Thanks ending a sentence mid-body does not count.
const CLOSING_LINE = new RegExp(/* i18n-keep: Literal pattern for Korean email closings in model output */ '^[\\s>\\-•]*\\**[ \\t]*(?:감사합니다|감사드립니다|Best regards|Regards|Sincerely|Thanks)[.!,\\s*]*$', 'i');
const SIGN_OFF_LINE = new RegExp(/* i18n-keep: Literal pattern for Korean signature sign-offs in model output */ '^[^\\n]{0,20}(?<![가-힣])(?:드림|올림)[.\\s*]*$');
// Signatures are short names or titles. Exclude sentence-like lines ending in punctuation (including ellipses and tildes) or Korean endings yo, jyo, kka or ne after at least two characters or da after at least three.
// Check the 20-character limit first to avoid repeated scans of long lines. Keep two- or three-character names even when the final syllable resembles an ending.
const SIGNATURE_LINE = /^(?=.{1,20}$)(?!.*[.!?。？！…~][\s*)]*$)(?!.*[가-힣]{2}[요죠까네][\s*)]*$)(?!.*[가-힣]{3}다[\s*)]*$)/;
const RULE = /^\s*(?:-{3,}|_{3,}|\*{3,}|={3,}|—{2,})\s*$/;
const BLOCKS = new Set(['P', 'LI', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TR', 'TABLE']);

/** Flatten a node into lines using only text nodes, BR and block boundaries without reading layout. */
function visit(child: Node, out: string[]): void {
  if (child.nodeType === 3) { out.push(child.nodeValue ?? ''); return; }
  if (child.nodeType !== 1) return;
  const el = child as Element;
  const tag = el.tagName;
  if (tag === 'BR') { out.push('\n'); return; }
  if (tag === 'HR') { out.push('\n---\n'); return; }
  if (el.classList.contains('md-link-note') || tag === 'BUTTON') return;
  // Exclude app-generated checklist progress, chart toggles and charts from reply text.
  if (el.hasAttribute('data-reply-progress') || el.classList.contains('reply-chart-toggle') || el.classList.contains('reply-chart') || el.classList.contains('reply-charts')) return;
  if (tag === 'PRE') { out.push('\n'); out.push(el.textContent ?? ''); out.push(`\n${END}\n`); return; }
  const block = BLOCKS.has(tag) || tag === 'BLOCKQUOTE';
  // Headings h1 through h6 end the email body to avoid absorbing subsequent sections.
  const heading = /^H[1-6]$/.test(tag);
  if (heading) out.push(`\n${END}\n`);
  if (block) out.push('\n');
  for (const inner of Array.from(el.childNodes)) visit(inner, out);
  if (tag === 'BLOCKQUOTE' || heading) out.push(`\n${END}\n`);
  else if (block) out.push('\n');
}

/** from and to delimit the email character range in flattened text for in-place card replacement. */
interface Mail { to: string; subject: string; body: string; from: number; until: number }

/** Only mailto links displaying the address itself convert losslessly to text. Skip in-place replacement for other links, images, checkboxes or buttons. */
function plainLink(a: HTMLAnchorElement): boolean {
  const href = a.getAttribute('href') ?? '';
  return /^mailto:/i.test(href) && !a.hasAttribute('data-reply-path') && href.slice(7) === (a.textContent ?? '').trim();
}

const UNSAFE_INSIDE = 'input, button, img, [data-local-image], [data-reply-path], [data-ref], [data-chat-ref], .cite-chip';

function parse(content: HTMLElement): { mail: Mail; spans: Array<{ el: Element; from: number; until: number }>; full: string; lossless: boolean } | null {
  // Skip node traversal immediately if the text lacks a potential subject header.
  if (!SUBJECT_HINT.test(content.textContent ?? '')) return null;
  const parts: string[] = [];
  const spans: Array<{ el: Element; from: number; until: number }> = [];
  let size = 0;
  for (const child of Array.from(content.childNodes)) {
    const mine: string[] = [];
    visit(child, mine);
    const text = mine.join('');
    parts.push(text);
    if (child.nodeType === 1) spans.push({ el: child as Element, from: size, until: size + text.length });
    size += text.length;
  }
  const full = parts.join('');
  const rawLines = full.split('\n');
  const lines = rawLines.map(line => line.replace(/\s+$/, ''));
  // Measure ranges against untrimmed original lines in the same coordinates as blocks.
  const offsets: number[] = [];
  rawLines.reduce((at, line) => { offsets.push(at); return at + line.length + 1; }, 0);
  const first = lines.findIndex(line => SUBJECT.test(line) && line.length < 300);
  if (first < 0) return null;
  // Gather consecutive headers such as To and Cc around the subject, skipping blank lines.
  let start = first;
  while (start > 0) {
    let prev = start - 1;
    while (prev >= 0 && !lines[prev].trim()) prev--;
    if (prev >= 0 && start - prev <= 3 && (TO.test(lines[prev]) || OTHER_HEADER.test(lines[prev]))) start = prev;
    else break;
  }
  let end = first;
  let to = '';
  let subject = '';
  let headers = 0;
  let lossless = true;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const subjectMatch = i >= first && !subject ? SUBJECT.exec(line) : null;
    const toMatch = !to ? TO.exec(line) : null;
    if (subjectMatch && i === first) { subject = subjectMatch[1].replace(/\*+$/, '').trim(); end = i; headers++; continue; }
    if (toMatch) { to = toMatch[1].replace(/\*+$/, '').trim(); end = i; headers++; continue; }
    if (OTHER_HEADER.test(line)) { end = i; headers++; lossless = false; continue; }
    break;
  }
  if (!subject) return null;
  // Treat a recipient line or at least two headers such as To and Subject as email. A lone subject could label ordinary content such as meeting minutes,
  // so require a body starting with a greeting and ending with a closing in that case.
  const body: string[] = [];
  let last = end;
  // Closing line number and allowed additional signature lines. Exclude paragraphs after a blank line following the closing, such as follow-up suggestions.
  let closedAt = -1;
  let signatureLeft = 0;
  for (let i = end + 1; i < lines.length; i++) {
    const line = lines[i];
    if (closedAt >= 0 && line !== END && !RULE.test(line)) {
      if (signatureLeft <= 0) break;
      if (line.trim()) { if (!SIGNATURE_LINE.test(line.trim())) break; signatureLeft--; }
    }
    if (line === END || RULE.test(line)) {
      if (body.some(item => item.trim())) break;
      continue;
    }
    if (!body.some(item => item.trim()) && (!line.trim() || BODY_LABEL.test(line))) continue;
    body.push(line);
    if (line.trim()) last = i;
    if (closedAt < 0 && (CLOSING_LINE.test(line) || SIGN_OFF_LINE.test(line.trim()))) { closedAt = i; signatureLeft = CLOSING_LINE.test(line) ? 2 : 0; }
  }
  const text = body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  if (headers < 2 && !(GREETING.test(text) && CLOSING.test(body.filter(item => item.trim()).slice(-2).join('\n')))) return null;
  return { mail: { to, subject, body: text, from: offsets[start], until: offsets[last] + rawLines[last].length }, spans, full, lossless };
}

/** Omit long bodies from mailto URLs and set trimmed to true. */
function mailtoOf(mail: Mail): { url: string; trimmed: boolean } {
  const emails = mail.to.match(/[^\s,;<>()"']+@[^\s,;<>()"']+/g) ?? [];
  const to = emails.map(item => encodeURIComponent(item)).join(',');
  const head = `mailto:${to}?subject=${encodeURIComponent(mail.subject)}`;
  const full = `${head}&body=${encodeURIComponent(mail.body.replace(/\n/g, '\r\n'))}`;
  if (mail.body.length <= BODY_LIMIT && full.length <= URL_LIMIT) return { url: full, trimmed: false };
  return { url: head, trimmed: true };
}

function openMailApp(url: string): void {
  if (window.lair.appInfo.version === 'web') {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.rel = 'noreferrer';
    anchor.click();
    return;
  }
  void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(t('replyExtras.mail.openFailed', { reason: reason instanceof Error ? reason.message : String(reason) }), 4000));
}

function textRow(name: string, value: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'rx-mail-row';
  const label = document.createElement('span');
  label.className = 'rx-label';
  label.textContent = name;
  const text = document.createElement('span');
  text.className = 'rx-mail-value';
  text.textContent = value;
  row.append(label, text);
  return row;
}

function actionButton(text: string, run: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rx-btn';
  button.textContent = text;
  button.addEventListener('click', run);
  return button;
}

export function replyMails(content: HTMLElement): HTMLElement | null {
  const parsed = parse(content);
  if (!parsed) return null;
  const { mail, spans, full } = parsed;
  const card = document.createElement('div');
  card.className = 'rx-mail';
  card.dataset.role = 'reply-mail';
  if (mail.to) card.append(textRow(t('replyExtras.mail.to'), mail.to));
  card.append(textRow(t('replyExtras.mail.subject'), mail.subject));
  const preview = document.createElement('div');
  preview.className = 'rx-mail-body';
  card.append(preview);
  const { url, trimmed } = mailtoOf(mail);
  const actions = document.createElement('div');
  actions.className = 'rx-mail-actions';
  const copyBody = () => copyReplyText(mail.body);
  actions.append(actionButton(t('replyExtras.mail.copyBody'), copyBody));
  // Offer only body copying in installed remote windows because links outside HTTP(S) always fail there.
  if (!(window.lair.remote.mode === 'remote' && window.lair.appInfo.version !== 'web')) actions.append(actionButton(t('replyExtras.mail.openApp'), () => openMailApp(url)));
  card.append(actions);
  if (trimmed) {
    const note = document.createElement('div');
    note.className = 'rx-note';
    note.textContent = t('replyExtras.mail.pasteBody');
    card.append(note);
  }
  mailActions.set(card, { copyBody, copySubject: () => copyReplyText(mail.subject) });
  // Replace entire reply blocks in place if only whitespace falls outside the email range to avoid duplicating the body and card.
  // Replace only losslessly. With links or additional headers such as Cc keep the card below the reply as before. Show the full body in place.
  const inside = spans.filter(span => span.until > mail.from && span.from < mail.until);
  const blank = (text: string) => !text.trim();
  const whole = parsed.lossless && inside.length > 0 && inside.every(span => blank(full.slice(span.from, Math.max(span.from, mail.from))) && blank(full.slice(Math.min(span.until, mail.until), span.until)) && !span.el.querySelector(UNSAFE_INSIDE) && Array.from(span.el.querySelectorAll('a')).every(plainLink));
  preview.textContent = mail.body;
  // Omit the card when in-place replacement would lose links, images, other headers or mixed non-email text. Preserve content without repeating the email.
  if (!whole) return null;
  card.classList.add('rx-mail-full');
  inside[0].el.before(card);
  for (const span of inside) span.el.remove();
  return null;
}
