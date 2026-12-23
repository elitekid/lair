// Search past requests and results. Manage sidebar content search state and rows and highlight the query in the destination message.
// Use the shared sidebar format with markers, snippets, highlights, +N and title matches. Limit each conversation to three rows.
import type { SearchResult, SearchSession, SearchWhere } from '../shared/contracts.js';
import { formatRelativeTime, messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';

const whereLabel = (where: SearchWhere): string => sidebarText(`sidebar.search.where.${where}`);

/** Latest content search sequence. Discard responses from earlier generations. */
export const contentSearch = { seq: 0, query: '', result: null as SearchResult | null, error: '' };

export function searchText(value: string): string { return value.normalize('NFC').trim(); }

export function pattern(query: string, flags: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
}

// Skip regex only for precomposed Hangul syllables and digits, which have no case variants.
export function* searchMatches(text: string, query: string) {
  if (!/^[가-힣0-9]+$/.test(query)) {
    yield* text.matchAll(pattern(query, 'giu'));
    return;
  }
  for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + query.length)) {
    yield { index, 0: query };
  }
}

/** Send content search and call done on completion. Empty queries only clear state. */
export function requestContentSearch(value: string, done: () => void): void {
  const query = searchText(value);
  const seq = ++contentSearch.seq;
  contentSearch.query = query;
  contentSearch.result = null;
  contentSearch.error = '';
  if (!query) return;
  window.lair.searchSessions(query).then(result => {
    if (seq !== contentSearch.seq) return;
    contentSearch.result = result;
    done();
  }, reason => {
    if (seq !== contentSearch.seq) return;
    contentSearch.error = messageOf(reason);
    done();
  });
}

/** Return results only for the current query, excluding previous queries. */
export function currentResult(value: string): SearchResult | null {
  const result = contentSearch.result;
  return result && result.query === searchText(value) ? result : null;
}

function marked(snippet: string, query: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let last = 0;
  for (const match of searchMatches(snippet, query)) {
    fragment.append(snippet.slice(last, match.index));
    fragment.append(node('mark', 'search-highlight', match[0]));
    last = match.index + match[0].length;
  }
  fragment.append(snippet.slice(last));
  return fragment;
}

/** Match rows below the conversation. Click to navigate to the message via open. */
export function hitsBlock(item: SearchSession, query: string, open: (turnId: string, target: string) => void): HTMLElement {
  const block = node('div', 'search-hits');
  if (!item.hits.length) { block.append(node('div', 'search-hit-title', sidebarText(item.titleMatch ? 'sidebar.search.titleMatch' : 'sidebar.search.unreadMatch'))); return block; }
  for (const hit of item.hits) {
    const button = node('button', 'search-hit');
    button.type = 'button';
    button.title = `${whereLabel(hit.where)} · ${new Date(hit.at).toLocaleString(uiLocale())}`;
    const snippet = node('span', 'search-hit-snippet');
    snippet.append(marked(hit.snippet, query));
    button.append(node('span', 'search-hit-where', whereLabel(hit.where)), snippet, node('span', 'search-hit-time', formatRelativeTime(hit.at)));
    button.addEventListener('click', () => open(hit.turnId, hit.target));
    block.append(button);
  }
  if (item.more) block.append(node('div', 'search-hit-more', `+${item.more}`));
  return block;
}

let clearTimer: number | undefined;

/**
 * Highlight every occurrence in the destination message with CSS without modifying document content. Highlights disappear on rerender.
 * Scroll to the first match's line if offscreen, for example deep in a long answer.
 */
export function highlightIn(root: HTMLElement, query: string): void {
  if (!('highlights' in CSS)) return;
  // Treat highlights as a Map since tsconfig lacks iterable DOM declarations.
  const registry = CSS.highlights as unknown as Map<string, Highlight>;
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const text = current.nodeValue ?? '';
    for (const match of searchMatches(text, query)) {
      const range = document.createRange();
      range.setStart(current, match.index);
      range.setEnd(current, match.index + match[0].length);
      ranges.push(range);
      if (ranges.length >= 200) break;
    }
  }
  window.clearTimeout(clearTimer);
  if (!ranges.length) { registry.delete('lair-search'); return; }
  registry.set('lair-search', new Highlight(...ranges));
  const scroller = root.closest<HTMLElement>('.chat-container');
  // Matches in collapsed activity logs have no dimensions. Navigate to the first visible match.
  const rect = ranges.map(range => range.getBoundingClientRect()).find(box => box.height);
  if (scroller && rect) {
    const box = scroller.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) scroller.scrollTop += rect.top - box.top - scroller.clientHeight / 2;
  }
  clearTimer = window.setTimeout(() => registry.delete('lair-search'), 12_000);
}
