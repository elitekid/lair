// Virtual file list supporting fixed-height rows and fixed-size grid cells. Keep only visible rows plus a small buffer above and below in the DOM.
// - Reuse rows by key and rebuild only changed signatures on refresh without clearing the body.
// - Batch scrolling with requestAnimationFrame. Read scrollTop and clientHeight once per frame, width initially and on nonzero ResizeObserver changes, and hostTop once before writes next frame after changes.
// - Arrow keys, Home, End and PageUp/Down render and focus the target row. Roving tabindex provides one tab stop.
// - The caller delegates row events to host. This module attaches no row listeners.
// - dispose releases the scroll listener, ResizeObserver and animation frame. No application state, global app or copy.

export type ListLayout =
  | { mode: 'list'; rowHeight: number; gap: number }
  | { mode: 'grid'; minWidth: number; gap: number; metaHeight: number };

export interface VirtualListOptions<T> {
  /** Scrolling .fl-body. Create only host without clearing the body. The caller attaches host before calling setItems. */
  body: HTMLElement;
  label: string;
  layout: ListLayout;
  /** Stable key for each record. */
  key(item: T): string;
  /** Rebuild signature. Reuse the row when unchanged. */
  sig(item: T): string;
  /** Create a listener-free row. This module sets position and size. */
  build(item: T): HTMLElement;
  /** When a row enters the DOM initially or after rebuilding. */
  mounted?(el: HTMLElement, item: T): void;
  /** When a row leaves the DOM. */
  unmounted?(el: HTMLElement, item: T): void;
  /** When a new item object retains the row because sig matches. */
  rebind?(el: HTMLElement, item: T): void;
  /** When the focused row changes, for breadcrumbs. */
  onCurrent?(item: T | null): void;
}

export interface VirtualList<T> {
  readonly el: HTMLElement;
  /** Replace items while anchoring the first visible item by default. Reset scrolls to the top. */
  setItems(items: readonly T[], opts?: { reset?: boolean }): void;
  /** Call just before changing DOM above the list. Capture scroll for the next setItems to avoid forced layout immediately after changes. */
  prime(): void;
  items(): readonly T[];
  setLayout(layout: ListLayout): void;
  /** Remeasure list position when content height above changes. */
  remeasure(): void;
  /** First visible key and offset from the item's top, or null while the list header is visible. Capture just before hiding the panel. */
  anchor(): { key: string; offset: number } | null;
  /** Restore the position captured by anchor(). Return false for a missing item. */
  restoreAnchor(anchor: { key: string; offset: number }): boolean;
  /** Reveal and render the item and return its row or null if missing. */
  reveal(key: string, block?: 'nearest' | 'center'): HTMLElement | null;
  /** After reveal focus the row or its nth roving element. */
  focusKey(key: string, inner?: number): HTMLElement | null;
  elementFor(key: string): HTMLElement | null;
  /** Currently rendered rows in order. */
  rendered(): HTMLElement[];
  /** Resolve item and index from a row or descendant. */
  rowOf(target: EventTarget | null): { el: HTMLElement; item: T; index: number } | null;
  indexOfKey(key: string): number;
  dispose(): void;
}

const OVERSCAN_ROWS_LIST = 4;
const OVERSCAN_ROWS_GRID = 1;
const ROW_CLASS = 'fl-vrow';

interface Entry<T> { el: HTMLElement; sig: string; item: T; index: number; epoch: number }

