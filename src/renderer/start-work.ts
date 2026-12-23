/**
 * Previous terminal work list in the folder step of initial setup.
 * Manage timers, generations, rows and selection for discovery (migrate-scan-*), resuming work (migrate-first-work) and migration reads (migrate-run-read).
 * The board calls this module. Never call start-board, start-view, composer or migrate-view here.
 */
import type { EngineImportEngine } from '../shared/engine-import.js';
import type { MigrateItemView, MigrateRunView, MigrateFirstWorkResult, WorkScanRow, WorkScanView } from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { t as migrateText } from '../shared/i18n/migrate.js';
import { t as startText } from '../shared/i18n/start.js';
import { closeContextMenuIfDetached, registerContextMenu } from './context-menu.js';
import { failText, needText } from './migrate-run-view.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { clearSuggestions, setSuggestions } from './start-suggest.js';
import { focusedPane, openSession, scheduleRender } from './state.js';
import { formatRelativeTime, node } from './util.js';

// Match follow() intervals in migrate-view.ts without importing it.
const FULL_PAGE_DELAY_MS = 50;
const RUNNING_INTERVAL_MS = 500;
const PAUSED_INTERVAL_MS = 5000;
/** For done or cancelled scans, all rows arrived. Read occasionally to prevent expiry. */
const IDLE_EXPIRY_GUARD_MS = 60_000;
const RUN_READ_MS = 300;
const RUN_LIMIT_MS = 5 * 60_000;
const FIRST_ROWS = 5;
const MORE_ROWS = 25;

const request = (body: unknown): Promise<unknown> => window.lair.request(body as Parameters<typeof window.lair.request>[0]) as unknown as Promise<unknown>;

// ---- Discovery ----

let started = false;
let scanGen = 0;
let scanId = '';
let scanOffset = 0;
let scanTimer: ReturnType<typeof setTimeout> | null = null;
let shown = FIRST_ROWS;
let pickedId = '';
let lastKey = '';
const rows = new Map<string, WorkScanRow>();
/** Engines verified as installed. */
const confirmed = new Set<EngineImportEngine>();
const stamps = new Map<string, number>();
let sortedIds: string[] = [];
let visible: WorkScanRow[] = [];
/** Project suggestion paths from the received view's suggestFolders. Pass to start-suggest on normal folder step completion. */
let guideFolders: string[] = [];

const fmt = (n: number): string => n.toLocaleString(uiLocale());

function clearScanTimer(): void {
  if (scanTimer !== null) { clearTimeout(scanTimer); scanTimer = null; }
}

const stampOf = (id: string): number => stamps.get(id) ?? Number.NEGATIVE_INFINITY;

/** Sort by recency and determine visible rows only on receiving rows or changes to the verified set. */
function reorder(): void {
  sortedIds = [...rows.keys()].sort((a, b) => stampOf(b) - stampOf(a));
  visible = sortedIds.map(id => rows.get(id)!)
    .filter(row => !row.other && !row.broad && row.engines.some(e => confirmed.has(e.engine)));
  if (pickedId && !visible.some(row => row.id === pickedId)) pickedId = '';
}

function clearRows(): void {
  rows.clear();
  confirmed.clear();
  stamps.clear();
  sortedIds = [];
  visible = [];
  guideFolders = [];
  shown = FIRST_ROWS;
  pickedId = '';
}

function signature(): string {
  const parts = visible.slice(0, shown).map(row => `${row.id}:${row.name}:${row.lastAt ?? ''}:${row.engines.map(entry => `${entry.engine}${entry.count}${entry.approx ? '~' : ''}`).join('+')}:${row.branch ?? ''}`);
  return [uiLanguage(), visible.length, parts.join(','), shown, pickedId, runKey()].join('|');
}

/** Visible row signature included as one field in the board redraw key. */
export function workKey(): string {
  lastKey = signature();
  return lastKey;
}

function notifyIfChanged(): void {
  if (signature() !== lastKey) scheduleRender();
}

function scheduleScan(delay: number): void {
  clearScanTimer();
  const mine = scanGen;
  scanTimer = setTimeout(() => { scanTimer = null; void pollScan(mine); }, delay);
}

