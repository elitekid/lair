// Work and history tabs on the migration settings page.
// Start one non-persistent scan on entry. On exit stop timers, increment the generation to discard late replies and cancel scanning.
// migrate-threads.ts manages expansion and selection. migrate-run-view.ts handles progress, results and history. Both receive arguments to avoid importing this file.
import type { EngineImportEngine } from '../shared/engine-import.js';
import { MIGRATE_RUN_LIMITS } from '../shared/requests/migrate.js';
import type { MigrateHistoryView, MigrateMovedChat, MigrateRequest, MigrateWorkRunResult, WorkScanGuideEngine, WorkScanOther, WorkScanRow, WorkScanState, WorkScanView } from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import { closeContextMenuIfDetached, closeContextMenuIn, registerContextMenu } from './context-menu.js';
import { bindCheckup, checkupMenu, locked as checkupLocked, reloadVisibleCheckups } from './migrate-checkup.js';
import { ARCHIVE_ROW_SELECTOR, createArchivePane, type ArchivePane } from './migrate-archive.js';
import { createMemoryPastePane, type PastePane } from './migrate-memory-paste.js';
import { createHistoryPane, createRunPane, type HistoryPane, type RunPane } from './migrate-run-view.js';
import { bindThreads, isOpen, isRowPicked, MIGRATE_ROW_SELECTOR, panelFor, pickedCounts, pickedOver, pickedRows, pickThread, prunePicked, resetThreads, setRowPicked, syncThreadChecks, toggleOpen } from './migrate-threads.js';
import { confirmDialog, toast } from './modals.js';
import { icon } from './icon-render.js';
import { formatRelativeTime, messageOf, node } from './util.js';
import { remoteGuestWindow } from './view-only.js';

/** panels/settings supplies hooks to avoid a circular settings-view import. */
export interface MigrateSettingsHooks {
  onClose(run: () => void): () => void;
  onShown(run: () => void): () => void;
  onVisibility(run: () => void): () => void;
  pageActive(): boolean;
  /** Close settings and open the session */
  openSession(sessionId: string): void;
  /** Navigate to engine settings */
  openEngines(): void;
  /** Navigate to MCP and skill settings */
  openSkills(): void;
}
let hooks: MigrateSettingsHooks | null = null;

/** Polling interval while scanning */
const RUNNING_INTERVAL_MS = 500;
/** Read immediately while view.more indicates outstanding changes */
const FULL_PAGE_DELAY_MS = 50;
/** Poll paused partial scans to prevent idle expiry */
const PAUSED_INTERVAL_MS = 5000;
/** Poll completed or cancelled scans every 60 seconds while visible. After two idle minutes the runner expires scans and drops row IDs, causing scan-gone on migration. */
const IDLE_EXPIRY_GUARD_MS = 60_000;
/** Table row limit including group headers and children, also the load-more increment */
const LIST_STEP = 500;
const LIST_ROW_SELECTOR = MIGRATE_ROW_SELECTOR;

type TabId = 'work' | 'memory' | 'history';
/** Render tabs only here. Add an array entry and matching section for future environment groups. */
const TABS: ReadonlyArray<{ id: TabId; label: () => string }> = [
  { id: 'work', label: () => t('migrate.tab.work') },
  // Memory paste controls and file imports (with their archived chats) share this tab.
  { id: 'memory', label: () => t('migrate.tab.memory') },
  { id: 'history', label: () => t('migrate.tab.history') },
];

type HeadCol = 'folder' | 'last' | 'count';
const HEAD_LABELS: Record<HeadCol, () => string> = {
  folder: () => t('migrate.col.folder'), last: () => t('migrate.col.last'), count: () => t('migrate.col.count'),
};

type Phase = 'idle' | 'starting' | 'live' | 'error';
type StatusKind = 'starting' | WorkScanState | 'empty' | 'error';
type StatusAction = '' | 'stop' | 'continue' | 'retry';
type ScanRequest = { kind: 'migrate-scan-start' } | { kind: 'migrate-scan-read'; id: string; offset: number } | { kind: 'migrate-scan-continue'; id: string } | { kind: 'migrate-scan-cancel'; id: string };

interface Group { key: string; name: string; root: string; children: WorkScanRow[]; latestAt: string | undefined }
interface Item { ts: number; row?: WorkScanRow; group?: Group }
interface RowEntry { el: HTMLElement; row: WorkScanRow; sig: string; check: HTMLInputElement; open: HTMLButtonElement }
interface GroupEntry { el: HTMLElement; arrow: HTMLElement; sig: string }
interface Shell {
  page: HTMLElement; tabs: HTMLElement; notes: HTMLElement; work: HTMLElement; pick: HTMLElement; status: HTMLElement; spin: HTMLElement; statusText: HTMLElement; statusAction: HTMLButtonElement;
  fails: HTMLElement; table: HTMLElement; body: HTMLElement; more: HTMLButtonElement;
  moved: HTMLElement; movedFold: HTMLDetailsElement; movedText: HTMLElement; movedBody: HTMLElement;
  other: HTMLElement; otherFold: HTMLDetailsElement; foldText: HTMLElement; foldDesc: HTMLElement; otherTable: HTMLElement; otherBody: HTMLElement; otherMore: HTMLButtonElement;
  bar: HTMLElement; barCount: HTMLElement; barWhy: HTMLElement; barMove: HTMLButtonElement; runHost: HTMLElement; memoryHost: HTMLElement; historyHost: HTMLElement;
}

