// Find in an open conversation using a bar below the focused pane header. Highlight and navigate visible text matches.
// Ask the backend about older requests outside the rendered window, report matches and extend the window to those requests.
import type { FindAction, FindResult } from '../shared/contracts.js';
import { browserFindFromMenu } from './browser-find.js';
import { ensureTurnShown, shownTurns } from './chat.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { icon } from './icon-render.js';
import { searchMatches, searchText } from './search.js';
import { app, focusedPane, paneSession, scheduleRender, type Pane } from './state.js';
import { messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { editorFind } from './edit-drafts.js';
import { focusSettingsSearch, settingsActive, settingsOpen } from './settings-view.js';
import { startBlocked } from './start-gate.js';
import { openTerminalSearch } from './terminal.js';
import { reviveAllTurns } from './turn-park.js';

/** Match count limit. */
const LIMIT = 1000;
/** Skip noisy button labels and non-body content such as input fields and images. */
const SKIP = new Set(['button', 'input', 'textarea', 'select', 'script', 'style', 'svg']);
/** Join text inside these elements with neighboring text. Break at other element boundaries to prevent matches across paragraphs. */
const INLINE = new Set(['a', 'abbr', 'b', 'cite', 'code', 'del', 'em', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u']);

interface FindState {
  pane: Pane;
  sessionId: string;
  /** Disable deferred layout of offscreen bubbles in this body during search. */
  messages: HTMLElement;
  bar: HTMLElement;
  input: HTMLInputElement;
  count: HTMLElement;
  older: HTMLElement;
  body?: ReturnType<typeof collect>;
  outsideKey?: string;
  ranges: Range[];
  active: number;
  capped: boolean;
  /** Results including requests outside the window. Use only for the current query and conversation. */
  result: FindResult | null;
  checkedTail?: { id: string; reply: string; pending: boolean };
  checkingNext?: boolean;
  error: string;
  seq: number;
  /** Track the revealed request and time. After render jump to its last match or first match for newer requests. */
  pendingTurnId: string;
  pendingAt: number;
  pendingFirst: boolean;
  /** Query used to count ranges. Omit counts for newly typed queries awaiting counting. */
  counted: string;
  observer: MutationObserver;
  resize: ResizeObserver;
  order?: { ids: string[]; index: Map<string, number> };
  outside?: { result: FindResult; start: number; end: number; older: string[]; newer: string[] };
  timer: number | undefined;
  moveOnFlush: boolean;
  /** Last recount duration in ms. Increase the recount interval for large bodies accordingly. */
  cost: number;
  restoreFocus: HTMLElement | null;
}

let current: FindState | null = null;
let lastQuery = '';

function registry(): Map<string, Highlight> | null {
  // Treat highlights as a Map as in search.ts since tsconfig lacks iterable DOM declarations.
  return 'highlights' in CSS ? CSS.highlights as unknown as Map<string, Highlight> : null;
}

/** Flatten visible body text and record each fragment's start. Insert newlines at block boundaries and line breaks. */
function collect(root: HTMLElement) {
  const visible: Element[] = [];
  const hidden: Element[] = [];
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  let block: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(item) {
      if (item.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const element = item as Element;
      if (SKIP.has(element.localName)) return NodeFilter.FILTER_REJECT;
      if (!element.checkVisibility()) {
        hidden.push(element);
        return NodeFilter.FILTER_REJECT;
      }
      visible.push(element);
      return element.localName === 'br' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let item = walker.nextNode(); item; item = walker.nextNode()) {
    if (item.nodeType !== Node.TEXT_NODE) { text += '\n'; continue; }
    const value = item.nodeValue ?? '';
    if (!value) continue;
    let parent = item.parentElement;
    while (parent && parent !== root && INLINE.has(parent.localName)) parent = parent.parentElement;
    if (parent !== block) { text += '\n'; block = parent; }
    nodes.push(item as Text);
    starts.push(text.length);
    text += value;
  }
  return { text, nodes, starts, visible, hidden };
}

/** Fragment index containing the offset. For an exclusive end use the fragment containing the preceding character. */
function locate(starts: number[], position: number, end: boolean): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (end ? starts[middle] < position : starts[middle] <= position) low = middle;
    else high = middle - 1;
  }
  return low;
}

// Synchronous input can precede observer callbacks. Check CSS-only changes too just before navigation or search.
function bodyUnchanged(state: FindState, root: Element | null): boolean {
  const body = state.body;
  if (bodyChanged(state, state.observer.takeRecords()) || !body || root !== state.messages
    || body.visible.some(el => !el.checkVisibility()) || body.hidden.some(el => el.checkVisibility())) {
    state.body = undefined;
    return false;
  }
  return true;
}

function matchRanges(state: FindState, root: HTMLElement, query: string): { ranges: Range[]; capped: boolean } {
  if (bodyUnchanged(state, root) && state.counted === query) return { ranges: state.ranges, capped: state.capped };
  if (!state.body && root === state.messages) state.body = collect(root);
  const { text, nodes, starts } = state.body ?? collect(root);
  const ranges: Range[] = [];
  let capped = false;
  if (!nodes.length) return { ranges, capped: false };
  for (const match of searchMatches(text, query)) {
    if (ranges.length >= LIMIT) { capped = true; break; }
    const start = match.index;
    const end = start + match[0].length;
    const first = locate(starts, start, false);
    const last = locate(starts, end, true);
    const old = state.ranges[ranges.length];
    const from = start - starts[first];
    const to = end - starts[last];
    if (old && old.startContainer === nodes[first] && old.startOffset === from && old.endContainer === nodes[last] && old.endOffset === to) {
      ranges.push(old);
    } else {
      const range = document.createRange();
      range.setStart(nodes[first], from);
      range.setEnd(nodes[last], to);
      ranges.push(range);
    }
  }
  const same = ranges.length === state.ranges.length && ranges.every((range, i) => range === state.ranges[i]);
  return { ranges: same ? state.ranges : ranges, capped };
}

function scroller(state: FindState): HTMLElement | null {
  return state.pane.host?.querySelector<HTMLElement>('.chat-container') ?? null;
}

/** Prefer the first visible match, then the nearest above, then the first below. */
function nearest(state: FindState): number {
  const box = scroller(state)?.getBoundingClientRect();
  if (!box) return 0;
  let above = -1;
  for (let index = 0; index < state.ranges.length; index++) {
    const rect = state.ranges[index].getBoundingClientRect();
    if (rect.bottom <= box.top) { above = index; continue; }
    if (rect.top < box.bottom) return index;
    return above >= 0 ? above : index;
  }
  return Math.max(above, 0);
}

/** Keep the current match across recounts or retain its index if rerendering removed its fragment. */
function keep(previous: Range | undefined, ranges: Range[], active: number): number {
  if (previous?.startContainer.isConnected) {
    const same = ranges.findIndex(range => range.startContainer === previous.startContainer && range.startOffset === previous.startOffset);
    if (same >= 0) return same;
  }
  return Math.min(active, Math.max(0, ranges.length - 1));
}

function paint(state: FindState, sameRanges: boolean, previous: Range | undefined) {
  const map = registry();
  if (!map) return;
  map.delete('lair-search');
  if (!state.ranges.length) { map.delete('lair-find'); map.delete('lair-find-active'); return; }
  if (!sameRanges || !map.has('lair-find')) map.set('lair-find', new Highlight(...state.ranges));
  if (previous === state.ranges[state.active] && map.has('lair-find-active')) return;
  const active = new Highlight(state.ranges[state.active]);
  active.priority = 1;
  map.set('lair-find-active', active);
}

/** Center the current match when offscreen. */
function reveal(state: FindState) {
  const range = state.ranges[state.active];
  const container = scroller(state);
  if (!range || !container) return;
  const rect = range.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  if (rect.height && (rect.top < box.top || rect.bottom > box.bottom)) container.scrollTop += rect.top - box.top - container.clientHeight / 2;
}

/** Unrendered matching requests in chronological order, split around the rendered range into older and newer.
 * Newer requests exist only while viewing an earlier range. */
function outsideTurns(state: FindState): { older: string[]; newer: string[] } {
  const result = state.result;
  const shown = shownTurns(state.pane);
  const older: string[] = [];
  const newer: string[] = [];
  if (!shown || !result || result.sessionId !== state.sessionId || result.query !== searchText(state.input.value)) return { older, newer };
  // shownTurns reuses the array for an unchanged request list. Folding may change only the range.
  if (state.order?.ids !== shown.ids) {
    const index = new Map<string, number>();
    for (let i = 0; i < shown.ids.length; i++) index.set(shown.ids[i], i);
    state.order = { ids: shown.ids, index };
    state.outside = undefined;
  }
  const saved = state.outside;
  if (saved?.result === result && saved.start === shown.start && saved.end === shown.end) return saved;
  const order = state.order.index;
  for (const id of result.turnIds) {
    const index = order.get(id);
    if (index === undefined) continue;
    if (index < shown.start) older.push(id);
    else if (index >= shown.end) newer.push(id);
  }
  state.outside = { result, start: shown.start, end: shown.end, older, newer };
  return state.outside;
}

function syncCount(state: FindState, moving = false) {
  const query = searchText(state.input.value);
  const total = state.ranges.length;
  if (!query || state.counted === query) {
    const label = !query ? '' : total ? `${state.active + 1}/${total}${state.capped ? '+' : ''}` : composerText('composer.find.none');
    if (state.count.textContent !== label) state.count.textContent = label;
    state.count.classList.toggle('is-empty', Boolean(query) && !total);
  }
  if (moving) return;
  const { older, newer } = outsideTurns(state);
  const outsideKey = JSON.stringify([uiLocale(), query && state.error, older.length, older.at(-1), newer.length, newer[0]]);
  if (state.outsideKey === outsideKey) return;
  state.outsideKey = outsideKey;
  state.older.replaceChildren();
  // Return focus to the input so Enter still works after recount removes the clicked button.
  const part = (key: 'composer.find.olderMatch' | 'composer.find.newerMatch', count: number, turnId: string, first: boolean, title: string) => {
    const button = node('button', 'btn btn-ghost pane-find-reveal', composerText('composer.find.reveal'));
    button.type = 'button';
    button.title = title;
    button.addEventListener('click', () => { state.input.focus(); revealTurn(state, turnId, first); });
    const item = node('span', 'pane-find-part');
    // Insert a placeholder (\u0001) and split the translated text there to bold only the count.
    const [before, after = ''] = composerText(key, { n: count, count: '\u0001' }).split('\u0001');
    item.append(before, node('strong', '', count.toLocaleString(uiLocale())), after, button);
    state.older.append(item);
  };
  if (query && state.error) state.older.append(composerText('composer.find.error', { reason: state.error }));
  else {
    if (older.length) part('composer.find.olderMatch', older.length, older[older.length - 1], false, composerText('composer.find.gotoOlder'));
    if (newer.length) part('composer.find.newerMatch', newer.length, newer[0], true, composerText('composer.find.gotoNewer'));
  }
  state.older.classList.toggle('hidden', !state.older.childNodes.length);
}

/** Reveal an unrendered request. On render recount and jump to its last match or first match for newer requests. */
function revealTurn(state: FindState, turnId: string, first = false) {
  state.pendingTurnId = turnId;
  state.pendingAt = Date.now();
  state.pendingFirst = first;
  if (ensureTurnShown(state.pane, turnId)) scheduleRender();
  else state.pendingTurnId = '';
}

/** Observe pane moves and splits without rereading content for focus indicators or changes to other panes. */
function bodyChanged(state: FindState, records: MutationRecord[]): boolean {
  return records.some(record => {
    if (record.type === 'childList') return !state.messages.isConnected || state.messages.contains(record.target);
    if (record.type !== 'attributes' || state.messages.contains(record.target)) return true;
    const value = (record.target as Element).getAttribute(record.attributeName!);
    if (value === record.oldValue) return false;
    if (record.target !== state.pane.host || record.attributeName !== 'class') return true;
    const classes = (text: string | null) => text?.split(/\s+/).filter(name => name !== 'focused' && name !== 'pane-armed' && name !== 'multi-selected').join(' ');
    return classes(value) !== classes(record.oldValue);
  });
}

function recompute(state: FindState, move: boolean) {
  if (current !== state) return;
  if (!state.pane.host?.isConnected || paneSession(state.pane)?.id !== state.sessionId) { close(false); return; }
  const query = searchText(state.input.value);
  const messages = state.pane.host.querySelector<HTMLElement>('[data-role="messages"]');
  const previous = state.ranges[state.active];
  const started = performance.now();
  if (messages && messages !== state.messages) observeMessages(state, messages);
  if (!query || !messages) state.body = undefined;
  const found = query && messages ? matchRanges(state, messages, query) : { ranges: [], capped: false };
  state.cost = performance.now() - started;
  const sameRanges = state.ranges === found.ranges;
  state.ranges = found.ranges;
  state.capped = found.capped;
  state.counted = query;
  // Include newly added matches in the newer request notice when leaving the latest window.
  if (query && state.pane.anchor && state.outside && state.outside.end === state.order?.ids.length && tailChanged(state)) {
    checkOlder(state);
  }
  const nodes = state.pendingTurnId ? state.pane.turnNodes.get(state.pendingTurnId)?.nodes : undefined;
  if (nodes) {
    state.pendingTurnId = '';
    let index = -1;
    state.ranges.forEach((range, position) => {
      if ((index < 0 || !state.pendingFirst) && nodes.some(item => item.contains(range.startContainer))) index = position;
    });
    // Reveal the request when only the backend matched text absent from visible content, such as attachment button names.
    if (index < 0) nodes[0]?.scrollIntoView({ block: 'center' });
    state.active = index >= 0 ? index : keep(previous, state.ranges, state.active);
    paint(state, sameRanges, previous);
    if (index >= 0) reveal(state);
    syncCount(state);
    return;
  }
  state.active = move ? nearest(state) : keep(previous, state.ranges, state.active);
  paint(state, sameRanges, previous);
  if (move) reveal(state);
  syncCount(state);
}

function flush(state: FindState) {
  window.clearTimeout(state.timer);
  state.timer = undefined;
  const move = state.moveOnFlush;
  state.moveOnFlush = false;
  recompute(state, move);
}

/** Recount after typing stops. Throttle body changes such as streaming to once per 0.2 seconds or three times the last count duration for large bodies. */
function schedule(state: FindState, delay: number, move: boolean) {
  if (move) { window.clearTimeout(state.timer); state.timer = undefined; state.moveOnFlush = true; }
  if (state.timer !== undefined) return;
  state.timer = window.setTimeout(() => flush(state), delay);
}

function tailChanged(state: FindState): boolean {
  const tail = paneSession(state.pane)?.turns.at(-1);
  return tail?.id !== state.checkedTail?.id || tail?.reply !== state.checkedTail?.reply;
}

function checkOlder(state: FindState, next = false) {
  const query = searchText(state.input.value);
  const seq = ++state.seq;
  state.result = null;
  state.outside = undefined;
  state.error = '';
  state.checkingNext = next;
  const tail = paneSession(state.pane)?.turns.at(-1);
  state.checkedTail = query && tail ? { id: tail.id, reply: tail.reply, pending: true } : undefined;
  if (!query) return;
  window.lair.findInSession(state.sessionId, query).then(result => {
    if (current !== state || seq !== state.seq) return;
    if (state.checkedTail) state.checkedTail.pending = false;
    state.result = result;
    syncCount(state);
    if (state.checkingNext) {
      state.checkingNext = false;
      step(state, 1, true);
    }
  }, reason => {
    if (current !== state || seq !== state.seq) return;
    state.checkedTail = undefined;
    state.checkingNext = false;
    state.error = messageOf(reason);
    syncCount(state);
  });
}

/**
 * Move between matches. Above the first, extend to the nearest earlier matching request. Below the last, wrap to the first
 * unless viewing an earlier range, in which case move to the nearest newer matching request.
 */
function step(state: FindState, direction: 1 | -1, refreshed = false) {
  // Avoid extending again while waiting for a revealed request to render. Stop waiting after five seconds.
  if (state.pendingTurnId && Date.now() - state.pendingAt < 5000) return;
  state.pendingTurnId = '';
  const total = state.ranges.length;
  if (direction < 0 && (!total || state.active === 0)) {
    const { older } = outsideTurns(state);
    if (older.length) { revealTurn(state, older[older.length - 1]); return; }
  }
  if (direction > 0 && (!total || state.active === total - 1)) {
    // The latest answer may have grown while viewing earlier requests. Avoid searching everything for each fragment.
    // Check the changed answer once when crossing into the newer range and finish the same navigation.
    if (state.pane.anchor && state.counted && !refreshed) {
      if (state.checkedTail?.pending) {
        state.checkingNext = true;
        return;
      }
      if (tailChanged(state)) {
        checkOlder(state, true);
        return;
      }
    }
    const { newer } = outsideTurns(state);
    if (newer.length) { revealTurn(state, newer[0], true); return; }
  }
  if (!total) return;
  const previous = state.ranges[state.active];
  state.active = (state.active + direction + total) % total;
  paint(state, true, previous);
  reveal(state);
  syncCount(state, true);
}

/** During typing just show counted results near the viewport. Finish any recount deferred by body changes before moving. */
function advance(state: FindState, direction: 1 | -1) {
  if (!state.bar.isConnected || paneSession(state.pane)?.id !== state.sessionId) { close(false); return; }
  if (direction < 0) state.checkingNext = false;
  if (state.timer !== undefined) {
    const typing = state.moveOnFlush;
    flush(state);
    if (typing) return;
  } else if (state.counted && !bodyUnchanged(state, state.pane.host?.querySelector('[data-role="messages"]') ?? null)) {
    recompute(state, false);
  }
  if (current === state) step(state, direction);
}

function close(restore: boolean) {
  const state = current;
  if (!state) return;
  current = null;
  window.clearTimeout(state.timer);
  state.observer.disconnect();
  state.resize.disconnect();
  state.body = state.order = state.outside = state.checkedTail = undefined;
  state.messages.classList.remove('is-finding');
  state.bar.remove();
  const map = registry();
  map?.delete('lair-find');
  map?.delete('lair-find-active');
  if (restore && state.restoreFocus?.isConnected) state.restoreFocus.focus();
}

function observeMessages(state: FindState, messages: HTMLElement) {
  state.observer.disconnect();
  state.resize.disconnect();
  state.body = undefined;
  state.messages.classList.remove('is-finding');
  state.messages = messages;
  // Counting and navigation read text from the DOM, so requests parked far away must return first.
  reviveAllTurns(state.pane);
  // Render offscreen bubbles at actual height to prevent shifts after jumping to matches.
  messages.classList.add('is-finding');
  const attributeFilter = ['class', 'style', 'hidden', 'open'];
  state.observer.observe(messages, { childList: true, subtree: true, characterData: true, attributeFilter });
  // Hidden ancestors and pane width changes can also affect checkVisibility.
  for (let parent = messages.parentElement; parent; parent = parent.parentElement) {
    state.observer.observe(parent, { attributeFilter, attributeOldValue: true, childList: true });
  }
  state.resize.observe(messages);
}

function create(pane: Pane, sessionId: string, host: HTMLElement, messages: HTMLElement): FindState {
  const bar = node('div', 'pane-find');
  bar.setAttribute('role', 'search');
  const input = node('input', 'pane-find-input');
  input.type = 'text';
  input.placeholder = composerText('composer.find.placeholder');
  input.spellcheck = false;
  input.setAttribute('aria-label', composerText('composer.find.placeholder'));
  input.value = lastQuery;
  const count = node('span', 'pane-find-count');
  count.setAttribute('aria-live', 'polite');
  const button = (name: string, title: string, iconName: string) => {
    const item = node('button', 'pane-action-btn pane-find-btn');
    item.type = 'button';
    item.dataset.find = name;
    item.title = title;
    item.setAttribute('aria-label', title);
    item.innerHTML = icon(iconName, 12);
    return item;
  };
  const older = node('div', 'pane-find-older hidden');
  bar.append(input, count, button('previous', `${composerText('composer.find.previous')} (⇧⌘G)`, 'caret-up'), button('next', `${composerText('composer.find.next')} (⌘G)`, 'caret-down'),
    button('close', `${composerText('composer.find.close')} (Esc)`, 'x'), older);
  const active = document.activeElement;
  const invalidate = () => {
    state.body = undefined;
    if (state.counted || state.pendingTurnId) schedule(state, Math.max(200, state.cost * 3), false);
  };
  let width: number | undefined;
  const state: FindState = {
    pane, sessionId, messages, bar, input, count, older, ranges: [], active: 0, capped: false, result: null, error: '', seq: 0, pendingTurnId: '', pendingAt: 0,
    pendingFirst: false, counted: '',
    observer: new MutationObserver(records => {
      if (current !== state) return;
      if (!state.bar.isConnected || paneSession(pane)?.id !== sessionId) { close(false); return; }
      if (bodyChanged(state, records)) invalidate();
    }),
    resize: new ResizeObserver(([entry]) => {
      if (width !== undefined && width !== entry.contentRect.width) invalidate();
      width = entry.contentRect.width;
    }),
    timer: undefined, moveOnFlush: false, cost: 0,
    restoreFocus: active instanceof HTMLElement && active !== document.body ? active : null,
  };
  host.querySelector('[data-role="pane-bar"]')?.after(bar);
  observeMessages(state, messages);
  input.addEventListener('input', () => {
    if (current !== state) return;
    if (paneSession(pane)?.id !== sessionId) { close(false); return; }
    lastQuery = input.value;
    state.pendingTurnId = '';
    schedule(state, 120, true);
    checkOlder(state);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      advance(state, event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      close(true);
    }
  });
  bar.addEventListener('click', event => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-find]');
    if (!target || current !== state) return;
    if (target.dataset.find === 'close') close(true);
    else advance(state, target.dataset.find === 'previous' ? -1 : 1);
  });
  return state;
}

