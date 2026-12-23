import type { ProjectFileEntry, ProjectReplacePreviewFile, ProjectSearchHit, ProjectTextView } from '../shared/contracts.js';
// Project files support lazy tree levels, Enter-only content searches, a single-file CodeMirror editor
// and a floating Quick Open search (Cmd+P). Files open in right viewer tabs with quick editing in Code view.
// Tree and search are project tools. The project workspace places the tree in the sidebar.
import type { CodeViewApi, EditorHandle, EditorOptions } from './code-view/api.js';
import { attachWorkspacePath, focusComposer, quoteToComposer } from './composer.js';
import type { MenuGroup } from './context-menu.js';
import { fileMenuGroups, onFileRowKey, type FileMenuAction, type FileMenuSpec } from './file-menu.js';
import { addLiveEditor, drafts } from './edit-drafts.js';
import { wireLocal, type WireText } from '../shared/i18n/wire.js';
import { createBusy, type Busy, type BusyStep } from './busy.js';
import { elementHooks } from './element-hooks.js';
import { KEYS } from './keys.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { fileIcon, icon } from './icon-render.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { beginToolTab, closeProjectTabsUnder, lockProjectTabs, openProjectFile, recheckProjectFiles, repaintPathMark, retargetProjectTabs, toolPanelCurrent, unsavedUnder } from './panels.js';
import { openProjectPanel, projectFolder, projectTabs, rememberTab } from './project-panel.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { openGit } from './git-panel.js';
import { insideFolder, projectOf } from './projects.js';
import { openLibraryTab, setPanelTreeOps } from './file-tree-bridge.js';
import type { TerminalFileHandler } from './terminal.js';
import { transferFolderMenuGroup } from './transfer-menu.js';
import { openChanges, refreshChangesNow } from './changes.js';
import { app, focusedPane, noFolderChatAt, paneFolder, scheduleRender } from './state.js';
import { favoriteSpec } from './file-favorite-cache.js';
import { endPaneGestures } from './pane-drag.js';
import { inputBlockReason, inputOpen, onInputOpenChange, } from './view-only.js';
import { basename, messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as gitText } from '../shared/i18n/git.js';
import { t } from '../shared/i18n/files.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { dirMarkOf, gitChip, markOf, paintGitMark, strongerDir, type GitDirMark, type GitMark, type GitShown } from './git-mark.js';

const writeOpen = () => inputOpen();

/** Git status includes receipt time at, project-relative file letters in files, descendant status in dirs (conflict > modified > new, none for deletions alone) and old paths in renamed. */
interface Marks { at: number; files: Map<string, GitMark>; dirs: Map<string, GitDirMark>; renamed: Map<string, string> }
/**
 * Remember expanded directories per physical folder for the app session, plus panel listings and Git status. Reload on panel open and expansion.
 * Sidebar and right trees share this authoritative state.
 * gen advances on refresh, save or project switch. pending holds the single status fetch and reads tracks per-folder expansion generations.
 */
type Listing = { entries: ProjectFileEntry[]; dropped: number; limited?: 'entries' | 'time' } | { error: string };
interface TreeMemory {
  expanded: Set<string>;
  /** Backend-designated broad roots skip prefetch and restore expansions serially with limits. Clear on resetTree. */
  broad?: true;
  children: Map<string, Listing>;
  /** Prefetched listings for compact package names. Neither record expansions nor use loadLevels. */
  pre: Map<string, Listing>;
  marks?: Marks;
  /** Cache ignore checks by project-relative path with trailing slash for directories. Clear only on resetTree. */
  ignored: Map<string, boolean>;
  /** Queued and active ignore paths, cache reset counter for rejecting stale replies and debounce timer. */
  ignoredAsk: Set<string>;
  ignoredBusy: Set<string>;
  ignoredGen: number;
  ignoredTimer?: ReturnType<typeof setTimeout>;
  gen: number;
  pending?: { gen: number; promise: Promise<boolean> };
  reads: Map<string, number>;
  /** Paths changed by file operations and their revision numbers. Discard listings started before those changes. */
  changed: Map<string, number>;
}
const MARKS_MS = 5000;
/** Backend path limit per ignore query. */
const IGNORE_BATCH = 200;
/** Maximum folders per compact package row. */
const CHAIN_MAX = 20;
/** Prefetch limits for child chains per directory, listing reads per expansion and parallel chains. */
const PREREAD_CHILDREN = 50;
const PREREAD_BUDGET = 200;
const PREREAD_PARALLEL = 8;
/** Maximum folders reread sequentially when restoring a broad tree. */
const BROAD_REREAD_MAX = 32;
/** Explain disabled search and Quick Open. For a folderless chat's neutral directory report no folder instead of broad scope. */
const broadOffText = (folder: string): string => noFolderChatAt(folder) ? commonText('common.noWorkFolderChat') : t('files.broad.searchOff');
const SOURCE_ROOTS = ['src/main/java', 'src/test/java', 'src/main/kotlin', 'src/test/kotlin', 'src/main/scala', 'src/test/scala'];
const PACKAGES_KEY = 'lair-next.tree-packages';
interface PanelState { folder: string; ticket: number; draw?: number; view: 'files' | 'search'; host?: TreeHost; search?: { query: string; caseSensitive: boolean; regex: boolean } }

/**
 * Shared tree host for the right files tab and project sidebar. One TreeMemory per folder.
 * list holds the mounted tree or null. current identifies the file to highlight.
 */
interface TreeHost {
  folder: string; alive: () => boolean; repaint: () => void; open: (path: string, opener: HTMLElement, pin?: boolean) => void;
  list: () => HTMLElement | null; current: () => string | undefined;
}
/** Row path and depth delimit folder ranges. chain lists compacted directories ending with the row directory. */
interface RowInfo { kind: 'dir' | 'file' | 'link' | 'note'; depth: number; entry?: ProjectFileEntry; chain: string[]; key: string; open: boolean }
const rowInfo = new WeakMap<HTMLElement, RowInfo>();
let readSeq = 0;
/** Create, rename and delete revision. Capture at read start and compare against path changes on response. */
let changeSeq = 0;
const touches = (key: string, base: string) => base === '' || key === base || key.startsWith(`${base}/`);
const changedSince = (tree: TreeMemory, path: string, born: number) => [...tree.changed].some(([base, seq]) => seq > born && touches(path, base));

/** Invalidate ongoing reads under and including changed paths and record the revision. */
function noteChanged(tree: TreeMemory, paths: string[]) {
  const seq = ++changeSeq;
  for (const base of paths) {
    tree.changed.set(base, seq);
    for (const key of [...tree.reads.keys()]) if (touches(key, base)) tree.reads.set(key, ++readSeq);
  }
  if (tree.changed.size > 200) for (const [base, old] of tree.changed) if (old < seq - 100) tree.changed.delete(base);
}

let current: PanelState | null = null;
/** Per-folder expansions for this app session. */
const trees = new Map<string, TreeMemory>();
/** Last displayed file per folder for sidebar highlighting. */
const lastFiles = new Map<string, { path: string; line?: number }>();
/** Empty state shows up to five recently opened files per folder this session, newest first. */
const recentFiles = new Map<string, { path: string; line?: number }[]>();
const RECENT_MAX = 5;
/** Last search per folder. */
interface SearchMemory {
  query: string; caseSensitive: boolean; regex: boolean; hits?: ProjectSearchHit[]; cut?: boolean; ms?: number;
  /** In-memory text and open state for inclusion, exclusion and replacement fields. */
  include: string; exclude: string; filtersOpen: boolean; replaceOpen: boolean; replacement: string;
}
const searches = new Map<string, SearchMemory>();
function searchMemory(folder: string): SearchMemory {
  let found = searches.get(folder);
  if (!found) { found = { query: '', caseSensitive: false, regex: false, include: '', exclude: '', filtersOpen: false, replaceOpen: false, replacement: '' }; searches.set(folder, found); }
  return found;
}
let codeView: Promise<CodeViewApi> | null = null;

const content = () => document.getElementById('file-preview-content')!;
const alive = (state: PanelState) => current === state && toolPanelCurrent(state.ticket);
const ltr = (text: string) => `‎${text}`;

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
}

function joinFolder(folder: string, rel: string): string {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${separator}${rel.split('/').join(separator)}`;
}

export function loadCodeView(): Promise<CodeViewApi> {
  // Reuse the module if loaded by the changes view.
  const loaded = (window as unknown as { LairCodeView?: CodeViewApi }).LairCodeView;
  if (loaded) return Promise.resolve(loaded);
  codeView ??= new Promise<CodeViewApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './code-view.js';
    script.onload = () => {
      const api = (window as unknown as { LairCodeView?: CodeViewApi }).LairCodeView;
      if (api) resolve(api); else reject(new Error(t('files.edit.loadFail')));
    };
    script.onerror = () => reject(new Error(t('files.edit.loadFail')));
    document.head.append(script);
  }).catch(reason => { codeView = null; throw reason; });
  return codeView;
}

function memory(folder: string): TreeMemory {
  let tree = trees.get(folder);
  if (!tree) { tree = { expanded: new Set(['']), children: new Map(), pre: new Map(), ignored: new Map(), ignoredAsk: new Set(), ignoredBusy: new Set(), ignoredGen: 0, gen: 0, reads: new Map(), changed: new Map() }; trees.set(folder, tree); }
  return tree;
}

/** Open tree or search tools while retaining file tabs. */
function begin(folder: string, opener: HTMLElement, view: 'files' | 'search', loading: string): PanelState {
  const ticket = beginToolTab(view, folder, opener, loading);
  current = { folder, ticket, view };
  return current;
}

/** Visible tree or search tool and folder for legacy workspace state. */
export function filesPanelMemo(): { folder: string; view: 'files' | 'search' } | null {
  if (!current || !alive(current)) return null;
  return { folder: current.folder, view: current.view };
}

/** Restore a legacy single files or search tab without moving focus. Reopen any previous file pinned at its line. */
export function restoreFilesPanel(folder: string, view: 'files' | 'search', file?: string, line?: number) {
  const opener = document.body;
  if (view === 'search') void openSearch(folder, opener, false);
  else if (file) openProjectFile(folder, file, opener, { line, pin: true, focus: false });
  else openLibraryTab('workspace', opener);
}

// File tree

/** Open the working folder tab in the unified file panel in place of the right project files tool. */
export async function openFiles(folder: string, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  rememberTab('files');
  openLibraryTab('workspace', opener, folder);
}

/** Click an empty-state row to open its file in a temporary tab. */
function emptyRow(folder: string, path: string, meta: HTMLElement | string, line?: number): HTMLElement {
  const row = button('', 'files-empty-row');
  row.title = path;
  row.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${fileIcon(basename(path), undefined, 14)}</span>`);
  const slash = path.lastIndexOf('/');
  row.append(node('span', 'files-empty-name', path.slice(slash + 1)), node('span', 'files-empty-dir', slash > 0 ? path.slice(0, slash) : ''));
  row.append(typeof meta === 'string' ? node('span', 'files-empty-meta', meta) : meta);
  row.addEventListener('click', () => openFile(folder, path, row, line));
  return row;
}

/**
 * With a sidebar tree, Files shows selection guidance, Quick Open (show tree if drawer closed), and up to five recent and five changed files.
 * Reuse tree Git status for five seconds.
 */
async function renderEmptyState(state: PanelState) {
  const folder = state.folder;
  const actions = node('div', 'files-pick-actions');
  const quick = button(t('files.quick.open'));
  quick.title = t('files.quick.title', { key: KEYS.quickOpen });
  quick.addEventListener('click', () => openQuickOpen(folder));
  actions.append(quick);
  if (document.getElementById('sidebar')?.classList.contains('hidden')) {
    const show = button(t('files.empty.showTree'));
    show.addEventListener('click', () => { document.getElementById('sidebar-toggle')?.click(); });
    actions.append(show);
  }
  const intro = node('div', 'files-empty-intro');
  intro.append(node('p', 'files-empty-title', t('files.empty.title')), node('p', 'files-empty-sub', t('files.empty.sub', { key: KEYS.quickOpen })), actions);
  projectTabs('files', folder);
  const nodes: HTMLElement[] = [intro];
  const recent = recentFiles.get(folder) ?? [];
  if (recent.length) nodes.push(emptySection(t('files.empty.recent'), recent.map(item => emptyRow(folder, item.path, item.line && item.line > 1 ? t('files.empty.line', { n: item.line }) : '', item.line))));
  const changedSlot = node('div', 'files-empty-changed');
  nodes.push(changedSlot);
  content().replaceChildren(...nodes);
  scheduleRender();
  const marks = await freshMarks(folder, memory(folder));
  if (!alive(state)) return;
  const changed = [...marks.files].filter(([, mark]) => mark !== 'D');
  if (!changed.length) return;
  const more = button(t('files.empty.moreChanges', { n: marks.files.size }), 'files-empty-more');
  more.addEventListener('click', () => openGit(folder, more, 'changes'));
  const section = emptySection(t('files.empty.changed'), changed.slice(0, RECENT_MAX).map(([path, mark]) => emptyRow(folder, path, gitChip(mark))));
  section.append(more);
  changedSlot.replaceWith(section);
}

function emptySection(title: string, rows: HTMLElement[]): HTMLElement {
  const section = node('section', 'files-empty-section');
  section.append(node('p', 'files-empty-head', title), ...rows);
  return section;
}

async function loadChildren(reader: { folder: string; alive: () => boolean }, path: string) {
  const tree = memory(reader.folder);
  // Discard late reads after collapse or invalidation by reopening, ancestor collapse or full reset.
  // Checking generation after caching would protect only the UI and overwrite the cache with stale listings.
  const born = changeSeq;
  const keep = () => reader.alive() && (path === '' || tree.expanded.has(path)) && !changedSince(tree, path, born);
  try {
    const result = await window.lair.projectFiles({ kind: 'list-dir', folder: reader.folder, path });
    if (keep()) {
      if (result.broad) tree.broad = true;
      tree.children.set(path, { entries: result.entries ?? [], dropped: result.dropped ?? 0, ...(result.limited ? { limited: result.limited } : {}) });
    }
  } catch (reason) { if (keep()) tree.children.set(path, { error: messageOf(reason) }); }
}

