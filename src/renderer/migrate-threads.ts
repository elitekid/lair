// Selection state and expandable conversation lists below rows in the existing work table.
// Avoid importing migrate-view.ts to prevent cycles. Receive dependencies through bindThreads.
import type { EngineImportEngine } from '../shared/engine-import.js';
import type { MigrateRequest, MigrateThreadRow, MigrateThreadsView, MigrateWorkRow } from '../shared/requests/migrate.js';
import { MIGRATE_RUN_LIMITS } from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import { checkupEl, reloadCheckup, resetCheckup, syncCheckupText } from './migrate-checkup.js';
import { formatRelativeTime, messageOf, node } from './util.js';

/** One selector for menu targets to close after full list redraws, including rows, expanded conversations, results, history and related items. */
export const MIGRATE_ROW_SELECTOR = '.mg-row, .mg-group-head, .mg-conv, .mg-qrow, .mg-hist-row, .mg-att';

/** Folder row ID to selected conversation keys ('source\nconversationID'). Null selects only the latest and omits threads. Missing rows are unselected. */
const picked = new Map<string, Set<string> | null>();
export const threadKey = (source: string, thread: string): string => `${source}\n${thread}`;

export interface ThreadsHost {
  ask(request: MigrateRequest): Promise<unknown>;
  scanId(): string;
  /** Discard results if the search generation changes during reading due to departure or a new search. */
  epoch(): number;
  /** Can the folder row checkbox be enabled? */
  selectable(rowId: string): boolean;
  /** Panel content or expansion changed. Realign the list. */
  changed(): void;
}
let host: ThreadsHost | null = null;
export function bindThreads(next: ThreadsHost | null): void { host = next; }

type Status = 'loading' | 'ready' | 'error' | 'gone';
interface Check { input: HTMLInputElement; thread: MigrateThreadRow }
interface Entry {
  rowId: string;
  status: Status;
  threads: MigrateThreadRow[];
  engines: MigrateThreadsView['engines'];
  reason: string;
  /** .mg-conv-panel contains left and right columns. */
  el: HTMLElement;
  /** Left heading and content updated by fill */
  title: HTMLElement;
  body: HTMLElement;
  /** Right heading */
  attTitle: HTMLElement;
  checks: Check[];
  sig: string;
}
const entries = new Map<string, Entry>();
const opened = new Set<string>();

export const isOpen = (rowId: string): boolean => opened.has(rowId);

// ---- Selection ----
const defaultKeyOf = (entry: Entry): string => {
  const first = entry.threads.find(thread => !thread.boundSessionId);
  return first ? threadKey(first.source, first.thread) : '';
};

export const isRowPicked = (rowId: string): boolean => picked.has(rowId);

export function setRowPicked(rowId: string, on: boolean): void {
  overCache = undefined;
  if (on) { if (!picked.has(rowId)) picked.set(rowId, null); } else picked.delete(rowId);
}

/** Remove selected rows no longer eligible after changes such as engine installation. Return true if any were removed. */
export function prunePicked(keep: (rowId: string) => boolean): boolean {
  let changed = false;
  for (const rowId of [...picked.keys()]) if (!keep(rowId)) { picked.delete(rowId); changed = true; }
  if (changed) overCache = undefined;
  return changed;
}

/** Check request limits for folders and conversations per folder. Recount only on selection changes. */
export type PickOver = '' | 'folders' | 'chats';
let overCache: PickOver | undefined;
export function pickedOver(): PickOver {
  if (overCache !== undefined) return overCache;
  let over: PickOver = picked.size > MIGRATE_RUN_LIMITS.rows ? 'folders' : '';
  if (!over) for (const state of picked.values()) if (state !== null && state.size > MIGRATE_RUN_LIMITS.threadsPerRow) { over = 'chats'; break; }
  overCache = over;
  return over;
}

export function pickedCounts(): { folders: number; threads: number } {
  let threads = 0;
  for (const state of picked.values()) threads += state === null ? 1 : state.size;
  return { folders: picked.size, threads };
}

