// The Changes tab in the right file panel stacks diffs for the open folder in one scrollable view.
// Select this turn, all unstaged changes or staged changes at the top. Jump by file label and stage, revert or mark each file as viewed.
// Run Git only while the panel is open. Load the editor on first diff and read diffs only near the viewport.
import type { HistoryAction, FileVersionLine, FileVersionList, FileVersionView, BaseChanges, BaseFileView, ChangeEntry, ChangeGroup, ChangesList, ChangesResult, ChangeView, CommitDetail, CommitFile, ExternalEditor, FileHistoryItem, GithubCheck, GithubPrDraft, GithubPrRecord, GithubReadResult, GithubStatus, HistoryCommit, HistoryList, VersionImageSide } from '../shared/contracts.js';
import type { CodeViewApi, MergeHandle } from './code-view/api.js';
import { fileIcon, icon } from './icon-render.js';
import { confirmDialog, dismissModal, isTopModal, onModalDismiss, openModal, showSheet, toast } from './modals.js';
import { beginToolTab, closeProjectTabsUnder, continueGitTab, openProjectFile, toolPanelCurrent } from './panels.js';
import { app, focusedPane, isTemporarySession, noFolderChatAt, openSession, openShellTerminal, paneFolder, paneSession, peekPane, refreshPane, scheduleRender, sessionExists } from './state.js';
import { engineDisplayName } from './engine-label.js';
import { jumpToTurn } from './file-library.js';
import { isWebClient } from './web-notify.js';
import { GUEST_FEATURE_REMOTE_EDITOR, GUEST_FEATURE_VERSION_COPY } from '../remote/shared.js';
import { basename, formatRelativeTime, messageOf, node } from './util.js';
import { panelSeg } from './panel-kit.js';
import { appendToComposer, createSessionFor, focusComposer, quoteParts, quoteToComposer, reviewTarget } from './composer.js';
import { closeContextMenuIfDetached, closeContextMenuIn, isContextMenuOpen, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { openPopover, popoverGeneration, type PopoverHandle } from './popover.js';
import { askItem, copyText, draftTarget, editorItem, insertDraft, revealItem, type DraftTarget } from './context-menu-actions.js';
import { commentsIn, insertable, loseMissing, lostIn, markInserted, mountBoard, onReviewChange, reattach, removeComment, reviewText, unverify, type ReviewBoard } from './review-comments.js';
import { addLiveEditor, drafts, pathWithin, unsavedEditPaths } from './edit-drafts.js';
import { KEYS, MAC_KEYS } from './keys.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { inputBlockReason, inputOpen, onInputOpenChange, onInputOpenChangeFor, remoteGuestWindow } from './view-only.js';
import { forgetRemoteRead } from './git-remote-read.js';
import { confirmAndPush, gitHeader, refreshHeaderSync } from './git-panel.js';
import { refreshSidebarHistory } from './sidebar.js';
import { graphRowSvg, graphWidth, laneColor, layoutGraph } from './history-graph.js';
import { baseLabel, openBranchWindow, worktreeForFolder, worktreeOf } from './worktree-ui.js';
import { openCheckLogPreview, reviewsSection } from './github-issues.js';
import { t as gitText } from '../shared/i18n/git.js';
import { t } from '../shared/i18n/changes.js';
import { uiLocale } from '../shared/i18n/core.js';
import { screenCodeOf, wireLocal, type WireText } from '../shared/i18n/wire.js';
import { isLegacyPrHeadChanged } from './backend-text.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as gitMenuText } from '../shared/i18n/context-menu-git.js';
import { markOf, paintGitMark } from './git-mark.js';
import { EDITOR_KEY, editorLabel } from './external-editor.js';

/** Look up labels when translating since the UI language is unknown at module load. */
function lazy<K extends string>(read: { [P in K]: () => string }): Record<K, string> & Partial<Record<string, string>> {
  const out = {} as Record<K, string> & Partial<Record<string, string>>;
  for (const key of Object.keys(read) as K[]) Object.defineProperty(out, key, { get: read[key], enumerable: true });
  return out;
}

const KIND_LABEL = lazy<ChangeEntry['kind']>({ added: () => t('changes.kind.added'), deleted: () => t('changes.kind.deleted'), modified: () => t('changes.kind.modified'), conflict: () => t('changes.kind.conflict') });
const GROUP_LABEL = lazy<ChangeGroup>({ unstaged: () => t('changes.group.unstaged'), staged: () => t('changes.group.staged') });
/** Minimum interval between list refreshes on window focus, matching the 10-second branch refresh interval. */
const FOCUS_REFRESH_MS = 10_000;
/** Interval for checking ref changes while history is visible. */
const HISTORY_PROBE_MS = 30_000;
/** Start collapsed above this combined count of added and removed lines. */
const BIG_LINES = 800;
/** Show up to this many file labels, then use a collapsible list. */
const CHIP_MAX = 8;
/** Viewed markers map folders to scoped file keys to revisions at marking time. */
const VIEWED_KEY = 'lair-next.changes-viewed.v1';

export type ChangesScope = 'turn' | 'unstaged' | 'staged';
/** Turn opened from a result card. paths contains absolute paths changed that turn and label is the request prefix. */
export interface ChangesTurn { sessionId: string; turnId: string; paths: string[]; label?: string }
/** base opens a worktree conversation's changes against its base. */
/** history opens history, optionally for file relative to the open folder. */
/** versions opens one file's revisions. file is relative to the open folder. */
/** pr opens the PR pane when clicking the PR chip. */
/** compare supplies a model comparison conversation ID. Use its pre-request state instead of inferring from open panes. */
/** plain explicitly restores the list and skips the folder's last base comparison. */
/** last supplies the folder's last view from panel state only without explicit base, history, pr or compare. */
/** delegation shows a write candidate's result against its starting state using the base comparison layout. */
export interface ChangesDelegation { sessionId: string; delegationId: string; attemptId: string; index: number }
export interface ChangesOpen { delegation?: ChangesDelegation; scope?: ChangesScope; turn?: ChangesTurn; base?: boolean; history?: { file?: string }; versions?: { file: string; turnId?: string }; pr?: boolean; compare?: string; last?: ChangesLastView; plain?: boolean }
/** Save the current view kind (unstaged, staged or turn list, base comparison or comparison branch) and restore only that kind's state. */
export type ChangesViewKind = 'list' | 'base' | 'compare' | 'versions';
/** Remember only base comparisons per folder by worktree ID and original folder instead of path text. History and PR targets change frequently. */
export interface ChangesLastView { mode: 'base'; worktreeId: string; sourceRoot: string }
/** Saved Changes view shared by panel state and the file viewer's Changes tab. */
export interface ChangesViewMemo { scope?: ChangesScope; turn?: ChangesTurn; compare?: string; last?: ChangesLastView; view?: ChangesViewKind; /** File relative to the open folder when view is versions. */ versionsFile?: string }

/**
 * Restore worktree state only for base and branch ID only for compare. Preserve existing fields for older state without a kind.
 * Use the same restore rules for panel state and the Changes tool tab, which could lose its kind when saved under the file viewer.
 */
export function changesOpenFromMemo(found: ChangesViewMemo): ChangesOpen {
  const list = { ...(found.scope ? { scope: found.scope } : {}), ...(found.turn ? { turn: found.turn } : {}) };
  if (found.view === 'base') return { ...(found.turn ? { turn: found.turn } : {}), ...(found.last ? { last: found.last } : { base: true }) };
  if (found.view === 'versions' && found.versionsFile) return { versions: { file: found.versionsFile } };
  if (found.view === 'compare') return { ...list, ...(found.compare ? { compare: found.compare } : {}) };
  if (found.view === 'list') return { ...list, plain: true };
  return { ...list, ...(found.compare ? { compare: found.compare } : {}), ...(found.last ? { last: found.last } : {}) };
}
const SCOPE_LABEL = lazy<ChangesScope>({ turn: () => t('changes.scope.turn'), unstaged: () => t('changes.scope.unstaged'), staged: () => t('changes.scope.staged') });

/** File in scope. A missing entry means the file changed this turn but has no remaining changes. */
interface Item { key: string; abs: string; rel: string; entry?: ChangeEntry; stagedOnly?: boolean; alsoStaged?: boolean }
interface Section extends Item {
  root: HTMLElement;
  body: HTMLElement;
  status: HTMLElement;
  mark: HTMLElement;
  viewed?: HTMLInputElement;
  save?: HTMLButtonElement;
  chip?: HTMLElement;
  collapsed: boolean;
  big: boolean;
  view?: ChangeView;
  reading?: Promise<ChangeView | undefined>;
  versioning?: Promise<ChangeView | undefined>;
  seenFileVersion?: string;
  /** Pending viewed revision check. True if the revision was read. */
  viewCheck?: Promise<boolean>;
  loading?: Promise<void>;
  handle?: MergeHandle;
  /** Line comments include the editor's comment box and pinned comments. */
  board?: ReviewBoard;
  removeLive?: () => void;
  busy: boolean;
  done: boolean;
  /** Original revision of a draft loaded against a different revision. Block saving until the user keeps edits or reloads. */
  stale?: string;
  /** Notice to show on the new diff after transferring edits to a draft on failure (reloadOrKeep). Clear once loaded. */
  note?: string;
}
interface Top { el: HTMLElement; status: HTMLElement; notice: HTMLElement; commit?: HTMLElement; scope: HTMLElement; chips: HTMLElement; review?: HTMLElement; reviewSig?: string }
interface PanelState {
  folder: string;
  ticket: number;
  /** Accept a render target so the right panel content can move to the center pane. */
  host: HTMLElement;
  scope: ChangesScope;
  turn?: ChangesTurn;
  list?: ChangesList;
  /** list holds the cached last response and has yet to be revalidated for this opening. */
  fromCache?: boolean;
  sections: Section[];
  top?: Top;
  observer?: IntersectionObserver;
  listedAt: number;
  sessionsKey: string;
  /** Rendered list signature. Show the list change notice only when a reread differs. */
  signature: string;
  checking?: boolean;
  /** Keep the requested file at the top as editors above mount until the user scrolls. */
  reveal?: Section;
  /** Visible files whose revision markers changed externally after reading the diff. Keep warning until refreshed or handled. */
  moved: Set<string>;
  /** Worktree base comparison shows committed changes from merge base to HEAD in place of unstaged and staged changes. */
  base?: { handles: MergeHandle[]; /** Model comparison conversation ID. If present, compare against the pre-request state instead of the merge base. */ compare?: string };
  /** Request ID pinned by a result card. Comparisons opened from the panel use the last actual request. */
  pinTurn?: string;
  /** Explicit comparison conversation ID. loadBase prefers it over inference and panel state retains it. */
  compare?: string;
  /** Git history replaces changed files with commits, details and file history. handles holds read-only diff components. */
  history?: { handles: MergeHandle[]; /** Currently rendered list for ref checks. Absent in details and file history. */ list?: { ctx: HistoryCtx; model: ListModel; slot: HTMLElement } };
  /** File revision history. file is relative to the open folder and handles holds read-only diff components. */
  versions?: { file: string; handles: MergeHandle[] };
  /** GitHub PR pane. open maps group keys to user-selected expansion states. */
  pr?: { view: HTMLElement; open: Map<string, boolean> };
  /** Show write candidate changes in place of the base comparison without persisting them in panel state. */
  delegation?: ChangesDelegation;
  /** read-github sequence. Discard late results after a new request or panel close. */
  prToken: number;
  /** A read-github request with refresh set to true is running. */
  prBusy?: boolean;
  /** Last read-github exception reason. Preserve saved history. */
  prFail?: string;
  /** The initial read already started for this panel. */
  prPrimed?: boolean;
}


let current: PanelState | null = null;
let codeView: Promise<CodeViewApi> | null = null;
/** Keep draft commit messages per folder for this session and clear them on commit. */
const commitMessages = new Map<string, string>();
/** Keep the last turn opened per folder available in the scope picker for this session. */
const turns = new Map<string, ChangesTurn>();
/** Last view per folder, keyed without trailing separators. Save base only under its worktree folder and clear on selecting uncommitted changes. */
const lastViews = new Map<string, ChangesLastView>();
/** Reopen folders explicitly set to uncommitted changes as lists this session. Remove when opening base or comparison branches. */
const listChosen = new Set<string>();
const trimFolder = (path: string) => path.replace(/[\\/]+$/, '');

/** Is the saved worktree usable? Match worktreeForFolder by requiring an active entry under the root that is not a copy. */
function usableWorktree(id: string) {
  const record = worktreeOf(id);
  return record && record.stage !== 'removed' && !record.outOfRoot && record.kind !== 'copy' ? record : undefined;
}
/** Silently restore edits drafted when switching tabs or scopes. */
const quietDrafts = new Set<string>();

const content = () => document.getElementById('file-preview-content')!;
/** Prefix a left-to-right mark to keep leading slashes and dots in place in start-truncated RTL path fields. */
const ltr = (text: string) => `\u200E${text}`;
const alive = (state: PanelState) => current === state && toolPanelCurrent(state.ticket);
const scroller = (state: PanelState) => state.host.closest<HTMLElement>('.file-panel-body');

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
}

function joinFolder(folder: string, rel: string): string {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return `${folder.replace(/[\\/]+$/, '')}${separator}${rel.split('/').join(separator)}`;
}

/** Load editor components only once. */
function loadCodeView(): Promise<CodeViewApi> {
  codeView ??= new Promise<CodeViewApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './code-view.js';
    script.onload = () => {
      const api = (window as unknown as { LairCodeView?: CodeViewApi }).LairCodeView;
      if (api) resolve(api); else reject(new Error(t('changes.error.editorLoad')));
    };
    script.onerror = () => reject(new Error(t('changes.error.editorLoad')));
    document.head.append(script);
  }).catch(reason => { codeView = null; throw reason; });
  return codeView;
}

// Viewed markers

let viewedStore: Record<string, Record<string, string>> = (() => {
  try { const value = JSON.parse(localStorage.getItem(VIEWED_KEY) || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  catch { return {}; }
})();

/** Revision stored with the marker. Distinguish an empty staged deletion revision from clearing the marker. */
function viewedSignature(group: ChangeGroup, view: ChangeView): string {
  return group === 'staged' ? view.indexVersion || ':' : `${view.indexVersion}:${view.fileVersion}`;
}

function setViewedMark(folder: string, key: string, signature?: string) {
  const marks = { ...(viewedStore[folder] ?? {}) };
  if (signature) marks[key] = signature; else delete marks[key];
  const { [folder]: _old, ...rest } = viewedStore;
  viewedStore = Object.keys(marks).length ? { ...rest, [folder]: marks } : rest;
  try { localStorage.setItem(VIEWED_KEY, JSON.stringify(viewedStore)); } catch { /* Mark again next time if persistence fails. */ }
}

/**
 * Infer the open folder prefix of repo-relative entry.path ('sub/' or '' at root) from the open list or last session-cached list.
 * Compare entry.path with entry.rel, which statusEntries derives by stripping folderRel. Return undefined for missing or empty lists.
 */
function folderPrefixOf(folder: string): string | undefined {
  const list = current && trimFolder(current.folder) === trimFolder(folder) && current.list ? current.list : listCache.get(trimFolder(folder));
  if (!list || list.git !== 'ok' || !list.entries.length) return undefined;
  const entry = list.entries.find(item => item.path !== item.rel) ?? list.entries[0];
  if (!entry.path.endsWith(entry.rel)) return undefined;
  return entry.path.slice(0, entry.path.length - entry.rel.length);
}

/**
 * When Changes is closed, change-review-state reads saved viewed files for this folder from storage without invoking Git.
 * Use the folder's last list to convert repo-relative keys to paths relative to the open folder, matching files.path.
 * Without a list, retain the stored paths and report pathBase 'repo'. change-review-viewed accepts both forms.
 * Saved revisions remain unchecked (checked:false) until opening clears markers for files changed since saving.
 */
export function viewedMarksFor(folder: string): { pathBase: 'folder' | 'repo'; marks: Array<{ path: string; group: ChangeGroup; checked: false }> } {
  const root = trimFolder(folder);
  const marks = viewedStore[folder] ?? viewedStore[root];
  const prefix = folderPrefixOf(folder);
  const pathBase = prefix === undefined ? 'repo' : 'folder';
  if (!root || !marks) return { pathBase, marks: [] };
  const out: Array<{ path: string; group: ChangeGroup; checked: false }> = [];
  for (const key of Object.keys(marks)) {
    const cut = key.indexOf(':');
    const group = key.slice(0, cut);
    if (cut < 0 || (group !== 'unstaged' && group !== 'staged')) continue;
    const path = key.slice(cut + 1);
    const inside = path.startsWith(`${root}/`) || path.startsWith(`${root}\\`);
    const shownPath = inside ? path.slice(root.length + 1).split('\\').join('/')
      : prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
    out.push({ path: shownPath, group, checked: false });
  }
  return { pathBase, marks: out };
}

/** Remove markers for files gone from the list unless the list was truncated at its limit. */
function pruneViewed(folder: string, list: ChangesList) {
  const marks = viewedStore[folder];
  if (!marks || list.dropped) return;
  const keys = new Set(list.entries.map(entry => `${entry.group}:${entry.path}`));
  for (const key of Object.keys(marks)) if (!keys.has(key)) setViewedMark(folder, key);
}

function listSignature(list: ChangesList): string {
  return [list.git, list.branch ?? '', ...list.entries.map(entry => `${entry.group}:${entry.path}:${entry.kind}:${entry.added ?? ''}:${entry.removed ?? ''}:${entry.stamp ?? ''}`)].join('\n');
}

// Opening and listing

/**
 * Open Changes for the current folder. focus is the absolute scroll target from a path row or result card. Without open.scope, show all unstaged changes
 * or staged changes if only those exist. Result cards pass their turn to open the current-turn scope.
 */
export async function openChanges(folder: string, opener: HTMLElement, focus?: string, open: ChangesOpen = {}) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  // Without explicit base, history, PR or comparison branch, use the folder's last view. Clear retired worktree state and open the original folder's changes.
  let note: string | undefined;
  let fromMemory = false;
  // Reopen as a list after selecting uncommitted changes here. Skip base inference from open comparison branches.
  const plain = open.plain || (!open.turn && !open.base && !open.compare && !open.history && !open.versions && !open.pr && listChosen.has(trimFolder(folder)));
  // An explicit turn or restored list (plain) takes precedence over folder state.
  if (!open.base && !open.history && !open.versions && !open.pr && !open.compare) {
    const last = open.last ?? (open.turn || plain ? undefined : lastViews.get(trimFolder(folder)));
    if (last) {
      const record = usableWorktree(last.worktreeId);
      if (record) { folder = record.dir; fromMemory = true; }
      else {
        lastViews.delete(trimFolder(folder));
        lastViews.delete(trimFolder(last.sourceRoot));
        folder = last.sourceRoot || folder;
        note = t('changes.note.worktreeGone');
      }
    }
  }
  releaseAll(current);
  // Use temporary conversation requests for this opening only. Exclude them from folder state persisted with the panel.
  const temporaryTurn = open.turn && isTemporarySession(open.turn.sessionId) ? open.turn : undefined;
  if (open.turn && !temporaryTurn) turns.set(folder, open.turn);
  // Keep the screen populated across subtabs of the same folder. Reuse the header and replace content when data arrives.
  // Render the last list immediately only when switching from another subtab. Refreshes and same-tab renders reread immediately.
  const wasSub = document.getElementById('file-preview-content')?.querySelector<HTMLElement>('.git-head')?.dataset.sub;
  const kept = continueGitTab(folder, opener);
  const useCache = kept !== null && wasSub !== undefined && wasSub !== 'changes';
  const ticket = kept ?? beginToolTab('git', folder, opener, t('changes.loading.list'));
  current = { folder, ticket, host: content(), scope: 'unstaged', turn: temporaryTurn ?? turns.get(folder), sections: [], listedAt: 0, sessionsKey: sessionsKey(folder), signature: '', moved: new Set(), prToken: 0, ...(open.turn ? { pinTurn: open.turn.turnId } : {}), ...(open.compare ? { compare: open.compare } : {}) };
  // Compare another model's execution branch against the pre-request state instead of the Git merge base.
  primeGithub(current);
  if (open.delegation) { current.delegation = open.delegation; await loadDelegation(current); return; }
  if (open.pr) { loadPr(current); return; }
  if (open.history) { await loadHistory(current, open.history.file); return; }
  if (open.versions) { await loadVersions(current, open.versions.file, undefined, open.versions.turnId); return; }
  // loadBase resolves explicit comparison branches independently of open panes and worktree records and explains missing targets.
  // Skip comparison branch inference when restore or tab switching explicitly requests a list (plain) to preserve uncommitted changes mode.
  if (open.compare || ((open.base || fromMemory || (!plain && compareSessionOf(folder, open.turn?.sessionId))) && worktreeForFolder(folder))) { await loadBase(current); return; }
  await load(current, { focus, scope: open.scope, ...(useCache ? { cached: true } : {}), ...(note ? { status: note } : {}) });
}

/** Last list response per folder for this session. Render immediately on opening Changes and refresh in the background. */
const listCache = new Map<string, ChangesList>();

/** Forget ended temporary conversation requests per folder. If currently displayed, clear only the request scope. */
export function forgetTemporaryTurns(sessionId: string) {
  for (const [folder, turn] of [...turns]) if (turn.sessionId === sessionId) turns.delete(folder);
  if (current?.turn?.sessionId === sessionId) { current.turn = undefined; current.pinTurn = undefined; }
}

/**
 * ID of an open model comparison conversation using this folder (compare with worktree and baseline). Prefer a matching result card turn's conversation.
 * Ordinary conversations have no such ID.
 */
function compareSessionOf(folder: string, hint?: string): string | undefined {
  const here = folder.replace(/[\\/]+$/, '');
  const match = (session: { projectPath: string; branch?: { kind: string; compare?: { where: string; baseline?: string } } } | null) =>
    session?.branch?.kind === 'compare' && session.branch.compare?.where === 'worktree' && Boolean(session.branch.compare.baseline)
    && (session.projectPath === here || session.projectPath.startsWith(`${here}/`) || session.projectPath.startsWith(`${here}\\`));
  const peek = peekPane && paneSession(peekPane);
  const sessions = app.panes.map(pane => paneSession(pane)).filter(item => item !== null);
  if (peek) sessions.unshift(peek);
  const found = sessions.find(item => item.id === hint && match(item)) ?? sessions.find(item => match(item));
  return found?.id;
}

/**
 * Save folder, scope, turn and top visible file for the tool tab and workspace. Omit the file while the header is visible to restore at the top.
 * Return null when this panel is hidden.
 */
export function changesPanelMemo(): { folder: string; focus?: string; scope?: ChangesScope; turn?: ChangesTurn; compare?: string; last?: ChangesLastView; view?: ChangesViewKind; versionsFile?: string } | null {
  if (!current || !alive(current)) return null;
  // Exclude the entire Changes tab for temporary conversation requests, including request ID and prefix.
  if (current.turn && isTemporarySession(current.turn.sessionId)) return null;
  if (current.delegation) return null;
  if (current.versions) return { folder: current.folder, scope: current.scope, view: 'versions', versionsFile: current.versions.file };
  const top = topSection(current);
  // Save the current kind with worktree state (last) only for base and branch ID only for comparison branches.
  const compare = current.base ? current.base.compare ?? current.compare : undefined;
  const view: ChangesViewKind = !current.base ? 'list' : compare ? 'compare' : 'base';
  const last = view === 'base' ? lastViews.get(trimFolder(current.folder)) : undefined;
  return { folder: current.folder, scope: current.scope, view, ...(current.turn ? { turn: current.turn } : {}), ...(top ? { focus: top.abs } : {}),
    ...(view === 'compare' && compare ? { compare } : {}), ...(last ? { last } : {}) };
}

async function load(state: PanelState, request: { focus?: string; scope?: ChangesScope; status?: string; cached?: boolean } = {}) {
  if (state.base || state.history || state.versions || state.pr) { releaseAll(state); state.delegation = undefined; state.base = undefined; state.history = undefined; state.versions = undefined; state.pr = undefined; }
  try {
    const hit = request.cached ? listCache.get(trimFolder(state.folder)) : undefined;
    // Without a previous list, keep the header and show loading only in the body.
    if (request.cached && !hit && state.host.querySelector('.git-head')) {
      const wait = node('div', 'changes-review-top');
      wait.append(gitHeader(state.folder, 'changes'), node('p', 'lair-preview-notice', t('changes.loading.list')));
      state.host.replaceChildren(wait);
    }
    const list = hit ?? (await window.lair.changes({ kind: 'list', folder: state.folder })).list;
    if (!alive(state) || !list) return;
    listCache.set(trimFolder(state.folder), list);
    state.list = list;
    state.fromCache = Boolean(hit);
    state.listedAt = Date.now();
    state.sessionsKey = sessionsKey(state.folder);
    state.signature = listSignature(list);
    state.moved.clear();
    pruneViewed(state.folder, list);
    state.scope = chooseScope(state, list, request.scope, request.focus);
    render(state, request.focus, request.status);
    // After rendering cached data, reread in the background. On change, rerender if no files are visible or notify otherwise.
    if (hit) void checkList(state);
  } catch (reason) {
    if (alive(state)) { closeMenuIn(state.host); state.host.replaceChildren(node('p', 'lair-inline-error', t('changes.error.list', { reason: messageOf(reason) }))); }
  } finally { scheduleRender(); }
}

/** Select the scope containing the requested file if the chosen scope excludes it. */
function chooseScope(state: Pick<PanelState, 'folder' | 'turn'>, list: ChangesList, requested?: ChangesScope, focus?: string): ChangesScope {
  if (requested === 'turn' && state.turn) return 'turn';
  const has = (group: ChangeGroup, abs?: string) => list.entries.some(entry => entry.group === group && (!abs || joinFolder(state.folder, entry.rel) === abs));
  const wanted = requested === 'turn' ? undefined : requested;
  if (focus) {
    if (wanted && has(wanted, focus)) return wanted;
    if (has('unstaged', focus)) return 'unstaged';
    if (has('staged', focus)) return 'staged';
  }
  if (wanted) return wanted;
  return !has('unstaged') && has('staged') ? 'staged' : 'unstaged';
}

/**
 * Files in scope. For each file this turn, prefer unstaged changes, then staged changes marked as staged, then no changes.
 * Return only a count for files outside the open folder.
 */
function scopeItems(state: Pick<PanelState, 'folder' | 'scope' | 'turn'>, list: ChangesList, scope = state.scope): { items: Item[]; outside: number } {
  const absOf = (entry: ChangeEntry) => joinFolder(state.folder, entry.rel);
  if (scope !== 'turn' || !state.turn) {
    const group: ChangeGroup = scope === 'staged' ? 'staged' : 'unstaged';
    return { items: list.entries.filter(entry => entry.group === group).map(entry => ({ key: `${entry.group}:${entry.path}`, abs: absOf(entry), rel: entry.rel, entry })), outside: 0 };
  }
  const root = state.folder.replace(/[\\/]+$/, '');
  const items: Item[] = [];
  const seen = new Set<string>();
  let outside = 0;
  for (const path of state.turn.paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const matches = list.entries.filter(entry => absOf(entry) === path);
    const unstaged = matches.find(entry => entry.group === 'unstaged');
    const staged = matches.find(entry => entry.group === 'staged');
    const entry = unstaged ?? staged;
    if (!entry && !(path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))) { outside += 1; continue; }
    const rel = entry?.rel ?? path.slice(root.length + 1).split('\\').join('/');
    items.push({ key: entry ? `${entry.group}:${entry.path}` : `none:${path}`, abs: path, rel, entry, stagedOnly: !unstaged && Boolean(staged), alsoStaged: Boolean(unstaged && staged) });
  }
  return { items, outside };
}