function followScan(view: WorkScanView): void {
  if (view.more) scheduleScan(FULL_PAGE_DELAY_MS);
  else if (view.state === 'running') scheduleScan(RUNNING_INTERVAL_MS);
  else if (view.state === 'paused') scheduleScan(PAUSED_INTERVAL_MS);
  else scheduleScan(IDLE_EXPIRY_GUARD_MS);
}

/** On start or read failure, rejection or gone, stop silently and clear rows. Never restart on the same board. */
function quitScan(cancel: boolean): void {
  clearScanTimer();
  scanGen++;
  const id = scanId;
  scanId = '';
  scanOffset = 0;
  if (cancel && id) void request({ kind: 'migrate-scan-cancel', id }).catch(() => undefined);
  clearRows();
  notifyIfChanged();
}

/** Populate verified installed engines. Return true on changes. */
function fillConfirmed(view: WorkScanView): boolean {
  const next = new Set<EngineImportEngine>();
  for (const status of view.engineStates) if (status.probed && status.installed) next.add(status.engine);
  const changed = next.size !== confirmed.size || [...next].some(engine => !confirmed.has(engine));
  if (changed) {
    confirmed.clear();
    for (const engine of next) confirmed.add(engine);
  }
  return changed;
}

function absorb(view: WorkScanView): void {
  const changed = fillConfirmed(view);
  if (view.suggestFolders?.length) guideFolders = [...view.suggestFolders];
  for (const row of view.rows) {
    rows.set(row.id, row);
    const ms = row.lastAt ? Date.parse(row.lastAt) : Number.NaN;
    stamps.set(row.id, Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY);
  }
  scanOffset = view.nextOffset;
  if (view.rows.length || changed) reorder();
}

async function pollScan(mine: number): Promise<void> {
  if (mine !== scanGen || !scanId) return;
  try {
    const view = await request({ kind: 'migrate-scan-read', id: scanId, offset: scanOffset }) as WorkScanView;
    if (mine !== scanGen) return;
    if (view.state === 'gone') { quitScan(false); return; }
    absorb(view);
    notifyIfChanged();
    followScan(view);
  } catch {
    if (mine === scanGen) quitScan(true);
  }
}

async function beginScan(): Promise<void> {
  const mine = ++scanGen;
  // Clear previous suggestions on new scans so failed or empty scans leave none behind.
  clearSuggestions();
  try {
    const view = await request({ kind: 'migrate-scan-start' }) as WorkScanView;
    if (mine !== scanGen) {
      // If stopped before the start response arrived, close the newly opened scan immediately.
      if (view?.id) void request({ kind: 'migrate-scan-cancel', id: view.id }).catch(() => undefined);
      return;
    }
    if (!view?.id || view.state === 'gone') { quitScan(false); return; }
    scanId = view.id;
    scanOffset = 0;
    fillConfirmed(view);
    if (view.suggestFolders?.length) guideFolders = [...view.suggestFolders];
    scheduleScan(FULL_PAGE_DELAY_MS);
  } catch {
    if (mine === scanGen) quitScan(false);
  }
}

/** Start or stop discovery according to wanted. Never restart after failure on the same board. */
export function syncWorkScan(wanted: boolean, folderFinished: boolean): void {
  if (!wanted) { stopWorkScan(folderFinished); return; }
  if (started) return;
  started = true;
  void beginScan();
}

/**
 * Stop timers, discard late replies, request cancellation and clear rows, selection and expansion. Preserve run state.
 * Only folderFinished passes seen rows and suggested folders to final recommendations. Other stops such as returning to accounts leave suggestions uncommitted.
 */
export function stopWorkScan(folderFinished = false): void {
  if (!started && !scanId && !rows.size && !pickedId) return;
  started = false;
  endScan(folderFinished);
}

/** Like stopWorkScan but retain the started flag to prevent restarting on this board. Commit suggestions only with commit true. */
function endScan(commit: boolean): void {
  clearScanTimer();
  scanGen++;
  const id = scanId;
  scanId = '';
  scanOffset = 0;
  if (id) void request({ kind: 'migrate-scan-cancel', id }).catch(() => undefined);
  const had = rows.size > 0;
  // Pass seen rows and suggested folders to final recommendations only on folder completion or starting resumed work.
  if (commit && (visible.length || guideFolders.length)) setSuggestions(visible.map(row => ({ folder: row.folder, name: row.name, lastAt: row.lastAt })), guideFolders);
  clearRows();
  if (had) notifyIfChanged();
}

