// Pane set overview in a single popover above the opener.
// Each row shows a miniature saved pane tree, name, one line of titles from app.snapshot and shortcut. No history queries or IPC.
// Render on open and set list changes. Update only titles on snapshot changes. Rebuild the map only when the snapshot.sessions reference changes.
// Only while open, attach window keydown and resize, document pointerdown and focusin, state and list subscriptions and two context menus. closeOverview removes all work.
import { t as commonText } from '../shared/i18n/common.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { leaderTokenLabel } from '../logic/keybindings.js';
import { closeContextMenu, isContextMenuOpen, registerContextMenu, type MenuGroup } from './context-menu.js';
import { icon } from './icon-render.js';
import { keyLabel, leaderKeyOf } from './keybindings.js';
import { promptModal, toast } from './modals.js';
import { type SavedLayout } from './pane-tree.js';
import { leaves, type TreeNode } from '../logic/pane-layout-tree.js';
import {
  PANE_SET_NAME_MAX, PANE_SETS_MAX, briefOfPane, createSet, currentSetId, duplicateSet, layoutOfSet, listSets, moveSet, onSetsChange, recentSessionsOf, removeSet, renameSet,
  isManualSet, keepManualLayout, reorderSet, resetAutoLayout, sessionMap, setCount, switchTo, switchToNumber,
} from './pane-sets.js';
import { app, onLayoutChanged, onStateAccepted } from './state.js';
import { canRemoveTargetBackground, forgetTarget, removeTargetBackground } from './theme-targets.js';
import { transferMenuGroup } from './transfer-menu.js';
import { node } from './util.js';

type SessionMap = ReturnType<typeof sessionMap>;
type SessionList = NonNullable<typeof app.snapshot>['sessions'];

interface OpenOverview {
  root: HTMLElement;
  list: HTMLElement;
  /** Previously focused element to restore on close */
  restore: Element | null;
  /** Opener excluded from outside clicks. Click again to close. */
  anchor: Element | null;
  /** Focus return target, either the opener button or More or the current card inside a whole-row anchor. */
  focusBack: HTMLElement | null;
  /** Scheduled list focus restoration after an outside click closes the shared menu */
  refocus: number;
  stops: Array<() => void>;
  /** Dragged set ID */
  dragId: string | null;
  /** Defer layout updates to one redraw after dragging so the dragged row stays mounted. */
  laterRows: boolean;
  /** Last snapshot seen by title updates */
  seen: unknown;
  /** Conversation map and its source snapshot.sessions reference */
  sessions: SessionMap;
  sessionsRef: SessionList | undefined;
}

let open: OpenOverview | null = null;

const EMPTY: SessionMap = new Map();
const ITEM = '.pane-sets-item';
const MARGIN = 8;
const GAP = 6;
const WIDTH = 312;

export const overviewOpen = (): boolean => open !== null;

// ---- Rendering ----

/** Miniature pane outlines from the saved layout tree for overview rows and sidebar set cards. */
export function drawTree(tree: TreeNode, layout: SavedLayout): HTMLElement {
  if (tree.type === 'leaf') return node('div', 'pane-sets-pane');
  const split = node('div', 'pane-sets-split');
  split.dataset.dir = tree.dir;
  const a = drawTree(tree.a, layout);
  const b = drawTree(tree.b, layout);
  a.style.flex = `${tree.sizeA} 1 0`;
  b.style.flex = `${1 - tree.sizeA} 1 0`;
  split.append(a, b);
  return split;
}

export function setModeLabel(manual: boolean): { className: string; text: string } {
  return manual
    ? { className: 'pane-set-mode is-manual', text: panesText('panes.sets.manualLayout') }
    : { className: 'pane-set-mode', text: panesText('panes.sets.autoLayout') };
}

export function resetLayoutButton(id: string): HTMLButtonElement {
  const button = node('button', 'pane-set-reset');
  button.type = 'button';
  button.dataset.resetSetId = id;
  button.title = panesText('panes.sets.resetAutoLayout');
  button.setAttribute('aria-label', button.title);
  button.innerHTML = icon('arrow-counter-clockwise', 14);
  return button;
}

function rowAria(number: number, name: string, current: boolean, mode: string): string {
  return panesText(current ? 'panes.sets.cardCurrent' : 'panes.sets.card', { number, name }) + ' · ' + mode;
}

