// Reply table width detection, hints and enlarged view. Share document listeners and observers across tables.
// Long histories can contain dozens of tables. Measure only on CSS animation start near the viewport to avoid forcing layout while streaming.
import { dismissModal, isTopModal, onModalDismiss, openModal } from './modals.js';
import { node } from './util.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';

const SEEN_ANIMATION = 'md-table-seen';
const WATCH_SELECTOR = '.chat-container, .file-preview-content, #file-preview-content';

/** Column edges in scroll coordinates. Discard with the table element. */
const columnEdges = new WeakMap<Element, { lefts: number[]; rights: number[] }>();
/** Previous width and remeasurement timer per observed target. */
const lastWidth = new WeakMap<Element, number>();
const watched = new WeakSet<Element>();
const resetTimers = new Map<Element, ReturnType<typeof setTimeout>>();

let wired = false;
let resizeObserver: ResizeObserver | null = null;
let queue: HTMLElement[] = [];
let measureFrame = 0;
const scrollPending = new Set<HTMLElement>();
let scrollFrame = 0;

/** Fully visible column count at the current scroll position. */
function visibleColumns(edges: { lefts: number[]; rights: number[] }, scrollLeft: number, clientWidth: number): number {
  let seen = 0;
  for (let index = 0; index < edges.rights.length; index++) {
    if (edges.rights[index] <= scrollLeft + clientWidth + 2 && edges.lefts[index] >= scrollLeft - 2) seen++;
  }
  return seen;
}

/** Precompute scroll state during reads so writes need no further layout reads. */
interface ScrollState { hasMore: boolean; text: string | null }

/** Compute has-more and hints from captured values without DOM writes or layout reads. */
function scrollStateOf(edges: { lefts: number[]; rights: number[] } | undefined, scrollLeft: number, clientWidth: number, scrollWidth: number): ScrollState {
  return {
    hasMore: scrollLeft + clientWidth < scrollWidth - 1,
    text: edges ? chatText('chat.table.hint', { n: edges.rights.length, seen: visibleColumns(edges, scrollLeft, clientWidth) }) : null,
  };
}

/** Toggle has-more and write changed hints only. Avoid layout reads. */
function applyScrollState(el: HTMLElement, state: ScrollState): void {
  el.classList.toggle('has-more', state.hasMore);
  if (state.text === null) return;
  const hint = el.querySelector<HTMLElement>(':scope > .md-table-bar > .md-table-hint');
  if (hint && hint.textContent !== state.text) hint.textContent = state.text;
}

function ensureBar(el: HTMLElement): void {
  if (el.querySelector(':scope > .md-table-bar')) return;
  const frame = el.querySelector(':scope > .md-table-frame');
  if (!frame) return;
  const bar = node('div', 'md-table-bar');
  const hint = node('span', 'md-table-hint');
  const big = node('button', 'lair-handoff-open md-table-big', chatText('chat.table.big'));
  big.type = 'button';
  bar.append(hint, big);
  el.insertBefore(bar, frame);
}

function enqueue(el: HTMLElement): void {
  if (!queue.includes(el)) queue.push(el);
  if (!measureFrame) measureFrame = requestAnimationFrame(measureQueue);
}

function measureQueue(): void {
  measureFrame = 0;
  const items = queue.filter(el => el.isConnected);
  queue = [];
  // Batch all reads before writes to force layout only once.
  const reads = items.map(el => {
    const scroller = el.querySelector<HTMLElement>(':scope > .md-table-frame > .md-table-scroll');
    const table = scroller?.querySelector('table');
    if (!scroller || !table) return null;
    const cells = table.rows[0] ? Array.from(table.rows[0].cells) : [];
    const edges = { lefts: cells.map(cell => cell.offsetLeft), rights: cells.map(cell => cell.offsetLeft + cell.offsetWidth) };
    const clientWidth = scroller.clientWidth;
    const scrollWidth = scroller.scrollWidth;
    // Precompute has-more and visible column count during reads too.
    return { el, scroller, edges, wide: scrollWidth - clientWidth > 1, state: scrollStateOf(edges, scroller.scrollLeft, clientWidth, scrollWidth) };
  });
  for (const read of reads) {
    if (!read) continue;
    const { el, scroller, wide } = read;
    columnEdges.set(el, read.edges);
    el.classList.toggle('is-wide', wide);
    if (wide) {
      ensureBar(el);
      scroller.tabIndex = 0;
      scroller.setAttribute('role', 'region');
      scroller.setAttribute('aria-label', chatText('chat.table.region'));
      applyScrollState(el, read.state);
    } else {
      scroller.removeAttribute('tabindex');
      scroller.removeAttribute('role');
      scroller.removeAttribute('aria-label');
      el.classList.remove('has-more');
    }
    el.classList.add('is-measured');
    watchContainer(el);
  }
}

/** Register the containing pane once with the shared observer on first measurement. */
function watchContainer(el: HTMLElement): void {
  const target = el.closest(WATCH_SELECTOR);
  if (!target || watched.has(target) || !resizeObserver) return;
  watched.add(target);
  resizeObserver.observe(target);
}