/**
 * From start, batch unread directories by level along expanded paths. Never descend into collapsed directories.
 * Read broad trees serially up to BROAD_REREAD_MAX directories per call.
 */
async function loadLevels(reader: { folder: string; alive: () => boolean }, tree: TreeMemory, start: string[]) {
  let level = start;
  let reread = 0;
  while (level.length && reader.alive()) {
    const missing = level.filter(path => !tree.children.has(path));
    if (tree.broad) {
      for (const path of missing) {
        if (reread >= BROAD_REREAD_MAX || !reader.alive()) break;
        reread++;
        await loadChildren(reader, path);
      }
    } else {
      reread += missing.length;
      await Promise.all(missing.map(path => loadChildren(reader, path)));
    }
    const next: string[] = [];
    for (const path of level) {
      const known = tree.children.get(path);
      if (known && !('error' in known)) for (const entry of known.entries) if (entry.kind === 'dir' && !entry.skip && tree.expanded.has(entry.path)) next.push(entry.path);
    }
    level = next;
  }
}

/** Read outstanding visible directories from the top along expanded paths. */
function loadVisible(host: TreeHost, tree: TreeMemory) { return loadLevels(host, tree, ['']); }

// Git status

/** Drop listings, invalidate expansion reads and advance status generation on refresh. Display stale status initially. */
function resetTree(tree: TreeMemory) {
  tree.children.clear();
  tree.pre.clear();
  delete tree.broad;
  tree.reads.clear();
  tree.ignored.clear();
  // Clear previous in-flight flags too. Otherwise the new tree skips those paths and discarded stale replies leave ignore marks missing.
  tree.ignoredBusy.clear();
  tree.ignoredGen++;
  staleMarks(tree);
}

/** Advance generation to discard in-flight responses and mark cached status stale. */
function staleMarks(tree: TreeMemory) {
  tree.gen++;
  if (tree.marks) tree.marks.at = 0;
}

/**
 * Cache lightweight Git list-marks and update mounted trees and path chips in place. Share one fetch per project and generation.
 * Timestamp on receipt. Discard and return false on generation change. On failure refresh only the timestamp.
 */
function refreshMarks(folder: string, tree: TreeMemory): Promise<boolean> {
  if (tree.pending && tree.pending.gen === tree.gen) return tree.pending.promise;
  const gen = tree.gen;
  const promise = (async () => {
    const marks: Marks = { at: 0, files: new Map(), dirs: new Map(), renamed: new Map() };
    let ok = true;
    try {
      const { list } = await window.lair.changes({ kind: 'list-marks', folder });
      if (list?.git === 'ok') for (const entry of list.entries) {
        const mark = markOf(entry);
        const previous = marks.files.get(entry.rel);
        // For duplicate staged and unstaged entries prioritize conflicts and modifications. Keep conflicts distinct in the UI.
        const up = dirMarkOf(mark);
        if (!previous || (up !== dirMarkOf(previous) && strongerDir(dirMarkOf(previous), up) === up)) marks.files.set(entry.rel, mark);
        if (mark === 'R' && entry.oldRel) marks.renamed.set(entry.rel, entry.oldRel);
        if (up) for (let at = entry.rel.lastIndexOf('/'); at > 0; at = entry.rel.lastIndexOf('/', at - 1)) {
          const dir = entry.rel.slice(0, at);
          marks.dirs.set(dir, strongerDir(marks.dirs.get(dir), up)!);
        }
      }
    } catch { ok = false; /* Show just the tree without Git status. */ }
    if (tree.gen !== gen) return false;
    marks.at = Date.now();
    if (ok || !tree.marks) tree.marks = marks; else tree.marks.at = marks.at;
    applyMarks(folder, tree);
    return true;
  })().finally(() => { if (tree.pending?.promise === promise) tree.pending = undefined; });
  tree.pending = { gen, promise };
  return promise;
}

/** Return cached Git status. Refresh missing or older than five seconds in the background. */
function heldMarks(folder: string, tree: TreeMemory): Marks | undefined {
  if (!tree.marks || Date.now() - tree.marks.at >= MARKS_MS) void refreshMarks(folder, tree);
  return tree.marks;
}

/** For status-dependent views like the empty state wait for a refresh after five seconds. */
async function freshMarks(folder: string, tree: TreeMemory): Promise<Marks> {
  if (!tree.marks || Date.now() - tree.marks.at >= MARKS_MS) await refreshMarks(folder, tree);
  return tree.marks ?? { at: 0, files: new Map(), dirs: new Map(), renamed: new Map() };
}

/**
 * Shared git-mark.ts displays file letters and folder dots by descendant priority (conflict > modified > new, none for deletions alone).
 * Dim ignored names without letters. Combine status across compacted chains including hidden intermediate folders.
 */
function paintMarks(row: HTMLElement, marks: Marks | undefined, tree: TreeMemory) {
  const info = rowInfo.get(row);
  const main = row.firstElementChild;
  if (!info || !(main instanceof HTMLElement)) return;
  if (info.kind === 'note') { paintGitMark({ row: main }, undefined); return; }
  const last = info.chain[info.chain.length - 1];
  const file = marks?.files.get(last);
  let shown: GitShown | undefined;
  let note: string | undefined;
  if (file) {
    shown = file;
    const old = marks?.renamed.get(last);
    if (file === 'R' && old) note = gitText('git.renamedFrom', { old });
  } else if (tree.ignored.get(info.kind === 'dir' ? `${last}/` : last)) shown = 'ignored';
  else if (info.kind === 'dir') {
    const dir = info.chain.reduce<GitDirMark | undefined>((best, path) => strongerDir(best, marks?.dirs.get(path)), undefined);
    if (dir) shown = `dir-${dir}`;
  }
  paintGitMark({ row: main, ...(note ? { note } : {}) }, shown);
}

/** Query visible ignore status in batches of 200 only when expansion or refresh creates rows. Skip known paths and changed files. */
function wantIgnored(folder: string, tree: TreeMemory, path: string, isDir: boolean) {
  const key = isDir ? `${path}/` : path;
  if (tree.ignored.has(key) || tree.ignoredBusy.has(key) || tree.marks?.files.has(path)) return;
  tree.ignoredAsk.add(key);
  tree.ignoredTimer ??= setTimeout(() => flushIgnored(folder, tree), 30);
}

function flushIgnored(folder: string, tree: TreeMemory) {
  tree.ignoredTimer = undefined;
  const paths = [...tree.ignoredAsk].filter(path => !tree.ignored.has(path) && !tree.ignoredBusy.has(path));
  tree.ignoredAsk.clear();
  for (let at = 0; at < paths.length; at += IGNORE_BATCH) {
    const chunk = paths.slice(at, at + IGNORE_BATCH);
    const gen = tree.ignoredGen;
    for (const path of chunk) tree.ignoredBusy.add(path);
    // Handle synchronous bridge throws such as view-only web as failures and clear in-flight flags.
    void Promise.resolve().then(() => window.lair.changes({ kind: 'check-ignored', folder, paths: chunk })).then(result => result.ignored ?? [], () => [] as string[]).then(hits => {
      if (gen !== tree.ignoredGen) return;
      for (const path of chunk) tree.ignoredBusy.delete(path);
      const hit = new Set(hits);
      for (const path of chunk) tree.ignored.set(path, hit.has(path));
      if (hit.size) for (const host of liveHosts(folder)) for (const row of Array.from(host.list()?.querySelectorAll<HTMLElement>('li.files-row') ?? [])) paintMarks(row, tree.marks, tree);
    });
  }
}

/** Apply new marks to both mounted trees and path chips in place without rebuilding trees. */
function applyMarks(folder: string, tree: TreeMemory) {
  for (const host of liveHosts(folder)) {
    const list = host.list();
    if (list) for (const row of Array.from(list.querySelectorAll<HTMLElement>('li.files-row'))) paintMarks(row, tree.marks, tree);
  }
  repaintPathMark(folder);
}

// Package view

/** App-wide preference defaults to package view when absent. Store both '1' and '0'. */
let packages = (() => { try { return localStorage.getItem(PACKAGES_KEY) !== '0'; } catch { return true; } })();
const treeToggles = elementHooks();

/** Select folder or package view, remember locally and fully redraw mounted trees. */
function setPackages(on: boolean) {
  if (on === packages) return;
  packages = on;
  try { localStorage.setItem(PACKAGES_KEY, on ? '1' : '0'); } catch { /* Default to package view next launch if persistence fails. */ }
  treeToggles.run();
  for (const host of [...treeInstances().map(inst => inst.host), current?.host]) if (host?.alive()) host.repaint();
}

/**
 * The tree header hover toolbar exposes package compaction via an icon toggle with aria-pressed.
 * Sidebar and right panel share treeToggles. Keep visible even without source directories since the preference is shared.
 */
export function packageToggleButton(className: string): HTMLButtonElement {
  const toggle = node('button', `${className} tree-pack-btn`) as HTMLButtonElement;
  toggle.type = 'button';
  toggle.innerHTML = icon('package', undefined, 'ic-inline');
  toggle.addEventListener('click', event => { event.stopPropagation(); setPackages(!packages); });
  const sync = () => {
    const state = gitText(packages ? 'git.view.packOn' : 'git.view.packOff');
    toggle.title = `${state} · ${gitText('git.view.packHint')}`;
    toggle.setAttribute('aria-label', state);
    toggle.setAttribute('aria-pressed', String(packages));
  };
  sync();
  treeToggles.add(toggle, sync);
  return toggle;
}

/** Check a project-relative source root. Empty means the project itself, which qualifies if its path ends in that segment. */
function isSourceRoot(folder: string, path: string): boolean {
  const full = (path || folder.replace(/\\/g, '/').replace(/\/+$/, '')).toLowerCase();
  return SOURCE_ROOTS.some(piece => full === piece || full.endsWith(`/${piece}`));
}

/** Only compact packages below source roots, including when the project itself is a source root. */
function underSourceRoot(folder: string, path: string): boolean {
  if (isSourceRoot(folder, '')) return true;
  const parts = path.split('/');
  for (let count = 1; count < parts.length; count++) if (isSourceRoot(folder, parts.slice(0, count).join('/'))) return true;
  return false;
}

/** Loaded or prefetched listing for naming. */
const listing = (tree: TreeMemory, path: string): Listing | undefined => tree.children.get(path) ?? tree.pre.get(path);

/** Sole chainable package child. Exclude source roots, outside paths, read errors, 2000-entry truncation, links and directories containing files. */
function onlyDir(folder: string, path: string, known: Listing | undefined): ProjectFileEntry | undefined {
  if (!known || 'error' in known || known.dropped || known.entries.length !== 1 || known.entries[0].kind !== 'dir' || known.entries[0].skip || isSourceRoot(folder, path) || !underSourceRoot(folder, path)) return undefined;
  return known.entries[0];
}

/** Row chain starting with entry. Folder view or outside source roots yields only entry. Use loaded or prefetched listings even when collapsed. */
function chainOf(folder: string, tree: TreeMemory, entry: ProjectFileEntry): ProjectFileEntry[] {
  const chain = [entry];
  if (!packages || entry.kind !== 'dir') return chain;
  let cur = entry;
  while (chain.length < CHAIN_MAX) {
    const next = onlyDir(folder, cur.path, listing(tree, cur.path));
    if (!next) break;
    chain.push(next);
    cur = next;
  }
  return chain;
}

/** Chain after from excluding itself based on loaded or prefetched listings. Empty in folder view. */
function extendedChain(folder: string, tree: TreeMemory, from: string): string[] {
  const paths: string[] = [];
  if (!packages) return paths;
  let cur = from;
  while (paths.length < CHAIN_MAX) {
    const next = onlyDir(folder, cur, listing(tree, cur));
    if (!next) break;
    paths.push(next.path);
    cur = next.path;
  }
  return paths;
}

const chainEnd = (folder: string, tree: TreeMemory, from: string) => extendedChain(folder, tree, from).pop() ?? from;

/** Compacted rows contain only packages under source roots so always join with dots. */
function chainLabel(chain: ProjectFileEntry[]): string {
  return chain.map(item => item.name).join('.');
}

async function readListing(folder: string, path: string): Promise<Listing> {
  try {
    const result = await window.lair.projectFiles({ kind: 'list-dir', folder, path });
    return { entries: result.entries ?? [], dropped: result.dropped ?? 0, ...(result.limited ? { limited: result.limited } : {}) };
  } catch (reason) { return { error: messageOf(reason) }; }
}

/** Prefetch sequentially from start for naming up to 20 levels, charging budget per read. Stop at links, errors or truncation. */
async function prereadChain(reader: { folder: string; alive: () => boolean }, tree: TreeMemory, start: string, budget: { left: number }) {
  const gen = tree.gen;
  const valid = () => reader.alive() && tree.gen === gen;
  let cur = start;
  for (let step = 0; step < CHAIN_MAX && valid(); step++) {
    let known = listing(tree, cur);
    if (!known) {
      if (budget.left <= 0) return;
      budget.left--;
      known = await readListing(reader.folder, cur);
      if (!valid()) return;
      tree.pre.set(cur, known);
    }
    const next = onlyDir(reader.folder, cur, known);
    if (!next) return;
    cur = next.path;
  }
}

/**
 * In package view prefetch child chains of loaded source roots and packages with limits of 50 children, eight parallel chains and 200 reads.
 * Restrict to scope if supplied. Wait before rendering and never record prefetch as expansion.
 */
async function prereadPackages(reader: { folder: string; alive: () => boolean }, tree: TreeMemory, scope?: string) {
  if (!packages || tree.broad) return;
  const starts: string[] = [];
  for (const [path, known] of tree.children) {
    if ('error' in known || (scope !== undefined && path !== scope && !path.startsWith(`${scope}/`))) continue;
    if (!isSourceRoot(reader.folder, path) && !underSourceRoot(reader.folder, path)) continue;
    starts.push(...known.entries.filter(entry => entry.kind === 'dir').slice(0, PREREAD_CHILDREN).map(entry => entry.path));
  }
  const budget = { left: PREREAD_BUDGET };
  let at = 0;
  const worker = async () => { while (at < starts.length && reader.alive()) await prereadChain(reader, tree, starts[at++], budget); };
  await Promise.all(Array.from({ length: Math.min(PREREAD_PARALLEL, starts.length) }, worker));
}