/** Join pane titles with ' · ' in pane order from the left and top. */
function titlesOf(id: string, sessions: SessionMap): string {
  const layout = layoutOfSet(id);
  if (!layout) return '';
  return leaves(layout.tree).map(paneId => briefOfPane(layout.panes[paneId], sessions).title).join(' · ');
}

function setRow(set: ReturnType<typeof listSets>[number], sessions: SessionMap): HTMLElement {
  const row = node('div', `pane-sets-item${set.current ? ' is-current' : ''}`);
  row.dataset.setId = set.id;
  row.setAttribute('role', 'option');
  row.setAttribute('aria-selected', String(set.current));
  const manual = isManualSet(set.id);
  const mode = setModeLabel(manual);
  row.setAttribute('aria-label', rowAria(set.number, set.name, set.current, mode.text));
  row.tabIndex = -1;
  row.draggable = true;
  const thumb = node('span', 'pane-sets-mini');
  const layout = layoutOfSet(set.id);
  if (layout) thumb.append(drawTree(layout.tree, layout));
  const body = node('span', 'pane-sets-body');
  const name = node('span', 'pane-sets-name', set.name);
  name.title = set.name;
  const heading = node('span', 'pane-sets-heading');
  heading.append(name, node('span', mode.className, mode.text));
  body.append(heading, node('span', 'pane-sets-titles', titlesOf(set.id, sessions)));
  row.append(thumb, body);
  if (manual) row.append(resetLayoutButton(set.id));
  // Show overview number keys (1–9) where direct shortcuts are unavailable, including web.
  const key = set.number <= 9 ? keyLabel(`pane-set-${set.number}` as Parameters<typeof keyLabel>[0]) || String(set.number) : '';
  if (key) row.append(node('kbd', 'pane-sets-key', key));
  return row;
}

/** New set key label combines the leader and subsequent new set key ('⌘; T'). */
function newKeyLabel(): string {
  const leader = keyLabel('pane-leader');
  const after = leaderTokenLabel(leaderKeyOf('pane-set-new'));
  return leader ? `${leader} ${after}` : after;
}

function newRow(): HTMLElement {
  const row = node('div', 'pane-sets-item pane-sets-new');
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', panesText('panes.sets.newSet'));
  row.tabIndex = -1;
  const mini = node('span', 'pane-sets-mini');
  mini.innerHTML = icon('plus', 12);
  const body = node('span', 'pane-sets-body');
  body.append(node('span', 'pane-sets-name', panesText('panes.sets.newSet')));
  row.append(mini, body, node('kbd', 'pane-sets-key', newKeyLabel()));
  return row;
}

const rowsOf = (): HTMLElement[] => open ? Array.from(open.root.querySelectorAll<HTMLElement>(ITEM)) : [];
const rowFor = (id: string): HTMLElement | undefined => rowsOf().find(row => row.dataset.setId === id);

/** Keyboard-selected row using roving tabindex. */
function selectedIndex(): number {
  return rowsOf().findIndex(row => row.tabIndex === 0);
}

function select(index: number, focus = true): void {
  const rows = rowsOf();
  if (!rows.length) return;
  const at = Math.max(0, Math.min(rows.length - 1, index));
  rows.forEach((row, i) => {
    row.tabIndex = i === at ? 0 : -1;
    row.classList.toggle('is-selected', i === at);
  });
  if (focus) rows[at].focus({ preventScroll: true });
  rows[at].scrollIntoView({ block: 'nearest' });
}

/** Rebuild the conversation map only when the snapshot.sessions reference changes. */
function currentSessions(): SessionMap {
  if (!open) return EMPTY;
  const ref = app.snapshot?.sessions;
  if (open.sessionsRef !== ref) {
    open.sessions = sessionMap();
    open.sessionsRef = ref;
  }
  return open.sessions;
}

/** Rebuild rows only for additions, removals or reordering. Preserve selection and scroll position. */
function renderRows(): void {
  if (!open) return;
  closeContextMenu();
  const picked = rowsOf()[selectedIndex()];
  const keep = picked ? picked.dataset.setId : currentSetId(); // Preserve the selected New set row without a setId.
  const top = open.list.scrollTop;
  const sessions = currentSessions();
  open.list.replaceChildren(...listSets().map(set => setRow(set, sessions)));
  open.list.scrollTop = top;
  open.root.querySelector('.pane-sets-new')?.remove();
  open.list.after(newRow());
  const rows = rowsOf();
  const index = rows.findIndex(row => row.dataset.setId === keep);
  select(index >= 0 ? index : rows.length - 1);
  open.seen = app.snapshot;
}

