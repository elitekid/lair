// The Git tool tab (key git) in the file panel renders the location and subtab rows
// and the status, branches, remotes and worktrees views. Pass the chosen subtab to openChanges in changes.ts for changes, history and PRs.
import type { BranchInfo, ChangesList, GitFailureCode, GitRemoteStatus, HistoryCommit, HistoryList, TurnStatus } from '../shared/contracts.js';
import { computerName } from './first-run.js';
import { githubShown, openChanges, refreshChangesNow, type ChangesOpen } from './changes.js';
import { closeContextMenuIfDetached, closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { askItem, copyText, draftTarget } from './context-menu-actions.js';
import { forgetRemoteRead, readBadgeShared, readRemoteLightShared, readRemoteShared } from './git-remote-read.js';
import { icon } from './icon-render.js';
import { keyLabel } from './keybindings.js';
import { confirmDialog, toast } from './modals.js';
import { browserAvailable } from './browser-panel.js';
import { beginToolTab, closePanels, continueGitTab, gitToolFolder, openQuietly, toolPanelCurrent } from './panels.js';
import { openProjectPanel, projectFolder, tabsRow } from './project-panel.js';
import { generalChatNoGit, projectOf } from './projects.js';
import { refreshSidebarHistory } from './sidebar.js';
import { active, app, focusedPane, noFolderChatAt, openShellTerminal, paneFolder, paneSession, revealSession } from './state.js';
import { basename, formatRelativeTime, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChangeFor } from './view-only.js';
import { elementHooks } from './element-hooks.js';
import { listStateLabel, openBranchWindow, openWorktreeWindow, projectWorktrees, worktreeForFolder } from './worktree-ui.js';
import { t } from '../shared/i18n/changes.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as gitPanelMenuText } from '../shared/i18n/context-menu-git-panel.js';
import { t as sidebarMenuText } from '../shared/i18n/context-menu-sidebar.js';
import { t as gitText } from '../shared/i18n/git.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { wireLocal } from '../shared/i18n/wire.js';

export type GitSub = 'status' | 'changes' | 'history' | 'branches' | 'remotes' | 'worktrees' | 'pr';
const SUBS: GitSub[] = ['status', 'changes', 'history', 'branches', 'remotes', 'worktrees', 'pr'];

const trim = (path: string) => path.replace(/[\\/]+$/, '');
/** Prefix a left-to-right mark so leading '/' and '.' stay in place in RTL path fields, which truncate the start of the path. */
const ltr = (text: string) => `‎${text}`;

/** Last subtab and branch per folder for this app session, keyed without trailing separators. */
const lastSub = new Map<string, GitSub>();
const lastBranch = new Map<string, string>();
/** State while status, branches, remotes or worktrees are visible. changes.ts tracks changes, history and PRs. */
let shown: { folder: string; sub: GitSub; ticket: number } | null = null;
/** True when pinned to a location distinct from the focused conversation folder. Suspend following while pinned. openGit determines this on each open. */
let pinned = false;

const button = (label: string, className = 'lair-handoff-open') => {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
};

export function gitSubOf(folder: string): GitSub { return lastSub.get(trim(folder)) ?? 'changes'; }

/** Visible folder and subtab for views such as status outside changes.ts, used for panel restoration. */
export function gitPanelMemo(): { folder: string; sub: GitSub } | null {
  return shown && toolPanelCurrent(shown.ticket) ? { folder: shown.folder, sub: shown.sub } : null;
}

/**
 * Open Git at folder. If sub is absent, use that folder's last subtab, initially status.
 * restore passes the file and range remembered by Changes when showing the tab again.
 */
export function openGit(folder: string, opener: HTMLElement | null, sub?: GitSub, restore?: { focus?: string; open?: ChangesOpen }) {
  if (!folder) return;
  // Preserve pinning when viewing the same folder during refresh, subtab changes or bar repaint.
  // Only on folder changes, pin if the focus folder is nonempty and different. Follow if equal or let location detection follow later if empty.
  const at = gitToolFolder();
  const sameFolder = at !== null && trim(at) === trim(folder);
  if (!restore && !sameFolder) {
    const focus = focusedFolder();
    pinned = Boolean(focus) && trim(focus) !== trim(folder);
  }
  const from = opener ?? document.body;
  const next = sub ?? lastSub.get(trim(folder)) ?? 'status';
  lastSub.set(trim(folder), next);
  if (next === 'changes' || next === 'history' || next === 'pr') {
    const open: ChangesOpen = { ...(restore?.open ?? {}), ...(next === 'history' ? { history: {} } : next === 'pr' ? { pr: true } : {}) };
    void openChanges(folder, from, restore?.focus, open);
  } else {
    void paintOther(folder, from, next);
  }
  // Restoring at startup or redisplay preserves pinning and follows the focused conversation folder when unpinned.
  if (restore && !pinned) followFocusedChat();
}

// Location and subtab rows

/** Registered project containing the folder. For sibling worktrees outside the project path, use the recorded source as in projectWorktrees. */
function gitProject(folder: string) {
  const direct = projectOf(folder);
  if (direct) return direct;
  const tree = worktreeForFolder(folder);
  if (!tree) return undefined;
  return (tree.projectId ? app.snapshot?.projects.find(item => item.id === tree.projectId) : undefined) ?? projectOf(tree.sourceRoot);
}

/** Derive the location label from the folder without storing it (worktree with branch, project root or other folder). */
function placeKind(folder: string): string {
  const tree = worktreeForFolder(folder);
  if (tree) return t('changes.gitTab.place.worktree', { branch: tree.branch });
  const project = gitProject(folder);
  if (project && trim(project.path) === trim(folder)) return t('changes.gitTab.place.base');
  return t('changes.gitTab.place.folder');
}

/** Location row shows host, location type and branch. Worktree labels already include the branch. */
function placeText(folder: string): string {
  const name = lastBranch.get(trim(folder));
  return [computerName(), placeKind(folder), ...(name && !worktreeForFolder(folder) ? [name] : [])].join(' · ');
}

/** Usable worktrees exclude deleted entries, paths outside the working root and copies, matching usableWorktree in changes.ts. */
const usable = (record: { stage: string; outOfRoot?: boolean; kind?: string }) => record.stage !== 'removed' && !record.outOfRoot && record.kind !== 'copy';

/** List the entry location, project root and usable worktrees. Return an empty list outside registered projects. */
function placeOptions(folder: string): Array<{ dir: string; label: string }> {
  const project = gitProject(folder);
  if (!project) return [];
  const found = new Map<string, string>();
  const add = (dir: string, label: string) => { if (!found.has(trim(dir))) found.set(trim(dir), label); };
  add(project.path, t('changes.gitTab.place.base'));
  for (const record of projectWorktrees(project)) if (usable(record)) add(record.dir, `${basename(record.dir)} · ${record.branch}`);
  add(folder, basename(trim(folder)) || folder);
  return Array.from(found, ([dir, label]) => ({ dir, label }));
}

/**
 * Git header with host, location type, branch, picker, full path below and subtab row.
 * With null sub, leave all tabs selectable and none selected for outside views such as revision history.
 */
export function gitHeader(folder: string, sub: GitSub | null, branch?: string): HTMLElement {
  const key = trim(folder);
  if (sub) lastSub.set(key, sub);
  if (branch !== undefined) lastBranch.set(key, branch);
  const options = placeOptions(folder);
  const items = SUBS.filter(id => id !== 'pr' || githubShown(folder)).filter(id => id !== 'worktrees' || gitProject(folder))
    .map(id => ({ id, label: t(`changes.gitTab.sub.${id}` as const) }));
  const signature = [key, ...items.map(item => item.id), '|', ...options.map(option => trim(option.dir))].join('\n');
  // Move and reuse the visible header for the same folder, updating only subtab selection in place.
  const old = document.getElementById('file-preview-content')?.querySelector<HTMLElement>('.git-head');
  if (old && old.dataset.signature === signature) {
    const before = old.dataset.sub ?? '';
    old.dataset.sub = sub ?? '';
    const text = old.querySelector('.git-place-text');
    if (text) text.textContent = placeText(folder);
    old.querySelector('.git-place-follow, .git-place-pin')?.replaceWith(followNote());
    for (const tab of Array.from(old.querySelectorAll<HTMLElement>('.project-tab[data-tab]'))) {
      const on = tab.dataset.tab === sub;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
    }
    // Scroll content to the top on subtab changes. Always reload even a reused bar to match the body's branch and sync state.
    if (before !== (sub ?? '')) { const box = old.closest<HTMLElement>('.file-panel-body'); if (box) box.scrollTop = 0; }
    const bar = old.querySelector<HTMLElement>('.git-bar');
    if (bar) barLoads.get(bar)?.();
    return old;
  }
  const head = node('div', 'git-head');
  head.dataset.signature = signature;
  head.dataset.sub = sub ?? '';
  const subNow = () => (head.dataset.sub || null) as GitSub | null;
  const place = node('div', 'git-place');
  const line = node('div', 'git-place-line');
  line.append(node('span', 'git-place-text', placeText(folder)));
  if (options.length > 1) {
    const select = node('select', 'history-parent-select') as HTMLSelectElement;
    select.title = t('changes.gitTab.place.selectTitle');
    select.setAttribute('aria-label', t('changes.gitTab.place.select'));
    for (const option of options) select.append(new Option(option.label, option.dir));
    select.value = options.find(option => trim(option.dir) === key)?.dir ?? '';
    select.addEventListener('change', () => {
      const dir = select.value;
      const record = worktreeForFolder(dir);
      const at = subNow();
      // Selecting a worktree opens its changes against the base. Only the viewed location changes. Keep the conversation working folder intact.
      if (record && trim(record.dir) === trim(dir) && (at === 'changes' || at === null)) { pinned = true; lastSub.set(trim(dir), 'changes'); void openChanges(dir, select, undefined, { base: true }); }
      else openGit(dir, select, at ?? 'changes');
    });
    line.append(select);
  }
  line.append(followNote());
  place.append(line);
  // Hide the internal neutral path used for conversations without a folder.
  if (!noFolderChatAt(folder)) {
    const path = node('div', 'git-place-path', ltr(folder));
    path.title = folder;
    place.append(path);
  }
  const tabs = tabsRow(items, sub ?? '', (id, from) => openGit(folder, from, id as GitSub));
  tabs.setAttribute('aria-label', t('changes.gitTab.label'));
  head.append(place, gitBar(folder, subNow), tabs);
  return head;
}

// Follow the focused conversation

/** End the location row with muted text when following or a small text button to unpin and switch to the current conversation folder. */
function followNote(): HTMLElement {
  if (!pinned) {
    const note = node('span', 'git-place-follow', gitText('git.place.following'));
    note.title = gitText('git.place.followingTitle');
    return note;
  }
  const back = button(gitText('git.place.pinned'), 'git-place-pin');
  back.title = gitText('git.place.pinnedTitle');
  back.addEventListener('click', () => { pinned = false; followFocusedChat(true); });
  return back;
}

/**
 * When Git is open and unpinned, follow the focused pane's working folder. Keep the subtab and never run git checkout.
 * force repaints the location row even for the same folder, such as immediately after unpinning.
 */
export function followFocusedChat(force = false) {
  if (pinned && !force) return;
  const at = gitToolFolder();
  if (at === null) return;
  const folder = focusedFolder();
  if (!folder || (!force && trim(folder) === trim(at))) return;
  let sub = lastSub.get(trim(at)) ?? 'status';
  if (sub === 'worktrees' && !gitProject(folder)) sub = 'status';
  else if (sub === 'pr' && !githubShown(folder)) sub = 'changes';
  openQuietly(() => openGit(folder, document.body, sub));
}

// Top header Git and browser buttons

/** Last Git header badge counts. Both default to zero if unknown. */
let headerAhead = 0;
let headerBehind = 0;
/** Trimmed folder that supplied headerAhead and headerBehind. Track it to avoid attributing another folder's zeros to this one. */
let headerFolder: string | null = null;
let headerSeq = 0;
/** Last focused working folder seen by paintHeaderTools. Changes trigger location following and badge reads. */
let lastFocusedFolder = '';
let lastFocusedTurn: { sessionId: string; id: string; status: TurnStatus } | undefined;
let refFallback: ReturnType<typeof setTimeout> | undefined;

const headerButton = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
/** Empty string at startup before any pane has focus. */
const focusedFolder = () => (app.panes.length ? paneFolder(focusedPane()) : '');
const focusedProject = () => (app.panes.length ? projectFolder(focusedPane()) : '');

const gitKeyText = (): string => keyLabel('project-changes');

/** Sync disabled and pressed states, tooltip, badge and dot from UI state alone without read requests. */
export function paintHeaderTools(focusChanged = false) {
  // Detect focused folder changes during render because delayed session data can make the folder stale when the focus key changes. Ignore empty values.
  const seen = focusedFolder();
  const session = app.panes.length ? paneSession(focusedPane()) : null;
  const turn = session?.turns.at(-1);
  const finishedHere = turn && lastFocusedTurn && !active(turn.status) && lastFocusedTurn.sessionId === session?.id
    && (turn.id !== lastFocusedTurn.id || active(lastFocusedTurn.status));
  lastFocusedTurn = session && turn ? { sessionId: session.id, id: turn.id, status: turn.status } : undefined;
  if (trim(seen) !== trim(lastFocusedFolder)) {
    lastFocusedFolder = seen;
    followFocusedChat();
    refreshHeaderSync();
  } else if (focusChanged || finishedHere) {
    refreshVisibleGit({ fresh: Boolean(finishedHere) });
  }
  const git = headerButton('git-btn');
  if (git) {
    const folder = focusedFolder();
    const open = gitToolFolder() !== null;
    git.disabled = !folder;
    // Collapse the button for ordinary conversations outside Git repositories unless Git tools are open. Read only the snapshot.
    git.classList.toggle('hidden', !open && generalChatNoGit(app.panes.length ? paneSession(focusedPane()) : null));
    git.classList.toggle('active', open);
    git.setAttribute('aria-pressed', String(open));
    const key = gitKeyText();
    const base = !folder ? shellText('shell.gitBtn.none') : key ? shellText('shell.gitBtn.titleKeyed', { key }) : shellText('shell.gitBtn.title');
    const currentSync = folder && headerFolder === trim(folder);
    const parts = currentSync ? [...(headerAhead > 0 ? [shellText('shell.gitBtn.ahead', { n: headerAhead })] : []), ...(headerBehind > 0 ? [shellText('shell.gitBtn.behind', { n: headerBehind })] : [])] : [];
    const title = [base, ...parts].join(' · ');
    if (git.title !== title) { git.title = title; git.setAttribute('aria-label', title); }
    const badge = document.getElementById('git-sync-badge');
    const text = !currentSync ? '' : [...(headerAhead > 0 ? [`↑${headerAhead}`] : []), ...(headerBehind > 0 ? [`↓${headerBehind}`] : [])].join(' ');
    if (badge) {
      if (badge.textContent !== text) badge.textContent = text;
      badge.classList.toggle('hidden', !text);
    }
    git.classList.toggle('has-sync', Boolean(text));
  }
  const browser = headerButton('browser-btn');
  if (browser) {
    browser.hidden = !browserAvailable();
    const folder = focusedProject();
    const open = app.panel === 'browser';
    // Use the header browser activity pill's visibility condition for the dot so both disappear together.
    const working = document.getElementById('browser-summary')?.hidden === false;
    browser.disabled = !folder;
    browser.classList.toggle('active', open);
    browser.setAttribute('aria-pressed', String(open));
    const title = !folder ? shellText('shell.browserBtn.none') : working ? `${shellText('shell.browserBtn.title')} · ${shellText('shell.browserBtn.working')}` : shellText('shell.browserBtn.title');
    if (browser.title !== title) { browser.title = title; browser.setAttribute('aria-label', title); }
    document.getElementById('browser-work-dot')?.classList.toggle('hidden', !working);
  }
}

/** Refresh outgoing and incoming commit counts for the focused folder only on conversation focus changes, window focus or remote action completion. */
export function refreshHeaderSync(fresh = false) {
  clearTimeout(refFallback);
  const folder = focusedFolder();
  const seq = ++headerSeq;
  const apply = (ahead: number, behind: number) => {
    if (seq !== headerSeq) return;
    headerAhead = ahead;
    headerBehind = behind;
    headerFolder = trim(folder);
    paintHeaderTools();
  };
  if (!folder) { apply(0, 0); return; }
  readBadgeShared(folder, { fresh }).then(result => {
    const badge = result.badge;
    if (!badge || badge.git !== 'ok') { apply(0, 0); return; }
    if (seq === headerSeq && badge.watchingRefs === false && !document.hidden) {
      refFallback = setTimeout(() => refreshVisibleGit(), 5000);
    }
    apply(badge.unpushed ?? badge.ahead ?? 0, badge.behind ?? 0);
  }).catch(() => apply(0, 0));
}

function refreshVisibleGit(options?: { refsChanged?: boolean; fresh?: boolean }) {
  const visible = gitPanelMemo();
  if (options?.refsChanged || options?.fresh) {
    forgetRemoteRead(focusedFolder());
    if (visible) forgetRemoteRead(visible.folder);
  }
  refreshHeaderSync(options?.fresh);
  if (visible?.sub === 'status') {
    if (options?.fresh) void readRemoteShared(visible.folder, { fresh: true }).catch(() => {});
    openQuietly(() => openGit(visible.folder, document.body, visible.sub));
    return;
  }
  const bar = document.querySelector<HTMLElement>('.git-head .git-bar');
  if (gitToolFolder() && bar) barLoads.get(bar)?.();
  refreshChangesNow();
}

function readFreshGit(folder: string) {
  forgetRemoteRead(folder);
  void readRemoteShared(folder, { fresh: true }).catch(() => {});
  if (trim(focusedFolder()) === trim(folder)) refreshHeaderSync(true);
}

/** Wire the header Git and browser buttons to toggle their tools closed when open. */
export function wireHeaderTools() {
  const git = headerButton('git-btn');
  git?.addEventListener('click', () => {
    if (gitToolFolder() !== null) { closePanels(); return; }
    const folder = focusedFolder();
    if (folder) openGit(folder, git, 'status');
  });
  const browser = headerButton('browser-btn');
  browser?.addEventListener('click', () => {
    if (app.panel === 'browser') { closePanels(); return; }
    const folder = focusedProject();
    if (folder) openProjectPanel(folder, browser, 'browser');
  });
  const onFocus = () => refreshVisibleGit();
  const stopGitChanged = window.lair.onGitChanged?.(() => {
    if (!document.hidden) refreshVisibleGit({ refsChanged: true });
  });
  const onVisibility = () => {
    if (document.hidden) clearTimeout(refFallback);
    else refreshVisibleGit();
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    ++headerSeq;
    clearTimeout(refFallback);
    stopGitChanged?.();
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  const summary = document.getElementById('browser-summary');
  if (summary) new MutationObserver(() => paintHeaderTools()).observe(summary, { attributes: true, attributeFilter: ['hidden'] });
  paintHeaderTools();
}

// Fixed branch, sync and refresh bar

/** Cache the latest remote status per folder for immediate display on repaint, then refresh it. */
const barRemote = new Map<string, GitRemoteStatus>();

const withIcon = (element: HTMLElement, name: string, label: string) => {
  element.insertAdjacentHTML('afterbegin', icon(name, 14));
  element.append(node('span', '', label));
};

/**
 * Below the location row, show branch switching, one context-dependent sync action (pull, push or fetch) and refresh.
 * Share perform, pullTask and confirmAndPush with status. Hide outside repositories.
 */
function gitBar(folder: string, subOf: () => GitSub | null): HTMLElement {
  const bar = node('div', 'git-bar');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', gitText('git.bar.label'));
  bar.hidden = true;
  // Redraw the visible subtab or reload only the bar outside subtabs (revision history). Check the current subtab each time because headers are reused.
  const repaint = (from: HTMLElement) => { if (!bar.isConnected) return; const sub = subOf(); if (sub) openGit(folder, from, sub); else void load(); };
  const paint = (remote: GitRemoteStatus | undefined) => {
    bar.replaceChildren();
    bar.hidden = !remote || remote.git !== 'ok';
    if (!remote || remote.git !== 'ok') return;
    // Sync the location branch with the bar to avoid lagging one tab behind external branch changes.
    lastBranch.set(trim(folder), remote.branch ?? '');
    const placeLine = bar.closest('.git-head')?.querySelector('.git-place-text');
    if (placeLine) placeLine.textContent = placeText(folder);
    const detached = remote.branch === undefined;
    const branch = node('button', 'git-bar-branch') as HTMLButtonElement;
    branch.type = 'button';
    withIcon(branch, 'git-branch', detached ? gitText('git.remote.detached') : remote.branch!);
    branch.insertAdjacentHTML('beforeend', icon('caret-down', 12));
    branch.title = t('changes.gitTab.branches.change');
    branch.addEventListener('click', () => openBranchWindow(folder, branch, () => {
      refreshHeaderSync(true);
      repaint(branch);
    }));
    bar.append(branch);

    const upstream = remote.upstream;
    const behind = remote.behind ?? 0;
    const unpushed = remote.unpushed ?? remote.ahead ?? 0;
    const fastForward = Boolean(upstream) && behind > 0 && (remote.ahead ?? 0) === 0;
    if (remote.remotes.length) {
      // Match status. New branches without tracking or a push target can be pushed even with zero unpushed commits.
      const newBranch = !upstream || Boolean(remote.push && !remote.push.exists);
      const mode = fastForward ? 'pull' : !detached && (unpushed > 0 || newBranch) ? 'push' : 'fetch';
      const sync = node('button', 'git-bar-sync') as HTMLButtonElement;
      sync.type = 'button';
      if (mode === 'pull') withIcon(sync, 'arrow-down', gitText('git.remote.btn.pull', { n: behind }));
      else if (mode === 'push') withIcon(sync, 'arrow-up', gitText(newBranch && unpushed === 0 ? 'git.remote.btn.pushNew' : 'git.remote.btn.push', { n: unpushed }));
      else withIcon(sync, 'cloud', gitText('git.remote.btn.fetch'));
      const normal = mode === 'pull' && upstream ? gitText('git.remote.title.pull', { upstream: upstream.ref })
        : mode === 'push' ? (remote.push && remote.push.remote && remote.push.source !== 'none' ? gitText('git.remote.title.push', { target: `${remote.push.remote}/${remote.push.branch}` }) : gitText('git.remote.title.pushPick'))
        : gitText('git.remote.title.fetch');
      const apply = () => {
        const locked = !inputOpen() || working;
        sync.disabled = locked;
        sync.title = !inputOpen() ? inputBlockReason() : working ? gitText('git.remote.busy') : normal;
      };
      apply();
      barGates.add(sync, apply);
      onInputOpenChangeFor(sync, apply);
      const after = () => repaint(sync);
      sync.addEventListener('click', () => {
        if (mode === 'pull') void perform(folder, sync, 'pull', () => pullTask(folder), after);
        else if (mode === 'push') void confirmAndPush(folder, sync, after);
        else void perform(folder, sync, 'fetch', () => fetchTask(folder), after);
      });
      bar.append(sync);
    }
    const refresh = node('button', 'git-bar-icon') as HTMLButtonElement;
    refresh.type = 'button';
    refresh.innerHTML = icon('arrows-clockwise', 14);
    refresh.title = t('changes.refresh');
    refresh.setAttribute('aria-label', t('changes.refresh'));
    refresh.addEventListener('click', () => {
      readFreshGit(folder);
      repaint(refresh);
    });
    bar.append(refresh);
  };
  let loadSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    try {
      // Coalesce pending full reads shared by status, remotes and branches. Other tabs need only a light read skipping addresses and last check time, unused by paint.
      const sub = subOf();
      const full = sub === 'status' || sub === 'remotes' || sub === 'branches';
      const read = (await (full ? readRemoteShared(folder) : readRemoteLightShared(folder))).remote;
      if (seq !== loadSeq) return;
      if (read) barRemote.set(trim(folder), read);
      if (bar.isConnected) paint(read);
    } catch {
      // Leave the bar unchanged on read failure. The body reports its own error.
    }
  }
  paint(barRemote.get(trim(folder)));
  barLoads.set(bar, () => { void load(); });
  void load();
  return bar;
}

/** Reload a reused header bar on same-subtab redraws after refresh or actions. */
const barLoads = new WeakMap<HTMLElement, () => void>();

// Status, branches, remotes and worktrees content

const content = () => document.getElementById('file-preview-content')!;

function row(label: string, value: string | HTMLElement): HTMLElement {
  const line = node('div', 'lair-wt-row');
  line.append(node('span', 'lair-wt-label', label));
  const holder = node('span', 'lair-wt-value');
  if (typeof value === 'string') holder.textContent = value; else holder.append(value);
  line.append(holder);
  return line;
}

/** Name-only row for branches or remotes. */
function nameRow(text: string): HTMLElement {
  const line = node('div', 'lair-wt-row');
  line.append(node('span', 'lair-wt-value', text));
  return line;
}

/** Last status, remotes or branches response by folder and subtab. Display immediately on reopen, refresh in background and redraw only on changes. */
interface OtherData { list: ChangesList; remote?: GitRemoteStatus; remoteError: string; history?: HistoryList; historyError: string; branches?: BranchInfo[]; branchesError: string }
const otherCache = new Map<string, OtherData>();

async function paintOther(folder: string, opener: HTMLElement, sub: 'status' | 'branches' | 'remotes' | 'worktrees') {
  // Keep content visible when switching subtabs within one folder and reuse the header.
  const kept = continueGitTab(folder, opener);
  const ticket = kept ?? beginToolTab('git', folder, opener, t('changes.loading.list'));
  shown = { folder, sub, ticket };
  const host = content();
  dropStaleMenu(host);
  const again = () => openGit(folder, host, sub);
  const cacheKey = `${trim(folder)}\n${sub}`;
  const cached = sub === 'worktrees' ? undefined : otherCache.get(cacheKey);
  const top = node('div', 'changes-review-top');
  const head = gitHeader(folder, sub, cached ? cached.list.branch ?? '' : undefined);
  top.append(head);
  host.replaceChildren(top);
  // Replace only the body below the header.
  // Close context menus from body rows when clearing the body because their targets become stale.
  const clear = () => { dropStaleMenu(host); while (head.nextSibling) head.nextSibling.remove(); };
  const draw = (data: OtherData) => {
    clear();
    const { list, remote, remoteError } = data;
    // Outside repositories only Changes has content. Other subtabs share the same guidance.
    if (list.git !== 'ok') {
      top.append(node('p', 'lair-preview-notice', list.git === 'broad' && noFolderChatAt(folder) ? commonText('common.noWorkFolderChat') : t(list.git === 'missing' ? 'changes.git.missing' : list.git === 'none' ? 'changes.git.none' : list.git === 'broad' ? 'changes.git.broad' : 'changes.git.ignored')));
      return;
    }
    if (sub === 'status') top.append(statusBody(folder, list, remote, remoteError, again, data));
    else if (sub === 'remotes') top.append(remotesBody(folder, list, remote));
    else branchesBody(top, folder, list, data);
  };
  // Worktrees need no backend data and can render without waiting for the list.
  if (sub === 'worktrees') { top.append(worktreesBody(folder)); return; }
  if (cached) draw(cached);
  else top.append(node('p', 'lair-preview-notice', t('changes.loading.list')));
  // Start independent remote status and history reads alongside the list. Both return failures as values to prevent unhandled rejections.
  const readRemote = async (): Promise<{ read?: GitRemoteStatus; error?: string }> => {
    if (sub !== 'status' && sub !== 'remotes' && sub !== 'branches') return {};
    try {
      return { read: (await readRemoteShared(folder)).remote };
    } catch (reason) {
      return { error: messageOf(reason) };
    }
  };
  // Status also reads the first history page for outgoing and incoming cards using the History range and base.
  const readHistory = async (): Promise<{ history?: HistoryList; error?: string }> => {
    if (sub !== 'status') return {};
    const base = worktreeForFolder(folder)?.baseRef;
    try {
      const { history } = await window.lair.changes({ kind: 'list-history', folder, skip: 0, scope: 'related', ...(base ? { base } : {}) });
      if (!history) throw new Error(t('changes.history.noData'));
      // The backend returns incomplete on git log failure or limits. Show an error instead of silently hiding cards.
      if (history.incomplete) throw new Error(wireLocal(history.incompleteI18n, history.incomplete));
      return { history };
    } catch (reason) {
      return { error: messageOf(reason) };
    }
  };
  // If the header badge is known zero for this folder, defer history until remote results arrive. Start in parallel for unknown or nonzero counts.
  const badgeZero = headerFolder === trim(folder) && headerAhead === 0 && headerBehind === 0;
  const remoteReading = readRemote();
  const historyReading = badgeZero ? null : readHistory();
  let list: ChangesList | undefined;
  try {
    list = (await window.lair.changes({ kind: 'list', folder })).list;
  } catch (reason) {
    // Display failures above cached data so stale results cannot appear current.
    if (toolPanelCurrent(ticket)) {
      const error = node('p', 'lair-inline-error', t('changes.error.list', { reason: messageOf(reason) }));
      if (cached) head.after(error); else { clear(); top.append(error); }
    }
    return;
  }
  if (!toolPanelCurrent(ticket) || !list) return;
  const data: OtherData = { list, remoteError: '', historyError: '', branchesError: '' };
  if (list.git === 'ok') {
    // Status and remotes read remote status separately with view permission sufficient. Render available data if that fails.
    if (sub === 'status' || sub === 'remotes' || sub === 'branches') {
      const remoteResult = await remoteReading;
      if (remoteResult.error !== undefined) data.remoteError = remoteResult.error;
      else if (remoteResult.read?.git === 'ok') { data.remote = remoteResult.read; barRemote.set(trim(folder), remoteResult.read); }
      // For a zero badge, read deferred history only on remote read failure or incoming or outgoing tracked commits. Read defensively if remote is absent.
      let historyReader = historyReading;
      if (!historyReader && sub === 'status') {
        const read = remoteResult.read;
        const cardsPossible = remoteResult.error !== undefined || !read || (read.git === 'ok' && Boolean(read.upstream) && ((read.unpushed ?? read.ahead ?? 0) > 0 || (read.behind ?? 0) > 0));
        if (cardsPossible && toolPanelCurrent(ticket)) historyReader = readHistory();
      }
      const historyResult: { history?: HistoryList; error?: string } = historyReader ? await historyReader : {};
      if (historyResult.error !== undefined) data.historyError = historyResult.error;
      else if (historyResult.history) data.history = historyResult.history;
      if (!toolPanelCurrent(ticket)) return;
    }
    if (sub === 'branches') {
      try {
        data.branches = (await window.lair.request({ kind: 'branch-view', action: 'list', folder })).branches ?? [];
      } catch (reason) {
        data.branchesError = messageOf(reason);
      }
      if (!toolPanelCurrent(ticket)) return;
    }
  }
  if (cached && JSON.stringify(cached) === JSON.stringify(data)) return;
  otherCache.set(cacheKey, data);
  // Preserve scroll position on redraw.
  const box = host.closest<HTMLElement>('.file-panel-body');
  const scroll = box?.scrollTop ?? 0;
  lastBranch.set(trim(folder), list.branch ?? '');
  const placeLine = head.querySelector('.git-place-text');
  if (placeLine) placeLine.textContent = placeText(folder);
  draw(data);
  if (box) box.scrollTop = scroll;
}

/** Multiline value such as an address list. */
function lines(texts: string[]): HTMLElement {
  const box = node('div', '');
  for (const text of texts) box.append(node('div', '', text));
  return box;
}

const SOURCE_KEYS = {
  'branch.pushRemote': 'git.remote.source.branchPushRemote',
  'remote.pushDefault': 'git.remote.source.remotePushDefault',
  upstream: 'git.remote.source.upstream',
  'single-remote': 'git.remote.source.singleRemote',
  origin: 'git.remote.source.origin',
} as const;

/** Reason for choosing the push target or an empty string if unresolved. */
const sourceText = (push: NonNullable<GitRemoteStatus['push']>) => push.source === 'none' ? '' : gitText(SOURCE_KEYS[push.source]);

function pushValue(remote: GitRemoteStatus): string | HTMLElement {
  const push = remote.push;
  if (remote.branch === undefined) return gitText('git.remote.detached');
  if (!push || !push.remote || push.source === 'none') return gitText('git.remote.pushUndecided');
  const target = `${push.remote}/${push.branch}`;
  const same = remote.upstream?.ref === target;
  const head = [target, ...(push.exists ? [] : [gitText('git.remote.newBranch')]), ...(same ? [gitText('git.remote.sameAsUpstream')] : [])].join(' · ');
  return same ? head : lines([head, sourceText(push)]);
}

function fetchValue(remote: GitRemoteStatus): string | HTMLElement {
  const last = remote.lastFetch;
  if (!last) return gitText('git.remote.fetch.never');
  const time = formatRelativeTime(last.at);
  const text = last.by === 'git' ? gitText('git.remote.fetch.byGit', { time }) : gitText(last.ok ? 'git.remote.fetch.ok' : 'git.remote.fetch.fail', { time });
  const holder = node('span', '', text);
  holder.title = new Date(last.at).toLocaleString();
  return holder;
}

/** Top status summary using available data only. Show branch, upstream, ahead and behind counts, uncommitted changes and outgoing commit guidance. */
function summaryCard(list: ChangesList, remote: GitRemoteStatus | undefined): HTMLElement {
  const box = node('div', 'git-sum');
  const branch = remote ? remote.branch : list.branch;
  const top = node('div', 'git-sum-top');
  top.insertAdjacentHTML('afterbegin', icon('git-branch', 18));
  const name = node('span', 'git-sum-name', branch ?? gitText('git.remote.detached'));
  name.title = name.textContent ?? '';
  top.append(name);
  box.append(top);
  const upstream = remote ? remote.upstream?.ref : list.upstream;
  if (upstream) {
    const sub = node('div', 'git-sum-sub', upstream);
    sub.title = upstream;
    box.append(sub);
  }
  // Treat missing backend counts, for example after losing a tracking ref, as unknown. Never assume zero.
  const ahead = remote ? remote.ahead : list.ahead;
  const behind = remote ? remote.behind : list.behind;
  const dirty = dirtyKinds(list).size;
  const stats = node('div', 'git-sum-stats');
  const stat = (label: string, value: string) => {
    const cell = node('div', 'git-stat');
    cell.append(node('span', '', label), node('b', '', value));
    stats.append(cell);
  };
  stat(gitText('git.sum.ahead'), upstream && ahead !== undefined ? `↑ ${ahead}` : '–');
  stat(gitText('git.sum.behind'), upstream && behind !== undefined ? `↓ ${behind}` : '–');
  stat(gitText('git.sum.dirty'), String(dirty));
  box.append(stats);
  const unpushed = (remote ? remote.unpushed ?? remote.ahead : list.ahead) ?? 0;
  if (unpushed > 0) box.append(node('div', 'git-sum-push', gitText('git.sum.unpushed', { n: unpushed })));
  return box;
}

const STATUS_ROWS = 5;

/** Status cards use first-page history marks for outgoing and incoming commits. Hide without tracking or at zero and show one line on read failure. */
function commitCards(folder: string, list: ChangesList, remote: GitRemoteStatus | undefined, data: OtherData): HTMLElement[] {
  if (data.historyError) return [node('p', 'lair-inline-error', gitText('git.status.historyFail', { reason: data.historyError }))];
  const history = data.history;
  const upstream = remote ? remote.upstream?.ref : list.upstream;
  if (!upstream || !history?.marks) return [];
  const make = (title: string, glyph: 'arrow-up' | 'arrow-down', ids: string[], total: number | undefined): HTMLElement | null => {
    const set = new Set(ids);
    const n = total ?? ids.length;
    if (n <= 0) return null;
    const commits = history.commits.filter(commit => set.has(commit.oid));
    const card = node('div', 'git-card git-status-commits');
    const head = node('div', 'git-card-head');
    head.insertAdjacentHTML('afterbegin', icon(glyph, 14));
    head.append(node('span', 'git-card-title', title), node('span', 'git-cnt', String(n)));
    card.append(head);
    for (const commit of commits.slice(0, STATUS_ROWS)) {
      const line = button('', 'git-commit-row');
      line.title = `${commit.subject}\n${commit.short}`;
      line.insertAdjacentHTML('afterbegin', icon(glyph, 14));
      line.append(node('span', 'git-commit-subject', commit.subject), node('span', 'git-commit-time', formatRelativeTime(commit.at * 1000)), node('span', 'git-commit-hash', commit.short));
      line.addEventListener('click', () => openGit(folder, line, 'history'));
      card.append(line);
    }
    const rest = n - Math.min(commits.length, STATUS_ROWS);
    if (rest > 0) {
      const more = button(gitText('git.status.more', { n: rest }), 'git-commit-more');
      more.addEventListener('click', () => openGit(folder, more, 'history'));
      card.append(more);
    }
    return card;
  };
  return [
    make(gitText('git.status.unpushed'), 'arrow-up', history.marks.unpushed, history.unpushed),
    make(gitText('git.status.incoming'), 'arrow-down', history.marks.incoming, history.behind),
  ].filter((card): card is HTMLElement => card !== null);
}

/**
 * Count uncommitted changes once per path, merging staged and working directory entries for the same file.
 * Choose one type per file in descending priority order of conflict, untracked, deleted, added and modified.
 */
function dirtyKinds(list: ChangesList): Map<string, 'M' | 'A' | 'D' | '!' | 'U'> {
  const rank = { '!': 5, U: 4, D: 3, A: 2, M: 1 } as const;
  const kinds = new Map<string, 'M' | 'A' | 'D' | '!' | 'U'>();
  for (const entry of list.entries) {
    const kind = entry.kind === 'conflict' ? '!' : entry.untracked ? 'U' : entry.kind === 'deleted' ? 'D' : entry.kind === 'added' ? 'A' : 'M';
    const before = kinds.get(entry.path);
    if (!before || rank[kind] > rank[before]) kinds.set(entry.path, kind);
  }
  return kinds;
}

/** Uncommitted status chips count each file once. Hide zero counts and omit the card if all are zero. */
function dirtyCard(list: ChangesList): HTMLElement[] {
  const chips = node('div', 'git-chips');
  const kinds = dirtyKinds(list);
  const count = (mark: string) => Array.from(kinds.values()).filter(kind => kind === mark).length;
  const items: Array<[string, string, number]> = [
    ['M', gitText('git.status.kind.modified'), count('M')],
    ['A', gitText('git.status.kind.added'), count('A')],
    ['D', gitText('git.status.kind.deleted'), count('D')],
    ['!', gitText('git.status.kind.conflict'), count('!')],
    ['U', gitText('git.status.kind.untracked'), count('U')],
  ];
  for (const [mark, label, n] of items) {
    if (!n) continue;
    const chip = node('span', 'git-chip');
    chip.dataset.git = mark;
    chip.append(node('i', ''), document.createTextNode(`${label} `), node('b', '', String(n)));
    chips.append(chip);
  }
  if (!chips.childElementCount) return [];
  const card = node('div', 'git-card');
  const head = node('div', 'git-card-head');
  head.append(node('span', 'git-card-title', gitText('git.sum.dirty')), node('span', 'git-cnt', String(kinds.size)));
  card.append(head, chips);
  return [card];
}

/** With read-remote data show remote, push target and check time too. Otherwise show available data and label unknown values unchecked. */
function statusBody(folder: string, list: ChangesList, remote: GitRemoteStatus | undefined, remoteError: string, again: () => void, data: OtherData): HTMLElement {
  const unknown = t('changes.gitTab.unknown');
  // Group key-value rows in one card and place buttons and guidance outside in outer.
  const outer = node('div', 'git-status');
  const body = node('div', 'git-card git-card-rows');
  outer.append(summaryCard(list, remote), body, ...commitCards(folder, list, remote, data), ...dirtyCard(list));
  body.append(row(t('changes.gitTab.row.place'), ltr(folder)));
  body.append(row(t('changes.gitTab.row.branch'), remote ? remote.branch ?? gitText('git.remote.detached') : list.branch ?? unknown));
  const unstaged = list.entries.filter(entry => entry.group === 'unstaged').length;
  const staged = list.entries.filter(entry => entry.group === 'staged').length;
  const changes = node('span', 'git-status-changes');
  changes.append(node('span', '', t('changes.gitTab.changeCount', { unstaged, staged })));
  const view = button(t('changes.gitTab.viewChanges'), 'lair-handoff-open pr-small');
  view.addEventListener('click', () => openGit(folder, view, 'changes'));
  changes.append(view);
  body.append(row(t('changes.gitTab.row.changes'), changes));
  const refresh = button(t('changes.refresh'));
  refresh.addEventListener('click', () => { readFreshGit(folder); again(); });
  const actions = node('div', 'git-actions');
  actions.append(refresh);
  if (!remote) {
    body.append(row(t('changes.gitTab.row.remote'), list.remotes === undefined ? unknown : list.remotes.length ? list.remotes.join(', ') : t('changes.gitTab.noRemote')));
    body.append(row(t('changes.gitTab.row.upstream'), list.upstream ?? (list.branch ? t('changes.gitTab.noUpstream') : unknown)));
    body.append(row(t('changes.gitTab.row.sync'), list.upstream ? t('changes.gitTab.sync', { ahead: list.ahead ?? 0, behind: list.behind ?? 0 }) : unknown));
    if (remoteError) outer.append(node('p', 'lair-inline-error', gitText('git.remote.readFail', { reason: remoteError })));
    outer.append(actions);
    return outer;
  }
  const detached = remote.branch === undefined;
  // Show only tracking and push remotes or all if neither applies. Offer terminal guidance if no remotes exist.
  if (!remote.remotes.length) {
    body.append(row(t('changes.gitTab.row.remote'), lines([t('changes.gitTab.noRemote'), gitText('git.remote.addHint')])));
  } else {
    const names = [remote.upstream?.remote, remote.push?.remote].filter((name): name is string => Boolean(name));
    const shownNames = names.length ? Array.from(new Set(names)) : remote.remotes.map(item => item.name);
    body.append(row(t('changes.gitTab.row.remote'), lines(shownNames.map(name => {
      const urls = remote.remotes.find(item => item.name === name)?.fetchUrls ?? [];
      return urls.length ? `${name} · ${urls.join(', ')}` : name;
    }))));
  }
  const upstream = remote.upstream;
  body.append(row(t('changes.gitTab.row.upstream'), upstream ? (upstream.exists ? upstream.ref : `${upstream.ref} · ${gitText('git.remote.upstreamMissing')}`)
    : detached ? unknown : t('changes.gitTab.noUpstream')));
  if (remote.remotes.length) body.append(row(gitText('git.remote.row.push'), pushValue(remote)));
  const unpushed = remote.unpushed ?? remote.ahead ?? 0;
  body.append(row(t('changes.gitTab.row.sync'), upstream
    ? gitText('git.remote.sync', { ahead: remote.ahead ?? 0, behind: remote.behind ?? 0, unpushed })
    : detached ? unknown : gitText('git.remote.syncNoUpstream', { unpushed })));
  if (remote.remotes.length) body.append(row(gitText('git.remote.row.fetch'), fetchValue(remote)));

  // Keep blocked buttons visible but disabled with the reason in title. gate resyncs running and input restrictions.
  const behind = remote.behind ?? 0;
  const newBranch = !upstream || Boolean(remote.push && !remote.push.exists);
  const pushTarget = remote.push && remote.push.remote && remote.push.source !== 'none' ? `${remote.push.remote}/${remote.push.branch}` : '';
  const fetchButton = button(gitText('git.remote.btn.fetch'));
  const pullButton = button(gitText('git.remote.btn.pull', { n: behind }));
  const pushButton = button(gitText(newBranch && unpushed === 0 ? 'git.remote.btn.pushNew' : 'git.remote.btn.push', { n: unpushed }));
  const pullOff = detached ? gitText('git.remote.title.pullDetached') : behind === 0 ? gitText('git.remote.title.pullNone') : '';
  const pushOff = unpushed === 0 && !newBranch ? gitText('git.remote.title.pushNone') : '';
  const note = node('p', 'changes-help', '');
  note.hidden = true;
  const guard = (off: string, normal: string) => !inputOpen() ? inputBlockReason() : working ? gitText('git.remote.busy') : off || normal;
  const apply = () => {
    const locked = !inputOpen() || working;
    fetchButton.disabled = locked;
    fetchButton.title = guard('', gitText('git.remote.title.fetch'));
    pullButton.disabled = locked || Boolean(pullOff);
    pullButton.title = guard(pullOff, upstream ? gitText('git.remote.title.pull', { upstream: upstream.ref }) : '');
    pushButton.disabled = locked || Boolean(pushOff);
    pushButton.title = guard(pushOff, pushTarget ? gitText('git.remote.title.push', { target: pushTarget }) : gitText('git.remote.title.pushPick'));
  };
  gate = apply;
  showNote = text => { note.textContent = text; note.hidden = !text; };
  apply();
  onInputOpenChangeFor(outer, apply);
  const repaint = () => { if (statusVisible(folder)) openGit(folder, refresh, 'status'); };
  fetchButton.addEventListener('click', () => { void perform(folder, fetchButton, 'fetch', () => fetchTask(folder), repaint); });
  pullButton.addEventListener('click', () => { void perform(folder, pullButton, 'pull', () => pullTask(folder), repaint); });
  pushButton.addEventListener('click', () => { void confirmAndPush(folder, pushButton, repaint); });
  if (remote.remotes.length) actions.append(fetchButton);
  if (upstream) actions.append(pullButton);
  if (!detached && remote.remotes.length) actions.append(pushButton);
  outer.append(actions, note);
  const pending = notices.get(trim(folder));
  if (pending) { notices.delete(trim(folder)); outer.append(noticeBox(folder, pending)); }
  return outer;
}

/** For each remote show name, all fetch and push URLs and why it was chosen if it is the push target. */
function remotesBody(folder: string, list: ChangesList, remote: GitRemoteStatus | undefined): HTMLElement {
  const body = node('div', 'git-cards');
  if (!remote) {
    if (!list.remotes?.length) { body.append(node('p', 'changes-help', t('changes.gitTab.remotes.empty'))); return body; }
    for (const name of list.remotes) body.append(card('cloud', name).root);
    return body;
  }
  if (!remote.remotes.length) { body.append(node('p', 'changes-help', `${t('changes.gitTab.remotes.empty')} ${gitText('git.remote.addHint')}`)); return body; }
  const unknown = t('changes.gitTab.unknown');
  for (const item of remote.remotes) {
    const { root } = card('cloud', item.name);
    root.append(kv(gitText('git.remote.fetchUrls'), item.fetchUrls.length ? urlList(item.fetchUrls, folder, item.name) : unknown));
    root.append(kv(gitText('git.remote.pushUrls'), item.pushUrls.length ? urlList(item.pushUrls, folder, item.name) : unknown));
    const push = remote.push;
    if (push && push.remote === item.name && push.source !== 'none') {
      const target = `${push.remote}/${push.branch}`;
      const value = node('div', 'git-kv-stack');
      const first = node('div', 'git-url-text', target);
      first.title = target;
      value.append(first);
      if (sourceText(push)) value.append(node('div', 'git-kv-note', sourceText(push)));
      root.append(kv(gitText('git.remote.row.push'), value));
    }
    body.append(root);
  }
  return body;
}

// Remote and worktree card components

/** Card with only an icon and name header. Add badges or other elements to the returned head. */
function card(iconName: string, title: string): { root: HTMLElement; head: HTMLElement } {
  const root = node('div', 'git-card');
  const head = node('div', 'git-card-head');
  head.insertAdjacentHTML('afterbegin', icon(iconName, 16));
  const name = node('span', 'git-card-title', title);
  name.title = title;
  head.append(name);
  root.append(head);
  return { root, head };
}

/** Vertical key-value pair with the value below a small label. */
function kv(label: string, value: string | HTMLElement): HTMLElement {
  const line = node('div', 'git-kv');
  line.append(node('span', 'git-kv-label', label));
  const holder = node('div', 'git-kv-value');
  if (typeof value === 'string') holder.textContent = value; else holder.append(value);
  line.append(holder);
  return line;
}

/** Address list with one truncated line per URL, full title and copy button. */
function urlList(urls: string[], folder: string, remoteName: string): HTMLElement {
  const box = node('div', 'git-kv-stack');
  for (const url of urls) {
    const line = node('div', 'git-url');
    remoteLines.set(line, { folder, url, remoteName });
    const text = node('span', 'git-url-text', url);
    text.title = url;
    const copy = node('button', 'git-icon-btn') as HTMLButtonElement;
    copy.type = 'button';
    copy.innerHTML = icon('copy', 14);
    copy.title = gitText('git.card.copy');
    copy.setAttribute('aria-label', gitText('git.card.copy'));
    copy.addEventListener('click', () => {
      void window.lair.copyText(url).then(() => toast(gitText('git.card.copied'), 2000), reason => toast(gitText('git.card.copyFail', { reason: messageOf(reason) }), 3500));
    });
    line.append(text, copy);
    box.append(line);
  }
  return box;
}

// Remote actions (fetch, pull and push)

/** Busy indicator for one action at a time. gate resyncs visible status buttons and showNote displays progress. */
let working = false;
let gate: (() => void) | null = null;
let showNote: ((text: string) => void) | null = null;
/** Updater keeping fixed sync buttons in step with busy state. Discard with the buttons. */
const barGates = elementHooks();
function gateAll() {
  gate?.();
  barGates.run();
}

/** open expands Git output so overwrite refusals immediately show the affected files. */
type Notice = { text: string; output: string; terminal?: string; changes?: boolean; open?: boolean };
type Outcome = { notice?: Notice; done?: string };
/** Show failure guidance once per folder on status redraw. */
const notices = new Map<string, Notice>();

const statusVisible = (folder: string) => Boolean(shown && trim(shown.folder) === trim(folder) && shown.sub === 'status' && toolPanelCurrent(shown.ticket));

/** Select formal UI wording by failure code without using backend sentences. */
function failureText(op: 'fetch' | 'pull' | 'push', code: GitFailureCode): string {
  const lead = gitText(op === 'push' ? 'git.remote.fail.push' : 'git.remote.fail.fetch');
  switch (code) {
    case 'auth': return `${lead} ${gitText('git.remote.tail.auth')}`;
    case 'host-key': return `${lead} ${gitText('git.remote.tail.hostKey')}`;
    case 'network': return `${lead} ${gitText('git.remote.tail.network')}`;
    case 'timeout': return `${lead} ${gitText('git.remote.tail.timeout')}`;
    case 'dirty': return gitText('git.remote.fail.dirty');
    case 'diverged': return gitText('git.remote.fail.diverged');
    case 'target-changed': return gitText(op === 'push' ? 'git.remote.fail.targetPush' : 'git.remote.fail.targetPull');
    case 'overwrite-untracked': return gitText('git.remote.fail.overwrite');
    case 'conflict': return gitText('git.remote.fail.conflict');
    case 'detached': return gitText('git.remote.fail.detached');
    case 'no-upstream': return gitText('git.remote.fail.noUpstream');
    case 'rejected-non-ff': return gitText('git.remote.fail.rejected');
    default: return op === 'pull' ? gitText('git.remote.fail.pullOther') : `${lead} ${gitText('git.remote.tail.other')}`;
  }
}

function noticeOf(op: 'fetch' | 'pull' | 'push', failure: { code: GitFailureCode; output: string }): Notice {
  const terminal = failure.code === 'auth' || failure.code === 'host-key' ? (op === 'push' ? 'git push' : 'git fetch') : failure.code === 'diverged' ? 'git pull' : undefined;
  return { text: failureText(op, failure.code), output: failure.output, ...(terminal ? { terminal } : {}), ...(failure.code === 'dirty' ? { changes: true } : {}), ...(failure.code === 'overwrite-untracked' ? { open: true } : {}) };
}

const plain = (text: string): Notice => ({ text, output: '' });

/** Failure message with collapsible Git output and actions for terminal and changes. */
function noticeBox(folder: string, notice: Notice): HTMLElement {
  const box = node('div', '');
  box.append(node('p', 'lair-inline-error', notice.text));
  const output = notice.output.split('\n').slice(-40).join('\n').trim();
  if (output) {
    const details = node('details', 'pr-details') as HTMLDetailsElement;
    details.open = notice.open === true;
    details.append(node('summary', '', gitText('git.remote.output')), node('pre', 'changes-commit-output', output));
    box.append(details);
  }
  const actions = node('div', 'git-actions');
  if (notice.terminal) {
    const command = notice.terminal;
    const terminal = button(gitText('git.remote.terminal'));
    terminal.title = t('changes.terminal.title', { command });
    terminal.addEventListener('click', () => { openShellTerminal(focusedPane(), { cwd: folder, command }); });
    actions.append(terminal);
  }
  if (notice.changes) {
    const view = button(t('changes.gitTab.viewChanges'));
    view.addEventListener('click', () => openGit(folder, view, 'changes'));
    actions.append(view);
  }
  if (actions.childElementCount) box.append(actions);
  return box;
}

/** On failure return to status with guidance. On success show a toast, then call after to reload or perform another follow-up action. */
function conclude(folder: string, opener: HTMLElement, outcome: Outcome, after?: () => void) {
  if (outcome.notice) {
    notices.set(trim(folder), outcome.notice);
    openGit(folder, opener, 'status');
    return;
  }
  if (outcome.done) toast(outcome.done);
  after?.();
}

/** Run one remote action with a busy indicator. Convert thrown errors to guidance too. */
async function perform(folder: string, opener: HTMLElement, op: 'fetch' | 'pull' | 'push', task: () => Promise<Outcome>, after?: () => void) {
  if (working) return;
  if (!inputOpen()) { toast(inputBlockReason()); return; }
  working = true;
  gateAll();
  showNote?.(gitText(`git.remote.running.${op}` as const));
  let outcome: Outcome;
  try {
    outcome = await task();
  } catch (reason) {
    outcome = { notice: plain(gitText('git.remote.error', { reason: messageOf(reason) })) };
  } finally {
    working = false;
    gateAll();
    showNote?.('');
  }
  forgetRemoteRead(folder);
  conclude(folder, opener, outcome, after);
  refreshHeaderSync();
  refreshSidebarHistory();
}

async function fetchTask(folder: string): Promise<Outcome> {
  const result = await window.lair.changes({ kind: 'fetch', folder });
  if (result.gitFailure) return { notice: noticeOf('fetch', result.gitFailure) };
  return { done: gitText('git.remote.fetch.done') };
}

const MAX_LIST = 10;

/** Confirmation lists up to ten commits with short hashes and titles plus the remaining count. */
function commitList(commits: HistoryCommit[], total: number): HTMLElement {
  const box = node('div', '');
  for (const commit of commits.slice(0, MAX_LIST)) box.append(nameRow(`${commit.short} ${commit.subject}`));
  if (total > MAX_LIST) box.append(nameRow(gitText('git.remote.more', { n: total - MAX_LIST })));
  return box;
}

/** Get incoming and outgoing commit hash sets and the tracking ref hash from the first relevant history page. */
async function relatedHistory(folder: string) {
  return (await window.lair.changes({ kind: 'list-history', folder, skip: 0, scope: 'related' })).history;
}

async function pullTask(folder: string): Promise<Outcome> {
  const fetched = await window.lair.changes({ kind: 'fetch', folder });
  if (fetched.gitFailure) return { notice: noticeOf('fetch', fetched.gitFailure) };
  const remote = (await readRemoteShared(folder, { fresh: true })).remote;
  if (!remote || remote.git !== 'ok' || !remote.head) return { notice: plain(gitText('git.remote.pull.noTarget')) };
  if (remote.branch === undefined) return { notice: noticeOf('pull', { code: 'detached', output: '' }) };
  const upstream = remote.upstream;
  if (!upstream) return { notice: noticeOf('pull', { code: 'no-upstream', output: '' }) };
  const behind = remote.behind ?? 0;
  if ((remote.ahead ?? 0) > 0 && behind > 0) return { notice: noticeOf('pull', { code: 'diverged', output: '' }) };
  if (behind === 0) return { done: gitText('git.remote.pull.none') };
  const history = await relatedHistory(folder);
  const target = upstream.oid ?? history?.tips?.find(tip => tip.name === upstream.ref)?.oid;
  if (!target) return { notice: plain(gitText('git.remote.pull.noTarget')) };
  const incoming = new Set(history?.marks?.incoming ?? []);
  const commits = (history?.commits ?? []).filter(commit => incoming.has(commit.oid));
  const confirmed = await confirmDialog({
    title: gitText('git.remote.pull.question', { upstream: upstream.ref, n: behind, branch: remote.branch }),
    body: gitText('git.remote.pull.note'),
    confirmLabel: gitText('git.remote.pull.confirm'),
    content: commitList(commits, behind),
  });
  if (!confirmed) return {};
  const result = await window.lair.changes({ kind: 'pull', folder, expect: { head: remote.head, upstream: target } });
  if (result.gitFailure) return { notice: noticeOf('pull', result.gitFailure) };
  if (!result.pulled) return { notice: noticeOf('pull', { code: 'other', output: '' }) };
  return { done: result.pulled.count > 0 ? gitText('git.remote.pull.done', { n: result.pulled.count }) : gitText('git.remote.pull.none') };
}

async function pushTask(folder: string): Promise<Outcome> {
  const remote = (await readRemoteShared(folder, { fresh: true })).remote;
  if (!remote || remote.git !== 'ok' || !remote.head || remote.branch === undefined || !remote.remotes.length) return { notice: plain(gitText('git.remote.push.unavailable')) };
  const branch = remote.branch;
  const head = remote.head;
  const decided = remote.push && remote.push.remote && remote.push.source !== 'none' ? remote.push : undefined;
  // With multiple remotes and no resolved push target, select a remote in the dialog only for this push.
  let pick: HTMLSelectElement | null = null;
  const urlsOf = (name: string) => remote.remotes.find(item => item.name === name)?.pushUrls ?? [];
  let remoteName = decided?.remote ?? remote.remotes[0].name;
  const urlHolder = node('span', 'lair-wt-value');
  const showUrls = (urls: string[]) => urlHolder.replaceChildren(lines(urls));
  showUrls(decided ? decided.urls : urlsOf(remoteName));
  let shownUrls = decided ? decided.urls : urlsOf(remoteName);
  const content = node('div', '');
  if (!decided) {
    pick = node('select', 'history-parent-select') as HTMLSelectElement;
    pick.setAttribute('aria-label', gitText('git.remote.push.row.remote'));
    for (const item of remote.remotes) pick.append(new Option(item.name, item.name));
    pick.value = remoteName;
    pick.addEventListener('change', () => { remoteName = pick!.value; shownUrls = urlsOf(remoteName); showUrls(shownUrls); });
    content.append(row(gitText('git.remote.push.row.remote'), pick));
  }
  const urlRow = node('div', 'lair-wt-row');
  urlRow.append(node('span', 'lair-wt-label', gitText('git.remote.push.row.urls')), urlHolder);
  content.append(urlRow);
  const branchText = decided && !decided.exists ? `${branch} · ${gitText('git.remote.newBranch')}` : branch;
  content.append(row(gitText('git.remote.push.row.branch'), branchText));
  const total = remote.unpushed ?? remote.ahead ?? 0;
  content.append(row(gitText('git.remote.push.row.commits'), gitText('git.remote.push.commits', { n: total })));
  let commits: HistoryCommit[] = [];
  try {
    const history = await relatedHistory(folder);
    const outgoing = new Set(history?.marks?.unpushed ?? []);
    commits = (history?.commits ?? []).filter(commit => outgoing.has(commit.oid));
  } catch {
    // Confirm using counts alone if the list cannot be read.
  }
  if (commits.length) content.append(commitList(commits, total));
  const confirmed = await confirmDialog({
    title: gitText('git.remote.push.question', { branch, remote: decided?.remote ?? remoteName }),
    body: decided ? sourceText(decided) : '',
    confirmLabel: gitText('git.remote.push.confirm'),
    content,
  });
  if (!confirmed) return {};
  const target = { remote: decided?.remote ?? remoteName, branch: decided?.branch ?? branch, oid: head, urls: shownUrls };
  const result = await window.lair.changes({ kind: 'push', folder, target });
  if (result.gitFailure) return { notice: noticeOf('push', result.gitFailure) };
  if (result.failed) return { notice: { text: wireLocal(result.failed.reasonI18n, result.failed.reason), output: result.failed.output, ...(result.failed.terminalCommand ? { terminal: result.failed.terminalCommand } : {}) } };
  if (!result.pushed) return { notice: noticeOf('push', { code: 'other', output: '' }) };
  return { done: gitText('git.remote.push.done', { detail: `${result.pushed.remote}/${result.pushed.branch}` }) };
}

/**
 * Handle push from confirmation through completion. On success show a toast and then call after. On failure return to status with guidance.
 * Used by the push button in the Changes commit area.
 */
export async function confirmAndPush(folder: string, opener: HTMLElement, after?: () => void): Promise<void> {
  await perform(folder, opener, 'push', () => pushTask(folder), after);
}

/** Project worktrees. Rows open the existing worktree window and trailing buttons change only the Git location. */
function worktreesBody(folder: string): HTMLElement {
  const body = node('div', 'git-cards');
  const project = gitProject(folder);
  const records = project ? projectWorktrees(project) : [];
  if (!records.length) { body.append(node('p', 'changes-help', t('changes.gitTab.worktrees.empty'))); return body; }
  for (const record of records) {
    const linked = record.sessions[0];
    const alive = linked ? app.snapshot?.sessions.find(item => item.id === linked.id) : undefined;
    const here = trim(record.dir) === trim(folder);
    const { root, head } = card('tree-structure', record.kind === 'copy' ? basename(trim(record.dir)) : record.branch);
    if (record.stage === 'removed') root.classList.add('removed');
    root.title = [record.dir, record.error].filter(Boolean).join('\n');
    if (here) head.append(node('span', 'git-badge', gitText('git.wt.viewing')));
    root.append(kv(gitText('git.wt.row.chat'), alive?.title || linked?.title || gitText('git.wt.noChat')));
    root.append(kv(gitText('git.wt.row.state'), listStateLabel(record)));
    root.append(kv(gitText('git.wt.row.lastUsed'), formatRelativeTime(record.lastUsedAt)));
    const actions = node('div', 'git-card-actions');
    const details = button(gitText('git.wt.details'), 'lair-handoff-open pr-small');
    details.title = gitText('git.wt.detailsTitle');
    details.addEventListener('click', () => openWorktreeWindow(record.id, details, null));
    actions.append(details);
    if (alive) {
      const chat = button(gitText('git.wt.openChat'), 'lair-handoff-open pr-small');
      chat.title = alive.title;
      chat.addEventListener('click', () => revealSession(alive.id));
      actions.append(chat);
    }
    if (usable(record) && !here) {
      const view = button(t('changes.gitTab.worktrees.view'), 'lair-handoff-open pr-small');
      view.title = t('changes.gitTab.worktrees.viewTitle');
      view.addEventListener('click', () => openGit(record.dir, view, 'worktrees'));
      actions.append(view);
    }
    root.append(actions);
    body.append(root);
  }
  return body;
}

/** Branch row with branch or cloud icon, truncated name and right-side details. Mark the current branch with a leading solid dot and bold name. */
function branchRow(name: string, options: { remote?: boolean; current?: boolean; meta: Array<string | HTMLElement>; folder: string; currentName: string }): HTMLElement {
  const line = node('div', `git-branch-row${options.current ? ' current' : ''}`);
  branchRows.set(line, { folder: options.folder, name, current: Boolean(options.current), remote: Boolean(options.remote), currentName: options.currentName });
  if (options.current) line.append(node('span', 'git-dot'));
  line.insertAdjacentHTML('beforeend', icon(options.remote ? 'cloud' : 'git-branch', 14));
  const label = node('span', 'git-branch-name', name);
  label.title = name;
  line.append(label);
  if (options.meta.length) {
    const meta = node('span', 'git-branch-meta');
    meta.append(...options.meta);
    line.append(meta);
  }
  return line;
}

/** List local and remote branches under separate headings. Open switching from the fixed branch button. */
function branchesBody(top: HTMLElement, folder: string, list: ChangesList, data: OtherData) {
  const { remote, remoteError } = data;
  const body = node('div', 'git-status git-branches');
  // Current branch name for merge request drafts. Leave empty if unknown so the menu can use a generic current branch label.
  const currentName = list.branch ?? remote?.branch ?? '';
  top.append(body);
  // Add a count pill to the right of the heading.
  // Omit the pill if the list could not be read to avoid displaying a false zero.
  const sectionTitle = (key: 'git.branch.local' | 'git.branch.remote', count: number | undefined) => {
    const title = node('p', 'git-sec-title', gitText(key));
    if (count !== undefined) title.append(node('span', 'git-cnt', String(count)));
    body.append(title);
  };
  {
    const branches = data.branches ?? [];
    sectionTitle('git.branch.local', data.branchesError || !data.branches ? undefined : branches.length);
    if (data.branchesError) body.append(node('p', 'lair-inline-error', t('changes.gitTab.branches.readFail', { reason: data.branchesError })));
    else if (!branches.length) body.append(node('p', 'changes-help', t('changes.gitTab.branches.empty')));
    for (const item of branches) {
      const current = Boolean(item.current) || item.name === list.branch;
      const meta: Array<string | HTMLElement> = [];
      if (current) meta.push(t('changes.gitTab.branches.current'));
      else if (item.usedBy) {
        const used = node('span', 'git-branch-used');
        used.innerHTML = icon('tree-structure', 14);
        used.title = gitText('git.branch.usedByTitle', { dir: item.usedBy });
        meta.push(used);
      }
      if (item.time) {
        const time = node('span', '', formatRelativeTime(item.time));
        time.title = new Date(item.time).toLocaleString();
        meta.push(time);
      }
      body.append(branchRow(item.name, { current, meta, folder, currentName }));
    }
  }
  // Remote-tracking branches show name, short hash and a marker for the tracked branch.
  const remoteBranches = remote?.remoteBranches ?? [];
  sectionTitle('git.branch.remote', remoteError || !remote ? undefined : remoteBranches.length);
  if (remoteError) { body.append(node('p', 'lair-inline-error', gitText('git.remote.readFail', { reason: remoteError }))); return; }
  const tracked = remote?.upstream?.ref;
  if (!remoteBranches.length) body.append(node('p', 'changes-help', gitText('git.remote.branches.empty')));
  for (const item of remoteBranches) {
    const meta: Array<string | HTMLElement> = [];
    if (item.name === tracked) meta.push(gitText('git.remote.branches.tracking'));
    meta.push(node('span', 'git-branch-hash', item.oid.slice(0, 7)));
    body.append(branchRow(item.name, { remote: true, meta, folder, currentName }));
  }
}

// Context menus
// Keep build synchronous and light by reading only row WeakMap values and existing memory. Restrict IPC and Git calls to run.

const branchRows = new WeakMap<Element, { folder: string; name: string; current: boolean; remote: boolean; currentName: string }>();
const remoteLines = new WeakMap<Element, { folder: string; url: string; remoteName: string }>();

/** Close stale menus opened from body elements before fully redrawing the body. */
function dropStaleMenu(host: HTMLElement) {
  // Detached targets are stale too if beginToolTab cleared the body first.
  closeContextMenuIfDetached();
  closeContextMenuIn(host);
}

/** Return the input block reason with a generic fallback if empty, or undefined when allowed. */
function inputBlocked(): string | undefined {
  return inputOpen() ? undefined : inputBlockReason() || contextText('contextMenu.blocked.busy');
}

/** Branch menu offers switching for noncurrent local branches, copying the name and asking AI to merge noncurrent branches. */
export function branchMenuGroups(el: Element): MenuGroup[] | null {
  const row = branchRows.get(el);
  if (!row) return null;
  const { folder, name, current, remote, currentName } = row;
  const groups: MenuGroup[] = [];
  if (!remote && !current) {
    groups.push([{
      label: gitPanelMenuText('contextMenu.gitPanel.branch.switch'),
      disabled: inputBlocked(),
      // Use the row itself as opener each time because repeating the same opener closes the dialog. There is no preselection argument.
      run: () => openBranchWindow(folder, el as HTMLElement, () => {
        refreshHeaderSync(true);
        if (statusVisibleAny(folder)) openGit(folder, content(), shown!.sub);
      }),
    }]);
  }
  groups.push([{
    label: commonText('common.copy'),
    submenu: [{ label: sidebarMenuText('contextMenu.sidebar.copyName'), run: () => copyText(name) }],
  }]);
  if (!current) {
    const base = currentName || gitPanelMenuText('contextMenu.gitPanel.branch.currentFallback');
    groups.push([{
      label: contextText('contextMenu.ask.submenu'),
      submenu: [askItem(gitPanelMenuText('contextMenu.gitPanel.branch.askMerge'), draftTarget([folder]), () => gitPanelMenuText('contextMenu.gitPanel.draft.merge', { name, current: base }))],
    }]);
  }
  return groups;
}

/** Check whether this folder's Git body is visible on any subtab to decide whether to redraw after branch switching. */
const statusVisibleAny = (folder: string) => Boolean(shown && trim(shown.folder) === trim(folder) && toolPanelCurrent(shown.ticket));

/** Remote URL menu offers copy, fetch via the same perform and fetchTask as bar and status, and browser opening for HTTPS. */
export function remoteMenuGroups(el: Element): MenuGroup[] | null {
  const line = remoteLines.get(el);
  if (!line) return null;
  const { folder, url } = line;
  const group: MenuGroup = [];
  group.push({ label: gitText('git.card.copy'), run: () => copyText(url) });
  // Match status fetch restrictions when input is blocked or another remote operation is running.
  group.push({
    label: gitText('git.remote.btn.fetch'),
    disabled: inputBlocked() ?? (working ? gitText('git.remote.busy') : undefined),
    run: () => {
      const repaint = () => { if (statusVisibleAny(folder)) openGit(folder, content(), shown!.sub); };
      void perform(folder, el as HTMLElement, 'fetch', () => fetchTask(folder), repaint);
    },
  });
  if (url.startsWith('https://')) {
    group.push({
      label: gitPanelMenuText('contextMenu.gitPanel.remote.openBrowser'),
      run: () => { void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000)); },
    });
  }
  return [group];
}