// Tree rendering

/** Mounted sidebar and right panel hosts. Exclude other folders, disposed hosts and detached lists. */
function liveHosts(folder: string): TreeHost[] {
  const hosts: TreeHost[] = [];
  for (const inst of treeInstances()) {
    const host = inst.folder === folder ? inst.host : undefined;
    if (host?.alive() && host.list()) hosts.push(host);
  }
  const panel = current?.view === 'files' && current.folder === folder ? current.host : undefined;
  if (panel?.alive() && panel.list()) hosts.push(panel);
  return hosts;
}

const dirname = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Mark a collapsed compact row if any chain directory contains the current file directly. */
const containsCurrent = (info: RowInfo, current: string | undefined) => Boolean(current) && info.kind === 'dir' && info.chain.length > 1 && !info.open && info.chain.includes(dirname(current!));

function noteRow(depth: number, text: string): HTMLElement {
  const row = node('li', 'files-error', text);
  rowInfo.set(row, { kind: 'note', depth, chain: [], key: '', open: false });
  return row;
}

/** Build child rows for path in folder, recursing into expanded children with error, over-2000 or empty notices. Unread directories yield empty lists. */
function sectionRows(host: TreeHost, tree: TreeMemory, path: string, depth: number, marks: Marks | undefined, current: string | undefined): HTMLElement[] {
  const known = tree.children.get(path);
  if (!known) return [];
  if ('error' in known) return [noteRow(depth, t('files.tree.readFailed', { reason: known.error }))];
  const rows: HTMLElement[] = [];
  for (const entry of known.entries) {
    const row = treeRow(host, tree, marks, entry, depth, current);
    rows.push(row);
    const info = rowInfo.get(row)!;
    if (info.kind === 'dir' && info.open) rows.push(...sectionRows(host, tree, info.chain[info.chain.length - 1], depth + 1, marks, current));
  }
  if (known.limited) rows.push(noteRow(depth, t(known.limited === 'time' ? 'files.tree.limitedTime' : 'files.tree.limitedEntries')));
  if (known.dropped) rows.push(noteRow(depth, t('files.tree.dropped', { n: known.dropped })));
  else if (!known.entries.length && path) rows.push(noteRow(depth, t('files.tree.emptyDir')));
  return rows;
}

/** Read visible directories with cached Git marks. Refresh stale marks asynchronously in place. Return null if the host changed meanwhile. */
async function buildTree(host: TreeHost): Promise<HTMLElement | null> {
  const tree = memory(host.folder);
  await loadVisible(host, tree);
  await prereadPackages(host, tree);
  if (!host.alive()) return null;
  const list = node('ul', 'files-tree');
  list.setAttribute('role', 'tree');
  list.append(...sectionRows(host, tree, '', 0, heldMarks(host.folder, tree), host.current()));
  // context-menu-files.ts registers one document menu for rows and blank areas via treeMenuGroups.
  return list;
}

async function renderTree(state: PanelState, status?: string) {
  const tree = memory(state.folder);
  // Use per-render generations so late renders cannot overwrite newer ones during rapid refreshes and view switches.
  const draw = state.draw = (state.draw ?? 0) + 1;
  const host: TreeHost = { folder: state.folder, alive: () => alive(state) && state.draw === draw, repaint: () => { void renderTree(state); },
    open: (path, opener, pin) => { openFile(state.folder, path, opener, undefined, pin); },
    list: () => alive(state) ? content().querySelector<HTMLElement>(':scope > ul.files-tree') : null, current: () => undefined };
  state.host = host;
  const list = await buildTree(host);
  if (!list) return;
  const head = node('div', 'changes-head');
  const where = node('span', 'changes-folder', ltr(state.folder));
  where.title = state.folder;
  const refresh = button(t('files.tree.refresh'));
  refresh.addEventListener('click', () => { resetTree(tree); void renderTree(state); });
  const quick = button(t('files.quick.open'));
  quick.title = t('files.quick.title', { key: KEYS.quickOpen });
  quick.addEventListener('click', () => openQuickOpen(state.folder));
  head.append(where, quick, ...newButtons('tree-new-btn', () => state.host, state.folder), packageToggleButton('tree-new-btn'), refresh);
  projectTabs('files', state.folder);
  const nodes: HTMLElement[] = [head];
  if (status) nodes.push(node('p', 'lair-rule-status', status));
  nodes.push(list);
  if (!list.children.length) nodes.push(node('p', 'lair-preview-notice', t('files.tree.emptyDir')));
  content().replaceChildren(...nodes);
  scheduleRender();
}

function treeRow(host: TreeHost, tree: TreeMemory, marks: Marks | undefined, entry: ProjectFileEntry, depth: number, current: string | undefined): HTMLElement {
  const chain = entry.kind === 'dir' ? chainOf(host.folder, tree, entry) : [entry];
  const last = chain[chain.length - 1];
  const skipped = entry.kind === 'dir' && Boolean(entry.skip);
  const open = entry.kind === 'dir' && !skipped && tree.expanded.has(last.path);
  const row = node('li', `files-row kind-${entry.kind}`);
  row.setAttribute('role', 'treeitem');
  const info: RowInfo = { kind: entry.kind, depth, entry, chain: chain.map(item => item.path), key: chain.map(item => item.path).join('\0'), open };
  rowInfo.set(row, info);
  const main = button('', `files-row-main${(entry.kind === 'file' && entry.path === current) || containsCurrent(info, current) ? ' current' : ''}`);
  main.style.paddingLeft = `${6 + depth * 14}px`;
  main.title = last.path;
  main.dataset.path = last.path;
  trashBusy.get(trashKey(host.folder, last.path))?.paint(main);
  if (entry.kind === 'dir' && !skipped) row.setAttribute('aria-expanded', String(open));
  main.insertAdjacentHTML('beforeend', entry.kind === 'dir' && !skipped
    ? `<span class="files-caret${open ? ' open' : ''}" aria-hidden="true">${icon('caret-right', 10)}</span><span class="files-icon${packages && isSourceRoot(host.folder, entry.path) ? ' is-source-root' : ''}" aria-hidden="true">${icon(open ? 'folder-open' : 'folder', 14)}</span>`
    : skipped
      ? `<span class="files-caret" aria-hidden="true"></span><span class="files-icon" aria-hidden="true">${icon('folder', 14)}</span>`
      : `<span class="files-caret" aria-hidden="true"></span><span class="files-icon" aria-hidden="true">${fileIcon(entry.name, undefined, 14)}</span>`);
  main.append(node('span', 'files-name', chain.length > 1 ? chainLabel(chain) : entry.name));
  if (skipped) {
    main.classList.add('is-skipped');
    main.title = `${entry.path}\n${t('files.tree.skipped')}`;
  }
  if (entry.kind === 'link') {
    main.append(node('span', 'files-mark', t('files.tree.link')));
    main.classList.add('is-link');
    main.title = `${entry.path}\n${t('files.tree.linkNotFollowed')}`;
    main.setAttribute('aria-disabled', 'true');
  }
  main.addEventListener('click', () => {
    if (entry.kind === 'dir') { if (!skipped) toggleFolder(host, row); }
    else if (entry.kind === 'file' && host.alive()) host.open(entry.path, main);
  });
  // Double-click pins the temporary tab opened by the first click.
  if (entry.kind === 'file') main.addEventListener('dblclick', () => host.open(entry.path, main, true));
  main.addEventListener('keydown', event => rowKey(host, row, event));
  row.append(main);
  paintMarks(row, marks, tree);
  if (entry.kind !== 'link') wantIgnored(host.folder, tree, last.path, entry.kind === 'dir');
  return row;
}

// Expansion and collapse update only the affected folder range.

/** Row containing path anywhere in its compacted chain. */
function findRow(list: HTMLElement, path: string): HTMLElement | null {
  for (const row of Array.from(list.querySelectorAll<HTMLElement>('li.files-row'))) {
    const info = rowInfo.get(row);
    if (info?.kind === 'dir' && info.chain.includes(path)) return row;
  }
  return null;
}

/** Show expansion immediately with a loading indicator until the row is rebuilt after reading. */
function busyRow(host: TreeHost, path: string) {
  const row = host.list() && findRow(host.list()!, path);
  if (!row) return;
  row.classList.add('loading');
  row.setAttribute('aria-expanded', 'true');
  row.firstElementChild?.setAttribute('aria-busy', 'true');
  row.querySelector('.files-caret')?.classList.add('open');
}

/**
 * Rebuild the path row from memory, remove subsequent deeper rows and insert the new range directly below if expanded.
 * Preserve other rows and scrolling. Transfer row focus to the replacement button.
 */
function applyRow(host: TreeHost, path: string) {
  const list = host.list();
  const row = list && findRow(list, path);
  const info = row && rowInfo.get(row);
  if (!row || !info?.entry) return;
  const tree = memory(host.folder);
  const chain = chainOf(host.folder, tree, info.entry);
  const end = chain[chain.length - 1].path;
  const open = tree.expanded.has(end);
  if (info.key === chain.map(item => item.path).join('\0') && info.open === open && !row.classList.contains('loading')) return;
  const focused = row.contains(document.activeElement);
  let next = row.nextElementSibling as HTMLElement | null;
  while (next && (rowInfo.get(next)?.depth ?? 0) > info.depth) { const after = next.nextElementSibling as HTMLElement | null; next.remove(); next = after; }
  const current = host.current();
  const fresh = treeRow(host, tree, tree.marks, info.entry, info.depth, current);
  row.replaceWith(fresh);
  if (open) fresh.after(...sectionRows(host, tree, end, info.depth + 1, tree.marks, current));
  if (focused) fresh.querySelector<HTMLElement>('.files-row-main')?.focus();
}

function syncRows(folder: string, path: string) {
  for (const host of liveHosts(folder)) applyRow(host, path);
}

function toggleFolder(host: TreeHost, row: HTMLElement) {
  const info = rowInfo.get(row);
  if (info?.kind !== 'dir' || !host.alive()) return;
  const end = info.chain[info.chain.length - 1];
  if (memory(host.folder).expanded.has(end)) collapseFolder(host.folder, end);
  else void expandFolder(host.folder, end, info.chain);
}

/** On collapse discard descendant listings, retain nested expansions and advance read generation to ignore late results. */
function collapseFolder(folder: string, end: string) {
  const tree = memory(folder);
  tree.expanded.delete(end);
  tree.reads.set(end, ++readSeq);
  // Invalidate nested expansion reads too while retaining nested expansion state.
  for (const path of [...tree.reads.keys()]) if (path.startsWith(`${end}/`)) tree.reads.set(path, ++readSeq);
  for (const path of [...tree.children.keys()]) if (path === end || path.startsWith(`${end}/`)) tree.children.delete(path);
  syncRows(folder, end);
}

/**
 * On expansion reload the directory, await package child prefetch if applicable and insert only that range. Discard results if collapsed meanwhile.
 * Mark every directory in an expanded chain open and promote earlier prefetched listings to loaded.
 */
async function expandFolder(folder: string, end: string, chain: string[] = [end]) {
  const tree = memory(folder);
  const gen = ++readSeq;
  tree.reads.set(end, gen);
  for (const path of chain) {
    tree.expanded.add(path);
    const pre = tree.pre.get(path);
    if (path !== end && pre && !tree.children.has(path)) tree.children.set(path, pre);
  }
  tree.children.delete(end);
  heldMarks(folder, tree);
  for (const host of liveHosts(folder)) busyRow(host, end);
  const reader = { folder, alive: () => tree.reads.get(end) === gen };
  await loadLevels(reader, tree, [end]);
  await prereadPackages(reader, tree, end);
  // Reading skipped directories can extend the chain. Expand every new link and read the final listing to reveal files in one step.
  let done = end;
  for (let step = 0; step < CHAIN_MAX && reader.alive() && tree.expanded.has(end); step++) {
    const tail = chainEnd(folder, tree, end);
    if (tail === done) break;
    done = tail;
    for (const entry of extendedChain(folder, tree, end)) {
      tree.expanded.add(entry);
      const pre = tree.pre.get(entry);
      if (pre && !tree.children.has(entry)) tree.children.set(entry, pre);
    }
    await loadLevels(reader, tree, [tail]);
    await prereadPackages(reader, tree, tail);
  }
  if (!reader.alive() || !tree.expanded.has(end)) return;
  syncRows(folder, end);
}

/**
 * Viewer tabs offer quick editing in Code view for text and previews for images, video, audio and document bundles.
 * Reuse a temporary tab when pin is false.
 */
export function openFile(folder: string, path: string, opener: HTMLElement, line?: number, pin = false) {
  openProjectFile(folder, path, opener, { line, pin });
}

/** Record last and recent files and highlight in the sidebar when the viewer shows a project file. */
export function noteProjectFileShown(folder: string, path: string, line?: number) {
  lastFiles.set(folder, { path, ...(line ? { line } : {}) });
  const recent = (recentFiles.get(folder) ?? []).filter(item => item.path !== path);
  recent.unshift({ path, ...(line ? { line } : {}) });
  recentFiles.set(folder, recent.slice(0, RECENT_MAX));
  markSidebarCurrent(folder, path);
}

/** File Git letter (M, U, A, D, R, !). Use tree cache first and repaint the path chip after background refresh if stale. */
export async function projectFileMark(folder: string, path: string): Promise<GitMark | undefined> {
  return heldMarks(folder, memory(folder))?.files.get(path);
}

// Quick editor in viewer Code view

/**
 * release preserves edits as a draft before disposal. rebase adopts external file changes as the baseline for overwriting on next save.
 * discard drops edits and disposes the editor.
 */