// ---- Selection ----

export function pickedWork(): { id: string; folder: string; name: string } | null {
  const row = pickedId ? rows.get(pickedId) : undefined;
  return row ? { id: row.id, folder: row.folder, name: row.name } : null;
}

export function clearPick(): void {
  pickedId = '';
}

function pickRow(id: string): void {
  if (!rows.has(id)) return;
  pickedId = id;
  scheduleRender();
}

// ---- Migration run ----

interface WorkRun {
  phase: 'running' | 'ok' | 'failed';
  name: string;
  title?: string;
  sessionId?: string;
  reason?: string;
  /** Run still active on board closure and handed off for opening on completion. */
  handOff: boolean;
  /** Conversation visible in that pane at handoff for detecting subsequent user navigation. */
  pane?: string | undefined;
}

let run: WorkRun | null = null;
let runGen = 0;
let runTimer: ReturnType<typeof setTimeout> | null = null;
let runId = '';
/** Retain run ID separately after endRun for window reloads. Clear on dropWorkRun or a new run. */
let memoId = '';
let runOffset = 0;
let runItems: MigrateItemView[] = [];
let runDeadline = 0;

const runKey = (): string => (run ? `${run.phase}:${run.name}:${run.title ?? ''}:${run.sessionId ?? ''}:${run.reason ?? ''}` : '');

function clearRunTimer(): void {
  if (runTimer !== null) { clearTimeout(runTimer); runTimer = null; }
}

const reasonOf = (item: MigrateItemView): string | undefined => {
  if (item.outcome === 'needs_action') return needText(item);
  if (item.outcome === 'failed') return failText(item);
  return undefined;
};

/** The first conversation item with an ID and imported or already status determines success. Otherwise report failure and reason. */
function judge(items: MigrateItemView[], name: string): WorkRun {
  const threads = items.filter(item => item.kind === 'thread');
  const good = threads.find(item => item.sessionId && (item.outcome === 'imported' || item.outcome === 'already'));
  if (good?.sessionId) return { phase: 'ok', name, sessionId: good.sessionId, ...(good.title ? { title: good.title } : {}), handOff: false };
  const reason = threads.map(reasonOf).find(Boolean) ?? items.filter(item => item.kind === 'project').map(reasonOf).find(Boolean);
  return { phase: 'failed', name, ...(reason ? { reason } : {}), handOff: false };
}

/** Message shared by failure rows and notifications on close. */
function failMessage(from: WorkRun): string {
  return [startText('start.work.lineFail'), from.reason ?? '', startText('start.work.lineFailHint')].filter(Boolean).join(' ');
}

/** Reload continuation marker. Null without a run ID or when handoff completion cleared run. */
export function workRunMemo(): { id: string; name: string } | null {
  return run && memoId ? { id: memoId, name: run.name } : null;
}

/** Resume reads from offset zero after window reload. Evaluate completed runs on the first read. Leave discovery unchanged. */
export function resumeWorkRun(memo: { id: string; name: string }): void {
  clearRunTimer();
  const mine = ++runGen;
  runId = memo.id;
  memoId = memo.id;
  runItems = [];
  runOffset = 0;
  run = { phase: 'running', name: memo.name, handOff: false };
  runDeadline = Date.now() + RUN_LIMIT_MS;
  scheduleRun(mine);
}

function endRun(result: WorkRun, mine: number): void {
  if (mine !== runGen) return;
  clearRunTimer();
  runGen++;
  runId = '';
  const handed = run?.handOff === true;
  const pane = run?.pane;
  if (!handed) {
    run = result;
    scheduleRender();
    return;
  }
  run = null;
  if (result.phase === 'ok' && result.sessionId) {
    if (focusedPane().sessionId === pane) { openSession(result.sessionId, undefined, 'automatic'); scheduleRender(); }
  } else if (result.phase === 'failed') {
    toast(failMessage(result));
  }
}