/** On rename alone, update only row text. */
function updateNames(): void {
  for (const set of listSets()) {
    const row = rowFor(set.id);
    const name = row?.querySelector<HTMLElement>('.pane-sets-name');
    if (!row || !name) continue;
    if (name.textContent !== set.name) name.textContent = set.name;
    name.title = set.name;
    const mode = setModeLabel(isManualSet(set.id));
    row.setAttribute('aria-label', rowAria(set.number, set.name, set.current, mode.text));
  }
}

/** On snapshot changes, update only title text without rebuilding. */
function updateTitles(): void {
  if (!open || open.seen === app.snapshot) return;
  open.seen = app.snapshot;
  const sessions = currentSessions();
  for (const row of rowsOf()) {
    const id = row.dataset.setId;
    const line = row.querySelector<HTMLElement>('.pane-sets-titles');
    if (!id || !line) continue;
    const text = titlesOf(id, sessions);
    if (line.textContent !== text) line.textContent = text;
  }
}

// ---- Actions ----

function activate(row: HTMLElement): void {
  const id = row.dataset.setId;
  if (!id) { makeSet(); return; }
  if (id === currentSetId()) { closeOverview(); return; }
  // Close before switching so the current set change notification cannot update an open list.
  closeOverview(false);
  switchTo(id, 'human');
}

/** Create and switch to a set, populating it with sessions if supplied. */
export function makeSet(sessions?: string[], name?: string): boolean {
  const created = createSet(name, sessions);
  if (!created) return false;
  closeOverview(false);
  switchTo(created.id, 'human');
  return true;
}

/** Close before deletion to avoid sharing key and outside click handling with confirmation. */
async function removeFromOverview(id: string): Promise<void> {
  closeOverview(); // Restore focus to the opener or previous input so confirmation remembers that return target.
  if (await removeSet(id) !== 'ok') return;
  toast(panesText('panes.sets.removed'), 3000);
  // Request background cleanup only for a confirmed deletion with a set-specific background.
  forgetTarget('set', id);
}

/** Close the list before opening the same rename dialog used by the sidebar. */
async function renameFromOverview(id: string): Promise<void> {
  const current = listSets().find(set => set.id === id)?.name ?? '';
  closeOverview();
  const name = await promptModal({ title: panesText('panes.sets.renameAria'), value: current, confirmLabel: commonText('common.save'), maxLength: PANE_SET_NAME_MAX });
  if (name) renameSet(id, name);
}

// ---- Keyboard and dragging ----

function onKey(event: KeyboardEvent): void {
  if (!open || event.isComposing) return;
  // Handle keys only with focus in the overview, opener or shared menu. Blank clicks focus the list itself. Other inputs and dialogs retain keys until focusin closes the overview.
  const focus = document.activeElement;
  if (!focus || (!open.root.contains(focus) && !open.anchor?.contains(focus) && !focus.closest('.lair-ctx-host'))) return;
  // An open shared context menu owns keys. Let it handle Enter, arrows, Home, End and Esc first.
  if (isContextMenuOpen()) return;
  // Leave modifier combinations including set shortcuts to app bindings.
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const handle = () => { event.preventDefault(); event.stopPropagation(); };
  const index = selectedIndex();
  const rows = rowsOf();
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  const reset = rows[index]?.querySelector<HTMLButtonElement>('.pane-set-reset');
  if (focus.matches('.pane-set-reset') && event.key === 'Enter') return;
  if (event.key === 'Tab' && reset && (event.shiftKey ? focus === reset : focus === rows[index])) {
    handle();
    if (event.shiftKey) select(index);
    else reset.focus();
    return;
  }
  if (event.key === 'Escape') { handle(); closeOverview(); }
  else if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)) { handle(); select(index + 1); }
  else if (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)) { handle(); select(index - 1); }
  else if (event.key === 'Home') { handle(); select(0); }
  else if (event.key === 'End') { handle(); select(rows.length - 1); }
  else if (event.key === 'Enter' && rows[index]) { handle(); activate(rows[index]); }
  else if (digit) {
    handle();
    const number = Number(digit[1]);
    if (number > listSets().length) return;
    if (number === listSets().findIndex(set => set.current) + 1) closeOverview();
    else { closeOverview(false); switchToNumber(number); }
  }
}