export interface ProjectEditor {
  /** Block edits during rename as in read-only mode. */
  lock(on: boolean): void;
  line(): number; text(): string; dirty(): boolean; selection(): { anchor: number; head: number };
  /** Buffer length and slice directly from EditorHandle. */
  length: EditorHandle['length']; slice: EditorHandle['slice'];
  goto(line: number): void; place(anchor: number, head: number): void; focus(): void;
  save(): void; release(): void; rebase(version: string, text: string): void; discard(): void;
  /** Standalone disk baseline used to synchronize an editor opened on the same draft during a background tab save by UI command. */
  baseVersion?(): string;
  /** Buffer revision combines editor serial and document change count separated by a dot. Recreating editors changes serial to prevent revision reuse by editor-save. */
  rev(): string;
  /** Standalone writes depend on role and lock. Collaborative writes require editable mode. */
  writable(): boolean;
  /** editor-buffer-edit replaces one unsaved buffer range and returns false if blocked. */
  replace(from: number, to: number, insert: string): boolean;
  /** UI command uses the manual save path and returns its result. skipped means blocked or nothing to save. */
  saveNow(): Promise<'saved' | 'conflict' | 'failed' | 'busy' | 'skipped'>;
  /** UI search command delegates to EditorHandle.search. */
  search: EditorHandle['search'];
  searchState: EditorHandle['searchState'];
}

/** ProjectEditor.saveNow result. */
type SaveOutcome = Awaited<ReturnType<ProjectEditor['saveNow']>>;
/** App-wide editor serial forming the first part of buffer rev. */
let editorSeq = 0;

export interface ProjectEditorOptions {
  host: HTMLElement;
  folder: string;
  view: ProjectTextView;
  line?: number;
  /** Takes precedence over line alone and clamps to document length. */
  selection?: { anchor: number; head: number };
  focus: boolean;
  /** Suppress restoration notice for drafts retained during view changes. */
  quietDraft?: boolean;
  /** Whether the active tab or file changed meanwhile. */
  alive(): boolean;
  onDirty(dirty: boolean): void;
  /** Brief busy and ok statuses or a single error line below the path. */
  onStatus(text: string, tone: 'busy' | 'ok' | 'error' | 'note'): void;
  onSaved(): void;
  /** Load and flag mismatched drafts without discarding them. Block saves until resolved. */
  onStale?(): void;
}

/** Mount the quick editor in host with draft and save handling. Return null if another item opened meanwhile. */
export async function mountProjectEditor(options: ProjectEditorOptions): Promise<ProjectEditor | null> {
  const { host, folder, view } = options;
  const api = await loadCodeView();
  if (!options.alive()) return null;
  let version = view.version;
  let busy = false;
  const seq = ++editorSeq;
  // Keep remote view-only devices read-only to prevent save attempts while input is disabled.
  const mayWrite = () => view.editable && writeOpen();
  const writable = mayWrite();
  let draft = writable ? drafts.get(view.abs) : undefined;
  let stale = false;
  if (draft && draft.version !== view.version) {
    // Retain the draft for resolution in the external change banner. Earlier saves use the old revision and are blocked.
    if (options.onStale) { stale = true; version = draft.version; }
    else {
      drafts.delete(view.abs);
      draft = undefined;
      options.onStatus(t('files.edit.draftDiscarded'), 'error');
    }
  } else if (draft && !options.quietDraft) options.onStatus(t('files.edit.draftRestored'), 'note');
  // Only saveNow uses the result determined by the write response. alive gates only UI updates.
  const save = async (): Promise<SaveOutcome> => {
    if (!handle.dirty() || !mayWrite() || locked) return 'skipped'; // Recheck before saving in case the role changed.
    if (busy) return 'busy';
    busy = true;
    options.onStatus(t('files.edit.saving'), 'busy');
    const text = handle.text();
    try {
      const { saved, reason } = await window.lair.projectFiles({ kind: 'write-text', folder, path: view.path, text, version });
      if (!saved || saved.conflict) {
        if (options.alive()) options.onStatus(reason ?? t('files.edit.staleSave'), 'error');
        return saved ? 'conflict' : 'failed';
      }
      if (!options.alive()) return 'saved';
      version = saved.version ?? version;
      // Update tab contents with saved text for preview and subsequent Code views.
      view.text = text;
      view.version = version;
      // Reevaluate current text against the new baseline to reflect edits or undo during save.
      handle.markSaved();
      drafts.delete(view.abs);
      staleMarks(memory(folder));
      options.onStatus(t('files.edit.saved'), 'ok');
      options.onSaved();
      return 'saved';
    } catch (reason) {
      options.onStatus(t('files.edit.saveFailed', { reason: messageOf(reason) }), 'error');
      return 'failed';
    } finally { busy = false; }
  };
  let released = false;
  const handle = api.editor({
    parent: host, name: basename(view.path), text: draft?.text ?? view.text, readOnly: !writable, dark: document.documentElement.dataset.theme !== 'light',
    dirty: Boolean(draft), saved: () => view.text, line: options.selection ? undefined : options.line, selection: options.selection,
    onDirty: dirty => { if (!dirty) drafts.delete(view.abs); options.onDirty(dirty); },
    onSave: () => { void save(); },
    // Quote selected lines in the chat composer.
    onQuote: quote => { quoteToComposer(view.abs, quote); }, quoteLabel: t('files.edit.quote', { key: KEYS.quote }),
  });
  const syncRole = () => {
    if (released) return;
    if (writable) handle.setReadOnly(!mayWrite());
  };
  const removeOpen = onInputOpenChange(syncRole);
  if (draft) drafts.delete(view.abs);
  const removeLive = addLiveEditor({ abs: view.abs, name: basename(view.path), dirty: () => handle.dirty(), find: action => handle.find(action), element: () => host });
  // During rename block editor input, paste, cut, drop, undo and save.
  let locked = false;
  let toldLock = false;
  const refuse = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!toldLock) { toldLock = true; options.onStatus(t('files.edit.renaming'), 'note'); }
  };
  for (const type of ['beforeinput', 'paste', 'cut', 'drop']) host.addEventListener(type, event => { if (locked) refuse(event); }, true);
  host.addEventListener('keydown', event => {
    if (!locked || event.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;
    const edits = mod ? ['x', 'v', 'z', 'y', 's'].includes(event.key.toLowerCase()) : event.key.length === 1 || ['Enter', 'Backspace', 'Delete', 'Tab'].includes(event.key);
    if (edits) refuse(event);
  }, true);
  if (options.line && options.focus) handle.focus();
  if (stale) options.onStale?.();
  return {
    lock: on => { locked = on; if (!on) toldLock = false; },
    line: () => handle.line(),
    text: () => handle.text(),
    length: () => handle.length(),
    slice: (from, to) => handle.slice(from, to),
    dirty: () => handle.dirty(),
    selection: () => handle.selection(),
    goto: line => handle.goto(line),
    place: (anchor, head) => handle.place({ anchor, head }),
    focus: () => handle.focus(),
    save: () => { void save(); },
    rev: () => `${seq}.${handle.rev()}`,
    writable: () => mayWrite(),
    replace: (from, to, insert) => {
      if (released || locked || !mayWrite()) return false;
      handle.replace(from, to, insert);
      return true;
    },
    saveNow: () => save(),
    search: (query, direction) => handle.search(query, direction),
    searchState: () => handle.searchState(),
    release: () => {
      if (released) return;
      released = true;
      removeOpen();
      // During a UI draft save retain different current text as a draft even if clean. settleSavedDraft advances its revision after saving.
      const saving = draftSaving.get(view.abs);
      if (handle.dirty() || (saving !== undefined && handle.text() !== saving)) drafts.set(view.abs, { text: handle.text(), version, name: basename(view.path) });
      handle.destroy();
      removeLive();
    },
    rebase: (next, text) => { version = next; view.version = next; view.text = text; handle.markSaved(); },
    baseVersion: () => version,
    discard: () => {
      if (released) return;
      released = true;
      removeOpen();
      drafts.delete(view.abs);
      handle.destroy();
      removeLive();
    },
  };
}

/** Map absolute paths to text being saved by UI command. Block draft editing and repeat saves meanwhile. */
const draftSaving = new Map<string, string>();

/** Without an editor check input access and project role as mayWrite does. The original editor already checked file editability. */
export function draftWritable(folder: string): boolean {
  return writeOpen();
}

/** Whether a UI command is saving this file's draft. */
export function draftSaveBusy(abs: string): boolean { return draftSaving.has(abs); }

/** On success saveDraftFile returns the old disk revision (from), new version and written text to synchronize editors adopting the draft during save. */
export type DraftSaveResult = { outcome: 'saved'; from: string; version: string; text: string } | { outcome: Exclude<SaveOutcome, 'saved'> };

/**
 * Background editor-save writes the draft against its disk revision without an editor using the same write-text and conflict rules.
 * Call synchronously immediately after validation to write approved text. Preserve drafts changed or taken by another editor during save.
 */
export async function saveDraftFile(folder: string, rel: string, abs: string): Promise<DraftSaveResult> {
  const draft = drafts.get(abs);
  if (!draft) return { outcome: 'skipped' };
  if (draftSaving.has(abs)) return { outcome: 'busy' };
  draftSaving.set(abs, draft.text);
  try {
    const { saved } = await window.lair.projectFiles({ kind: 'write-text', folder, path: rel, text: draft.text, version: draft.version });
    if (!saved || saved.conflict) return { outcome: saved ? 'conflict' : 'failed' };
    if (drafts.get(abs) === draft) drafts.delete(abs);
    staleMarks(memory(folder));
    return { outcome: 'saved', from: draft.version, version: saved.version ?? draft.version, text: draft.text };
  } catch {
    return { outcome: 'failed' };
  } finally { draftSaving.delete(abs); }
}



// Project sidebar tree

/** Each tree has separate state for one sidebar or multiple working folder tabs. dead blocks late replies after disposal. */
interface SidebarTree { folder: string; body: HTMLElement; ticket: number; host?: TreeHost; dead?: boolean; panel?: true }
let sidebarTree: SidebarTree | null = null;
/** Trees mounted via mountPanelTree, one per body. */
const panelTrees = new Map<HTMLElement, SidebarTree>();
/** All live mounted instances, sidebar first. */
function treeInstances(): SidebarTree[] {
  const all: SidebarTree[] = [];
  if (sidebarTree) all.push(sidebarTree);
  for (const inst of panelTrees.values()) if (!inst.dead) all.push(inst);
  return all;
}
const instanceAttached = (inst: SidebarTree) => !inst.dead && (sidebarTree === inst || panelTrees.get(inst.body) === inst);

/**
 * Each render supplies the sidebar folder or null. Reload only when folder or mount changes, remembering expansion per folder.
 * Load one level per expansion up to 2000 entries.
 */
export function syncSidebarTree(body: HTMLElement, folder: string | null) {
  if (!folder) { sidebarTree = null; return; }
  if (sidebarTree?.folder === folder && sidebarTree.body === body) return;
  sidebarTree = { folder, body, ticket: 0 };
  resetTree(memory(folder));
  body.replaceChildren(node('p', 'files-tree-note', t('files.tree.loading')));
  void paintTree(sidebarTree);
}

/** Sidebar header refresh discards and reloads listings and Git status. */
export function refreshSidebarTree() {
  if (!sidebarTree) return;
  resetTree(memory(sidebarTree.folder));
  void paintTree(sidebarTree);
}

/** Render a sidebar or file panel tree. Discard late results after detachment or rerender. */
async function paintTree(state: SidebarTree, auto = false) {
  if (!instanceAttached(state)) return;
  const ticket = ++state.ticket;
  const host: TreeHost = {
    folder: state.folder,
    alive: () => instanceAttached(state) && state.ticket === ticket,
    repaint: () => { void paintTree(state); },
    // Leave the sidebar drawer open when opening tree files in the right panel.
    open: (path, opener, pin) => { markTreesCurrent(state.folder, path); openFile(state.folder, path, opener, undefined, pin); },
    list: () => state.body.querySelector<HTMLElement>(':scope > ul.files-tree'),
    current: () => lastFiles.get(state.folder)?.path,
  };
  state.host = host;
  const scrollTop = state.body.scrollTop;
  const list = await buildTree(host);
  if (!list || !host.alive()) return;
  // Defer automatic redraw during rename or creation and reload once when openEdit finishes.
  if (auto && editOpen()) { deferredRefresh.add(state.folder); return; }
  if (state.panel) {
    // Keep the ul.files-tree background menu available via minimum height even when empty. Place creation buttons at the top.
    const nodes: HTMLElement[] = [];
    const buttons = newButtons('tree-new-btn', () => state.host, state.folder);
    if (buttons.length) { const head = node('div', 'changes-head'); head.append(...buttons); nodes.push(head); }
    nodes.push(list);
    if (!list.children.length) { list.style.minHeight = '48px'; nodes.push(node('p', 'files-tree-note', t('files.tree.emptyDir'))); }
    state.body.replaceChildren(...nodes);
  } else state.body.replaceChildren(list.children.length ? list : node('p', 'files-tree-note', t('files.tree.emptyDir')));
  state.body.scrollTop = scrollTop;
}

/** Folders awaiting automatic refresh after inline editing. Reload each once on close. */
const deferredRefresh = new Set<string>();

/**
 * Drop listings and Git status and redraw all live sidebar and panel trees for this folder.
 * Defer automatic updates during inline editing. Await all renders to determine panel refresh order and intervals.
 */
function refreshFolderTrees(folder: string, auto = false): Promise<void> {
  if (auto && editOpen()) { deferredRefresh.add(folder); return Promise.resolve(); }
  resetTree(memory(folder));
  const painted = treeInstances().filter(inst => inst.folder === folder).map(inst => paintTree(inst, auto));
  if (current?.view === 'files' && current.folder === folder && alive(current)) void renderTree(current);
  return Promise.all(painted).then(() => undefined);
}

/**
 * screen.file-tree-refresh reloads sidebar and panel trees for the visible sidebar folder, independent of the calling chat's folder.
 * Return null without a visible tree, deferred until inline editing closes, interrupted if detached during read, refreshed only after complete rendering.
 */
export async function refreshVisibleTrees(): Promise<{ folder: string; status: 'refreshed' | 'deferred' | 'interrupted' } | null> {
  const inst = sidebarTree;
  if (!inst || !instanceAttached(inst)) return null;
  const folder = inst.folder;
  if (editOpen()) { void refreshFolderTrees(folder, true); return { folder, status: 'deferred' }; }
  await refreshFolderTrees(folder);
  return { folder, status: instanceAttached(inst) ? 'refreshed' : 'interrupted' };
}

