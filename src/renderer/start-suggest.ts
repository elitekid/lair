/**
 * Additional project suggestions on the final selection screen of initial setup.
 * Merge engine history directories from the folder step and Antigravity cache paths supplied by start-work.ts via setSuggestions.
 * Manage checkbox rows, selections and trusted project registration in one migrate-suggest-add call. The board calls this module. Avoid importing start-work or start-board.
 */
import { t as commonText } from '../shared/i18n/common.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as migrateText } from '../shared/i18n/migrate.js';
import { t as startText } from '../shared/i18n/start.js';
import { MIGRATE_SUGGEST_ADD_MAX, type MigrateSuggestAddRow } from '../shared/requests/migrate.js';
import { closeContextMenuIfDetached, registerContextMenu } from './context-menu.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { app, scheduleRender } from './state.js';
import { formatRelativeTime, node } from './util.js';

/** Input row with lastAt for work entries only, absent for cached folders. */
export interface SuggestInput { folder: string; name: string; lastAt?: string | undefined }

const MAX_ROWS = MIGRATE_SUGGEST_ADD_MAX;

let candidates: SuggestInput[] = [];
/** Explicit selections by normalized path. All others remain unchecked. */
const chosen = new Set<string>();
/** Localize unsuccessful results at render time. Null if no result rows. */
const rowErrors = new Map<string, MigrateSuggestAddRow | null>();
/** Language changes reload the selection screen. Keep suggestions and selections in window session storage alongside lair.startBoard. */
const STORE_KEY = 'lair.startSuggest';

function persist(): void {
  try {
    if (candidates.length) window.sessionStorage.setItem(STORE_KEY, JSON.stringify({ candidates, chosen: [...chosen] }));
    else window.sessionStorage.removeItem(STORE_KEY);
  } catch { /* Without storage the section simply disappears on reload. */ }
}

/** Restore once on initial module load after window reload. */
function restore(): void {
  try {
    const raw = window.sessionStorage.getItem(STORE_KEY);
    if (!raw) return;
    // Ignore legacy overrides since manual and automatic selections cannot be distinguished. Leave unchecked.
    const saved = JSON.parse(raw) as { candidates?: unknown; chosen?: unknown };
    if (!Array.isArray(saved.candidates)) return;
    candidates = saved.candidates.filter((item): item is SuggestInput => typeof item?.folder === 'string' && typeof item?.name === 'string'
      && (item.lastAt === undefined || typeof item.lastAt === 'string')).slice(0, MIGRATE_SUGGEST_ADD_MAX);
    if (Array.isArray(saved.chosen)) {
      for (const key of saved.chosen) if (typeof key === 'string') chosen.add(key);
    }
  } catch { /* Ignore malformed data. */ }
}
restore();

const baseName = (path: string): string => path.split(/[\\/]+/).filter(Boolean).pop() ?? path;

/**
 * Normalize paths locally to exclude registered projects and working directories since path-compare requires Node.
 * Normalize separators and ignore case only for Windows drive and UNC paths. On macOS and Linux preserve case and backslashes, trimming only trailing separators.
 * Backend ensureProject handles final deduplication. Count already as success.
 */
function norm(path: string): string {
  if (/^([a-z]:|\\\\|\/\/)/i.test(path)) {
    const slashed = path.replace(/\\/g, '/');
    return (slashed.replace(/\/+$/, '') || slashed).toLowerCase();
  }
  return path.replace(/\/+$/, '') || path;
}

const stampOf = (input: SuggestInput): number => {
  const ms = input.lastAt ? Date.parse(input.lastAt) : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};

/** Merge visible recent scan entries and cached folders by unique path, newest first up to ten. Reset selections. */
export function setSuggestions(rows: readonly SuggestInput[], folders: readonly string[]): void {
  const byKey = new Map<string, SuggestInput>();
  for (const row of rows) if (!byKey.has(norm(row.folder))) byKey.set(norm(row.folder), row);
  for (const folder of folders) if (!byKey.has(norm(folder))) byKey.set(norm(folder), { folder, name: baseName(folder) });
  candidates = [...byKey.values()].sort((a, b) => stampOf(b) - stampOf(a)).slice(0, MAX_ROWS);
  chosen.clear();
  rowErrors.clear();
  persist();
}

/** Clear on board exit or new scan and unregister row menus. */
export function clearSuggestions(): void {
  candidates = [];
  chosen.clear();
  rowErrors.clear();
  unwireMenu();
  persist();
}

interface Entry { item: SuggestInput; key: string; on: boolean }

/** Exclude working directories and existing project paths. Start with all visible rows unchecked. */
function entries(): Entry[] {
  const snapshot = app.snapshot;
  if (!candidates.length || !snapshot) return [];
  const skip = new Set<string>(snapshot.projects.map(project => norm(project.path)));
  if (snapshot.workspace.path) skip.add(norm(snapshot.workspace.path));
  return candidates.filter(item => !skip.has(norm(item.folder))).map(item => {
    const key = norm(item.folder);
    return { item, key, on: chosen.has(key) };
  });
}

/** Signature component for the board render key. Empty without visible rows. */
export function suggestKey(): string {
  const list = entries();
  return list.length ? [uiLanguage(), list.map(entry => `${entry.key}:${entry.on ? 1 : 0}:${rowErrors.has(entry.key) ? 'x' : ''}`).join(',')].join('|') : '';
}

function toggle(key: string): void {
  const entry = entries().find(item => item.key === key);
  if (!entry) return;
  if (entry.on) chosen.delete(key); else chosen.add(key);
  // Clear previous row errors on reselection.
  rowErrors.delete(key);
  persist();
  scheduleRender();
}