export function createVirtualList<T>(options: VirtualListOptions<T>): VirtualList<T> {
  const { body } = options;
  const host = document.createElement('div');
  host.className = 'fl-vlist';
  host.setAttribute('role', 'list');
  host.setAttribute('aria-label', options.label);
  host.tabIndex = -1;

  let layout = options.layout;
  let items: readonly T[] = [];
  let keys: string[] = [];
  let sigs: string[] = [];
  let indexByKey = new Map<string, number>();
  const entries = new Map<string, Entry<T>>();
  let width = 0;
  let cols = 1;
  let cellW = 0;
  let cellH = 0;
  let stride = 1;
  let epoch = 0;
  let hostTop = 0;
  let lastHeight = 0;
  let raf = 0;
  /** Measure hostTop once before writes at the next frame start to avoid forcing layout after each update or placement. */
  let measureDue = false;
  /** Scroll position captured by prime for the next setItems only. */
  let primed: { anchor: ReturnType<typeof captureAnchor>; viewHeight: number; scrollTop: number } | null = null;
  let stopKey: string | null = null;
  let currentKey: string | null = null;
  let disposed = false;

  const overscan = () => (layout.mode === 'grid' ? OVERSCAN_ROWS_GRID : OVERSCAN_ROWS_LIST);

  /** Recompute width, column count, cell size and total height. Increment epoch on changes to rewrite row positions and sizes. */
  function relayout() {
    let nextCols = 1;
    let nextW = width;
    let nextH: number;
    if (layout.mode === 'grid') {
      // Use minimum width while hidden or before initial layout to avoid 1px cells when width is unknown.
      const usable = width > 0 ? width : layout.minWidth;
      nextCols = Math.max(1, Math.floor((usable + layout.gap) / (layout.minWidth + layout.gap)));
      nextW = Math.max(layout.minWidth > 0 ? Math.min(layout.minWidth, usable) : 1, (usable - layout.gap * (nextCols - 1)) / nextCols);
      nextH = nextW + layout.metaHeight;
    } else nextH = layout.rowHeight;
    const gap = layout.gap;
    if (nextCols !== cols || Math.abs(nextW - cellW) > 0.01 || nextH !== cellH || stride !== nextH + gap) epoch += 1;
    cols = nextCols;
    cellW = nextW;
    cellH = nextH;
    stride = nextH + gap;
    const rows = Math.ceil(items.length / cols);
    host.style.height = rows > 0 ? `${rows * stride - gap}px` : '0px';
  }

  /** List position within scrollable content. Measure only initially and on size or content changes. */
  function measureHostTop() {
    hostTop = host.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  }

  function applyRoving(el: HTMLElement, on: boolean) {
    el.tabIndex = on ? 0 : -1;
    for (const inner of Array.from(el.querySelectorAll<HTMLElement>('[data-roving]'))) inner.tabIndex = on ? 0 : -1;
  }

  function place(entry: Entry<T>) {
    const row = Math.floor(entry.index / cols);
    const col = entry.index % cols;
    const left = layout.mode === 'grid' ? col * (cellW + layout.gap) : 0;
    entry.el.style.transform = `translate(${left}px, ${row * stride}px)`;
    if (entry.epoch !== epoch) {
      entry.el.style.width = `${cellW}px`;
      entry.el.style.height = `${cellH}px`;
      entry.epoch = epoch;
    }
    entry.el.setAttribute('aria-posinset', String(entry.index + 1));
  }

  function roving(el: HTMLElement): number {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === el) return -1;
    return Array.from(el.querySelectorAll<HTMLElement>('[data-roving]')).indexOf(active);
  }

  function create(index: number): Entry<T> {
    const item = items[index];
    const el = options.build(item);
    el.classList.add(ROW_CLASS);
    el.dataset.key = keys[index];
    el.setAttribute('role', 'listitem');
    el.setAttribute('aria-setsize', String(items.length));
    el.style.position = 'absolute';
    el.style.left = '0';
    el.style.top = '0';
    el.style.boxSizing = 'border-box';
    applyRoving(el, keys[index] === stopKey);
    const entry: Entry<T> = { el, sig: sigs[index], item, index, epoch: -1 };
    entries.set(keys[index], entry);
    return entry;
  }

  /** Keep stopKey when replacing because the same key will return immediately. */
  function drop(key: string, entry: Entry<T>, replacing = false) {
    options.unmounted?.(entry.el, entry.item);
    entry.el.remove();
    entries.delete(key);
    if (!replacing && stopKey === key) stopKey = null;
  }

  /** Render for scroll position top and viewport height without reading layout. */
  function render(top: number, height: number) {
    lastHeight = height;
    const n = items.length;
    if (!n) {
      for (const [key, entry] of Array.from(entries)) drop(key, entry);
      return;
    }
    const viewTop = top - hostTop;
    const rowCount = Math.ceil(n / cols);
    const firstRow = Math.max(0, Math.floor(viewTop / stride) - overscan());
    const lastRow = Math.min(rowCount - 1, Math.floor((viewTop + height) / stride) + overscan());
    const from = Math.min(n - 1, firstRow * cols);
    const to = Math.min(n - 1, (lastRow + 1) * cols - 1);
    const wanted: number[] = [];
    for (let i = from; i <= to; i += 1) wanted.push(i);
    // Retain the focused row even outside the range to preserve focus.
    const active = document.activeElement;
    if (active instanceof HTMLElement && host.contains(active)) {
      let row: HTMLElement = active;
      while (row.parentElement && row.parentElement !== host) row = row.parentElement;
      const focusIndex = row.dataset.key !== undefined ? indexByKey.get(row.dataset.key) : undefined;
      if (focusIndex !== undefined && (focusIndex < from || focusIndex > to)) {
        if (focusIndex < from) wanted.unshift(focusIndex); else wanted.push(focusIndex);
      }
    }
    const keep = new Set<string>();
    for (const i of wanted) keep.add(keys[i]);
    for (const [key, entry] of Array.from(entries)) if (!keep.has(key)) drop(key, entry);
    const ordered: HTMLElement[] = [];
    // Restore focus after replacement or reordering to the new row or its roving element if replaced, otherwise the original element.
    let refocus: HTMLElement | null = active instanceof HTMLElement && host.contains(active) ? active : null;
    for (const i of wanted) {
      const key = keys[i];
      let entry = entries.get(key);
      const created = !entry;
      if (entry && entry.sig !== sigs[i]) {
        const inner = roving(entry.el);
        const hadFocus = entry.el.contains(document.activeElement);
        const old = entry;
        // Keep the tab stop and current row key across same-key rebuilds so the replacement gets tabindex 0.
        drop(key, old, true);
        entry = create(i);
        host.insertBefore(entry.el, null);
        if (hadFocus) refocus = (inner >= 0 ? entry.el.querySelectorAll<HTMLElement>('[data-roving]')[inner] : entry.el) ?? entry.el;
        options.mounted?.(entry.el, items[i]);
      } else if (!entry) {
        entry = create(i);
      } else if (entry.item !== items[i]) {
        entry.item = items[i];
        options.rebind?.(entry.el, items[i]);
      }
      entry.index = i;
      place(entry);
      ordered.push(entry.el);
      if (created) { host.append(entry.el); options.mounted?.(entry.el, items[i]); }
    }
    // Match DOM order to item order without moving the focused element.
    let cursor: Element | null = host.firstElementChild;
    for (const el of ordered) {
      if (el === cursor) cursor = cursor.nextElementSibling;
      else host.insertBefore(el, cursor);
    }
    // Ensure one tab stop.
    if (stopKey === null || !entries.has(stopKey)) {
      const first = ordered[0];
      if (first) { stopKey = first.dataset.key ?? null; applyRoving(first, true); }
    }
    // Restore tabindex and focus after layout. Give the stop row tabindex 0 and recover focus lost during reordering.
    const stop = stopKey !== null ? entries.get(stopKey) : undefined;
    if (stop && stop.el.tabIndex !== 0) applyRoving(stop.el, true);
    if (refocus && refocus.isConnected && document.activeElement !== refocus) refocus.focus({ preventScroll: true });
  }

  function frame() {
    raf = 0;
    if (disposed) return;
    // Read before layout and row writes. Measure list position only once at frame start.
    if (measureDue) { measureDue = false; measureHostTop(); }
    render(body.scrollTop, body.clientHeight);
  }
  function requestMeasure() {
    measureDue = true;
    schedule();
  }
  function schedule() {
    if (raf || disposed) return;
    raf = requestAnimationFrame(frame);
  }

  const onScroll = () => schedule();
  body.addEventListener('scroll', onScroll, { passive: true });

  const observer = new ResizeObserver(entriesList => {
    if (disposed) return;
    const rect = entriesList[entriesList.length - 1]?.contentRect;
    // Ignore zero width while hidden to avoid single-column recalculation shifting positions on return.
    if (rect && rect.width > 0 && Math.abs(rect.width - width) > 0.5) {
      width = rect.width;
      relayout();
      measureDue = true;
    }
    schedule();
  });
  observer.observe(body);

  function setCurrent(key: string | null) {
    if (key === currentKey) return;
    currentKey = key;
    if (key !== null && key !== stopKey) {
      const old = stopKey !== null ? entries.get(stopKey) : undefined;
      if (old) applyRoving(old.el, false);
      const next = entries.get(key);
      if (next) { applyRoving(next.el, true); stopKey = key; }
    }
    const index = key !== null ? indexByKey.get(key) : undefined;
    options.onCurrent?.(index !== undefined ? items[index] : null);
  }

  const rowOfTarget = (target: EventTarget | null): { el: HTMLElement; item: T; index: number } | null => {
    if (!(target instanceof Element) || !host.contains(target)) return null;
    let row: Element = target;
    while (row.parentElement && row.parentElement !== host) row = row.parentElement;
    if (row.parentElement !== host) return null;
    const key = (row as HTMLElement).dataset.key;
    if (key === undefined) return null;
    const index = indexByKey.get(key);
    return index === undefined ? null : { el: row as HTMLElement, item: items[index], index };
  };

  host.addEventListener('focusin', event => {
    const found = rowOfTarget(event.target);
    setCurrent(found ? keys[found.index] : null);
  });

  /** Scroll only if necessary to reveal the indexed row, render and return it. */
  function showIndex(index: number, block: 'nearest' | 'center'): HTMLElement | null {
    if (index < 0 || index >= items.length) return null;
    const height = body.clientHeight;
    const top = body.scrollTop;
    const rowTop = hostTop + Math.floor(index / cols) * stride;
    const rowBottom = rowTop + cellH;
    let next = top;
    if (block === 'center') next = rowTop - Math.max(0, (height - cellH) / 2);
    else if (rowTop < top) next = rowTop;
    else if (rowBottom > top + height) next = rowBottom - height;
    next = Math.max(0, next);
    if (Math.abs(next - top) > 0.5) body.scrollTop = next;
    render(next, height);
    return entries.get(keys[index])?.el ?? null;
  }

  host.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const found = rowOfTarget(event.target);
    // Handle navigation keys only on the row itself. Leave arrow keys on nested buttons alone.
    if (!found || found.el !== event.target) return;
    const n = items.length;
    let next: number | undefined;
    const page = Math.max(1, Math.floor(lastHeight / stride) - 1) * cols;
    switch (event.key) {
      case 'ArrowDown': next = found.index + cols; break;
      case 'ArrowUp': next = found.index - cols; break;
      case 'ArrowRight': if (layout.mode === 'grid') next = found.index + 1; break;
      case 'ArrowLeft': if (layout.mode === 'grid') next = found.index - 1; break;
      case 'Home': next = 0; break;
      case 'End': next = n - 1; break;
      case 'PageDown': next = found.index + page; break;
      case 'PageUp': next = found.index - page; break;
      default: return;
    }
    // Ignore horizontal arrows outside grid mode.
    if (next === undefined) return;
    event.preventDefault();
    next = Math.max(0, Math.min(n - 1, next));
    if (next === found.index) return;
    showIndex(next, 'nearest')?.focus({ preventScroll: true });
  });

  function captureAnchor(): { key: string; offset: number } | null {
    if (!items.length) return null;
    const viewTop = body.scrollTop - hostTop;
    if (viewTop <= 0) return null;
    const row = Math.min(Math.ceil(items.length / cols) - 1, Math.floor(viewTop / stride));
    const index = Math.min(items.length - 1, row * cols);
    return { key: keys[index], offset: viewTop - row * stride };
  }

  const self: VirtualList<T> = {
    el: host,
    prime() {
      if (disposed) return;
      primed = { anchor: captureAnchor(), viewHeight: body.clientHeight, scrollTop: body.scrollTop };
    },
    setItems(next, opts) {
      if (disposed) return;
      // Batch reads before layout and row writes, using primed values when available. Remeasure list position at the next frame start.
      const read = primed;
      primed = null;
      const anchor = opts?.reset ? null : read ? read.anchor : captureAnchor();
      const viewHeight = read ? read.viewHeight : body.clientHeight;
      const scrollTop = read ? read.scrollTop : body.scrollTop;
      if (!width) width = host.clientWidth;
      items = next;
      keys = next.map(options.key);
      sigs = next.map(options.sig);
      indexByKey = new Map(keys.map((key, index) => [key, index]));
      relayout();
      requestMeasure();
      // Remove vanished rows and reindex survivors. Transfer lost focus to the list.
      let lostFocus = false;
      for (const [key, entry] of Array.from(entries)) {
        if (indexByKey.has(key)) continue;
        if (entry.el.contains(document.activeElement)) lostFocus = true;
        drop(key, entry);
      }
      for (const el of Array.from(host.children) as HTMLElement[]) el.setAttribute('aria-setsize', String(items.length));
      if (currentKey !== null && !indexByKey.has(currentKey)) { currentKey = null; options.onCurrent?.(null); }
      let top = scrollTop;
      if (opts?.reset) top = 0;
      else if (anchor) {
        const index = indexByKey.get(anchor.key);
        if (index !== undefined) top = Math.max(0, hostTop + Math.floor(index / cols) * stride + anchor.offset);
      }
      const maxTop = Math.max(0, hostTop + parseFloat(host.style.height || '0') - viewHeight);
      top = Math.min(top, Math.max(maxTop, 0));
      if (Math.abs(top - scrollTop) > 0.5) body.scrollTop = top;
      render(top, viewHeight);
      if (lostFocus) host.focus({ preventScroll: true });
    },
    items: () => items,
    setLayout(next) {
      // Read scroll and viewport height first without reading after layout writes. Remeasure list position at the next frame start.
      const anchor = captureAnchor();
      const viewHeight = body.clientHeight;
      let top = body.scrollTop;
      layout = next;
      relayout();
      requestMeasure();
      if (anchor) {
        const index = indexByKey.get(anchor.key);
        if (index !== undefined) top = Math.max(0, hostTop + Math.floor(index / cols) * stride + anchor.offset);
        body.scrollTop = top;
      }
      render(top, viewHeight);
    },
    remeasure() {
      if (disposed) return;
      const viewHeight = body.clientHeight;
      const scrollTop = body.scrollTop;
      if (!width) width = host.clientWidth;
      relayout();
      requestMeasure();
      render(scrollTop, viewHeight);
    },
    anchor: captureAnchor,
    restoreAnchor(anchor) {
      const index = indexByKey.get(anchor.key);
      if (index === undefined || disposed) return false;
      // On return from hiding read actual width and list position first, relayout at that width and restore the anchor. Leave unchanged if still hidden at zero width.
      const realWidth = host.clientWidth;
      measureHostTop();
      if (realWidth > 0 && Math.abs(realWidth - width) > 0.5) { width = realWidth; relayout(); }
      const top = Math.max(0, hostTop + Math.floor(index / cols) * stride + anchor.offset);
      body.scrollTop = top;
      render(top, body.clientHeight);
      return true;
    },
    reveal: (key, block = 'nearest') => {
      const index = indexByKey.get(key);
      return index === undefined ? null : showIndex(index, block);
    },
    focusKey(key, inner) {
      const el = self.reveal(key, 'nearest');
      if (!el) return null;
      const target = inner !== undefined && inner >= 0 ? el.querySelectorAll<HTMLElement>('[data-roving]')[inner] ?? el : el;
      target.focus({ preventScroll: true });
      return el;
    },
    elementFor: key => entries.get(key)?.el ?? null,
    rendered: () => Array.from(host.children) as HTMLElement[],
    rowOf: rowOfTarget,
    indexOfKey: key => indexByKey.get(key) ?? -1,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      body.removeEventListener('scroll', onScroll);
      observer.disconnect();
      for (const entry of entries.values()) options.unmounted?.(entry.el, entry.item);
      entries.clear();
      host.remove();
    },
  };
  return self;
}
