// One top sidebar row of clickable set names switches sets. Size to names without ellipses and fade long names at half row width.
// Show even one set plus an icon-only add chip with tooltip and accessible name. Click for an empty set or right-click for the overview creation menu. Replace overflow with a count opening overview, keeping the current set visible without horizontal scrolling. At minimum width show one set and overflow only, allowing creation via overview.
// Measure mounted chips, cache by name and pack greedily in order. Share overview card context actions via setMenuGroups.
// Coalesce onSetsChange list, name and active set updates, state.ts onLayoutChanged and width reports from one ResizeObserver into one render per frame.
// Drop on either half of another set to reorderSet before or after it using full listSets indices including hidden chips. Overflow and add chips cannot be dragged or targeted.
// Separate set and conversation drags via DRAG_TYPE. Delegate drag events to bar as in pane-sets-overview.ts wireRoot.
// Cleanup returned by wirePaneSetsSidebar releases subscriptions, ResizeObserver, scheduled renders, click and drag handlers and menu registrations.
import { t as commonText } from '../shared/i18n/common.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { promptModal, toast } from './modals.js';
import { icon } from './icon-render.js';
import { makeSet, newMenu, openOverview, setMenuGroups } from './pane-sets-overview.js';
import { PANE_SET_NAME_MAX, listSets, onSetsChange, removeSet, renameSet, reorderSet, switchTo } from './pane-sets.js';
import { placeDroppedSession } from './pane-place.js';
import { wireSetSessionDrop } from './pane-session-drop.js';
import { MAX_LEAVES } from '../logic/pane-layout-tree.js';
import { t as workMiscText } from '../shared/i18n/work-misc.js';
import { onLayoutChanged } from './state.js';
import { node } from './util.js';

const BAR_ID = 'pane-sets-bar';
const BUTTON = '.sidebar-pane-set[data-set-id]';
const MORE = '.sidebar-pane-set.is-more';
const NEW = '.sidebar-pane-set.is-new';
/** Dedicated dataTransfer type isolates set chips from conversation drags. */
const DRAG_TYPE = 'application/x-lair-pane-set';
const DROP_MARKS = ['is-drop-before', 'is-drop-after'] as const;
/** Match chip gap, total horizontal padding and row count to app.css. */
const CHIP_GAP = 4;
const BAR_PAD_X = 24;
const ROWS = 1;

async function renameFromSidebar(id: string, current: string): Promise<void> {
  const name = await promptModal({ title: panesText('panes.sets.renameAria'), value: current, confirmLabel: commonText('common.save'), maxLength: PANE_SET_NAME_MAX });
  if (name) renameSet(id, name);
}

async function removeFromSidebar(id: string): Promise<void> {
  if (await removeSet(id) === 'ok') toast(panesText('panes.sets.removed'), 3000);
}

type Brief = ReturnType<typeof listSets>[number];

/** Measured widths capped at half the row. sets follows set order, more[h] represents h hidden sets starting at one and add creates a set. */
interface Widths { sets: number[]; more: number[]; add: number }

/** Check fit within ROWS using ordered greedy packing. */
function fits(widths: number[], avail: number): boolean {
  let rows = 1;
  let x = 0;
  for (const w of widths) {
    if (x === 0) x = w;
    // Allow half a pixel for fractional wrapping. Prefer hiding an extra chip to overflow.
    else if (x + CHIP_GAP + w > avail - 0.5) { rows += 1; x = w; }
    else x += CHIP_GAP + w;
    if (rows > ROWS) return false;
  }
  return true;
}

/** Fit one row with a remaining count on overflow. Replace the last visible chip with the current set if hidden. Drop add for one set plus overflow when narrow. Show all for hidden or unknown avail <= 0. */
function pick(sets: Brief[], avail: number, widths: Widths): { shown: Brief[]; hidden: number; showNew: boolean } {
  const n = sets.length;
  if (avail <= 0) return { shown: sets, hidden: 0, showNew: true };
  const current = sets.findIndex(set => set.current);
  const choose = (k: number): number[] => {
    const idx = Array.from({ length: k }, (_, i) => i);
    if (current >= 0 && current >= k) idx[k - 1] = current;
    return idx;
  };
  for (let k = n; k >= 1; k--) {
    const idx = choose(k);
    const list = idx.map(i => widths.sets[i]);
    if (k < n) list.push(widths.more[n - k]);
    list.push(widths.add);
    if (fits(list, avail)) return { shown: idx.map(i => sets[i]), hidden: n - k, showNew: true };
  }
  const idx = choose(1);
  return { shown: idx.map(i => sets[i]), hidden: n - 1, showNew: false };
}