/** Render one scrollable review. Transfer edits from mounted editors to drafts for new editors to restore. */
function render(state: PanelState, focus?: string, status?: string, scoped?: ReturnType<typeof scopeItems>) {
  releaseAll(state);
  // Rebuild every section and reread diffs.
  state.moved.clear();
  const list = state.list!;
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, 'changes', list.branch ?? ''));
  appendMode(top, state);
  const statusLine = node('p', 'lair-rule-status changes-review-status', status ?? '');
  statusLine.hidden = !status;
  const notice = node('div', 'changes-review-notice');
  notice.hidden = true;
  top.append(statusLine, notice);
  state.top = { el: top, status: statusLine, notice, scope: node('div'), chips: node('div') };
  closeMenuIn(state.host);
  state.sections = [];
  unverify(state.folder, scopeKey(state));
  if (list.git !== 'ok') {
    top.append(headRow(state, list), node('p', 'lair-preview-notice', list.git === 'missing' ? t('changes.git.missing')
      : list.git === 'broad' && noFolderChatAt(state.folder) ? commonText('common.noWorkFolderChat')
      : t(list.git === 'none' ? 'changes.git.none' : list.git === 'broad' ? 'changes.git.broad' : 'changes.git.ignored')));
    state.host.replaceChildren(top);
    return;
  }
  const { items, outside } = scoped ?? scopeItems(state, list);
  const files = node('div', 'changes-review-files');
  state.sections = items.map(item => section(state, item));
  loseMissing(state.folder, scopeKey(state), new Set(items.filter(item => item.entry).map(item => item.rel)));
  files.append(...state.sections.map(item => item.root));
  state.top.scope = scopeRow(state, list);
  state.top.commit = commitArea(state, list);
  state.top.chips = chipsRow(state);
  state.top.review = node('div', 'changes-review-comments');
  top.append(state.top.scope, state.top.review, state.top.commit, state.top.chips);
  paintReview(state, true);
  const nodes: HTMLElement[] = [top];
  if (!items.length) nodes.push(node('p', 'lair-preview-notice changes-review-empty', t(state.scope === 'turn' ? 'changes.empty.turn' : state.scope === 'staged' ? 'changes.empty.staged' : 'changes.empty.unstaged')));
  nodes.push(files);
  const notes: string[] = [];
  if (outside) notes.push(t('changes.notes.outside', { n: outside }));
  if (list.dropped) notes.push(t('changes.notes.dropped', { n: list.dropped }));
  if (items.length) notes.push(state.scope === 'staged' ? t('changes.notes.helpStaged')
    : t('changes.notes.helpUnstaged', { save: KEYS.save }));
  if (state.sections.length > 1) notes.push(t('changes.notes.nextPrev', { keys: MAC_KEYS ? '⌥⌘↓·⌥⌘↑' : 'Alt+PageDown·Alt+PageUp' }));
  if (notes.length) nodes.push(node('p', 'changes-help changes-review-help', notes.join(' ')));
  state.host.replaceChildren(...nodes);
  observe(state);
  if (focus) {
    const target = state.sections.find(item => item.abs === focus);
    if (target) holdReveal(state, target);
    else if (!status) setTopStatus(state, t('changes.status.fileUnchanged'));
  }
  // Read initially visible files and one viewport ahead immediately without waiting for observer notifications.
  const box = scroller(state)?.getBoundingClientRect();
  if (box) for (const item of state.sections) {
    const rect = item.root.getBoundingClientRect();
    if (item.entry && !item.collapsed && rect.bottom > box.top - 800 && rect.top < box.bottom + 800) void ensureLoaded(state, item);
  }
  // Run after immediate reads set item.reading to avoid duplicate reads for expanded files.
  for (const item of state.sections) if (item.viewed?.checked) void startViewedCheck(state, item);
}

/**
 * Base comparison lists files and diffs committed from merge base to HEAD for a worktree conversation.
 * Reuse code-view merge in read-only mode and load files on expansion. See uncommitted changes in their own view.
 */
async function loadBase(state: PanelState) {
  releaseAll(state);
  state.delegation = undefined;
  state.pr = undefined;
  state.versions = undefined;
  // Prefer an explicit comparison conversation and infer from open panes only if absent.
  const compare = state.compare ?? compareSessionOf(state.folder, state.turn?.sessionId);
  state.base = { handles: [], ...(compare ? { compare } : {}) };
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, 'changes'));
  appendMode(top, state);
  if (state.compare) {
    // Explain missing or invalid comparison conversations (worktree and baseline required) without switching baselines.
    const session = app.snapshot?.sessions.find(item => item.id === state.compare);
    if (session?.branch?.kind !== 'compare' || session.branch.compare?.where !== 'worktree' || !session.branch.compare.baseline) {
      state.base = { handles: [] };
      state.host.replaceChildren(top, node('p', 'lair-inline-error', t('changes.base.compareMissing')));
      scheduleRender();
      return;
    }
  }
  state.host.replaceChildren(top, node('p', 'lair-preview-notice changes-review-loading', t('changes.base.loading')));
  try {
    const record = worktreeForFolder(state.folder);
    if (!record) throw new Error(t('changes.base.noRecord'));
    // For a result card answer on this comparison branch, pass its request ID starting with the list request.
    const pin = compare && state.pinTurn && state.turn?.sessionId === compare ? state.pinTurn : undefined;
    const result = await window.lair.request(compare ? { kind: 'branch-view', action: 'compare-files', sessionId: compare, ...(pin ? { turnId: pin } : {}) } : { kind: 'branch-view', action: 'base-files', worktreeId: record.id });
    if (!alive(state) || !state.base || !result.baseChanges) return;
    // Remember base selection only under the worktree folder. The sidebar always opens the original folder's uncommitted changes.
    // Never store a comparison branch view here because it belongs to a specific conversation.
    if (!compare) lastViews.set(trimFolder(state.folder), { mode: 'base', worktreeId: record.id, sourceRoot: record.sourceRoot });
    listChosen.delete(trimFolder(state.folder));
    renderBase(state, record.id, baseLabel(record), top, result.baseChanges);
  } catch (reason) {
    if (alive(state) && state.base) state.host.replaceChildren(top, node('p', 'lair-inline-error', t('changes.base.error', { reason: messageOf(reason) })));
  } finally { scheduleRender(); }
}

/** Show files and before/after diffs from write candidate start to result using renderBase for the list. */
async function loadDelegation(state: PanelState) {
  const target = state.delegation;
  if (!target) return;
  releaseAll(state);
  state.pr = undefined;
  state.versions = undefined;
  state.base = { handles: [] };
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, 'changes'));
  top.append(node('div', 'changes-help changes-base-info', t('changes.delegation.title', { index: target.index })));
  state.host.replaceChildren(top, node('p', 'lair-preview-notice changes-review-loading', t('changes.delegation.loading')));
  try {
    const result = await window.lair.request({ kind: 'branch-view', action: 'delegation-files', sessionId: target.sessionId, delegationId: target.delegationId, attemptId: target.attemptId });
    if (!alive(state) || !state.base || state.delegation !== target || !result.baseChanges) return;
    renderBase(state, '', '', top, result.baseChanges);
  } catch (reason) {
    if (alive(state) && state.base && state.delegation === target) state.host.replaceChildren(top, node('p', 'lair-inline-error', t('changes.delegation.error', { reason: messageOf(reason) })));
  } finally { scheduleRender(); }
}

/** Label the answer used for comparison with the request prefix for a result card or the last request for the panel. */
function compareAnswerLabel(state: PanelState, turnId: string | undefined): string {
  if (!turnId) return t('changes.compare.answer.selected');
  const pinned = state.pinTurn === turnId && state.turn?.turnId === turnId;
  const label = pinned ? state.turn?.label?.trim() : undefined;
  return pinned ? t('changes.compare.answer.pinned', { label: label ? `'${label}'` : t('changes.compare.answer.request') }) : t('changes.compare.answer.last');
}

function renderBase(state: PanelState, worktreeId: string, baseName: string, top: HTMLElement, data: BaseChanges) {
  const info = node('div', 'changes-review-scope');
  const compare = data.compare;
  // Compare pre-request state with the selected answer's final state or the current worktree if absent.
  const delegation = state.delegation;
  info.append(node('span', 'changes-help changes-base-info', delegation
    ? t('changes.base.info.delegation', { n: data.entries.length + data.dropped })
    : compare
    ? t('changes.base.info.compare', { to: compare.live ? t('changes.base.info.live') : t('changes.base.info.after', { answer: compareAnswerLabel(state, compare.turnId) }), n: data.entries.length + data.dropped })
    : t('changes.base.info.base', { base: baseName, mergeBase: data.mergeBase, head: data.head, n: data.entries.length + data.dropped })));
  const refresh = button('', 'icon-btn changes-review-refresh');
  refresh.innerHTML = icon('arrows-clockwise', 15);
  refresh.title = t('changes.refresh');
  refresh.setAttribute('aria-label', t('changes.refresh'));
  refresh.addEventListener('click', () => { void (state.delegation ? loadDelegation(state) : loadBase(state)); });
  info.append(refresh);
  top.append(info);
  const files = node('div', 'changes-review-files');
  const compareId = state.base?.compare;
  const read = (path: string): Promise<BaseFileView | undefined> => window.lair.request(delegation
    ? { kind: 'branch-view', action: 'delegation-file', sessionId: delegation.sessionId, delegationId: delegation.delegationId, attemptId: delegation.attemptId, path }
    : compare && compareId
    ? { kind: 'branch-view', action: 'compare-file', sessionId: compareId, path, after: compare.after }
    : { kind: 'branch-view', action: 'base-file', worktreeId, path }).then(result => result.baseFile);
  for (const entry of data.entries) files.append(baseSection(state, read, entry, data.entries.length <= 3));
  const nodes: HTMLElement[] = [top];
  if (!data.entries.length) nodes.push(node('p', 'lair-preview-notice changes-review-empty', t(delegation ? 'changes.base.empty.delegation' : compare ? 'changes.base.empty.compare' : 'changes.base.empty.base')));
  nodes.push(files);
  const notes = [t(delegation ? 'changes.base.help.delegation' : compare ? 'changes.base.help.compare' : 'changes.base.help.base')];
  if (compare?.prepMixed) notes.push(t('changes.base.help.prepMixed'));
  if (data.dropped) notes.unshift(t('changes.notes.dropped', { n: data.dropped }));
  nodes.push(node('p', 'changes-help changes-review-help', notes.join(' ')));
  state.host.replaceChildren(...nodes);
}

/** Expand a base file by clicking its header. Read both sides on first expansion for a read-only diff. */
function baseSection(state: PanelState, read: (path: string) => Promise<BaseFileView | undefined>, entry: BaseChanges['entries'][number], open: boolean, renamedFrom?: string): HTMLElement {
  const root = node('section', `changes-review-file kind-${entry.kind}`);
  const head = node('div', 'changes-review-head');
  const toggle = button('', 'changes-review-toggle');
  toggle.title = entry.path;
  toggle.insertAdjacentHTML('beforeend', `<span class="changes-review-caret" aria-hidden="true">${icon('caret-right', 10)}</span>`
    + `<span class="rc-file-icon" aria-hidden="true">${fileIcon(basename(entry.path), undefined, 14)}</span>`);
  // Show renamed files in history details as old path → new path.
  toggle.append(node('span', 'changes-file-path', ltr(renamedFrom ? `${renamedFrom} → ${entry.path}` : entry.path)), node('span', 'changes-file-kind', renamedFrom ? t('changes.kind.renamed') : KIND_LABEL[entry.kind]));
  const stat = statNodes({ ...entry, rel: entry.path, group: 'unstaged' });
  if (stat) toggle.append(stat);
  head.append(toggle);
  const status = node('p', 'lair-rule-status changes-status');
  status.hidden = true;
  const body = node('div', 'changes-review-body');
  root.append(head, status, body);
  let collapsed = true;
  let started = false;
  const apply = () => {
    root.classList.toggle('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    body.hidden = collapsed;
  };
  const load = async () => {
    if (started) return;
    started = true;
    body.replaceChildren(node('p', 'lair-preview-notice changes-review-loading', t('changes.diff.loading')));
    try {
      const [view, api] = await Promise.all([read(entry.path), loadCodeView()]);
      const store = state.base ?? state.history;
      if (!alive(state) || !store || !view || !root.isConnected) return;
      if (!view.viewable) { body.replaceChildren(node('p', 'changes-help changes-review-reason', wireLocal(view.reasonI18n, view.reason ?? t('changes.diff.unviewable')))); return; }
      const host =node('div', 'changes-review-editor');
      body.replaceChildren(host);
      store.handles.push(api.merge({
        parent: host, name: basename(entry.path), original: view.before, current: view.after, mode: 'view', autoHeight: true,
        dark: document.documentElement.dataset.theme !== 'light',
        blocked: () => null, onBlocked: () => undefined, onAccept: () => undefined, onReject: () => undefined, onDirty: () => undefined, onSave: () => undefined,
      }));
    } catch (reason) {
      started = false;
      if (alive(state) && (state.base ?? state.history)) { body.replaceChildren(node('p', 'lair-inline-error', t('changes.diff.error', { reason: messageOf(reason) }))); }
    }
  };
  head.addEventListener('click', () => { collapsed = !collapsed; apply(); if (!collapsed) void load(); });
  collapsed = !open;
  apply();
  if (open) void load();
  return root;
}

/** Scroll to the target and realign as editors mount until the user scrolls or clicks, for at most five seconds. */
function holdReveal(state: PanelState, target: Section) {
  state.reveal = target;
  reveal(state, target, false);
  const box = scroller(state);
  const release = () => {
    if (state.reveal === target) state.reveal = undefined;
    for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) box?.removeEventListener(type, release);
  };
  for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) box?.addEventListener(type, release, { passive: true });
  window.setTimeout(release, 5000);
}

/** Branch name in the header. Click to open the branch dialog and reread the list after switching. */
function branchButton(state: PanelState, list: ChangesList): HTMLButtonElement {
  const branch = button(list.branch ?? t('changes.branch.pick'), 'changes-branch changes-branch-btn');
  branch.title = t('changes.branch.title', { folder: state.folder });
  branch.setAttribute('aria-haspopup', 'dialog');
  branch.addEventListener('click', () => {
    openBranchWindow(state.folder, branch, () => {
      refreshHeaderSync(true);
      if (alive(state)) void (state.base ? loadBase(state) : load(state, { scope: state.scope }));
    });
  });
  return branch;
}

// Git history

/** names supplies branch labels from the list for parent selection in commit details. */
interface HistoryCtx { state: PanelState; live: () => boolean; show: (...nodes: HTMLElement[]) => void; names?: (oid: string) => string | undefined }
type HistoryScope = NonNullable<Extract<HistoryAction, { kind: 'list-history' }>['scope']>;
/**
 * Render from list state without rereading on return from details. Pin start to the initial HEAD for consistent pagination.
 * Resolve and pin the starting hashes in tips on first read so subsequent pages use the same scope and tips.
 * selected holds the commit hash, notice its status after refresh and scroll the position on entering details.
 */
interface ListModel {
  git: HistoryList['git']; note?: string; noteI18n?: WireText; start?: string; head?: string; newer: number; commits: HistoryCommit[]; more: boolean; incomplete?: string; incompleteI18n?: WireText; error?: string; loading: boolean;
  scope: HistoryScope; tips?: string[]; refsMoved?: boolean;
  marks?: { unpushed: Set<string>; incoming: Set<string> }; unpushed?: number; behind?: number;
  selected?: string; notice?: 'gone' | 'unread'; scroll?: number;
  /** Ref probe in progress and last probe time. */
  probing?: boolean; probedAt?: number;
}

/** Session-only scope per folder keyed without trailing separators. */
const historyScopes = new Map<string, HistoryScope>();
const HISTORY_SCOPE_LABEL = lazy<HistoryScope>({ head: () => t('changes.history.scope.head'), related: () => t('changes.history.scope.related'), all: () => t('changes.history.scope.all') });

const FILE_KIND_LABEL = lazy<CommitFile['kind']>({ added: () => t('changes.kind.added'), deleted: () => t('changes.kind.deleted'), modified: () => t('changes.kind.modified'), renamed: () => t('changes.kind.renamed') });
const absoluteTime = (sec: number) => (sec ? new Date(sec * 1000).toLocaleString(uiLocale()) : '');
/** Maximum changed file rows included in a quote. */
const QUOTE_FILES = 50;

/** Last history list per folder for this session, excluding selection and scroll position. */
const historyFirst = new Map<string, ListModel>();

/** Open history for file relative to the open folder, or the entire repository if omitted. */
async function loadHistory(state: PanelState, file?: string) {
  releaseAll(state);
  state.base = undefined;
  state.pr = undefined;
  state.versions = undefined;
  state.history = { handles: [] };
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  const history = state.history;
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, 'history'));
  const view = node('div', 'history-view');
  state.host.replaceChildren(top, view);
  const ctx: HistoryCtx = {
    state, live: () => alive(state) && state.history === history,
    show: (...nodes) => {
      for (const handle of history.handles) handle.destroy();
      history.handles = [];
      history.list = undefined;
      view.replaceChildren(...nodes);
    },
  };
  ctx.show(node('p', 'lair-preview-notice changes-review-loading', t(file ? 'changes.history.fileLoading' : 'changes.history.loading')));
  try {
    if (file) await showFileHistory(ctx, file);
    else {
      // Render the cached first page if available and refresh in the background.
      const scope = historyScopes.get(trimFolder(state.folder)) ?? 'related';
      const last = historyFirst.get(trimFolder(state.folder));
      await readPage(ctx, last && last.scope === scope ? { ...last } : { git: 'ok', newer: 0, commits: [], more: false, loading: false, scope }, true);
    }
  } finally { scheduleRender(); }
}

/** Compact commit row with short hash, truncated subject, labels, author and relative date. Hover for absolute time. */
function historyRow(item: { short: string; subject: string; author: string; at: number; refs?: HistoryCommit['refs'] }, open: () => void, where?: string): HTMLButtonElement {
  const row = button('', 'history-row');
  row.title = `${item.subject}\n${item.author} · ${absoluteTime(item.at)}`;
  row.append(node('span', 'history-hash', item.short), node('span', 'history-subject', item.subject || t('changes.history.noSubject')));
  if (where) row.append(node('span', 'history-where', ltr(where)));
  for (const ref of item.refs ?? []) {
    const chip = node('span', `history-ref is-${ref.kind}${ref.head ? ' is-head' : ''}`, ref.head && ref.kind !== 'head' ? `HEAD → ${ref.name}` : ref.name);
    chip.title = ref.head ? t('changes.ref.head', { name: ref.name }) : ref.kind === 'tag' ? t('changes.ref.tag', { name: ref.name }) : ref.kind === 'remote' ? t('changes.ref.remote', { name: ref.name }) : t('changes.ref.branch', { name: ref.name });
    row.append(chip);
  }
  const date = node('span', 'history-date', formatRelativeTime(item.at * 1000));
  date.title = absoluteTime(item.at);
  row.append(node('span', 'history-author', item.author), date);
  row.addEventListener('click', open);
  return row;
}

/** Initial label limit. Collapse overflow into a +N label and include all labels in title. */
const HISTORY_LABELS_SHOWN = 2;

function labelGlyph(name: string): HTMLElement {
  const glyph = node('span', 'history-label-icon');
  glyph.innerHTML = icon(name, 11);
  return glyph;
}

/**
 * Order history labels by current branch, other local branches, remotes and tags.
 * Combine a local branch and its same-named tracking remote at the same commit into one local label with a cloud icon.
 * Omit icons for branches checked out in other worktrees since HistoryRef lacks that information.
 */
function historyLabels(refs: HistoryCommit['refs'], shown = HISTORY_LABELS_SHOWN): HTMLElement | undefined {
  const remoteShort = (name: string) => name.split('/').slice(1).join('/');
  const locals = new Set(refs.filter(ref => ref.kind === 'branch').map(ref => ref.name));
  const rank = (ref: HistoryCommit['refs'][number]) => (ref.head || ref.kind === 'head' ? 0 : ref.kind === 'branch' ? 1 : ref.kind === 'remote' ? 2 : 3);
  const list = refs.filter(ref => !(ref.kind === 'remote' && locals.has(remoteShort(ref.name)))).sort((a, b) => rank(a) - rank(b));
  if (!list.length) return undefined;
  const box = node('span', 'history-labels');
  const chip = (ref: HistoryCommit['refs'][number]): HTMLElement => {
    const local = ref.kind === 'branch' || ref.kind === 'head';
    const current = ref.head === true || ref.kind === 'head';
    const name = node('span', 'history-label-text', ref.name);
    if (ref.kind === 'tag') {
      const label = node('span', 'history-label is-tag');
      label.title = t('changes.ref.tag', { name: ref.name });
      label.append(labelGlyph('tag'), name);
      return label;
    }
    if (ref.kind === 'remote') {
      const label = node('span', 'history-label is-remote');
      label.title = t('changes.ref.remote', { name: ref.name });
      label.append(labelGlyph('cloud'), name);
      return label;
    }
    const label = node('span', `history-label is-local${current ? ' is-current' : ''}`);
    label.append(node('span', 'history-label-dot'), name);
    const remote = local ? refs.find(other => other.kind === 'remote' && remoteShort(other.name) === ref.name) : undefined;
    const titles = [current ? t('changes.ref.head', { name: ref.name }) : t('changes.ref.branch', { name: ref.name })];
    if (remote) {
      label.append(labelGlyph('cloud'));
      titles.push(t('changes.ref.remote', { name: remote.name }));
    }
    label.title = titles.join('\n');
    return label;
  };
  for (const ref of list.slice(0, shown)) box.append(chip(ref));
  if (list.length > shown) {
    const more = node('span', 'history-label is-more', `+${list.length - shown}`);
    more.title = list.map(ref => ref.name).join(', ');
    box.append(more);
  }
  return box;
}

/** Commit row context menu data populated on render and read only by the menu. */
const commitRows = new WeakMap<Element, { commit: HistoryCommit; open: () => void; folder: string; surface: 'panel' | 'sidebar' }>();

/** Build mouse and keyboard commit menus synchronously from the WeakMap and existing caches. Use IPC only on activation (run). */
export function commitMenuGroups(el: Element): MenuGroup[] | null {
  const row = commitRows.get(el);
  if (!row || !row.folder) return null;
  const { commit, open, folder, surface } = row;
  const ref = commit.subject ? `\`${commit.short}\`(${commit.subject})` : `\`${commit.short}\``;
  const target = draftTarget([folder]);
  const main: MenuGroup = [{ label: gitMenuText(surface === 'panel' ? 'contextMenu.git.commit.detail' : 'contextMenu.git.commit.inHistory'), run: () => { open(); } }];
  // With cached data, show only for known GitHub repositories. Otherwise show and check on activation.
  if (hostSupports('github-pr')) {
    const known = githubCache.get(folder)?.status;
    if (!known || githubCommitUrl(known, commit.oid)) main.push({ label: t('changes.github.open'), run: () => { void openCommitOnGithub(folder, commit.oid); } });
  }
  const copy: MenuGroup = [{ label: commonText('common.copy'), submenu: [
    { label: gitMenuText('contextMenu.git.copy.shortHash'), run: () => copyText(commit.short) },
    { label: gitMenuText('contextMenu.git.copy.fullHash'), run: () => copyText(commit.oid) },
    { label: gitMenuText('contextMenu.git.copy.message'), run: () => copyText(commit.subject) },
    { label: gitMenuText('contextMenu.git.copy.hashSubject'), run: () => copyText(`${commit.short} ${commit.subject}`.trim()) },
  ] }];
  const toChat: MenuGroup = [
    { label: t('changes.commit.quote'), disabled: target.reason, run: () => { void quoteCommit(folder, commit.oid, target); } },
    { label: contextText('contextMenu.ask.submenu'), disabled: target.reason, submenu: [
      askItem(gitMenuText('contextMenu.git.ask.explain'), target, () => gitMenuText('contextMenu.git.draft.explain', { ref })),
      askItem(gitMenuText('contextMenu.git.ask.revert'), target, () => gitMenuText('contextMenu.git.draft.revert', { ref })),
      askItem(gitMenuText('contextMenu.git.ask.branch'), target, () => gitMenuText('contextMenu.git.draft.branch', { ref })),
    ] },
  ];
  return [main, copy, toChat];
}

/** Use the same GitHub commit URL rules as details. Require connected or unverified status and valid URL parts. */
function githubCommitUrl(linked: GithubStatus | undefined, oid: string): string | undefined {
  if (!linked || (linked.kind !== 'connected' && linked.kind !== 'unchecked')) return undefined;
  if (!/^[A-Za-z0-9.-]+$/.test(linked.host) || !/^[\w.-]+\/[\w.-]+$/.test(linked.headRepo) || !/^[0-9a-f]{40,64}$/i.test(oid)) return undefined;
  return `https://${linked.host}/${linked.headRepo}/commit/${oid}`;
}

async function openCommitOnGithub(folder: string, oid: string) {
  let status = githubCache.get(folder)?.status;
  if (!status) {
    try {
      const { github } = await window.lair.changes({ kind: 'read-github', folder, refresh: false });
      if (github) {
        if (!githubCache.has(folder)) githubCache.set(folder, github);
        status = github.status;
      }
    } catch (reason) { toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000); return; }
  }
  const url = githubCommitUrl(status, oid);
  if (url) openExternal(url);
  else toast(gitMenuText('contextMenu.git.commit.notGithub'), 4000);
}

/** On activation, read the same quote as details (short hash, subject and changed files) and append it to the conversation selected when the menu opened. */
async function quoteCommit(folder: string, oid: string, target: DraftTarget) {
  try {
    const { commit } = await window.lair.changes({ kind: 'read-commit', folder, oid });
    if (!commit) throw new Error(t('changes.commit.noData'));
    await insertDraft(target, commitQuote(commit));
  } catch (reason) { toast(gitMenuText('contextMenu.git.commit.readFailed', { reason: messageOf(reason) }), 4000); }
}

/**
 * Fixed 28px commit row with graph, message with minimum width, labels, time and hash.
 * Convey author and outgoing/incoming status through dot shape and title. color indexes this commit's graph line color.
 */
export function graphHistoryRow(item: HistoryCommit, open: () => void, extra: { graph: HTMLElement; color: number; head: boolean; incoming: boolean; unpushed: boolean; cut?: string }, labelsShown = HISTORY_LABELS_SHOWN,
  menu?: { folder: string; surface: 'panel' | 'sidebar' }): HTMLButtonElement {
  const row = button('', `history-row is-graph${extra.head ? ' is-head' : ''}`);
  // Store menu data once on render without attaching per-row handlers.
  if (menu) commitRows.set(row, { commit: item, open, folder: menu.folder, surface: menu.surface });
  row.style.setProperty('--lc', laneColor(extra.color));
  const notes = [extra.unpushed ? t('changes.history.markUnpushedTitle') : '', extra.incoming ? t('changes.history.markIncomingTitle') : '', extra.cut ?? ''].filter(Boolean);
  row.title = [item.subject, `${item.author} · ${absoluteTime(item.at)}`, ...notes].join('\n');
  row.append(extra.graph, node('span', `history-subject${extra.incoming ? ' is-incoming' : ''}`, item.subject || t('changes.history.noSubject')));
  const labels = historyLabels(item.refs, labelsShown);
  if (labels) row.append(labels);
  const date = node('span', 'history-date', formatRelativeTime(item.at * 1000));
  date.title = absoluteTime(item.at);
  row.append(date, node('span', 'history-hash', item.short));
  row.addEventListener('click', open);
  return row;
}

/**
 * Read one page. On reset, resolve starting hashes from scope again and restart. Otherwise continue from pinned tips.
 * On reset with a selected commit, page through the previous count without a page cap to check whether the selection remains.
 * Preserve selection on errors or time/output limits. Incomplete reads cannot establish disappearance.
 */