/**
 * Send selected directories in one migrate-suggest-add request. Backend validates suggestions before trusted registration.
 * Remove added and already as successes. Return false on any refused or failed entry or request failure to prevent completion.
 * Show each failure reason below its row.
 */
export async function addPickedProjects(): Promise<boolean> {
  rowErrors.clear();
  const picked = entries().filter(entry => entry.on);
  if (!picked.length) return true;
  let rows: MigrateSuggestAddRow[];
  try {
    const answer = await window.lair.request({ kind: 'migrate-suggest-add', folders: picked.map(entry => entry.item.folder) }) as unknown;
    if (!Array.isArray(answer)) return false;
    rows = answer as MigrateSuggestAddRow[];
  } catch {
    return false;
  }
  let failed = false;
  for (const entry of picked) {
    const row = rows.find(item => item.path === entry.item.folder);
    if (row && (row.outcome === 'added' || row.outcome === 'already')) {
      candidates = candidates.filter(item => item !== entry.item);
      continue;
    }
    failed = true;
    rowErrors.set(entry.key, row ?? null);
  }
  persist();
  scheduleRender();
  return !failed;
}

// User interface

function copyPath(path: string): void {
  void window.lair.copyText(path).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

let unregisterMenu: (() => void) | null = null;

/** Register a synchronous row menu once on first render for right-click, overflow, Shift+F10 and long press. clearSuggestions unregisters it. */
function wireMenu(): void {
  if (unregisterMenu) return;
  unregisterMenu = registerContextMenu({
    selector: '.sb-suggest-row',
    longPress: true,
    build: element => {
      if (!(element instanceof HTMLButtonElement) || element.disabled) return null;
      const folder = element.dataset.suggestFolder ?? '';
      const entry = entries().find(item => item.item.folder === folder);
      if (!entry) return null;
      return [[
        { label: entry.on ? startText('start.suggest.unpick') : startText('start.suggest.pick'), run: () => toggle(entry.key) },
        { label: migrateText('migrate.menu.copyPath'), icon: 'copy', run: () => copyPath(entry.item.folder) },
      ]];
    },
  });
}

function unwireMenu(): void {
  const off = unregisterMenu;
  unregisterMenu = null;
  off?.();
}

/** Close the menu after board redraw if its row target disappeared. */
export function closeSuggestMenu(): void {
  closeContextMenuIfDetached('.sb-suggest-row');
}

function rowButton(entry: Entry, disabled: boolean): HTMLButtonElement {
  const button = node('button', 'sb-suggest-row');
  button.type = 'button';
  button.disabled = disabled;
  button.setAttribute('role', 'checkbox');
  button.setAttribute('aria-checked', String(entry.on));
  button.dataset.role = `suggest-row:${entry.key}`;
  button.dataset.suggestFolder = entry.item.folder;
  button.title = entry.item.folder;
  const meta = node('span', 'sb-suggest-meta');
  meta.append(node('span', 'sb-suggest-path', entry.item.folder));
  if (entry.item.lastAt) meta.append(node('span', 'sb-suggest-time', formatRelativeTime(entry.item.lastAt)));
  const check = node('span', 'sb-suggest-check');
  check.setAttribute('aria-hidden', 'true');
  // CSS displays the mark only when aria-checked. Use an icon to follow theme and icon set.
  check.innerHTML = icon('check', 12);
  button.append(check, node('span', 'sb-suggest-name', entry.item.name), meta);
  button.addEventListener('click', () => toggle(entry.key));
  return button;
}

/**
 * Suggestion section and selected count. Return null and append nothing without visible rows.
 * remote indicates a window connected to Lair on another computer. Adjust guidance since discovery and addition run there.
 * fold starts collapsed. The board passes expansion state on redraw. Keep selected count visible when collapsed.
 */
export function suggestSection(disabled: boolean, remote: boolean, fold: { open: boolean; toggled(open: boolean): void }): { box: HTMLElement; picked: number } | null {
  const list = entries();
  if (!list.length) return null;
  wireMenu();
  const picked = list.filter(entry => entry.on).length;
  const details = node('details', 'sv-more sv-more-inline sb-suggest-fold');
  details.open = fold.open;
  details.addEventListener('toggle', () => { fold.toggled(details.open); });
  const summary = node('summary');
  summary.dataset.role = 'suggest-fold';
  summary.append(node('span', 'sb-suggest-title lair-wrap', startText('start.suggest.title')),
    node('span', 'sb-suggest-count', startText('start.suggest.foldCount', { total: String(list.length), picked: String(picked) })));
  const box = node('div', 'sv-more-body sb-suggest');
  details.append(summary, box);
  box.append(node('p', 'sb-suggest-note lair-wrap', startText('start.suggest.desc')));
  box.append(node('p', 'sb-suggest-note lair-wrap', startText('start.board.trustMeaning')));
  for (const entry of list) {
    box.append(rowButton(entry, disabled));
    const failed = rowErrors.get(entry.key);
    const reason = rowErrors.has(entry.key) ? (failed ? wireLocal(failed.reasonI18n, failed.reason ?? '') : '') || startText('start.suggest.fail') : '';
    if (reason) {
      const error = node('p', 'sb-suggest-error lair-wrap', reason);
      error.setAttribute('role', 'alert');
      box.append(error);
    }
  }
  box.append(node('p', 'sb-suggest-note lair-wrap', remote ? startText('start.suggest.privacyRemote') : startText('start.suggest.privacy')));
  return { box: details, picked };
}