/** Migration request rows. Omit threads entirely for null. */
export function pickedRows(): MigrateWorkRow[] {
  const rows: MigrateWorkRow[] = [];
  for (const [rowId, state] of picked) {
    if (state === null) { rows.push({ rowId }); continue; }
    rows.push({ rowId, threads: [...state].map(key => { const cut = key.indexOf('\n'); return { source: key.slice(0, cut), thread: key.slice(cut + 1) }; }) });
  }
  return rows;
}

export function clearPicked(): void { overCache = undefined; picked.clear(); }

function isChecked(entry: Entry, thread: MigrateThreadRow): boolean {
  const state = picked.get(entry.rowId);
  if (state === undefined || thread.boundSessionId) return false;
  const key = threadKey(thread.source, thread.thread);
  return state === null ? key === defaultKeyOf(entry) : state.has(key);
}

/** Toggle a conversation and select its folder if necessary. Expand null to a set containing the visible conversation before toggling. */
export function pickThread(rowId: string, index: number, on: boolean): void {
  const entry = entries.get(rowId);
  const thread = entry?.threads[index];
  if (!entry || !thread || thread.boundSessionId) return;
  const key = threadKey(thread.source, thread.thread);
  const current = picked.get(rowId);
  const next = new Set<string>();
  if (current === null) { const shown = defaultKeyOf(entry); if (shown) next.add(shown); }
  else if (current) for (const item of current) next.add(item);
  if (on) next.add(key); else next.delete(key);
  overCache = undefined;
  picked.set(rowId, next);
}

/** Sync expanded checkboxes to selection without recreating elements. */
export function syncThreadChecks(): void {
  for (const entry of entries.values()) {
    const folderOk = host?.selectable(entry.rowId) ?? false;
    for (const check of entry.checks) {
      const checked = isChecked(entry, check.thread);
      const disabled = !folderOk || !!check.thread.boundSessionId;
      if (check.input.checked !== checked) check.input.checked = checked;
      if (check.input.disabled !== disabled) check.input.disabled = disabled;
    }
  }
}

// ---- Panel ----
function chip(engine: EngineImportEngine, accountName: string | undefined): HTMLElement {
  const label = ENGINE_LABELS[engine];
  const el = node('span', 'mg-chip', accountName ? t('migrate.conv.chipAccount', { engine: label, account: accountName }) : label);
  el.dataset.engine = engine;
  return el;
}

function tag(text: string, kind = ''): HTMLElement { return node('span', `mg-tag${kind ? ` ${kind}` : ''}`, text); }

/** Under an hour reads as today, so the pick list does not count minutes. */
function threadTime(input: string): string {
  return Date.now() - Date.parse(input) < 3_600_000 ? commonText('common.time.today') : formatRelativeTime(input);
}

function convEl(entry: Entry, thread: MigrateThreadRow, index: number): HTMLElement {
  const title = thread.title || t('migrate.conv.untitled');
  const el = node('div', 'mg-conv');
  el.dataset.mgTitle = title;
  const input = node('input', 'mg-thread-pick');
  input.type = 'checkbox';
  input.dataset.mgThread = String(index);
  input.setAttribute('aria-label', t('migrate.conv.pick', { title }));
  entry.checks.push({ input, thread });
  const name = node('div', 'mg-conv-title', title);
  name.title = title;
  const meta = node('div', 'mg-conv-meta');
  if (thread.updatedAt) meta.append(node('span', 'mg-last', threadTime(thread.updatedAt)));
  meta.append(chip(thread.engine, thread.accountName));
  if (thread.boundSessionId) meta.append(tag(t('migrate.tag.inLair'), 'is-ok'));
  if (thread.maybeOpen) meta.append(tag(t('migrate.conv.maybeOpen'), 'is-need'));
  const text = node('div', 'mg-conv-text');
  text.append(name, meta);
  el.append(input, text);
  return el;
}