async function readPage(ctx: HistoryCtx, model: ListModel, reset: boolean) {
  if (model.loading) return;
  model.loading = true;
  paintList(ctx, model);
  const folder = ctx.state.folder;
  const base = model.scope === 'related' ? worktreeForFolder(folder)?.baseRef : undefined;
  const want = reset && model.selected ? model.commits.length : 0;
  let commits: HistoryCommit[] = reset ? [] : model.commits;
  let tips: string[] | undefined = reset ? undefined : model.tips;
  let first: HistoryList | undefined;
  let latest: HistoryList | undefined;
  let error: string | undefined;
  try {
    for (;;) {
      const { history } = await window.lair.changes({ kind: 'list-history', folder, skip: commits.length, scope: model.scope, ...(tips ? { tips } : {}), ...(base ? { base } : {}) });
      if (!ctx.live()) return;
      if (!history) throw new Error(t('changes.history.noData'));
      latest = history;
      if (reset && !first) first = history;
      tips ??= history.tips?.map(tip => tip.oid);
      commits = [...commits, ...history.commits];
      if (!(commits.length < want && history.more && !history.incomplete && history.commits.length)) break;
    }
  } catch (reason) {
    error = messageOf(reason);
  } finally {
    model.loading = false;
    if (ctx.live()) {
      model.error = error;
      if (latest) {
        Object.assign(model, { git: latest.git, note: latest.note, noteI18n: latest.noteI18n, start: latest.start, head: latest.head, newer: latest.newer, more: latest.more, incomplete: latest.incomplete, incompleteI18n: latest.incompleteI18n, refsMoved: latest.refsMoved === true });
        model.commits = commits;
      }
      if (reset && first) {
        // Take outgoing and incoming counts and hash sets together from the first response only.
        model.tips = tips;
        model.marks = first.marks ? { unpushed: new Set(first.marks.unpushed), incoming: new Set(first.marks.incoming) } : undefined;
        model.unpushed = first.marks ? first.unpushed : undefined;
        model.behind = first.marks ? first.behind : undefined;
      }
      if (reset && model.selected) {
        // Treat the selection as gone only if absent after rereading the entire previous range. Keep it on partial reads.
        if (latest && commits.some(commit => commit.oid === model.selected)) model.notice = undefined;
        else if (!latest || error || latest.incomplete || latest.git !== 'ok' || (latest.more && commits.length < want)) model.notice = 'unread';
        else { model.notice = 'gone'; model.selected = undefined; }
      }
      if (reset && latest && !error) historyFirst.set(trimFolder(folder), { ...model, selected: undefined, notice: undefined, scroll: undefined, loading: false, probing: false, probedAt: undefined });
      // If the user entered details during the read, leave details visible and use this state on return.
      if (ctx.state.history?.list) paintList(ctx, model);
    }
  }
}

/** Prefer a local branch label, falling back to a remote branch. */
function branchNameOf(commit: HistoryCommit): string | undefined {
  return (commit.refs.find(ref => ref.kind === 'branch') ?? commit.refs.find(ref => ref.kind === 'remote'))?.name;
}

/** Populate the new commit and ref change notice. Hide the empty slot when absent. */
function fillMoved(ctx: HistoryCtx, model: ListModel, slot: HTMLElement) {
  const moved = model.scope === 'head' ? model.newer > 0 : model.refsMoved === true;
  slot.replaceChildren();
  slot.hidden = !moved;
  if (!moved) return;
  const newer = button(model.scope === 'head' ? t('changes.history.newer', { n: model.newer }) : t('changes.history.refsMoved'), 'lair-handoff-open history-newer');
  newer.addEventListener('click', () => { void readPage(ctx, model, true); });
  slot.append(newer);
}

/**
 * Probe for new commits and moved refs without changing the visible list. Update only newer and refsMoved and refill just the notice on change.
 * Ignore failures silently since the notice is advisory and the list stays intact.
 */
async function probeHistory(ctx: HistoryCtx, model: ListModel) {
  const { tips, scope } = model;
  if (model.loading || model.probing || !tips || model.git !== 'ok' || !ctx.live()) return;
  model.probing = true;
  model.probedAt = Date.now();
  try {
    const folder = ctx.state.folder;
    const base = scope === 'related' ? worktreeForFolder(folder)?.baseRef : undefined;
    const { history } = await window.lair.changes({ kind: 'list-history', folder, skip: 0, scope, tips, probe: true, ...(base ? { base } : {}) });
    // Discard this result after a refresh or scope change.
    if (!history || history.git !== 'ok' || !ctx.live() || model.loading || model.tips !== tips || model.scope !== scope) return;
    const refsMoved = history.refsMoved === true;
    if (history.newer === model.newer && refsMoved === (model.refsMoved === true)) return;
    model.newer = history.newer;
    model.refsMoved = refsMoved;
    const shown = ctx.state.history?.list;
    if (shown?.model === model) fillMoved(ctx, model, shown.slot);
  } catch {
    // Preserve the visible list on probe failure.
  } finally {
    model.probing = false;
  }
}

function paintList(ctx: HistoryCtx, model: ListModel) {
  const nodes: HTMLElement[] = [];
  const head = node('div', 'history-head');
  head.append(node('span', 'changes-help history-head-text', model.git === 'ok' && model.commits.length ? t('changes.history.headCount', { n: `${model.commits.length}${model.more ? '+' : ''}` }) : t('changes.history.head')));
  const refresh = button('', 'icon-btn changes-review-refresh');
  refresh.innerHTML = icon('arrows-clockwise', 15);
  refresh.title = t('changes.history.refreshTitle');
  refresh.setAttribute('aria-label', t('changes.refresh'));
  refresh.disabled = model.loading;
  refresh.addEventListener('click', () => { void readPage(ctx, model, true); });
  head.append(refresh);
  nodes.push(head);
  // Scope and outgoing/incoming totals. Remember scope per folder and clear selection and restart on change.
  const range = node('div', 'history-head');
  const scope = node('select', 'history-parent-select') as HTMLSelectElement;
  scope.setAttribute('aria-label', t('changes.history.scopeLabel'));
  scope.title = t('changes.history.scopeLabel');
  for (const value of ['head', 'related', 'all'] as const) scope.append(new Option(HISTORY_SCOPE_LABEL[value], value));
  scope.value = model.scope;
  scope.disabled = model.loading;
  scope.addEventListener('change', () => {
    model.scope = scope.value as HistoryScope;
    historyScopes.set(trimFolder(ctx.state.folder), model.scope);
    model.selected = undefined;
    model.notice = undefined;
    model.tips = undefined;
    model.marks = undefined;
    model.commits = [];
    void readPage(ctx, model, true);
  });
  range.append(scope);
  const sums = [model.unpushed === undefined ? '' : t('changes.history.unpushed', { n: model.unpushed }), model.behind === undefined ? '' : t('changes.history.incoming', { n: model.behind })].filter(Boolean);
  if (model.marks && sums.length) range.append(node('span', 'history-head-sync', sums.join(' · ')));
  nodes.push(range);
  // Keep a permanent notice slot and refill only that slot when probe results change.
  const slot = node('div', 'history-moved');
  fillMoved(ctx, model, slot);
  nodes.push(slot);
  if (model.git !== 'ok') nodes.push(node('p', 'lair-preview-notice', wireLocal(model.noteI18n, model.note ?? t('changes.history.unavailable'))));
  ctx.names = oid => { const found = model.commits.find(commit => commit.oid === oid); return found && branchNameOf(found); };
  let selectedRow: HTMLElement | undefined;
  if (model.commits.length) {
    const list = node('div', 'history-list history-card');
    // Recompute graph lanes from the entire loaded list. Limit visible lanes to five in panels up to 360px wide.
    const cap = (scroller(ctx.state)?.clientWidth || 999) <= 360 ? 5 : 8;
    const rows = layoutGraph(model.commits, model.start, model.more);
    const width = graphWidth(rows, cap);
    model.commits.forEach((commit, at) => {
      const incoming = model.marks?.incoming.has(commit.oid) === true;
      const unpushed = model.marks?.unpushed.has(commit.oid) === true;
      const head = commit.oid === model.start;
      const cut = rows[at].lanes > cap ? t('changes.history.lanesCut', { n: rows[at].lanes }) : undefined;
      const row = graphHistoryRow(commit, () => {
        model.selected = commit.oid;
        model.notice = undefined;
        model.scroll = scroller(ctx.state)?.scrollTop;
        void showCommit(ctx, commit.oid, () => { paintList(ctx, model); void probeHistory(ctx, model); });
      }, { graph: graphRowSvg(rows[at], width, { incoming, unpushed, head }), color: rows[at].color, head, incoming, unpushed, cut }, undefined, { folder: ctx.state.folder, surface: 'panel' });
      if (commit.oid === model.selected) { row.classList.add('is-selected'); selectedRow = row; }
      list.append(row);
    });
    // Move selection with Up and Down without wrapping. Enter activates the button to open details.
    list.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = Array.from(list.querySelectorAll<HTMLButtonElement>('.history-row'));
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0) return;
      event.preventDefault();
      const to = Math.max(0, Math.min(items.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)));
      items.forEach((item, index) => item.classList.toggle('is-selected', index === to));
      model.selected = model.commits[to].oid;
      model.notice = undefined;
      items[to].focus();
    });
    nodes.push(list);
  }
  if (model.notice) nodes.push(node('p', 'lair-preview-notice', t(model.notice === 'gone' ? 'changes.history.selectedGone' : 'changes.history.selectedUnread')));
  if (model.error) nodes.push(node('p', 'lair-inline-error', t('changes.history.error', { reason: model.error })));
  // Explain time or output truncation so it never looks like an empty list.
  if (model.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.history.incomplete', { reason: wireLocal(model.incompleteI18n, model.incomplete) })));
  if (model.git === 'ok' && !model.commits.length && !model.loading && !model.error && !model.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.history.empty')));
  if (model.loading) nodes.push(node('p', 'lair-preview-notice changes-review-loading', t('changes.history.reading')));
  else if (model.more && model.start) {
    const more = button(commonText('common.more'), 'lair-handoff-open history-more');
    more.addEventListener('click', () => { void readPage(ctx, model, false); });
    nodes.push(more);
  }
  // Close menus from this panel's history rows before replacing the whole list to avoid stale targets.
  closeMenuIn(ctx.state.host);
  ctx.show(...nodes);
  if (ctx.state.history) ctx.state.history.list = { ctx, model, slot };
  // Restore selection and scroll position on return from details.
  if (model.scroll !== undefined) {
    const box = scroller(ctx.state);
    if (box) box.scrollTop = model.scroll;
    model.scroll = undefined;
    (selectedRow as HTMLElement | undefined)?.focus({ preventScroll: true });
  }
}

function backBar(label: string, back: () => void): HTMLElement {
  const bar = node('div', 'history-head');
  const button_ = button('', 'lair-handoff-open history-back');
  button_.innerHTML = `${icon('caret-left', 12)}<span>${label}</span>`;
  button_.addEventListener('click', back);
  bar.append(button_);
  return bar;
}

/** Commit details and changed files. Default to comparing with the first parent or an empty tree for the initial commit. */
async function showCommit(ctx: HistoryCtx, oid: string, back: () => void, parent?: string) {
  const state = ctx.state;
  ctx.show(backBar(commonText('common.back'), back), node('p', 'lair-preview-notice changes-review-loading', t('changes.commit.loading')));
  try {
    const { commit } = await window.lair.changes({ kind: 'read-commit', folder: state.folder, oid, ...(parent ? { parent } : {}) });
    if (!ctx.live()) return;
    if (!commit) throw new Error(t('changes.commit.noData'));
    paintCommit(ctx, commit, back, next => { void showCommit(ctx, oid, back, next); });
  } catch (reason) {
    if (ctx.live()) ctx.show(backBar(commonText('common.back'), back), node('p', 'lair-inline-error', t('changes.commit.error', { reason: messageOf(reason) })));
  }
}

function paintCommit(ctx: HistoryCtx, commit: CommitDetail, back: () => void, pick: (parent: string) => void) {
  const state = ctx.state;
  const info = node('div', 'history-detail');
  info.append(node('p', 'history-title', commit.subject || t('changes.history.noSubject')));
  const meta = node('p', 'history-meta', `${commit.author} · ${absoluteTime(commit.authorAt)}`);
  if (commit.committer !== commit.author || commit.committerAt !== commit.authorAt) meta.append(node('span', '', t('changes.commit.committer', { name: commit.committer, at: absoluteTime(commit.committerAt) })));
  info.append(meta);
  const hash = node('p', 'history-hashline');
  hash.append(node('code', 'history-hashfull', commit.oid));
  const copy = button(commonText('common.copy'));
  copy.title = t('changes.commit.copyHash');
  copy.addEventListener('click', () => { navigator.clipboard.writeText(commit.oid).then(() => toast(t('changes.commit.hashCopied'), 2000), () => toast(commonText('common.copyFailed'), 3000)); });
  hash.append(copy);
  info.append(hash);
  if (commit.parents.length) {
    const parents = node('p', 'history-parents');
    parents.append(node('span', '', commit.parents.length > 1 ? t('changes.commit.mergeParents') : t('changes.commit.parent')));
    if (commit.parents.length > 1) {
      const select = node('select', 'history-parent-select');
      select.setAttribute('aria-label', t('changes.commit.parentLabel'));
      commit.parents.forEach((parent, at) => {
        const name = ctx.names?.(parent);
        const option = node('option', '', name ? t('changes.commit.parentOptionNamed', { n: at + 1, hash: parent.slice(0, 7), name }) : t('changes.commit.parentOption', { n: at + 1, hash: parent.slice(0, 7) }));
        option.value = parent;
        option.selected = parent === commit.parent;
        select.append(option);
      });
      select.addEventListener('change', () => { if (select.value !== commit.parent) pick(select.value); });
      parents.append(select);
    } else parents.append(node('code', '', commit.parents[0].slice(0, 7)));
    info.append(parents);
  } else info.append(node('p', 'history-parents', t('changes.commit.first')));
  if (commit.body) info.append(node('pre', 'history-body', commit.body));
  if (commit.bodyTruncated) info.append(node('p', 'changes-help', t('changes.commit.bodyTruncated')));
  const status = node('p', 'lair-rule-status changes-review-status', '');
  status.hidden = true;
  const actions = node('div', 'history-actions');
  const quote = button(t('changes.commit.quote'));
  quote.title = t('changes.commit.quoteTitle');
  quote.addEventListener('click', () => {
    const target = reviewTarget(state.folder);
    const done = target.ok && appendToComposer(commitQuote(commit), target);
    status.textContent = done ? t('changes.quote.done') : target.ok ? t('changes.quote.failed') : target.reason;
    status.classList.toggle('is-error', !done);
    status.hidden = false;
  });
  const lockQuote = () => {
    quote.disabled = !inputOpen();
    quote.title = inputOpen() ? t('changes.commit.quoteTitle') : inputBlockReason();
  };
  lockQuote();
  onInputOpenChangeFor(quote, lockQuote);
  actions.append(quote);
  // Open the head repository's commit URL only for GitHub folders, either connected or identified by Git alone pending verification.
  // If details open before status is known, read stored data once without running gh before adding the button.
  const addOpen = (linked: GithubStatus | undefined) => {
    const url = githubCommitUrl(linked, commit.oid);
    if (!url) return;
    const open = button(t('changes.github.open'));
    open.title = t('changes.github.openUrl', { url });
    open.addEventListener('click', () => { openExternal(url); });
    actions.append(open);
  };
  const known = githubCache.get(state.folder)?.status;
  if (known) addOpen(known);
  else if (hostSupports('github-pr')) {
    void window.lair.changes({ kind: 'read-github', folder: state.folder, refresh: false }).then(({ github }) => {
      if (!github) return;
      if (!githubCache.has(state.folder)) githubCache.set(state.folder, github);
      addOpen(github.status);
    }, () => { /* Simply omit the button. */ });
  }
  info.append(actions, status);
  const nodes: HTMLElement[] = [backBar(commonText('common.back'), back), info];
  if (commit.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.history.incomplete', { reason: wireLocal(commit.incompleteI18n, commit.incomplete) })));
  const files = node('div', 'changes-review-files');
  const read = (path: string): Promise<BaseFileView | undefined> => {
    const file = commit.files.find(item => item.path === path);
    return window.lair.changes({ kind: 'read-commit-file', folder: state.folder, oid: commit.oid, ...(commit.parent ? { parent: commit.parent } : {}), path, ...(file?.oldPath ? { oldPath: file.oldPath } : {}) }).then(result => result.commitFile);
  };
  for (const file of commit.files) files.append(baseSection(state, read, { path: file.path, kind: file.kind === 'renamed' ? 'modified' : file.kind }, commit.files.length <= 3, file.oldPath));
  if (commit.files.length) nodes.push(node('p', 'changes-help history-files-head', commit.parent ? t('changes.commit.filesVs', { n: commit.files.length, hash: commit.parent.slice(0, 7) }) : t('changes.commit.files', { n: commit.files.length })), files);
  else if (!commit.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.commit.noFiles')));
  ctx.show(...nodes);
}

/** Commit quote for the input includes short hash, subject and changed files. */
function commitQuote(commit: CommitDetail): string {
  const lines = [t('changes.quote.commit', { hash: commit.short, subject: commit.subject }), `${commit.author} · ${absoluteTime(commit.authorAt)}`];
  if (commit.files.length) {
    lines.push(t(commit.incomplete ? 'changes.quote.filesIncomplete' : 'changes.quote.files', { n: commit.files.length }));
    for (const file of commit.files.slice(0, QUOTE_FILES)) lines.push(`- ${FILE_KIND_LABEL[file.kind]} ${file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}`);
    if (commit.files.length > QUOTE_FILES) lines.push(t('changes.quote.more', { n: commit.files.length - QUOTE_FILES }));
  }
  return lines.join('\n');
}

/** List commits touching the file and its path at each commit. Click for a read-only diff at that path and commit. */
async function showFileHistory(ctx: HistoryCtx, file: string) {
  const state = ctx.state;
  try {
    const { fileHistory } = await window.lair.changes({ kind: 'list-file-history', folder: state.folder, path: file });
    if (!ctx.live()) return;
    if (!fileHistory) throw new Error(t('changes.fileHistory.noData'));
    const paint = () => {
      const head = node('div', 'history-head');
      const title = node('span', 'changes-help history-head-text', t('changes.fileHistory.head', { file }));
      title.title = fileHistory.path;
      const all = button(t('changes.fileHistory.all'));
      all.addEventListener('click', () => { void loadHistory(state); });
      head.append(title, all);
      const nodes: HTMLElement[] = [head];
      if (fileHistory.note) nodes.push(node('p', 'lair-preview-notice', wireLocal(fileHistory.noteI18n, fileHistory.note)));
      if (fileHistory.items.length) {
        const list = node('div', 'history-list');
        for (const item of fileHistory.items) {
          const where = item.oldPath ? `${item.oldPath} → ${item.path}` : item.path !== fileHistory.path ? item.path : undefined;
          list.append(historyRow(item, () => showFileCommit(ctx, item, paint), where));
        }
        nodes.push(list);
      }
      if (fileHistory.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.history.incomplete', { reason: wireLocal(fileHistory.incompleteI18n, fileHistory.incomplete) })));
      else if (fileHistory.more) nodes.push(node('p', 'changes-help', t('changes.fileHistory.limit')));
      if (!fileHistory.items.length && !fileHistory.note && !fileHistory.incomplete) nodes.push(node('p', 'lair-preview-notice', t('changes.fileHistory.empty')));
      ctx.show(...nodes);
    };
    paint();
  } catch (reason) {
    if (ctx.live()) ctx.show(node('p', 'lair-inline-error', t('changes.fileHistory.error', { reason: messageOf(reason) })));
  }
}

/** Diff for the selected commit and path in file history. */
function showFileCommit(ctx: HistoryCtx, item: FileHistoryItem, back: () => void) {
  const state = ctx.state;
  const info = node('div', 'history-detail');
  info.append(node('p', 'history-title', item.subject || t('changes.history.noSubject')), node('p', 'history-meta', `${item.short} · ${item.author} · ${absoluteTime(item.at)}`));
  const whole = button(t('changes.fileHistory.wholeCommit'));
  whole.addEventListener('click', () => { void showCommit(ctx, item.oid, () => showFileCommit(ctx, item, back)); });
  info.append(whole);
  const read = (path: string): Promise<BaseFileView | undefined> => window.lair.changes({ kind: 'read-commit-file', folder: state.folder, oid: item.oid, path, ...(item.oldPath ? { oldPath: item.oldPath } : {}) }).then(result => result.commitFile);
  const files = node('div', 'changes-review-files');
  files.append(baseSection(state, read, { path: item.path, kind: item.kind === 'renamed' ? 'modified' : item.kind }, true, item.oldPath));
  ctx.show(backBar(t('changes.fileHistory.back'), back), info, files);
}

// File revision history

const VERSION_KIND_LABEL = lazy<FileVersionLine['kind']>({
  ai: () => 'AI', app: () => t('changes.version.kind.app'), outside: () => t('changes.version.kind.outside'), op: () => t('changes.version.kind.op'),
  overlap: () => t('changes.version.kind.overlap'), first: () => t('changes.version.kind.first'), now: () => t('changes.version.kind.now'),
});
const VERSION_KIND_HINT = lazy<FileVersionLine['kind']>({
  ai: () => t('changes.version.hint.ai'), app: () => t('changes.version.hint.app'), outside: () => t('changes.version.hint.outside'),
  op: () => t('changes.version.hint.op'), overlap: () => t('changes.version.hint.overlap'),
  first: () => t('changes.version.hint.first'), now: () => t('changes.version.hint.now'),
});
const VERSION_STATE_LABEL = lazy<'absent' | 'unknown' | 'gone'>({ absent: () => t('changes.version.state.absent'), unknown: () => t('changes.version.state.unknown'), gone: () => t('changes.version.state.gone') });

interface VersionsCtx { state: PanelState; live: () => boolean; handles: () => MergeHandle[]; clear: () => void }

/** One-line description. For ai show the original conversation title, engine and model. Otherwise describe the kind. */
function versionText(line: FileVersionLine): string {
  if (line.kind === 'now') return t(line.flags.includes('app') ? 'changes.version.text.nowApp' : 'changes.version.text.now');
  const source = line.sources?.[0];
  if (line.kind === 'ai' || line.kind === 'overlap') {
    const deleted = source ? source.deleted : line.deleted;
    const title = deleted ? t('changes.version.text.deletedChat') : (source?.title ?? line.title) || t('changes.version.text.untitledChat');
    const parts = line.kind === 'ai' ? [title] : [t('changes.version.text.overlap'), title];
    if (line.kind === 'ai') {
      if (line.engine) parts.push(engineDisplayName(line.engine) ?? line.engine);
      if (line.model) parts.push(line.model);
    }
    const more = (line.sources?.length ?? 0) - 1;
    if (more > 0) parts.push(t('changes.version.text.more', { n: more }));
    return parts.join(' · ');
  }
  return t(line.kind === 'app' ? 'changes.version.text.app' : line.kind === 'outside' ? 'changes.version.text.outside' : line.kind === 'op' ? 'changes.version.text.op' : 'changes.version.text.first');
}

function versionRow(line: FileVersionLine, selected: boolean, pick: () => void): HTMLButtonElement {
  const row = button('', `history-row versions-row${selected ? ' is-selected' : ''}`);
  row.setAttribute('aria-pressed', String(selected));
  const kind = node('span', `history-ref versions-kind is-${line.kind}`, VERSION_KIND_LABEL[line.kind]);
  kind.title = VERSION_KIND_HINT[line.kind];
  const text = versionText(line);
  const subject = node('span', 'history-subject', text);
  subject.title = text;
  row.append(kind, subject);
  const marks: string[] = [];
  if (line.flags.includes('mixed')) marks.push(t('changes.version.flag.mixed'));
  if (line.flags.includes('incomplete')) marks.push(t('changes.version.flag.incomplete'));
  if (line.flags.includes('unconfirmed')) marks.push(t('changes.version.flag.unconfirmed'));
  const stateMark = VERSION_STATE_LABEL[line.state];
  if (stateMark) marks.push(stateMark);
  for (const mark of marks) row.append(node('span', 'history-ref versions-mark', mark));
  if (line.added !== undefined || line.removed !== undefined) {
    const stat = node('span', 'versions-stat');
    stat.append(node('span', 'rc-add', `+${line.added ?? 0}`), node('span', 'rc-del', `−${line.removed ?? 0}`));
    row.append(stat);
  }
  row.append(node('span', 'history-date', formatRelativeTime(line.at)));
  row.addEventListener('click', pick);
  return row;
}

const isSvgFile = (path: string) => /\.svg$/i.test(path);

/**
 * SVG is text and would otherwise open only as a diff. Add a preview/code toggle above the diff editor.
 * Render only through img to prevent embedded scripts from running. Insert the returned node before the editor.
 */
function svgSwitch(editor: HTMLElement, source: () => string, start: 'preview' | 'code'): HTMLElement[] {
  const preview = node('div', 'changes-svg-preview');
  const show = (value: string) => {
    const on = value === 'preview';
    if (on) {
      const img = document.createElement('img');
      img.alt = '';
      img.style.maxWidth = '100%';
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source())}`;
      preview.replaceChildren(img);
    }
    preview.hidden = !on;
    editor.hidden = on;
  };
  const seg = panelSeg({
    label: t('changes.svg.label'), value: start,
    options: [{ value: 'preview', label: t('changes.svg.preview') }, { value: 'code', label: t('changes.svg.code') }],
    onChange: show,
  });
  show(start);
  return [seg.el, preview];
}

/** Open revision history for file relative to the open folder. */
async function loadVersions(state: PanelState, file: string, keep?: string, turnId?: string) {
  releaseAll(state);
  state.base = undefined;
  state.pr = undefined;
  state.history = undefined;
  state.versions = { file, handles: [] };
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  const versions = state.versions;
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, null));
  const view = node('div', 'history-view versions-view');
  state.host.replaceChildren(top, view);
  const ctx: VersionsCtx = {
    state, live: () => alive(state) && state.versions === versions, handles: () => versions.handles,
    clear: () => { for (const handle of versions.handles) handle.destroy(); versions.handles = []; },
  };
  view.replaceChildren(node('p', 'lair-preview-notice changes-review-loading', t('changes.version.loading')));
  try {
    const { versions: list } = await window.lair.changes({ kind: 'list-file-versions', folder: state.folder, path: file });
    if (!ctx.live()) return;
    if (!list) throw new Error(t('changes.version.noList'));
    paintVersions(ctx, view, file, list, keep ?? (turnId ? list.versions.find(line => line.kind !== 'now' && (line.turnId === turnId || line.sources?.some(source => source.turnId === turnId)))?.id : undefined));
  } catch (reason) {
    if (ctx.live()) view.replaceChildren(node('p', 'lair-inline-error', t('changes.version.listError', { reason: messageOf(reason) })));
  } finally { scheduleRender(); }
}

function paintVersions(ctx: VersionsCtx, view: HTMLElement, file: string, list: FileVersionList, keep?: string) {
  const state = ctx.state;
  let selected: FileVersionLine | undefined = keep ? list.versions.find(item => item.id === keep) : undefined;
  let base = '';
  let token = 0;
  const head = node('div', 'history-head');
  const title = node('span', 'changes-help history-head-text', t('changes.version.head', { name: list.name || basename(file), n: list.versions.length }));
  title.title = file;
  const reload = button(t('changes.refresh'));
  reload.addEventListener('click', () => { void loadVersions(state, file, selected?.id); });
  head.append(title, reload);
  const rows = node('div', 'history-list versions-list');
  const detail = node('div', 'history-detail versions-detail');
  const paintRows = () => {
    rows.replaceChildren(...list.versions.map(line => versionRow(line, line === selected, () => { selected = line; base = ''; paintRows(); void showVersion(); })));
  };
  const showVersion = async () => {
    ctx.clear();
    const mine = ++token;
    if (!selected) { detail.replaceChildren(); return; }
    const line = selected;
    const bar = node('div', 'history-meta versions-bar');
    const select = node('select', 'history-parent-select versions-base-select') as HTMLSelectElement;
    select.setAttribute('aria-label', t('changes.version.compareLabel'));
    const choices: Array<[string, string]> = [['', t('changes.version.cmp.prev')]];
    if (line.id !== 'now') choices.push(['now', t('changes.version.cmp.now')]);
    const realCount = list.versions.filter(item => item.id !== 'now').length;
    for (const [index, item] of list.versions.entries()) {
      if (item.id !== line.id && item.id !== 'now' && item.state === 'present') choices.push([item.id, t('changes.version.cmp.item', { kind: VERSION_KIND_LABEL[item.kind], when: formatRelativeTime(item.at), n: realCount - (list.versions[0]?.id === 'now' ? index - 1 : index) })]);
    }
    for (const [value, label] of choices) { const option = node('option', '', label); option.value = value; select.append(option); }
    select.value = base;
    select.addEventListener('change', () => { base = select.value; void showVersion(); });
    bar.append(node('span', '', `${VERSION_KIND_LABEL[line.kind]} · ${formatRelativeTime(line.at)}`), select);
    const actions = node('div', 'history-actions versions-actions');
    const status = node('p', 'changes-help versions-status');
    status.hidden = true;
    const say = (text: string, error = false) => { status.hidden = !text; status.textContent = text; status.classList.toggle('is-error', error); };
    const body = node('div', 'changes-review-body versions-compare');
    body.append(node('p', 'lair-preview-notice changes-review-loading', t('changes.diff.loading')));
    detail.replaceChildren(bar, actions, status, body);
    let version: FileVersionView | undefined;
    try {
      const [{ version: read }, api] = await Promise.all([
        window.lair.changes({ kind: 'read-file-version', folder: state.folder, path: file, id: line.id, ...(base ? { base } : {}) }), loadCodeView()]);
      if (!ctx.live() || token !== mine) return;
      version = read;
      if (!version) throw new Error(t('changes.version.noVersion'));
      if (version.image) {
        // Show image revisions side by side in place of a text diff.
        // Always specify the selected base or the base ID of the revision just read. The web client makes separate revision copies per base.
        const imageBase = base || version.baseId;
        const { versionImage } = await window.lair.changes({ kind: 'read-file-version-image', folder: state.folder, path: file, id: line.id, ...(imageBase ? { base: imageBase } : {}) });
        if (!ctx.live() || token !== mine) return;
        if (!versionImage) throw new Error(t('changes.version.noImage'));
        const baseLabel = select.selectedOptions[0]?.textContent ?? '';
        body.replaceChildren(imageCompare(versionImage.baseImage, baseLabel, versionImage.image, `${VERSION_KIND_LABEL[line.kind]} · ${formatRelativeTime(line.at)}`));
      } else if (!version.viewable || version.text === undefined) body.replaceChildren(node('p', 'changes-help changes-review-reason', wireLocal(version.reasonI18n, version.reason ?? t('changes.version.unviewable'))));
      else {
        const host = node('div', 'changes-review-editor');
        body.replaceChildren(host);
        const text = version.text;
        ctx.handles().push(api.merge({
          parent: host, name: basename(file), original: version.baseText ?? '', current: text, mode: 'view', autoHeight: true,
          dark: document.documentElement.dataset.theme !== 'light',
          blocked: () => null, onBlocked: () => undefined, onAccept: () => undefined, onReject: () => undefined, onDirty: () => undefined, onSave: () => undefined,
        }));
        // Render the editor first to measure its height before hiding it, then attach the toggle and start in preview.
        if (isSvgFile(file)) body.prepend(...svgSwitch(host, () => text, 'preview'));
      }
    } catch (reason) {
      if (ctx.live() && token === mine) body.replaceChildren(node('p', 'lair-inline-error', t('changes.diff.error', { reason: messageOf(reason) })));
    }
    if (!ctx.live() || token !== mine) return;
    actions.append(...versionButtons(ctx, file, list, line, version, say));
  };
  paintRows();
  const nodes: HTMLElement[] = [head];
  if (list.more) nodes.push(node('p', 'changes-help', t('changes.version.older')));
  if (list.versions.length) nodes.push(rows, detail);
  else nodes.push(node('p', 'lair-preview-notice', t('changes.version.empty')));
  view.replaceChildren(...nodes);
  if (selected) void showVersion();
}

/** Image revision pane with heading, image or failure reason, and size. */
function imageCell(side: VersionImageSide | undefined, label: string, alt: string): HTMLElement {
  const cell = node('figure', 'versions-image-cell');
  cell.append(node('figcaption', 'versions-image-head', label));
  if (side && 'dataUrl' in side) {
    const img = document.createElement('img');
    img.src = side.dataUrl;
    img.alt = alt;
    // Replace the pane with an explanation for non-images or unknown formats.
    img.addEventListener('error', () => { cell.replaceChildren(node('figcaption', 'versions-image-head', label), node('p', 'changes-help versions-image-reason', t('changes.version.imageFailed'))); }, { once: true });
    cell.append(img, node('span', 'versions-image-size', imageSize(side.size)));
  } else {
    cell.append(node('p', 'changes-help versions-image-reason', wireLocal(side?.reasonI18n, side?.reason ?? t('changes.version.noBase'))));
    if (side?.size !== undefined) cell.append(node('span', 'versions-image-size', imageSize(side.size)));
  }
  return cell;
}

function imageSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

function imageCompare(baseSide: VersionImageSide | undefined, baseLabel: string, side: VersionImageSide, label: string): HTMLElement {
  const box = node('div', 'versions-images');
  box.append(imageCell(baseSide, baseLabel, t('changes.version.baseImage')), imageCell(side, label, t('changes.version.pickedImage')));
  return box;
}

/** Sync revision buttons requiring input access. Subscribe only on remote screens where access can change and unsubscribe on DOM removal. */
function syncOpenButton(btn: HTMLButtonElement, title: string, busy: () => boolean): () => void {
  const sync = () => {
    btn.disabled = busy() || !inputOpen();
    btn.title = inputOpen() ? title : inputBlockReason();
  };
  sync();
  onInputOpenChangeFor(btn, sync);
  return sync;
}

/** Show actions for the selected revision according to revision, conversation and editor state. */
function versionButtons(ctx: VersionsCtx, file: string, list: FileVersionList, line: FileVersionLine, version: FileVersionView | undefined, say: (text: string, error?: boolean) => void): HTMLButtonElement[] {
  const state = ctx.state;
  const out: HTMLButtonElement[] = [];
  const busy = () => app.backendUnavailable || app.restarting;
  const present = line.state === 'present' && line.fileKind !== 'link';
  // Go to the original request.
  const source = line.sources?.[0];
  const sessionId = source ? source.sessionId : line.sessionId;
  const turnId = source ? source.turnId : line.turnId;
  if ((line.kind === 'ai' || line.kind === 'overlap') && sessionId && turnId && !(source ? source.deleted : line.deleted)) {
    const go = button(t('changes.version.goRequest'), 'lair-handoff-open versions-go');
    go.addEventListener('click', () => { jumpToTurn(sessionId, turnId, 'result', basename(file)); });
    out.push(go);
  }
  // Request edits based on this revision.
  if (present) {
    const ask = button(t('changes.version.ask'), 'lair-handoff-open versions-ask');
    const syncAsk = syncOpenButton(ask, t('changes.version.askTitle'), busy);
    ask.addEventListener('click', () => {
      if (!inputOpen()) return;
      ask.disabled = true;
      void askWithVersion(ctx, file, line, say).finally(syncAsk);
    });
    out.push(ask);
  }
  // Save a copy locally or on remote computers advertising support.
  if (present && hostSupports(GUEST_FEATURE_VERSION_COPY)) {
    const save = button(t('changes.version.saveCopy'), 'lair-handoff-open versions-save');
    const syncSave = syncOpenButton(save, '', busy);
    save.addEventListener('click', async () => {
      if (!inputOpen()) return;
      save.disabled = true;
      const web = isWebClient();
      say(t(web ? 'changes.version.preparing' : 'changes.version.pickPlace'));
      try {
        const saved = await window.lair.saveVersionCopy(state.folder, file, line.id);
        if (ctx.live()) say(saved ? t(web ? 'changes.version.webStarted' : 'changes.version.saved', { path: saved.path, size: web ? String(saved.size) : saved.size.toLocaleString(uiLocale()) }) : t('changes.version.saveCanceled'));
      } catch (reason) { if (ctx.live()) say(t('changes.version.saveError', { reason: messageOf(reason) }), true); }
      finally { syncSave(); }
    });
    out.push(save);
  }
  // Open only text revisions for current regular files in the editor. Omit the action for the already current content.
  if (version?.viewable && !version.image && version.text !== undefined && line.id !== 'now' && list.now.state === 'present' && hostSupports('project-edit')) {
    const text = version.text;
    const edit = button(t('changes.version.openEditor'), 'lair-handoff-open versions-edit');
    const syncEdit = syncOpenButton(edit, t('changes.version.openEditorTitle'), busy);
    edit.addEventListener('click', () => {
      if (!inputOpen()) return;
      edit.disabled = true;
      void openVersionInEditor(ctx, file, list, text, edit, say).finally(syncEdit);
    });
    out.push(edit);
  }
  return out;
}

/** Attach a revision copy and focus the input. Prefer its existing conversation, then the current pane's conversation, creating one in a new conversation pane. */
async function askWithVersion(ctx: VersionsCtx, file: string, line: FileVersionLine, say: (text: string, error?: boolean) => void) {
  const folder = ctx.state.folder;
  try {
    let pane = focusedPane();
    const origin = line.sources?.find(item => item.sessionId && !item.deleted)?.sessionId ?? line.sessionId;
    if (!peekPane && origin && sessionExists(origin)) { pane = openSession(origin, pane, 'human'); await refreshPane(pane); }
    else if (pane.terminal) { toast(t('changes.version.attach.terminal'), 3500); return; }
    let session = paneSession(pane);
    if (!session && pane.showingNew) session = await createSessionFor(pane);
    if (!session) { toast(t('changes.version.attach.noSession'), 3500); return; }
    const { attached } = await window.lair.changes({ kind: 'version-attach', folder, path: file, id: line.id, sessionId: session.id });
    if (!attached) throw new Error(t('changes.version.attach.failed'));
    await refreshPane(pane);
    focusComposer();
    toast(t('changes.version.attach.done', { name: attached.name }), 3500);
  } catch (reason) {
    toast(t('changes.version.attach.error', { reason: messageOf(reason) }), 5000);
    if (ctx.live()) say(t('changes.version.attach.error', { reason: messageOf(reason) }), true);
  }
}

/** Open the revision text in the project editor as an unsaved draft based on current disk content. Saving uses the editor's existing conflict checks. */
async function openVersionInEditor(ctx: VersionsCtx, file: string, list: FileVersionList, text: string, opener: HTMLElement, say: (text: string, error?: boolean) => void) {
  const folder = ctx.state.folder;
  try {
    const { text: disk } = await window.lair.projectFiles({ kind: 'read-text', folder, path: file });
    if (!disk) throw new Error(t('changes.version.noDisk'));
    if (!disk.editable) throw new Error(disk.reason || t('changes.version.notEditable'));
    if (!ctx.live()) return;
    // Compare with history at click time since another request may have added a revision. Base the draft on the freshly read disk hash.
    const fresh = await window.lair.changes({ kind: 'list-file-versions', folder, path: file }).then(value => value.versions).catch(() => undefined);
    if (!ctx.live()) return;
    const recorded = (fresh ?? list).versions.find(item => item.kind !== 'now')?.sha256;
    if (recorded !== disk.version && !await confirmDialog({
      title: t('changes.version.confirmNow.title'), body: t('changes.version.confirmNow.body'),
      confirmLabel: t('changes.version.confirmNow.ok'),
    })) return;
    if (!ctx.live()) return;
    const abs = disk.abs;
    if (unsavedEditPaths().some(path => pathWithin(path, abs, false))
      && !await confirmDialog({ title: t('changes.version.confirmDirty.title'), body: t('changes.version.confirmDirty.body'), confirmLabel: t('changes.version.confirmDirty.ok'), danger: true })) return;
    closeProjectTabsUnder(folder, file, false);
    drafts.delete(abs);
    if (text === disk.text) { say(t('changes.version.same')); return; }
    drafts.set(abs, { text, version: disk.version, name: basename(file) });
    openProjectFile(folder, file, opener, { pin: true });
  } catch (reason) {
    say(t('changes.version.openError', { reason: messageOf(reason) }), true);
  }
}

// GitHub PR pane

/** Latest read-github result per folder shared by the PR chip, switcher and pane. */
const githubCache = new Map<string, GithubReadResult>();
/** Refresh once on panel open if stored data is older than this. */
const GITHUB_STALE_MS = 60_000;
const GH_INSTALL_URL = 'https://cli.github.com';

const CHECK_LABEL = lazy<GithubCheck['bucket']>({ pass: () => t('changes.pr.check.pass'), fail: () => t('changes.pr.check.fail'), pending: () => t('changes.pr.check.pending'), cancel: () => t('changes.pr.check.cancel'), skip: () => t('changes.pr.check.skip'), unknown: () => t('changes.pr.check.unknown') });
const SUMMARY_LABEL = lazy<GithubPrRecord['checksSummary']>({ pass: () => t('changes.pr.check.pass'), fail: () => t('changes.pr.check.fail'), pending: () => t('changes.pr.check.pending'), cancel: () => t('changes.pr.check.cancel'), 'skip-only': () => t('changes.pr.summary.skipOnly'), none: () => t('changes.pr.summary.none'), unknown: () => t('changes.pr.check.unknown') });
const SUMMARY_TONE: Record<GithubPrRecord['checksSummary'], string> = { pass: 'is-pass', fail: 'is-fail', pending: 'is-pending', cancel: 'is-pending', 'skip-only': '', none: '', unknown: '' };
/** Check order is failed, pending, canceled, unknown, passed, skipped. */
const CHECK_ORDER: Record<GithubCheck['bucket'], number> = { fail: 0, pending: 1, cancel: 2, unknown: 3, pass: 4, skip: 5 };
const REVIEW_LABEL = lazy<'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'>({ APPROVED: () => t('changes.pr.review.approved'), CHANGES_REQUESTED: () => t('changes.pr.review.changesRequested'), REVIEW_REQUIRED: () => t('changes.pr.review.required') });
const MERGEABLE_LABEL = lazy<'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'>({ MERGEABLE: () => t('changes.pr.mergeable.yes'), CONFLICTING: () => t('changes.pr.mergeable.conflict'), UNKNOWN: () => t('changes.pr.mergeable.unknown') });
const MERGE_STATE_LABEL = lazy<'CLEAN' | 'BLOCKED' | 'BEHIND' | 'DIRTY' | 'UNSTABLE' | 'DRAFT' | 'HAS_HOOKS' | 'UNKNOWN'>({
  CLEAN: () => t('changes.pr.mergeState.clean'),
  BLOCKED: () => t('changes.pr.mergeState.blocked'),
  BEHIND: () => t('changes.pr.mergeState.behind'),
  DIRTY: () => t('changes.pr.mergeState.dirty'),
  UNSTABLE: () => t('changes.pr.mergeState.unstable'),
  DRAFT: () => t('changes.pr.mergeState.draft'),
  HAS_HOOKS: () => t('changes.pr.mergeState.hooks'),
  UNKNOWN: () => t('changes.pr.mergeState.unknown'),
});

const prStateLabel = (pr: GithubPrRecord) => t(pr.state === 'MERGED' ? 'changes.pr.state.merged' : pr.state === 'CLOSED' ? 'changes.pr.state.closed' : pr.isDraft ? 'changes.pr.state.draft' : 'changes.pr.state.open');
const prKey = (pr: GithubPrRecord) => `${pr.baseRepo}#${pr.number}`;
const checkedAt = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleString(uiLocale()) : '');
const checkedAgo = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? formatRelativeTime(Date.parse(iso)) : '');

function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000));
}

