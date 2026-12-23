// Windowed rows for the conversation list. Keep only rows near the viewport in the DOM and fill the rest with spacer elements.
// - Group shells, headers and date labels stay in the DOM. Only rows inside a body (folder, date group or search results) are windowed.
// - sidebar.ts keeps its keyed reconciler. This module decides which blocks a body shows and asks for a patch when that changes.
// - Heights are measured per size group from drawn rows, so spacers keep the scrollbar length and position without fixed CSS heights here.
// - Rows holding focus, an open menu or a drag stay drawn with their neighbors. The first and last rows stay drawn for Tab order.
// - Listeners and observers exist only while a long list is shown. begin(false) and stop() release them.

/** One reconciled element. Rows with a size may be windowed. Blocks without one are always drawn. */
export interface RowBlock {
  key: string;
  /** Key all element inputs and reuse the element when unchanged. */
  readonly content: string;
  make: () => HTMLElement;
  /** Synchronize header and children after creating or reusing the element. */
  sync?: (element: HTMLElement) => void;
  /** Rows sharing a size have equal heights. */
  size?: string;
  /** Height in pixels until the size is measured. */
  guess?: number;
  sessionId?: string;
}

export interface RowWindowDeps {
  /** Reconcile one body to exactly these blocks. */
  patch(parent: HTMLElement, blocks: RowBlock[]): void;
  /** Element currently drawn for a block key. */
  drawn(key: string): HTMLElement | undefined;
  /** Block key of a drawn element. */
  keyOf(element: Element): string | undefined;
  /** Elements or conversation IDs whose rows must stay drawn, such as an open menu target or a drag source. */
  held(): Array<Element | string>;
}

export interface RowWindow {
  /** Start a full list pass. Windowing is on only for long lists. */
  begin(list: HTMLElement, on: boolean): void;
  /** Choose the blocks to draw in a body during a full pass, keeping rows that are already drawn. */
  place(parent: HTMLElement, rows: RowBlock[]): RowBlock[];
  /** End a full pass after scroll restoration and draw the visible range. */
  finish(): void;
  /** Redraw the visible range after scrolling, folding or resizing. */
  update(): void;
  /** Viewport top of a conversation row computed from the model, even when it is not drawn. */
  topOf(sessionId: string): number | undefined;
  /** Drop all bodies and release listeners when the list shows something else. */
  stop(): void;
}

interface Body {
  id: number;
  el: HTMLElement;
  rows: RowBlock[];
  index: Map<string, number>;
  /** Row offsets with the total height at the end. Rebuild when heights change. */
  tops: Float64Array;
  version: number;
  /** Drawn row indices in order and a signature including spacer heights. */
  shown: number[];
  signature: string;
}

const DEFAULT_HEIGHT = 40;
/** Extend the range to multiples of this count so small scrolls keep the same rows. */
const STEP = 8;
/** Redraws per update while measured heights settle. */
const MAX_ROUNDS = 4;
/** Drop individually measured sizes from earlier searches beyond this count. */
const MAX_SIZES = 5000;