async function readRunPages(from: number, mine: number): Promise<{ view: MigrateRunView; items: MigrateItemView[] } | null> {
  let offset = from;
  const items: MigrateItemView[] = [];
  for (;;) {
    const view = await request({ kind: 'migrate-run-read', runId, offset }) as MigrateRunView;
    if (mine !== runGen) return null;
    items.push(...view.items);
    offset = view.nextOffset;
    if (!view.more || view.gone) return { view, items };
  }
}

async function pollRun(mine: number): Promise<void> {
  if (mine !== runGen || !run) return;
  const name = run.name;
  if (Date.now() > runDeadline) { endRun({ phase: 'failed', name, handOff: false }, mine); return; }
  try {
    const page = await readRunPages(runOffset, mine);
    if (!page) return;
    if (page.view.gone) { endRun({ phase: 'failed', name, handOff: false }, mine); return; }
    runItems.push(...page.items);
    runOffset = page.view.nextOffset;
    if (page.view.state === 'running') { scheduleRun(mine); return; }
    // Incremental reads use offsets only. Reread once from the beginning after completion to evaluate final results.
    const full = await readRunPages(0, mine);
    if (!full) return;
    endRun(judge(full.items, name), mine);
  } catch {
    endRun({ phase: 'failed', name, handOff: false }, mine);
  }
}

function scheduleRun(mine: number): void {
  clearRunTimer();
  runTimer = setTimeout(() => { runTimer = null; void pollRun(mine); }, RUN_READ_MS);
}

/**
 * Resume uses one migrate-first-work request for the backend to trust the selected folder and start migration, then follows progress.
 * Throw request exceptions and pre-trust refusals so the board shows errors and retains selection. Create run state only after request success.
 * If only startup fails after trust (refused plus trusted), finish as a failed run without a reason.
 */
export async function startPickedWork(): Promise<void> {
  const pick = pickedWork();
  const scan = scanId;
  if (!pick || !scan) throw new Error(startText('start.work.refused'));
  const name = pick.name;
  // Set up the run before sending so closing the board while waiting hands it off and dropWorkRun skips it. Hide the row in the folder step.
  clearRunTimer();
  const mine = ++runGen;
  runId = '';
  memoId = '';
  runItems = [];
  runOffset = 0;
  const own: WorkRun = { phase: 'running', name, handOff: false };
  run = own;
  /** On failure after handoff, notify and clear without throwing. Otherwise clear and throw. Ignore generation changes after departure. */
  const abort = (error: Error): void => {
    if (mine !== runGen) return;
    run = null;
    if (own.handOff) { toast(failMessage(own)); return; }
    throw error;
  };
  let result: MigrateFirstWorkResult;
  try {
    result = await request({ kind: 'migrate-first-work', id: scan, rowId: pick.id }) as MigrateFirstWorkResult;
  } catch (error) {
    abort(error instanceof Error ? error : new Error(startText('start.work.refused')));
    return;
  }
  if (mine !== runGen) return;
  if ('refused' in result && !result.trusted) { abort(new Error(startText('start.work.refused'))); return; }
  if ('refused' in result) { endRun({ phase: 'failed', name, handOff: false }, mine); return; }
  runId = result.run.id;
  memoId = result.run.id;
  runItems = [...result.run.items];
  runOffset = result.run.nextOffset;
  runDeadline = Date.now() + RUN_LIMIT_MS;
  endScan(true);
  if (result.run.state !== 'running' && !result.run.more) {
    endRun(judge(runItems, name), mine);
    return;
  }
  scheduleRun(mine);
}

/** Whether closing the board opens the imported conversation here for a successful or still active run. */
export function workWillOpen(): boolean {
  return run?.phase === 'running' || (run?.phase === 'ok' && Boolean(run.sessionId));
}

/** On board closure open completed conversations or hand off active runs for opening on completion. */
export function handOffWork(): void {
  if (!run) return;
  if (run.phase === 'ok' && run.sessionId) {
    const id = run.sessionId;
    run = null;
    openSession(id, undefined, 'human');
    scheduleRender();
    return;
  }
  if (run.phase === 'running') {
    run.handOff = true;
    run.pane = focusedPane().sessionId;
    return;
  }
  if (run.phase === 'failed') toast(failMessage(run));
  run = null;
}

/** Stop reads and clear state only for runs without handoff. */
export function dropWorkRun(): void {
  if (run?.handOff) return;
  clearRunTimer();
  runGen++;
  runId = '';
  memoId = '';
  runItems = [];
  run = null;
}

