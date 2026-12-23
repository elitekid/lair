// Evidence chips, rows and navigation. Every reply render path calls decorateCitations idempotently.
// Share number lookup with the runtime via src/shared/evidence.ts. Delegate chip clicks to one document handler.
import { ENGINE_LABELS } from '../shared/contracts.js';
import type { DocKindView, DocLocView, EvidenceCite, EvidenceOpen, EvidenceSource, Turn, WebCite, WebEvidence, WebSourceRecord } from '../shared/contracts.js';
import { citeKey, findCitations } from '../shared/evidence.js';
import { isLocalUrl, webHost, webKey } from '../shared/web-sources.js';
import { openLinkAnywhere } from './local-link.js';
import { chatRefChipHtml } from './markdown.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { toast } from './modals.js';
import { openDocument, showTextPanel, sourceBoth, type PreviewContext } from './panels.js';
import { docKindLabel, expectSource } from './sources.js';
import { app } from './state.js';
import { messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { wireTextList } from './backend-text.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t } from '../shared/i18n/library.js';
import { t as commonText } from '../shared/i18n/common.js';

/** Format page as page N, block as paragraph N or a through b, cells as sheet!range, lines as lines a through b and image as image. */
export function locLabel(loc: DocLocView): string {
  switch (loc.kind) {
    case 'page': return t('library.evidence.loc.page', { n: loc.page });
    case 'block': return loc.from === loc.to ? t('library.evidence.loc.block', { n: loc.from }) : t('library.evidence.loc.blocks', { from: loc.from, to: loc.to });
    case 'cells': return `${loc.sheet}!${loc.range}`;
    case 'lines': return t('library.evidence.loc.lines', { from: loc.from, to: loc.to });
    default: return t('library.evidence.loc.image');
  }
}

const SKIP = 'code, pre, a, button, img, svg, script, style, textarea, .cite-chip, .cite-unknown';
const unknownTitle = (): string => t('library.evidence.unknownTitle');

function chipFor(sessionId: string, turnId: string, cite: EvidenceCite, name: string | undefined): HTMLButtonElement {
  const label = locLabel(cite.loc);
  const chip = node('button', 'cite-chip', label);
  chip.type = 'button';
  chip.dataset.sessionId = sessionId;
  chip.dataset.turnId = turnId;
  chip.dataset.s = String(cite.s);
  chip.dataset.c = String(cite.c);
  chip.title = name ?? citeKey(cite);
  chip.setAttribute('aria-label', t('library.evidence.chipAria', { target: `${name ? `${name} ` : ''}${label}` }));
  return chip;
}

/**
 * Only after completion (growing false), convert cited reply references to chips and keep unknown numbers as text with dotted underlines.
 * Skip code, links, image alt text and existing chips or underlines so repeat calls are safe.
 */
export function decorateCitations(root: HTMLElement, sessionId: string, turn: Turn, growing: boolean): void {
  const evidence = turn.evidence;
  if (growing || !evidence) return;
  decorateWebLinks(root, sessionId, turn, evidence.web);
  if (!evidence.cited.length && !evidence.unknown.length) return;
  const cited = new Map(evidence.cited.map(cite => [citeKey(cite), cite]));
  const unknown = new Set(evidence.unknown);
  const names = new Map(evidence.sources.map(source => [source.n, source.name]));
  const found: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const text = current as Text;
    if (!text.nodeValue?.includes('[') || text.parentElement?.closest(SKIP)) continue;
    found.push(text);
  }
  for (const text of found) {
    const value = text.nodeValue ?? '';
    const hits = findCitations(value);
    if (!hits.length) continue;
    // Grouped references like [S3-2, S1-5] share start and end.
    const groups: Array<{ start: number; end: number; refs: Array<{ s: number; c: number }> }> = [];
    for (const hit of hits) {
      const last = groups[groups.length - 1];
      if (last && last.start === hit.start) last.refs.push({ s: hit.s, c: hit.c });
      else groups.push({ start: hit.start, end: hit.end, refs: [{ s: hit.s, c: hit.c }] });
    }
    const parts: Array<Node | string> = [];
    let at = 0;
    let changed = false;
    for (const group of groups) {
      const known = group.refs.some(ref => cited.has(citeKey(ref)) || unknown.has(citeKey(ref)));
      if (!known) continue;
      parts.push(value.slice(at, group.start));
      at = group.end;
      changed = true;
      const original = value.slice(group.start, group.end);
      group.refs.forEach((ref, index) => {
        const key = citeKey(ref);
        const cite = cited.get(key);
        if (index > 0) parts.push(' ');
        if (cite) parts.push(chipFor(sessionId, turn.id, cite, names.get(ref.s)));
        else if (unknown.has(key)) {
          const mark = node('span', 'cite-unknown', group.refs.length === 1 ? original : `[${key}]`);
          mark.title = unknownTitle();
          parts.push(mark);
        } else parts.push(group.refs.length === 1 ? original : `[${key}]`);
      });
    }
    if (!changed) continue;
    parts.push(value.slice(at));
    text.replaceWith(...parts.filter(part => part !== '').map(part => typeof part === 'string' ? document.createTextNode(part) : part));
  }
}

