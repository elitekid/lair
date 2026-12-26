// Data settings: archiving of old conversations and the size of each conversation.
// Build the section here because the desktop and web pages have separate HTML files.
import { ARCHIVE_DAYS, ARCHIVE_DAYS_MAX, ARCHIVE_DEFAULT, type ArchiveChat, type ArchiveProblem, type ArchiveRequest, type ArchiveSettings, type ArchiveView } from '../shared/requests/archive.js';
import { t as backupText } from '../shared/i18n/backup.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/settings.js';
import { chooseFolder } from './host-folder.js';
import { runRowSave } from './inline-save.js';
import { toast } from './modals.js';
import { app } from './state.js';
import { formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';

/** Conversations drawn at first. Keep the list short because the trash follows it. */
const FIRST_ROWS = 20;
/** Conversations added by each press of More. */
const MORE_ROWS = 100;
const ROWS = { after: 'row-archive-after', days: 'row-archive-days', compress: 'row-archive-compress', place: 'row-archive-place' } as const;
const PROBLEM_TEXT = { 'folder-missing': 'settings.archive.problemFolder', damaged: 'settings.archive.problemDamaged' } as const satisfies Record<ArchiveProblem, string>;

type AfterChoice = 'off' | 'custom' | `${(typeof ARCHIVE_DAYS)[number]}`;
type PlaceChoice = 'app' | 'other';

const state = {
  view: null as ArchiveView | null,
  error: '',
  /** A read succeeded in this window, so the connected computer archives conversations. */
  known: false,
  /** Older connected computers reject the request. Hide the section. */
  unsupported: false,
  /** Settings being saved. */
  saving: null as ArchiveSettings | null,
  /** The folder picker is open. */
  picking: false,
  /** The user chose custom, even when the period equals one of the fixed choices. */
  custom: false,
  /** The entered number of days was refused. Keep the text until it is corrected. */
  daysInvalid: false,
  shown: FIRST_ROWS,
  ticket: 0,
  revision: 0,
};

interface Parts {
  section: HTMLElement; heading: HTMLElement; after: Map<AfterChoice, HTMLButtonElement>; daysRow: HTMLElement; days: HTMLInputElement; daysError: HTMLElement;
  compress: HTMLInputElement; place: Map<PlaceChoice, HTMLButtonElement>; folder: HTMLElement; path: HTMLElement; change: HTMLButtonElement; missing: HTMLElement; list: HTMLElement;
}
/** The disclosure holding the size of each conversation. One element for the page keeps its open state across redraws. */
interface Sizes { fold: HTMLDetailsElement; meta: HTMLElement; body: HTMLElement }
let parts: Parts | null = null;
let sizes: Sizes | null = null;
let drawn = '';

async function ask(request: ArchiveRequest): Promise<ArchiveView> {
  return await window.lair.request(request);
}

function take(view: ArchiveView): void {
  state.ticket++;
  state.revision++;
  state.view = view;
  state.error = '';
  state.known = true;
  state.unsupported = false;
}

/** Reload whenever the Data page opens. */
export async function enterArchiveSettings(): Promise<void> {
  const ticket = ++state.ticket;
  state.shown = FIRST_ROWS;
  state.custom = false;
  state.daysInvalid = false;
  try {
    const view = await ask({ kind: 'read-archive' });
    if (ticket !== state.ticket) return;
    take(view);
  } catch (reason) {
    if (ticket !== state.ticket) return;
    state.revision++;
    state.view = null;
    state.unsupported = remoteGuestWindow() && !state.known;
    state.error = t('settings.archive.readFailed', { detail: messageOf(reason) });
  }
  renderArchiveSettings();
}

function afterChoice(days: number | null): AfterChoice {
  if (days === null) return 'off';
  const fixed = state.custom ? undefined : ARCHIVE_DAYS.find(item => item === days);
  return fixed === undefined ? 'custom' : `${fixed}`;
}

function press<K extends string>(buttons: Map<K, HTMLButtonElement>, chosen: K | undefined, locked: boolean, why: string): void {
  for (const [key, button] of buttons) {
    button.classList.toggle('active', key === chosen);
    button.setAttribute('aria-pressed', String(key === chosen));
    button.disabled = locked;
    button.title = why;
  }
}

/** Called on every settings render. */
export function renderArchiveSettings(): void {
  if (!parts) return;
  parts.section.hidden = state.unsupported;
  const now = state.saving ?? state.view;
  const why = inputOpen() ? '' : inputBlockReason();
  const locked = !state.view || Boolean(state.saving) || state.picking || app.backendUnavailable || !inputOpen();
  const after = now ? afterChoice(now.afterDays) : undefined;
  press(parts.after, after, locked, why);
  parts.daysRow.hidden = after !== 'custom';
  // Keep the text being typed and a refused value.
  if (now && !state.daysInvalid && document.activeElement !== parts.days) parts.days.value = now.afterDays === null ? '' : String(now.afterDays);
  parts.daysError.hidden = !state.daysInvalid;
  parts.compress.checked = Boolean(now?.compress);
  press(parts.place, now ? now.folder === null ? 'app' : 'other' : undefined, locked, why);
  parts.folder.hidden = !now || now.folder === null;
  parts.path.textContent = parts.path.title = now?.folder ?? '';
  // The view describes the stored folder, not one being saved.
  parts.missing.hidden = !state.view?.folderMissing || now?.folder !== state.view.folder;
  for (const control of [parts.days, parts.compress, parts.change]) { control.disabled = locked; control.title = why; }
  drawList(parts.list);
}

function drawList(list: HTMLElement): void {
  const next = `${state.revision}\n${state.shown}`;
  if (next === drawn) return;
  drawn = next;
  list.replaceChildren(...listRows());
}

function line(name: string, desc: string, side?: HTMLElement): HTMLElement {
  const row = node('div', 'sp-row');
  const label = node('div', 'sp-label');
  if (name) label.append(node('span', 'cv-name lair-wrap', name));
  if (desc) label.append(node('span', 'cv-desc', desc));
  row.append(label);
  if (side) {
    const box = node('div', 'lair-setup-side');
    box.append(side);
    row.append(box);
  }
  return row;
}

const sizeText = (bytes: number) => formatSize(bytes) || '0B';

function chatRow(chat: ArchiveChat): HTMLElement {
  const row = line(chat.title, [
    chat.archivedAt === undefined ? '' : t('settings.archive.archived'),
    chat.problem ? t(PROBLEM_TEXT[chat.problem]) : '',
  ].filter(Boolean).join(' · '));
  const side = node('div', 'cv-side');
  side.append(node('span', 'cv-value', sizeText(chat.bytes)));
  row.append(side);
  return row;
}

function sizesFold(): Sizes {
  const fold = node('details', 'cv-fold');
  const summary = node('summary', 'sp-row');
  const label = node('div', 'sp-label');
  const meta = node('span', 'cv-desc');
  label.append(node('span', 'cv-name', t('settings.archive.sizes')), meta);
  const chev = node('span', 'cv-chev');
  chev.setAttribute('aria-hidden', 'true');
  summary.append(label, chev);
  const body = node('div', 'cv-fold-body');
  fold.append(summary, body);
  return { fold, meta, body };
}

function listRows(): HTMLElement[] {
  if (state.error) {
    const error = node('p', 'lair-inline-error', state.error);
    error.setAttribute('role', 'alert');
    return [error];
  }
  if (!state.view) return [line('', commonText('common.loading'))];
  const { chats, total } = state.view;
  if (!total.count) return [line(t('settings.archive.sizes'), t('settings.archive.none'))];
  const visible = chats.slice(0, state.shown);
  const made = visible.map(chatRow);
  // The computer sends only the largest conversations, so the last page can still be a part of all.
  if (total.count > visible.length) {
    let more: HTMLButtonElement | undefined;
    if (chats.length > visible.length) {
      more = node('button', 'btn btn-ghost lair-engine-recheck', commonText('common.more'));
      more.type = 'button';
      more.dataset.role = 'more';
      more.addEventListener('click', showMore);
    }
    made.push(line('', t('settings.archive.shown', { shown: visible.length, total: total.count }), more));
  }
  sizes ??= sizesFold();
  sizes.meta.textContent = backupText('backup.data.sizeMeta', { n: total.count, size: sizeText(total.bytes) });
  // The list is folded, so a damaged or unreachable archive has to show on the closed row.
  // Counted over every conversation. An older connected computer sends no count, so count what it listed.
  const problems = total.problems ?? chats.filter(chat => chat.problem).length;
  if (problems) sizes.meta.append(' · ', node('span', 'is-warn', t('settings.archive.problemCount', { n: problems })));
  sizes.body.replaceChildren(...made);
  return [sizes.fold];
}

function showMore(): void {
  state.shown += MORE_ROWS;
  renderArchiveSettings();
  // Redrawing removed the pressed button.
  (parts?.list.querySelector<HTMLElement>('[data-role="more"]') ?? parts?.heading)?.focus({ preventScroll: true });
}

async function save(row: string, change: Partial<ArchiveSettings>): Promise<void> {
  const view = state.view;
  // Redraw to put the stored value back into the control.
  if (!view || state.saving || app.backendUnavailable || !inputOpen()) { renderArchiveSettings(); return; }
  const next: ArchiveSettings = { afterDays: view.afterDays, compress: view.compress, folder: view.folder, ...change };
  state.saving = next;
  renderArchiveSettings();
  await runRowSave(row, async () => { take(await ask({ kind: 'set-archive', ...next })); },
    () => { state.saving = null; renderArchiveSettings(); }, () => save(row, change));
}

function chooseAfter(choice: AfterChoice): void {
  const view = state.view;
  if (!view || choice === afterChoice(view.afterDays)) return;
  state.custom = choice === 'custom';
  state.daysInvalid = false;
  if (choice !== 'custom') {
    const afterDays = choice === 'off' ? null : Number(choice);
    // Leaving custom for the same period changes only the pressed button.
    if (afterDays === view.afterDays) renderArchiveSettings();
    else void save(ROWS.after, { afterDays });
    return;
  }
  // Archiving was off. Turn it on with the default period so the pressed button matches the stored setting.
  if (view.afterDays === null) void save(ROWS.after, { afterDays: ARCHIVE_DEFAULT.afterDays });
  else { renderArchiveSettings(); parts?.days.focus(); }
}

function submitDays(text: string): void {
  const days = /^\d+$/.test(text.trim()) ? Number(text) : 0;
  state.daysInvalid = days < 1 || days > ARCHIVE_DAYS_MAX;
  if (state.daysInvalid || days === state.view?.afterDays) { renderArchiveSettings(); return; }
  state.custom = true;
  void save(ROWS.days, { afterDays: days });
}

async function pickFolder(): Promise<void> {
  if (!state.view || state.saving || state.picking || app.backendUnavailable || !inputOpen()) return;
  state.picking = true;
  renderArchiveSettings();
  let path: string | null = null;
  try { path = await chooseFolder('folder-root', t('settings.archive.pickTitle'), t('settings.archive.pickHint')); }
  catch (reason) { toast(t('settings.archive.pickFailed', { detail: messageOf(reason) }), 5000); }
  finally { state.picking = false; }
  if (path && path !== state.view?.folder) await save(ROWS.place, { folder: path });
  else renderArchiveSettings();
}

function choosePlace(choice: PlaceChoice): void {
  const folder = state.view?.folder ?? null;
  if (choice === 'other' && folder === null) void pickFolder();
  else if (choice === 'app' && folder !== null) void save(ROWS.place, { folder: null });
}

/** Joined buttons with one pressed choice. */
function segments<K extends string>(label: string, choices: readonly (readonly [K, string])[], run: (key: K) => void): { group: HTMLElement; buttons: Map<K, HTMLButtonElement> } {
  const group = node('div', 'sp-seg ux-seg cv-seg3');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  const buttons = new Map<K, HTMLButtonElement>();
  for (const [key, text] of choices) {
    const button = node('button', 'se-opt', text);
    button.type = 'button';
    button.addEventListener('click', () => run(key));
    buttons.set(key, button);
    group.append(button);
  }
  return { group, buttons };
}

/** Build the section once below the backup group. The listeners live as long as the page. */
export function wireArchiveSettings(): void {
  const backup = document.getElementById('row-backup-state')?.closest('.cv-section');
  if (!backup || parts) return;
  const section = node('section', 'cv-section');
  section.id = 'data-archive';
  section.setAttribute('aria-labelledby', 'cv-h-data-archive');
  const head = node('div', 'cv-section-head');
  const heading = node('h3', '', t('settings.archive.title'));
  heading.id = 'cv-h-data-archive';
  heading.tabIndex = -1;
  head.append(heading);

  const after = segments<AfterChoice>(t('settings.archive.after'), [
    ['off', t('settings.archive.off')],
    ...ARCHIVE_DAYS.map(days => [`${days}`, t('settings.archive.dayCount', { n: days })] as const),
    ['custom', t('settings.archive.custom')],
  ], chooseAfter);
  const afterRow = line(t('settings.archive.after'), backupText('backup.data.archiveAfter'), after.group);
  afterRow.id = ROWS.after;

  const days = node('input', 'lair-input');
  days.type = 'number';
  days.inputMode = 'numeric';
  days.min = '1';
  days.max = String(ARCHIVE_DAYS_MAX);
  days.step = '1';
  days.setAttribute('aria-label', t('settings.archive.customDays'));
  days.addEventListener('input', () => { if (state.daysInvalid) { state.daysInvalid = false; renderArchiveSettings(); } });
  days.addEventListener('change', () => submitDays(days.value));
  const field = node('label', 'budget-field');
  field.append(days, node('span', 'budget-field-range', t('settings.archive.customRange', { max: ARCHIVE_DAYS_MAX })));
  const daysRow = line(t('settings.archive.customDays'), '', field);
  daysRow.id = ROWS.days;
  const daysError = node('div', 'cv-err', t('settings.archive.customInvalid', { max: ARCHIVE_DAYS_MAX }));
  daysError.setAttribute('role', 'alert');
  daysRow.append(daysError);

  const compressRow = line(t('settings.archive.compress'), '');
  compressRow.id = ROWS.compress;
  const toggle = node('label', 'toggle');
  const compress = node('input');
  compress.type = 'checkbox';
  compress.setAttribute('aria-label', t('settings.archive.compress'));
  compress.addEventListener('change', () => { void save(ROWS.compress, { compress: compress.checked }); });
  toggle.append(compress, node('span', 'toggle-slider'));
  compressRow.append(toggle);

  const place = segments<PlaceChoice>(t('settings.archive.place'), [['app', t('settings.archive.placeApp')], ['other', t('settings.archive.placeOther')]], choosePlace);
  const placeRow = line(t('settings.archive.place'), '', place.group);
  placeRow.id = ROWS.place;
  const folder = node('div', 'lair-archive-folder');
  const folderLine = node('div', 'lair-folder-row');
  const path = node('span', 'lair-folder-path');
  const change = node('button', 'btn btn-ghost', t('settings.archive.change'));
  change.type = 'button';
  change.addEventListener('click', () => { void pickFolder(); });
  folderLine.append(path, change);
  const missing = node('p', 'cv-warn-line', t('settings.archive.folderMissing'));
  missing.setAttribute('role', 'status');
  folder.append(folderLine, missing);
  placeRow.append(folder);

  const card = node('div', 'sp-card cv-card');
  const list = node('div');
  list.id = 'archive-list';
  card.append(afterRow, daysRow, compressRow, placeRow, list);
  section.append(head, card);
  backup.after(section);
  parts = { section, heading, after: after.buttons, daysRow, days, daysError, compress, place: place.buttons, folder, path, change, missing, list };
  renderArchiveSettings();
}