function onResize(entries: ResizeObserverEntry[]): void {
  for (const entry of entries) {
    const target = entry.target;
    if (!target.isConnected) {
      resizeObserver?.unobserve(target);
      watched.delete(target);
      const old = resetTimers.get(target);
      if (old) clearTimeout(old);
      resetTimers.delete(target);
      lastWidth.delete(target);
      continue;
    }
    const width = entry.contentRect.width;
    const previous = lastWidth.get(target);
    lastWidth.set(target, width);
    if (previous === undefined || previous === width) continue;
    const old = resetTimers.get(target);
    if (old) clearTimeout(old);
    // Once width settles remove is-measured once to restart animation and remeasure only nearby tables.
    resetTimers.set(target, setTimeout(() => {
      resetTimers.delete(target);
      if (!target.isConnected) return;
      for (const table of Array.from(target.querySelectorAll('.md-table.is-measured'))) table.classList.remove('is-measured');
    }, 120));
  }
}

function openBig(source: HTMLElement): void {
  dismissModal('.modal-overlay[data-md-table-big]');
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.mdTableBig = '';
  const panel = node('div', 'md-table-big-panel message-content');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', chatText('chat.table.dialog'));
  // Carry over the original message ID so table path links resolve in the same chat.
  const owner = source.closest<HTMLElement>('[data-reply-turn]');
  if (owner) {
    if (owner.dataset.replySession !== undefined) panel.dataset.replySession = owner.dataset.replySession;
    if (owner.dataset.replyTurn !== undefined) panel.dataset.replyTurn = owner.dataset.replyTurn;
    if (owner.dataset.replyDelegation !== undefined) panel.dataset.replyDelegation = owner.dataset.replyDelegation;
  }
  // Cloning breaks per-element WeakMap components such as web source chips. Move the actual frame into the wrapper and restore on close.
  const frame = source.querySelector<HTMLElement>(':scope > .md-table-frame');
  if (!frame) return;
  // Fix the placeholder height to prevent background scroll shifts.
  source.style.minHeight = `${source.offsetHeight}px`;
  // With is-measured use only overlay table rules and skip remeasurement by preventing animation start.
  const shell = node('div', 'md-table is-measured');
  const scroller = frame.querySelector<HTMLElement>(':scope > .md-table-scroll');
  // Temporarily remove only tabindex because the panel handles overlay scrolling.
  const hadTabIndex = scroller?.hasAttribute('tabindex') ?? false;
  const tabIndexValue = scroller?.getAttribute('tabindex') ?? null;
  if (hadTabIndex) scroller?.removeAttribute('tabindex');
  shell.append(frame);
  const head = node('div', 'md-table-big-head');
  const close = node('button', 'lair-handoff-open', commonText('common.close'));
  close.type = 'button';
  head.append(close);
  panel.append(head, shell);
  overlay.append(panel);
  document.body.append(overlay);
  const release = openModal(overlay, panel, close);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    // If rerendering detached the original table, just close without restoring it.
    if (source.isConnected) {
      source.append(frame);
      source.style.minHeight = '';
      // A missing frame prevented measurement during pane width changes while open. Remeasure once after restoration.
      enqueue(source);
      if (hadTabIndex && tabIndexValue !== null) scroller?.setAttribute('tabindex', tabIndexValue);
    }
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (!isTopModal(overlay) || event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation(); finish();
  };
  document.addEventListener('keydown', onKey, true);
  onModalDismiss(overlay, finish);
  close.addEventListener('click', finish);
  // Require both press and release on the backdrop to avoid accidental drag dismissal as in shared modals.
  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) finish(); downOnOverlay = false; });
}

/** Wire once without individual table listeners or observers. */
export function wireMdTables(): void {
  if (wired) return;
  wired = true;
  if (typeof ResizeObserver !== 'undefined') resizeObserver = new ResizeObserver(onResize);
  document.addEventListener('animationstart', event => {
    if ((event as AnimationEvent).animationName !== SEEN_ANIMATION) return;
    const el = event.target;
    if (!(el instanceof HTMLElement) || !el.classList.contains('md-table')) return;
    enqueue(el);
  });
  document.addEventListener('scroll', event => {
    const scroller = event.target;
    if (!(scroller instanceof HTMLElement) || !scroller.classList.contains('md-table-scroll')) return;
    scrollPending.add(scroller);
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const batch = Array.from(scrollPending);
      scrollPending.clear();
      // Batch all reads before writes to avoid forcing layout per table.
      const reads: Array<{ el: HTMLElement; state: ScrollState }> = [];
      for (const item of batch) {
        const el = item.closest<HTMLElement>('.md-table');
        if (!el?.isConnected) continue;
        reads.push({ el, state: scrollStateOf(columnEdges.get(el), item.scrollLeft, item.clientWidth, item.scrollWidth) });
      }
      for (const read of reads) applyScrollState(read.el, read.state);
    });
  }, { capture: true, passive: true });
  document.addEventListener('click', event => {
    const button = (event.target as Element | null)?.closest?.<HTMLElement>('.md-table-big');
    const el = button?.closest<HTMLElement>('.md-table');
    if (!button || !el) return;
    event.preventDefault();
    openBig(el);
  });
}
