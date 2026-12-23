/**
 * Reveal streamed reply text gradually each frame in proportion to the backlog instead of rendering entire incoming chunks.
 * Track received target text and revealed position separately for each body element.
 * In the same loop, following panes scroll a fraction of the remaining distance to bottom while immediate resize observer scrolling pauses.
 * Run only with pending text or scrolling. Discard state for detached elements.
 */

/** Catch up with the pending text over this interval in milliseconds. */
const CATCH_UP_MS = 200;
/** Maximum backlog in UTF-16 units before fast-forwarding. Clear large backlogs after returning from hidden views within a few frames. */
const MAX_BACKLOG = 2000;
/** If rendering exceeds this threshold in milliseconds, delay the next render by twice its cost to prevent long replies accumulating frame costs. */
const PAINT_BUDGET_MS = 8;
/** Fraction of remaining distance to bottom covered per frame. */
const SCROLL_EASE = 0.18;

/** Panes supply follow status, position recording and follow cancellation without exposing pane types. */
export interface RevealFollow {
  scroller: HTMLElement;
  /** Whether this pane follows the bottom and permits automatic scrolling. */
  active(): boolean;
  /** Record the new follow position. */
  setTop(top: number): void;
  /** Disable following on inferred upward user scrolling. */
  release(): void;
}

interface Reveal {
  target: string;
  shown: number;
  paint: (text: string) => void;
  nextAt: number;
  /** One-time cleanup on reveal completion or element removal for deferred final rendering. */
  after?: () => void;
}

const reveals = new Map<HTMLElement, Reveal>();
const scrolls = new Map<HTMLElement, { follow: RevealFollow; last: number }>();
let frame = 0;
let lastTick = 0;
let segmenter: Intl.Segmenter | undefined;

function instant(): boolean {
  return document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** Whether this container is scrolling smoothly here so the panes.ts resize observer should pause immediate scrolling. */
export function revealScrolling(scroller: HTMLElement): boolean {
  return scrolls.has(scroller);
}

/** Prune detached elements before adding state so replaced or closed elements cannot accumulate while idle. */
function sweep() {
  for (const [content, state] of reveals) if (!content.isConnected) { reveals.delete(content); state.after?.(); }
}

/** Call immediately after initial body rendering to start with this text fully visible. */
export function seedReveal(content: HTMLElement, text: string, paint: (text: string) => void) {
  sweep();
  reveals.set(content, { target: text, shown: text.length, paint, nextAt: 0 });
}

/** Before final rendering, return true and defer done until remaining text appears to prevent revealing the tail all at once. */
export function holdForReveal(content: HTMLElement | null | undefined, done: () => void): boolean {
  const state = content && reveals.get(content);
  if (!state || state.shown >= state.target.length || !content.isConnected) return false;
  state.after = done;
  start();
  return true;
}

/** Set newly received text as the target. Render immediately when untracked or required. Always report handled, never false. */
export function pushReveal(content: HTMLElement, text: string, paint: (text: string) => void, follow: RevealFollow | null) {
  const state = reveals.get(content);
  if (!state || instant()) {
    if (state?.target === text && state.shown === text.length) return;
    sweep();
    reveals.set(content, { target: text, shown: text.length, paint, nextAt: 0 });
    paint(text);
    return;
  }
  state.paint = paint;
  // For progress-only changes preserve revealed position and body. Continue following since row height may change.
  if (state.target !== text) {
    const extendsShown = text.startsWith(state.target.slice(0, state.shown));
    state.target = text;
    if (!extendsShown) { state.shown = text.length; paint(text); }
  }
  if (follow && !scrolls.has(follow.scroller)) scrolls.set(follow.scroller, { follow, last: follow.scroller.scrollTop });
  if (state.shown < state.target.length || scrolls.size) start();
}

function start(previous?: number) {
  if (frame) return;
  // Include previous render time in the reveal interval on consecutive frames.
  lastTick = previous ?? performance.now();
  frame = requestAnimationFrame(tick);
}

function advance(state: Reveal, dt: number): number {
  const rest = state.target.length - state.shown;
  if (rest > MAX_BACKLOG) {
    let at = state.target.length - MAX_BACKLOG;
    const code = state.target.charCodeAt(at);
    if (code >= 0xdc00 && code <= 0xdfff) at--;
    state.shown = at;
  }
  const remaining = state.target.length - state.shown;
  const want = Math.max(1, Math.ceil(remaining * Math.min(1, dt / CATCH_UP_MS)));
  segmenter ??= new Intl.Segmenter('ko', { granularity: 'grapheme' });
  // Retry with a longer slice if the initial cutoff may have split a cluster.
  for (let extra = 16; ; extra *= 4) {
    const slice = state.target.slice(state.shown, state.shown + want + extra);
    const part = segmenter.segment(slice).containing(want - 1);
    if (!part) return state.target.length;
    const taken = part.index + part.segment.length;
    if (taken < slice.length || slice.length === remaining) return state.shown + taken;
  }
}

function tick(now: number) {
  frame = 0;
  const dt = Math.min(100, now - lastTick);
  if (document.hidden) {
    // Frames pause in hidden windows. Render through the end immediately on return.
    for (const [content, state] of reveals) {
      if (!content.isConnected) { reveals.delete(content); state.after?.(); continue; }
      if (state.shown < state.target.length) { state.shown = state.target.length; state.paint(state.target); }
      if (state.after) { const done = state.after; state.after = undefined; done(); }
    }
    scrolls.clear();
    return;
  }
  const frameStart = performance.now();
  for (const [content, state] of reveals) {
    if (!content.isConnected) { reveals.delete(content); state.after?.(); continue; }
    if (state.shown >= state.target.length || now < state.nextAt) continue;
    // Defer remaining bodies to the next frame once total render cost exceeds the frame budget.
    if (performance.now() - frameStart > PAINT_BUDGET_MS) break;
    state.shown = advance(state, dt);
    const began = performance.now();
    state.paint(state.target.slice(0, state.shown));
    const cost = performance.now() - began;
    state.nextAt = cost > PAINT_BUDGET_MS ? performance.now() + cost * 2 : 0;
    if (state.shown >= state.target.length && state.after) { const done = state.after; state.after = undefined; done(); }
  }
  for (const [scroller, entry] of scrolls) {
    const { follow } = entry;
    if (!scroller.isConnected || !follow.active()) { scrolls.delete(scroller); continue; }
    // If the user scrolled above our last position, stop following without writing before the pane detects scrolling.
    if (scroller.scrollTop < entry.last - 1) { follow.release(); scrolls.delete(scroller); continue; }
    const gap = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    if (gap < 1) { scroller.scrollTop = scroller.scrollHeight; follow.setTop(scroller.scrollTop); entry.last = scroller.scrollTop; if (!pending(scroller)) scrolls.delete(scroller); continue; }
    scroller.scrollTop += Math.max(1, gap * SCROLL_EASE);
    entry.last = scroller.scrollTop;
    follow.setTop(entry.last);
  }
  for (const state of reveals.values()) if (state.shown < state.target.length) { start(now); return; }
  if (scrolls.size) { start(now); return; }
  sweep();
}

/** Whether any body in the pane still has pending text. Keep following incoming text even at the bottom. */
function pending(scroller: HTMLElement): boolean {
  for (const [content, state] of reveals) if (state.shown < state.target.length && scroller.contains(content)) return true;
  return false;
}
