// Data settings: automatic history backups in the existing backup card.
// Build the rows here because the desktop and web pages have separate HTML files.
import { AUTO_BACKUP_DAYS, AUTO_BACKUP_KEEP, type AutoBackupDays, type AutoBackupRequest, type AutoBackupSettings, type AutoBackupView } from '../shared/requests/auto-backup.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/settings.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { runRowSave } from './inline-save.js';
import { app } from './state.js';
import { formatRelativeTime, formatSize, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';

const ROWS = { on: 'row-auto-backup', every: 'row-auto-backup-every', keep: 'row-auto-backup-keep', state: 'row-auto-backup-state' } as const;

const state = {
  view: null as AutoBackupView | null,
  error: '',
  /** A read succeeded in this window, so the connected computer makes automatic backups. */
  known: false,
  /** Older connected computers reject the request. Hide the rows. */
  unsupported: false,
  /** Settings being saved. */
  saving: null as AutoBackupSettings | null,
  ticket: 0,
};

interface Parts { rows: HTMLElement[]; on: HTMLInputElement; every: HTMLSelectElement; keep: HTMLSelectElement; text: HTMLElement }
let parts: Parts | null = null;

async function ask(request: AutoBackupRequest): Promise<AutoBackupView> {
  return await window.lair.request(request);
}

function take(view: AutoBackupView): void {
  state.ticket++;
  state.view = view;
  state.error = '';
  state.known = true;
  state.unsupported = false;
}

/** Reload whenever the Data page opens. */
export async function enterAutoBackupSettings(): Promise<void> {
  const ticket = ++state.ticket;
  try {
    const view = await ask({ kind: 'read-auto-backup' });
    if (ticket !== state.ticket) return;
    take(view);
  } catch (reason) {
    if (ticket !== state.ticket) return;
    state.view = null;
    state.unsupported = remoteGuestWindow() && !state.known;
    state.error = t('settings.autoBackup.readFailed', { detail: messageOf(reason) });
  }
  renderAutoBackupSettings();
}

const ago = (at: number) => formatRelativeTime(at, Date.now(), { inline: true });

/** Problems first, then the last confirmed backup and the count. */
function stateText(): string {
  if (state.error) return state.error;
  const view = state.view;
  if (!view) return commonText('common.loading');
  const newest = view.backups[0];
  const confirmed = view.backups.find(item => item.ok);
  const problem = view.failedAt !== undefined ? view.failure ? wireLocal(view.failure, t('settings.autoBackup.failed', { when: ago(view.failedAt) })) : t('settings.autoBackup.failed', { when: ago(view.failedAt) })
    : newest && !newest.ok ? t('settings.autoBackup.unconfirmed', { when: ago(newest.createdAt) }) : '';
  const facts = [
    confirmed ? t('settings.autoBackup.last', { when: ago(confirmed.createdAt), size: formatSize(confirmed.bytes) || '0B' }) : t('settings.autoBackup.none'),
    ...(view.backups.length ? [t('settings.autoBackup.count', { n: view.backups.length })] : []),
  ].join(' · ');
  return [problem, view.running ? t('settings.autoBackup.running') : '', facts].filter(Boolean).join('\n');
}

function choose(select: HTMLSelectElement, value: number | undefined, label: (value: number) => string): void {
  const text = value === undefined ? '' : String(value);
  // Keep a value this version does not offer visible.
  if (value !== undefined && !Array.from(select.options).some(option => option.value === text)) select.add(new Option(label(value), text));
  if (select.value !== text) select.value = text;
}

const everyLabel = (days: number) => days === 1 ? t('settings.autoBackup.daily') : days === 7 ? t('settings.autoBackup.weekly') : t('settings.autoBackup.everyDays', { n: days });
const keepLabel = (n: number) => t('settings.autoBackup.keepCount', { n });

/** Called on every settings render. */
export function renderAutoBackupSettings(): void {
  if (!parts) return;
  for (const row of parts.rows) row.hidden = state.unsupported;
  // Without a backup made at an update the row has nothing to say. It stays in the page as the anchor of the sections below.
  const updateRow = document.getElementById('row-backup-state');
  if (updateRow) updateRow.hidden = !app.snapshot?.about?.upgradeBackup;
  const now = state.saving ?? state.view;
  const why = inputOpen() ? '' : inputBlockReason();
  const locked = !state.view || Boolean(state.saving) || app.backendUnavailable || !inputOpen();
  parts.on.checked = Boolean(now?.on);
  choose(parts.every, now?.everyDays, everyLabel);
  choose(parts.keep, now?.keep, keepLabel);
  parts.on.disabled = locked;
  parts.every.disabled = parts.keep.disabled = locked || !now?.on;
  for (const control of [parts.on, parts.every, parts.keep]) control.title = why;
  const text = stateText();
  if (parts.text.textContent !== text) parts.text.textContent = text;
}

async function save(row: string, change: Partial<AutoBackupSettings>): Promise<void> {
  const view = state.view;
  // Redraw to put the stored value back into the control.
  if (!view || state.saving || app.backendUnavailable || !inputOpen()) { renderAutoBackupSettings(); return; }
  const next: AutoBackupSettings = { on: view.on, everyDays: view.everyDays, keep: view.keep, ...change };
  state.saving = next;
  renderAutoBackupSettings();
  await runRowSave(row, async () => { take(await ask({ kind: 'set-auto-backup', ...next })); },
    () => { state.saving = null; renderAutoBackupSettings(); }, () => save(row, change));
}

function makeRow(id: string, name: string): { row: HTMLElement; label: HTMLElement } {
  const row = node('div', 'sp-row');
  row.id = id;
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', name));
  row.append(label);
  return { row, label };
}

function makeSelect(row: HTMLElement, name: string, values: readonly number[], label: (value: number) => string): HTMLSelectElement {
  const select = node('select', 'lair-input lair-auto-compact');
  select.setAttribute('aria-label', name);
  for (const value of values) select.add(new Option(label(value), String(value)));
  const side = node('div', 'lair-setup-side');
  side.append(select);
  row.append(side);
  return select;
}

/** Build the rows once above the backup made at updates. The listeners live as long as the page. */
export function wireAutoBackupSettings(): void {
  const before = document.getElementById('row-backup-state');
  if (!before || parts) return;
  const onRow = makeRow(ROWS.on, t('settings.autoBackup.on')).row;
  const toggle = node('label', 'toggle');
  const on = node('input');
  on.type = 'checkbox';
  on.setAttribute('aria-label', t('settings.autoBackup.on'));
  toggle.append(on, node('span', 'toggle-slider'));
  onRow.append(toggle);
  const everyRow = makeRow(ROWS.every, t('settings.autoBackup.every')).row;
  const every = makeSelect(everyRow, t('settings.autoBackup.every'), AUTO_BACKUP_DAYS, everyLabel);
  const keepRow = makeRow(ROWS.keep, t('settings.autoBackup.keep')).row;
  const keep = makeSelect(keepRow, t('settings.autoBackup.keep'), AUTO_BACKUP_KEEP, keepLabel);
  const { row: stateRow, label: stateLabel } = makeRow(ROWS.state, t('settings.autoBackup.state'));
  const text = node('span', 'cv-desc lair-wrap');
  stateLabel.append(text);
  on.addEventListener('change', () => { void save(ROWS.on, { on: on.checked }); });
  every.addEventListener('change', () => { void save(ROWS.every, { everyDays: Number(every.value) as AutoBackupDays }); });
  keep.addEventListener('change', () => { void save(ROWS.keep, { keep: Number(keep.value) }); });
  parts = { rows: [onRow, everyRow, keepRow, stateRow], on, every, keep, text };
  before.before(...parts.rows);
  renderAutoBackupSettings();
}