export function createRowWindow(deps: RowWindowDeps): RowWindow {
  const heights = new Map<string, number>();
  const ids = new WeakMap<HTMLElement, number>();
  let nextId = 0;
  let version = 0;
  let list: HTMLElement | null = null;
  let bodies: Body[] = [];
  let on = false;
  /** True during a full pass and while redrawing. Focus and scroll events then wait for finish. */
  let paused = false;
  let frame = 0;
  let observer: ResizeObserver | null = null;
  let watched = new Set<Element>();

  const heightOf = (row: RowBlock) => heights.get(row.size!) ?? row.guess ?? DEFAULT_HEIGHT;

  function topsOf(body: Body): Float64Array {
    if (body.version === version) return body.tops;
    const tops = new Float64Array(body.rows.length + 1);
    for (let i = 0; i < body.rows.length; i++) tops[i + 1] = tops[i] + heightOf(body.rows[i]);
    body.tops = tops;
    body.version = version;
    return tops;
  }

  /** Last row starting at or above y, clamped to the body. */
  function rowAtOffset(tops: Float64Array, y: number): number {
    let low = 0;
    let high = tops.length - 2;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (tops[middle] <= y) low = middle; else high = middle - 1;
    }
    return low;
  }

  function spacer(key: string, height: number): RowBlock {
    return {
      key, content: '',
      make: () => {
        const element = document.createElement('div');
        element.className = 'session-list-gap';
        element.setAttribute('aria-hidden', 'true');
        return element;
      },
      sync: element => { const value = `${height}px`; if (element.style.height !== value) element.style.height = value; },
    };
  }

  /** Drawn rows in order with a spacer for each omitted run. indices must be ascending. */
  function compose(body: Body, indices: number[]): { blocks: RowBlock[]; signature: string } {
    const tops = topsOf(body);
    const blocks: RowBlock[] = [];
    const parts: string[] = [];
    let next = 0;
    const gap = (to: number) => {
      if (to <= next) return;
      const place = next === 0 ? 'head' : to === body.rows.length ? 'tail' : `after:${body.rows[next - 1].key}`;
      const height = tops[to] - tops[next];
      blocks.push(spacer(`gap:${body.id}:${place}`, height));
      parts.push(`_${height}`);
    };
    for (const index of indices) {
      gap(index);
      blocks.push(body.rows[index]);
      parts.push(String(index));
      next = index + 1;
    }
    gap(body.rows.length);
    return { blocks, signature: parts.join() };
  }

  /** Tell assistive technology the full length and position because omitted rows are absent from the DOM. */
  function label(body: Body) {
    body.el.setAttribute('role', 'list');
    for (const index of body.shown) {
      const element = deps.drawn(body.rows[index].key);
      if (!element) continue;
      element.setAttribute('role', 'listitem');
      element.setAttribute('aria-setsize', String(body.rows.length));
      element.setAttribute('aria-posinset', String(index + 1));
    }
  }

  function unlabel(body: Body) {
    body.el.removeAttribute('role');
    for (const row of body.rows) {
      const element = deps.drawn(row.key);
      if (!element) continue;
      for (const name of ['role', 'aria-setsize', 'aria-posinset']) element.removeAttribute(name);
    }
  }

  /** Rows to keep outside the viewport range, by body. */
  function pinned(root: HTMLElement, visible: Body[]): Map<Body, Set<number>> {
    const pins = new Map<Body, Set<number>>();
    const pin = (body: Body | undefined, index: number) => {
      if (!body || index < 0 || index >= body.rows.length) return;
      const own = pins.get(body);
      if (own) own.add(index); else pins.set(body, new Set([index]));
    };
    const around = (at: number, index: number) => {
      const body = visible[at];
      pin(body, index);
      if (index > 0) pin(body, index - 1); else pin(visible[at - 1], (visible[at - 1]?.rows.length ?? 0) - 1);
      if (index < body.rows.length - 1) pin(body, index + 1); else pin(visible[at + 1], 0);
    };
    if (!visible.length) return pins;
    pin(visible[0], 0);
    const last = visible[visible.length - 1];
    pin(last, last.rows.length - 1);
    const active = document.activeElement;
    const held = deps.held();
    if (active) held.push(active);
    for (const item of held) {
      if (typeof item === 'string') {
        visible.forEach((body, at) => {
          const index = body.rows.findIndex(row => row.sessionId === item);
          if (index >= 0) around(at, index);
        });
        continue;
      }
      if (item === root || !root.contains(item)) continue;
      const at = visible.findIndex(body => body.el.contains(item));
      if (at < 0) {
        // Headers and other fixed elements keep the adjacent rows for Tab and Shift+Tab.
        const after = visible.findIndex(body => Boolean(item.compareDocumentPosition(body.el) & Node.DOCUMENT_POSITION_FOLLOWING));
        const before = after < 0 ? visible.length - 1 : after - 1;
        if (after >= 0) pin(visible[after], 0);
        if (before >= 0) pin(visible[before], visible[before].rows.length - 1);
        continue;
      }
      let row: Element = item;
      while (row.parentElement && row.parentElement !== visible[at].el) row = row.parentElement;
      const key = deps.keyOf(row);
      const index = key === undefined ? undefined : visible[at].index.get(key);
      if (index !== undefined) around(at, index);
    }
    return pins;
  }

  /** Read every body once, then patch only bodies whose rows or spacer heights changed. */
  function draw(root: HTMLElement, height: number): boolean {
    const top = root.getBoundingClientRect().top;
    const boxes = bodies.map(body => body.el.getBoundingClientRect());
    // Bodies inside a folded group have no box. Keep only their spacer.
    const pins = pinned(root, bodies.filter((_, at) => boxes[at].height > 0));
    let changed = false;
    bodies.forEach((body, at) => {
      const wanted = new Set(pins.get(body));
      if (boxes[at].height > 0) {
        const tops = topsOf(body);
        const from = top - boxes[at].top - height;
        const to = from + height * 3;
        if (to > 0 && from < tops[body.rows.length]) {
          const first = Math.floor(rowAtOffset(tops, from) / STEP) * STEP;
          const last = Math.min(body.rows.length, (Math.floor(rowAtOffset(tops, to) / STEP) + 1) * STEP);
          for (let index = first; index < last; index++) wanted.add(index);
        }
      }
      const shown = [...wanted].sort((a, b) => a - b);
      const { blocks, signature } = compose(body, shown);
      if (signature === body.signature) return;
      body.shown = shown;
      body.signature = signature;
      deps.patch(body.el, blocks);
      label(body);
      changed = true;
    });
    return changed;
  }

  /** Measure one drawn row per size. Return true if a height differs from the one used for spacers. */
  function measure(): boolean {
    const seen = new Set<string>();
    let changed = false;
    for (const body of bodies) {
      for (const index of body.shown) {
        const row = body.rows[index];
        if (seen.has(row.size!)) continue;
        const height = deps.drawn(row.key)?.getBoundingClientRect().height ?? 0;
        if (height <= 0) continue;
        seen.add(row.size!);
        if (Math.abs(height - heightOf(row)) > 0.01) changed = true;
        heights.set(row.size!, height);
      }
    }
    if (changed) version++;
    return changed;
  }

  /** First drawn row crossing the viewport top, used to hold its position while spacers change. */
  function firstVisible(root: HTMLElement, height: number): { element: HTMLElement; top: number } | null {
    const top = root.getBoundingClientRect().top;
    for (const body of bodies) {
      for (const index of body.shown) {
        const element = deps.drawn(body.rows[index].key);
        const box = element?.getBoundingClientRect();
        if (!element || !box || box.height <= 0 || box.bottom <= top + 0.5) continue;
        return box.top < top + height ? { element, top: box.top } : null;
      }
    }
    return null;
  }

  function update() {
    if (!on || paused || !list) return;
    const height = list.clientHeight;
    // The list has no viewport while hidden. The observer calls again when it is shown.
    if (!height) return;
    paused = true;
    try {
      const anchor = list.scrollTop > 0 ? firstVisible(list, height) : null;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const drawn = draw(list, height);
        if (drawn && anchor?.element.isConnected) {
          const shift = anchor.element.getBoundingClientRect().top - anchor.top;
          if (Math.abs(shift) >= 1) list.scrollTop += shift;
        }
        // Corrected heights or scroll can expose another range, so stop only when both settle.
        if (!measure() && !drawn) break;
      }
    } finally { paused = false; }
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; update(); });
  }

  /** Follow size changes of the list and its bodies, such as folding, resizing, style changes and showing a hidden sidebar. */
  function watch() {
    observer ??= new ResizeObserver(schedule);
    const next = new Set<Element>(bodies.map(body => body.el));
    if (list) next.add(list);
    for (const element of watched) if (!next.has(element)) observer.unobserve(element);
    for (const element of next) if (!watched.has(element)) observer.observe(element);
    watched = next;
  }

  function release() {
    cancelAnimationFrame(frame);
    frame = 0;
    observer?.disconnect();
    observer = null;
    watched = new Set();
    list?.removeEventListener('scroll', schedule);
    list?.removeEventListener('focusin', update);
  }

  function turnOff() {
    if (!on) return;
    on = false;
    release();
    for (const body of bodies) unlabel(body);
  }

  return {
    begin(root, wanted) {
      if (!wanted || list !== root) turnOff();
      paused = true;
      bodies = [];
      list = root;
      if (heights.size > MAX_SIZES) { heights.clear(); version++; }
      if (!wanted || on) return;
      on = true;
      root.addEventListener('scroll', schedule, { passive: true });
      root.addEventListener('focusin', update);
    },
    place(parent, rows) {
      if (!on || !rows.length || rows.some(row => row.size === undefined)) {
        if (on) parent.removeAttribute('role');
        return rows;
      }
      let id = ids.get(parent);
      if (id === undefined) { id = ++nextId; ids.set(parent, id); }
      const body: Body = { id, el: parent, rows, index: new Map(rows.map((row, at) => [row.key, at])), tops: new Float64Array(0), version: -1, shown: [], signature: '' };
      rows.forEach((row, at) => { if (deps.drawn(row.key)) body.shown.push(at); });
      const { blocks, signature } = compose(body, body.shown);
      body.signature = signature;
      bodies.push(body);
      return blocks;
    },
    finish() {
      paused = false;
      if (!on) return;
      for (const body of bodies) label(body);
      watch();
      update();
    },
    update,
    topOf(sessionId) {
      if (!on) return undefined;
      for (const body of bodies) {
        const index = body.rows.findIndex(row => row.sessionId === sessionId);
        if (index < 0) continue;
        const box = body.el.getBoundingClientRect();
        if (box.height > 0) return box.top + topsOf(body)[index];
      }
      return undefined;
    },
    stop() {
      turnOff();
      paused = false;
      bodies = [];
    },
  };
}