/**
 * Mount the working folder tree in body independently of the sidebar, sharing only expansion memory(folder).
 * Place file and folder creation buttons first. Dispose the previous instance before remounting in the same body.
 * refresh drops and reloads listings and Git status. dispose releases watchers and timers and prevents late UI updates.
 */
export function mountPanelTree(body: HTMLElement, folder: string): { refresh(): Promise<void>; dispose(): void } {
  const stale = panelTrees.get(body);
  if (stale) disposeInstance(stale);
  const state: SidebarTree = { folder, body, ticket: 0, panel: true };
  panelTrees.set(body, state);
  body.replaceChildren(node('p', 'files-tree-note', t('files.tree.loading')));
  // Reload on remount as in the sidebar since watching stopped while away.
  resetTree(memory(folder));
  void paintTree(state);
  // No per-instance document or timer listeners. Row listeners expire with rows and module subscriptions cover capabilities and input access for all trees.
  return {
    /** Watch events and refresh reload matching sidebar trees too. Defer until inline editing ends. */
    refresh() {
      if (!instanceAttached(state)) return Promise.resolve();
      return refreshFolderTrees(folder, true);
    },
    dispose() {
      if (state.dead) return;
      disposeInstance(state);
      body.replaceChildren();
    },
  };
}

// Called through file-tree-bridge.ts by the working folder tree and row menu.
setPanelTreeOps({ mountPanelTree, renameProjectPath, trashProjectPath });

/** Detach so alive rejects late listing and status DOM updates. Keep folder-owned ignore timers, which paint nothing without a tree. */
function disposeInstance(state: SidebarTree) {
  state.dead = true;
  state.ticket++;
  state.host = undefined;
  for (const [key, inst] of panelTrees) if (inst === state) panelTrees.delete(key);
}

/**
 * Highlight the right panel file only in visible sidebar rows without rebuilding or expanding paths.
 * If the file row is hidden inside a collapsed compact row, highlight that row.
 */
function markSidebarCurrent(folder: string, path: string) {
  for (const inst of treeInstances()) {
    if (inst.folder !== folder) continue;
    const body = inst.body;
    for (const row of Array.from(body.querySelectorAll<HTMLElement>('.files-row-main.current'))) row.classList.remove('current');
    const exact = body.querySelector<HTMLElement>(`.files-row-main[data-path="${CSS.escape(path)}"]`);
    if (exact) { exact.classList.add('current'); continue; }
    for (const row of Array.from(body.querySelectorAll<HTMLElement>('li.files-row.kind-dir'))) {
      const info = rowInfo.get(row);
      if (info && containsCurrent(info, path)) row.firstElementChild?.classList.add('current');
    }
  }
}
const markTreesCurrent = markSidebarCurrent;

// Content search

export async function openSearch(folder: string, opener: HTMLElement, focus = true) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  rememberTab('search');
  const state = begin(folder, opener, 'search', '');
  renderSearch(state, focus);
}

/** Replacement preview. Reuse the original preview request field values when applying. */
interface ReplacePreview {
  request: { query: string; replacement: string; regex: boolean; caseSensitive: boolean; include: string; exclude: string };
  files: ProjectReplacePreviewFile[];
  /** Files excluded for unsaved edits in this window. */
  unsaved: { path: string; reason: string; reasonI18n?: WireText }[];
  skipped: { path: string; reason: string; reasonI18n?: WireText }[];
  truncated: boolean;
  truncatedReason?: string;
  truncatedReasonI18n?: WireText;
}
const unsavedSkip = (): string => t('files.search.unsavedSkip');

/** Save current search fields and invalidate late replies when rebuilding the form after host capability changes. */
let searchLive: { remember(): void; abandon(): void } | null = null;
onHostFeaturesChange(() => {
  const state = current;
  if (state?.view === 'search' && alive(state)) {
    searchLive?.remember();
    searchLive?.abandon();
    renderSearch(state, false);
  }
  repaintTreesAfterChange(state?.folder ?? sidebarTree?.folder);
});
// Redraw open trees on remote input access changes to update add buttons and menus.
onInputOpenChange(() => {
  const state = current;
  if (state?.view === 'search' && alive(state)) {
    searchLive?.remember();
    searchLive?.abandon();
    renderSearch(state, false);
  }
  repaintTreesAfterChange(state?.folder ?? sidebarTree?.folder);
});

/** On capability or input changes redraw existing and mounted panel folders once per folder. */
function repaintTreesAfterChange(folder: string | undefined) {
  const folders = new Set<string>(folder ? [folder] : []);
  for (const inst of panelTrees.values()) if (!inst.dead) folders.add(inst.folder);
  for (const each of folders) repaintTrees(each);
}