// Evidence rows

/** Expanded rows keyed by chat and request. Buttons update the DOM directly, keeping expansion out of render keys. */
const openLines = new Set<string>();
/** Rows with fully expanded web sources use the same keys and direct DOM updates. */
const moreWebLines = new Set<string>();

function modeText(source: EvidenceSource): string {
  return source.mode === 'full' ? t('library.evidence.modeFull') : t('library.evidence.modeSearch', { included: source.included, total: source.total });
}

/** Collapsed document, web source and citation counts below replies plus expanded content. Return null without documents, web or skipped material. Show supplied documents even while running. */
/** Collapsed activity reference count sums referenced chats, evidence documents and web sources. */
export function evidenceRefCount(turn: Turn): number {
  return (turn.chatRefs ?? []).filter(ref => !ref.missing).length + (turn.evidence?.sources.length ?? 0) + (turn.evidence?.web?.sources.length ?? 0);
}

export function evidenceLine(sessionId: string, turn: Turn, growing: boolean): HTMLElement | null {
  const refs = (turn.chatRefs ?? []).filter(ref => !ref.missing);
  const web = turn.evidence?.web;
  const hasEvidence = Boolean(turn.evidence && (turn.evidence.sources.length || turn.evidence.skipped?.length || web));
  // Show an evidence row even for chat references alone.
  if (!hasEvidence && !refs.length) return null;
  // Use empty evidence when absent and reuse the row builder below.
  const evidence: NonNullable<Turn['evidence']> = turn.evidence ?? { sources: [], cited: [], unknown: [] } as unknown as NonNullable<Turn['evidence']>;
  const citedCount = evidence.cited.length + (evidence.citedDropped ?? 0) + (web ? web.cited.filter(cite => !isLocalUrl(cite.url)).length + (web.dropped?.cited ?? 0) : 0);
  const wrap = node('div', 'ev-line');
  wrap.dataset.turnId = turn.id;
  const key = `${sessionId}:${turn.id}`;
  const open = openLines.has(key);
  const trimmed = refs.some(ref => ref.trimmed);
  const heads = [
    refs.length ? chatText('chat.ref.count', { count: refs.length }) : '',
    evidence.sources.length ? t('library.evidence.headSources', { n: evidence.sources.length }) : evidence.skipped?.length ? t('library.evidence.headSkipped', { n: evidence.skipped.length }) : '',
    web?.sources.length ? t('library.evidence.headWeb', { n: web.sources.length }) : '',
  ].filter(Boolean);
  if (!heads.length && !refs.length) heads.push(web?.policy.off ? t('library.evidence.webOff') : t('library.evidence.webSearch'));
  const showCited = !growing && (evidence.sources.length > 0 || Boolean(web?.sources.length) || citedCount > 0);
  const headText = () => `${heads.join(' · ')}${showCited ? ` · ${t('library.evidence.cited', { n: citedCount })}` : ''}`;
  const toggle = node('button', 'tl-toggle ev-toggle', `${headText()} ${open ? commonText('common.close') : '›'}`);
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(open));
  const detail = node('div', 'ev-detail');
  detail.hidden = !open;
  toggle.addEventListener('click', () => {
    const now = !openLines.has(key);
    if (now) openLines.add(key); else openLines.delete(key);
    toggle.setAttribute('aria-expanded', String(now));
    toggle.textContent = `${headText()} ${now ? commonText('common.close') : '›'}`;
    detail.hidden = !now;
  });
  if (refs.length) {
    const item = node('div', 'ev-source ev-chat-refs');
    for (const ref of refs) item.insertAdjacentHTML('beforeend', chatRefChipHtml(ref.title, ref.id));
    if (trimmed) item.append(node('span', 'ev-note', chatText('chat.ref.trimmed')));
    detail.append(item);
  }
  for (const source of evidence.sources) {
    const item = node('div', 'ev-source');
    item.dataset.sourceNumber = String(source.n);
    const title = node('div', 'ev-source-head');
    title.append(node('span', 'ev-source-name', source.name),
      node('span', 'ev-source-meta', `${docKindLabel(source.kind as DocKindView)} · ${source.origin === 'project' ? t('library.evidence.originProject') : t('library.evidence.originRequest')} · ${modeText(source)}`));
    title.title = `S${source.n}`;
    item.append(title);
    for (const text of [...wireTextList(source.omitted, source.omittedI18n), ...wireTextList(source.notes, source.notesI18n)]) item.append(node('div', 'ev-note', text));
    const cites = evidence.cited.filter(cite => cite.s === source.n);
    if (cites.length) {
      const chips = node('div', 'ev-cites');
      for (const cite of cites) chips.append(chipFor(sessionId, turn.id, cite, source.name));
      item.append(chips);
    }
    detail.append(item);
  }
  // Citations resolved from earlier requests for material outside this request's supplied list.
  const known = new Set(evidence.sources.map(source => source.n));
  const earlier = evidence.cited.filter(cite => !known.has(cite.s));
  if (earlier.length) {
    const item = node('div', 'ev-source');
    item.append(node('div', 'ev-source-head', t('library.evidence.earlier')));
    const chips = node('div', 'ev-cites');
    for (const cite of earlier) chips.append(chipFor(sessionId, turn.id, cite, undefined));
    item.append(chips);
    detail.append(item);
  }
  if (evidence.skipped?.length) {
    const item = node('div', 'ev-source ev-skipped');
    item.append(node('div', 'ev-source-head', t('library.evidence.skipped')));
    for (const skipped of evidence.skipped) item.append(node('div', 'ev-note', `${skipped.name}: ${wireLocal(skipped.reasonI18n, skipped.reason)}`));
    detail.append(item);
  }
  if (evidence.budget?.note) detail.append(node('div', 'ev-note ev-budget', wireLocal(evidence.budget.noteI18n, evidence.budget.note)));
  if (evidence.citedDropped) detail.append(node('div', 'ev-note', t('library.evidence.citedDropped', { n: evidence.citedDropped })));
  if (web) detail.append(webSection(sessionId, turn, web));
  wrap.append(toggle, detail);
  return wrap;
}

