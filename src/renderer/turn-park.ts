// Park chat requests far from the viewport. Replace their elements with one spacer of the measured height and bring them back when near.
// - Parked requests nobody touched are discarded and rebuilt by renderMessages. Expansion kept in module state survives the rebuild.
// - Requests the user or an AI command touched (click, key, input, inner scroll) keep their elements because native details, drafts
//   and inner scroll positions live only in the DOM.
// - Never park the latest window, active requests, or requests holding focus, selection, an open menu, a pending action or playing media.
//   In-chat find needs all text in the DOM, so it brings everything back and pauses parking.
// - This module imports nothing from the renderer to stay out of import cycles. chat.ts binds the rebuild function.

interface ParkPane { turnNodes: Map<string, { nodes: HTMLElement[] }> }

interface ParkState {
  messages: HTMLElement;
  scroller: HTMLElement;
  /** Spacers by request ID. */
  parked: Map<string, HTMLElement>;
  /** Requests brought back by the next render. They skip entrance effects. */
  revived: Set<string>;
  /** Requests the last render allowed to park. */
  candidates: string[];
  touched: WeakSet<Element>;
  movedAt: number;
  frame: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  liveTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface TurnParkDeps {
  /** Render the pane's messages again so requests removed from the parked set return. */
  rebuild(pane: object): void;
  menuTarget(): Element | null;
}

const states = new WeakMap<object, ParkState>();
let deps: TurnParkDeps | null = null;
export function bindTurnPark(next: TurnParkDeps) { deps = next; }

/** Wait after scrolling before parking. */
const REST_MS = 600;
/** Keep restored history silent for screen readers this long. The message list announces additions. */
const QUIET_MS = 1000;
/** Pending actions and opened progress details depend on attached elements. */
const BUSY = '[aria-busy="true"], .busy-shown, .is-loading, .work-group.is-open, [aria-haspopup][aria-expanded="true"]';
/** Playback position and canvas content cannot be rebuilt. */
const KEEP = 'video, audio, canvas';

/** Bring back within near, together with everything within wide. Park only beyond far to avoid alternating at one boundary. */
function reach(height: number) {
  const near = Math.max(height * 1.5, 900);
  return { near, wide: near + height, far: near + height * 2 };
}

function distance(view: DOMRect, top: number, bottom: number): number {
  return Math.max(view.top - bottom, top - view.bottom, 0);
}

function selectedRange(): Range | null {
  const selection = document.getSelection();
  return selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
}

const finding = (state: ParkState) => state.messages.classList.contains('is-finding');
const visible = (state: ParkState) => state.scroller.isConnected && state.scroller.clientHeight > 0;

/**
 * Called by renderMessages before building requests. turns lists the shown requests oldest first with fixed marking those that must stay.
 * Return spacers to place instead of requests and the requests that return without entrance effects.
 */
export function parkedTurns(pane: ParkPane, turns: ReadonlyArray<{ id: string; fixed: boolean }>, reset: boolean): { parked: ReadonlyMap<string, HTMLElement>; revived: ReadonlySet<string> } {
  const state = states.get(pane);
  if (!state) return { parked: new Map(), revived: new Set() };
  state.candidates = turns.filter(turn => !turn.fixed).map(turn => turn.id);
  if (reset) { state.parked.clear(); state.revived.clear(); }
  else if (state.parked.size) {
    const allowed = new Set(finding(state) ? [] : state.candidates);
    for (const id of [...state.parked.keys()]) if (!allowed.has(id)) { state.parked.delete(id); state.revived.add(id); }
  }
  return { parked: state.parked, revived: state.revived };
}

/** Called by renderMessages after elements are in place. */
export function turnsPlaced(pane: ParkPane) {
  const state = states.get(pane);
  if (!state) return;
  state.revived.clear();
  if (state.parked.size) schedule(pane, state);
  later(pane, state);
}

/** Bring back these requests now so callers can look up their elements immediately. Return false if none were parked. */
export function reviveTurns(pane: ParkPane, ids: Iterable<string>): boolean {
  const state = states.get(pane);
  if (!state || !deps) return false;
  let found = false;
  for (const id of ids) if (state.parked.delete(id)) { state.revived.add(id); found = true; }
  if (!found) return false;
  // Restored history is not new content. Restore announcements after the additions settle.
  state.messages.setAttribute('aria-live', 'off');
  clearTimeout(state.liveTimer);
  state.liveTimer = setTimeout(() => { state.liveTimer = undefined; state.messages.setAttribute('aria-live', 'polite'); }, QUIET_MS);
  deps.rebuild(pane);
  return true;
}

export function reviveAllTurns(pane: ParkPane): boolean {
  const state = states.get(pane);
  return state ? reviveTurns(pane, [...state.parked.keys()]) : false;
}

function schedule(pane: ParkPane, state: ParkState) {
  if (!state.frame) state.frame = requestAnimationFrame(() => { state.frame = 0; check(pane, state); });
}

function later(pane: ParkPane, state: ParkState) {
  if (state.timer !== undefined || !state.candidates.length) return;
  state.timer = setTimeout(() => { state.timer = undefined; sweep(pane, state); }, REST_MS);
}

/** Bring back requests before they reach the viewport. */
function check(pane: ParkPane, state: ParkState) {
  if (!visible(state)) return;
  if (state.parked.size) {
    const view = state.scroller.getBoundingClientRect();
    const { near, wide } = reach(view.height);
    let due = false;
    const ids: string[] = [];
    for (const [id, spacer] of state.parked) {
      const box = spacer.getBoundingClientRect();
      const away = distance(view, box.top, box.bottom);
      if (away < near) due = true;
      if (away < wide) ids.push(id);
    }
    if (due) reviveTurns(pane, ids);
  }
  later(pane, state);
}

/** Reasons to keep a request attached even when far away. */
function held(nodes: HTMLElement[], active: Element | null, menu: Element | null, range: Range | null): boolean {
  return nodes.some(item => item.contains(active) || (menu !== null && item.contains(menu)) || range?.intersectsNode(item)
    || item.matches(BUSY) || item.querySelector(BUSY) !== null
    || Array.from(item.querySelectorAll<HTMLMediaElement>('video, audio')).some(media => !media.paused));
}

/** Replace far requests with spacers. Finish all layout reads before writing. */
function sweep(pane: ParkPane, state: ParkState) {
  if (!visible(state) || finding(state)) return;
  if (performance.now() - state.movedAt < REST_MS) { later(pane, state); return; }
  const view = state.scroller.getBoundingClientRect();
  const { far } = reach(view.height);
  const active = document.activeElement;
  const menu = deps?.menuTarget() ?? null;
  const range = selectedRange();
  const plans: Array<{ id: string; nodes: HTMLElement[]; height: number }> = [];
  for (const id of state.candidates) {
    const nodes = state.parked.has(id) ? undefined : pane.turnNodes.get(id)?.nodes;
    if (!nodes?.length || nodes.some(item => item.parentElement !== state.messages)) continue;
    const drawn = nodes.filter(item => item.getClientRects().length > 0);
    if (!drawn.length) continue;
    const first = drawn[0];
    const last = drawn[drawn.length - 1];
    const top = first.getBoundingClientRect().top;
    const bottom = last.getBoundingClientRect().bottom;
    if (distance(view, top, bottom) <= far || held(nodes, active, menu, range)) continue;
    // Gaps between requests stay with the flex container. Only the outer margins of this request move into the spacer.
    const margins = (parseFloat(getComputedStyle(first).marginTop) || 0) + (parseFloat(getComputedStyle(last).marginBottom) || 0);
    plans.push({ id, nodes, height: bottom - top + margins });
  }
  for (const { id, nodes, height } of plans) {
    const spacer = document.createElement('div');
    spacer.className = 'turn-gap';
    spacer.setAttribute('aria-hidden', 'true');
    spacer.style.height = `${height}px`;
    state.messages.insertBefore(spacer, nodes[0]);
    const keep = nodes.some(item => state.touched.has(item) || item.querySelector(KEEP) !== null);
    for (const item of nodes) item.remove();
    state.parked.set(id, spacer);
    if (!keep) pane.turnNodes.delete(id);
  }
}

/** Watch one pane's message list. Call the returned function when the pane goes away. */
export function wireTurnPark(pane: ParkPane, messages: HTMLElement, scroller: HTMLElement): () => void {
  const state: ParkState = { messages, scroller, parked: new Map(), revived: new Set(), candidates: [], touched: new WeakSet(), movedAt: 0, frame: 0, timer: undefined, liveTimer: undefined };
  states.set(pane, state);
  const onScroll = () => {
    state.movedAt = performance.now();
    if (state.parked.size) schedule(pane, state); else later(pane, state);
  };
  // Mark the direct child containing the event. Activity logs keep their own expansion and scroll position in activity.ts.
  const onTouch = (event: Event) => {
    if (!(event.target instanceof Element) || event.target === messages) return;
    if (event.type === 'scroll' && event.target.classList.contains('tool-log')) return;
    let item: Element | null = event.target;
    while (item && item.parentElement !== messages) item = item.parentElement;
    if (item) state.touched.add(item);
  };
  // Selecting everything and copying must include parked text.
  const onSelection = () => {
    if (!state.parked.size) return;
    const range = selectedRange();
    if (range?.intersectsNode(messages)) reviveTurns(pane, [...state.parked].filter(([, spacer]) => range.intersectsNode(spacer)).map(([id]) => id));
  };
  const touches = ['click', 'keydown', 'input', 'change', 'toggle', 'scroll'];
  scroller.addEventListener('scroll', onScroll, { passive: true });
  for (const name of touches) messages.addEventListener(name, onTouch, { capture: true, passive: true });
  document.addEventListener('selectionchange', onSelection);
  const observer = new ResizeObserver(() => { if (state.parked.size) schedule(pane, state); else later(pane, state); });
  observer.observe(scroller);
  return () => {
    scroller.removeEventListener('scroll', onScroll);
    for (const name of touches) messages.removeEventListener(name, onTouch, { capture: true });
    document.removeEventListener('selectionchange', onSelection);
    observer.disconnect();
    cancelAnimationFrame(state.frame);
    clearTimeout(state.timer);
    clearTimeout(state.liveTimer);
    if (states.get(pane) === state) states.delete(pane);
  };
}