function fill(entry: Entry): void {
  entry.sig = uiLanguage();
  entry.checks = [];
  const lines: HTMLElement[] = [];
  if (entry.status === 'loading') lines.push(node('p', 'mg-line', t('migrate.conv.loading')));
  else if (entry.status === 'gone') lines.push(node('p', 'mg-line', t('migrate.status.gone')));
  else if (entry.status === 'error') lines.push(node('p', 'mg-line is-fail', t('migrate.conv.error', { reason: entry.reason })));
  else {
    for (const status of entry.engines) {
      if (status.state === 'missing') lines.push(node('p', 'mg-line', t('migrate.conv.engineMissing', { engine: ENGINE_LABELS[status.engine] })));
      else if (status.state === 'failed') lines.push(node('p', 'mg-line is-fail', t('migrate.conv.engineFailed', { engine: ENGINE_LABELS[status.engine] })));
    }
    if (entry.threads.length === 0) lines.push(node('p', 'mg-line', t('migrate.conv.empty')));
    entry.threads.forEach((thread, index) => lines.push(convEl(entry, thread, index)));
    lines.push(node('p', 'mg-line mg-conv-note', t('migrate.conv.note')));
  }
  entry.title.textContent = t('migrate.check.title.chats');
  entry.attTitle.textContent = t('migrate.check.title.attached');
  entry.body.replaceChildren(...lines);
  syncThreadChecks();
}

async function load(entry: Entry): Promise<void> {
  const h = host;
  if (!h) return;
  const mine = h.epoch();
  const id = h.scanId();
  entry.status = 'loading';
  entry.threads = [];
  entry.engines = [];
  fill(entry);
  try {
    if (!id) throw new Error('scan');
    const seen = new Set<string>();
    let offset = 0;
    for (;;) {
      const view = await h.ask({ kind: 'migrate-work-threads', id, rowId: entry.rowId, ...(offset ? { offset } : {}) }) as MigrateThreadsView;
      if (mine !== h.epoch()) return;
      if (view.gone) { entry.status = 'gone'; break; }
      for (const thread of view.threads) {
        const key = threadKey(thread.source, thread.thread);
        if (!seen.has(key)) { seen.add(key); entry.threads.push(thread); }
      }
      entry.engines = view.engines;
      if (!view.more) { entry.status = 'ready'; break; }
      offset = view.nextOffset;
    }
  } catch (reason) {
    if (mine !== h.epoch()) return;
    entry.status = id ? 'error' : 'gone';
    entry.reason = messageOf(reason);
  }
  fill(entry);
  h.changed();
}

/** Toggle the panel below a row. Fetch conversations on first expansion or after failure. Cache by row ID. */
export function toggleOpen(rowId: string): void {
  if (opened.has(rowId)) { opened.delete(rowId); host?.changed(); return; }
  opened.add(rowId);
  let entry = entries.get(rowId);
  if (!entry) {
    const el = node('div', 'mg-conv-panel');
    el.dataset.mgPanel = rowId;
    const left = node('div', 'mg-split-col');
    const right = node('div', 'mg-split-col');
    const title = node('div', 'mg-col-title');
    const body = node('div', 'mg-split-body');
    const attTitle = node('div', 'mg-col-title');
    left.append(title, body);
    right.append(attTitle, checkupEl(rowId));
    el.append(left, right);
    entry = { rowId, status: 'loading', threads: [], engines: [], reason: '', el, title, body, attTitle, checks: [], sig: '' };
    entries.set(rowId, entry);
    void load(entry);
  } else {
    if (entry.status === 'error') void load(entry);
    reloadCheckup(rowId);
  }
  host?.changed();
}

/** The renderer inserts this open panel immediately after its row. Refresh only text on UI language changes. */
export function panelFor(rowId: string): HTMLElement | null {
  if (!opened.has(rowId)) return null;
  const entry = entries.get(rowId);
  if (!entry) return null;
  if (entry.sig !== uiLanguage()) fill(entry);
  syncCheckupText(rowId);
  return entry.el;
}

/** Clear cached conversations and selections on departure or a new search. Row IDs are valid only within one scan. */
export function resetThreads(): void {
  entries.clear();
  resetCheckup();
  opened.clear();
  overCache = undefined;
  picked.clear();
}