// Opening evidence

const opening = new Set<string>();

function contextOf(sessionId: string, turnId: string, open: EvidenceOpen): PreviewContext {
  const target = open.target;
  const attachment = target && 'attachmentId' in target ? target : undefined;
  return { sessionId, turnId: attachment?.turnId ?? turnId, ...(attachment ? { jumpKind: 'attachment' as const } : {}),
    ...sourceBoth(language => t.in(language, open.origin === 'project' ? 'library.evidence.originProject' : 'library.evidence.sourceLabel')) };
}

/** On click open the original location if the runtime target matches the current file. Otherwise show the saved excerpt. */
export async function openEvidence(sessionId: string, turnId: string, s: number, c: number, opener: HTMLElement): Promise<void> {
  const key = `${sessionId}:${turnId}:${s}-${c}`;
  if (opening.has(key)) return;
  opening.add(key);
  opener.setAttribute('aria-busy', 'true');
  try {
    const result = await window.lair.request({ kind: 'source-view', action: 'evidence', sessionId, turnId, s, c });
    if (result.match && result.target) {
      // Send the original extraction revision for documents, tables and text so the runtime can recheck it. Fall back to the excerpt if changed.
      expectSource(result.target, result.sourceVersion, () => {
        void window.lair.request({ kind: 'source-view', action: 'evidence', sessionId, turnId, s, c }).then(again => {
          showExcerpt(sessionId, turnId, again.match ? { ...again, match: false, reason: 'changed', reasonText: t('library.evidence.fileChanged'), ...(again.target ? { current: again.target } : {}) } : again, opener);
        }, error => toast(messageOf(error)));
      });
      await openDocument(result.target, { name: result.name, kind: result.kind }, opener, contextOf(sessionId, turnId, result), result.loc);
      return;
    }
    showExcerpt(sessionId, turnId, result, opener);
  } catch (reason) {
    toast(messageOf(reason));
  } finally {
    opening.delete(key);
    opener.removeAttribute('aria-busy');
  }
}