/** Close on outside clicks except the context menu and toggle opener. */
function onOutsidePointer(event: PointerEvent): void {
  // Outside clicks close only the shared menu while open. Restore selected row focus afterward even if the click took focus, so keys reach the list.
  if (isContextMenuOpen()) {
    if (open && !open.root.contains(event.target as Node)) {
      const current = open;
      clearTimeout(current.refocus);
      current.refocus = window.setTimeout(() => { if (open === current) select(selectedIndex()); }, 0);
    }
    return;
  }
  const target = event.target;
  if (!open || !(target instanceof Element) || open.root.contains(target) || open.anchor?.contains(target) || target.closest('.lair-ctx-host, [data-cell="set"], #pane-sets-bar .is-more')) return;
  closeOverview(false);
}

/** Close without restoring focus when another modal or input takes focus outside the overview, opener and shared menu. */
function onFocusIn(event: FocusEvent): void {
  const target = event.target;
  if (!open || !(target instanceof Element) || open.root.contains(target) || open.anchor?.contains(target) || target.closest('.lair-ctx-host')) return;
  closeOverview(false);
}

function clearDropMarks(): void {
  for (const row of rowsOf()) row.classList.remove('is-drop-before', 'is-drop-after');
}

function wireRoot(root: HTMLElement): void {
  root.addEventListener('click', event => {
    const reset = event.target instanceof Element ? event.target.closest<HTMLElement>('.pane-set-reset') : null;
    if (reset?.dataset.resetSetId) {
      resetAutoLayout(reset.dataset.resetSetId);
      return;
    }
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM) : null;
    if (row) activate(row);
  });
  root.addEventListener('dragstart', event => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM) : null;
    if (!open || !row?.dataset.setId) { event.preventDefault(); return; }
    open.dragId = row.dataset.setId;
    event.dataTransfer?.setData('text/plain', row.dataset.setId);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    row.classList.add('is-dragging');
  });
  root.addEventListener('dragover', event => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM) : null;
    if (!open?.dragId || !row || row.dataset.setId === open.dragId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const box = row.getBoundingClientRect();
    const after = !row.dataset.setId || event.clientY > box.top + box.height / 2;
    clearDropMarks();
    row.classList.add(after ? 'is-drop-after' : 'is-drop-before');
  });
  root.addEventListener('dragleave', event => {
    if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) clearDropMarks();
  });
  root.addEventListener('drop', event => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(ITEM) : null;
    const dragId = open?.dragId;
    clearDropMarks();
    if (!dragId || !row) return;
    event.preventDefault();
    const ids = listSets().map(set => set.id);
    const from = ids.indexOf(dragId);
    // Append over New set. Otherwise insert before or after based on the target row half.
    const box = row.getBoundingClientRect();
    const targetAt = row.dataset.setId ? ids.indexOf(row.dataset.setId) : ids.length - 1;
    const after = !row.dataset.setId || event.clientY > box.top + box.height / 2;
    const insert = targetAt + (after ? 1 : 0);
    // Reordering redraws rows and removes the dragged element before dragend can fire. Clear drag feedback here.
    if (open) open.dragId = null;
    reorderSet(dragId, from < insert ? insert - 1 : insert);
  });
  root.addEventListener('dragend', () => {
    if (open) open.dragId = null;
    for (const row of rowsOf()) row.classList.remove('is-dragging');
    clearDropMarks();
    if (open?.laterRows) { open.laterRows = false; renderRows(); }
  });
}

// One shared context menu registration covers right click, More, Shift+F10 and long press. Build synchronously from memory only.

/** Open, rename and delete vary by view. Both views share remaining actions. */
/** vertical uses up/down moves in the overview and left/right for horizontal sidebar cards. */
export interface SetMenuActions { open(): void; rename(): void; remove(): void; vertical?: boolean }