function renderSearch(state: PanelState, focus = true) {
  const mem = searchMemory(state.folder);
  const mayWrite = () => true;
  const editable = hostSupports('project-edit') && mayWrite();
  // Recheck before sending because capabilities may have changed since rendering.
  const canEdit = () => hostSupports('project-edit') && mayWrite();
  const replaceOn = () => editable && canEdit() && mem.replaceOpen;
  const form = node('form', 'files-search');
  const input = node('input', 'files-search-input');
  input.type = 'search';
  input.placeholder = t('files.search.placeholder');
  input.value = mem.query;
  input.maxLength = 500;
  input.setAttribute('aria-label', t('files.search.aria'));
  const caseBox = node('label', 'files-search-opt');
  const caseInput = node('input');
  caseInput.type = 'checkbox';
  caseInput.checked = mem.caseSensitive;
  caseBox.append(caseInput, document.createTextNode(t('files.search.case')));
  const regexBox = node('label', 'files-search-opt');
  const regexInput = node('input');
  regexInput.type = 'checkbox';
  regexInput.checked = mem.regex;
  regexBox.append(regexInput, document.createTextNode(t('files.search.regex')));
  const go = button(replaceOn() ? t('files.search.preview') : t('files.search.find'), 'lair-handoff-open primary');
  go.type = 'submit';
  form.append(input, caseBox, regexBox, go);

  // Include and exclude fields, plus replacement only when the host advertises project-edit.
  const includeInput = node('input', 'files-search-input');
  includeInput.type = 'text';
  includeInput.placeholder = t('files.search.includePh');
  includeInput.value = mem.include;
  includeInput.setAttribute('aria-label', t('files.search.includeAria'));
  const excludeInput = node('input', 'files-search-input');
  excludeInput.type = 'text';
  excludeInput.placeholder = t('files.search.excludePh');
  excludeInput.value = mem.exclude;
  excludeInput.setAttribute('aria-label', t('files.search.excludeAria'));
  const replaceInput = node('input', 'files-search-input');
  replaceInput.type = 'text';
  replaceInput.placeholder = t('files.search.replacePh');
  replaceInput.value = mem.replacement;
  replaceInput.setAttribute('aria-label', t('files.search.replaceAria'));
  const all = button(t('files.search.replaceAll'), 'lair-handoff-open primary files-replace-all');
  all.disabled = true;
  const filtersToggle = button(t('files.search.filters'), 'files-search-toggle');
  const replaceToggle = button(t('files.search.replace'), 'files-search-toggle');
  const filters = node('div', 'files-search-extra');
  filters.append(includeInput, excludeInput);
  const replaceRow = node('div', 'files-search-extra');
  replaceRow.append(replaceInput, all);
  if (editable) {
    const toggles = node('div', 'files-search-toggles');
    toggles.append(filtersToggle, replaceToggle);
    form.append(toggles, filters, replaceRow);
  }
  const syncToggles = () => {
    filters.hidden = !(editable && mem.filtersOpen);
    replaceRow.hidden = !replaceOn();
    filtersToggle.setAttribute('aria-expanded', String(editable && mem.filtersOpen));
    replaceToggle.setAttribute('aria-expanded', String(replaceOn()));
    filtersToggle.classList.toggle('has-value', !mem.filtersOpen && Boolean(mem.include.trim() || mem.exclude.trim()));
    go.textContent = replaceOn() ? t('files.search.preview') : t('files.search.find');
  };
  syncToggles();

  const outcome = node('div', 'files-replace-outcome');
  const results = node('div', 'files-results');
  if (!replaceOn() && mem.hits) results.append(...hitNodes(state, mem.hits, mem.cut, mem.ms));
  const request = () => ({ query: input.value, caseSensitive: caseInput.checked, regex: regexInput.checked, include: includeInput.value.trim(), exclude: excludeInput.value.trim(), replacement: replaceInput.value });
  const remember = () => { Object.assign(mem, request(), { include: includeInput.value, exclude: excludeInput.value }); };
  const extra = (req: ReturnType<typeof request>) => ({ ...(canEdit() && req.include ? { include: req.include } : {}), ...(canEdit() && req.exclude ? { exclude: req.exclude } : {}) });

  // Show and remember only the latest search. Discard stale searches and previews.
  let asked = 0;
  let timer = 0;
  let loading = false;
  let applying = false;
  let preview: ReplacePreview | null = null;
  const staleTip = t('files.search.staleTip');
  const stale = () => timer !== 0 || loading;
  const syncAll = () => {
    const files = preview?.files ?? [];
    const matches = files.reduce((sum, file) => sum + file.matches.length, 0);
    all.textContent = preview ? t('files.search.replaceAllCount', { matches, files: files.length }) : t('files.search.replaceAll');
    const open = writeOpen();
    all.disabled = applying || stale() || !matches || Boolean(preview?.truncated) || !open;
    all.title = !open ? inputBlockReason() : stale() ? staleTip : preview?.truncated ? t('files.search.narrow', { reason: preview.truncatedReason ? wireLocal(preview.truncatedReasonI18n, preview.truncatedReason) : t('files.search.truncated') }) : '';
    results.classList.toggle('is-stale', stale());
    for (const btn of Array.from(results.querySelectorAll<HTMLButtonElement>('.files-replace-btn'))) {
      btn.disabled = applying || stale() || !open;
      btn.title = !open ? inputBlockReason() : stale() ? staleTip : btn.classList.contains('files-replace-one') ? t('files.search.replaceOne') : '';
    }
  };

  const runSearch = async () => {
    const req = request();
    if (!req.query.trim()) return;
    const ticket = ++asked;
    results.replaceChildren(node('p', 'lair-preview-notice', t('files.search.searching')));
    try {
      const found = await window.lair.projectFiles({ kind: 'search', folder: state.folder, query: req.query, caseSensitive: req.caseSensitive, regex: req.regex, ...extra(req) });
      if (!alive(state) || ticket !== asked) return;
      if (found.disabled === 'broad') {
        Object.assign(mem, { hits: [], cut: undefined, ms: undefined });
        results.replaceChildren(node('p', 'lair-preview-notice', broadOffText(state.folder)));
        return;
      }
      Object.assign(mem, { hits: found.hits ?? [], cut: found.cut, ms: found.ms });
      results.replaceChildren(...hitNodes(state, found.hits ?? [], found.cut, found.ms));
    } catch (reason) {
      if (alive(state) && ticket === asked) results.replaceChildren(node('p', 'lair-inline-error', t('files.search.failed', { reason: messageOf(reason) })));
    }
  };

  /** Set keepOutcome only for automatic refresh immediately after applying to show the result. Clear previous results when criteria change. */
  const runPreview = async (keepOutcome = false) => {
    const req = request();
    if (!req.query.trim() || !canEdit()) return;
    if (!keepOutcome) outcome.replaceChildren();
    const ticket = ++asked;
    loading = true;
    syncAll();
    results.replaceChildren(node('p', 'lair-preview-notice', t('files.search.findingReplace')));
    try {
      const found = await window.lair.projectFiles({ kind: 'replace', mode: 'preview', folder: state.folder, query: req.query, replacement: req.replacement,
        caseSensitive: req.caseSensitive, regex: req.regex, ...extra(req) });
      if (!alive(state) || ticket !== asked) return;
      if (found.disabled === 'broad') {
        loading = false;
        preview = null;
        results.replaceChildren(node('p', 'lair-preview-notice', broadOffText(state.folder)));
        syncAll();
        return;
      }
      const data = found.replacePreview;
      if (!data) throw new Error(t('files.search.previewMissing'));
      // Exclude files with unsaved changes in this window.
      const blocked = await unsavedUnder(state.folder, data.files.map(file => ({ rel: file.path })));
      if (!alive(state) || ticket !== asked) return;
      preview = {
        request: { query: req.query, replacement: req.replacement, regex: req.regex, caseSensitive: req.caseSensitive, include: req.include, exclude: req.exclude },
        files: data.files.filter(file => !blocked.has(file.path)),
        unsaved: data.files.filter(file => blocked.has(file.path)).map(file => ({ path: file.path, reason: unsavedSkip() })),
        skipped: data.skipped, truncated: data.truncated, truncatedReason: data.truncatedReason, truncatedReasonI18n: data.truncatedReasonI18n,
      };
      loading = false;
      renderPreview();
    } catch (reason) {
      if (!alive(state) || ticket !== asked) return;
      loading = false;
      preview = null;
      results.replaceChildren(node('p', 'lair-inline-error', t('files.search.previewFailed', { reason: messageOf(reason) })));
      syncAll();
    }
  };

  const showOutcome = (done: { path: string; count: number }[], skipped: { path: string; line?: number; reason: string; reasonI18n?: WireText }[]) => {
    const count = done.reduce((sum, item) => sum + item.count, 0);
    const text = done.length ? t('files.search.done', { files: done.length, count }) : t('files.search.none');
    toast(skipped.length ? t('files.search.doneSkippedToast', { text, n: skipped.length }) : text);
    const nodes: HTMLElement[] = [node('p', `lair-rule-status${done.length ? '' : ' is-error'}`, skipped.length ? t('files.search.doneSkippedLine', { text, n: skipped.length }) : t('files.search.doneLine', { text }))];
    if (skipped.length) {
      const list = node('details', 'files-replace-skipped');
      list.append(node('summary', '', t('files.search.skippedSummary', { n: skipped.length })));
      for (const item of skipped) list.append(node('div', 'files-replace-skip-row', `${item.path}${item.line ? `:${item.line}` : ''} · ${wireLocal(item.reasonI18n, item.reason)}`));
      nodes.push(list);
    }
    outcome.replaceChildren(...nodes);
  };

  const apply = async (picked: { file: ProjectReplacePreviewFile; matches: ProjectReplacePreviewFile['matches'] }[]) => {
    const base = preview;
    if (base && !applying && stale()) {
      outcome.replaceChildren(node('p', 'lair-rule-status is-error', t('files.search.refreshRetry')));
      return;
    }
    if (!base || applying || !canEdit() || !writeOpen()) return;
    applying = true;
    syncAll();
    let done: { path: string; count: number }[] = [];
    const skipped: { path: string; line?: number; reason: string; reasonI18n?: WireText }[] = [];
    try {
      // Recheck unsaved changes immediately before applying.
      const blocked = await unsavedUnder(state.folder, picked.map(item => ({ rel: item.file.path })));
      const targets = picked.filter(item => !blocked.has(item.file.path));
      for (const item of picked) if (blocked.has(item.file.path)) skipped.push({ path: item.file.path, reason: unsavedSkip() });
      // Discard the preview without sending if capabilities or criteria changed while waiting.
      const now = request();
      const same = preview === base && !stale() && now.query === base.request.query && now.replacement === base.request.replacement && now.regex === base.request.regex
        && now.caseSensitive === base.request.caseSensitive && now.include === base.request.include && now.exclude === base.request.exclude;
      if (!canEdit() || !same) {
        preview = null;
        results.replaceChildren(node('p', 'lair-preview-notice', t('files.search.condChanged')));
        applying = false;
        syncAll();
        return;
      }
      if (targets.length) {
        const req = base.request;
        const result = await window.lair.projectFiles({ kind: 'replace', mode: 'apply', folder: state.folder, query: req.query, replacement: req.replacement,
          caseSensitive: req.caseSensitive, regex: req.regex, ...extra(req),
          targets: targets.map(item => ({ path: item.file.path, version: item.file.version, matches: item.matches.map(({ line, start, end, text }) => ({ line, start, end, text })) })) });
        done = result.replaced?.files ?? [];
        skipped.push(...(result.replaced?.skipped ?? []));
      }
      showOutcome(done, skipped);
    } catch (reason) {
      outcome.replaceChildren(node('p', 'lair-inline-error', t('files.search.replaceFailed', { reason: messageOf(reason) })));
    } finally { applying = false; }
    if (done.length) {
      markTreeChanged(state.folder);
      recheckProjectFiles(state.folder, done.map(item => item.path));
    }
    // Refresh the preview after applying.
    if (alive(state) && input.value.trim() && replaceOn()) void runPreview(true); else syncAll();
  };

  const renderPreview = () => {
    syncAll();
    if (!preview) return;
    const files = preview.files;
    const total = files.reduce((sum, file) => sum + file.matches.length, 0);
    const nodes: HTMLElement[] = [node('p', 'files-results-count', files.length ? t('files.search.countFiles', { files: files.length, total }) + (preview.truncated ? t('files.search.cutShort') : '') : t('files.search.nothingToReplace'))];
    if (preview.truncated) nodes.push(node('p', 'files-replace-note', t('files.search.truncNote', { reason: preview.truncatedReason ? wireLocal(preview.truncatedReasonI18n, preview.truncatedReason) : t('files.search.truncated') })));
    const skipped = [...preview.unsaved, ...preview.skipped];
    if (skipped.length) {
      const list = node('details', 'files-replace-skipped');
      list.append(node('summary', '', t('files.search.skippedN', { n: skipped.length })));
      for (const item of skipped) list.append(node('div', 'files-replace-skip-row', `${item.path} · ${wireLocal(item.reasonI18n, item.reason)}`));
      nodes.push(list);
    }
    for (const file of files) {
      const group = node('section', 'files-hit-group');
      const title = node('div', 'files-hit-file');
      title.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${fileIcon(basename(file.path), undefined, 14)}</span>`);
      title.append(node('span', 'changes-file-path', ltr(file.path)), node('span', 'changes-count', String(file.matches.length)));
      const whole = button(t('files.search.wholeFile'), 'files-replace-btn files-replace-file');
      whole.addEventListener('click', () => { void apply([{ file, matches: file.matches }]); });
      title.append(whole);
      group.append(title);
      for (const match of file.matches) {
        const row = node('div', 'files-replace-match');
        const open = button('', 'files-hit');
        open.append(node('span', 'files-hit-line', String(match.line)), diffText(match));
        open.title = `${file.path}:${match.line}`;
        open.addEventListener('click', () => openFile(state.folder, file.path, open, match.line));
        const one = button(t('files.search.replace'), 'files-replace-btn files-replace-one');
        one.title = t('files.search.replaceOne');
        one.addEventListener('click', () => { void apply([{ file, matches: [match] }]); });
        row.append(open, one);
        group.append(row);
      }
      nodes.push(group);
    }
    results.replaceChildren(...nodes);
    syncAll();
  };

  const schedule = () => {
    remember();
    syncToggles();
    clearTimeout(timer);
    timer = 0;
    if (!replaceOn()) return;
    if (!input.value.trim()) { asked++; loading = false; preview = null; results.replaceChildren(); syncAll(); return; }
    timer = window.setTimeout(() => { timer = 0; void runPreview(); }, 400);
    syncAll();
  };
  for (const field of [input, includeInput, excludeInput, replaceInput]) field.addEventListener('input', schedule);
  for (const field of [caseInput, regexInput]) field.addEventListener('change', schedule);
  filtersToggle.addEventListener('click', () => {
    mem.filtersOpen = !mem.filtersOpen;
    syncToggles();
    if (mem.filtersOpen) includeInput.focus();
  });
  replaceToggle.addEventListener('click', () => {
    mem.replaceOpen = !mem.replaceOpen;
    clearTimeout(timer);
    timer = 0;
    asked++;
    loading = false;
    preview = null;
    syncToggles();
    outcome.replaceChildren();
    if (replaceOn()) {
      results.replaceChildren();
      syncAll();
      if (input.value.trim()) void runPreview(); else replaceInput.focus();
    } else results.replaceChildren(...(mem.hits ? hitNodes(state, mem.hits, mem.cut, mem.ms) : []));
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!input.value.trim()) return;
    remember();
    clearTimeout(timer);
    timer = 0;
    if (replaceOn()) void runPreview(); else void runSearch();
  });
  all.addEventListener('click', async () => {
    const shown = preview;
    if (!shown || all.disabled) return;
    const matches = shown.files.reduce((sum, file) => sum + file.matches.length, 0);
    const sure = await confirmDialog({ title: t('files.search.confirmTitle'), confirmLabel: t('files.search.replaceAll'), danger: true, defaultCancel: true,
      body: t('files.search.confirmBody', { files: shown.files.length, matches }) });
    if (!sure) return;
    if (preview !== shown) { toast(t('files.search.previewChanged')); return; }
    await apply(shown.files.map(file => ({ file, matches: file.matches })));
  });

  const head = node('div', 'changes-head');
  const where = node('span', 'changes-folder', ltr(state.folder));
  where.title = state.folder;
  head.append(where);
  searchLive = { remember, abandon: () => { asked++; loading = false; preview = null; } };
  projectTabs('search', state.folder);
  content().replaceChildren(head, form, outcome, results);
  if (replaceOn() && input.value.trim()) void runPreview();
  if (focus) requestAnimationFrame(() => { input.focus(); input.select(); });
  scheduleRender();
}

/** Strike deleted text and show replacement alongside. Subtract the clipped prefix length lineOffset from start and end. */
function diffText(match: ProjectReplacePreviewFile['matches'][number]): HTMLElement {
  const offset = match.lineOffset ?? 0;
  const text = match.lineText;
  const start = Math.max(0, Math.min(text.length, match.start - offset));
  const end = Math.max(start, Math.min(text.length, match.end - offset));
  let from = start > 40 ? start - 30 : 0;
  if ((text.charCodeAt(from) & 0xfc00) === 0xdc00) from++;
  const wrap = node('span', 'files-hit-text files-diff');
  wrap.append(document.createTextNode(`${from > 0 || offset > 0 ? '…' : ''}${text.slice(from, start).trimStart()}`), node('del', 'files-diff-del', text.slice(start, end)));
  if (match.after) wrap.append(node('ins', 'files-diff-ins', match.after));
  wrap.append(document.createTextNode(text.slice(end)));
  return wrap;
}

function hitNodes(state: PanelState, hits: ProjectSearchHit[], cut?: boolean, ms?: number): HTMLElement[] {
  if (!hits.length) return [node('p', 'lair-preview-notice', t('files.search.noHits'))];
  const byFile = new Map<string, ProjectSearchHit[]>();
  for (const hit of hits) { const list = byFile.get(hit.path) ?? []; list.push(hit); byFile.set(hit.path, list); }
  const nodes: HTMLElement[] = [node('p', 'files-results-count',
    t('files.search.hitCount', { files: byFile.size, hits: hits.length }) + (cut ? t('files.search.hitCut') : '') + (ms !== undefined ? ` · ${ms}ms` : ''))];
  for (const [path, list] of byFile) {
    const group = node('section', 'files-hit-group');
    const title = node('div', 'files-hit-file');
    title.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${fileIcon(basename(path), undefined, 14)}</span>`);
    title.append(node('span', 'changes-file-path', ltr(path)), node('span', 'changes-count', String(list.length)));
    group.append(title);
    for (const hit of list) {
      const row = button('', 'files-hit');
      row.append(node('span', 'files-hit-line', String(hit.line)), node('span', 'files-hit-text', hit.text.trim()));
      row.title = `${path}:${hit.line}`;
      row.addEventListener('click', () => openFile(state.folder, path, row, hit.line));
      group.append(row);
    }
    nodes.push(group);
  }
  return nodes;
}

// Quick Open (Cmd+P)

/** Close the floating Quick Open window when opening settings. */
export function closeQuickOpen(): void { document.querySelector('.quick-open-overlay')?.remove(); }

/** Floating Quick Open uses the focused pane's project folder if folder is absent. */
export function openQuickOpen(folder = projectFolder(focusedPane())) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  document.querySelector('.quick-open-overlay')?.remove();
  // End active pane drags because the overlay captures pointer events.
  endPaneGestures(true);
  const overlay = node('div', 'quick-open-overlay');
  const box = node('div', 'quick-open');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', t('files.quick.open'));
  const input = node('input', 'quick-open-input');
  input.type = 'text';
  input.placeholder = t('files.open.placeholder', { name: basename(folder) });
  input.setAttribute('aria-label', t('files.open.aria'));
  const list = node('div', 'quick-open-list');
  list.setAttribute('role', 'listbox');
  const note = node('p', 'quick-open-note', '');
  box.append(input, list, note);
  overlay.append(box);
  document.body.append(overlay);
  let files: string[] = [];
  let selected = 0;
  let timer = 0;
  let ticket = 0;
  let searchTimer = 0;
  const close = () => { clearTimeout(searchTimer); overlay.remove(); };
  const choose = (index: number) => {
    const path = files[index];
    if (!path) return;
    close();
    // Quick Open files start pinned.
    openFile(folder, path, document.getElementById('file-panel') ?? document.body, undefined, true);
  };
  const paint = (reveal = false) => {
    list.replaceChildren(...files.map((path, index) => {
      const item = button('', `quick-open-item${index === selected ? ' selected' : ''}`);
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === selected));
      item.insertAdjacentHTML('beforeend', `<span class="files-icon" aria-hidden="true">${fileIcon(basename(path), undefined, 14)}</span>`);
      const slash = path.lastIndexOf('/');
      item.append(node('span', 'quick-open-name', path.slice(slash + 1)), node('span', 'quick-open-dir', slash > 0 ? path.slice(0, slash) : ''));
      item.addEventListener('mousedown', event => { event.preventDefault(); choose(index); });
      return item;
    }));
    if (!reveal) return;
    // Scroll only when keyboard selection leaves the visible list.
    const row = list.querySelector<HTMLElement>('.selected');
    if (!row) return;
    const rowBox = row.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();
    if (rowBox.top < listBox.top || rowBox.bottom > listBox.bottom) row.scrollIntoView({ block: 'nearest' });
  };
  const query = async () => {
    const mine = ++ticket;
    clearTimeout(searchTimer);
    // Show search progress in the hint line after 250ms if still pending.
    searchTimer = window.setTimeout(() => { if (mine === ticket && overlay.isConnected) note.textContent = t('files.open.searching'); }, 250);
    try {
      const result = await window.lair.projectFiles({ kind: 'quick-open', folder, query: input.value });
      if (mine === ticket) clearTimeout(searchTimer);
      if (mine !== ticket || !overlay.isConnected) return;
      files = result.files ?? [];
      selected = 0;
      list.scrollTop = 0;
      if (result.disabled === 'broad') { note.textContent = broadOffText(folder); paint(); return; }
      note.textContent = files.length ? t('files.open.note', { total: result.total ?? files.length, shown: files.length, cut: Boolean(result.cut) }) : t('files.open.noMatch');
      paint();
    } catch (reason) {
      if (mine === ticket) { clearTimeout(searchTimer); note.textContent = t('files.open.listFailed', { reason: messageOf(reason) }); }
    }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(() => { void query(); }, 40); });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); selected = Math.min(files.length - 1, selected + 1); paint(true); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); selected = Math.max(0, selected - 1); paint(true); }
    else if (event.key === 'Enter') { event.preventDefault(); choose(selected); }
  });
  overlay.addEventListener('mousedown', event => { if (event.target === overlay) close(); });
  input.focus();
  void query();
}

/**
 * Resolve terminal output paths relative to the pane folder. Prefer paths relative to its containing registered project when inside it,
 * otherwise use pane-relative paths. Never open paths outside both.
 */