/** Edit menu Find, Find Next and Find Previous open the bar in the focused pane and close it elsewhere. */
export function handleFind(action: FindAction) {
  const pane = focusedPane();
  const host = pane.host;
  const messages = host?.querySelector<HTMLElement>('[data-role="messages"]');
  if (current && (current.pane !== pane || !current.bar.isConnected || current.sessionId !== paneSession(pane)?.id)) close(false);
  const session = paneSession(pane);
  if (!session || !host?.isConnected || !messages) return;
  const fresh = !current;
  const state = current ?? (current = create(pane, session.id, host, messages));
  if (fresh && searchText(state.input.value)) { recompute(state, true); checkOlder(state); }
  if (action === 'open' || fresh) { state.input.focus(); state.input.select(); return; }
  advance(state, action === 'next' ? 1 : -1);
}

/**
 * AI command entry from screen-ai-commands.ts. Open the conversation's find bar, set the query and recount immediately without routing through editor or terminal focus
 * or focusing the input. matches is the conversation count displayed in the user's find bar.
 */
export function findInChatPane(pane: Pane, query: string): { ok: true; matches: number; capped: boolean } | { ok: false } {
  const host = pane.host;
  const messages = host?.querySelector<HTMLElement>('[data-role="messages"]');
  const session = paneSession(pane);
  if (pane.terminal || !session || !host?.isConnected || !messages || !searchText(query)) return { ok: false };
  if (current && (current.pane !== pane || !current.bar.isConnected || current.sessionId !== session.id)) close(false);
  const state = current ?? (current = create(pane, session.id, host, messages));
  state.input.value = query;
  lastQuery = query;
  state.pendingTurnId = '';
  window.clearTimeout(state.timer);
  state.timer = undefined;
  state.moveOnFlush = false;
  recompute(state, true);
  if (current !== state) return { ok: false };
  checkOlder(state);
  return { ok: true, matches: state.ranges.length, capped: state.capped };
}