/** Show the PR pane and chip for local or supported hosts when the latest status indicates GitHub (exclude not-github and no-git). */
export function githubShown(folder: string): boolean {
  const status = githubCache.get(folder)?.status;
  return hostSupports('github-pr') && Boolean(status) && status!.kind !== 'not-github' && status!.kind !== 'no-git';
}

/** Prefer an open PR for the chip, otherwise the latest. */
function chipPr(prs: GithubPrRecord[]): GithubPrRecord | undefined {
  return prs.find(item => item.state === 'OPEN')
    ?? [...prs].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0];
}

function fillPrChip(chip: HTMLButtonElement) {
  const folder = chip.dataset.prFolder ?? '';
  const prs = githubCache.get(folder)?.prs ?? [];
  const pr = hostSupports('github-pr') ? chipPr(prs) : undefined;
  chip.hidden = !pr;
  syncPrRow(chip);
  if (!pr) return;
  const open = pr.state === 'OPEN';
  chip.className = `pr-chip${open ? ` ${SUMMARY_TONE[pr.checksSummary]}` : ''}`;
  chip.textContent = open ? `#${pr.number} ${prStateLabel(pr)} · ${pr.checksSummary === 'none' ? t('changes.pr.summary.none') : t('changes.pr.chip.checks', { summary: SUMMARY_LABEL[pr.checksSummary] })}` : `#${pr.number} ${prStateLabel(pr)}`;
  chip.title = t('changes.pr.chip.title', { title: pr.title, at: checkedAt(pr.lastCheckedAt) });
}

/** Render the PR chip immediately from stored data without running gh. Hide without an open PR and update all chips for the folder together. */
export function prChipFor(folder: string, open: () => void): HTMLButtonElement {
  const chip = button('', 'pr-chip');
  chip.dataset.prFolder = folder;
  chip.addEventListener('click', open);
  fillPrChip(chip);
  return chip;
}

/** Hide the entire worktree PR row when the chip, create and cleanup buttons are all hidden. */
function syncPrRow(item: HTMLElement) {
  const row = item.closest<HTMLElement>('.lair-wt-row');
  if (row) row.hidden = Array.from(row.querySelectorAll<HTMLElement>('button')).every(each => each.hidden);
}

function repaintPrChips(folder: string) {
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.pr-chip'))) if (chip.dataset.prFolder === folder) fillPrChip(chip);
  for (const item of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pr-create-folder]'))) if (item.dataset.prCreateFolder === folder) fillPrCreate(item);
  for (const item of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pr-clean-folder]'))) if (item.dataset.prCleanFolder === folder) fillPrClean(item);
}

/**
 * PR creation requires advertised host support, connected status, a branch other than the same repository's default branch,
 * and no open PR for this branch. Use the latest read result.
 */
function canCreatePr(folder: string): boolean {
  const result = githubCache.get(folder);
  const status = result?.status;
  // Hide PR creation in temporary conversation panes.
  return !paneSession(focusedPane())?.temporary && hostSupports('github-pr') && hostSupports('github-pr-create') && status?.kind === 'connected' && !status.sameAsBase && !result!.prs.some(item => item.state === 'OPEN')
    // Reserve this spot for worktree cleanup if the latest PR was merged.
    && chipPr(result!.prs)?.state !== 'MERGED';
}

function fillPrCreate(item: HTMLButtonElement) {
  item.hidden = !canCreatePr(item.dataset.prCreateFolder ?? '');
  item.disabled = !inputOpen();
  item.title = inputOpen() ? t('changes.pr.createTitle') : inputBlockReason();
  syncPrRow(item);
}

/** Hide the create button when unavailable and reevaluate all buttons for the folder together when results change. */
export function prCreateButton(folder: string, onLinked: () => void, className = 'lair-handoff-open pr-small'): HTMLButtonElement {
  const item = button(t('changes.pr.create'), className);
  item.dataset.prCreateFolder = folder;
  item.title = t('changes.pr.createTitle');
  item.addEventListener('click', () => { if (inputOpen()) void openPrCreate(folder, item, onLinked); });
  fillPrCreate(item);
  return item;
}

function fillPrClean(item: HTMLButtonElement) {
  const pr = hostSupports('github-pr') ? chipPr(githubCache.get(item.dataset.prCleanFolder ?? '')?.prs ?? []) : undefined;
  item.hidden = pr?.state !== 'MERGED';
  syncPrRow(item);
}

/** Cleanup next to the merged PR chip. The calling worktree window opens the cleanup dialog. */
export function prCleanButton(folder: string, run: () => void): HTMLButtonElement {
  const item = button(t('changes.pr.clean'), 'lair-handoff-open pr-small');
  item.dataset.prCleanFolder = folder;
  item.title = t('changes.pr.cleanTitle');
  item.addEventListener('click', run);
  fillPrClean(item);
  return item;
}

/** Outside the panel, read stored data once without running gh. Discard late results when live is false. */
export function readGithubQuiet(folder: string, live: () => boolean) {
  if (!hostSupports('github-pr')) return;
  void window.lair.changes({ kind: 'read-github', folder, refresh: false }).then(({ github }) => {
    if (!live() || !github) return;
    githubCache.set(folder, github);
    repaintPrChips(folder);
    // Creation requires connected status, so refresh once for unverified or stale data as in the panel.
    const { status, lastCheckedAt } = github;
    if (status.kind === 'not-github' || status.kind === 'no-git' || !hostSupports('github-pr-create')) return;
    if (status.kind !== 'unchecked' && lastCheckedAt && Date.now() - Date.parse(lastCheckedAt) <= GITHUB_STALE_MS) return;
    void window.lair.changes({ kind: 'read-github', folder, refresh: true }).then(({ github: fresh }) => {
      if (!live() || !fresh) return;
      githubCache.set(folder, fresh);
      repaintPrChips(folder);
    }, () => { /* Silently omit the button. */ });
  }, () => { /* Ignore failures since the chip requires stored data. */ });
}

/** Coalesce concurrent reads of stored watcher results per folder. */
const githubFollowing = new Set<string>();
/** Interval for keeping the backend's last-viewed time current while the PR pane is visible. */
const GITHUB_KEEP_MS = 120_000;
let followedSnapshot: unknown;

/** Panel with a visible PR pane, or undefined. */
function visiblePrPanel(): PanelState | undefined {
  const state = current;
  return state && alive(state) && state.pr ? state : undefined;
}

/**
 * Follow watcher updates by rereading stored data with refresh false and no gh call, updating the cache and redrawing the pane and chip.
 * Discard late results if the folder changed or the panel started another refresh.
 */
function followGithub(folder: string) {
  if (githubFollowing.has(folder) || !hostSupports('github-pr')) return;
  githubFollowing.add(folder);
  const before = visiblePrPanel();
  const token = before?.prToken;
  const seen = before?.folder === folder;
  void window.lair.changes({ kind: 'read-github', folder, refresh: false, ...(seen && inputOpen() ? { seen: true } : {}) }).then(({ github }) => {
    if (!github) return;
    const panel = current && alive(current) && current.folder === folder ? current : undefined;
    if (panel && panel.prToken !== token && before === panel) return;
    githubCache.set(folder, github);
    repaintPrChips(folder);
    if (panel) { repaintModes(panel); if (panel.pr) paintPr(panel); }
  }, () => { /* Retry on the next update. */ }).finally(() => { githubFollowing.delete(folder); });
}

/** After a full host update, reread stored data for each folder with an open PR pane or visible chip. */
function followGithubAll() {
  if (!hostSupports('github-pr')) return;
  const folders = new Set<string>();
  const panel = visiblePrPanel();
  if (panel) folders.add(panel.folder);
  for (const chip of Array.from(document.querySelectorAll<HTMLElement>('.pr-chip[data-pr-folder]'))) if (!chip.hidden && chip.dataset.prFolder) folders.add(chip.dataset.prFolder);
  for (const folder of folders) followGithub(folder);
}

/** Redraw the Git tab header and switcher when the PR subtab appears or disappears. */
function repaintModes(state: PanelState) {
  const sub = state.pr ? 'pr' : state.versions ? null : state.history ? 'history' : 'changes';
  for (const old of Array.from(state.host.querySelectorAll<HTMLElement>('.git-head'))) {
    const next = gitHeader(state.folder, sub);
    if (next !== old) old.replaceWith(next);
  }
  for (const old of Array.from(state.host.querySelectorAll<HTMLElement>('.changes-mode'))) {
    const next = modeRow(state);
    if (next) old.replaceWith(next); else old.remove();
  }
}

/** Add the view switcher to the Changes subtab header for worktrees only. */
function appendMode(top: HTMLElement, state: PanelState) {
  const row = modeRow(state);
  if (row) top.append(row);
}

/**
 * On panel open read stored data (refresh:false) and refresh once if unverified or older than 60 seconds.
 * readGithub discards late results after panel closure or folder changes.
 */
const githubPrimedAt = new Map<string, number>();
/** After changing gh accounts or signing out in Git settings, clear the UI connection cache and 60-second start records to refresh on next open. */
export function forgetGithubStatus(): void { githubCache.clear(); githubPrimedAt.clear(); }
function primeGithub(state: PanelState) {
  if (state.prPrimed || !hostSupports('github-pr')) return;
  state.prPrimed = true;
  // Avoid restarting on each subtab switch if this folder already started within 60 seconds and has results.
  const startedAt = githubPrimedAt.get(state.folder);
  if (startedAt !== undefined && Date.now() - startedAt < GITHUB_STALE_MS && githubCache.has(state.folder)) return;
  githubPrimedAt.set(state.folder, Date.now());
  void readGithub(state, false).then(result => {
    if (!result) return;
    const { status, lastCheckedAt } = result;
    if (status.kind === 'not-github' || status.kind === 'no-git') return;
    if (status.kind === 'unchecked' || !lastCheckedAt || Date.now() - Date.parse(lastCheckedAt) > GITHUB_STALE_MS) void readGithub(state, true);
  });
}

async function readGithub(state: PanelState, refresh: boolean): Promise<GithubReadResult | undefined> {
  const folder = state.folder;
  const token = ++state.prToken;
  if (refresh) { state.prBusy = true; state.prFail = undefined; if (state.pr) paintPr(state); }
  try {
    // Reads for folders with a visible PR pane mark their check failure events as seen.
    const { github } = await window.lair.changes({ kind: 'read-github', folder, refresh, ...(state.pr && inputOpen() ? { seen: true } : {}) });
    if (!alive(state) || token !== state.prToken) return undefined;
    if (!github) throw new Error(t('changes.pr.noInfo'));
    githubCache.set(folder, github);
    state.prFail = undefined;
    return github;
  } catch (reason) {
    if (alive(state) && token === state.prToken) state.prFail = messageOf(reason);
    return undefined;
  } finally {
    if (alive(state) && token === state.prToken) {
      state.prBusy = false;
      repaintPrChips(folder);
      repaintModes(state);
      if (state.pr) paintPr(state);
    }
  }
}

/** Open the PR pane. */
function loadPr(state: PanelState) {
  releaseAll(state);
  state.base = undefined;
  state.history = undefined;
  state.versions = undefined;
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  // Set PR state before rendering the switcher so PR appears selected and Changes can navigate back.
  const view = node('div', 'pr-view');
  state.pr = { view, open: state.pr?.open ?? new Map() };
  // Mark as seen when the pane appears since chip-only reads omitted seen. Read-only screens must leave shared markers intact.
  if (inputOpen()) void window.lair.changes({ kind: 'read-github', folder: state.folder, refresh: false, seen: true }).catch(() => { /* Only the marker failed. */ });
  const top = node('div', 'changes-review-top');
  top.append(gitHeader(state.folder, 'pr'));
  state.host.replaceChildren(top, view);
  paintPr(state);
  scheduleRender();
}

function smallButton(label: string, title: string, click: () => void): HTMLButtonElement {
  const item = button(label, 'lair-handoff-open pr-small');
  item.title = title;
  item.addEventListener('click', click);
  return item;
}