/** If the original is unavailable show only the saved excerpt and reason. Never present current content as historical. */
function showExcerpt(sessionId: string, turnId: string, open: EvidenceOpen, opener: HTMLElement) {
  const label = locLabel(open.loc);
  void showTextPanel(`${open.name} · ${label}`, { sessionId, turnId, sourceLabel: t('library.evidence.excerptLabel') }, opener, '', async () => {
    const parts: HTMLElement[] = [];
    parts.push(node('p', 'lair-preview-notice ev-reason', open.reasonText || t('library.evidence.cannotOpen')));
    if (open.excerpt) {
      const quote = node('pre', 'ev-excerpt');
      quote.textContent = open.excerpt;
      const at = open.excerptAt;
      const from = !at || at.offset <= 0 ? '' : at.line ? ` ${t('library.evidence.fromLine', { n: at.line })}` : ` ${t('library.evidence.fromChar', { n: at.offset.toLocaleString(uiLocale()) })}`;
      parts.push(node('p', 'lair-preview-notice', `${t('library.evidence.excerptThen')}${from}`), quote);
    } else parts.push(node('p', 'lair-preview-notice', t('library.evidence.noExcerpt')));
    if (open.current) {
      const current = open.current;
      const button = node('button', 'lair-handoff-open ev-open-current', t('library.evidence.openCurrent'));
      button.type = 'button';
      button.addEventListener('click', () => {
        // Open at the cited line, page, block or cell instead of the beginning.
        void openDocument(current, { name: open.name, kind: open.kind }, button, { sessionId, turnId, ...sourceBoth(language => t.in(language, open.origin === 'project' ? 'library.evidence.originProject' : 'library.evidence.currentFile')) }, open.loc);
      });
      parts.push(button);
    }
    return { nodes: parts, meta: { parts: [open.name, `${label} · S${open.s}-${open.c}`] } };
  }, t('library.evidence.openFailed'));
}

// Delegate chip clicks to the document to keep one handler across reply renders.
document.addEventListener('click', event => {
  const chip = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.cite-chip') : null;
  if (!chip) return;
  const { sessionId, turnId, s, c } = chip.dataset;
  if (!sessionId || !turnId || !s || !c) return;
  event.preventDefault();
  void openEvidence(sessionId, turnId, Number(s), Number(c), chip);
});

// Web sources

/** Explain how closely the engine respects site scope in both model picker web search and evidence rows. */
export const WEB_SITES_HELP: Readonly<Record<'enforced' | 'search-only' | 'none', string>> = {
  get enforced() { return convoText('convo.webSites.enforced'); },
  get 'search-only'() { return convoText('convo.webSites.searchOnly'); },
  get none() { return convoText('convo.webSites.none', { engine: ENGINE_LABELS.grok }); },
};

const webNote = (): string => t('library.evidence.webNote');
const WEB_LIST_LIMIT = 20;
const WEB_CITE_STATES = new Set<WebCite['state']>(['opened', 'listed']);

/** Statuses with source records eligible for chips or underlines. Keep same-host, trimmed and unknown links with dotted underlines. */
function chipState(state: WebCite['state']): 'ok' | 'warn' | 'unconfirmed' {
  return WEB_CITE_STATES.has(state) ? 'ok' : state === 'open-failed' || state === 'open-unknown' ? 'warn' : 'unconfirmed';
}

function failText(source: WebSourceRecord | undefined): string {
  const parts = [source?.code ? String(source.code) : '', source?.error ?? ''].filter(Boolean);
  return parts.length ? `(${parts.join(' ')})` : '';
}

