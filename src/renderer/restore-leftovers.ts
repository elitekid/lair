// Settings lists old history folders left in the data directory after restoration for individual deletion.
import type { RestoreLeftover } from '../shared/contracts.js';
import { confirmDialog, toast } from './modals.js';
import { t } from '../shared/i18n/settings.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';

const state = { items: null as RestoreLeftover[] | null, error: '', busy: '', ticket: 0 };

const kindLabel = (item: RestoreLeftover) => item.kind === 'old' ? t('settings.leftovers.kindOld') : t('settings.leftovers.kindAborted');

function when(iso: string): string {
  const date = new Date(iso);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

let inputWired = false;

/** Reload whenever settings open. */
export async function refreshRestoreLeftovers() {
  // Subscribe once to redraw cached rows on permission changes.
  if (!inputWired) { inputWired = true; onInputOpenChange(() => render()); }
  const ticket = ++state.ticket;
  try {
    const items = await window.lair.listRestoreLeftovers();
    if (ticket !== state.ticket) return;
    state.items = items;
    state.error = '';
  } catch (reason) {
    if (ticket !== state.ticket) return;
    state.items = null;
    state.error = t('settings.leftovers.readFailed', { detail: messageOf(reason) });
  }
  // Settings search distinguishes pending queries with possible results from completed empty queries to hide.
  const section = document.getElementById('data-leftovers');
  if (section) section.dataset.queried = 'true';
  render();
  // If selected before lookup, settings-view.ts revealRow waits once for this event before navigating to the row.
  section?.dispatchEvent(new Event('leftovers-queried'));
}

/** Delete button data-role keyed by folder name. */
const roleOf = (name: string) => `leftover-del-${name}`;
/** Convert name characters for use in row IDs. */
const rowIdOf = (name: string) => `row-leftover-${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;

/** Description-only empty row matching settings spacing and dividers. */
function noteRow(text: string): HTMLElement {
  const row = node('div', 'sp-row');
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-desc', text));
  row.append(label);
  return row;
}

/** Focused delete button data-role in this card or '' elsewhere. */
function focusedRole(host: HTMLElement): string {
  const active = document.activeElement;
  return active instanceof HTMLElement && host.contains(active) ? active.dataset.role ?? '' : '';
}

/** True for focus within the card or lost to body during redraw. False after moving elsewhere. */
function focusStillHere(host: HTMLElement): boolean {
  const active = document.activeElement;
  return !active || active === document.body || host.contains(active);
}

/** Remember a disabled button's data-role during deletion. Temporarily focus its row and retry on the next render. */
let focusAgain = '';

/** Replace card children with one row per folder. Restore the focused delete button or focus its row and retry if disabled. */
function render() {
  const host = document.getElementById('restore-leftovers-card');
  if (!host) return;
  // Use remembered focus only within this card or after redraw loses focus. Never steal focus from elsewhere.
  const role = focusedRole(host) || (focusStillHere(host) ? focusAgain : '');
  focusAgain = '';
  host.replaceChildren(...rows());
  if (!paintSection(role)) return;
  if (!role) return;
  const next = host.querySelector<HTMLElement>(`[data-role="${CSS.escape(role)}"]`);
  if (!next) return;
  if (!(next instanceof HTMLButtonElement && next.disabled)) { next.focus({ preventScroll: true }); return; }
  const line = next.closest<HTMLElement>('.sp-row');
  if (!line) return;
  line.tabIndex = -1;
  line.focus({ preventScroll: true });
  focusAgain = role;
}

/** Data page heading receives focus when the group disappears. */
function focusPageHead() {
  const head = document.getElementById('sv-h-data-backup');
  if (head) { head.tabIndex = -1; head.focus({ preventScroll: true }); }
}

/** Show pre-restore history only for leftovers or read errors. Move delete button focus to the page heading when hiding. Return visibility. */
function paintSection(role: string): boolean {
  const section = document.getElementById('data-leftovers');
  if (!section) return true;
  const show = Boolean(state.error) || Boolean(state.items?.length);
  section.hidden = !show;
  if (!show && role) focusPageHead();
  return show;
}

function rows(): HTMLElement[] {
  if (state.error) {
    const line = node('p', 'lair-inline-error', state.error);
    line.setAttribute('role', 'alert');
    return [line];
  }
  if (!state.items) return [];
  if (!state.items.length) return [noteRow(t('settings.leftovers.none'))];
  return state.items.map(item => {
    const row = node('div', 'sp-row');
    row.id = rowIdOf(item.name);
    const label = node('div', 'sp-label');
    label.append(
      node('span', 'cv-name', kindLabel(item)),
      node('span', 'cv-desc', [when(item.createdAt), formatSize(item.bytes) || '0B', item.contains.map((name, index) => wireLocal(item.containsI18n?.[index], name)).join('·') || t('settings.leftovers.emptyFolder')].join(' · ')),
    );
    const side = node('div', 'lair-setup-side');
    const button = node('button', 'btn btn-danger lair-engine-recheck', state.busy === item.name ? t('settings.leftovers.deleting') : t('settings.leftovers.delete'));
    button.type = 'button';
    button.dataset.role = roleOf(item.name);
    // Disable deletion for remote view-only access since it would be rejected.
    button.disabled = Boolean(state.busy) || !inputOpen();
    if (!inputOpen()) button.title = inputBlockReason();
    button.addEventListener('click', () => { void remove(item); });
    side.append(button);
    row.append(label, side);
    return row;
  });
}

async function remove(item: RestoreLeftover) {
  if (state.busy || !inputOpen()) return;
  // Capture whether focus was inside on click before confirmation moves it.
  const cardHost = document.getElementById('restore-leftovers-card');
  const inside = Boolean(cardHost && focusedRole(cardHost));
  const size = formatSize(item.bytes) || '0B';
  const body = t(item.kind === 'old' ? 'settings.leftovers.confirmOld' : 'settings.leftovers.confirmAborted', { when: when(item.createdAt), size });
  const ok = await confirmDialog({ title: t('settings.leftovers.confirmTitle'), confirmLabel: t('settings.leftovers.delete'), danger: true, body });
  if (!ok) return;
  // Remember row order before deletion. On success focus the next or previous delete button only if focus started inside.
  const names = (state.items ?? []).map(entry => entry.name);
  const at = names.indexOf(item.name);
  let removed = false;
  state.busy = item.name;
  // After confirmation returns focus to Delete, focus its row while disabled during deletion and restore afterward.
  if (inside) focusAgain = roleOf(item.name);
  render();
  try {
    const result = await window.lair.removeRestoreLeftover(item.name);
    removed = true;
    toast(t('settings.leftovers.deleted', { size: formatSize(result.bytes) || '0B' }), 3000);
  } catch (reason) {
    toast(t('settings.leftovers.deleteFailed', { detail: messageOf(reason) }), 6000);
  } finally {
    state.busy = '';
    await refreshRestoreLeftovers();
    const host = document.getElementById('restore-leftovers-card');
    // Never reclaim focus if the user moved elsewhere during deletion.
    if (removed && inside && host && focusStillHere(host)) focusAfterRemove(names, at, item.name);
  }
}

/** After deletion prefer the next delete button, then previous, then group heading if empty. */
function focusAfterRemove(before: string[], at: number, removedName: string) {
  const host = document.getElementById('restore-leftovers-card');
  if (!host) return;
  const now = new Set((state.items ?? []).map(entry => entry.name));
  const after = before.slice(at + 1).find(name => name !== removedName && now.has(name));
  const prior = before.slice(0, Math.max(at, 0)).reverse().find(name => now.has(name));
  const target = after ?? prior;
  const button = target ? host.querySelector<HTMLElement>(`[data-role="${CSS.escape(roleOf(target))}"]`) : null;
  if (button && !(button instanceof HTMLButtonElement && button.disabled)) { button.focus({ preventScroll: true }); return; }
  const section = document.getElementById('data-leftovers');
  if (section?.hidden) { focusPageHead(); return; }
  const head = document.getElementById('cv-h-data-leftovers');
  if (head) { head.tabIndex = -1; head.focus({ preventScroll: true }); }
}