export const terminalFileHandler: TerminalFileHandler = {
  resolve(cwd, raw) {
    const slash = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');
    const path = raw.replace(/\\/g, '/');
    const absolute = /^([A-Za-z]:)?\//.test(path);
    const full = absolute ? path : `${slash(cwd)}/${path}`;
    // Preserve both leading slashes and server/share as the UNC root. Dropping empty segments breaks folder matching.
    const unc = /^\/\/[^/]+\/[^/]+/.exec(full)?.[0] ?? '';
    const out: string[] = [];
    for (const [index, part] of full.slice(unc.length).split('/').entries()) {
      if ((part === '' && index > 0) || part === '.') continue;
      if (part === '..') { if (out.length > 1) out.pop(); continue; }
      out.push(part);
    }
    const abs = unc + out.join('/');
    // Compare case-insensitively on macOS and Windows where case insensitivity is common.
    const fold = (text: string) => window.lair.hostPlatform === 'linux' ? text : text.toLowerCase();
    for (const folder of [projectOf(cwd)?.path, cwd]) {
      if (!folder) continue;
      const root = slash(folder);
      if (fold(abs).startsWith(`${fold(root)}/`)) return { folder, rel: abs.slice(root.length + 1) };
    }
    return null;
  },
  async exists(folder, rels) {
    return (await window.lair.projectFiles({ kind: 'exists', folder, paths: rels })).existing ?? [];
  },
  open(folder, rel, line, opener) { openFile(folder, rel, opener, line); },
};

/**
 * When sidebar expansion changes redraw the visible Files tool for that folder as a tree or empty state.
 * Show the empty state with a sidebar tree and the in-tab tree when collapsed.
 */
export function syncFilesTool(folder: string) {
  const state = current;
  if (!state || state.view !== 'files' || state.folder !== folder || !alive(state)) return;
  void openFiles(folder, document.body);
}

/** Discard hidden tree and search tool state each render. The viewer disposes editors. */
export function syncFiles() {
  const state = current;
  if (!state) return;
  if (!toolPanelCurrent(state.ticket)) current = null;
}

/** Block late tool replies when the file panel or another view covers the viewer. */
export function abandonFilesPanel() { current = null; }

// Tree creation, rename and deletion

/** Invalidate and reload both trees and Git marks after creation, rename, deletion or replacement. Backend clears Quick Open cache. */
function markTreeChanged(folder: string, paths: string[] = []) {
  refreshChangesNow();
  const tree = memory(folder);
  noteChanged(tree, paths);
  tree.pre.clear();
  staleMarks(tree);
  void refreshMarks(folder, tree);
}

function repaintTrees(folder: string) {
  for (const host of liveHosts(folder)) host.repaint();
}

function dropListings(tree: TreeMemory, path: string) {
  for (const key of [...tree.children.keys()]) if (key === path || key.startsWith(`${path}/`)) tree.children.delete(key);
}

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);

/** After creation expand ancestors and new directories, reload listings and redraw. Open new files pinned. */
function afterCreate(folder: string, base: string, path: string, dir: boolean) {
  const tree = memory(folder);
  const parts = path.split('/');
  const upper = dir ? parts.length : parts.length - 1;
  tree.children.delete(base);
  for (let count = base ? base.split('/').length : 0; count <= upper; count++) {
    const prefix = parts.slice(0, count).join('/');
    if (!prefix) continue;
    tree.children.delete(prefix);
    tree.expanded.add(prefix);
  }
  markTreeChanged(folder, [base, path]);
  repaintTrees(folder);
  if (!dir) openFile(folder, path, document.body, undefined, true);
}

function afterRename(folder: string, from: string, to: string, dir: boolean) {
  const tree = memory(folder);
  dropListings(tree, from);
  tree.children.delete(dirname(from));
  for (const path of [...tree.expanded]) if (under(path, from)) { tree.expanded.delete(path); tree.expanded.add(to + path.slice(from.length)); }
  const last = lastFiles.get(folder);
  if (last && under(last.path, from)) lastFiles.set(folder, { ...last, path: to + last.path.slice(from.length) });
  recentFiles.set(folder, (recentFiles.get(folder) ?? []).map(item => under(item.path, from) ? { ...item, path: to + item.path.slice(from.length) } : item));
  retargetProjectTabs(folder, from, to, dir);
  markTreeChanged(folder, [dirname(from), from, dirname(to), to]);
  repaintTrees(folder);
}

function afterTrash(folder: string, path: string, dir: boolean) {
  const tree = memory(folder);
  dropListings(tree, path);
  tree.children.delete(dirname(path));
  for (const open of [...tree.expanded]) if (under(open, path)) tree.expanded.delete(open);
  if (lastFiles.get(folder) && under(lastFiles.get(folder)!.path, path)) lastFiles.delete(folder);
  recentFiles.set(folder, (recentFiles.get(folder) ?? []).filter(item => !under(item.path, path)));
  closeProjectTabsUnder(folder, path, dir);
  markTreeChanged(folder, [dirname(path), path]);
  repaintTrees(folder);
}

// Inline editing

interface EditHandle { cancel(): void; /** Whether the input row remains mounted. It disappears with its tree. */ shown(): boolean }
let activeEdit: EditHandle | null = null;
/** Check for open inputs and close detached ones after events like tab switches following rejection so deferred updates can proceed. */
function editOpen(): boolean {
  if (activeEdit && !activeEdit.shown()) activeEdit.cancel();
  return activeEdit !== null;
}

interface EditOptions {
  depth: number; kind: 'file' | 'dir'; value: string; label: string;
  /** Insert the input row in place. */
  place(li: HTMLElement): void;
  /** Restore the original row on cancellation. */
  restore?(): void;
  /** Return a rejection reason while keeping input open, null for unchanged closure or undefined on success. */
  submit(raw: string): Promise<string | null | undefined>;
}

/** Edit the name inline. Enter commits, Esc cancels and blur commits nonempty input or cancels empty input. Ignore Enter and Esc during Korean composition. */
function openEdit(options: EditOptions) {
  activeEdit?.cancel();
  const li = node('li', 'files-row files-edit-row');
  rowInfo.set(li, { kind: 'note', depth: options.depth, chain: [], key: '', open: false });
  const indent = `${6 + options.depth * 14}px`;
  const line = node('div', 'files-edit');
  line.style.paddingLeft = indent;
  line.insertAdjacentHTML('beforeend', `<span class="files-caret" aria-hidden="true"></span><span class="files-icon" aria-hidden="true">${options.kind === 'dir' ? icon('folder', 14) : fileIcon(options.value || 'file', undefined, 14)}</span>`);
  const input = node('input', 'files-edit-input');
  input.type = 'text';
  input.value = options.value;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('aria-label', options.label);
  line.append(input);
  const problem = node('p', 'files-edit-error');
  problem.hidden = true;
  problem.setAttribute('role', 'alert');
  problem.style.paddingLeft = `calc(${indent} + 34px)`;
  li.append(line, problem);
  options.place(li);
  let done = false;
  let busy = false;
  let rejected = '';
  const finish = (restore: boolean) => {
    if (done) return;
    done = true;
    li.remove();
    if (activeEdit === handle) activeEdit = null;
    if (restore) options.restore?.();
    // Run deferred automatic refresh once per folder.
    if (!activeEdit && deferredRefresh.size) { const folders = [...deferredRefresh]; deferredRefresh.clear(); for (const folder of folders) void refreshFolderTrees(folder, true); }
  };
  const handle: EditHandle = { cancel: () => finish(true), shown: () => li.isConnected };
  activeEdit = handle;
  const fail = (text: string) => {
    problem.textContent = text;
    problem.hidden = false;
    input.setAttribute('aria-invalid', 'true');
  };
  const commit = async (fromBlur: boolean) => {
    if (done || busy) return;
    const raw = input.value;
    if (!raw.trim()) { if (fromBlur) finish(true); else fail(t('files.name.required')); return; }
    if (fromBlur && raw === rejected) return;
    busy = true;
    input.readOnly = true;
    let reason: string | null | undefined;
    try { reason = await options.submit(raw); } catch (error) { reason = messageOf(error); }
    busy = false;
    input.readOnly = false;
    if (done) return;
    if (reason === undefined) { finish(false); return; }
    if (reason === null) { finish(true); return; }
    rejected = raw;
    fail(reason);
    if (!fromBlur) input.focus();
  };
  input.addEventListener('input', () => { problem.hidden = true; input.removeAttribute('aria-invalid'); });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void commit(false); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!busy) finish(true); }
  });
  input.addEventListener('blur', () => {
    if (done || busy) return;
    if (!li.isConnected) { finish(false); return; }
    void commit(true);
  });
  input.focus();
  const dot = options.value.lastIndexOf('.');
  if (options.kind === 'file' && dot > 0) input.setSelectionRange(0, dot); else input.select();
  li.scrollIntoView({ block: 'nearest' });
}

/** Open a creation field in base (empty for project root), expanding collapsed folders first. */
async function startCreate(host: TreeHost, base: string, dir: boolean, chain?: string[]) {
  if (!hostSupports('project-edit') || !host.alive()) return;
  activeEdit?.cancel();
  const tree = memory(host.folder);
  if (base && !tree.expanded.has(base)) await expandFolder(host.folder, base, chain?.includes(base) ? chain : [base]);
  const list = host.list();
  if (!host.alive() || !list) return;
  let anchor: HTMLElement | null = null;
  let depth = 0;
  if (base) {
    anchor = findRow(list, base);
    if (!anchor) return;
    depth = rowInfo.get(anchor)!.depth + 1;
  }
  openEdit({
    depth, kind: dir ? 'dir' : 'file', value: '', label: dir ? t('files.name.newDir') : t('files.name.newFile'),
    place: li => { if (anchor) anchor.after(li); else list.prepend(li); },
    submit: async raw => {
      // A trailing slash creates a folder. Internal slashes create nested directories.
      const trailing = raw.trim().endsWith('/');
      const clean = raw.trim().replace(/\/+$/, '');
      if (!clean) return t('files.name.required');
      const asDir = dir || trailing;
      const rel = base ? `${base}/${clean}` : clean;
      const result = await window.lair.projectFiles({ kind: 'create', folder: host.folder, path: rel, dir: asDir });
      const made = result.created ?? { path: rel, dir: asDir };
      afterCreate(host.folder, base, made.path, made.dir);
      return undefined;
    },
  });
}

/** Reason unsaved changes block the operation. */
function blockedReason(blocked: Map<string, string>, kind: 'rename' | 'trash'): string {
  const name = [...blocked.values()][0];
  return t(`files.blocked.${kind}`, { name });
}

function startRename(host: TreeHost, row: HTMLElement) {
  const info = rowInfo.get(row);
  if (!info?.entry || !hostSupports('project-edit') || !host.alive()) return;
  if (info.kind === 'link') return;
  if (info.chain.length > 1) { toast(t('files.merged.rename')); return; }
  const folder = host.folder;
  const from = info.entry.path;
  const name = info.entry.name;
  const dir = info.kind === 'dir';
  const parent = dirname(from);
  openEdit({
    depth: info.depth, kind: dir ? 'dir' : 'file', value: name, label: t('files.name.renameLabel', { name }),
    place: li => { row.style.display = 'none'; row.after(li); },
    restore: () => { row.style.display = ''; row.querySelector<HTMLElement>('.files-row-main')?.focus(); },
    submit: async raw => {
      const next = raw.trim();
      if (hasSeparator(next)) return t('files.name.slash');
      if (next === name) return null;
      return renameLocked(folder, from, parent, next, dir);
    },
  });
}

/** Shared inline and dialog separator check since renaming must stay within one directory. */
const hasSeparator = (name: string): boolean => /[\\/]/.test(name);

/**
 * Tree and renameProjectPath lock open tabs at the path until completion. Move tabs on success and unlock on failure.
 * Return a reason for unsaved edits or undefined on success. Throw request failures.
 */
async function renameLocked(folder: string, from: string, parent: string, next: string, dir: boolean): Promise<string | undefined> {
  const unlock = lockProjectTabs(folder, from, dir);
  try {
    const blocked = await unsavedUnder(folder, [{ rel: from, dir }]);
    if (blocked.size) return blockedReason(blocked, 'rename');
    const to = parent ? `${parent}/${next}` : next;
    const result = await window.lair.projectFiles({ kind: 'rename', folder, from, to });
    afterRename(folder, result.renamed?.from ?? from, result.renamed?.to ?? to, dir);
    return undefined;
  } finally { unlock(); }
}

async function startTrash(host: TreeHost, row: HTMLElement) {
  const info = rowInfo.get(row);
  if (!info?.entry || !hostSupports('project-trash') || !host.alive()) return;
  if (info.chain.length > 1) { toast(t('files.merged.trash')); return; }
  const { path, name } = info.entry;
  // Search only the clicked tree to avoid dimming matching relative paths in other folders.
  await runTrash(host.folder, path, name, info.kind === 'dir', info.kind === 'link', () => host.list()?.querySelector<HTMLElement>(`.files-row-main[data-path="${CSS.escape(path)}"]`));
}

/**
 * Tree rows and trashProjectPath check unsaved edits, confirm, recheck immediately, request and call afterTrash. Return true if moved.
 * Never move a file twice. Dim only during pre-confirmation checks and the post-confirmation request.
 */
async function runTrash(folder: string, path: string, name: string, dir: boolean, link: boolean, row: () => HTMLElement | null | undefined): Promise<boolean> {
  const key = trashKey(folder, path);
  if (trashBusy.has(key)) return false;
  const busy = createBusy(row, { look: 'dim' });
  trashBusy.set(key, busy);
  let moved = false;
  try {
    await busy.run(async step => {
      const early = await step('', trashBlocked(folder, path, dir, link));
      if (early) { toast(early, 6000); return; }
      const sure = await confirmDialog({
        title: link ? t('files.trash.titleLink') : dir ? t('files.trash.titleDir') : t('files.trash.titleFile'),
        body: link ? t('files.trash.bodyLink', { name })
          : dir ? t('files.trash.bodyDir', { name })
            : t('files.trash.bodyFile', { name }),
        confirmLabel: t('files.trash.confirm'), danger: true, defaultCancel: true,
      });
      if (!sure) return;
      // Recheck immediately before requesting.
      const late = await step('', trashBlocked(folder, path, dir, link));
      if (late) { toast(late, 6000); return; }
      moved = await sendTrash(folder, path, dir, step);
    }, { manual: true });
  } finally { trashBusy.delete(key); }
  return moved;
}