/** AI command to move only when this pane's find bar is open. index starts at one and is zero without matches. */
export function moveInChatFind(pane: Pane, direction: 'next' | 'previous'): { ok: true; index: number; matches: number } | { ok: true; pending: true } | { ok: false } {
  const state = current;
  if (!state || state.pane !== pane || !state.bar.isConnected || state.sessionId !== paneSession(pane)?.id) return { ok: false };
  advance(state, direction === 'next' ? 1 : -1);
  if (current !== state) return { ok: false };
  // Position remains unknown while loading older history containing the match.
  if (state.pendingTurnId || state.checkingNext) return { ok: true, pending: true };
  return { ok: true, index: state.ranges.length ? state.active + 1 : 0, matches: state.ranges.length };
}

/**
 * Route app menu, palette and command registry searches through this function for consistent targeting.
 * Ignore remote screens, search settings, block on startup, then check editor, terminal and conversation in order.
 */
export function runFind(action: FindAction) {
  // A foreground remote screen owns Find. Skip underlying conversations and settings.
  if (document.querySelector('.lair-screen')) return;
  // In settings, ⌘F focuses settings search and next/previous leave underlying conversations alone.
  if (settingsOpen()) { if (action === 'open' && settingsActive()) focusSettingsSearch(); return; }
  // Block workspace Find on the startup screen and show a one-line explanation.
  if (startBlocked()) return;
  // Search within a focused Changes or quick editor.
  if (editorFind(action)) return;
  // Route Find to a focused browser panel if its tab supports page search. Otherwise continue below.
  if (browserFindFromMenu(action)) return;
  const terminal = focusedPane().terminal;
  // Search inside the selected terminal pane.
  if (terminal && !app.panel) openTerminalSearch(terminal, action);
  else handleFind(action);
}