/** Copy paths or prompts to the clipboard and notify */
function copyPlain(text: string): void {
  void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

const send = (request: ScanRequest): Promise<WorkScanView> => window.lair.request(request) as unknown as Promise<WorkScanView>;
const ask = (request: MigrateRequest): Promise<unknown> => window.lair.request(request) as unknown as Promise<unknown>;
const cancelQuiet = (id: string): void => { void Promise.resolve().then(() => send({ kind: 'migrate-scan-cancel', id })).catch(() => undefined); };

// Page lifetime state
let wired = false;
let host: HTMLElement | null = null;
let shell: Shell | null = null;
let unsubs: Array<() => void> = [];
let session = false;
let phase: Phase = 'idle';
let gen = 0;
let scanId = '';
let timer: ReturnType<typeof setTimeout> | null = null;
let tail: Promise<void> = Promise.resolve();
let offset = 0;
let pendingMore = false;
let errorReason = '';
let scanState: WorkScanState | null = null;
/** Scan totals of conversations and folders that still have something to move */
let moveCount = 0;
let moveFolders = 0;
/** Chats already moved, read with the newest history page. movedIds stays null until the first read. */
let moved: MigrateMovedChat[] = [];
let movedIds: string | null = null;
let lastMovedKey = '';
let wslNote = false;
/** Engines with continuation guidance only and no rows (Kiro and Antigravity) */
let guideEngines: WorkScanGuideEngine[] = [];
let failedEngines: EngineImportEngine[] = [];
const installed = new Map<EngineImportEngine, boolean>();
const rowsById = new Map<string, WorkScanRow>();
const stamps = new Map<string, number>();
let items: Item[] = [];
let others: WorkScanRow[] = [];
const groups = new Map<string, Group>();
const collapsed = new Set<string>();
let orderDirty = false;
let topLimit = LIST_STEP;
let otherLimit = LIST_STEP;
let otherOpen = false;
let activeTab: TabId = 'work';
/** pick shows the table and run shows migration progress and results */
let mode: 'pick' | 'run' = 'pick';
let moving = false;
let runPane: RunPane | null = null;
let historyPane: HistoryPane | null = null;
let memoryPane: PastePane | null = null;
let archivePane: ArchivePane | null = null;
let lastBarKey = '';
const rowCache = new Map<string, RowEntry>();
const groupCache = new Map<string, GroupEntry>();
let lastEls: HTMLElement[] = [];
let lastOtherEls: HTMLElement[] = [];
let dirty = true;
let lastChangeKey = '';
let lastShellKey = '';
let lastNotesKey = '';
let lastFailsKey = '';
let lastTabsKey = '';

const fmt = (n: number): string => n.toLocaleString(uiLocale());
const pageActive = (): boolean => hooks?.pageActive() ?? false;
const shellKey = (): string => `${uiLanguage()}|${remoteGuestWindow()}`;
const engineLabel = (engine: EngineImportEngine): string => ENGINE_LABELS[engine];

function otherLabel(other: WorkScanOther): string {
  if (other === 'temporary') return t('migrate.other.temporary');
  if (other === 'missing') return t('migrate.other.missing');
  if (other === 'automated') return t('migrate.other.automated');
  return t('migrate.other.unknown');
}

// Scan lifecycle
function clearTimer(): void { if (timer !== null) { clearTimeout(timer); timer = null; } }
const enqueue = (job: () => Promise<void>): void => { tail = tail.then(job).catch(() => undefined); };

function schedule(delay: number): void {
  clearTimer();
  const mine = gen;
  timer = setTimeout(() => { timer = null; enqueue(() => poll(mine)); }, delay);
}

/** Schedule only after the preceding request completes to avoid overlapping reads. */
function follow(state: WorkScanState, more: boolean): void {
  if (state === 'gone') return;
  if (more) { schedule(FULL_PAGE_DELAY_MS); return; }
  if (state === 'running') schedule(RUNNING_INTERVAL_MS);
  else if (state === 'paused') schedule(PAUSED_INTERVAL_MS);
  else schedule(IDLE_EXPIRY_GUARD_MS); // Keep completed or cancelled scans alive with occasional reads after receiving all rows.
}

function withMoveCounts(row: WorkScanRow): WorkScanRow {
  const engines = row.engines.map(entry => ({ ...entry, moveCount: entry.count }));
  return { ...row, engines, moveCount: engines.reduce((sum, entry) => sum + entry.count, 0) };
}

/** Store the view and render only changes. Return view.more only when rows were stored, otherwise false. */
function absorb(view: WorkScanView, withRows: boolean): boolean {
  scanState = view.state;
  // Hosts before version 70 send no move counts. Offer every conversation as they did.
  moveCount = view.moveCount ?? view.conversations;
  moveFolders = view.moveFolders ?? view.folders;
  wslNote = view.wslNote;
  guideEngines = [...view.guideEngines];
  installed.clear();
  const failed: EngineImportEngine[] = [];
  for (const status of view.engineStates) { installed.set(status.engine, status.installed); if (status.state === 'failed') failed.push(status.engine); }
  failedEngines = failed;
  let received = 0;
  if (withRows) {
    received = view.rows.length;
    for (const row of view.rows) {
      rowsById.set(row.id, row.moveCount === undefined ? withMoveCounts(row) : row);
      const ms = row.lastAt ? Date.parse(row.lastAt) : Number.NaN;
      stamps.set(row.id, Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY);
    }
    if (received) orderDirty = true;
    offset = view.nextOffset;
    pendingMore = view.more;
  }
  const key = `${view.state}|${moveCount}|${moveFolders}|${wslNote}|${guideEngines.join(',')}|${pendingMore}|${[...installed].join(',')}|${failed.join(',')}`;
  if (received || key !== lastChangeKey) { lastChangeKey = key; dirty = true; draw(); }
  return withRows && view.more;
}

async function poll(mine: number): Promise<void> {
  if (mine !== gen || !scanId) return;
  try {
    const view = await send({ kind: 'migrate-scan-read', id: scanId, offset });
    if (mine !== gen) return;
    follow(view.state, absorb(view, true));
  } catch (reason) {
    if (mine === gen) fail(reason);
  }
}

/** On failure including rejection, stop polling and show the error inline without matching message text. */
function fail(reason: unknown): void {
  clearTimer();
  phase = 'error';
  errorReason = messageOf(reason);
  const id = scanId;
  scanId = '';
  if (id) cancelQuiet(id);
  dirty = true;
  draw();
}

/** Stop timers, advance generation to discard late replies, cancel scanning and clear lists. keepMemory preserves pasted text because rescanning is independent. */
function retire(keepMemory = false): void {
  if (!keepMemory) memoryPane?.clear();
  clearTimer();
  gen++;
  tail = Promise.resolve();
  const id = scanId;
  scanId = '';
  if (host) closeContextMenuIn(host);
  if (id) cancelQuiet(id);
  runPane?.clear();
  historyPane?.hide();
  archivePane?.hide();
  if (!session) return;
  session = false;
  mode = 'pick';
  moving = false;
  resetThreads();
  phase = 'idle';
  scanState = null;
  moveCount = 0; moveFolders = 0; wslNote = false; guideEngines = []; failedEngines = []; errorReason = '';
  moved = []; movedIds = null; lastMovedKey = '';
  offset = 0; pendingMore = false;
  installed.clear(); rowsById.clear(); stamps.clear(); groups.clear(); rowCache.clear(); groupCache.clear();
  items = []; others = [];
  orderDirty = false; topLimit = LIST_STEP; otherLimit = LIST_STEP; otherOpen = false;
  lastEls = []; lastOtherEls = [];
  lastChangeKey = ''; lastShellKey = ''; lastNotesKey = ''; lastFailsKey = ''; lastTabsKey = ''; lastBarKey = '';
  dirty = true;
  if (shell) {
    shell.body.replaceChildren(); shell.otherBody.replaceChildren(); shell.movedBody.replaceChildren();
    shell.moved.hidden = true; shell.movedFold.open = false;
  }
}

/** Replace the table with progress and results on migration start or resuming a running migration. */
function enterRun(source: Parameters<RunPane['open']>[0]): void {
  if (!runPane) return;
  mode = 'run';
  runPane.open(source);
  dirty = true;
  draw();
}

/** Clear selection and rescan on return from results because imported folders' presence in Lair changed. */
function backToWork(): void { begin(); }

/**
 * Read the newest history page. Resume progress if a migration is still running and refresh the moved list.
 * A changed moved list after the first read means a run or undo happened, so the listed counts are stale: rescan.
 */
function readRecent(mine: number): void {
  ask({ kind: 'migrate-history', offset: 0 }).then(value => {
    if (mine !== gen) return;
    const view = value as MigrateHistoryView;
    const first = view.runs[0];
    if (mode === 'pick' && first && first.state === 'running') { enterRun(first.id); return; }
    const next = view.moved ?? [];
    const ids = next.map(entry => entry.sessionId).join(',');
    if (movedIds !== null && movedIds !== ids && mode === 'pick') { begin(); return; }
    movedIds = ids;
    moved = next;
    dirty = true;
    draw();
  }, () => undefined);
}

async function startMove(): Promise<void> {
  const mine = gen;
  const id = scanId;
  if (moving || !id || mode !== 'pick') return;
  const { folders: n, threads: m } = pickedCounts();
  if (n === 0 || pickedOver()) return;
  const rows = pickedRows();
  const ok = await confirmDialog({ title: t('migrate.confirm.title'), body: t('migrate.confirm.body', { n: fmt(n), m: fmt(m) }), confirmLabel: t('migrate.bar.move') });
  if (!ok || mine !== gen || moving) return;
  moving = true;
  drawBar();
  try {
    const result = await ask({ kind: 'migrate-work-run', id, rows }) as MigrateWorkRunResult;
    if (mine !== gen) return;
    if ('refused' in result) {
      if (result.refused === 'busy') toast(t('migrate.busy'), 4000);
      else { toast(t('migrate.status.gone'), 4000); begin(); }
      return;
    }
    enterRun(result.run);
  } catch (reason) {
    if (mine === gen) toast(messageOf(reason), 5000);
  } finally {
    if (mine === gen) { moving = false; drawBar(); }
  }
}

function begin(): void {
  retire(true);
  session = true;
  phase = 'starting';
  dirty = true;
  draw();
  if (activeTab === 'history') historyPane?.show();
  if (activeTab === 'memory') archivePane?.show();
  const mine = gen;
  send({ kind: 'migrate-scan-start' }).then(view => {
    // Immediately cancel scans whose start response arrives after departure.
    if (mine !== gen) { cancelQuiet(view.id); return; }
    scanId = view.id;
    phase = 'live';
    follow(view.state, absorb(view, true));
    readRecent(mine);
  }, reason => { if (mine === gen) fail(reason); });
}

function act(kind: StatusAction): void {
  if (kind === 'retry') { begin(); return; }
  if (!kind || !scanId) return;
  const mine = gen;
  const id = scanId;
  clearTimer();
  enqueue(async () => {
    if (mine !== gen) return;
    try {
      const view = await send(kind === 'stop' ? { kind: 'migrate-scan-cancel', id } : { kind: 'migrate-scan-continue', id });
      if (mine !== gen) return;
      absorb(view, false);
      // Read once immediately for outstanding rows after state changes. Let the reader decide whether to continue.
      schedule(FULL_PAGE_DELAY_MS);
    } catch (reason) {
      if (mine === gen) fail(reason);
    }
  });
}

// Sorting and grouping
const tsOf = (row: WorkScanRow): number => stamps.get(row.id) ?? Number.NEGATIVE_INFINITY;
function byRecent(a: { ts: number; id: string }, b: { ts: number; id: string }): number {
  if (a.ts !== b.ts) return a.ts > b.ts ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
const rowOrder = (a: WorkScanRow, b: WorkScanRow): number => byRecent({ ts: tsOf(a), id: a.id }, { ts: tsOf(b), id: b.id });

/** Recompute only on receiving rows. Retain references without copying objects. */
function rebuildOrder(): void {
  orderDirty = false;
  const byRepo = new Map<string, WorkScanRow[]>();
  const main: WorkScanRow[] = [];
  others = [];
  for (const row of rowsById.values()) {
    if (row.other) { others.push(row); continue; }
    // The main list is work still to move. Folders with nothing left are not listed.
    if (row.moveCount <= 0) continue;
    main.push(row);
    if (row.repo) { const list = byRepo.get(row.repo.key); if (list) list.push(row); else byRepo.set(row.repo.key, [row]); }
  }
  const next: Item[] = [];
  const sorted: Array<{ ts: number; id: string; item: Item }> = [];
  for (const row of main) {
    if (row.repo && (byRepo.get(row.repo.key)?.length ?? 0) >= 2) continue;
    sorted.push({ ts: tsOf(row), id: row.id, item: { ts: tsOf(row), row } });
  }
  groups.clear();
  for (const [key, children] of byRepo) {
    if (children.length < 2) continue;
    children.sort(rowOrder);
    const first = children[0]!;
    const group: Group = { key, name: first.repo!.name, root: first.repo!.root, children, latestAt: first.lastAt };
    groups.set(key, group);
    sorted.push({ ts: tsOf(first), id: `g:${key}`, item: { ts: tsOf(first), group } });
  }
  sorted.sort(byRecent);
  for (const entry of sorted) next.push(entry.item);
  items = next;
  others.sort(rowOrder);
  for (const key of [...groupCache.keys()]) if (!groups.has(key)) groupCache.delete(key);
}

// Row elements
function chip(engine: EngineImportEngine, count: number): HTMLElement {
  const label = engineLabel(engine);
  const el = node('span', 'mg-chip', t('migrate.chip.exact', { engine: label, n: fmt(count) }));
  el.dataset.engine = engine;
  return el;
}

const missingEngines = (row: WorkScanRow): EngineImportEngine[] => row.engines.filter(e => installed.get(e.engine) === false).map(e => e.engine);
const totalOf = (row: WorkScanRow): number => row.engines.reduce((sum, e) => sum + e.count, 0);

function tag(text: string, kind = ''): HTMLElement { return node('span', `mg-tag${kind ? ` ${kind}` : ''}`, text); }

/** Disable selection if all entries exist in Lair, no engines are installed or an other entry is not automated. */
function selectable(row: WorkScanRow): boolean {
  const total = totalOf(row);
  if (row.lairCount > 0 && row.lairCount >= total) return false;
  if (row.other && row.other !== 'automated') return false;
  if (row.engines.length > 0 && row.engines.every(e => installed.get(e.engine) === false)) return false;
  return true;
}

const openArrow = (open: boolean): string => icon(open ? 'caret-down' : 'caret-right', 10);

/** Main rows show name, last use and counts to move. Rows in other records also show the path, branch and reason. */
function buildRow(row: WorkScanRow, child: boolean): Pick<RowEntry, 'el' | 'check' | 'open'> {
  const el = node('div', `mg-row${child ? ' is-child' : ''}${row.other ? ' is-other' : ''}`);
  el.setAttribute('role', 'row');
  el.tabIndex = 0;
  el.dataset.mgRow = row.id;
  const check = node('input', 'mg-pick');
  check.type = 'checkbox';
  check.dataset.mgPick = row.id;
  check.disabled = !selectable(row);
  check.checked = !check.disabled && isRowPicked(row.id);
  check.setAttribute('aria-label', t('migrate.pick.label', { name: row.name }));
  const open = node('button', 'mg-open');
  open.innerHTML = openArrow(isOpen(row.id));
  open.type = 'button';
  open.dataset.mgOpen = row.id;
  open.setAttribute('aria-expanded', String(isOpen(row.id)));
  open.setAttribute('aria-label', t('migrate.open.label', { name: row.name }));
  const name = node('span', 'mg-name', row.name);
  name.title = row.folder;
  const text = node('div', 'mg-main-text');
  text.append(name);
  const main = node('div', 'mg-main');
  main.append(open, text);
  const last = node('span', 'mg-last', row.lastAt ? formatRelativeTime(row.lastAt) : '');
  const chips = node('div', 'mg-chips');
  el.append(check, main, last, chips);
  if (row.other) {
    const path = node('span', 'mg-path', row.folder);
    path.title = row.folder;
    text.append(path);
    for (const entry of row.engines) chips.append(chip(entry.engine, entry.count));
    const branch = node('span', 'mg-branch', row.branch ?? '');
    if (row.branch) branch.title = row.branch;
    const tags = node('div', 'mg-tags');
    tags.append(tag(otherLabel(row.other)));
    el.append(branch, tags);
    return { el, check, open };
  }
  for (const entry of row.engines) if (entry.moveCount > 0) chips.append(chip(entry.engine, entry.moveCount));
  const missing = missingEngines(row);
  if (missing.length) {
    const tags = node('div', 'mg-tags');
    for (const engine of missing) tags.append(tag(t('migrate.tag.needInstall', { engine: engineLabel(engine) }), 'is-need'));
    text.append(tags);
  }
  return { el, check, open };
}

function rowEl(row: WorkScanRow, child: boolean): HTMLElement {
  const sig = `${uiLanguage()}|${child}|${missingEngines(row).join(',')}`;
  const cached = rowCache.get(row.id);
  if (cached && cached.row === row && cached.sig === sig) return cached.el;
  const built = buildRow(row, child);
  rowCache.set(row.id, { ...built, row, sig });
  return built.el;
}

/** Sync checkboxes and disclosure arrows to selection without rebuilding rows. */
function syncRows(): void {
  for (const entry of rowCache.values()) {
    const on = !entry.check.disabled && isRowPicked(entry.row.id);
    if (entry.check.checked !== on) entry.check.checked = on;
    const open = isOpen(entry.row.id);
    if (entry.open.getAttribute('aria-expanded') !== String(open)) {
      entry.open.setAttribute('aria-expanded', String(open));
      entry.open.innerHTML = openArrow(open);
    }
  }
  syncThreadChecks();
}

/** Deselect rows that become ineligible after changes such as engine status updates. */
function prune(): void {
  prunePicked(rowId => { const row = rowsById.get(rowId); return !!row && selectable(row); });
}

function drawBar(): void {
  const s = shell;
  if (!s) return;
  const { folders: n, threads: m } = pickedCounts();
  const show = mode === 'pick' && activeTab === 'work' && n > 0;
  const over = pickedOver();
  const key = `${uiLanguage()}|${show}|${n}|${m}|${moving}|${over}`;
  if (key === lastBarKey) return;
  lastBarKey = key;
  s.bar.hidden = !show;
  if (!show) return;
  const text = t('migrate.bar.count', { n: fmt(n), m: fmt(m) });
  if (s.barCount.textContent !== text) s.barCount.textContent = text;
  const why = over === 'folders' ? t('migrate.bar.tooManyFolders', { max: fmt(MIGRATE_RUN_LIMITS.rows) })
    : over === 'chats' ? t('migrate.bar.tooManyChats', { max: fmt(MIGRATE_RUN_LIMITS.threadsPerRow) }) : '';
  if (s.barWhy.textContent !== why) s.barWhy.textContent = why;
  s.barWhy.hidden = !why;
  const label = t('migrate.bar.move');
  if (s.barMove.textContent !== label) s.barMove.textContent = label;
  s.barMove.disabled = moving || !!over;
}

/** Append the row followed immediately by its conversation panel when expanded. */
function pushRow(list: HTMLElement[], row: WorkScanRow, child: boolean): void {
  list.push(rowEl(row, child));
  const panel = panelFor(row.id);
  if (panel) list.push(panel);
}

function groupEl(group: Group): HTMLElement {
  const sums = new Map<EngineImportEngine, number>();
  for (const child of group.children) {
    for (const entry of child.engines) {
      if (entry.moveCount <= 0) continue;
      sums.set(entry.engine, (sums.get(entry.engine) ?? 0) + entry.moveCount);
    }
  }
  const last = group.latestAt ? formatRelativeTime(group.latestAt) : '';
  const sig = `${uiLanguage()}|${group.name}|${group.root}|${group.children.length}|${last}|${[...sums].map(([e, n]) => `${e}:${n}`).join(',')}`;
  const open = !collapsed.has(group.key);
  let entry = groupCache.get(group.key);
  if (!entry || entry.sig !== sig) {
    const el = node('button', 'mg-group-head');
    el.type = 'button';
    el.dataset.mgGroup = group.key;
    el.setAttribute('aria-label', t('migrate.group.toggle', { name: group.name }));
    const arrow = node('span', 'mg-arrow');
    arrow.setAttribute('aria-hidden', 'true');
    const name = node('span', 'mg-name', group.name);
    const path = node('span', 'mg-path', t('migrate.group.sub', { n: fmt(group.children.length) }));
    path.title = group.root;
    const text = node('div', 'mg-main-text');
    text.append(name, path);
    const main = node('div', 'mg-main');
    main.append(arrow, text);
    const chips = node('div', 'mg-chips');
    for (const [engine, n] of sums) chips.append(chip(engine, n));
    // Display-only group headers lack checkboxes. Leave just the first grid cell empty.
    const gap = node('span', 'mg-pick-gap');
    gap.setAttribute('aria-hidden', 'true');
    el.append(gap, main, node('span', 'mg-last', last), chips);
    entry = { el, arrow, sig };
    groupCache.set(group.key, entry);
  }
  // Toggle collapse in place to preserve focus.
  if (entry.el.getAttribute('aria-expanded') !== String(open)) {
    entry.el.setAttribute('aria-expanded', String(open));
    entry.arrow.innerHTML = openArrow(open);
  }
  return entry.el;
}

// Rendering
function movedRow(entry: MigrateMovedChat): HTMLElement {
  const el = node('div', 'sp-row mg-moved-row');
  el.tabIndex = 0;
  el.dataset.mgSession = entry.sessionId;
  const label = node('div', 'sp-label');
  label.append(node('span', 'cv-name', entry.title || t('migrate.conv.untitled')), node('span', 'cv-desc', entry.folderName));
  const go = button('btn btn-ghost mg-btn');
  go.textContent = t('migrate.run.go');
  go.dataset.mgGo = entry.sessionId;
  const side = node('div', 'cv-side');
  side.append(go);
  el.append(label, side);
  return el;
}

/** Rebuild moved rows only when they change so the fold keeps its state and focus. */
function drawMoved(s: Shell): void {
  const key = `${uiLanguage()}|${moved.map(entry => `${entry.sessionId}|${entry.title}|${entry.folderName}`).join('\n')}`;
  if (key === lastMovedKey) return;
  lastMovedKey = key;
  s.moved.hidden = moved.length === 0;
  s.movedText.textContent = t('migrate.moved.head', { n: fmt(moved.length) });
  s.movedBody.replaceChildren(...moved.map(movedRow));
  closeContextMenuIfDetached('.mg-moved-row');
}

function statusKind(): StatusKind {
  if (phase === 'error') return 'error';
  if (phase === 'starting' || scanState === null) return 'starting';
  if (scanState === 'done' && !pendingMore && rowsById.size === 0) return 'empty';
  return scanState;
}

function sameList(a: HTMLElement[], b: HTMLElement[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Reconcile row order once. Leave unchanged DOM intact. Restore focus to replacement rows by key. */
function placeRows(body: HTMLElement, last: HTMLElement[], next: HTMLElement[]): HTMLElement[] {
  if (sameList(last, next)) return last;
  const active = document.activeElement;
  const owner = active instanceof HTMLElement && body.contains(active) ? active.closest<HTMLElement>('[data-mg-row], [data-mg-group]') : null;
  const focusKey = owner ? (owner.dataset.mgRow ?? (owner.dataset.mgGroup !== undefined ? `g:${owner.dataset.mgGroup}` : '')) : '';
  body.replaceChildren(...next);
  // Close menus whose targets detached during full list redraws.
  closeContextMenuIfDetached(LIST_ROW_SELECTOR);
  if (focusKey && !body.contains(document.activeElement)) {
    const again = focusKey.startsWith('g:') ? groupCache.get(focusKey.slice(2))?.el : rowCache.get(focusKey)?.el;
    if (again?.isConnected) again.focus({ preventScroll: true });
  }
  return next;
}

function draw(): void {
  const s = shell;
  if (!s || !session) return;
  const key = shellKey();
  if (key !== lastShellKey) { lastShellKey = key; dirty = true; }
  if (!dirty) return;
  dirty = false;
  if (orderDirty) rebuildOrder();
  prune();
  const title = document.getElementById('sv-h-migrate');
  const heading = t('migrate.title');
  if (title && title.textContent !== heading) title.textContent = heading;

  // Render tabs centrally from TABS
  const tabsKey = `${uiLanguage()}|${activeTab}`;
  if (tabsKey !== lastTabsKey) {
    lastTabsKey = tabsKey;
    s.tabs.setAttribute('aria-label', t('migrate.tabs.label'));
    s.tabs.replaceChildren(...TABS.map(tab => {
      const on = tab.id === activeTab;
      const tabEl = node('button', `lair-sheet-tab${on ? ' active' : ''}`, tab.label());
      tabEl.type = 'button';
      tabEl.setAttribute('role', 'tab');
      tabEl.setAttribute('aria-selected', String(on));
      tabEl.dataset.mgTab = tab.id;
      return tabEl;
    }));
    // Update table headers and names on locale changes.
    s.table.setAttribute('aria-label', t('migrate.table.label'));
    for (const cell of Array.from(s.table.querySelectorAll<HTMLElement>('.mg-head [data-col]'))) cell.textContent = HEAD_LABELS[cell.dataset.col as HeadCol]();
  }

  // Switch visibility between work (table or progress and results) and history without cancelling scans.
  s.work.hidden = activeTab !== 'work';
  s.memoryHost.hidden = activeTab !== 'memory';
  s.historyHost.hidden = activeTab !== 'history';
  memoryPane?.sync();
  archivePane?.sync();
  s.pick.hidden = mode !== 'pick';
  s.runHost.hidden = mode !== 'run';

  // Guidance row
  const notesKey = `${uiLanguage()}|${remoteGuestWindow()}|${wslNote}|${guideEngines.join(',')}`;
  if (notesKey !== lastNotesKey) {
    lastNotesKey = notesKey;
    const lines: HTMLElement[] = [];
    if (remoteGuestWindow()) lines.push(node('p', 'mg-line', t('migrate.note.remote')));
    if (wslNote) lines.push(node('p', 'mg-line', t('migrate.note.wsl')));
    if (guideEngines.includes('kiro')) lines.push(node('p', 'mg-line', t('migrate.note.kiro')));
    s.notes.replaceChildren(...lines);
  }

  // Retain status elements and update only text and buttons to preserve button focus.
  const kind = statusKind();
  const found = t('migrate.status.found', { n: fmt(moveCount), m: fmt(moveFolders) });
  let text = '';
  let action: StatusAction = '';
  if (kind === 'starting') text = t('migrate.status.running', { found });
  else if (kind === 'running') { text = t('migrate.status.running', { found }); action = 'stop'; }
  else if (kind === 'paused') { text = t('migrate.status.paused', { found }); action = 'continue'; }
  else if (kind === 'done') { text = found; action = 'retry'; }
  else if (kind === 'cancelled') { text = t('migrate.status.cancelled', { found }); action = 'retry'; }
  else if (kind === 'gone') { text = t('migrate.status.gone'); action = 'retry'; }
  else if (kind === 'empty') { text = t('migrate.status.empty'); action = 'retry'; }
  else { text = errorReason ? t('migrate.error', { reason: errorReason }) : t('migrate.errorPlain'); action = 'retry'; }
  s.spin.hidden = kind !== 'starting' && kind !== 'running';
  if (s.statusText.textContent !== text) s.statusText.textContent = text;
  s.status.classList.toggle('is-error', kind === 'error');
  s.statusAction.hidden = !action;
  if (action) {
    const label = action === 'stop' ? t('migrate.action.stop') : action === 'continue' ? t('migrate.action.continue') : t('migrate.action.retry');
    if (s.statusAction.dataset.mgAct !== action) s.statusAction.dataset.mgAct = action;
    if (s.statusAction.textContent !== label) s.statusAction.textContent = label;
  }

  // Engine read failure notice
  const failsKey = `${uiLanguage()}|${failedEngines.join(',')}`;
  if (failsKey !== lastFailsKey) {
    lastFailsKey = failsKey;
    s.fails.replaceChildren(...failedEngines.map(engine => node('p', 'mg-line is-fail', t('migrate.status.engineFailed', { engine: engineLabel(engine) }))));
  }

  // Render up to topLimit rows including headers and children. Count overflow without creating elements. Exclude collapsed children.
  const els: HTMLElement[] = [];
  let shown = 0;
  let rest = 0;
  for (const item of items) {
    if (item.group) {
      const open = !collapsed.has(item.group.key);
      if (shown >= topLimit) { rest += open ? 1 + item.group.children.length : 1; continue; }
      els.push(groupEl(item.group));
      shown++;
      if (open) for (const child of item.group.children) { if (shown < topLimit) { pushRow(els, child, true); shown++; } else rest++; }
    } else if (item.row) {
      if (shown < topLimit) { pushRow(els, item.row, false); shown++; } else rest++;
    }
  }
  s.table.hidden = items.length === 0;
  lastEls = placeRows(s.body, lastEls, els);
  s.more.hidden = rest <= 0;
  if (rest > 0) { const label = t('migrate.more', { n: fmt(Math.min(LIST_STEP, rest)) }); if (s.more.textContent !== label) s.more.textContent = label; }

  drawMoved(s);

  // Skip row DOM creation for collapsed additional history.
  s.other.hidden = others.length === 0;
  if (others.length) {
    s.foldText.textContent = t('migrate.other.head', { n: fmt(others.length) });
    s.foldDesc.textContent = t('migrate.other.kinds');
    s.otherFold.open = otherOpen;
  }
  s.otherTable.hidden = !otherOpen || others.length === 0;
  if (otherOpen && others.length) {
    const count = Math.min(others.length, otherLimit);
    const list: HTMLElement[] = [];
    for (let i = 0; i < count; i++) pushRow(list, others[i]!, false);
    lastOtherEls = placeRows(s.otherBody, lastOtherEls, list);
    const left = others.length - count;
    s.otherMore.hidden = left <= 0;
    if (left > 0) s.otherMore.textContent = t('migrate.more', { n: fmt(Math.min(LIST_STEP, left)) });
  } else if (lastOtherEls.length) {
    s.otherBody.replaceChildren();
    closeContextMenuIfDetached(LIST_ROW_SELECTOR);
    for (const row of others) rowCache.delete(row.id);
    lastOtherEls = [];
    s.otherMore.hidden = true;
  } else s.otherMore.hidden = true;
  syncRows();
  drawBar();
}

// Structure and event wiring
function button(className: string): HTMLButtonElement {
  const el = node('button', className);
  el.type = 'button';
  return el;
}

function table(label: string | null): { root: HTMLElement; body: HTMLElement } {
  const root = node('div', 'mg-table');
  root.setAttribute('role', 'table');
  if (label) root.setAttribute('aria-label', label);
  const body = node('div', 'mg-body');
  body.setAttribute('role', 'rowgroup');
  return { root, body };
}

/** One card holding one disclosure. Rows stay in the DOM while closed. */
function foldCard(className: string): { card: HTMLElement; fold: HTMLDetailsElement; summary: HTMLElement; name: HTMLElement; desc: HTMLElement; body: HTMLElement } {
  const card = node('div', `sp-card cv-card ${className}`);
  const fold = node('details', 'cv-fold');
  const summary = node('summary', 'sp-row');
  const label = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  const desc = node('span', 'cv-desc');
  label.append(name);
  const chev = node('span', 'cv-chev');
  chev.setAttribute('aria-hidden', 'true');
  summary.append(label, chev);
  const body = node('div', 'cv-fold-body');
  fold.append(summary, body);
  card.append(fold);
  card.hidden = true;
  return { card, fold, summary, name, desc, body };
}

function ensureShell(root: HTMLElement): Shell {
  if (shell && host === root) return shell;
  runPane?.clear();
  historyPane?.hide();
  archivePane?.hide();
  memoryPane?.clear();
  host = root;
  const page = node('div', 'mg-page');
  const tabs = node('div', 'lair-sheet-tabs mg-tabs');
  tabs.setAttribute('role', 'tablist');
  const notes = node('div', 'mg-notes');
  const status = node('div', 'mg-status');
  const spin = node('span', 'eng-spin');
  spin.setAttribute('aria-hidden', 'true');
  const statusText = node('span', 'mg-status-text');
  const statusAction = button('btn btn-ghost mg-btn');
  status.append(spin, statusText, statusAction);
  const fails = node('div', 'mg-fails');
  const main = table(t('migrate.table.label'));
  const head = node('div', 'mg-head');
  head.setAttribute('role', 'row');
  head.append(node('span', 'mg-pick-gap'));
  for (const col of Object.keys(HEAD_LABELS) as HeadCol[]) {
    const cell = node('span', '', HEAD_LABELS[col]());
    cell.dataset.col = col;
    cell.setAttribute('role', 'columnheader');
    head.append(cell);
  }
  main.root.prepend(head);
  main.root.append(main.body);
  const more = button('btn btn-ghost mg-btn mg-more');
  more.dataset.mgMore = 'main';
  const movedCard = foldCard('mg-moved');
  const otherCard = foldCard('mg-other');
  otherCard.summary.dataset.mgFold = '';
  otherCard.name.after(otherCard.desc);
  const sub = table(null);
  sub.root.append(sub.body);
  sub.root.hidden = true;
  const otherMore = button('btn btn-ghost mg-btn mg-more');
  otherMore.dataset.mgMore = 'other';
  otherCard.body.append(sub.root, otherMore);
  main.root.hidden = true;
  more.hidden = true;
  otherMore.hidden = true;
  statusAction.hidden = true;
  // Sticky migration bar below the table only when folders are selected
  const bar = node('div', 'mg-actionbar');
  const barCount = node('span', 'mg-bar-count');
  barCount.setAttribute('aria-live', 'polite');
  const barWhy = node('span', 'mg-bar-why');
  barWhy.setAttribute('role', 'status');
  barWhy.hidden = true;
  const barMove = button('btn btn-primary mg-btn');
  barMove.dataset.mgMove = '';
  bar.append(barCount, barWhy, barMove);
  bar.hidden = true;
  const pick = node('div', 'mg-pick-box');
  pick.append(status, fails, main.root, more, movedCard.card, otherCard.card, bar);
  const runHost = node('div', 'mg-run-host');
  runHost.hidden = true;
  runPane = createRunPane({
    ask,
    openSession: id => hooks?.openSession(id),
    openEngines: () => hooks?.openEngines(),
    backLabel: () => t('migrate.run.back'),
    back: backToWork,
  });
  runHost.append(runPane.el);
  const work = node('div', 'mg-work');
  work.append(notes, pick, runHost);
  historyPane = createHistoryPane({ ask, openSession: id => hooks?.openSession(id), openEngines: () => hooks?.openEngines() });
  const historyHost = node('div', 'mg-history-host');
  historyHost.append(historyPane.el);
  historyHost.hidden = true;
  memoryPane = createMemoryPastePane({
    ask,
    copy: copyPlain,
    locked: checkupLocked,
  });
  archivePane = createArchivePane({ ask, locked: checkupLocked });
  const memoryHost = node('div', 'mg-memory-host');
  memoryHost.append(memoryPane.el, archivePane.el);
  memoryHost.hidden = true;
  page.append(tabs, work, memoryHost, historyHost);
  root.replaceChildren(page);
  shell = {
    page, tabs, notes, work, pick, status, spin, statusText, statusAction, fails, table: main.root, body: main.body, more,
    moved: movedCard.card, movedFold: movedCard.fold, movedText: movedCard.name, movedBody: movedCard.body,
    other: otherCard.card, otherFold: otherCard.fold, foldText: otherCard.name, foldDesc: otherCard.desc, otherTable: sub.root, otherBody: sub.body, otherMore,
    bar, barCount, barWhy, barMove, runHost, memoryHost, historyHost,
  };
  return shell;
}

/** Delegate events to the table root without per-row handlers. */
function onClick(event: Event): void {
  const target = event.target;
  if (!(target instanceof Element) || !session) return;
  if (runPane?.handleClick(target) || historyPane?.handleClick(target)) return;
  const actionButton = target.closest<HTMLElement>('[data-mg-act]');
  if (actionButton) { act(actionButton.dataset.mgAct as StatusAction); return; }
  if (target.closest('[data-mg-move]')) { void startMove(); return; }
  const openButton = target.closest<HTMLElement>('[data-mg-open]');
  if (openButton) { toggleOpen(openButton.dataset.mgOpen ?? ''); return; }
  const groupHead = target.closest<HTMLElement>('[data-mg-group]');
  if (groupHead) {
    const key = groupHead.dataset.mgGroup ?? '';
    if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
    dirty = true;
    draw();
    return;
  }
  const more = target.closest<HTMLElement>('[data-mg-more]');
  if (more) {
    if (more.dataset.mgMore === 'other') otherLimit += LIST_STEP; else topLimit += LIST_STEP;
    dirty = true;
    draw();
    return;
  }
  const go = target.closest<HTMLElement>('[data-mg-go]');
  if (go) { hooks?.openSession(go.dataset.mgGo ?? ''); return; }
  if (target.closest('[data-mg-fold]')) {
    // draw() applies the open state so that rows are built only while open.
    event.preventDefault();
    otherOpen = !otherOpen;
    if (!otherOpen) otherLimit = LIST_STEP;
    dirty = true;
    draw();
    return;
  }
  const tab = target.closest<HTMLElement>('[data-mg-tab]');
  if (tab) {
    const id = TABS.find(item => item.id === tab.dataset.mgTab)?.id;
    if (id && id !== activeTab) {
      activeTab = id;
      if (id === 'history') historyPane?.show(); else historyPane?.hide();
      if (id === 'memory') archivePane?.show(); else archivePane?.hide();
      if (id === 'work') reloadVisibleCheckups();
      lastBarKey = '';
      dirty = true;
      draw();
      // Runs and undos started from other tabs change the moved list.
      if (id === 'work' && phase === 'live') readRecent(gen);
    }
  }
}

/** Delegate checkbox changes to the root without wrapping labels. Update elements in place. */
function onChange(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || !session) return;
  if (target.dataset.mgPick !== undefined) {
    setRowPicked(target.dataset.mgPick, target.checked);
  } else if (target.dataset.mgThread !== undefined) {
    const rowId = target.closest<HTMLElement>('[data-mg-panel]')?.dataset.mgPanel;
    if (!rowId) return;
    pickThread(rowId, Number(target.dataset.mgThread), target.checked);
  } else return;
  syncRows();
  lastBarKey = '';
  drawBar();
}

/** Called every settings render. Start once when visible and render only changes while running. */
export function renderMigrate(root: HTMLElement): void {
  ensureShell(root);
  if (!session) {
    if (pageActive()) begin();
    return;
  }
  draw();
}

/** Wire three exit cancellation hooks, context menus and click delegation once. disposeMigrate removes all of them. */
export function wireMigrate(root: HTMLElement, settingsHooks: MigrateSettingsHooks): void {
  if (wired) return;
  wired = true;
  hooks = settingsHooks;
  ensureShell(root);
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  bindThreads({
    ask,
    scanId: () => scanId,
    epoch: () => gen,
    selectable: rowId => { const row = rowsById.get(rowId); return !!row && selectable(row); },
    changed: () => { dirty = true; draw(); },
  });
  const leaveIfHidden = (): void => { if (!pageActive()) retire(); };
  const copy = copyPlain;
  bindCheckup({ ask: request => ask(request as MigrateRequest), scanId: () => scanId, epoch: () => gen, copy, openSkills: () => hooks?.openSkills() });
  // One registration handles right-click, More, Shift+F10 and mobile long press. Keep the synchronous provider lightweight by reading attributes only.
  const selector = ['.mg-row', '.mg-group-head', '.mg-conv', '.mg-qrow[data-mg-session]', '.mg-moved-row', '.mg-hist-row', '.mg-att', ...ARCHIVE_ROW_SELECTOR.split(', ')].map(part => `#${root.id} ${part}`).join(', ');
  unsubs = [
    settingsHooks.onClose(() => retire()),
    settingsHooks.onShown(leaveIfHidden),
    settingsHooks.onVisibility(leaveIfHidden),
    registerContextMenu({
      selector,
      longPress: true,
      build: element => {
        if (!(element instanceof HTMLElement) || !root.contains(element)) return null;
        if (element.classList.contains('mg-att')) return checkupMenu(element);
        if (element.classList.contains('mg-ar-row') || element.classList.contains('mg-ar-conv')) return archivePane?.menu(element) ?? null;
        if (element.classList.contains('mg-conv')) {
          const title = element.dataset.mgTitle;
          return title ? [[{ label: t('migrate.menu.copyTitle'), icon: 'copy', run: () => copy(title) }]] : null;
        }
        const sessionId = element.dataset.mgSession;
        if (sessionId) return [[{ label: t('migrate.menu.go'), run: () => hooks?.openSession(sessionId) }]];
        const runId = element.dataset.mgHist;
        if (runId) {
          const items = [{ label: t('migrate.menu.view'), run: () => historyPane?.openRun(runId) }];
          if (element.dataset.mgHistUndoable) items.push({ label: t('migrate.menu.undo'), run: () => historyPane?.openRunUndo(runId) });
          return [items];
        }
        const path = element.dataset.mgGroup !== undefined ? groups.get(element.dataset.mgGroup)?.root : rowsById.get(element.dataset.mgRow ?? '')?.folder;
        if (!path) return null;
        return [[{ label: t('migrate.menu.copyPath'), icon: 'copy', run: () => copy(path) }]];
      },
    }),
  ];
  unsubs.push(() => { root.removeEventListener('click', onClick); root.removeEventListener('change', onChange); bindThreads(null); bindCheckup(null); });
}

/** Remove all handlers and end scanning. */
export function disposeMigrate(): void {
  retire();
  for (const off of unsubs) off();
  unsubs = [];
  hooks = null;
  if (host) closeContextMenuIn(host);
  wired = false;
}