/** Open the folder terminal and type gh auth login, leaving Enter to the user. Remote guests see instructions only. */
function loginAction(state: PanelState, host: string): HTMLElement | null {
  if (remoteGuestWindow()) return node('span', 'pr-status-note', t('changes.pr.remoteLogin'));
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return null;
  const command = `gh auth login --hostname ${host}`;
  return smallButton(t('changes.pr.loginButton'), t('changes.pr.loginTitle', { command }), () => { openShellTerminal(focusedPane(), { cwd: state.folder, command, typeOnly: true }); });
}

export function statusText(status: GithubStatus): string {
  switch (status.kind) {
    case 'connected': {
      const same = status.baseRepo.toLowerCase() === status.headRepo.toLowerCase();
      return `${status.host} · ${status.login} · ${same ? `${status.baseRepo} · ${status.headBranch}` : t('changes.pr.status.fork', { base: status.baseRepo, head: `${status.headRepo}:${status.headBranch}` })}`;
    }
    case 'gh-missing': return t('changes.pr.status.ghMissing');
    case 'gh-old': return t('changes.pr.status.ghOld', { version: status.version ? `(${status.version})` : '' });
    case 'logged-out': return t('changes.pr.status.loggedOut', { host: status.host });
    case 'no-access': return t('changes.pr.status.noAccess', { repo: status.repo });
    case 'unchecked': return t('changes.pr.status.unchecked');
    case 'error': case 'detached': case 'no-git': return wireLocal(status.reasonI18n, status.reason);
    default: return '';
  }
}

/** Top row shows status and next action with last check and refresh at the far right. */
function prStatusRow(state: PanelState, result: GithubReadResult | undefined): HTMLElement {
  const row = node('div', 'pr-status');
  const main = node('span', 'pr-status-text');
  const status = result?.status;
  main.textContent = status ? statusText(status) : state.prFail ? '' : t('changes.pr.loading');
  if (status?.kind === 'connected') main.classList.add('is-connected');
  if (status && 'reason' in status && status.kind !== 'error' && status.kind !== 'detached' && status.kind !== 'no-git') main.title = wireLocal(status.reasonI18n, status.reason);
  row.append(main);
  if (status?.kind === 'gh-missing') row.append(smallButton(t('changes.pr.installGuide'), t('changes.github.openUrl', { url: GH_INSTALL_URL }), () => { openExternal(GH_INSTALL_URL); }));
  if (status?.kind === 'logged-out') { const login = loginAction(state, status.host); if (login) row.append(login); }
  const side = node('span', 'pr-status-side');
  const iso = result?.lastCheckedAt;
  if (iso && checkedAgo(iso)) {
    const when = node('span', 'pr-status-when', t('changes.pr.lastChecked', { ago: checkedAgo(iso) }));
    when.title = checkedAt(iso);
    side.append(when);
  }
  const refresh = button(state.prBusy ? t('changes.history.reading') : t('changes.refresh'), 'lair-handoff-open pr-small');
  refresh.disabled = Boolean(state.prBusy);
  refresh.title = t('changes.pr.refreshTitle');
  refresh.addEventListener('click', () => { void readGithub(state, true); });
  side.append(refresh);
  row.append(side);
  return row;
}

const durationText = (check: GithubCheck): string => {
  if (check.bucket === 'pending') return t('changes.pr.check.running');
  const start = Date.parse(check.startedAt ?? '');
  const end = Date.parse(check.completedAt ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const total = Math.round((end - start) / 1000);
  if (total < 60) return commonText('common.elapsed.seconds', { s: total });
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return total % 60 ? commonText('common.elapsed.minutesSeconds', { m: minutes, s: total % 60 }) : commonText('common.elapsed.minutes', { m: minutes });
  return commonText('common.elapsed.hoursMinutes', { h: Math.floor(minutes / 60), m: minutes % 60 });
};

/** PR folder and number for requesting fixes using failure logs. Omit the button when absent. */
function checkRow(check: GithubCheck, pr?: { folder: string; number: number }): HTMLElement {
  const row = node('div', 'pr-check');
  const raw = [check.status && `status ${check.status}`, check.conclusion && `conclusion ${check.conclusion}`, check.state && `state ${check.state}`].filter(Boolean).join(' · ');
  row.append(node('span', `pr-check-bucket is-${check.bucket}`, CHECK_LABEL[check.bucket]));
  const name = node('span', 'pr-check-name', check.name);
  name.title = `${check.name}${check.workflow ? ` · ${check.workflow}` : ''}${raw ? `\n${t('changes.pr.check.raw', { raw })}` : ''}`;
  row.append(name);
  if (check.workflow) row.append(node('span', 'pr-check-workflow', check.workflow));
  const time = durationText(check);
  if (time) row.append(node('span', 'pr-check-time', time));
  if (check.required === true) row.append(node('span', 'pr-check-required', t('changes.pr.check.required')));
  // Only failed or canceled Actions checks with run and job IDs qualify. Fetch only that job's log for review and insertion from preview.
  if (pr && hostSupports('github-issues') && (check.bucket === 'fail' || check.bucket === 'cancel') && check.runId && check.jobId) {
    const log = smallButton(t('changes.pr.check.fixLog'), t('changes.pr.check.fixLogTitle'), () => { openCheckLogPreview(pr.folder, pr.number, check, log); });
    row.append(log);
  }
  if (check.url) {
    const url = check.url;
    row.append(smallButton(commonText('common.open'), t('changes.github.openUrl', { url }), () => { openExternal(url); }));
  }
  return row;
}

/** Collapsible group with expansion state retained in pr.open across renders. */
function prDetails(state: PanelState, key: string, summary: string, fallbackOpen: boolean, ...body: HTMLElement[]): HTMLElement {
  const details = node('details', 'pr-details');
  details.open = state.pr?.open.get(key) ?? fallbackOpen;
  details.addEventListener('toggle', () => { state.pr?.open.set(key, details.open); });
  details.append(node('summary', 'pr-details-summary', summary), ...body);
  return details;
}

function prLine(label: string, ...value: Array<HTMLElement | string>): HTMLElement {
  const line = node('div', 'pr-line');
  line.append(node('span', 'pr-line-label', label));
  const holder = node('span', 'pr-line-value');
  holder.append(...value);
  line.append(holder);
  return line;
}

function prCard(state: PanelState, pr: GithubPrRecord, past: boolean): HTMLElement {
  const card = node('div', `pr-card${past ? ' is-past' : ''}`);
  const head = node('div', 'pr-card-head');
  const title = node('span', 'pr-card-title', `#${pr.number} ${pr.title}`);
  title.title = `#${pr.number} ${pr.title}\n${pr.baseRepo} · ${pr.headRepo}:${pr.headBranch} → ${pr.baseBranch}`;
  head.append(title, node('span', `pr-state is-${pr.state.toLowerCase()}${pr.state === 'OPEN' && pr.isDraft ? ' is-draft' : ''}`, prStateLabel(pr)),
    smallButton(t('changes.github.open'), t('changes.github.openUrl', { url: pr.url }), () => { openExternal(pr.url); }));
  card.append(head);
  // Never count checks the app has not verified as passing.
  const counts = (['fail', 'pending', 'cancel', 'pass', 'skip', 'unknown'] as const).filter(key => pr.checksCounts[key]).map(key => t('changes.pr.counts.item', { label: CHECK_LABEL[key], n: pr.checksCounts[key] })).join(' · ');
  const summary = node('span', `pr-summary ${SUMMARY_TONE[pr.checksSummary]}`, SUMMARY_LABEL[pr.checksSummary]);
  card.append(prLine(t('changes.pr.line.checks'), summary, ...(counts ? [node('span', 'pr-line-sub', counts)] : [])));
  const review = REVIEW_LABEL[pr.reviewDecision] ?? pr.reviewDecision;
  if (review) card.append(prLine(t('changes.pr.line.review'), review));
  if (pr.state === 'OPEN' && (pr.mergeable || pr.mergeStateStatus)) {
    const parts = [MERGEABLE_LABEL[pr.mergeable] ?? pr.mergeable, MERGE_STATE_LABEL[pr.mergeStateStatus] ?? pr.mergeStateStatus].filter(Boolean);
    const merge = prLine(t('changes.pr.line.merge'), parts.join(' · '));
    merge.title = `mergeable: ${pr.mergeable || t('changes.pr.none')} · mergeStateStatus: ${pr.mergeStateStatus || t('changes.pr.none')}`;
    card.append(merge);
  }
  // Omit times matching the pane header. Only older PRs skipped by this refresh retain a separate time.
  const ago = pr.lastCheckedAt !== githubCache.get(state.folder)?.lastCheckedAt ? checkedAgo(pr.lastCheckedAt) : '';
  if (ago) { const when = prLine(t('changes.pr.line.checked'), t('changes.pr.lastChecked', { ago })); when.title = checkedAt(pr.lastCheckedAt); card.append(when); }
  if (pr.checks.length) {
    const unknownRequired = pr.checks.some(check => check.required === 'unknown');
    const checks = [...pr.checks].sort((a, b) => CHECK_ORDER[a.bucket] - CHECK_ORDER[b.bucket]);
    const list = node('div', 'pr-checks');
    list.append(...checks.map(check => checkRow(check, { folder: state.folder, number: pr.number })));
    card.append(prDetails(state, `checks:${prKey(pr)}`, t(unknownRequired ? 'changes.pr.checksSummaryUnknown' : 'changes.pr.checksSummary', { n: pr.checks.length }), !past, list));
  }
  // Load review comments on first expansion. Only reading and inserting into the input are supported.
  if (hostSupports('github-issues')) {
    const reviewKey = `reviews:${prKey(pr)}`;
    card.append(reviewsSection(state.folder, pr.number, pr.url, state.pr?.open.get(reviewKey) ?? false, value => { state.pr?.open.set(reviewKey, value); }));
  }
  return card;
}

function paintPr(state: PanelState) {
  const pr = state.pr;
  if (!pr) return;
  const result = githubCache.get(state.folder);
  const nodes: HTMLElement[] = [prStatusRow(state, result)];
  // On refresh failure preserve stored data and show only the reason and last check time above.
  const failure = state.prFail ?? (result?.status.kind === 'connected' || result?.status.kind === 'unchecked' ? result.refreshError : undefined);
  if (failure) {
    const when = checkedAt(result?.lastCheckedAt);
    const shown = failure === result?.refreshError ? wireLocal(result?.refreshErrorI18n, failure) : failure;
    nodes.push(node('p', 'lair-inline-error pr-failure', t(when ? 'changes.pr.readFailedAt' : 'changes.pr.readFailed', { reason: shown, at: when })));
  }
  if (result?.status.kind === 'no-access' && result.status.reason) nodes.push(node('p', 'pr-status-note', wireLocal(result.status.reasonI18n, result.status.reason)));
  if (result) {
    const open = result.prs.filter(item => item.state === 'OPEN');
    const past = result.prs.filter(item => item.state !== 'OPEN');
    if (!result.prs.length && result.status.kind === 'connected') {
      if (result.status.sameAsBase) {
        const empty = node('div', 'pr-empty');
        empty.append(node('span', '', t('changes.pr.defaultBranch')),
          smallButton(t('changes.pr.branchWindow'), t('changes.pr.branchWindowTitle'), () => {
            const opener = pr.view.querySelector<HTMLElement>('.pr-empty .pr-small') ?? pr.view;
            openBranchWindow(state.folder, opener, () => {
              refreshHeaderSync(true);
              if (alive(state)) void readGithub(state, true);
            });
          }));
        nodes.push(empty);
      } else {
        const empty = node('div', 'pr-empty');
        empty.append(node('span', '', t('changes.pr.noPr')),
          prCreateButton(state.folder, () => { if (alive(state)) { void readGithub(state, true); } }));
        nodes.push(empty);
      }
    }
    for (const item of open) nodes.push(prCard(state, item, false));
    if (past.length) {
      const box = node('div', 'pr-past');
      box.append(...past.map(item => prCard(state, item, true)));
      nodes.push(prDetails(state, 'past', t('changes.pr.past', { n: past.length }), false, box));
    }
  }
  pr.view.replaceChildren(...nodes);
}

/**
 * Build the PR creation form using the standard .modal layout so results remain visible during creation.
 * confirmDialog closes immediately on click. Closing this dialog leaves host creation running and reopening shows creation history.
 * Preview the exact commit and check sections appended to the body on creation. Never include the original request text.
 */
function openPrCreate(folder: string, opener: HTMLElement, onLinked: () => void) {
  dismissModal('.modal-overlay[data-pr-create]');
  const overlay = node('div', 'modal-overlay');
  overlay.dataset.prCreate = '';
  const modal = node('div', 'modal pr-create-modal');
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', t('changes.pr.create'));
  const content = node('div', 'lair-merge pr-create');
  const buttons = node('div', 'modal-buttons');
  const cancel = button(commonText('common.close'), 'btn btn-ghost modal-cancel');
  const confirm = button(t('changes.pr.createConfirm'), 'btn btn-primary modal-confirm');
  buttons.append(cancel, confirm);
  modal.append(node('div', 'modal-title', t('changes.pr.create')), content, buttons);
  overlay.append(modal);
  document.body.append(overlay);
  const release = openModal(overlay, modal, cancel);
  let closed = false;
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && isTopModal(overlay)) { event.preventDefault(); event.stopPropagation(); close(); }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    release();
    if (opener.isConnected) opener.focus();
  };
  onModalDismiss(overlay, close);
  document.addEventListener('keydown', onKey, true);
  cancel.addEventListener('click', close);

  let draft: GithubPrDraft | undefined;
  let loading = true;
  let loadError = '';
  let base = '';
  let title = '';
  let body = '';
  let titleEdited = false;
  let bodyEdited = false;
  let asDraft = true;
  let withCommits = false;
  let withVerify = false;
  /** Issue linking options are reference (default), resolve or omit. */
  let issueMode: 'refs' | 'fixes' | 'none' = 'refs';
  const picked = new Set<string>();
  let busy = false;
  let failure = '';
  /** Offer reload beside the inline error when creation is rejected because the branch or commit changed. */
  let changed = false;
  let token = 0;

  const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();
  // Cross-repository issues allow only owner/repo#N references without Fixes.
  const issueLine = (): string => {
    const issue = draft?.issue;
    if (!issue || issueMode === 'none') return '';
    const ref = issue.sameRepo ? `#${issue.number}` : `${issue.repo}#${issue.number}`;
    return `${issueMode === 'fixes' && issue.sameRepo ? 'Fixes' : 'Refs'} ${ref}`;
  };
  const appended = (): string[] => {
    const sections: string[] = [];
    if (!draft) return sections;
    if (withCommits && draft.commits.length && draft.commitCount !== null) {
      const lines = draft.commits.map(commit => `- ${commit.short} ${oneLine(commit.subject)}`);
      if (draft.commitCount > draft.commits.length) lines.push(t('changes.pr.body.more', { n: draft.commitCount - draft.commits.length }));
      sections.push([t('changes.pr.body.commits'), ...lines].join('\n'));
    }
    if (withVerify) {
      const lines: string[] = [];
      draft.verify.forEach((item, index) => {
        item.verified.forEach((text, line) => { if (picked.has(`${index}:v:${line}`)) lines.push(t('changes.pr.body.verified', { text: oneLine(text) })); });
        item.unverified.forEach((text, line) => { if (picked.has(`${index}:u:${line}`)) lines.push(t('changes.pr.body.unverified', { text: oneLine(text) })); });
      });
      if (lines.length) sections.push([t('changes.pr.body.verifyHead'), ...lines].join('\n'));
    }
    const link = issueLine();
    if (link) sections.push(link);
    return sections;
  };
  const composeBody = () => [body.trimEnd(), ...appended()].filter(Boolean).join('\n\n');

  const running = () => ['pushing', 'pushed', 'creating'].includes(draft?.create?.stage ?? '');
  const syncConfirm = () => {
    const connected = draft?.status.kind === 'connected';
    const reason = loading ? t('changes.pr.why.loading') : !draft ? t('changes.pr.why.noDraft') : !connected ? t('changes.pr.why.notConnected')
      : draft.openPr ? t('changes.pr.why.hasOpen') : running() ? t('changes.pr.why.elsewhere') : busy ? t('changes.pr.why.busy') : !base ? t('changes.pr.why.noBase') : !title.trim() ? t('changes.pr.why.noTitle') : '';
    confirm.hidden = Boolean(draft?.openPr);
    confirm.disabled = Boolean(reason);
    confirm.title = reason || t('changes.pr.confirmTitle');
    cancel.title = busy ? t('changes.pr.cancelBusyTitle') : '';
  };

  const pickRow = (label: string, checked: boolean, change: (value: boolean) => void, blocked = false): HTMLElement => {
    const line = node('label', 'lair-merge-method');
    const input = node('input') as HTMLInputElement;
    input.type = 'checkbox'; input.checked = checked && !blocked; input.disabled = busy || blocked;
    input.addEventListener('change', () => { change(input.checked); paint(); });
    line.append(input, node('span', '', label));
    return line;
  };
  const head = (text: string) => node('p', 'lair-wt-label lair-wt-head', text);
  const note = (text: string, error = false) => node('p', `lair-wt-note${error ? ' lair-wt-error' : ''}`, text);

  function form(current: GithubPrDraft, status: Extract<GithubPrDraft['status'], { kind: 'connected' }>): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    const record = current.create;
    if (record?.stage === 'unknown') nodes.push(note(`${t('changes.pr.unknownStage')}${record.reason ? `\n${wireLocal(record.reasonI18n, record.reason)}` : ''}`, true));
    else if (record?.stage === 'failed') nodes.push(note(t('changes.pr.failedBefore', { reason: wireLocal(record.reasonI18n, record.reason ?? '') }), true));
    else if (running()) nodes.push(note(t('changes.pr.runningElsewhere')));
    if (current.readError) nodes.push(note(t('changes.pr.openReadError', { reason: wireLocal(current.readErrorI18n, current.readError) }), true));

    nodes.push(head(t('changes.pr.form.base')));
    const baseLine = node('div', 'pr-create-base');
    baseLine.append(node('span', '', `${status.baseRepo} · `));
    const select = node('select', 'lair-place-base') as HTMLSelectElement;
    select.setAttribute('aria-label', t('changes.pr.form.baseBranch'));
    select.disabled = busy;
    for (const name of current.baseBranches) {
      const option = node('option', '', name) as HTMLOptionElement;
      option.value = name; option.selected = name === base;
      select.append(option);
    }
    select.addEventListener('change', () => { picked.clear(); void load(select.value); });
    baseLine.append(select);
    nodes.push(baseLine);
    nodes.push(head(t('changes.pr.form.head')));
    nodes.push(node('p', 'pr-create-head', `${current.headRepo}:${current.headBranch}`));

    nodes.push(head(t('changes.pr.form.title')));
    const titleInput = node('input', 'lair-wt-input') as HTMLInputElement;
    titleInput.type = 'text'; titleInput.maxLength = 256; titleInput.value = title; titleInput.disabled = busy;
    titleInput.setAttribute('aria-label', t('changes.pr.form.titleLabel'));
    titleInput.addEventListener('input', () => { title = titleInput.value; titleEdited = true; syncConfirm(); });
    nodes.push(titleInput);
    nodes.push(head(t('changes.pr.form.body')));
    const bodyInput = node('textarea', 'lair-wt-input pr-create-body') as HTMLTextAreaElement;
    bodyInput.rows = 8; bodyInput.maxLength = 65_536; bodyInput.value = body; bodyInput.disabled = busy;
    bodyInput.setAttribute('aria-label', t('changes.pr.form.bodyLabel'));
    bodyInput.addEventListener('input', () => { body = bodyInput.value; bodyEdited = true; });
    nodes.push(bodyInput);

    nodes.push(pickRow(t('changes.pr.form.asDraft'), asDraft, value => { asDraft = value; }));
    // If Git cannot count commits (null), the list is unreliable too. Keep the option off and disabled.
    nodes.push(pickRow(t('changes.pr.form.withCommits', { heading: t('changes.pr.body.commits') }), withCommits && current.commitCount !== null, value => { withCommits = value; }, current.commitCount === null));
    nodes.push(pickRow(t('changes.pr.form.withVerify'), withVerify, value => { withVerify = value; }));
    if (withVerify) {
      if (!current.verify.length) nodes.push(note(t('changes.pr.form.noVerify')));
      current.verify.forEach((item, index) => {
        const box = node('div', 'pr-create-verify');
        box.append(node('p', 'lair-wt-note', `${item.sessionTitle || t('changes.pr.form.untitled')} · ${formatRelativeTime(item.finishedAt)}`));
        item.verified.forEach((text, line) => {
          const key = `${index}:v:${line}`;
          box.append(pickRow(t('changes.pr.form.verified', { text: oneLine(text) }), picked.has(key), value => { if (value) picked.add(key); else picked.delete(key); }));
        });
        item.unverified.forEach((text, line) => {
          const key = `${index}:u:${line}`;
          box.append(pickRow(t('changes.pr.form.unverified', { text: oneLine(text) }), picked.has(key), value => { if (value) picked.add(key); else picked.delete(key); }));
        });
        nodes.push(box);
      });
    }
    const issue = current.issue;
    if (issue) {
      nodes.push(head(t('changes.pr.form.issue')));
      nodes.push(note(`${issue.sameRepo ? '' : `${issue.repo} `}#${issue.number} ${oneLine(issue.title)}`));
      const ref = issue.sameRepo ? `#${issue.number}` : `${issue.repo}#${issue.number}`;
      const choices: Array<['refs' | 'fixes' | 'none', string]> = [['refs', t('changes.pr.form.refs', { ref })]];
      if (issue.sameRepo) choices.push(['fixes', t('changes.pr.form.fixes', { ref })]);
      choices.push(['none', t('changes.pr.form.none')]);
      for (const [value, label] of choices) {
        const line = node('label', 'lair-merge-method');
        const input = node('input');
        input.type = 'radio'; input.name = 'pr-create-issue'; input.checked = issueMode === value; input.disabled = busy;
        input.addEventListener('change', () => { if (input.checked) { issueMode = value; paint(); } });
        line.append(input, node('span', '', label));
        nodes.push(line);
      }
    }
    const extra = appended();
    if (extra.length) {
      nodes.push(note(t('changes.pr.form.appendHint')));
      nodes.push(node('pre', 'pr-create-append', extra.join('\n\n')));
    }

    nodes.push(head(t('changes.pr.form.push')));
    if (current.baseMissing) nodes.push(note(t('changes.pr.form.baseMissing')));
    else {
      const count = (value: number | null, unit: 'commits' | 'files') => (value === null ? t(`changes.pr.form.unknown.${unit}`) : t(`changes.pr.form.count.${unit}`, { n: value }));
      nodes.push(note(`${t('changes.pr.form.vsBase', { commits: count(current.commitCount, 'commits'), files: count(current.changedFiles, 'files') })}${current.commitCount === 0 ? ` · ${t('changes.pr.form.noDiffCommits')}` : ''}`));
      if (current.commits.length && current.commitCount !== null) {
        const list = node('ul', 'lair-wt-files');
        for (const commit of current.commits.slice(0, 5)) list.append(node('li', 'lair-wt-file', `${commit.short} ${oneLine(commit.subject)}`));
        if (current.commitCount > 5) list.append(node('li', 'lair-wt-file', t('changes.pr.form.more', { n: current.commitCount - 5 })));
        nodes.push(list);
      }
    }
    if (current.uncommitted === null) nodes.push(note(t('changes.pr.form.uncommittedUnknown')));
    else if (current.uncommitted > 0) nodes.push(note(t('changes.pr.form.uncommitted', { n: current.uncommitted })));
    // Show a small explanation for counts unavailable due to Git failures.
    if (current.gitError) nodes.push(node('p', 'lair-wt-note pr-create-giterror', t('changes.pr.form.gitError', { reason: current.gitErrorI18n?.length ? current.gitErrorI18n.map(line => wireLocal(line, current.gitError!)).join(' / ') : current.gitError })));
    if (!current.hasUpstream) nodes.push(note(t('changes.pr.form.firstPush', { repo: current.headRepo })));
    return nodes;
  }

  function paint() {
    if (closed) return;
    const nodes: HTMLElement[] = [];
    if (loading) nodes.push(note(t('changes.history.reading')));
    else if (!draft) nodes.push(note(loadError || t('changes.pr.form.noInfo'), true));
    else if (draft.status.kind !== 'connected') nodes.push(note(statusText(draft.status) || t('changes.pr.why.notConnected'), true));
    else if (draft.openPr) {
      const open = draft.openPr;
      nodes.push(note(t('changes.pr.form.alreadyOpen', { number: open.number, title: open.title })));
      const view = smallButton(t('changes.pr.form.viewInTab'), t('changes.pr.form.viewInTabTitle'), () => { close(); onLinked(); });
      const line = node('div', 'pr-empty');
      line.append(view);
      nodes.push(line);
    } else nodes.push(...form(draft, draft.status));
    if (busy) nodes.push(note(t('changes.pr.form.creating')));
    if (failure) {
      nodes.push(note(failure, true));
      if (changed && !busy) nodes.push(smallButton(t('changes.pr.form.reread'), t('changes.pr.form.rereadTitle'), () => { failure = ''; changed = false; void load(base || undefined); }));
    }
    content.replaceChildren(...nodes);
    syncConfirm();
  }

  async function load(requestBase?: string) {
    const mine = ++token;
    loading = true; loadError = '';
    paint();
    try {
      const sessionId = paneSession(focusedPane())?.id;
      const { prDraft } = await window.lair.changes({ kind: 'read-pr-draft', folder, ...(requestBase ? { base: requestBase } : {}), ...(sessionId ? { sessionId } : {}) });
      if (closed || mine !== token) return;
      if (!prDraft) throw new Error(t('changes.pr.form.noInfo'));
      const first = !draft;
      draft = prDraft;
      base = prDraft.base || prDraft.defaultBase;
      if (!titleEdited) title = prDraft.titleSuggestion;
      if (!bodyEdited) body = prDraft.template;
      if (prDraft.commitCount === null) withCommits = false;
      const record = prDraft.create;
      // For unknown outcomes, populate title, base and draft status from that record once on first read.
      if (first && record?.stage === 'unknown' && !prDraft.openPr) {
        title = record.title; titleEdited = true; asDraft = record.draft;
        if (record.base !== base && prDraft.baseBranches.includes(record.base)) { void load(record.base); return; }
      }
    } catch (reason) {
      if (closed || mine !== token) return;
      loadError = t('changes.pr.form.infoError', { reason: messageOf(reason) });
    }
    loading = false;
    paint();
  }

  confirm.addEventListener('click', () => {
    if (confirm.disabled || busy || !draft) return;
    busy = true; failure = ''; changed = false;
    paint();
    const sessionId = paneSession(focusedPane())?.id;
    // Send the exact head repository, branch and commit read earlier so the host can reject intervening changes.
    const expect = { headRepo: draft.headRepo, headBranch: draft.headBranch, headOid: draft.headOid };
    void window.lair.changes({ kind: 'pr-create', folder, base, title: title.trim(), body: composeBody(), draft: asDraft, expect, ...(sessionId ? { sessionId } : {}) }).then(({ prCreate }) => {
      if (closed) return;
      const record = prCreate?.create;
      if (!record) throw new Error(t('changes.pr.form.noResult'));
      if (record.stage === 'linked') { close(); onLinked(); return; }
      failure = record.stage === 'unknown' ? `${t('changes.pr.form.unknownResult')}${record.reason ? `\n${wireLocal(record.reasonI18n, record.reason)}` : ''}` : (record.reason ? wireLocal(record.reasonI18n, record.reason) : t('changes.pr.form.createFailed'));
    }).catch((reason: unknown) => {
      if (closed) return;
      failure = messageOf(reason);
      changed = screenCodeOf(reason) === 'pr-head-changed' || isLegacyPrHeadChanged(failure);
    }).finally(() => {
      if (closed) return;
      busy = false;
      paint();
    });
  });

  void load();
}

/**
 * Only worktrees get a switch between uncommitted changes and base comparison (comparison baseline for comparison conversations). Return null for ordinary folders.
 * History and PR are Git subtabs. The Git location row in git-panel.ts handles location selection.
 */