/** On board exit stop discovery and reads for runs without handoff. dropWorkRun leaves handed-off runs alone. */
export function leaveWork(): void {
  stopWorkScan();
  dropWorkRun();
}

/** Entry for the folder step's completed list or null without run state. */
export function workLine(): HTMLElement | null {
  if (!run) return null;
  if (run.phase === 'running') return node('p', 'sb-work-line lair-wrap', startText('start.work.lineRunning', { name: run.name }));
  if (run.phase === 'ok') {
    return node('p', 'sb-work-line lair-wrap', run.title ? startText('start.work.lineOk', { title: run.title }) : startText('start.work.lineOkNoTitle', { name: run.name }));
  }
  return node('p', 'sb-work-line is-fail lair-wrap', failMessage(run));
}

// ---- View ----

function chip(engine: EngineImportEngine, count: number, approx: boolean): HTMLElement {
  const label = ENGINE_LABELS[engine];
  const el = node('span', 'sb-work-chip', approx ? migrateText('migrate.chip.approx', { engine: label, n: fmt(count) }) : migrateText('migrate.chip.exact', { engine: label, n: fmt(count) }));
  el.dataset.engine = engine;
  return el;
}

function rowButton(row: WorkScanRow, disabled: boolean): HTMLButtonElement {
  const button = node('button', 'sb-work-row');
  button.type = 'button';
  button.disabled = disabled;
  button.dataset.role = `work-row:${row.id}`;
  button.dataset.workRow = row.id;
  button.title = row.folder;
  const name = node('span', 'sb-work-name', row.name);
  const go = node('span', 'sb-work-go', startText('start.work.go'));
  go.insertAdjacentHTML('beforeend', icon('arrow-right', 12));
  const meta = node('span', 'sb-work-meta');
  if (row.lastAt) meta.append(node('span', 'sb-work-time', formatRelativeTime(row.lastAt)));
  for (const entry of row.engines) meta.append(chip(entry.engine, entry.count, entry.approx));
  if (row.branch) meta.append(node('span', 'sb-work-branch', row.branch));
  button.append(name, go, meta);
  button.addEventListener('click', () => pickRow(row.id));
  return button;
}

let menuWired = false;

function copyPath(path: string): void {
  void window.lair.copyText(path).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

/** Share a synchronous menu provider for right-click, More, Shift+F10 and long press. Register once for the app lifetime without teardown. */
function wireMenu(): void {
  if (menuWired) return;
  menuWired = true;
  registerContextMenu({
    selector: '.sb-work-row',
    longPress: true,
    build: element => {
      if (!(element instanceof HTMLButtonElement) || element.disabled) return null;
      const row = rows.get(element.dataset.workRow ?? '');
      if (!row) return null;
      return [[
        { label: startText('start.work.go'), run: () => pickRow(row.id) },
        { label: migrateText('migrate.menu.copyPath'), icon: 'copy', run: () => copyPath(row.folder) },
      ]];
    },
  });
}

/** Close a row menu if its target disappeared after board redraw. */
export function closeWorkMenu(): void {
  closeContextMenuIfDetached('.sb-work-row');
}

/** Return null without visible rows so no list section is added. */
export function workSection(disabled: boolean): HTMLElement | null {
  if (!visible.length) return null;
  wireMenu();
  const box = node('div', 'sb-work');
  box.append(node('h3', 'sb-work-title', startText('start.work.title', { n: fmt(visible.length) })));
  for (const row of visible.slice(0, shown)) box.append(rowButton(row, disabled));
  const left = visible.length - shown;
  if (left > 0) {
    const more = node('button', 'sb-linkbtn sb-work-more', startText('start.work.more', { n: fmt(Math.min(MORE_ROWS, left)) }));
    more.type = 'button';
    more.dataset.role = 'work-more';
    more.disabled = disabled;
    more.addEventListener('click', () => { shown += MORE_ROWS; scheduleRender(); });
    box.append(more);
  }
  box.append(node('p', 'sb-work-note lair-wrap', startText('start.work.note')));
  box.append(node('p', 'sb-work-note lair-wrap', startText('start.work.privacy')));
  box.append(node('p', 'sb-work-orNew', startText('start.work.orNew')));
  return box;
}