/** Reason unsaved edits prevent trashing, empty if allowed. Always empty for links without text. */
async function trashBlocked(folder: string, path: string, dir: boolean, link: boolean): Promise<string> {
  if (link) return '';
  const blocked = await unsavedUnder(folder, [{ rel: path, dir }]);
  return blocked.size ? blockedReason(blocked, 'trash') : '';
}

/** Request trashing and report the result. True if moved. */
async function sendTrash(folder: string, path: string, dir: boolean, step: BusyStep): Promise<boolean> {
  try {
    const result = await step('', window.lair.projectFiles({ kind: 'trash', folder, path }));
    if (result.trashed) {
      afterTrash(folder, path, dir);
      toast(t('files.trash.done'), 5000);
      return true;
    }
    toast(result.reason || t('files.trash.failed'), 6000);
  } catch (reason) { toast(t('files.trash.moveFailed', { reason: messageOf(reason) }), 6000); }
  return false;
}

// Rename and trash outside the tree for working folder rows and viewer project files

/** Resolve name and type for relPath from the parent listing first. Read only that parent once if needed. Return null if missing. */
async function findEntry(folder: string, relPath: string): Promise<ProjectFileEntry | null> {
  const parent = dirname(relPath);
  const known = memory(folder).children.get(parent) ?? await readListing(folder, parent);
  if ('error' in known) return null;
  return known.entries.find(entry => entry.path === relPath) ?? null;
}

/** Before external actions explain noneditable folders or disabled remote input and return false. Tree menus perform equivalent checks. */
function outsideEditAllowed(folder: string): boolean {

  if (writeOpen()) return true;
  toast(inputBlockReason() || contextText('contextMenu.blocked.busy'));
  return false;
}

/** Restore focus to the triggering button after rename or trash unless a redraw removed it. */
const refocus = (opener?: HTMLElement) => { if (opener?.isConnected) opener.focus({ preventScroll: true }); };

/**
 * Prompt for a new name at project-relative relPath. Follow tree checks for capabilities and reject separators,
 * lock tabs, check unsaved edits, request and call afterRename. True on success, false on cancellation, blocking or failure. Notify reasons.
 */
export async function renameProjectPath(folder: string, relPath: string, opener?: HTMLElement): Promise<boolean> {
  if (!relPath || !hostSupports('project-edit') || !outsideEditAllowed(folder)) return false;
  let done = false;
  try {
    const entry = await findEntry(folder, relPath);
    if (!entry) { toast(t('files.path.missing')); return false; }
    if (entry.kind === 'link') return false;
    const dir = entry.kind === 'dir';
    const name = entry.name;
    const parent = dirname(relPath);
    const next = await promptModal({
      title: t('files.rename.title', { name }), value: name, confirmLabel: t('files.rename.confirm'), maxLength: 255,
      validate: raw => hasSeparator(raw.trim()) ? t('files.name.slash') : '',
    });
    if (next === null || next === name) return false;
    try {
      const reason = await renameLocked(folder, relPath, parent, next, dir);
      if (reason) { toast(reason, 6000); return false; }
      done = true;
    } catch (reason) { toast(t('files.rename.failed', { reason: messageOf(reason) }), 6000); }
    return done;
  } finally { refocus(opener); }
}

/**
 * Trash project-relative relPath with tree confirmation by file, directory or link and recheck unsaved edits after confirmation. True if moved.
 */
export async function trashProjectPath(folder: string, relPath: string, opener?: HTMLElement): Promise<boolean> {
  if (!relPath || !hostSupports('project-trash') || !outsideEditAllowed(folder)) return false;
  try {
    const entry = await findEntry(folder, relPath);
    if (!entry) { toast(t('files.path.missing')); return false; }
    return await runTrash(folder, relPath, entry.name, entry.kind === 'dir', entry.kind === 'link', () => {
      for (const host of liveHosts(folder)) { const row = host.list()?.querySelector<HTMLElement>(`.files-row-main[data-path="${CSS.escape(relPath)}"]`); if (row) return row; }
      return null;
    });
  } finally { refocus(opener); }
}

/** Track pending trash operations by folder and path. Ignore duplicates and dim via treeRow. */
const trashBusy = new Map<string, Busy>();
const trashKey = (folder: string, path: string): string => `${folder}\0${path}`;

// Context menus and keyboard shortcuts

/** Live sidebar or right files tree rendering this list. Both share buildTree markup. */
function hostOfList(list: Element): TreeHost | null {
  for (const host of [...treeInstances().map(inst => inst.host), current?.host]) if (host?.alive() && host.list() === list) return host;
  return null;
}

/** Chat attachment blocking reason matching panels.ts attachBlockReason and attachShownFile. Undefined if allowed. */
function attachBlockedReason(folder: string, rel: string): string | undefined {
  if (app.backendUnavailable || app.restarting || !app.panes.length) return contextText('contextMenu.blocked.busy');
  if (!inputOpen()) return inputBlockReason() || contextText('contextMenu.blocked.busy');
  const pane = focusedPane();
  if (pane.terminal) return fpText('filePreview.attach.terminal');
  const base = paneFolder(pane);
  if (!base || !insideFolder(joinFolder(folder, rel), base)) return fpText('filePreview.attach.outside', { folder: base ? basename(base) : '' });
  return undefined;
}

/**
 * File tree menu builder accepts a row button (.files-row-main[data-path]) or background list (ul.files-tree).
 * Hide unsupported or noneditable actions. Dim view-only restrictions with reasons. Return null if empty.
 */
export function treeMenuGroups(el: Element): MenuGroup[] | null {
  const root = el.matches('ul.files-tree');
  const host = hostOfList(root ? el : el.closest('ul.files-tree') ?? el);
  if (!host) return null;
  const row = root ? null : el.closest<HTMLElement>('li.files-row');
  const info = row ? rowInfo.get(row) : undefined;
  if (row && (!info?.entry || info.kind === 'note')) return null;
  const folder = host.folder;
  const canEdit = hostSupports('project-edit');
  const block = writeOpen() ? undefined : (inputBlockReason() || contextText('contextMenu.blocked.busy'));
  if (!row || !info) {
    if (!canEdit) return null;
    return [[
      { label: `${t('files.menu.newFile')}…`, disabled: block, run: () => { void startCreate(host, '', false); } },
      { label: `${t('files.menu.newFolder')}…`, disabled: block, run: () => { void startCreate(host, '', true); } },
    ]];
  }
  const entry = info.entry!;
  // Append surface-specific groups after the three shared file-menu.ts groups.
  const spec = treeFileSpec(host, row, info);
  const groups: MenuGroup[] = spec ? fileMenuGroups(spec) : [];
  if (info.kind === 'link') return groups.length ? groups : null;
  const opener = row.querySelector<HTMLElement>('.files-row-main') ?? row;
  if (info.kind === 'dir') {
    const rel = info.chain[info.chain.length - 1];
    if (canEdit) groups.push([
      { label: `${t('files.menu.newFile')}…`, disabled: block, run: () => { void startCreate(host, rel, false, info.chain); } },
      { label: `${t('files.menu.newFolder')}…`, disabled: block, run: () => { void startCreate(host, rel, true, info.chain); } },
    ]);
    // Offer transfer only when another computer is connected.
    const send = transferFolderMenuGroup(joinFolder(folder, rel));
    if (send.length) groups.push(send);
  } else {
    // File history opens the changed files panel in history mode for this file's commits. Read-only access needs no host capability check.
    groups.push([
      { label: t('files.menu.history'), run: () => { void openChanges(folder, opener, undefined, { history: { file: entry.path } }); } },
      { label: t('files.menu.versions'), run: () => { void openChanges(folder, opener, undefined, { versions: { file: entry.path } }); } },
    ]);
    // Document processing accepts readable formats only. Add by reference within the project folder.
    const project = SOURCE_EXT.test(entry.name) ? projectOf(folder) : undefined;
    if (project) groups.push([{ label: t('files.menu.asSource'), run: () => { void addAsSource(project.id, folder, entry.path, entry.name); } }]);
  }
  return groups.length ? groups : null;
}

/**
 * Shared tree row file menu description for treeMenuGroups and rowKey.
 * Omit unsupported actions and rename or trash in noneditable folders. Retain view-only restrictions with reasons.
 */
function treeFileSpec(host: TreeHost, row: HTMLElement, info: RowInfo): FileMenuSpec | null {
  const entry = info.entry;
  if (!entry || info.kind === 'note') return null;
  const folder = host.folder;
  const folderOk = true;
  const block = writeOpen() ? undefined : (inputBlockReason() || contextText('contextMenu.blocked.busy'));
  // Block rename and deletion on compact rows. Create files and folders in the innermost directory.
  const mergedBlock = info.chain.length > 1 ? t('files.menu.folderViewOnly') : block;
  const trash: FileMenuAction | undefined = hostSupports('project-trash') && folderOk
    ? { run: () => { void startTrash(host, row); }, block: info.kind === 'link' ? block : mergedBlock } : undefined;
  if (info.kind === 'link') return trash ? { name: '', trash, keys: true } : null;
  const dir = info.kind === 'dir';
  const rel = dir ? info.chain[info.chain.length - 1] : entry.path;
  const opener = row.querySelector<HTMLElement>('.files-row-main') ?? row;
  return {
    name: basename(rel), dir, rel, abs: joinFolder(folder, rel), keys: true,
    ...(dir ? {} : favoriteSpec(focusedPane().showingNew ? undefined : focusedPane().sessionId, joinFolder(folder, rel))),
    open: { folder, path: rel, source: 'files' },
    ...(dir ? {} : {
      preview: { run: () => { if (host.alive()) host.open(entry.path, opener); } },
      attach: { block: attachBlockedReason(folder, rel), run: () => { void attachWorkspacePath(focusedPane(), joinFolder(folder, rel)).then(ok => { if (ok) focusComposer(); scheduleRender(); }); } },
    }),
    ...(hostSupports('project-edit') && folderOk ? { rename: { run: () => startRename(host, row), block: mergedBlock } } : {}),
    ...(trash ? { trash } : {}),
  };
}

/** Supported project resource formats match backend readers. */
const SOURCE_EXT = /\.(pdf|docx|xlsx|csv|tsv|txt|md|markdown|png|jpe?g|webp|gif|bmp|tiff?)$/i;

async function addAsSource(projectId: string, folder: string, rel: string, name: string) {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  const path = `${folder.replace(/[\\/]+$/, '')}${separator}${rel.split('/').join(separator)}`;
  if (sourceAdding.has(path)) return;
  sourceAdding.add(path);
  try {
    await window.lair.request({ kind: 'source-change', action: 'add', projectId, path });
    toast(t('files.menu.sourceAdded', { name }));
  } catch (reason) { toast(messageOf(reason)); } finally { sourceAdding.delete(path); }
}

/** Paths currently being added as resources. Ignore duplicate clicks. */
const sourceAdding = new Set<string>();

/** onFileRowKey in file-menu.ts handles focused row shortcuts for default app, file manager, path copying, F2 rename and trash. */
function rowKey(host: TreeHost, row: HTMLElement, event: KeyboardEvent) {
  const info = rowInfo.get(row);
  if (!info?.entry || info.kind === 'note') return;
  onFileRowKey(event, treeFileSpec(host, row, info));
}

/** Show tree header creation icons only if the host advertises project-edit. */
function newButtons(className: string, hostOf: () => TreeHost | undefined, folder?: string): HTMLButtonElement[] {
  if (!hostSupports('project-edit')) return [];
  const open = writeOpen();
  return ([['file', t('files.menu.newFile'), false], ['folder', t('files.menu.newFolder'), true]] as const).map(([glyph, label, dir]) => {
    const add = node('button', className);
    add.type = 'button';
    add.title = open ? t('files.menu.rootTitle', { label }) : inputBlockReason();
    add.disabled = !open;
    add.setAttribute('aria-label', label);
    add.innerHTML = `${icon(glyph, undefined, 'ic-inline')}<span class="tree-new-plus" aria-hidden="true">+</span>`;
    add.addEventListener('click', event => {
      event.stopPropagation();
      const host = hostOf();
      if (host?.alive()) void startCreate(host, '', dir);
    });
    return add;
  });
}

/** Sidebar files header buttons for new files and folders. */
export function sidebarNewButtons(folder: string): HTMLButtonElement[] {
  return newButtons('sidebar-section-btn tree-new-btn', () => sidebarTree?.folder === folder ? sidebarTree.host : undefined, folder);
}

/**
 * The #project-tree-head context and overflow menus reuse former header actions for file and folder creation, Git, search, Quick Open and package view.
 * Refresh stays in the header. Return null without a mounted sidebar tree when collapsed or folderless.
 */
export function sidebarTreeHeadGroups(head: Element): MenuGroup[] | null {
  const folder = sidebarTree?.folder;
  if (!folder || !(head instanceof HTMLElement)) return null;
  const groups: MenuGroup[] = [];
  if (hostSupports('project-edit')) {
    const block = writeOpen() ? undefined : inputBlockReason();
    const create = (dir: boolean) => { const host = sidebarTree?.folder === folder ? sidebarTree.host : undefined; if (host?.alive()) void startCreate(host, '', dir); };
    groups.push([
      { label: `${t('files.menu.newFile')}…`, icon: 'file', disabled: block, run: () => create(false) },
      { label: `${t('files.menu.newFolder')}…`, icon: 'folder', disabled: block, run: () => create(true) },
    ]);
  }
  groups.push([
    { label: sidebarText('sidebar.projects.menu.changes'), icon: 'git-branch', run: () => { openGit(folder, head); } },
    { label: sidebarText('sidebar.section.searchContent', { key: KEYS.searchFiles }), icon: 'binoculars', run: () => openProjectPanel(folder, head, 'search') },
    { label: sidebarText('sidebar.section.quickOpen', { key: KEYS.quickOpen }), icon: 'magnifying-glass', run: () => openQuickOpen(folder) },
  ]);
  groups.push([{ label: gitText(packages ? 'git.view.packOn' : 'git.view.packOff'), icon: 'package', run: () => setPackages(!packages) }]);
  return groups;
}

/** Package view state for the command-handlers.ts active indicator. */
export function packageViewOn(): boolean { return packages; }
/** Select folder (false) or package (true) view matching the header toggle. */
export function setPackageView(on: boolean): void { setPackages(on); }