/** One-line chip status. The caller adds that only the address was checked, leaving content unverified. */
function stateText(cite: WebCite, source: WebSourceRecord | undefined): string {
  switch (cite.state) {
    case 'opened': return t('library.evidence.state.opened');
    case 'listed': return t('library.evidence.state.listed');
    case 'open-failed': return t('library.evidence.state.openFailed', { detail: failText(source) });
    case 'open-unknown': return t('library.evidence.state.openUnknown');
    case 'same-host': return t('library.evidence.state.sameHost');
    case 'trimmed': return t('library.evidence.state.trimmed');
    default: return t('library.evidence.state.unknown');
  }
}

interface WebChipData { sessionId: string; turnId: string; cite: WebCite; web: WebEvidence }
const chipData = new WeakMap<HTMLElement, WebChipData>();

function sessionOf(sessionId: string) {
  for (const pane of app.panes) if (pane.session?.id === sessionId) return pane.session;
  return undefined;
}

/** Resolve the cited source and its request record. With ref.turnId search that request and return without a source on a miss. */
function resolveWeb(data: WebChipData): { source?: WebSourceRecord; web?: WebEvidence; prior: boolean } {
  const ref = data.cite.ref;
  if (ref?.turnId && ref.turnId !== data.turnId) {
    const web = sessionOf(data.sessionId)?.turns.find(turn => turn.id === ref.turnId)?.evidence?.web;
    return { source: web?.sources.find(item => item.n === ref.n), web, prior: true };
  }
  if (ref) return { source: data.web.sources.find(item => item.n === ref.n), web: data.web, prior: false };
  const key = webKey(data.cite.url);
  return { source: key ? data.web.sources.find(item => webKey(item.url) === key) : undefined, web: data.web, prior: false };
}

function chipTitle(cite: WebCite, source: WebSourceRecord | undefined, prior: boolean): string {
  return `${stateText(cite, source)}${prior ? ` · ${t('library.evidence.priorAddress')}` : ''}${cite.outOfScope ? ` · ${t('library.evidence.outOfScope')}` : ''}. ${webNote()}.`;
}

function webChipFor(data: WebChipData, host: string): HTMLButtonElement {
  const { source, prior } = resolveWeb(data);
  const warn = chipState(data.cite.state) === 'warn';
  const chip = node('button', `cite-chip web-chip${warn ? ' is-warn' : ''}`, `${warn ? '! ' : ''}${host}`);
  chip.type = 'button';
  chip.title = chipTitle(data.cite, source, prior);
  chip.setAttribute('aria-label', t('library.evidence.webChipAria', { host, title: chip.title }));
  chipData.set(chip, data);
  return chip;
}

/**
 * Decorate reply links against engine records using webKey only after request finalization and only with web records.
 * Append domain chips for opened/listed and warnings for open-failed/open-unknown. Keep same-host/trimmed/unknown links with dotted underlines and explanations.
 * Replace bare URL links with chips. Skip code and previously decorated links for idempotence.
 */
function decorateWebLinks(root: HTMLElement, sessionId: string, turn: Turn, web: WebEvidence | undefined): void {
  if (!web?.cited.length) return;
  const byKey = new Map<string, WebCite>();
  for (const cite of web.cited) {
    if (isLocalUrl(cite.url)) continue;
    const key = webKey(cite.url);
    if (key && !byKey.has(key)) byKey.set(key, cite);
  }
  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>('a.md-link'))) {
    if (link.dataset.webDone || link.closest('code, pre, .cite-chip')) continue;
    const href = link.getAttribute('href') ?? '';
    if (isLocalUrl(href)) continue;
    const key = webKey(href);
    const cite = key ? byKey.get(key) : undefined;
    if (!cite) continue;
    link.dataset.webDone = '1';
    const data: WebChipData = { sessionId, turnId: turn.id, cite, web };
    if (chipState(cite.state) === 'unconfirmed') {
      link.classList.add('cite-unknown');
      link.title = `${stateText(cite, undefined)}. ${webNote()}.\n${href}`;
      continue;
    }
    const chip = webChipFor(data, webHost(href) ?? href);
    if (link.textContent?.trim() === href) link.replaceWith(chip);
    else if (!link.nextElementSibling?.classList.contains('web-chip')) link.after(chip);
  }
}

function sourceCiteState(source: WebSourceRecord): WebCite['state'] {
  return source.open === 'ok' ? 'opened' : source.open === 'failed' ? 'open-failed' : source.open === 'unknown' ? 'open-unknown' : 'listed';
}