function chip(className: string, label: string, title: string, lead?: HTMLElement): HTMLButtonElement {
  const button = node('button', `sidebar-pane-set${className}`);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  if (lead) button.append(lead);
  button.append(node('span', 'sidebar-pane-set-name', label));
  return button;
}

function setCard(set: Brief): HTMLElement {
  // Omit auto-sort status from the row. Toggle it via the set context menu checkbox.
  const button = chip(set.current ? ' is-current' : '', set.name, set.name);
  button.dataset.setId = set.id;
  button.draggable = true;
  button.setAttribute('aria-pressed', String(set.current));
  return button;
}

function moreCard(hidden: number): HTMLButtonElement {
  return chip(' is-more', panesText('panes.sets.moreName', { n: hidden }), panesText('panes.sets.moreAria', { n: hidden }), node('span', 'sidebar-pane-set-thumb', '⋯'));
}

function newCard(): HTMLButtonElement {
  const label = panesText('panes.sets.newSet');
  const lead = node('span', 'sidebar-pane-set-thumb');
  lead.innerHTML = icon('plus', 12);
  const button = node('button', 'sidebar-pane-set is-new');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(lead);
  return button;
}

export function wirePaneSetsSidebar(): () => void {
  const bar = document.getElementById(BAR_ID);
  if (!bar) return () => undefined;
  // Use only ResizeObserver widths to avoid forced clientWidth layout per render. Stored width includes BAR_PAD_X, while avail excludes it.
  let width = 0;
  let frame = 0;
  // Cache measured widths by active state, type, layout indicator and name to avoid forced layout for unchanged names and modes.
  const measured = new Map<string, number>();
  // Track dragged ID, chip bounds measured once at start for dragover reads, insertion chip and side, and end time to suppress subsequent clicks.
  let dragId: string | null = null;
  let dragEndedAt = -1000;
  let mark: { el: HTMLElement; after: boolean } | null = null;
  const rects = new Map<HTMLElement, DOMRect>();
  const clearMark = (): void => {
    mark?.el.classList.remove(...DROP_MARKS);
    mark = null;
  };
  const endDrag = (): void => {
    bar.querySelector('.is-dragging')?.classList.remove('is-dragging');
    clearMark();
    rects.clear();
    dragId = null;
    dragEndedAt = performance.now();
  };
  const render = (): void => {
    frame = 0;
    // End drag state here since redraw removes the dragged chip before dragend.
    if (dragId !== null) endDrag();
    const sets = listSets();
    // Hide the row only without sets.
    bar.classList.toggle('hidden', sets.length < 1);
    closeContextMenuIn(bar);
    if (sets.length < 1) { bar.replaceChildren(); return; }
    const active = bar.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const focused = active ? active.dataset.setId ?? (active.classList.contains('is-new') ? 'new' : active.classList.contains('is-more') ? 'more' : undefined) : undefined;
    const n = sets.length;
    const avail = width > 0 ? Math.max(0, width - BAR_PAD_X) : 0;
    // Match CSS max-width: 50% without rounding.
    const cap = avail / 2;
    const setEls = sets.map(setCard);
    // moreEls[h - 1] represents h hidden sets from 1 through n-1 (at most eight for nine sets).
    const moreEls = Array.from({ length: n - 1 }, (_, i) => moreCard(i + 1));
    const newEl = newCard();
    const keyOf = (el: HTMLElement, current: boolean): string => JSON.stringify([
      current, el.className, el.querySelector('.sidebar-pane-set-name')?.textContent,
    ]);
    const cands: { el: HTMLElement; key: string }[] = [
      ...setEls.map((el, i) => ({ el, key: keyOf(el, sets[i].current) })),
      ...moreEls.map(el => ({ el, key: keyOf(el, false) })),
      { el: newEl, key: keyOf(newEl, false) },
    ];
    let result: { shown: Brief[]; hidden: number; showNew: boolean };
    if (avail > 0) {
      if (measured.size > 64) measured.clear();
      const todo = cands.filter(c => !measured.has(c.key));
      if (todo.length) {
        // Remove the CSS half-row cap only while measuring intrinsic width.
        for (const c of todo) c.el.style.maxWidth = 'none';
        bar.append(...todo.map(c => c.el));
        for (const c of todo) measured.set(c.key, c.el.getBoundingClientRect().width);
        for (const c of todo) { c.el.remove(); c.el.style.maxWidth = ''; }
      }
      const raw = (c: { key: string }): number => measured.get(c.key) ?? 0;
      const eff = (c: { key: string }): number => Math.min(raw(c), cap);
      const widths: Widths = {
        sets: cands.slice(0, n).map(eff),
        more: [0, ...cands.slice(n, n + moreEls.length).map(eff)],
        add: eff(cands[cands.length - 1]),
      };
      result = pick(sets, avail, widths);
      for (const c of cands) c.el.classList.toggle('is-long', raw(c) > cap);
    } else {
      result = pick(sets, 0, { sets: [], more: [], add: 0 });
    }
    const { shown, hidden, showNew } = result;
    const cards: HTMLElement[] = shown.map(set => setEls[sets.indexOf(set)]);
    if (hidden > 0) cards.push(moreEls[hidden - 1]);
    if (showNew) cards.push(newEl);
    bar.replaceChildren(...cards);
    // When narrowing hides add, focus overflow to reach creation through overview.
    const kind = (card: HTMLElement) => card.dataset.setId ?? (card.classList.contains('is-new') ? 'new' : 'more');
    if (focused) {
      const card = cards.find(item => kind(item) === focused) ?? (focused === 'new' ? cards.find(item => kind(item) === 'more') : undefined);
      (card?.querySelector<HTMLButtonElement>(BUTTON) ?? card)?.focus({ preventScroll: true });
    }
  };
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', panesText('panes.sets.listAria'));
  const onClick = (event: MouseEvent) => {
    // Skip switching during and immediately after dragging.
    if (dragId !== null || performance.now() - dragEndedAt < 100) return;
    const target = event.target instanceof Element ? event.target : null;
    const more = target?.closest(MORE);
    if (more) { openOverview(more); return; }
    // At the limit createSet inside makeSet already reports the maximum.
    if (target?.closest(NEW)) { makeSet(); return; }
    const id = target?.closest<HTMLElement>(BUTTON)?.dataset.setId;
    if (id) switchTo(id, 'human');
  };
  bar.addEventListener('click', onClick);
  const chipOf = (event: Event): HTMLElement | null => (event.target instanceof Element ? event.target.closest<HTMLElement>(BUTTON) : null);
  const onDragStart = (event: DragEvent): void => {
    const source = chipOf(event);
    const id = source?.dataset.setId;
    if (!source || !id) { event.preventDefault(); return; }
    dragId = id;
    event.dataTransfer?.setData(DRAG_TYPE, id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    source.classList.add('is-dragging');
    bar.querySelectorAll<HTMLElement>(BUTTON).forEach(el => { rects.set(el, el.getBoundingClientRect()); });
  };
  /** True on the chip's right half for insertion after it. Use bounds measured at drag start. */
  const isAfter = (el: HTMLElement, clientX: number): boolean => {
    const box = rects.get(el);
    return box ? clientX > box.left + box.width / 2 : false;
  };
  const onDragOver = (event: DragEvent): void => {
    if (dragId === null || !event.dataTransfer?.types.includes(DRAG_TYPE)) return;
    const over = chipOf(event);
    if (!over || over.dataset.setId === dragId) { clearMark(); return; }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const after = isAfter(over, event.clientX);
    if (mark?.el === over && mark.after === after) return;
    clearMark();
    over.classList.add(after ? 'is-drop-after' : 'is-drop-before');
    mark = { el: over, after };
  };
  const onDragLeave = (event: DragEvent): void => {
    if (!(event.relatedTarget instanceof Node) || !bar.contains(event.relatedTarget)) clearMark();
  };
  const onDrop = (event: DragEvent): void => {
    if (dragId === null || !event.dataTransfer?.types.includes(DRAG_TYPE)) return;
    const over = chipOf(event);
    const id = dragId;
    const after = over ? isAfter(over, event.clientX) : false;
    // Clear drag indicators here since reordering redraws chips and removes the source before dragend.
    endDrag();
    const targetId = over?.dataset.setId;
    if (id === null || !targetId || targetId === id) return;
    event.preventDefault();
    const ids = listSets().map(set => set.id);
    const from = ids.indexOf(id);
    const at = ids.indexOf(targetId);
    if (from < 0 || at < 0) return;
    const insert = at + (after ? 1 : 0);
    reorderSet(id, from < insert ? insert - 1 : insert);
  };
  bar.addEventListener('dragstart', onDragStart);
  bar.addEventListener('dragover', onDragOver);
  bar.addEventListener('dragleave', onDragLeave);
  bar.addEventListener('drop', onDrop);
  bar.addEventListener('dragend', endDrag);
  // Coalesce redraws once per frame since one split or collapse can schedule several saves.
  const schedule = (): void => { if (!frame) frame = requestAnimationFrame(render); };
  // Redraw only on width changes, skipping height-only notifications.
  const observer = new ResizeObserver(entries => {
    // Keep hidden zero widths unknown (0) and render all. The observer reports again on visibility.
    const content = entries[entries.length - 1].contentRect.width;
    const next = content > 0 ? content + BAR_PAD_X : 0;
    if (next === width) return;
    width = next;
    schedule();
  });
  observer.observe(bar);
  const stopSessionDrop = wireSetSessionDrop(bar,
    event => dragId !== null || Boolean(event.dataTransfer?.types.includes(DRAG_TYPE)),
    (setId, sessionId) => {
      const set = listSets().find(item => item.id === setId);
      if (!set) return;
      const result = placeDroppedSession(setId, sessionId);
      switch (result) {
        case 'opened':
          toast(panesText('panes.drag.setOpened', { name: set.name }), 2500);
          break;
        case 'focused':
          toast(panesText('panes.drag.setAlreadyOpen', { name: set.name }), 2500);
          break;
        case 'full':
          toast(workMiscText('workMisc.state.maxPanels', { max: MAX_LEAVES }), 2500);
          break;
        case 'kept':
          toast(panesText('panes.place.notOpened'), 2500);
          break;
      }
    });
  const stops = [
    stopSessionDrop,
    () => bar.removeEventListener('click', onClick),
    () => {
      bar.removeEventListener('dragstart', onDragStart);
      bar.removeEventListener('dragover', onDragOver);
      bar.removeEventListener('dragleave', onDragLeave);
      bar.removeEventListener('drop', onDrop);
      bar.removeEventListener('dragend', endDrag);
      if (dragId !== null) endDrag();
    },
    () => observer.disconnect(),
    () => { cancelAnimationFrame(frame); frame = 0; },
    // Watch list, name, current set and layout changes (split, collapse, ratio and focus). state.ts reports layout changes centrally when scheduling saves.
    onSetsChange(schedule),
    onLayoutChanged(schedule),
    registerContextMenu({
      selector: `#${BAR_ID} ${BUTTON}:not(.is-more):not(.is-new)`, longPress: true,
      build: element => {
        const id = (element as HTMLElement).dataset.setId;
        if (!id) return null;
        return setMenuGroups(id, {
          open: () => { switchTo(id, 'human'); },
          rename: () => { void renameFromSidebar(id, listSets().find(set => set.id === id)?.name ?? ''); },
          remove: () => { void removeFromSidebar(id); },
        });
      },
    }),
    registerContextMenu({ selector: `#${BAR_ID} ${NEW}`, longPress: true, build: newMenu }),
  ];
  render();
  return () => { for (const stop of stops) stop(); };
}