function modeRow(state: PanelState): HTMLElement | null {
  if (!worktreeForFolder(state.folder)) return null;
  const compare = state.compare ?? compareSessionOf(state.folder, state.turn?.sessionId);
  const modes: Array<['changes' | 'base', string, string]> = [['changes', t('changes.mode.uncommitted'), t('changes.mode.changesTitle')],
    ['base', t(compare ? 'changes.mode.baseCompare' : 'changes.mode.base'), t(compare ? 'changes.mode.baseCompareTitle' : 'changes.mode.baseTitle')]];
  const now = state.base ? 'base' : 'changes';
  const seg = panelSeg({
    label: t('changes.mode.label'),
    value: now,
    options: modes.map(([value, label, hint]) => ({ value, label, title: hint })),
    onChange: value => {
      const mode = value as 'changes' | 'base';
      if (now === mode) return;
      pickMode(state, mode);
    },
  });
  seg.el.classList.add('changes-scope', 'changes-mode');
  return seg.el;
}

/** Switch between uncommitted changes and base comparison for both the UI and change-review-set. */
function pickMode(state: PanelState, mode: 'changes' | 'base') {
  releaseAll(state);
  state.versions = undefined;
  closeMenuIn(state.host);
  state.sections = [];
  state.top = undefined;
  if (mode === 'changes') chooseChangesList(state.folder);
  if (mode === 'base') void loadBase(state);
  else void load(state, { scope: state.scope });
}

/**
 * Record uncommitted changes as selected for this folder and clear its last view. Used by pickMode and before a UI command
 * opens the calling conversation's folder list so a remembered base cannot redirect a subfolder to the worktree root.
 */
export function chooseChangesList(folder: string): void {
  const record = worktreeForFolder(folder);
  lastViews.delete(trimFolder(folder));
  if (record) lastViews.delete(trimFolder(record.sourceRoot));
  listChosen.add(trimFolder(folder));
}

/** Scope switching shared by the UI and change-review-set. */
function pickScope(state: PanelState, scope: ChangesScope, scoped?: ReturnType<typeof scopeItems>) {
  state.scope = scope;
  render(state, undefined, undefined, scoped);
  scroller(state)?.scrollTo({ top: 0 });
}

// AI UI commands change-review-state and change-review-set. Find change-review-viewed beside setViewed.

/** In-memory state of the open Changes tab, or null if closed. */
export function changesAiState() {
  const state = current;
  if (!state || !alive(state)) return null;
  const view: 'delegation' | 'pr' | 'versions' | 'history' | 'base' | 'changes' = state.delegation ? 'delegation' : state.pr ? 'pr' : state.versions ? 'versions' : state.history ? 'history' : state.base ? 'base' : 'changes';
  // Folders without a Git list have no selectable scope, matching the rejection in setChangesViewForAi.
  const scopes: ChangesScope[] = state.list && state.list.git !== 'ok' ? [] : state.turn ? ['turn', 'unstaged', 'staged'] : ['unstaged', 'staged'];
  const files = view === 'changes' ? state.sections.map(item => ({ path: item.rel, collapsed: item.collapsed, viewed: Boolean(item.viewed?.checked), done: item.done })) : [];
  return { folder: state.folder, view, scope: state.scope, scopes, baseAvailable: Boolean(worktreeForFolder(state.folder)), loaded: Boolean(state.list), files };
}

/**
 * Lightweight poll while a UI command waits for Changes to open. Report folder, view (uncommitted list, base or other), render completion
 * and whether the list came from cache (fromCache). Skip worktree and file row scans. Return null when closed.
 */
export function changesReady(): { folder: string; view: 'changes' | 'base' | 'other'; loaded: boolean; fromCache: boolean } | null {
  const state = current;
  if (!state || !alive(state)) return null;
  const view = state.delegation || state.pr || state.versions || state.history ? 'other' : state.base ? 'base' : 'changes';
  // Ready once the list renders, including the header for Git lists. pickMode clears the header and reloads.
  const loaded = Boolean(state.list && (state.list.git !== 'ok' || state.top));
  return { folder: state.folder, view, loaded, fromCache: Boolean(state.fromCache) };
}

/** Refresh and redraw a cached list opened by a UI command. Check fromCache in changesReady for completion. */
export function rereadChangesForAi(): void {
  const state = current;
  if (state && alive(state) && state.fromCache) void load(state);
}

/**
 * Use the same paths as the view switcher, file labels and folding controls. Use mode alone to reload the list and return 'started'.
 * Apply scope before file, which navigates and optionally sets collapsed.
 * Validate scope, file and folding before any changes. 'uncollapsible' means collapsed was supplied for an unchanged or handled row.
 */
export function setChangesViewForAi(request: { mode?: 'changes' | 'base'; scope?: ChangesScope; file?: string; collapsed?: boolean }): 'done' | 'started' | 'closed' | 'unavailable' | 'missing' | 'uncollapsible' {
  const state = current;
  if (!state || !alive(state)) return 'closed';
  const info = changesAiState()!;
  if (request.mode !== undefined) {
    // Already in this view counts as success even without a folder baseline since no change is needed.
    if (info.view === request.mode) return 'done';
    if ((info.view !== 'changes' && info.view !== 'base') || !info.baseAvailable) return 'unavailable';
    pickMode(state, request.mode);
    return 'started';
  }
  // Reject before changing anything when there is no Git list and thus no scope or file rows.
  if (info.view !== 'changes' || !state.list || state.list.git !== 'ok' || !state.top) return 'unavailable';
  const scope = request.scope !== undefined && request.scope !== state.scope ? request.scope : undefined;
  if (scope && !info.scopes.includes(scope)) return 'unavailable';
  // Build the target scope list once for both validation and rendering.
  const scoped = scope && request.file !== undefined ? scopeItems(state, state.list, scope) : undefined;
  if (request.file !== undefined) {
    // Scope changes rebuild rows, so precheck against target files. New rows have no handled items.
    const target: { entry?: ChangeEntry; done?: boolean } | undefined = scoped
      ? scoped.items.find(item => item.rel === request.file)
      : state.sections.find(item => item.rel === request.file);
    if (!target) return 'missing';
    if (request.collapsed !== undefined && (!target.entry || target.done)) return 'uncollapsible';
  }
  if (scope) pickScope(state, scope, scoped);
  if (request.file !== undefined) {
    const item = state.sections.find(section => section.rel === request.file);
    if (!item) return 'missing';
    if (request.collapsed === undefined) reveal(state, item, false);
    else setCollapsed(state, item, request.collapsed);
  }
  return 'done';
}

/** Without a Git list the header shows folder and refresh. With a list, branch and refresh go at the end of the scope row. */
function headRow(state: PanelState, list: ChangesList): HTMLElement {
  const head = node('div', 'changes-head');
  const where = node('span', 'changes-folder', ltr(state.folder));
  where.title = state.folder;
  head.append(where);
  if (list.git === 'ok') head.append(branchButton(state, list));
  if (list.git === 'ok' && list.upstream) {
    const track = node('span', 'changes-track', `${list.ahead ? `↑${list.ahead}` : ''}${list.behind ? ` ↓${list.behind}` : ''}`.trim());
    track.title = t('changes.track.title', { upstream: list.upstream, ahead: list.ahead ?? 0, behind: list.behind ?? 0 });
    if (track.textContent) head.append(track);
  }
  const refresh = button(t('changes.refresh'));
  refresh.addEventListener('click', () => { void load(state, { scope: state.scope, focus: topSection(state)?.abs }); });
  head.append(refresh);
  return head;
}

function setTopStatus(state: PanelState, text: string, error = false) {
  const line = state.top?.status;
  if (!line) return;
  line.textContent = text;
  line.hidden = !text;
  line.classList.toggle('is-error', error);
}

/** Scope switcher using the file browser's view control, stage all and viewed count. */
function scopeRow(state: PanelState, list: ChangesList): HTMLElement {
  const row = node('div', 'changes-review-scope');
  const scopes: ChangesScope[] = state.turn ? ['turn', 'unstaged', 'staged'] : ['unstaged', 'staged'];
  const seg = panelSeg({
    label: t('changes.scope.label'),
    value: state.scope,
    options: scopes.map(scope => ({
      value: scope,
      label: SCOPE_LABEL[scope],
      title: scope === 'turn' ? t('changes.scope.turnTitle', { turn: state.turn?.label ? t('changes.scope.turnNamed', { label: state.turn.label }) : t('changes.scope.turnCard') }) : undefined,
    })),
    onChange: value => {
      const scope = value as ChangesScope;
      if (scope === state.scope) return;
      pickScope(state, scope);
    },
  });
  seg.el.classList.add('changes-scope');
  scopes.forEach((scope, index) => {
    const count = scope === 'turn' ? scopeItems(state, list, 'turn').items.length : list.entries.filter(entry => entry.group === scope).length;
    seg.el.children[index]?.append(node('span', 'changes-scope-count', String(count)));
  });
  row.append(seg.el);
  const staged = state.scope === 'staged';
  const pending = state.sections.filter(item => item.entry && !item.done && (staged ? item.entry.group === 'staged' : item.entry.group === 'unstaged' && item.entry.kind !== 'conflict')).length;
  if (pending) {
    const all = button(t(staged ? 'changes.all.unstage' : 'changes.all.stage'), 'lair-handoff-open changes-group-action');
    all.title = staged ? t('changes.all.unstageTitle') : state.scope === 'turn' ? t('changes.all.stageTurnTitle', { n: pending }) : t('changes.all.stageTitle');
    if (!inputOpen()) { all.disabled = true; all.title = inputBlockReason(); }
    all.addEventListener('click', () => { void allAction(state, all); });
    row.append(all);
  }
  const progress = node('span', 'changes-review-progress');
  row.append(progress);
  paintProgress(state, progress);
  // Branch, commits ahead and refresh. Include the folder path in the branch tooltip.
  if (list.git === 'ok') row.append(branchButton(state, list));
  if (list.git === 'ok') row.append(prChipFor(state.folder, () => { loadPr(state); }));
  if (list.upstream) {
    const track = node('span', 'changes-track', `${list.ahead ? `↑${list.ahead}` : ''}${list.behind ? ` ↓${list.behind}` : ''}`.trim());
    track.title = t('changes.track.title', { upstream: list.upstream, ahead: list.ahead ?? 0, behind: list.behind ?? 0 });
    if (track.textContent) row.append(track);
  }
  const refresh = button('', 'icon-btn changes-review-refresh');
  refresh.innerHTML = icon('arrows-clockwise', 15);
  refresh.title = t('changes.refreshFolder', { folder: state.folder });
  refresh.setAttribute('aria-label', t('changes.refresh'));
  refresh.addEventListener('click', () => { void load(state, { scope: state.scope, focus: topSection(state)?.abs }); });
  row.append(refresh);
  return row;
}

/** Viewed count as marked files over unhandled files. */
function paintProgress(state: PanelState, target = state.top?.scope.querySelector<HTMLElement>('.changes-review-progress')) {
  if (!target) return;
  const open = state.sections.filter(item => item.entry && !item.done);
  const seen = open.filter(item => item.viewed?.checked).length;
  target.textContent = open.length > 1 ? t('changes.viewed.count', { seen, total: open.length }) : '';
  target.hidden = open.length <= 1;
}

/** Show up to eight file labels in a row and use a collapsible list beyond that. */
function chipsRow(state: PanelState): HTMLElement {
  const wrap = node('div', 'changes-review-chips');
  const items = state.sections;
  if (items.length <= 1) { wrap.hidden = true; return wrap; }
  const chip = (item: Section, className: string, label: string) => {
    const element = button('', className);
    element.title = item.rel;
    element.insertAdjacentHTML('beforeend', `<span class="rc-file-icon" aria-hidden="true">${fileIcon(basename(item.rel), undefined, 12)}</span>`);
    element.append(node('span', 'changes-chip-name', label));
    element.addEventListener('click', () => { reveal(state, item, true); });
    item.chip = element;
    paintChip(item);
    return element;
  };
  if (items.length <= CHIP_MAX) {
    for (const item of items) wrap.append(chip(item, 'changes-chip', basename(item.rel)));
    return wrap;
  }
  const details = node('details', 'changes-review-filelist');
  details.append(node('summary', '', t('changes.files.count', { n: items.length })));
  const list = node('div', 'changes-review-filelist-items');
  for (const item of items) list.append(chip(item, 'changes-chip changes-chip-row', ltr(item.rel)));
  details.append(list);
  wrap.append(details);
  return wrap;
}

function paintChip(item: Section) {
  item.chip?.classList.toggle('is-viewed', Boolean(item.viewed?.checked));
  item.chip?.classList.toggle('is-done', item.done || !item.entry);
}

// File sections

/** Reserve height before editor mount (12.5px × 1.55 per line) to scroll to the requested file. */
function estimateHeight(entry: ChangeEntry): number {
  if (entry.binary) return 40;
  const lines = (entry.added ?? 0) + (entry.removed ?? 0);
  return Math.round(Math.min(entry.kind === 'modified' ? lines + 8 : lines + 1, 400) * 19.4) + 8;
}

function section(state: PanelState, source: Item): Section {
  const entry = source.entry;
  const root = node('section', `changes-review-file kind-${entry?.kind ?? 'none'}`);
  root.dataset.key = source.key;
  const head = node('div', 'changes-review-head');
  const toggle = button('', 'changes-review-toggle');
  toggle.title = source.rel;
  toggle.insertAdjacentHTML('beforeend', `<span class="changes-review-caret" aria-hidden="true">${icon('caret-right', 10)}</span>`
    + `<span class="rc-file-icon" aria-hidden="true">${fileIcon(basename(source.rel), undefined, 14)}</span>`);
  // Show renames as old name → new name on one line. Use shared Git status text, color, strikethrough and tooltip at the far right.
  const renamed = entry?.mark === 'R' && entry.oldRel ? entry.oldRel : undefined;
  toggle.append(node('span', 'changes-file-path', ltr(renamed ? `${renamed} → ${source.rel}` : source.rel)));
  if (!entry) toggle.append(node('span', 'changes-file-kind', t('changes.section.noChange')));
  const stat = entry ? statNodes(entry) : null;
  if (stat) toggle.append(stat);
  const mark = node('span', 'changes-review-mark');
  mark.hidden = true;
  toggle.append(mark);
  if (entry) {
    paintGitMark({ row: toggle, strike: true, ...(entry.group === 'staged' ? { note: gitText('git.staged') } : {}) }, markOf(entry));
  }
  head.append(toggle);
  const status = node('p', 'lair-rule-status changes-status');
  status.hidden = true;
  const body = node('div', 'changes-review-body');
  const item: Section = { ...source, root, body, status, mark, collapsed: false, big: false, busy: false, done: false };
  if (entry) {
    fileRows.set(root, { state, item });
    const actions = node('span', 'changes-review-actions');
    const label = node('label', 'changes-review-viewed');
    label.title = t('changes.viewed.title');
    const viewed = node('input');
    viewed.type = 'checkbox';
    viewed.addEventListener('change', () => { void setViewed(state, item, viewed.checked); });
    label.append(viewed, node('span', '', t('changes.viewed.label')));
    item.viewed = viewed;
    const save = button(commonText('common.save'), 'lair-handoff-open primary');
    save.hidden = true;
    save.title = t('changes.section.saveTitle', { save: KEYS.save });
    save.addEventListener('click', () => { void saveEdits(state, item); });
    item.save = save;
    actions.append(label, save);
    if (entry.group === 'unstaged' && entry.kind !== 'conflict') {
      const stage = button(t('changes.action.stage'));
      stage.title = t('changes.action.stageTitle');
      if (!inputOpen()) { stage.disabled = true; stage.title = inputBlockReason(); }
      stage.addEventListener('click', () => { void fileAction(state, item, 'stage-file'); });
      const revert = button(t('changes.action.revert'), 'lair-handoff-open danger');
      revert.title = t(entry.untracked ? 'changes.action.revertTrash' : 'changes.action.revertTitle');
      if (!inputOpen()) { revert.disabled = true; revert.title = inputBlockReason(); }
      revert.addEventListener('click', () => { void fileAction(state, item, 'revert-file'); });
      actions.append(stage, revert);
    } else if (entry.group === 'staged') {
      const unstage = button(t('changes.action.unstage'));
      unstage.title = t('changes.action.unstageTitle');
      if (!inputOpen()) { unstage.disabled = true; unstage.title = inputBlockReason(); }
      unstage.addEventListener('click', () => { void fileAction(state, item, 'unstage-file'); });
      actions.append(unstage);
    }
    actions.append(moreMenu(state, item));
    head.append(actions);
  } else {
    toggle.disabled = true;
    item.collapsed = true;
  }
  // Click empty header space or the name to toggle folding.
  head.addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('.changes-review-actions')) return;
    setCollapsed(state, item, !item.collapsed);
  });
  root.append(head, status, body);
  if (entry) {
    item.big = (entry.added ?? 0) + (entry.removed ?? 0) > BIG_LINES;
    if (viewedStore[state.folder]?.[source.key]) {
      item.viewed!.checked = true;
      item.collapsed = true;
      root.classList.add('is-viewed');
    } else if (item.big) {
      item.collapsed = true;
      setStatus(item, t('changes.section.big', { added: entry.added ?? 0, removed: entry.removed ?? 0 }));
    }
    const notes = [drafts.has(source.abs) && entry.group === 'unstaged' ? t('changes.mark.unsaved') : '', source.alsoStaged ? t('changes.mark.alsoStaged') : ''].filter(Boolean);
    showMark(item, notes.join(' · '));
    body.style.minHeight = `${estimateHeight(entry)}px`;
  }
  applyCollapsed(item);
  return item;
}

function showMark(item: Section, text: string) {
  item.mark.textContent = text;
  item.mark.hidden = !text;
}

function setStatus(item: Section, text: string, error = false) {
  item.status.textContent = text;
  item.status.hidden = !text;
  item.status.classList.toggle('is-error', error);
}

function applyCollapsed(item: Section) {
  item.root.classList.toggle('is-collapsed', item.collapsed);
  item.root.querySelector('.changes-review-toggle')?.setAttribute('aria-expanded', String(!item.collapsed));
  item.body.hidden = item.collapsed;
}

function setCollapsed(state: PanelState, item: Section, collapsed: boolean) {
  if (!item.entry || item.done || item.collapsed === collapsed) return;
  item.collapsed = collapsed;
  if (!collapsed && item.big && item.status.textContent?.startsWith(t('changes.section.bigPrefix'))) setStatus(item, '');
  applyCollapsed(item);
  if (!collapsed) void ensureLoaded(state, item);
}

/** Scroll to the file and expand if collapsed. */
function reveal(state: PanelState, item: Section, focus: boolean) {
  if (item.collapsed) setCollapsed(state, item, false);
  item.root.scrollIntoView({ block: 'start' });
  if (focus) item.root.querySelector<HTMLElement>('.changes-review-toggle')?.focus({ preventScroll: true });
}

/** Top visible file, or none while the scope and commit header is still visible. */
function topSection(state: PanelState): Section | undefined {
  const box = scroller(state);
  if (!box || !state.top || box.scrollTop < state.top.el.offsetHeight) return undefined;
  const edge = box.getBoundingClientRect().top + 8;
  return state.sections.find(item => item.root.isConnected && item.root.getBoundingClientRect().bottom > edge);
}

/** Navigate to the next or previous file from the supplied file, then the focused file or finally the top visible file. */
function jump(state: PanelState, direction: 1 | -1, from?: Section) {
  const items = state.sections.filter(item => item.root.isConnected);
  if (!items.length) return;
  let index = from ? items.indexOf(from) : items.findIndex(item => item.root.contains(document.activeElement));
  if (index < 0) {
    const top = topSection(state);
    index = top ? items.indexOf(top) : -1;
    if (index < 0 && direction < 0) return;
  }
  const target = items[Math.max(0, Math.min(items.length - 1, index + direction))];
  if (target) reveal(state, target, true);
}

/** Read diffs for files within one viewport ahead. */
function observe(state: PanelState) {
  state.observer?.disconnect();
  state.observer = new IntersectionObserver(records => {
    if (!alive(state)) return;
    for (const record of records) {
      if (!record.isIntersecting) continue;
      const item = state.sections.find(entry => entry.root === record.target);
      if (item && !item.collapsed) void ensureLoaded(state, item);
    }
  }, { root: scroller(state), rootMargin: '800px 0px' });
  for (const item of state.sections) if (item.entry) state.observer.observe(item.root);
}

async function readView(state: PanelState, item: Section): Promise<ChangeView | undefined> {
  if (item.view) return item.view;
  const entry = item.entry!;
  item.reading ??= window.lair.changes({ kind: 'read', folder: state.folder, path: entry.path, group: entry.group })
    .then(result => result.view).finally(() => { item.reading = undefined; });
  const view = await item.reading;
  if (view && alive(state) && state.sections.includes(item)) { item.view = view; state.moved.delete(item.key); }
  return item.view;
}

// When only two revisions are needed, omit bodies and keep the lightweight result out of item.view.
async function readVersions(state: PanelState, item: Section): Promise<ChangeView | undefined> {
  if (item.view) return item.view;
  if (item.reading) {
    await item.reading.catch(() => undefined);
    return item.view;
  }
  const entry = item.entry!;
  item.versioning ??= window.lair.changes({ kind: 'read', folder: state.folder, path: entry.path, group: entry.group, versionsOnly: true })
    .then(result => result.view).finally(() => { item.versioning = undefined; });
  const view = await item.versioning;
  // Store lightweight revisions here instead of item.view so staging can check them.
  if (view && alive(state) && state.sections.includes(item)) item.seenFileVersion = view.fileVersion;
  return view;
}

// Prefer the full read's revision and fall back to the lightweight read.
function knownFileVersion(item: Section): string | undefined {
  return item.view ? item.view.fileVersion : item.seenFileVersion;
}

function ensureLoaded(state: PanelState, item: Section): Promise<void> {
  if (!item.entry || item.done || item.handle || item.collapsed) return Promise.resolve();
  item.loading ??= (async () => {
    if (!item.view) item.body.replaceChildren(node('p', 'lair-preview-notice changes-review-loading', t('changes.diff.loading')));
    try {
      const [view, api] = await Promise.all([readView(state, item), loadCodeView()]);
      if (!alive(state) || !state.sections.includes(item) || !view || item.handle || item.done) return;
      mountEditor(state, item, api);
      state.observer?.unobserve(item.root);
    } catch (reason) {
      if (alive(state) && state.sections.includes(item)) { item.body.style.minHeight = ''; item.body.replaceChildren(node('p', 'lair-inline-error', t('changes.diff.error', { reason: messageOf(reason) }))); }
    } finally { item.loading = undefined; }
  })();
  return item.loading;
}

function mountEditor(state: PanelState, item: Section, api: CodeViewApi) {
  const view = item.view!;
  const entry = item.entry!;
  item.body.style.minHeight = '';
  if (!view.viewable) { item.body.replaceChildren(node('p', 'changes-help changes-review-reason', wireLocal(view.reasonI18n, view.reason ?? t('changes.diff.unviewable')))); keepReveal(state); return; }
  const host = node('div', 'changes-review-editor');
  item.body.replaceChildren(...(view.reason ? [node('p', 'changes-help changes-review-reason', wireLocal(view.reasonI18n, view.reason))] : []), host);
  const mode = !view.chunkable || (!inputOpen()) ? 'view' : entry.group === 'unstaged' ? 'unstaged' : 'staged';
  const draft = mode === 'unstaged' ? drafts.get(view.abs) : undefined;
  const quiet = quietDrafts.delete(view.abs);
  // Retain and load even mismatched drafts. Block saving until the user chooses.
  item.stale = draft && draft.version !== view.fileVersion ? draft.version : undefined;
  if (draft && !item.stale && !quiet) setStatus(item, t('changes.status.draftRestored'));
  let board: ReviewBoard | undefined;
  item.handle = api.merge({
    parent: host, name: basename(entry.rel), original: view.original, current: draft?.text ?? view.current, mode, dirty: Boolean(draft), autoHeight: true,
    saved: () => item.view!.current,
    dark: document.documentElement.dataset.theme !== 'light',
    blocked: () => item.busy ? t('changes.status.busy') : item.handle?.dirty() ? t('changes.status.saveFirst', { save: KEYS.save }) : null,
    onBlocked: reason => setStatus(item, reason, true),
    onAccept: original => { void writeIndex(state, item, original, t('changes.hunk.accepted')); },
    onReject: text => { void (entry.group === 'unstaged' ? writeFile(state, item, text, t('changes.hunk.reverted')) : writeIndex(state, item, text, t('changes.hunk.unstaged'))); },
    onDirty: dirty => {
      if (item.save) item.save.hidden = !dirty;
      if (!dirty) drafts.delete(view.abs);
      else if (item.status.textContent === t('changes.status.saved')) setStatus(item, '');
      showMark(item, dirty ? t('changes.mark.unsaved') : item.alsoStaged ? t('changes.mark.alsoStaged') : '');
    },
    onSave: () => { void saveEdits(state, item); },
    onJump: direction => { jump(state, direction, item); },
    // Quote selected lines in the conversation input.
    onQuote: quote => { if (!inputOpen()) { toast(inputBlockReason(), 3500); return; } quoteToComposer(view.abs, quote); }, quoteLabel: t('changes.quote.label', { key: KEYS.quote }),
    // Comment on a range via the gutter plus or selection comment button.
    onComment: range => { board?.open(range); },
  });
  // The editor owns the restored draft. Remaining edits become a draft again on leaving.
  if (draft) drafts.delete(view.abs);
  const handle = item.handle;
  board = item.board = mountBoard({ folder: state.folder, scope: scopeKey(state), rel: item.rel, abs: view.abs, staged: view.group === 'staged',
    version: view.group === 'staged' ? view.indexVersion : view.fileVersion, handle, insertAll: () => { void insertReview(state); } });
  item.removeLive = addLiveEditor({ abs: view.abs, name: basename(entry.rel), dirty: () => handle.dirty(), find: action => handle.find(action), element: () => host });
  // Open SVG as code in the diff with optional preview of the editor text at switch time.
  if (isSvgFile(entry.rel)) host.before(...svgSwitch(host, () => handle.text(), 'code'));
  if (item.stale) staleChoice(state, item, item.note ?? t('changes.stale.default'));
  item.note = undefined;
  keepReveal(state);
}

/**
 * Offer the same conflict choices as the file tab. Keeping edits adopts the current file revision so the next save overwrites it.
 * Reloading discards edits and reads the current file. Compare in the file tab.
 */
function staleChoice(state: PanelState, item: Section, text: string) {
  const keep = button(t('changes.stale.keep'), 'lair-handoff-open primary');
  keep.title = t('changes.stale.keepTitle');
  const reload = button(t('changes.stale.reload'));
  reload.title = t('changes.stale.reloadTitle');
  const compare = button(t('changes.stale.compare'));
  compare.title = t('changes.stale.compareTitle');
  keep.addEventListener('click', () => { void keepMine(state, item); });
  reload.addEventListener('click', () => { if (!item.busy) reloadItem(state, item, t('changes.stale.reloaded'), false); });
  compare.addEventListener('click', () => {
    // Draft this tab's edits against the old revision. The file tab's external change banner offers comparison and resolution.
    releaseAll(state);
    openProjectFile(state.folder, item.entry!.rel, compare, { pin: true });
  });
  item.status.replaceChildren(node('span', '', text), keep, reload, compare);
  item.status.hidden = false;
  item.status.classList.add('is-error');
}

async function keepMine(state: PanelState, item: Section) {
  if (!item.handle || item.busy) return;
  item.busy = true;
  try {
    const { view } = await window.lair.changes({ kind: 'read', folder: state.folder, path: item.entry!.path, group: item.entry!.group });
    if (!alive(state) || !item.handle || !view) return;
    item.view = { ...item.view!, fileVersion: view.fileVersion, current: view.current };
    item.handle.markSaved();
    item.stale = undefined;
    state.moved.delete(item.key);
    setStatus(item, t('changes.stale.keptStatus', { save: KEYS.save }));
  } catch (reason) {
    if (alive(state)) setStatus(item, t('changes.stale.readError', { reason: messageOf(reason) }), true);
  } finally { item.busy = false; }
}