function openOriginal(url: string): void { openLinkAnywhere(url, {}, (message, link) => toast(message, link ? 10000 : 4000, undefined, undefined, link)); }

function originalButton(url: string, className: string): HTMLButtonElement {
  const button = node('button', className, t('library.evidence.openOriginal'));
  button.type = 'button';
  button.addEventListener('click', event => { event.stopPropagation(); openOriginal(url); });
  return button;
}

/** Use the excerpt popup layout (showTextPanel) for title, URL, domain, query, status, excerpt and original link. */
function showWebSource(data: WebChipData, opener: HTMLElement): void {
  const { source, web, prior } = resolveWeb(data);
  const url = source?.url ?? data.cite.url;
  const host = source?.host ?? webHost(url) ?? '';
  const where = source?.title && web?.sources.some(item => item !== source && item.title === source.title) ? hostPath(url) : host;
  const title = source?.title || host || url;
  void showTextPanel(t('library.evidence.webTitle', { title }), { sessionId: data.sessionId, turnId: data.turnId, sourceLabel: t('library.evidence.webLabel') }, opener, '', async () => {
    const parts: HTMLElement[] = [];
    const lines = [t('library.evidence.detailTitle', { title: source?.title || t('library.evidence.noTitle') }), t('library.evidence.detailUrl', { url }), t('library.evidence.detailDomain', { domain: where })];
    const queries = (source?.from ?? []).map(i => web?.searches.find(item => item.i === i)?.q).filter((q): q is string => Boolean(q));
    if (queries.length) lines.push(t('library.evidence.detailQueries', { queries: queries.join(' · ') }));
    const notes = [stateText(data.cite, source)];
    if (prior) notes.push(t('library.evidence.priorAddress'));
    if (data.cite.outOfScope) notes.push(t('library.evidence.outOfScope'));
    if (data.cite.state === 'same-host' && source) notes.push(t('library.evidence.nearSource', { name: source.title || source.url }));
    if (source?.snippet) {
      const quote = node('pre', 'ev-excerpt');
      quote.textContent = source.snippet;
      parts.push(node('p', 'lair-preview-notice', t('library.evidence.engineExcerpt')), quote);
    }
    // The header icon invokes openOriginal just like the original link button.
    return { nodes: parts, meta: { parts: [where], lines, notices: [`${notes.join('. ')}. ${webNote()}.`],
      action: { icon: 'arrow-square-out', label: t('library.evidence.openOriginal'), run: () => openOriginal(url) } } };
  }, t('library.evidence.webOpenFailed'));
}

const searchStatus = (status: 'ok' | 'empty' | 'failed' | 'unknown'): string => status === 'ok' ? '' : ` · ${t(`library.evidence.search.${status}`)}`;

/** Distinguish duplicate titles by domain and path. Show queries only as ?..., omit fragments and truncate long paths. */
function hostPath(url: string): string {
  try {
    const u = new URL(url);
    const text = `${u.hostname}${u.pathname === '/' ? '' : u.pathname}${u.search.length > 1 ? '?…' : ''}`;
    return text.length > 60 ? `${text.slice(0, 30).replace(/[\uD800-\uDBFF]$/, '')}…${text.slice(-29).replace(/^[\uDC00-\uDFFF]/, '')}` : text;
  } catch { return url; }
}

/** IDs of sources sharing titles within a request. Include paths alongside their domains. */
function repeatedTitles(sources: readonly WebSourceRecord[]): Set<number> {
  const count = new Map<string, number>();
  for (const source of sources) if (source.title) count.set(source.title, (count.get(source.title) ?? 0) + 1);
  return new Set(sources.filter(source => source.title && (count.get(source.title) ?? 0) > 1).map(source => source.n));
}

function sourceTags(source: WebSourceRecord, cited: boolean): string[] {
  const tags: string[] = [];
  if (cited) tags.push(t('library.evidence.tagCited'));
  if (source.open === 'ok') tags.push(t('library.evidence.tagOpened'));
  else if (source.open === 'failed') tags.push(`${t('library.evidence.tagOpenFailed')}${failText(source)}`);
  else if (source.open === 'unknown') tags.push(t('library.evidence.tagOpenUnknown'));
  if (source.outOfScope) tags.push(t('library.evidence.tagOutOfScope'));
  return tags;
}

