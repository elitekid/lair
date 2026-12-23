// Data settings: conversations in the trash and how long they stay.
// Build the section here because the desktop and web pages have separate HTML files.
import { TRASH_KEEP_DAYS, TRASH_PURGE_MAX, type TrashItem, type TrashRequest, type TrashView } from '../shared/requests/trash.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/settings.js';
import { registerContextMenu, type MenuGroup } from './context-menu.js';
import { clearRowSave, runRowSave } from './inline-save.js';
import { confirmDialog, toast } from './modals.js';
import { app, metadata, metadataBlocked } from './state.js';
import { dateLabel, formatRelativeTime, formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';

const DAY_MS = 86_400_000;
/** Rows drawn at first and added by each press of More. */
const PAGE_ROWS = 100;
const KEEP_ROW = 'row-trash-keep';
const PURGE_ALL = 'purge-all';
const NEVER = 'never';

const state = {
  view: null as TrashView | null,
  error: '',
  /** A read succeeded in this window, so the connected computer has a trash. */
  known: false,
  /** Older connected computers reject the request. Hide the section. */
  unsupported: false,
  /** Role of the button whose action runs, or the keep row ID. */
  busy: '',
  /** Period being saved. */
  savingKeep: undefined as number | null | undefined,
  shown: PAGE_ROWS,
  ticket: 0,
  revision: 0,
};

let section: HTMLElement | null = null;
let heading: HTMLElement | null = null;
let keepSelect: HTMLSelectElement | null = null;
let list: HTMLElement | null = null;
let drawn = '';
/** Buttons to focus after an action, in order of preference. */
let focusTrail: string[] = [];
let restored: () => void = () => {};

const roleOf = (action: 'restore' | 'purge', id: string) => `${action}:${id}`;
const keepValue = (days: number | null) => days === null ? NEVER : String(days);
const keepLabel = (days: number | null) => days === null ? t('settings.trash.keepNever') : t('settings.trash.keepDays', { n: days });

async function ask(request: Exclude<TrashRequest, { kind: 'undo-delete-session' }>): Promise<TrashView> {
  return await window.lair.request(request);
}

/**
 * How long a deleted conversation stays: days, null until the user deletes it, or undefined when the read failed.
 * 'none' means the connected computer may have no trash, so promise only the undo button.
 */
export async function trashStay(): Promise<number | null | undefined | 'none'> {
  try { return (await ask({ kind: 'read-trash' })).keepDays; } catch { return remoteGuestWindow() ? 'none' : undefined; }
}

/** Runs after a conversation comes back. app.ts reloads the file library here to avoid a circular import. */
export function onTrashRestored(run: () => void): void { restored = run; }

/** Reason for disabling every control, or '' when they work. */
function blockReason(): string {
  if (!inputOpen()) return inputBlockReason();
  return state.busy || app.backendUnavailable ? t('settings.trash.blocked') : '';
}

function changed(): void { state.revision++; renderTrashSettings(); }

function take(view: TrashView): void {
  state.ticket++;
  state.view = view;
  state.error = '';
  state.known = true;
  state.unsupported = false;
}

async function refresh(): Promise<void> {
  const ticket = ++state.ticket;
  try {
    const view = await ask({ kind: 'read-trash' });
    if (ticket !== state.ticket) return;
    take(view);
  } catch (reason) {
    if (ticket !== state.ticket) return;
    state.view = null;
    state.unsupported = remoteGuestWindow() && !state.known;
    state.error = t('settings.trash.readFailed', { detail: messageOf(reason) });
  }
  changed();
}

/** Reload whenever the Data page opens. */
export function enterTrashSettings(): void {
  state.shown = PAGE_ROWS;
  void refresh();
}

/** Called on every settings render. Redraw only when the data or the permission changed. */
export function renderTrashSettings(): void {
  if (!section) return;
  section.hidden = state.unsupported;
  const blocked = blockReason();
  const next = `${state.revision}\n${blocked}`;
  if (next === drawn) return;
  drawn = next;
  drawKeep(blocked);
  drawList(blocked);
}

function drawKeep(blocked: string): void {
  if (!keepSelect) return;
  const days = state.savingKeep !== undefined ? state.savingKeep : state.view?.keepDays;
  if (days === undefined) keepSelect.value = '';
  else {
    const value = keepValue(days);
    // Keep a period this version does not offer visible.
    if (!Array.from(keepSelect.options).some(option => option.value === value)) keepSelect.add(new Option(keepLabel(days), value));
    keepSelect.value = value;
  }
  keepSelect.disabled = !state.view || Boolean(blocked);
  keepSelect.title = blocked;
}

function drawList(blocked: string): void {
  if (!list) return;
  const active = document.activeElement;
  // Never take focus back after the user moved elsewhere.
  if (active && active !== document.body && active !== heading && !list.contains(active)) focusTrail = [];
  if (!focusTrail.length && active instanceof HTMLElement && list.contains(active) && active.dataset.role) focusTrail = [active.dataset.role];
  list.replaceChildren(...rows(blocked));
  if (!focusTrail.length) return;
  const target = focusTrail.map(role => list!.querySelector<HTMLButtonElement>(`[data-role="${CSS.escape(role)}"]`)).find(button => button && !button.disabled);
  (target ?? heading)?.focus({ preventScroll: true });
  if (!state.busy) focusTrail = [];
}

function button(role: string, label: string, className: string, blocked: string, run: () => void): HTMLButtonElement {
  const element = node('button', `btn ${className} lair-engine-recheck`, label);
  element.type = 'button';
  element.dataset.role = role;
  element.disabled = Boolean(blocked);
  element.title = blocked;
  element.addEventListener('click', run);
  return element;
}

function line(name: string, desc: string, buttons: HTMLElement[]): HTMLElement {
  const row = node('div', 'sp-row');
  const label = node('div', 'sp-label');
  if (name) label.append(node('span', 'cv-name lair-wrap', name));
  if (desc) label.append(node('span', 'cv-desc', desc));
  row.append(label);
  if (buttons.length) {
    const side = node('div', 'lair-setup-side');
    side.append(...buttons);
    row.append(side);
  }
  return row;
}

function rows(blocked: string): HTMLElement[] {
  if (state.error) {
    const error = node('p', 'lair-inline-error', state.error);
    error.setAttribute('role', 'alert');
    return [error];
  }
  if (!state.view) return [line('', commonText('common.loading'), [])];
  const { items } = state.view;
  if (!items.length) return [line('', t('settings.trash.none'), [])];
  const made = [
    line(t('settings.trash.count', { n: items.length }), '', [
      button(PURGE_ALL, t(state.busy === PURGE_ALL ? 'settings.trash.purging' : 'settings.trash.empty'), 'btn-danger', blocked, () => { void purge(state.view?.items ?? [], PURGE_ALL); }),
    ]),
    ...items.slice(0, state.shown).map(item => itemRow(item, blocked)),
  ];
  if (items.length > state.shown) {
    made.push(line('', t('settings.trash.shown', { shown: state.shown, total: items.length }), [
      button('more', commonText('common.more'), 'btn-ghost', '', () => {
        const first = items[state.shown];
        state.shown += PAGE_ROWS;
        focusTrail = first ? [roleOf('restore', first.id)] : [];
        changed();
      }),
    ]));
  }
  return made;
}

function itemRow(item: TrashItem, blocked: string): HTMLElement {
  const gone = item.deleteAt === null ? t('settings.trash.goneNever')
    : item.deleteAt <= Date.now() ? t('settings.trash.goneSoon')
      : t('settings.trash.goneAt', { date: dateLabel(new Date(item.deleteAt).toISOString()) });
  const facts = [t('settings.trash.movedAt', { when: formatRelativeTime(item.movedAt, Date.now(), { inline: true }) }), gone, formatSize(item.bytes)];
  const restoreRole = roleOf('restore', item.id);
  const purgeRole = roleOf('purge', item.id);
  const back = button(restoreRole, t(state.busy === restoreRole ? 'settings.trash.restoring' : 'settings.trash.restore'), 'btn-ghost', blocked, () => { void restore(item); });
  const remove = button(purgeRole, t(state.busy === purgeRole ? 'settings.trash.purging' : 'settings.trash.purge'), 'btn-danger', blocked, () => { void purge([item], purgeRole); });
  for (const element of [back, remove]) element.setAttribute('aria-label', `${element.textContent} · ${item.title}`);
  const row = line(item.title, facts.filter(Boolean).join(' · '), [back, remove]);
  row.dataset.trashId = item.id;
  return row;
}

/** After a row disappears focus the same button in the next row, then the previous one. Empty when focus was elsewhere. */
function trailOf(role: string): string[] {
  if (!list?.contains(document.activeElement)) return [];
  const [action, id] = role.split(':');
  const ids = (state.view?.items ?? []).map(item => item.id);
  const at = ids.indexOf(id ?? '');
  if (at < 0) return [role];
  return [role, ...[ids[at + 1], ids[at - 1]].filter(Boolean).map(next => `${action}:${next}`)];
}

function begin(role: string, trail: string[]): void {
  state.busy = role;
  focusTrail = trail;
  changed();
}

function end(): void { state.busy = ''; changed(); }

async function restore(item: TrashItem): Promise<void> {
  const blocked = blockReason() || (metadataBlocked() ? t('settings.trash.blocked') : '');
  if (blocked) { toast(blocked, 3500); return; }
  const role = roleOf('restore', item.id);
  begin(role, trailOf(role));
  try {
    // metadata reports a failure and refreshes the conversation list.
    const back = await metadata(() => window.lair.request({ kind: 'undo-delete-session', sessionId: item.id }), t('settings.trash.restoreFailed'), t('settings.trash.restored'));
    if (back) restored();
  } finally {
    await refresh();
    end();
  }
}

async function purge(items: readonly TrashItem[], role: string): Promise<void> {
  if (!items.length || blockReason()) return;
  // Delete only what the confirmation counted.
  const ids = items.map(item => item.id);
  const trail = trailOf(role);
  const all = role === PURGE_ALL;
  // Emptying lists screen work as rows of its own; deleting one row takes its screen work too.
  const screenWork = all ? 0 : items[0]!.screenWork ?? 0;
  const ok = await confirmDialog({
    title: t(all ? 'settings.trash.emptyTitle' : 'settings.trash.purgeTitle'),
    body: all ? t('settings.trash.emptyBody', { n: ids.length }) : t('settings.trash.purgeBody', { title: items[0]!.title, screenWork }),
    confirmLabel: t(all ? 'settings.trash.emptyConfirm' : 'settings.trash.purge'), danger: true, defaultCancel: true,
  });
  if (!ok || blockReason()) return;
  begin(role, trail);
  try {
    for (let at = 0; at < ids.length; at += TRASH_PURGE_MAX) take(await ask({ kind: 'purge-trash', sessionIds: ids.slice(at, at + TRASH_PURGE_MAX) }));
    toast(t('settings.trash.purged', { n: ids.length + screenWork }), 3000);
  } catch (reason) {
    toast(t('settings.trash.purgeFailed', { detail: messageOf(reason) }), 6000);
    await refresh();
  } finally { end(); }
}

async function saveKeep(days: number | null): Promise<void> {
  const view = state.view;
  // Redraw on every early return to put the stored period back into the select.
  if (!view || blockReason()) { changed(); return; }
  if (days === view.keepDays) { clearRowSave(KEEP_ROW); changed(); return; }
  const now = Date.now();
  const overdue = days === null ? 0 : view.items.filter(item => item.movedAt + days * DAY_MS < now).length;
  if (days !== null && overdue) {
    const ok = await confirmDialog({ title: t('settings.trash.keepTitle'), body: t('settings.trash.keepBody', { n: overdue, days }),
      confirmLabel: t('settings.trash.keepConfirm'), danger: true, defaultCancel: true });
    if (!ok || blockReason()) { changed(); return; }
  }
  state.savingKeep = days;
  begin(KEEP_ROW, []);
  await runRowSave(KEEP_ROW, async () => { take(await ask({ kind: 'set-trash-keep', days })); },
    () => { state.savingKeep = undefined; end(); }, () => saveKeep(days));
}

function menu(element: Element): MenuGroup[] | null {
  const id = (element as HTMLElement).dataset.trashId;
  const item = state.view?.items.find(entry => entry.id === id);
  if (!item) return null;
  const disabled = blockReason() || undefined;
  return [
    [{ label: t('settings.trash.restore'), icon: 'arrow-bend-up-left', disabled, run: () => { void restore(item); } }],
    [{ label: `${t('settings.trash.purge')}…`, icon: 'trash', danger: true, disabled, run: () => { void purge([item], roleOf('purge', item.id)); } }],
  ];
}

/** Build the section once below the backup group. The listeners and the menu registration live as long as the page. */
export function wireTrashSettings(): void {
  const backup = document.getElementById('row-backup-state')?.closest('.cv-section');
  if (!backup || section) return;
  section = node('section', 'cv-section');
  section.id = 'data-trash';
  section.setAttribute('aria-labelledby', 'cv-h-data-trash');
  const head = node('div', 'cv-section-head');
  heading = node('h3', '', t('settings.trash.title'));
  heading.id = 'cv-h-data-trash';
  heading.tabIndex = -1;
  head.append(heading);

  const card = node('div', 'sp-card cv-card');
  keepSelect = node('select', 'lair-input lair-auto-compact');
  keepSelect.id = 'trash-keep';
  keepSelect.setAttribute('aria-label', t('settings.trash.keep'));
  for (const days of [...TRASH_KEEP_DAYS, null]) keepSelect.add(new Option(keepLabel(days), keepValue(days)));
  keepSelect.addEventListener('change', () => {
    const value = keepSelect!.value;
    void saveKeep(value === NEVER ? null : Number(value));
  });
  const keepRow = line(t('settings.trash.keep'), t('settings.trash.keepDesc'), [keepSelect]);
  keepRow.id = KEEP_ROW;
  card.append(keepRow);

  list = node('div', 'sp-card cv-card');
  list.id = 'trash-list';
  section.append(head, node('p', 'cv-section-desc', t('settings.trash.desc')), card, list);
  backup.after(section);
  registerContextMenu({ selector: '#trash-list [data-trash-id]', longPress: true, build: menu });
  renderTrashSettings();
}