/** Shared overview and sidebar menu items for one set, or null if missing. */
export function setMenuGroups(id: string, actions: SetMenuActions): MenuGroup[] | null {
  const sets = listSets();
  const index = sets.findIndex(set => set.id === id);
  if (index < 0) return null;
  const full = sets.length >= PANE_SETS_MAX ? panesText('panes.sets.max', { max: PANE_SETS_MAX }) : undefined;
  // Offer background removal only when one theme-targets in-memory Map lookup finds a background for this set.
  const background: MenuGroup = canRemoveTargetBackground('set', id)
    ? [{ label: panesText('panes.targetBg.remove'), icon: 'image', run: () => { void removeTargetBackground('set', id); } }] : [];
  const manual = isManualSet(id);
  const reset: MenuGroup = [{ label: panesText('panes.sets.menu.autoLayout'), checked: !manual, run: () => { if (manual) resetAutoLayout(id); else keepManualLayout(id); } }];
  const groups: MenuGroup[] = [
    [
      { label: panesText('panes.sets.menu.open'), icon: 'arrow-square-out', run: actions.open },
      ...reset,
      { label: panesText('panes.sets.menu.rename'), icon: 'pencil-simple', run: actions.rename },
      { label: panesText('panes.sets.menu.duplicate'), icon: 'copy', disabled: full, run: () => { duplicateSet(id); } },
    ],
    [
      { label: panesText(actions.vertical ? 'panes.sets.menu.up' : 'panes.sets.menu.left'), icon: actions.vertical ? 'caret-up' : 'caret-left', disabled: index === 0 ? panesText('panes.sets.menu.atStart') : undefined, run: () => { moveSet(id, -1); } },
      { label: panesText(actions.vertical ? 'panes.sets.menu.down' : 'panes.sets.menu.right'), icon: actions.vertical ? 'caret-down' : 'caret-right', disabled: index === sets.length - 1 ? panesText('panes.sets.menu.atEnd') : undefined, run: () => { moveSet(id, 1); } },
    ],
    transferMenuGroup({ selection: { kind: 'pane-sets', ids: [id] } }),
    background,
    [{ label: panesText('panes.sets.menu.remove'), icon: 'trash', danger: true, disabled: sets.length < 2 ? panesText('panes.sets.menu.lastOne') : undefined, run: actions.remove }],
  ];
  return groups.filter(group => group.length > 0);
}

function setMenu(element: Element): MenuGroup[] | null {
  const id = (element as HTMLElement).dataset.setId;
  if (!id) return null;
  return setMenuGroups(id, {
    open: () => activate(rowFor(id) ?? (element as HTMLElement)),
    rename: () => { void renameFromOverview(id); },
    remove: () => { void removeFromOverview(id); },
    vertical: true,
  });
}

export function newMenu(): MenuGroup[] {
  const full = setCount() >= PANE_SETS_MAX ? panesText('panes.sets.max', { max: PANE_SETS_MAX }) : undefined;
  const projects = (app.snapshot?.projects ?? []).slice(0, 50);
  return [[
    { label: panesText('panes.sets.menu.newEmpty'), icon: 'plus', disabled: full, run: () => makeSet() },
    {
      label: panesText('panes.sets.menu.newProject'), icon: 'folder', disabled: full ?? (projects.length ? undefined : panesText('panes.sets.menu.noProjects')),
      submenu: projects.map(project => ({ label: project.name, run: () => makeSet(recentSessionsOf(project.id), project.name) })),
    },
  ]];
}

// ---- Opening and closing ----

/**
 * Use the supplied anchor, expanding it to the entire sidebar set row when inside that row.
 * Without one (leader W or command), prefer the visible top sidebar row and open below. Otherwise open above the status bar set field or use null for bottom left.
 */
function placeOf(anchor?: Element | null): Element | null {
  const bar = document.getElementById('pane-sets-bar');
  const visibleBar = bar && !bar.classList.contains('hidden') && bar.getClientRects().length ? bar : null;
  if (anchor?.isConnected) return bar && bar.contains(anchor) ? bar : anchor;
  return visibleBar ?? document.querySelector('[data-cell="set"]');
}