/** Expanded web section shows policy, queries, sources in order (cited, opened, failed or unknown, search results), unverified citations and retention limits. */
function webSection(sessionId: string, turn: Turn, web: WebEvidence): HTMLElement {
  const item = node('div', 'ev-source ev-web');
  const { policy } = web;
  const sites = policy.sites?.length ? ` · ${t('library.evidence.siteScope', { sites: policy.sites.join(', ') })} · ${WEB_SITES_HELP[policy.control]}` : '';
  item.append(node('div', 'ev-source-head', policy.off ? t('library.evidence.policyOff') : `${t('library.evidence.policyOn')}${sites}`));
  for (const search of web.searches) item.append(node('div', 'ev-note ev-web-search', `${t('library.evidence.searchLine', { i: search.i, q: search.q })}${searchStatus(search.status)}${search.error ? `: ${search.error}` : ''}`));
  const citedHere = new Set(web.cited.filter(cite => cite.ref && !cite.ref.turnId).map(cite => cite.ref!.n));
  const rank = (source: WebSourceRecord) => citedHere.has(source.n) ? 0 : source.open === 'ok' ? 1 : source.open ? 2 : 3;
  const sorted = [...web.sources].sort((a, b) => rank(a) - rank(b) || a.n - b.n);
  const repeated = repeatedTitles(web.sources);
  const moreKey = `${sessionId}:${turn.id}`;
  const rows: HTMLElement[] = [];
  for (const source of sorted) {
    const row = node('div', 'ev-web-source');
    row.dataset.sourceNumber = String(source.n);
    const name = node('button', 'ev-source-name ev-web-name', source.title || source.url);
    name.type = 'button';
    name.title = source.url;
    const data: WebChipData = { sessionId, turnId: turn.id, cite: { url: source.url, state: sourceCiteState(source), ref: { n: source.n }, ...(source.outOfScope ? { outOfScope: true } : {}) }, web };
    name.addEventListener('click', () => showWebSource(data, name));
    const meta = node('span', 'ev-source-meta', [repeated.has(source.n) ? hostPath(source.url) : source.host, ...sourceTags(source, citedHere.has(source.n))].join(' · '));
    meta.title = source.url;
    row.append(name, meta, originalButton(source.url, 'ev-web-open'));
    if (rows.length >= WEB_LIST_LIMIT) { row.classList.add('ev-web-extra'); row.hidden = !moreWebLines.has(moreKey); }
    rows.push(row);
    item.append(row);
  }
  if (sorted.length > WEB_LIST_LIMIT) {
    const hiddenCount = sorted.length - WEB_LIST_LIMIT;
    const more = node('button', 'tl-toggle ev-web-more', '');
    more.type = 'button';
    const paint = () => { const open = moreWebLines.has(moreKey); more.textContent = open ? t('library.evidence.collapse') : t('library.evidence.moreCount', { n: hiddenCount }); more.setAttribute('aria-expanded', String(open)); };
    paint();
    more.addEventListener('click', () => {
      if (moreWebLines.has(moreKey)) moreWebLines.delete(moreKey); else moreWebLines.add(moreKey);
      const open = moreWebLines.has(moreKey);
      for (const row of rows.slice(WEB_LIST_LIMIT)) row.hidden = !open;
      paint();
    });
    item.append(more);
  }
  for (const cite of web.cited) {
    if (chipState(cite.state) !== 'unconfirmed' || isLocalUrl(cite.url)) continue;
    item.append(node('div', 'ev-note ev-web-unconfirmed', t('library.evidence.unconfirmedCite', { url: cite.url, state: stateText(cite, undefined) })));
  }
  const dropped = web.dropped;
  if (dropped?.sources) item.append(node('div', 'ev-note', t('library.evidence.droppedSources', { n: dropped.sources })));
  if (dropped?.searches) item.append(node('div', 'ev-note', t('library.evidence.droppedSearches', { n: dropped.searches })));
  if (dropped?.cited) item.append(node('div', 'ev-note', t('library.evidence.droppedCited', { n: dropped.cited })));
  return item;
}

// Delegate web chip clicks to the document for the same reason as evidence chips.
document.addEventListener('click', event => {
  const chip = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.web-chip') : null;
  const data = chip ? chipData.get(chip) : undefined;
  if (!chip || !data) return;
  event.preventDefault();
  showWebSource(data, chip);
});