/** Realign the requested file at the top if editor mounting shifted it (holdReveal). */
function keepReveal(state: PanelState) {
  const target = state.reveal;
  if (target && target.root.isConnected) target.root.scrollIntoView({ block: 'start' });
}

/** Dispose of the editor, preserving edits as a draft to restore silently on rerender. */
function releaseItem(item: Section) {
  if (item.handle?.dirty() && item.view) {
    drafts.set(item.view.abs, { text: item.handle.text(), version: item.stale ?? item.view.fileVersion, name: basename(item.rel) });
    quietDrafts.add(item.view.abs);
  }
  item.board?.destroy();
  item.board = undefined;
  item.handle?.destroy();
  item.handle = undefined;
  item.removeLive?.();
  item.removeLive = undefined;
}

function releaseAll(state: PanelState | null) {
  if (!state) return;
  state.observer?.disconnect();
  state.observer = undefined;
  for (const item of state.sections) releaseItem(item);
  for (const handle of state.base?.handles ?? []) handle.destroy();
  if (state.base) state.base.handles = [];
  for (const handle of state.history?.handles ?? []) handle.destroy();
  if (state.history) state.history.handles = [];
  for (const handle of state.versions?.handles ?? []) handle.destroy();
  if (state.versions) state.versions.handles = [];
}

/** Mark viewed with the current revision and collapse unless edited. Shared by the checkbox and change-review-viewed. */
async function setViewed(state: PanelState, item: Section, on: boolean): Promise<'done' | 'unsaved' | 'unread' | 'gone'> {
  const box = item.viewed!;
  if (on && item.handle?.dirty()) { box.checked = false; setStatus(item, t('changes.status.saveFirst', { save: KEYS.save }), true); return 'unsaved'; }
  if (on) {
    const view = await readView(state, item).catch(() => undefined);
    if (!alive(state) || !state.sections.includes(item)) return 'gone';
    if (!view) { box.checked = false; setStatus(item, t('changes.viewed.readError'), true); return 'unread'; }
    setViewedMark(state.folder, item.key, viewedSignature(item.entry!.group, view));
    showMark(item, item.alsoStaged ? t('changes.mark.alsoStaged') : '');
  } else setViewedMark(state.folder, item.key);
  item.root.classList.toggle('is-viewed', on);
  setCollapsed(state, item, on);
  paintChip(item);
  paintProgress(state);
  return 'done';
}

type ViewedResult = { result: 'done'; viewed: boolean; path: string }
  | { result: 'closed' | 'unavailable' | 'missing' | 'ambiguous' | 'unsaved' | 'unread' | 'late' };

function matchingViewedItems<T extends Pick<Item, 'rel' | 'entry'>>(items: T[], file: string, folder: string, from?: string): Set<T> {
  const root = trimFolder(folder);
  const caller = from ? trimFolder(from) : root;
  const inside = caller.startsWith(`${root}/`) || caller.startsWith(`${root}\\`) ? `${caller.slice(root.length + 1).split('\\').join('/')}/` : '';
  return new Set([
    items.find(item => item.rel === file),
    items.find(item => item.entry?.path === file),
    inside ? items.find(item => item.rel === `${inside}${file}`) : undefined,
  ].filter(found => found !== undefined));
}

function clearViewedMarks(folder: string, path: string, except?: string) {
  for (const group of ['unstaged', 'staged'] as const) {
    const key = `${group}:${path}`;
    if (key !== except && viewedStore[folder]?.[key]) setViewedMark(folder, key);
  }
}

/** Update only persisted markers in a hidden window without opening a closed Changes view. */
export async function setClosedChangesViewedForAi(folder: string, file: string, on: boolean, until: number): Promise<ViewedResult> {
  const load = await beforeDeadline(window.lair.changes({ kind: 'list-marks', folder }).catch(() => undefined), until);
  if (load === 'late' || Date.now() >= until) return { result: 'late' };
  const list = load.value?.list;
  if (!list || list.git !== 'ok') return { result: 'unavailable' };
  const scope = chooseScope({ folder }, list);
  const matches = matchingViewedItems(scopeItems({ folder, scope }, list).items, file, folder);
  if (matches.size > 1) return { result: 'ambiguous' };
  const [item] = matches;
  if (!item?.entry) return { result: 'missing' };
  const { path, group } = item.entry;
  if (on) {
    const read = await beforeDeadline(window.lair.changes({ kind: 'read', folder, path, group, versionsOnly: true }).catch(() => undefined), until);
    if (read === 'late' || Date.now() >= until) return { result: 'late' };
    const view = read.value?.view;
    if (!view) return { result: 'unread' };
    if (group === 'unstaged' && drafts.has(item.abs)) return { result: 'unsaved' };
    setViewedMark(folder, item.key, viewedSignature(group, view));
  } else clearViewedMarks(folder, path);
  return { result: 'done', viewed: on, path: item.rel };
}

/**
 * change-review-viewed toggles the current scope's viewed marker just like the file checkbox.
 * Return 'done' if already set as requested. Treat unloaded drafts as edits and refuse to mark them viewed.
 * Match file relative to the open folder (files.path), repository (closed pathBase 'repo') or calling folder from if nested under the open folder.
 * Reject different matching rows as 'ambiguous'. Return the matched row's path relative to the open folder.
 * Clearing removes both staged and unstaged markers for the file.
 * If the revision read misses until (epoch ms on this UI clock), return 'late' without changing the marker.
 */
export async function setChangesViewedForAi(file: string, on: boolean, until?: number, from?: string): Promise<ViewedResult> {
  const state = current;
  if (!state || !alive(state)) return { result: 'closed' };
  if (changesReady()!.view !== 'changes' || !state.list || state.list.git !== 'ok' || !state.top) return { result: 'unavailable' };
  const matches = matchingViewedItems(state.sections, file, state.folder, from);
  if (matches.size > 1) return { result: 'ambiguous' };
  const [item] = matches;
  // Unchanged or handled rows have no checkbox.
  if (!item?.entry || item.done || !item.viewed) return { result: 'missing' };
  const marked = () => Boolean(viewedStore[state.folder]?.[item.key]);
  const gone = () => !alive(state) || !state.sections.includes(item) || item.done;
  if (!on) {
    // Clearing just this scope would leave the same file's other staged or unstaged marker.
    clearViewedMarks(state.folder, item.entry.path, item.key);
    if (!item.viewed.checked && !marked()) return { result: 'done', viewed: false, path: item.rel };
  } else if (item.viewed.checked && marked()) {
    // Saved markers reflect the saved revision. Report success only after checking that the marker survives comparison with the current revision.
    if (until !== undefined && Date.now() >= until) return { result: 'late' };
    const check = await beforeDeadline(startViewedCheck(state, item), until);
    if (gone()) return { result: 'closed' };
    if (check === 'late') return { result: 'late' };
    if (!check.value) return { result: 'unread' };
    if (item.viewed.checked && marked()) return { result: 'done', viewed: true, path: item.rel };
    // A revision mismatch cleared the marker. Reapply below with the current revision.
  }
  if (on && item.entry.group === 'unstaged' && drafts.has(item.abs)) return { result: 'unsaved' };
  if (until !== undefined && Date.now() >= until) return { result: 'late' };
  // Read the revision before marking and within the deadline. setViewed reuses item.view. Never retry a failed read.
  if (on && !item.view) {
    const read = await beforeDeadline(readView(state, item).catch(() => undefined), until);
    if (gone()) return { result: 'closed' };
    if (read === 'late' || (until !== undefined && Date.now() >= until)) return { result: 'late' };
    if (!read.value) return { result: 'unread' };
  }
  item.viewed.checked = on;
  const outcome = await setViewed(state, item, on);
  if (outcome === 'gone') return { result: 'closed' };
  return outcome === 'done' ? { result: 'done', viewed: item.viewed.checked, path: item.rel } : { result: outcome };
}

/** Wait for work until the optional deadline. Clear the timer even on early completion. */
async function beforeDeadline<T>(work: Promise<T>, until?: number): Promise<{ value: T } | 'late'> {
  if (until === undefined) return { value: await work };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), Math.max(0, until - Date.now())); });
  return Promise.race([work.then(value => ({ value })), late]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

/** Share a pending revision check promise for the same row. */
function startViewedCheck(state: PanelState, item: Section): Promise<boolean> {
  return item.viewCheck ??= checkViewed(state, item).finally(() => { item.viewCheck = undefined; });
}

/** Check the saved marker against the current revision. On mismatch clear it and flag changes since viewing. Return false on read failure. */
async function checkViewed(state: PanelState, item: Section): Promise<boolean> {
  const mark = viewedStore[state.folder]?.[item.key];
  const view = await readVersions(state, item).catch(() => undefined);
  if (!view) return false;
  if (!mark || !alive(state) || !state.sections.includes(item)) return true;
  if (viewedSignature(item.entry!.group, view) === mark) return true;
  setViewedMark(state.folder, item.key);
  item.viewed!.checked = false;
  item.root.classList.remove('is-viewed');
  showMark(item, t('changes.viewed.changedAfter'));
  if (!item.big) setCollapsed(state, item, false);
  paintChip(item);
  paintProgress(state);
  return true;
}

/** Leave a single row in place for handled files that left this scope. */
function markDone(state: PanelState, item: Section, text: string) {
  if (item.done) return;
  releaseItem(item);
  item.done = true;
  item.collapsed = true;
  item.root.classList.add('is-done');
  item.root.querySelector('.changes-review-actions')?.remove();
  item.body.replaceChildren();
  setStatus(item, text);
  showMark(item, '');
  applyCollapsed(item);
  paintChip(item);
  state.observer?.unobserve(item.root);
}

/** Update counts, stage all and commit from the new list and condense files leaving scope to one row. Preserve other editors and scroll. */
function applyList(state: PanelState, list: ChangesList, acted?: Section) {
  const stamps = new Map((state.list?.entries ?? []).map(entry => [`${entry.group}:${entry.path}`, entry.stamp]));
  state.list = list;
  listCache.set(trimFolder(state.folder), list);
  state.listedAt = Date.now();
  state.signature = listSignature(list);
  state.sessionsKey = sessionsKey(state.folder);
  const items = scopeItems(state, list).items;
  const keys = new Set(items.map(item => item.key));
  for (const item of state.sections) if (item.entry && !item.done && !keys.has(item.key)) markDone(state, item, t('changes.done.leftScope'));
  const top = state.top;
  if (!top) return;
  const commit = commitArea(state, list);
  top.commit?.replaceWith(commit);
  top.commit = commit;
  const scope = scopeRow(state, list);
  top.scope.replaceWith(scope);
  top.scope = scope;
  // Notify about new files since they were never rendered. Count scoped files by path since staging during this turn preserves the path.
  const shown = new Set(state.sections.map(item => item.abs));
  const added = scopeItems(state, list).items.filter(item => !shown.has(item.abs)).length;
  // Track external revision changes in visible files and suggest refresh until their diffs reload. Exclude files just edited here
  // and clear their flags since writes checked revisions. Also report handled files returning to scope after new changes.
  if (acted) state.moved.delete(acted.key);
  for (const entry of list.entries) {
    const key = `${entry.group}:${entry.path}`;
    if (stamps.has(key) && stamps.get(key) !== entry.stamp && state.sections.some(item => item.key === key && item.entry && !item.done && item !== acted)) state.moved.add(key);
  }
  for (const key of state.moved) if (!state.sections.some(item => item.key === key && item.entry && !item.done)) state.moved.delete(key);
  const back = items.some(item => state.sections.some(section => section.key === item.key && section.done));
  if (added) showListNotice(state, t('changes.notice.added', { n: added }));
  else if (back) showListNotice(state, t('changes.notice.back'));
  else if (state.moved.size) showListNotice(state, t('changes.notice.moved'));
  else top.notice.hidden = true;
}

/** Header notice suggesting refresh when the list changes. */
function showListNotice(state: PanelState, text: string) {
  const notice = state.top?.notice;
  if (!notice) return;
  const again = button(t('changes.refresh'));
  again.addEventListener('click', () => { void load(state, { scope: state.scope, focus: topSection(state)?.abs }); });
  notice.replaceChildren(node('span', '', text), again);
  notice.hidden = false;
}

/** After staging a hunk or saving, reload just the list to update header counts and commit controls. */
async function refreshQuiet(state: PanelState, acted?: Section) {
  try {
    const { list } = await window.lair.changes({ kind: 'list', folder: state.folder });
    if (alive(state) && list) applyList(state, list, acted);
  } catch { /* Retry on the next refresh. */ }
}

/** Reread potentially changed lists and notify only on differences. Simply redraw when no files are visible. */
async function checkList(state: PanelState) {
  if (state.checking || state.base || state.history || state.versions || state.pr) return;
  state.checking = true;
  try {
    const { list } = await window.lair.changes({ kind: 'list', folder: state.folder });
    if (!alive(state) || !list) return;
    state.listedAt = Date.now();
    listCache.set(trimFolder(state.folder), list);
    if (listSignature(list) === state.signature) { state.fromCache = false; return; }
    if (!state.sections.some(item => item.entry && !item.done)) { await load(state, { scope: state.scope }); return; }
    showListNotice(state, t('changes.notice.listChanged'));
  } catch { /* Check again next time. */ } finally { state.checking = false; }
}

const DONE = lazy<'stage-file' | 'unstage-file' | 'revert-file'>({ 'stage-file': () => t('changes.done.stage'), 'unstage-file': () => t('changes.done.unstage'), 'revert-file': () => t('changes.done.revert') });
const ACTION_LABEL = lazy<'stage-file' | 'unstage-file' | 'revert-file'>({ 'stage-file': () => t('changes.action.stage'), 'unstage-file': () => t('changes.action.unstage'), 'revert-file': () => t('changes.action.revert') });

/** File header actions stage, revert and unstage. Staging uses saved content so require saving edits first. */
async function fileAction(state: PanelState, item: Section, kind: 'stage-file' | 'unstage-file' | 'revert-file') {
  const entry = item.entry;
  if (!entry || item.busy || item.done) return;
  if (kind === 'stage-file' && item.handle?.dirty()) { setStatus(item, t('changes.status.saveBeforeStage', { save: KEYS.save }), true); return; }
  // Block staging even collapsed files without editors if drafts exist.
  if (kind === 'stage-file' && unsavedDraft(item)) { setStatus(item, draftBlocked(item), true); return; }
  if (kind === 'revert-file') {
    const draft = drafts.has(item.abs) || Boolean(item.handle?.dirty());
    const ok = await confirmDialog(entry.untracked
      ? { title: t('changes.revert.trashTitle'), body: t('changes.revert.trashBody', { path: entry.rel }),
        confirmLabel: t('changes.revert.trashOk'), danger: true }
      : { title: t('changes.revert.title'), body: t(draft ? 'changes.revert.bodyDraft' : 'changes.revert.body', { path: entry.rel }),
        confirmLabel: t('changes.action.revert'), danger: true });
    if (!ok || !alive(state)) return;
  }
  item.busy = true;
  try {
    // Stage only the revision read for the diff, if available. Reload the diff on intervening changes.
    const known = knownFileVersion(item);
    const version = kind === 'stage-file' && known !== undefined ? { version: known } : {};
    const result = await window.lair.changes({ kind, folder: state.folder, path: entry.path, ...version });
    if (kind === 'revert-file') { item.handle?.discardEdits(); drafts.delete(item.abs); }
    if (!alive(state)) return;
    markDone(state, item, `${DONE[kind]}: ${entry.rel}`);
    if (result.list) applyList(state, result.list);
  } catch (reason) {
    if (isStale(reason)) { item.busy = false; if (alive(state)) { staleReject(state, item, reason); void refreshQuiet(state, item); } return; }
    toast(t('changes.action.error', { path: entry.rel, action: ACTION_LABEL[kind], reason: messageOf(reason) }), 6000);
  } finally { item.busy = false; scheduleRender(); }
}

/**
 * Drafts outside editors include collapsed or unloaded files and files whose editors skip drafts, such as diff-only new files.
 * Editors remove loaded drafts from storage, so remaining drafts represent unsaved text.
 */
function unsavedDraft(item: Section): boolean {
  return item.entry?.group === 'unstaged' && drafts.has(item.view?.abs ?? item.abs);
}

function draftBlocked(item: Section): string {
  return item.view && !item.view.chunkable ? t('changes.unsaved.fileTab') : t('changes.unsaved.expand');
}

/** Staging rejected due to a revision mismatch. */
function staleReject(state: PanelState, item: Section, reason: unknown) {
  reloadOrKeep(state, item, messageOf(reason), t('changes.stale.notStaged'));
}

/**
 * When writing or staging is blocked, reload the file diff from the actual index and working file. Preserve intervening edits
 * as a draft for the new diff. Resume if the working file is unchanged or prompt otherwise. Staging immediately shifts the editor baseline,
 * so reload that too to keep unsuccessfully staged changes visible in the diff.
 */
function reloadOrKeep(state: PanelState, item: Section, reload: string, keep: string) {
  const view = item.view;
  const kept = item.handle?.dirty() && view ? item.handle.text() : undefined;
  if (kept === undefined || !view) { reloadItem(state, item, reload); return; }
  // Clearing the save indicator deletes the draft too, so insert the draft after disposing of the editor.
  item.handle?.discardEdits();
  releaseItem(item);
  drafts.set(view.abs, { text: kept, version: item.stale ?? view.fileVersion, name: basename(item.rel) });
  // Keep the failure notice even after draft restoration. Show it in the choice row on revision mismatch.
  quietDrafts.add(view.abs);
  item.note = keep;
  item.view = undefined;
  item.seenFileVersion = undefined;
  state.moved.delete(item.key);
  setStatus(item, keep, true);
  void ensureLoaded(state, item);
}

/** Was staging rejected due to a stale revision (backend LAIR_STALE)? */
function isStale(reason: unknown): boolean {
  return (reason instanceof Error ? reason.message : String(reason)).includes('LAIR_STALE:');
}

/** Stage or unstage all. For this turn, stage only its individual files, never the entire folder. */
async function allAction(state: PanelState, trigger: HTMLButtonElement) {
  const scope = state.scope;
  const open = state.sections.filter(item => item.entry && !item.done);
  if (scope !== 'staged' && open.some(item => item.handle?.dirty() || unsavedDraft(item))) { setTopStatus(state, t('changes.status.someDirty', { save: KEYS.save }), true); return; }
  trigger.disabled = true;
  try {
    if (scope === 'turn') {
      let last: ChangesResult | null = null;
      let count = 0;
      let stale = 0;
      const targets = open.filter(item => item.entry!.group === 'unstaged' && item.entry!.kind !== 'conflict');
      if (targets.length) {
        // Batch files since every request recomputes the backend list. The backend reports files with changed revisions as stale.
        const versions: Record<string, string> = {};
        for (const item of targets) {
          const known = knownFileVersion(item);
          if (known !== undefined) versions[item.entry!.path] = known;
        }
        last = await window.lair.changes({ kind: 'stage-files', folder: state.folder, paths: targets.map(item => item.entry!.path), versions });
        if (!alive(state)) return;
        const staleSet = new Set(last.stagedFiles?.stale ?? []);
        const stagedSet = new Set(last.stagedFiles?.staged ?? []);
        for (const item of targets) {
          const path = item.entry!.path;
          if (staleSet.has(path)) {
            staleReject(state, item, new Error(`LAIR_STALE: ${t('changes.stale.notStaged')}`));
            stale += 1;
          } else if (stagedSet.has(path)) {
            markDone(state, item, `${DONE['stage-file']}: ${item.rel}`);
            count += 1;
          }
        }
      }
      if (last?.list) applyList(state, last.list); else if (stale) void refreshQuiet(state);
      setTopStatus(state, stale ? t('changes.all.doneStale', { n: count, stale }) : t('changes.all.done', { n: count }), stale > 0);
      if (stale) trigger.disabled = false;
      return;
    }
    if (scope !== 'staged') {
      // Stop if the viewed and current lists differ, including external edits with identical line counts, to avoid staging unseen content.
      const { list } = await window.lair.changes({ kind: 'list', folder: state.folder });
      if (!alive(state)) return;
      // Refuse unseen files missing a section here or collapsed as handled before changing again.
      const unseen = list ? scopeItems(state, list).items.some(item => !state.sections.some(section => section.key === item.key && !section.done)) : false;
      if (list && (listSignature(list) !== state.signature || unseen)) {
        showListNotice(state, unseen ? t('changes.notice.backOrNew') : t('changes.notice.listChanged'));
        setTopStatus(state, t('changes.all.moved'), true);
        trigger.disabled = false;
        return;
      }
    }
    const kind = scope === 'staged' ? 'unstage-all' : 'stage-all';
    // Include revisions for unstaged files whose diffs were read. List signatures alone miss external edits mixed into lists returned after local edits.
    const versions = Object.fromEntries(open.filter(item => item.entry!.group === 'unstaged' && knownFileVersion(item) !== undefined).map(item => [item.entry!.path, knownFileVersion(item)!]));
    const result = await window.lair.changes(kind === 'stage-all' ? { kind, folder: state.folder, versions } : { kind, folder: state.folder });
    if (!alive(state)) return;
    for (const item of open) markDone(state, item, `${scope === 'staged' ? DONE['unstage-file'] : DONE['stage-file']}: ${item.rel}`);
    if (result.list) applyList(state, result.list);
    setTopStatus(state, t(scope === 'staged' ? 'changes.all.unstaged' : 'changes.all.staged'));
  } catch (reason) {
    trigger.disabled = false;
    if (isStale(reason)) { if (alive(state)) await load(state, { scope: state.scope, focus: topSection(state)?.abs, status: messageOf(reason) }); return; }
    toast(t('changes.all.error', { action: t(scope === 'staged' ? 'changes.all.unstage' : 'changes.all.stage'), reason: messageOf(reason) }), 6000);
    void refreshQuiet(state);
  } finally { scheduleRender(); }
}

/** Changed file context menu data populated once on render and read only by the menu. */
const fileRows = new WeakMap<Element, { state: PanelState; item: Section }>();

/** Close menus opened from list elements before a full redraw to avoid stale targets. */
function closeMenuIn(host: Element) {
  // Detached targets are also stale if the body was cleared first.
  closeContextMenuIfDetached();
  closeContextMenuIn(host);
}

/**
 * Build changed file menus for right-click and More synchronously using only state attached to the row.
 * Existing functions perform reads, writes and confirmations on activation (run).
 */
export function changeFileMenuGroups(el: Element): MenuGroup[] | null {
  const row = fileRows.get(el);
  const entry = row?.item.entry;
  if (!row || !entry) return null;
  const { state, item } = row;
  const live = () => alive(state) && state.sections.includes(item) && item.root.isConnected;
  // Match disabled row buttons when input is blocked, processing is underway or the row is handled.
  const blocked = !inputOpen() ? (inputBlockReason() || contextText('contextMenu.blocked.busy')) : item.busy || item.done ? gitMenuText('contextMenu.git.file.working') : undefined;
  const view: MenuGroup = [{ label: gitMenuText('contextMenu.git.file.diff'), run: () => { if (live()) reveal(state, item, true); } }];
  if (entry.kind !== 'deleted') {
    view.push({ label: t('changes.menu.openInTab'), run: () => {
      if (!live()) return;
      const line = item.handle?.line();
      // Pass edits from this tab to the file editor as a draft.
      releaseAll(state);
      openProjectFile(state.folder, entry.rel, item.root.querySelector<HTMLElement>('.changes-review-toggle') ?? item.root, { pin: true, ...(line && line > 1 ? { line } : {}) });
    } });
  }
  const stage: MenuGroup = [];
  if (entry.group === 'unstaged' && entry.kind !== 'conflict') stage.push({ label: t('changes.action.stage'), disabled: blocked, run: () => { if (live()) void fileAction(state, item, 'stage-file'); } });
  else if (entry.group === 'staged') stage.push({ label: t('changes.action.unstage'), disabled: blocked, run: () => { if (live()) void fileAction(state, item, 'unstage-file'); } });
  const copy: MenuItem[] = [{ label: gitMenuText('contextMenu.git.copy.path'), run: () => copyText(entry.rel) }];
  if (item.abs) copy.push({ label: gitMenuText('contextMenu.git.copy.absPath'), run: () => copyText(item.abs) });
  const place: MenuGroup = [
    { label: commonText('common.copy'), submenu: copy },
    revealItem(state.folder, entry.path, 'changes'),
    editorItem(state.folder, entry.path, 'changes', () => item.handle?.line()),
  ];
  const ask: MenuGroup = [{ label: contextText('contextMenu.ask.submenu'), submenu: [
    askItem(gitMenuText('contextMenu.git.file.review'), draftTarget([state.folder]), () => gitMenuText('contextMenu.git.draft.review', { path: entry.rel })),
  ] }];
  const danger: MenuGroup = [];
  if (entry.group === 'unstaged' && entry.kind !== 'conflict') {
    danger.push({ label: gitMenuText(entry.untracked ? 'contextMenu.git.file.trash' : 'contextMenu.git.file.discard'), danger: true, disabled: blocked, run: () => { if (live()) void fileAction(state, item, 'revert-file'); } });
  }
  return [view, stage, place, ask, danger];
}

/** Anchor the same changeFileMenuGroups context menu to the file header's More button. */
function moreMenu(state: PanelState, item: Section): HTMLElement {
  const wrap = node('span', 'changes-editor-wrap changes-review-more');
  const more = button('', 'icon-btn changes-review-more-btn');
  more.title = t('changes.more');
  more.setAttribute('aria-label', t('changes.more'));
  more.setAttribute('aria-haspopup', 'menu');
  more.innerHTML = icon('dots-three', 16);
  wrap.append(more);
  more.addEventListener('click', event => {
    event.stopPropagation();
    const groups = changeFileMenuGroups(item.root);
    if (!groups) return;
    // Close any old editor menu elsewhere to prevent two simultaneous menus.
    closeEditorMenu();
    openContextMenu(groups, more, { source: 'mouse', target: item.root });
  });
  return wrap;
}

// Hunks and saving in the diff editor

/** When writing is blocked, reload only this file's diff and discard edits. */
function reloadItem(state: PanelState, item: Section, message: string, error = true) {
  item.handle?.discardEdits();
  releaseItem(item);
  item.view = undefined;
  item.seenFileVersion = undefined;
  state.moved.delete(item.key);
  setStatus(item, message, error);
  void ensureLoaded(state, item);
}

async function writeIndex(state: PanelState, item: Section, text: string, done: string) {
  item.busy = true;
  setStatus(item, t('changes.write.stage'));
  try {
    const { saved } = await window.lair.changes({ kind: 'write-index', folder: state.folder, path: item.entry!.path, text, version: item.view!.indexVersion });
    if (!alive(state) || !item.handle) return;
    if (!saved || saved.conflict) { reloadOrKeep(state, item, t('changes.write.stageMovedReread'), t('changes.write.stageMoved')); return; }
    item.view = { ...item.view!, indexVersion: saved.indexVersion ?? item.view!.indexVersion };
    finish(state, item, done);
  } catch (reason) {
    if (alive(state) && item.handle) reloadOrKeep(state, item, t('changes.write.stageFailReread', { reason: messageOf(reason) }), t('changes.write.stageFail', { reason: messageOf(reason) }));
  } finally { item.busy = false; }
}

async function writeFile(state: PanelState, item: Section, text: string, done: string) {
  item.busy = true;
  setStatus(item, t('changes.write.file'));
  try {
    const { saved } = await window.lair.changes({ kind: 'write-file', folder: state.folder, path: item.entry!.path, text, version: item.view!.fileVersion });
    if (!alive(state) || !item.handle) return;
    if (!saved || saved.conflict) { reloadOrKeep(state, item, t('changes.write.fileMovedReread'), t('changes.write.fileMoved')); return; }
    item.view = { ...item.view!, fileVersion: saved.fileVersion ?? item.view!.fileVersion, current: text };
    // Reevaluate current text against the new save baseline to reflect further edits or undo during the write.
    item.handle.markSaved();
    finish(state, item, done);
  } catch (reason) {
    if (alive(state) && item.handle) reloadOrKeep(state, item, t('changes.write.fileFailReread', { reason: messageOf(reason) }), t('changes.write.fileFail', { reason: messageOf(reason) }));
  } finally { item.busy = false; }
}

/** After handling a hunk, record remaining hunks or leave one row if done. Refresh header counts by rereading the list. */
function finish(state: PanelState, item: Section, done: string) {
  item.board?.reanchor();
  const left = item.handle?.chunks() ?? 0;
  if (left) setStatus(item, t('changes.hunk.left', { done, n: left }));
  else markDone(state, item, t('changes.hunk.allDone', { done, group: GROUP_LABEL[item.entry!.group] }));
  void refreshQuiet(state, item);
}

async function saveEdits(state: PanelState, item: Section) {
  if (!inputOpen()) return;
  if (!item.handle || item.busy || !item.handle.dirty()) return;
  if (item.stale) { staleChoice(state, item, t('changes.stale.choose')); return; }
  item.busy = true;
  setStatus(item, t('changes.status.saving'));
  try {
    const text = item.handle.text();
    const { saved } = await window.lair.changes({ kind: 'write-file', folder: state.folder, path: item.entry!.path, text, version: item.view!.fileVersion });
    if (!alive(state) || !item.handle) return;
    if (!saved || saved.conflict) {
      item.stale = item.view!.fileVersion;
      staleChoice(state, item, t('changes.stale.saveMoved'));
      return;
    }
    item.view = { ...item.view!, fileVersion: saved.fileVersion ?? item.view!.fileVersion, current: text };
    // Reevaluate current text against the changed baseline so further edits during saving remain unsaved.
    item.handle.markSaved();
    if (item.handle.text() !== text) { setStatus(item, t('changes.status.savedPartial')); void refreshQuiet(state, item); return; }
    item.board?.reanchor();
    if (item.save) item.save.hidden = true;
    drafts.delete(item.view.abs);
    setStatus(item, t('changes.status.saved'));
    void refreshQuiet(state, item);
  } catch (reason) {
    setStatus(item, t('changes.status.saveError', { reason: messageOf(reason) }), true);
  } finally { item.busy = false; }
}

/**
 * Commit only staged changes and push according to the user's Git settings. On authentication requests or rejection,
 * show the reason, Git output and terminal button. The commit message field expands from one line on click.
 */
function commitArea(state: PanelState, list: ChangesList): HTMLElement {
  const staged = list.entries.filter(entry => entry.group === 'staged').length;
  const wrap = node('div', 'changes-commit is-inline');
  const message = node('textarea', 'changes-commit-message');
  message.rows = 1;
  message.maxLength = 20000;
  message.placeholder = MAC_KEYS ? t('changes.commit.placeholder', { key: '⌘Enter' }) : t('changes.commit.placeholder', { key: 'Ctrl+Enter' });
  message.setAttribute('aria-label', t('changes.commit.messageLabel'));
  message.value = commitMessages.get(state.folder) ?? '';
  if (message.value.includes('\n')) message.rows = 3;
  message.addEventListener('focus', () => { message.rows = 3; }, { once: true });
  const row = node('div', 'changes-commit-row');
  const commit = button(staged ? t('changes.commit.buttonStaged', { n: staged }) : t('changes.commit.button'), 'lair-handoff-open primary');
  const canPush = Boolean(list.branch) && (list.upstream ? (list.ahead ?? 0) > 0 : (list.remotes?.length ?? 0) > 0);
  const push = button(list.upstream ? t('changes.push.button', { n: list.ahead ?? 0 }) : t('changes.push.newBranch'), 'lair-handoff-open');
  push.hidden = !canPush;
  push.title = list.upstream ? t('changes.push.title', { upstream: list.upstream }) : t('changes.push.titleNew', { branch: list.branch ?? '' });
  row.append(message, commit, push);
  // Offer PR creation only without an open PR. Show an open PR once as a panel header chip.
  // Reevaluate the button automatically on read result changes.
  row.append(prCreateButton(state.folder, () => { if (alive(state)) { loadPr(state); void readGithub(state, true); } }));
  const note = node('p', 'lair-rule-status changes-commit-status');
  note.hidden = true;
  const failure = node('div', 'changes-commit-failure');
  failure.hidden = true;
  let busy = false;
  const update = () => {
    const empty = !message.value.trim();
    const open = inputOpen();
    commit.disabled = !open || busy || !staged || empty;
    commit.title = !open ? inputBlockReason() : !staged ? t('changes.commit.noStaged', { all: t('changes.all.stage') }) : empty ? t('changes.commit.noMessage') : t('changes.commit.title');
    push.disabled = !open || busy;
    push.title = !open ? inputBlockReason() : list.upstream ? t('changes.push.title', { upstream: list.upstream }) : t('changes.push.titleNew', { branch: list.branch ?? '' });
  };
  onInputOpenChangeFor(wrap, update);
  const setNote = (text: string, error = false) => { note.textContent = text; note.hidden = !text; note.classList.toggle('is-error', error); };
  const showFailure = (failed: NonNullable<ChangesResult['failed']>) => {
    const nodes: HTMLElement[] = [node('p', 'lair-inline-error', wireLocal(failed.reasonI18n, failed.reason))];
    if (failed.output) nodes.push(node('pre', 'changes-commit-output', failed.output.split('\n').slice(-40).join('\n')));
    if (failed.terminalCommand) {
      const command = failed.terminalCommand;
      const again = button(t(command === 'git pull' ? 'changes.terminal.pull' : 'changes.terminal.push'));
      again.title = t('changes.terminal.title', { command });
      again.addEventListener('click', () => { openShellTerminal(focusedPane(), { cwd: state.folder, command }); });
      nodes.push(again);
    }
    failure.replaceChildren(...nodes);
    failure.hidden = false;
  };
  const run = async (kind: 'commit' | 'push') => {
    if (busy || (kind === 'commit' ? commit.disabled : push.disabled)) return;
    busy = true;
    update();
    failure.hidden = true;
    setNote(t(kind === 'commit' ? 'changes.commit.running' : 'changes.push.running'));
    try {
      const result = await window.lair.changes(kind === 'commit' ? { kind, folder: state.folder, message: message.value } : { kind, folder: state.folder });
      forgetRemoteRead(state.folder);
      if (!alive(state)) return;
      if (result.failed) { setNote(''); showFailure(result.failed); return; }
      if (kind === 'commit') commitMessages.delete(state.folder);
      const done = kind === 'commit' ? t('changes.commit.done', { detail: `${result.committed?.hash ?? ''} ${result.committed?.summary ?? ''}`.trim() })
        : t(result.pushed?.upstreamSet ? 'changes.push.doneTracking' : 'changes.push.done', { detail: `${result.pushed?.remote ?? ''}/${result.pushed?.branch ?? ''}` });
      await load(state, { scope: state.scope, status: done });
      if (kind === 'commit') { refreshHeaderSync(); refreshSidebarHistory(); }
    } catch (reason) {
      if (alive(state)) setNote(t(kind === 'commit' ? 'changes.commitAction.error' : 'changes.push.error', { reason: messageOf(reason) }), true);
    } finally {
      busy = false;
      if (wrap.isConnected) update();
      scheduleRender();
    }
  };
  message.addEventListener('input', () => { commitMessages.set(state.folder, message.value); update(); });
  message.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    if (event.shiftKey) return;
    event.preventDefault();
    // Wait for Korean IME composition to finish and insert the last character before committing.
    if (event.isComposing || event.keyCode === 229) { message.addEventListener('compositionend', () => { void run('commit'); }, { once: true }); return; }
    void run('commit');
  });
  commit.addEventListener('click', () => { void run('commit'); });
  // Use the Git status tab's push confirmation with remote, full destination URL, branch and commit count.
  push.addEventListener('click', () => { if (!busy && !push.disabled) void confirmAndPush(state.folder, push, () => { if (alive(state)) void load(state, { scope: state.scope }); }); });
  update();
  wrap.append(row, note, failure);
  return wrap;
}