/** Measure once on open. Align left below anchors in the top half and above others. Stay inside the window. */
function place(root: HTMLElement, anchor: Element | null): void {
  const box = anchor?.getBoundingClientRect();
  // Exclude hidden zero-size and offscreen anchors.
  const rect = box && box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight ? box : undefined;
  const width = Math.min(WIDTH, window.innerWidth - MARGIN * 2);
  const left = rect ? Math.max(MARGIN, Math.min(rect.left, window.innerWidth - width - MARGIN)) : MARGIN;
  root.style.left = `${left}px`;
  if (rect && rect.top + rect.height / 2 < window.innerHeight / 2) {
    // Expand below anchors in the top half.
    root.style.top = `${rect.bottom + GAP}px`;
    root.style.bottom = '';
    root.style.maxHeight = `${Math.min(window.innerHeight - MARGIN * 2, Math.max(160, window.innerHeight - (rect.bottom + GAP) - MARGIN))}px`;
  } else {
    const top = rect ? rect.top : window.innerHeight - MARGIN;
    root.style.top = '';
    root.style.bottom = `${Math.max(MARGIN, window.innerHeight - top + GAP)}px`;
    // Cap even the 160px minimum at available height after vertical margins.
    root.style.maxHeight = `${Math.min(window.innerHeight - MARGIN * 2, Math.max(160, top - GAP - MARGIN))}px`;
  }
  // After positioning and sizing, reveal the selected row with one layout read on open.
  const selected = rowsOf()[selectedIndex()];
  if (!selected) return;
  const view = open!.list.getBoundingClientRect();
  const at = selected.getBoundingClientRect();
  if (at.bottom > view.bottom) open!.list.scrollTop += at.bottom - view.bottom;
  else if (at.top < view.top) open!.list.scrollTop -= view.top - at.top;
}

/** Open the list or close it if already open. anchor identifies the opener. */
export function openOverview(anchor?: Element | null): void {
  if (open) { closeOverview(); return; }
  if (!listSets().length) return;
  const from = placeOf(anchor);
  const root = node('div', 'pane-sets-pop');
  // Keep list focus on clicks in blank areas such as the guidance row.
  root.tabIndex = -1;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', panesText('panes.sets.overviewAria'));
  const list = node('div', 'pane-sets-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', panesText('panes.sets.listAria'));
  root.append(list, node('div', 'pane-sets-hint', panesText('panes.sets.popHint')));
  document.body.append(root);
  const bar = document.getElementById('pane-sets-bar');
  const focusBack = (anchor instanceof HTMLElement && anchor.isConnected ? anchor : null)
    ?? (from && from === bar ? bar.querySelector<HTMLElement>('.is-more, .is-current') : from instanceof HTMLElement ? from : null);
  const state: OpenOverview = { root, list, anchor: from, focusBack, refocus: 0, restore: document.activeElement, stops: [], dragId: null, laterRows: false, seen: app.snapshot, sessions: EMPTY, sessionsRef: undefined };
  open = state;
  wireRoot(root);
  const onResize = () => closeOverview();
  // While open, redraw miniatures once per frame on current layout changes such as AI pane moves.
  let layoutFrame = 0;
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  document.addEventListener('pointerdown', onOutsidePointer, true);
  document.addEventListener('focusin', onFocusIn, true);
  state.stops.push(
    () => window.removeEventListener('keydown', onKey, true),
    () => window.removeEventListener('resize', onResize),
    () => document.removeEventListener('pointerdown', onOutsidePointer, true),
    () => document.removeEventListener('focusin', onFocusIn, true),
    onStateAccepted(updateTitles),
    onLayoutChanged(() => { if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; if (open?.dragId) open.laterRows = true; else renderRows(); }); }),
    () => { cancelAnimationFrame(layoutFrame); layoutFrame = 0; },
    onSetsChange(change => {
      if (!open) return;
      if (change === 'name') updateNames();
      else if (change === 'active') closeOverview(false);
      else renderRows();
    }),
    registerContextMenu({ selector: '.pane-sets-pop .pane-sets-item[data-set-id]', build: setMenu, longPress: true }),
    registerContextMenu({ selector: '.pane-sets-pop .pane-sets-new', build: newMenu, longPress: true }),
  );
  renderRows();
  place(root, from);
}

/** Remove all handlers, subscriptions, menus and the list. With restoreFocus, return focus to the previous element or opener. */
export function closeOverview(restoreFocus = true): void {
  const current = open;
  if (!current) return;
  open = null;
  for (const stop of current.stops) stop();
  clearTimeout(current.refocus);
  closeContextMenu();
  current.root.remove();
  if (restoreFocus) {
    const back = current.restore instanceof HTMLElement && current.restore.isConnected && current.restore !== document.body ? current.restore : current.focusBack;
    if (back instanceof HTMLElement) back.focus({ preventScroll: true });
  }
}

export function toggleOverview(anchor?: Element | null): void {
  if (open) closeOverview(); else openOverview(anchor);
}