function statNodes(entry: ChangeEntry): HTMLElement | null {
  if (entry.binary) return node('span', 'changes-stat', t('changes.stat.binary'));
  if (entry.added === undefined) return null;
  const stat = node('span', 'changes-stat');
  stat.append(node('span', 'rc-add', `+${entry.added}`), node('span', 'rc-del', `−${entry.removed ?? 0}`));
  return stat;
}

/**
 * Open the editor list in wrap with extras like Copy Path first. Both the file window and Changes file header More buttons use this.
 * path is relative to the open folder and source selects the list used for validation. Put the last chosen editor first.
 */
export async function showEditorMenu(wrap: HTMLElement, trigger: HTMLElement, folder: string, path: string, line: () => number | undefined,
  source?: 'files' | 'path', extra: { label: string; run: () => void; disabled?: string }[] = [], note?: string) {
  // If the same button opened the visible list, just close it.
  if (editorMenu?.handle.open && editorMenu.trigger === trigger) { editorMenu.handle.close(); return; }
  editorMenu?.handle.close();
  wrap.querySelector('.changes-editor-menu')?.remove();
  // Discard late responses on overlapping calls, menu closure or other popover opens or closes. Keep only one menu.
  const turn = ++editorMenuTurn;
  let generation = popoverGeneration();
  /** Temporary loading popover, replacement in progress (closure is internal), and whether the user dismissed it. */
  let hint: PopoverHandle | null = null;
  let swapping = false;
  let dismissed = false;
  const stale = () => dismissed || turn !== editorMenuTurn || generation !== popoverGeneration();
  const closeHint = () => {
    if (!hint?.open) return;
    swapping = true;
    try { hint.close('replaced'); } finally { swapping = false; }
  };
  // For older remote computers without advertised support, show guidance without requesting a list.
  const unsupportedRemote = remoteGuestWindow() && !hostSupports(GUEST_FEATURE_REMOTE_EDITOR);
  // Show one loading line in the same popover position if the list takes over 250ms.
  const hintTimer = unsupportedRemote ? undefined : setTimeout(() => {
    if (stale() || !trigger.isConnected || trigger.closest('[inert]')) return;
    const loading = node('div', 'changes-editor-menu');
    loading.setAttribute('role', 'status');
    loading.append(node('p', 'changes-editor-none', contextText('contextMenu.editor.loading')));
    wrap.append(loading);
    trigger.setAttribute('aria-expanded', 'true');
    const opened = openPopover({
      anchor: trigger, content: loading,
      onClose: () => {
        loading.remove();
        if (editorMenu?.handle === opened) editorMenu = null;
        trigger.setAttribute('aria-expanded', 'false');
        if (!swapping) dismissed = true;
      },
    });
    if (!opened) { loading.remove(); trigger.setAttribute('aria-expanded', 'false'); return; }
    hint = opened;
    editorMenu = { handle: opened, trigger };
    generation = popoverGeneration();
  }, 250);
  let editors: ExternalEditor[] = [];
  // Even on refusal or read failure, open the menu with extras intact and show the reason only in the notice row.
  let listProblem: string | null = null;
  try { if (!unsupportedRemote) editors = await window.lair.editors(); }
  catch (reason) { clearTimeout(hintTimer); if (stale()) return; listProblem = messageOf(reason); editors = []; }
  clearTimeout(hintTimer);
  if (stale()) return;
  // Skip opening if settings or a remote screen covered and blocked the pane during the read.
  if (!trigger.isConnected || trigger.closest('[inert]')) { closeHint(); return; }
  closeHint();
  const last = localStorage.getItem(EDITOR_KEY);
  editors.sort((a, b) => Number(b.id === last) - Number(a.id === last));
  const menu = node('div', 'changes-editor-menu');
  menu.setAttribute('role', 'menu');
  // Indicate at the top which computer will open a remote file.
  if (note) menu.append(node('p', 'changes-editor-none', note));
  let handle: PopoverHandle | null = null;
  const dismiss = () => { handle?.close(); };
  for (const action of extra) {
    const item = button(action.label, 'changes-editor-item');
    item.setAttribute('role', 'menuitem');
    if (action.disabled) { item.disabled = true; item.title = action.disabled; }
    item.addEventListener('click', () => { dismiss(); action.run(); });
    menu.append(item);
  }
  if (extra.length) menu.append(node('div', 'changes-editor-sep'));
  if (listProblem !== null) menu.append(node('p', 'changes-editor-none', t('changes.editor.listError', { reason: listProblem })));
  else if (!editors.some(editor => editor.id !== 'default' && editor.id !== 'reveal')) menu.append(node('p', 'changes-editor-none', t(!remoteGuestWindow() ? 'changes.editor.none' : unsupportedRemote ? 'changes.editor.remoteNone' : 'changes.editor.remoteHostNone')));
  for (const editor of editors) {
    const item = button(editorLabel(editor), 'changes-editor-item');
    item.setAttribute('role', 'menuitem');
    if (!inputOpen()) { item.disabled = true; item.title = inputBlockReason(); }
    item.addEventListener('click', async () => {
      if (!inputOpen()) return;
      dismiss();
      // Revealing a location is separate from editor selection. Settings and AI default editor lists also exclude reveal.
      if (editor.id !== 'reveal') localStorage.setItem(EDITOR_KEY, editor.id);
      try {
        await window.lair.openInEditor({ folder, path, editor: editor.id, ...(source ? { source } : {}), ...(editor.line && line() ? { line: line() } : {}) });
        if (remoteGuestWindow()) toast(t('changes.editor.remoteOpened', { name: editorLabel(editor), target: path || basename(folder) }), 4000);
      } catch (reason) { toast(t('changes.editor.openError', { name: editorLabel(editor), reason: messageOf(reason) }), 6000); }
    });
    menu.append(item);
  }
  wrap.append(menu);
  trigger.setAttribute('aria-expanded', 'true');
  handle = openPopover({
    anchor: trigger, content: menu,
    onClose: () => {
      menu.remove();
      if (editorMenu?.handle === handle) editorMenu = null;
      trigger.setAttribute('aria-expanded', 'false');
    },
  });
  if (!handle) { menu.remove(); trigger.setAttribute('aria-expanded', 'false'); return; }
  editorMenu = { handle, trigger };
  (menu.querySelector('button') as HTMLButtonElement | null)?.focus();
}

/** Track the sole visible editor menu and pending list request. Discard the pending request on close. */
let editorMenu: { handle: PopoverHandle; trigger: HTMLElement } | null = null;
let editorMenuTurn = 0;
function closeEditorMenu(): void { editorMenuTurn++; editorMenu?.handle.close(); }
/** Folder editor sheet request sequence. Ignore earlier late responses on overlapping calls. */
let folderEditorTurn = 0;

/**
 * Open the folder itself in an external editor from the project header menu. Share the list of editors
 * and last editor selection with the file's Open With menu.
 */
export async function openFolderInEditor(folder: string) {
  // Show guidance only for older remote computers without advertised support.
  if (remoteGuestWindow() && !hostSupports(GUEST_FEATURE_REMOTE_EDITOR)) { toast(t('changes.editor.remoteNone'), 5000); return; }
  if (!inputOpen()) { const reason = inputBlockReason(); if (reason) toast(reason, 5000); return; }
  const turn = ++folderEditorTurn;
  /** Temporary loading sheet. Escape or outside clicks detach it, so never reopen it when the list arrives. */
  const hint: { overlay: HTMLElement | null; lost: boolean } = { overlay: null, lost: false };
  // Yield to any other menu, confirmation or sheet opened while waiting. Never close or cover it.
  const othersOpen = () => isContextMenuOpen() || Boolean(document.querySelector('.modal-overlay, .folder-picker-overlay'));
  const hintTimer = setTimeout(() => {
    if (turn !== folderEditorTurn) return;
    if (othersOpen()) { hint.lost = true; return; }
    showSheet(t('changes.editor.sheet', { folder: basename(folder) }), [{ label: contextText('contextMenu.editor.loading'), disabled: true, run: () => {} }]);
    hint.overlay = document.querySelector<HTMLElement>('.folder-picker-overlay');
  }, 250);
  let editors: ExternalEditor[];
  try { editors = await window.lair.editors(); }
  catch (reason) {
    clearTimeout(hintTimer);
    if (turn !== folderEditorTurn) return;
    if (hint.overlay?.isConnected) dismissModal('.folder-picker-overlay');
    toast(t('changes.editor.listError', { reason: messageOf(reason) }), 5000);
    return;
  }
  clearTimeout(hintTimer);
  // Ignore stale responses and never reopen a temporary sheet dismissed by the user.
  if (turn !== folderEditorTurn || hint.lost) return;
  if (hint.overlay) {
    if (!hint.overlay.isConnected) return;
    dismissModal('.folder-picker-overlay');
  } else if (othersOpen()) return;
  // Permissions may change while waiting for the list.
  if (!inputOpen()) { const reason = inputBlockReason(); if (reason) toast(reason, 5000); return; }
  const last = localStorage.getItem(EDITOR_KEY);
  editors.sort((a, b) => Number(b.id === last) - Number(a.id === last));
  if (!editors.some(editor => editor.id !== 'default' && editor.id !== 'reveal')) toast(t(remoteGuestWindow() ? 'changes.editor.remoteHostNone' : 'changes.editor.noneReveal'), 4000);
  showSheet(t('changes.editor.sheet', { folder: basename(folder) }), editors.map(editor => ({
    label: editorLabel(editor),
    iconName: editor.id === 'reveal' ? 'folder-open' : 'arrow-square-out',
    current: editor.id === last,
    run: async () => {
      if (!inputOpen()) return;
      if (editor.id !== 'reveal') localStorage.setItem(EDITOR_KEY, editor.id);
      try {
        await window.lair.openInEditor({ folder, path: '', editor: editor.id, source: 'files' });
        if (remoteGuestWindow()) toast(t('changes.editor.remoteOpened', { name: editorLabel(editor), target: basename(folder) }), 4000);
      } catch (reason) { toast(t('changes.editor.openError', { name: editorLabel(editor), reason: messageOf(reason) }), 6000); }
    },
  })));
}

/** Request and terminal turn state for conversations in this folder. Recheck the list on change. */
function sessionsKey(folder: string): string {
  const prefix = folder.replace(/[\\/]+$/, '');
  return (app.snapshot?.sessions ?? [])
    .filter(item => item.projectPath === prefix || item.projectPath.startsWith(`${prefix}/`) || item.projectPath.startsWith(`${prefix}\\`))
    .map(item => `${item.id}:${item.status}:${item.terminal?.doneAt ?? ''}`).join('|');
}

// Line comments

/** Comment scope key for unstaged, staged or current turn, including conversation and turn for the latter. */
function scopeKey(state: PanelState): string {
  return state.scope === 'turn' && state.turn ? `turn:${state.turn.sessionId}:${state.turn.turnId}` : state.scope === 'staged' ? 'staged' : 'unstaged';
}

/** Rebuild the top comment bar only when its layout changes. Include insert, target conversation title, one-line reason and unplaced comments. */
function paintReview(state: PanelState, force = false) {
  const bar = state.top?.review;
  if (!bar || !state.top) return;
  const scope = scopeKey(state);
  const count = insertable(state.folder, scope).length;
  const lost = lostIn(state.folder, scope);
  const target = reviewTarget(state.folder);
  const open = inputOpen();
  const sig = JSON.stringify([count, lost.map(c => [c.id, c.body, c.draft ?? '']), target.ok, target.title, target.reason, open]);
  if (!force && sig === state.top.reviewSig) return;
  state.top.reviewSig = sig;
  bar.hidden = !count && !lost.length;
  if (bar.hidden) { bar.replaceChildren(); return; }
  const nodes: HTMLElement[] = [];
  if (count) {
    const row = node('div', 'changes-review-comments-row');
    const insert = button(t('changes.comments.insert', { n: count }));
    insert.disabled = !target.ok || !open;
    insert.title = !open ? inputBlockReason() : target.ok ? t('changes.comments.insertTitle') : target.reason;
    insert.addEventListener('click', () => { void insertReview(state); });
    row.append(insert, node('span', 'changes-review-comments-target', t('changes.comments.target', { title: target.title })));
    nodes.push(row);
    if (!target.ok) nodes.push(node('p', 'changes-review-comments-reason', target.reason));
  }
  if (lost.length) {
    const details = node('details', 'changes-review-comments-lost');
    details.open = true;
    details.append(node('summary', '', t('changes.comments.lost', { n: lost.length })),
      node('p', 'changes-review-comments-reason', t('changes.comments.lostReason')));
    for (const c of lost) {
      const item = node('div', 'changes-review-comments-lost-row');
      const text = (c.body || c.draft || '').trim();
      item.append(node('span', 'changes-review-comments-lost-path', ltr(`${c.rel}:${c.from}${c.to > c.from ? `-${c.to}` : ''}`)),
        node('span', 'changes-review-comments-lost-text', text.split('\n')[0].slice(0, 120).replace(/[\uD800-\uDBFF]$/, '')));
      const remove = button(t('changes.comments.remove'), 'lair-handoff-open danger');
      remove.addEventListener('click', () => removeComment(c.id));
      item.append(remove);
      details.append(item);
    }
    nodes.push(details);
  }
  bar.replaceChildren(...nodes);
}

/**
 * Append unresolved comments together to the conversation input chosen at click time. Block on unsaved diff edits.
 * Verify positions even in collapsed files. If any insertion is impossible, insert nothing and explain why. Mark inserted only after the whole batch succeeds.
 */
async function insertReview(state: PanelState) {
  if (!inputOpen()) { setTopStatus(state, inputBlockReason(), true); return; }
  const scope = scopeKey(state);
  const target = reviewTarget(state.folder);
  if (!target.ok) { setTopStatus(state, target.reason, true); return; }
  const withComments = (item: Section) => item.entry && commentsIn(state.folder, scope).some(c => c.rel === item.rel && (c.body || c.draft !== undefined));
  const blockedByDirty = () => {
    const dirty = state.sections.filter(item => withComments(item) && (item.handle?.dirty() || unsavedDraft(item)));
    if (!dirty.length) return false;
    setTopStatus(state, t('changes.comments.saveFirst', { save: KEYS.save }), true);
    return true;
  };
  if (blockedByDirty()) return;
  // Verify every target comment regardless of folding. For collapsed files read just the diff without mounting an editor.
  const before = insertable(state.folder, scope);
  const rels = new Set(before.filter(c => !c.verified).map(c => c.rel));
  const wait = state.sections.filter(item => item.entry && !item.done && !item.handle && rels.has(item.rel));
  if (wait.length) {
    const failed: string[] = [];
    await Promise.all(wait.map(async item => {
      try {
        if (!item.collapsed) { await ensureLoaded(state, item); return; }
        const view = await readView(state, item);
        if (view?.viewable && alive(state) && !item.handle) reattach(state.folder, scope, item.rel, view.current);
      } catch { failed.push(item.rel); }
    }));
    if (!alive(state)) return;
    if (failed.length) { setTopStatus(state, t('changes.comments.failedFiles', { files: failed.join(', ') }), true); return; }
    // Recheck mutable conditions after waiting.
    const again = reviewTarget(state.folder);
    if (!again.ok || again.paneId !== target.paneId || again.sessionId !== target.sessionId) { setTopStatus(state, t('changes.comments.targetMoved'), true); return; }
    if (blockedByDirty()) return;
  }
  const items = insertable(state.folder, scope);
  if (!items.length) { setTopStatus(state, t('changes.comments.none'), true); return; }
  const unsure = items.filter(c => !c.verified).length;
  if (unsure || items.length !== before.length) {
    setTopStatus(state, unsure ? t('changes.comments.unsure', { n: unsure })
      : t('changes.comments.nowLost', { n: before.length - items.length }), true);
    return;
  }
  const base = paneFolder(focusedPane());
  const text = reviewText(items, c => quoteParts(c.abs, { from: c.from, to: c.to, text: c.text }, base));
  if (!appendToComposer(text, target)) { setTopStatus(state, t('changes.quote.failed'), true); return; }
  markInserted(items.map(c => c.id));
  setTopStatus(state, t('changes.comments.inserted', { n: items.length }));
}

/** Block late Changes responses when the file browser or another surface hides the viewer. */
export function abandonChangesPanel() { releaseAll(current); current = null; }

/** On each render dispose of editors if the panel changed and check for list changes after folder requests or terminal turns finish. */
export function syncChanges() {
  // On a fresh host snapshot, reread stored watcher results for PR panes and chips independently of the list check below.
  if (app.snapshot !== followedSnapshot) { const first = followedSnapshot === undefined; followedSnapshot = app.snapshot; if (!first) followGithubAll(); }
  const state = current;
  if (!state) return;
  if (!toolPanelCurrent(state.ticket)) { releaseAll(state); current = null; return; }
  paintReview(state);
  if (!state.listedAt) return;
  const key = sessionsKey(state.folder);
  if (key !== state.sessionsKey) { state.sessionsKey = key; void checkList(state); }
}

/** Immediately reread the open Changes list after file tree operations or replacements. Do nothing if closed. */
export function refreshChangesNow() {
  const state = current;
  if (!state || !alive(state) || !state.listedAt) return;
  void checkList(state);
}

// Redraw the list and PR creation button on read-only changes since file, branch and create controls lock only on creation. Other views lock on render.
onInputOpenChange(() => {
  for (const item of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pr-create-folder]'))) fillPrCreate(item);
  const state = current;
  if (!state || !alive(state) || !state.list || !state.top || state.base || state.history || state.versions || state.pr || state.delegation) return;
  render(state, topSection(state)?.abs);
});

export function wireChanges() {
  // Read stored data every two minutes while PR is visible to maintain backend view time. Skip closed panes, changed folders and hidden windows.
  setInterval(() => { const state = visiblePrPanel(); if (state && !document.hidden) followGithub(state.folder); }, GITHUB_KEEP_MS);
  onReviewChange(() => { if (current && alive(current)) paintReview(current); });
  // Remote host capabilities arrive late. Redraw the switcher and start PR reads when known.
  onHostFeaturesChange(() => {
    const state = current;
    if (!state || !alive(state)) return;
    primeGithub(state);
    repaintModes(state);
    repaintPrChips(state.folder);
  });
  // Probe refs without reloading while history is visible. Skip hidden windows and absent lists.
  const probeVisible = (minGap: number) => {
    const state = current;
    const shown = state && alive(state) ? state.history?.list : undefined;
    if (!shown || document.hidden || Date.now() - (shown.model.probedAt ?? 0) < minGap) return;
    void probeHistory(shown.ctx, shown.model);
  };
  setInterval(() => probeVisible(0), HISTORY_PROBE_MS);
  window.addEventListener('focus', () => {
    probeVisible(FOCUS_REFRESH_MS);
    const state = current;
    if (!state || !alive(state) || Date.now() - state.listedAt < FOCUS_REFRESH_MS) return;
    void checkList(state);
  });
  // Next and previous file. Editors forward the same keys from inside.
  document.addEventListener('keydown', event => {
    const state = current;
    if (!state || !alive(state) || !(event.target instanceof Node) || !state.host.contains(event.target)) return;
    // Use ⌥⌘↓/↑ on macOS and Alt+PageDown/PageUp elsewhere. Reject extra Ctrl, Meta, Shift or AltGraph modifiers.
    let direction: 1 | -1;
    if (MAC_KEYS) {
      if (!event.metaKey || !event.altKey || event.shiftKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      direction = event.key === 'ArrowDown' ? 1 : -1;
    } else {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.getModifierState('AltGraph') || (event.key !== 'PageDown' && event.key !== 'PageUp')) return;
      direction = event.key === 'PageDown' ? 1 : -1;
    }
    if (event.target instanceof HTMLElement && event.target.closest('.cm-editor')) return;
    event.preventDefault();
    jump(state, direction);
  });
}
