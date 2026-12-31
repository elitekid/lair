// Project workspaces and instruction files.
// Switch between chats and projects at the top of the sidebar. Selecting a project lists its chats in the sidebar while retaining one pane layout.
// Use the chat's stored projectId for membership, previously inferred from its working folder. Workspace refers only to sidebar selection.
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as libraryText } from '../shared/i18n/library.js';
import type { FileFavorites } from '../shared/requests/file-favorites.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { ENGINE_LABELS, type FolderStatus, type Project, type ProjectRuleItem, type Session, type SessionSummary } from '../shared/contracts.js';
import { projectGroupList, projectMatches, projectStats, projectViewLine, projectViewShape, resolveProjectView, sessionProjectId, viewClock } from './project-view.js';
import { isProjectGroupCollapsed, projectGroupSection, projectGroupsShape, projectNoGroupDropZone, wireProjectDrop, wireProjectRowDrag } from './project-groups.js';
import { projectGroupFoldKey, projectListModel } from './sidebar-list-model.js';
import { icon } from './icon-render.js';
import { keyLabel, onKeysChange } from './keybindings.js';
import { confirmDialog, showSheet, toast, type SheetRow } from './modals.js';
import { closeContextMenuIn, openContextMenuFor } from './context-menu.js';
import { t as commonText } from '../shared/i18n/common.js';
import { beginTextPanel, hasRuleDraft, openEditable, setTextRowMenu, showTextList, textPanelCurrent, type PreviewContext, type TextListPage } from './panels.js';
import { panelRow, panelRowTitle, panelState } from './panel-kit.js';
import { inputBlockReason, inputOpen, } from './view-only.js';
import { deepestProject, homeProject, insideFolder as insidePath } from './project-paths.js';
import { confirmTrust, outsideRoot } from './project-trust.js';
import { relocateLocateAria, relocateLocateText, relocateMissingText, startProjectRelocate } from './project-relocate.js';
import {
  app, metadataBlocked, refreshAll, refreshAllAndWait, scheduleRender, setBusy, switchWorkspace,
} from './state.js';
import { escapeHtml, messageOf, node } from './util.js';
import { chooseFolder } from './host-folder.js';
import { chooseKnownFolder, type KnownFolderPick } from './project-folder-picker.js';
import { confirmBroadFolder, retryOnBroadRefusal } from './broad-folder-confirm.js';

/** Remove the old list scope key once now that state.ts remembers the workspace. */
const OLD_SCOPE_KEY = 'lair-next.sidebar.project';
try { localStorage.removeItem(OLD_SCOPE_KEY); } catch { /* Optional cleanup. */ }
/** Build the branch indicator with icon() on every render to reflect the icon pack. */
export const branchSvg = (): string => icon('git-branch', 12, 'ic-branch');

let barKey = '';
/**
 * Last selected project to show when returning to the Projects tab.
 * Switching to Chats clears app.workspace but retains this value. Show the list if the project was unregistered.
 */
let lastProject = app.workspace;
/** Whether clicking Projects opened the sidebar project list. Close it on workspace changes. */
let listOpen = false;
let seenWorkspace = app.workspace;

const separator = () => window.lair.hostPlatform === 'win32' ? '\\' : '/';
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;

/** Whether path equals folder or lies inside it. */
export function insideFolder(path: string, folder: string): boolean { return insidePath(path, folder); }

/** Choose the deepest project containing or equal to the folder. */
export function projectOf(path: string, projects: Project[] = app.snapshot?.projects ?? []): Project | undefined {
  return deepestProject(path, projects);
}

/**
 * Check folder usability for new or moved chats. Accept folders inside the app working folder or registered projects directly.
 * Otherwise ask to trust and register the project. Return true once usable.
 */
export async function trustFolder(path: string, opts: { history?: boolean } = {}): Promise<boolean> {
  const { history = true } = opts;
  if (!outsideRoot(path) || projectOf(path) || (history && app.snapshot?.folderRoot?.history?.some(root => insideFolder(path, root)))) return true;
  // Keep the current sidebar view when starting or moving a chat.
  return Boolean(await register(path, { keepView: true }));
}

/** Undo notification duration, matching undo for chat deletion. */
const UNDO_TOAST_MS = 10_000;

/**
 * Move the chat working folder via the OS picker. Preserve history and engine session
 * and use the new folder from the next request. With sourceRoot, resume a worktree chat at that path without a picker or undo.
 * The backend updates membership when moving into another registered project. Confirm once if membership changes.
 */
export async function relocateSessionFolder(sessionId: string, opts: { sourceRoot?: string; noFolder?: true } = {}) {
  const { sourceRoot, noFolder } = opts;
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  if (app.backendUnavailable || app.relocating) return;
  setBusy('relocating', true); scheduleRender();
  try {
    // For worktree chats returning to the original folder, skip the picker and use the tracked source root. The backend still checks source permissions.
    // Switching to no folder skips the picker and sends a noFolder target.
    const picked = noFolder ? '' : sourceRoot ?? await chooseFolder('relocate', composerText('composer.move.chooseFolder'));
    if (picked === null) return;
    const path = picked;
    // Outside the app working folder and registered projects, ask first whether to trust and register.
    // Ask even under a previously used new-folder location because the move backend (session-relocation.ts) excludes that history.
    if (!noFolder && (!path || (!sourceRoot && !await trustFolder(path, { history: false })))) return;
    const projectIdBefore = app.snapshot?.sessions.find(item => item.id === sessionId)?.projectId ?? null;
    const target = noFolder ? undefined : deepestProject(path, app.snapshot?.projects ?? []);
    if (target && target.id !== projectIdBefore && !await confirmDialog({ title: composerText('composer.move.projectChangeTitle'), body: composerText('composer.move.projectChangeBody', { name: target.name }), confirmLabel: composerText('composer.move.projectChangeConfirm') })) return;
    // Use the chat's latest move in the returned Snapshot for undo. Show the button only if the old path matches the pre-request path. Skip comparing to because it is resolved.
    const pathBefore = app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath;
    const result = await window.lair.request({ kind: 'relocate-session', sessionId, ...(noFolder ? { noFolder: true as const } : { projectPath: path }) });
    if (sourceRoot) { toast(composerText('composer.move.done', { path }), 5000); return; }
    const record = result.session?.id === sessionId ? result.session.relocations?.at(-1) : undefined;
    // Another system's path cannot be moved back to, so that move gets no undo.
    const last = record && pathBefore !== undefined && record.from === pathBefore && record.from.startsWith('/') === record.to.startsWith('/') ? record : null;
    toast(noFolder ? composerText('composer.move.movedToNone') : composerText('composer.move.movedTo', { path }), UNDO_TOAST_MS, undefined,
      last ? { label: composerText('composer.move.undo'), run: () => { void undoRelocate(sessionId, last, projectIdBefore); } } : undefined);
  } catch (reason) { toast(composerText('composer.move.failed', { reason: messageOf(reason) }), 7000); }
  finally { setBusy('relocating', false); await refreshAllAndWait(); scheduleRender(); }
}

/** Reverse the latest move to restore folder and membership. The runtime verifies the record is still the most recent move. */
async function undoRelocate(sessionId: string, last: { id: string; from: string }, projectIdBefore: string | null) {
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  if (app.backendUnavailable || app.relocating) return;
  setBusy('relocating', true); scheduleRender();
  try {
    await window.lair.request({ kind: 'relocate-session', sessionId, projectPath: last.from, undoOf: last.id, projectId: projectIdBefore });
    toast(composerText('composer.move.undone'), 3000);
  } catch (reason) { toast(composerText('composer.move.undoFailed', { reason: messageOf(reason) }), 7000); }
  finally { setBusy('relocating', false); await refreshAllAndWait(); scheduleRender(); }
}

/**
 * Check the current destination of a new chat pane opened from a folder. Return a reason if unavailable or an empty string on success.
 * Block missing folders, changed resolved folders and paths outside trusted scope.
 */
export function folderDestProblem(dest: { folderId: string; path: string }): string {
  const snapshot = app.snapshot;
  const folder = snapshot?.folders.find(item => item.id === dest.folderId);
  if (!snapshot || !folder) return sidebarText('sidebar.projects.dest.notListed');
  if (folder.path !== dest.path) return sidebarText('sidebar.projects.dest.pathChanged', { name: folder.name });
  const project = projectOf(dest.path);
  if (project && folderMissing(project.path)) return sidebarText('sidebar.projects.dest.missing', { name: project.name });
  if (!project && (!snapshot.workspace.path || outsideRoot(dest.path))) {
    return sidebarText('sidebar.projects.dest.untrusted', { name: folder.name });
  }
  return '';
}

/** Project for the visible workspace, absent in the chats workspace. */
export function scopeProject(): Project | undefined {
  return app.workspace ? app.snapshot?.projects.find(project => project.id === app.workspace) : undefined;
}

/**
 * Check membership in the selected project using only stored projectId. The Chats tab includes all chats
 * and skips this function. Search ignores scope and leaves filtering to the caller.
 */
export function inScope(summary: SessionSummary): boolean {
  const scope = scopeProject();
  return !scope || homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees)?.id === scope.id;
}

/** Scope and membership key for list comparison. */
export function scopeShape(): unknown {
  return [app.workspace, listOpen, (app.snapshot?.projects ?? []).map(project => [project.id, project.name, project.path, (project.folders ?? []).map(folder => folder.path)]), app.snapshot?.folderStatus ?? {}];
}

function statusOf(path: string): FolderStatus | undefined { return app.snapshot?.folderStatus?.[path]; }
/** Regular chats use an app-created or pending chat folder without project membership. Exclude project or folder moves, failed creation, unchanged working folders, temporary chats, terminals and worktrees. */
export function generalChat(session: Session | null | undefined): boolean {
  const folder = session?.chatFolder;
  if (!session || !folder || folder.fallback !== undefined || session.temporary || session.terminal || session.worktreeId || session.isolation) return false;
  const inPlace = folder.made ? folder.path === session.projectPath : session.projectPath === folder.root;
  return inPlace && !homeProject(session, app.snapshot?.projects ?? [], app.snapshot?.worktrees);
}
/** True for regular chats with known non-Git folder status. Unknown returns false. Read only the snapshot without requests. */
export function generalChatNoGit(session: Session | null | undefined): boolean {
  if (!generalChat(session)) return false;
  const status = statusOf(session!.projectPath);
  return Boolean(status && !status.missing && !status.branch && !status.commit);
}
/** Whether the registered folder was moved or deleted. Show a missing folder message in place of the project tree. */
export function folderMissing(path: string): boolean { return Boolean(statusOf(path)?.missing); }
function branchText(status?: FolderStatus): string { return status?.branch ?? (status?.commit ? `@${status.commit}` : ''); }
function branchTitle(status?: FolderStatus): string {
  if (status?.branch) return sidebarText('sidebar.projects.branch', { branch: status.branch, worktree: Boolean(status.worktree) });
  if (status?.commit) return sidebarText('sidebar.projects.detached', { commit: status.commit, worktree: Boolean(status.worktree) });
  return '';
}

/** Folder and branch for the list row tooltip. */
export function folderTitle(path: string): string {
  const status = statusOf(path);
  return [path, status?.missing ? sidebarText('sidebar.projects.folderMissing') : branchTitle(status)].filter(Boolean).join(' · ');
}

/** Header folder name. Show roots verbatim (/ or a Windows drive root) because they have no name. */
function whereName(path: string): string {
  const drive = /^([A-Za-z]:)[\\/]*$/.exec(path);
  return drive ? `${drive[1]}\\` : baseName(path);
}

/**
 * Append an extra folders line to the chat header folder tooltip. Regular, worktree and chat folder headers
 * share the final call site in panes.ts. Use the chat project's existing folders and return unchanged if there are no extras.
 * For worktree chats also warn that extra folders are not isolated.
 */
export function withFoldersTip<T extends { title: string }>(where: T | null, session: Session | null, path: string): T | null {
  if (!where) return null;
  const projects = app.snapshot?.projects ?? [];
  const project = session ? homeProject(session, projects, app.snapshot?.worktrees) : projectOf(path, projects);
  const folders = project?.folders;
  if (!folders?.length) return where;
  const lines = [sidebarText('sidebar.projects.foldersTip', { list: folders.map(folder => folder.path).join(', ') }),
    ...(session?.worktreeId ? [sidebarText('sidebar.projects.foldersWorktree')] : [])];
  return { ...where, title: `${where.title}\n${lines.join('\n')}` };
}

/**
 * Pane header folder and branch. Show only the branch when the title matches the folder name. Return null if nothing remains.
 */
export function whereHtml(path: string, title: string): { html: string; title: string } | null {
  if (!path) return null;
  const status = statusOf(path);
  const name = whereName(path);
  const parts: string[] = [];
  if (name !== title) parts.push(`<span class="pane-where-name">${escapeHtml(name)}</span>`);
  if (status?.missing) parts.push(`<span class="pane-where-missing">${escapeHtml(sidebarText('sidebar.projects.missingShort'))}</span>`);
  else if (branchText(status)) parts.push(`<span class="pane-where-branch">${branchSvg()}${escapeHtml(branchText(status))}</span>`);
  if (!parts.length) return null;
  return { html: parts.join(''), title: folderTitle(path) };
}

/**
 * Switch only the sidebar selection. Preserve pane layout and the default new chat folder (switchWorkspace in state.ts).
 * Show the project view for projects and the chat list for chats.
 */
export function enterWorkspace(id: string) {
  listOpen = false;
  if (id) lastProject = id;
  switchWorkspace(id);
  seenWorkspace = app.workspace;
  barKey = '';
  scheduleRender();
}

/** Workspace order starts with chats followed by projects in sidebar order. */
function workspaceOrder(): string[] { return ['', ...(app.snapshot?.projects ?? []).map(project => project.id)]; }

/** Display the active workspace-1…workspace-9 shortcut for a position, with 9 for the last. Return empty text for unnumbered or unbound positions. */
function workspaceKey(index: number, count: number): string {
  const number = index < 8 ? index + 1 : index === count - 1 ? 9 : 0;
  return number ? keyLabel(`workspace-${number}` as 'workspace-1') : '';
}

/**
 * Switch by shortcut. Position 1 selects chats, 9 selects the last workspace and missing numbers do nothing. Next and previous
 * wrap at the ends. Close any open project list and show the destination workspace.
 */
export function stepWorkspace(to: number | 'next' | 'previous') {
  if (!app.snapshot || !app.tree) return;
  const order = workspaceOrder();
  const at = Math.max(0, order.indexOf(app.workspace));
  const index = to === 'next' ? (at + 1) % order.length : to === 'previous' ? (at - 1 + order.length) % order.length
    : to === 9 ? order.length - 1 : to - 1;
  const target = order[index];
  if (target === undefined || (target === app.workspace && !listOpen)) return false;
  enterWorkspace(target);
  return true;
}

/** Whether the sidebar shows the project list. Search results take precedence during search. */
export function projectListShowing(): boolean { return listOpen; }

/** Store heights and collapsed states of Files and Chats sections per project in view storage. */
export interface SectionPrefs { treeHeight?: number; treeCollapsed?: boolean; listCollapsed?: boolean }
const SECTIONS_KEY = 'lair-next.sidebar.sections';
let sections: Record<string, SectionPrefs> = (() => {
  try { const value = JSON.parse(localStorage.getItem(SECTIONS_KEY) || '{}'); return value && typeof value === 'object' ? value as Record<string, SectionPrefs> : {}; }
  catch { return {}; }
})();
export function sectionPrefs(projectId: string): SectionPrefs { return sections[projectId] ?? {}; }
export function saveSectionPrefs(projectId: string, prefs: SectionPrefs | null) {
  const next = { ...sections };
  if (prefs) next[projectId] = { ...next[projectId], ...prefs };
  else delete next[projectId];
  sections = next;
  try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(sections)); } catch { /* Fall back to default heights on next launch if saving fails. */ }
}

/**
 * The sidebar shows this folder tree in project view with the list closed and Files expanded. Then the right Files tab
 * shows only open files. When collapsed, show the tree in the right tab as usual.
 */
export function projectTreeShowing(folder: string): boolean {
  const project = listOpen ? undefined : scopeProject();
  return Boolean(project && project.path === folder && !sectionPrefs(project.id).treeCollapsed);
}

/**
 * Before rendering panes each time, switch to chats and remove the workspace if the viewed project vanished. Close the list after external workspace changes
 * such as switching to an open chat elsewhere or an item needing attention. Sync the new chat folder once for a restored startup workspace.
 */
export function syncProjectScope() {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  // If unregistered, return only the sidebar to Chats. Preserve panes, terminals and saved layouts.
  if (app.workspace && !scopeProject()) { switchWorkspace(''); listOpen = false; seenWorkspace = app.workspace; barKey = ''; return; }
  if (lastProject && !snapshot.projects.some(project => project.id === lastProject)) lastProject = '';
  if (seenWorkspace !== app.workspace) { seenWorkspace = app.workspace; listOpen = false; barKey = ''; }
  // Even when starting on Projects, leave the Chats default path (app.newChat.projectPath) independent of the project folder. Each pane gets its destination
  // when opened (openingDest in state.ts). Sidebar selection never changes the Chats default.
}

/**
 * Refresh folder locks and branches on return to the window.
 * Use refreshPane for the focused pane first, then other workspace chat panes. Trailing debounce schedules refreshAll once even if focus and visibilitychange coincide or a microtask intervenes.
 */
export function wireProjects() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onReturn = () => {
    if (!app.snapshot || app.backendUnavailable || app.restarting) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!app.snapshot || app.backendUnavailable || app.restarting) return;
      refreshAll();
    }, 0);
  };
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) onReturn(); });
  // Read numbered shortcuts for sidebar tabs and project rows and header and button hints at render time. Clear the sidebar bar cache and rerender on binding changes.
  const stopKeysChange = onKeysChange(() => { barKey = ''; scheduleRender(); });
  window.addEventListener('pagehide', stopKeysChange, { once: true });
}

/** Per-workspace counts of active chats and chats needing attention. */
interface WorkspaceNews { working: number; attention: number }
let newsCache: { from: ReturnType<typeof projectStats>; news: Map<string, WorkspaceNews> } | null = null;

/**
 * Count updates per workspace. The chats workspace ('') covers chats without project membership.
 * Only projectStats in project-view.ts scans chats, caching by chat and project list identity. Convert that map to update counts here.
 */
function newsByWorkspace(): Map<string, WorkspaceNews> {
  const stats = projectStats();
  if (newsCache?.from === stats) return newsCache.news;
  const news = new Map<string, WorkspaceNews>();
  for (const [id, stat] of stats) news.set(id, { working: stat.running, attention: stat.attention });
  newsCache = { from: stats, news };
  return news;
}

function sumNews(list: WorkspaceNews[]): WorkspaceNews {
  return list.reduce((total, item) => ({ working: total.working + item.working, attention: total.attention + item.attention }),
    { working: 0, attention: 0 });
}

/** Describe tab items needing attention for hover hints and accessible names. */
function newsText(news: WorkspaceNews | undefined): string {
  return news?.attention ? sidebarText('sidebar.projects.news.attention', { n: news.attention }) : '';
}

/**
 * Top sidebar Chats and Projects switch and optional project header. Style the two-way switch like .se-opt in production settings.
 * Leave identical content untouched.
 */
export function renderWorkspaceBar() {
  const bar = document.getElementById('project-bar');
  if (!bar) return;
  // Place the header in #project-head below chat search. Skip only the header if absent.
  const headSlot = document.getElementById('project-head');
  const snapshot = app.snapshot;
  const project = listOpen ? undefined : scopeProject();
  const status = project ? statusOf(project.path) : undefined;
  // Count attention items for tab hints using stored membership and unread state only. Chats includes all chats and Projects includes all assigned chats.
  // Include the selected tab and project. Clicking a tab alone never marks items read.
  const news = [...newsByWorkspace()];
  const chatsNews = sumNews(news.map(([, item]) => item));
  const projectsNews = sumNews(news.filter(([id]) => id).map(([, item]) => item));
  const inProjects = listOpen || Boolean(app.workspace);
  const key = JSON.stringify([Boolean(snapshot), listOpen, app.workspace, project ?? null, status ?? null, chatsNews.attention, projectsNews.attention]);
  if (key === barKey) return;
  barKey = key;
  // Create nav and both buttons once. Update values only to avoid removing focused buttons.
  if (!workspaceTabs || workspaceTabs.nav.parentElement !== bar) {
    const nav = node('div', 'sidebar-workspace-nav');
    nav.setAttribute('role', 'group');
    nav.setAttribute('aria-label', sidebarText('sidebar.projects.nav.aria'));
    workspaceTabs = { nav, chats: makeWorkspaceTab(() => enterWorkspace('')), projects: makeWorkspaceTab(() => openProjectsTab()) };
    nav.append(workspaceTabs.chats.button, workspaceTabs.projects.button);
    bar.replaceChildren(nav);
    if (headSlot) closeContextMenuIn(headSlot);
    headSlot?.replaceChildren();
    workspaceHead = null; workspaceHeadKey = '';
  }
  updateWorkspaceTab(workspaceTabs.chats, shellText('shell.sidebar.h2'), !inProjects, chatsNews, workspaceKey(0, 1) ? shellText('shell.sidebarTab.chatsHint', { key: workspaceKey(0, 1) }) : shellText('shell.sidebarTab.chatsHintPlain'), !snapshot);
  updateWorkspaceTab(workspaceTabs.projects, shellText('shell.sidebarTab.projects'), inProjects, projectsNews, shellText('shell.sidebarTab.projectsHint'), !snapshot);
  // Replace the header only when project or state changes so its menu cannot retain the previous project.
  const headKey = JSON.stringify([project ?? null, status ?? null]);
  if (headKey !== workspaceHeadKey || Boolean(project) !== Boolean(workspaceHead)) {
    workspaceHeadKey = headKey;
    if (workspaceHead) closeContextMenuIn(workspaceHead);
    workspaceHead?.remove();
    workspaceHead = project ? projectHead(project, status) : null;
    if (workspaceHead) headSlot?.replaceChildren(workspaceHead);
  }
}

/** One switch button and its last rendered value. Leave the DOM alone when unchanged. */
interface WorkspaceTab { button: HTMLButtonElement; label: HTMLElement; text: string; title: string; aria: string; active: boolean | null; disabled: boolean | null }
let workspaceTabs: { nav: HTMLElement; chats: WorkspaceTab; projects: WorkspaceTab } | null = null;
let workspaceHead: HTMLElement | null = null;
let workspaceHeadKey = '';

function makeWorkspaceTab(run: () => void): WorkspaceTab {
  const button = node('button', 'se-opt sidebar-workspace-tab') as HTMLButtonElement;
  button.type = 'button';
  const label = node('span', 'sidebar-workspace-label');
  button.append(label);
  // Act on current state at click time via run.
  button.addEventListener('click', run);
  return { button, label, text: '', title: '', aria: '', active: null, disabled: null };
}

function updateWorkspaceTab(tab: WorkspaceTab, label: string, active: boolean, news: WorkspaceNews, hint: string, disabled: boolean): void {
  const { button } = tab;
  if (tab.disabled !== disabled) { tab.disabled = disabled; button.disabled = disabled; }
  if (tab.active !== active) { tab.active = active; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }
  const said = newsText(news);
  const title = said ? `${hint}\n${said}` : hint;
  if (tab.title !== title) { tab.title = title; button.title = title; }
  const aria = said ? `${label}, ${said.replaceAll(' · ', ', ')}` : '';
  if (tab.aria !== aria) {
    tab.aria = aria;
    if (aria) button.setAttribute('aria-label', aria); else button.removeAttribute('aria-label');
  }
  if (tab.text !== label) { tab.text = label; tab.label.innerHTML = label; }
}

/**
 * On Projects from Chats, restore the last selected project's tree and chats. Show the list if none was selected or it was unregistered.
 * If already viewing a project, open the list as usual.
 */
function openProjectsTab() {
  if (listOpen) return;
  if (!app.workspace && lastProject && app.snapshot?.projects.some(project => project.id === lastProject)) { enterWorkspace(lastProject); return; }
  listOpen = true; barKey = ''; scheduleRender();
}

/** Commands show the project list with its view row. Do nothing if already visible. */
export function revealProjectList(): void {
  if (listOpen) return;
  listOpen = true; barKey = ''; scheduleRender();
}

export function startInProjectList(): void {
  if (listOpen) return;
  listOpen = true; barKey = ''; scheduleRender();
}

/** Project header with return to list, name, branch and menu. Always identify the current workspace. */
function projectHead(project: Project, status: FolderStatus | undefined): HTMLElement {
  const head = node('div', 'sidebar-project-head');
  head.dataset.projectId = project.id;
  const back = node('button', 'icon-btn sidebar-project-back') as HTMLButtonElement;
  back.type = 'button';
  back.title = sidebarText('sidebar.projects.back.title');
  back.setAttribute('aria-label', sidebarText('sidebar.projects.back.aria'));
  back.innerHTML = icon('caret-left', 16);
  back.addEventListener('click', () => { listOpen = true; barKey = ''; scheduleRender(); });
  const where = node('div', 'sidebar-project-where');
  where.title = `${project.path}${status?.missing ? ` · ${sidebarText('sidebar.projects.folderMissing')}` : branchTitle(status) ? ` · ${branchTitle(status)}` : ''}`;
  const extra = status?.missing ? `<span class="sidebar-project-missing">${escapeHtml(sidebarText('sidebar.projects.missingShort'))}</span>`
    : branchText(status) ? `<span class="sidebar-project-branch">${branchSvg()}${escapeHtml(branchText(status))}</span>` : '';
  where.innerHTML = `${icon('folder', undefined, 'ic-inline')}<span class="sidebar-project-name">${escapeHtml(project.name)}</span>${extra}`;
  const menu = node('button', 'icon-btn sidebar-project-menu') as HTMLButtonElement;
  menu.type = 'button';
  menu.title = sidebarText('sidebar.projects.menu.title');
  menu.setAttribute('aria-label', sidebarText('sidebar.projects.menu.aria', { name: project.name }));
  menu.innerHTML = icon('dots-three', 16);
  // Open the same shared menu as sidebar project rows via the header registration in context-menu-sidebar.ts.
  menu.addEventListener('click', () => openContextMenuFor(head, menu));
  head.append(back, where, menu);
  return head;
}

/** Read per-project chat counts from projectStats, including only projects with chats. */
function countsByProject(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [id, stat] of projectStats()) if (id && stat.count) counts.set(id, stat.count);
  return counts;
}

/**
 * Current view predicate. Without conditions active is false and everything matches. Capture one reference time per call
 * (once for rendering and once for the shape key, so a difference triggers a time-based rerender).
 */
function projectFilterMatcher(): { active: boolean; matches: (project: Project) => boolean; groupIds: Set<string> } {
  const groupIds = new Set(projectGroupList().map(group => group.id));
  const view = resolveProjectView();
  if (!view.active) return { active: false, matches: () => true, groupIds };
  const stats = projectStats();
  const clock = viewClock();
  return { active: true, matches: project => projectMatches(view.rule, project, stats.get(project.id), clock, groupIds), groupIds };
}

/** Skip rebuilding an unchanged project list. Its key covers group order and names, membership (groupId in projects), current view and matching projects. */
export function projectListShape(): string {
  const snapshot = app.snapshot;
  const filter = projectFilterMatcher();
  const matched = filter.active ? (snapshot?.projects ?? []).filter(filter.matches).map(project => project.id) : null;
  return JSON.stringify([Boolean(snapshot), app.workspace, snapshot?.projects ?? [], snapshot?.folderStatus ?? {}, [...newsByWorkspace()], [...countsByProject()],
    projectGroupsShape(), projectViewShape(), matched]);
}

/** Project subtitle shows a missing folder, updates or otherwise branch and outside-working-folder indicator. */
function projectActivity(project: Project, status: FolderStatus | undefined, news: WorkspaceNews | undefined): { text: string; tone: string; dot?: string } | null {
  if (status?.missing) return { text: sidebarText('sidebar.projects.folderMissing'), tone: 'attention', dot: 'warn' };
  const parts = [news?.attention ? sidebarText('sidebar.projects.activity.attention', { n: news.attention }) : '', news?.working ? sidebarText('sidebar.projects.activity.working', { n: news.working }) : ''].filter(Boolean);
  if (news && parts.length) {
    return { text: parts.join(' · '), tone: news.attention ? 'attention' : 'busy', dot: news.attention ? 'warn' : 'live' };
  }
  const text = [branchText(status), outsideRoot(project.path) ? sidebarText('sidebar.projects.outsideRoot') : ''].filter(Boolean).join(' · ');
  return text ? { text, tone: 'queue' } : null;
}

/** Project list row sharing chat row components (title, right slot and subtitle dot). Click to enter the project workspace. */
function projectRow(project: Project, projects: Project[], news: WorkspaceNews | undefined, count: number): HTMLElement {
  const status = statusOf(project.path);
  const activity = projectActivity(project, status, news);
  const item = node('div', `session-item project-item${project.id === app.workspace ? ' active' : ''}${activity ? '' : ' is-single-line'}`);
  item.dataset.projectId = project.id;
  const body = node('div', 'session-item-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  const label = projectLabel(project, projects);
  body.setAttribute('aria-label', sidebarText('sidebar.projects.row.aria', { label, activity: activity?.text ?? '' }));
  // Append numbered shortcuts to eligible row hints. Chats occupies index zero.
  const key = workspaceKey(projects.indexOf(project) + 1, projects.length + 1);
  body.title = key ? `${folderTitle(project.path)} (${key})` : folderTitle(project.path);
  // For missing folders replace activity with a missing folder message and Locate action. Read only snapshot status.missing without per-row I/O or requests.
  const secondary = status?.missing
    ? `<div class="session-item-row session-item-row-secondary"><span class="session-item-activity tone-attention"><span class="session-item-activity-text">${escapeHtml(relocateMissingText())} · `
      + `<button type="button" class="project-item-locate" aria-label="${escapeHtml(relocateLocateAria(project.name))}">${escapeHtml(relocateLocateText())}</button></span></span>`
      + `<span class="session-item-sdot sdot-warn" aria-hidden="true"></span></div>`
    : activity
    ? `<div class="session-item-row session-item-row-secondary"><span class="session-item-activity tone-${activity.tone}"><span class="session-item-activity-text">${escapeHtml(activity.text)}</span></span>`
      + `${activity.dot ? `<span class="session-item-sdot sdot-${activity.dot}" aria-hidden="true">${activity.dot === 'ask' ? icon('question', 12) : activity.dot === 'danger' ? icon('exclamation-mark', 12) : ''}</span>` : ''}</div>`
    : '';
  body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1">${icon(status?.missing ? 'warning' : 'folder', 13, 'project-item-icon')}`
    + `<div class="session-item-title">${escapeHtml(label)}</div></div><span class="session-item-time-cell"><span class="session-item-reltime" title="${escapeHtml(sidebarText('sidebar.projects.row.chats', { n: count }))}">${count}</span></span></div>${secondary}`;
  const locate = body.querySelector<HTMLButtonElement>('.project-item-locate');
  if (locate) {
    // Stop click and keydown here to prevent button presses opening the row. Native Enter and Space actions generate clicks.
    locate.addEventListener('click', event => { event.stopPropagation(); void startProjectRelocate(project); });
    locate.addEventListener('keydown', event => { event.stopPropagation(); });
  }
  const open = () => enterWorkspace(project.id);
  body.addEventListener('click', open);
  body.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
  item.append(body);
  // Allow dragging onto group headers or the ungrouped area.
  wireProjectRowDrag(item, project);
  return item;
}

/**
 * Project list with view row at top, registered projects and Add project at bottom.
 * Follow group strip order, then show ungrouped projects without a heading. Use a flat list when no groups exist.
 * With a view filter, show only matches and hide empty groups.
 */
export function renderProjectList(list: HTMLElement) {
  const snapshot = app.snapshot;
  if (!snapshot) { list.append(node('div', 'folder-empty sidebar-search-empty', sidebarText('sidebar.projects.list.loading'))); return; }
  const projects = snapshot.projects;
  const news = newsByWorkspace();
  const counts = countsByProject();
  const stats = projectStats();
  const groups = projectGroupList();
  const filter = projectFilterMatcher();
  const row = (project: Project) => projectRow(project, projects, news.get(project.id), counts.get(project.id) ?? 0);
  const body = node('div', 'project-list');
  body.setAttribute('role', 'list');
  if (!projects.length) {
    body.append(node('div', 'folder-empty sidebar-search-empty', sidebarText('sidebar.projects.list.empty')));
  } else if (!groups.length) {
    const shown = projects.filter(filter.matches);
    for (const project of shown) body.append(row(project));
    if (!shown.length) body.append(node('div', 'folder-empty sidebar-search-empty', sidebarText('sidebar.projectView.empty')));
  } else {
    let any = false;
    // Use the same model as projectGroupFoldRows for group strips and ungrouped projects. Filtered views omit empty groups.
    const model = projectListModel(projects, groups, filter);
    for (const { group, members, shown } of model.groups) {
      any = any || shown.length > 0;
      const attention = shown.filter(project => (stats.get(project.id)?.attention ?? 0) > 0).length;
      const { section, body: groupBody } = projectGroupSection(group, { shown: shown.length, total: members.length, attention, filtered: filter.active });
      for (const project of shown) groupBody.append(row(project));
      body.append(section);
    }
    const loose = model.loose;
    any = any || loose.length > 0;
    if (loose.length) {
      const tail = node('div', 'project-group-none');
      wireProjectDrop(tail, null);
      for (const project of loose) tail.append(row(project));
      body.append(tail);
    }
    // Provide an ungrouped drop target even when empty. Show only while dragging.
    if (!loose.length) body.append(projectNoGroupDropZone());
    if (!any) body.append(node('div', 'folder-empty sidebar-search-empty', sidebarText('sidebar.projectView.empty')));
  }
  const add = node('button', 'sidebar-project-add') as HTMLButtonElement;
  add.type = 'button';
  add.innerHTML = `${icon('plus', undefined, 'ic-inline')}<span>${escapeHtml(sidebarText('sidebar.projects.list.add'))}</span>`;
  add.addEventListener('click', () => openRegisterSheet());
  list.append(...(projects.length ? [projectViewLine()] : []), body, add);
}

/**
 * Get group collapse rows without reading or creating DOM for AI screen commands when the sidebar is hidden. Share renderProjectList's model and filters
 * so filtered views omit empty groups and count matches the header's leading number (matches or total when unfiltered).
 */
export function projectGroupFoldRows(): { key: string; label: string; collapsed: boolean; count: number }[] {
  const projects = app.snapshot?.projects ?? [];
  return projectListModel(projects, projectGroupList(), projectFilterMatcher()).groups.map(({ group, shown }) => ({
    key: projectGroupFoldKey(group.id), label: group.name, collapsed: isProjectGroupCollapsed(group.id), count: shown.length,
  }));
}

/**
 * During Projects search keep the view row above results and restrict chats to projects matching the current view.
 * Combine query and filter with AND. Return null outside Projects or without projects. The all view allows everything.
 * Include shape in the search result key for the current view, saved filters and matching projects.
 */
export function projectSearchView(): { line: () => HTMLElement; allows: (summary: SessionSummary) => boolean; shape: unknown } | null {
  const projects = app.snapshot?.projects;
  if (!listOpen || !projects?.length) return null;
  const filter = projectFilterMatcher();
  const matched = filter.active ? new Set(projects.filter(filter.matches).map(project => project.id)) : null;
  return {
    line: projectViewLine,
    allows: summary => !matched || matched.has(sessionProjectId(summary)),
    shape: [projectViewShape(), matched ? [...matched] : null],
  };
}

/** Disambiguate duplicate project names with their parent folder names. */
function projectLabel(project: Project, projects: Project[]): string {
  const same = projects.filter(other => other.name === project.name).length > 1;
  const parent = baseName(project.path.slice(0, Math.max(0, project.path.length - project.name.length - 1)));
  return same && parent ? `${project.name} (${parent})` : project.name;
}

/** Registration sheet offers folder picker, app working folder and suggested chat folders by descending chat count. Exclude missing and registered folders. */
function openRegisterSheet() {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  const registered = new Set(snapshot.projects.map(project => project.path));
  const rows: SheetRow[] = [{ label: sidebarText('sidebar.projects.register.choose'), iconName: 'folder-open', run: () => { void chooseAndRegister(); } }];
  const root = snapshot.workspace.path;
  if (root && !registered.has(root)) rows.push({ label: sidebarText('sidebar.projects.register.appRoot', { name: baseName(root) }), iconName: 'folder', run: () => { void register(root); } });
  const folders = new Map<string, { count: number; last: string }>();
  // Never suggest the neutral folder used for folderless chats as a project.
  for (const summary of snapshot.sessions.filter(item => !item.temporary && !item.noFolder)) {
    const path = summary.projectPath;
    // Omit folders already covered by a registered project. Use the picker for overlapping registrations.
    if (!path || path === root || registered.has(path) || projectOf(path, snapshot.projects) || statusOf(path)?.missing) continue;
    const seen = folders.get(path);
    folders.set(path, { count: (seen?.count ?? 0) + 1, last: !seen || summary.updatedAt > seen.last ? summary.updatedAt : seen.last });
  }
  const suggested = [...folders].sort((a, b) => b[1].count - a[1].count || b[1].last.localeCompare(a[1].last)).slice(0, 8);
  const names = suggested.map(([path]) => baseName(path));
  for (const [path, info] of suggested) {
    // Append parent folder names to distinguish duplicates.
    const name = baseName(path);
    const label = names.filter(other => other === name).length > 1 ? `${name} (${baseName(path.slice(0, -name.length - 1))})` : name;
    rows.push({ label: sidebarText('sidebar.projects.register.suggested', { label, n: info.count }), iconName: 'folder', run: () => { void register(path); } });
  }
  showSheet(sidebarText('sidebar.projects.register.title'), rows);
}

function blocked(): boolean {
  if (!metadataBlocked()) return false;
  toast(sidebarText(app.backendUnavailable ? 'sidebar.projects.blocked.offline' : 'sidebar.projects.blocked.busy'), 3500);
  return true;
}

/** Send the change and refresh state. Return true on success. */
async function change(run: () => Promise<void>, failure: string): Promise<boolean> {
  setBusy('metadataBusy', true); scheduleRender();
  try { await run(); return true; }
  catch (reason) { toast(`${failure} ${messageOf(reason)}`, 5000); return false; }
  finally { await refreshAllAndWait(); setBusy('metadataBusy', false); scheduleRender(); }
}

/**
 * Local window multi-folder picker (preload chooseFolders, outside the LairBridge contract). Return null in remote and web workspaces
 * and use the host folder browser there to select one at a time.
 */
function multiFolderPicker(): ((purpose: 'project') => Promise<string[]>) | null {
  const bridge = window.lair as unknown as { chooseFolders?: (purpose: 'project') => Promise<string[]>; remote?: { mode?: string } };
  if (bridge.remote?.mode === 'remote' || typeof bridge.chooseFolders !== 'function') return null;
  return bridge.chooseFolders.bind(bridge);
}

async function chooseAndRegister() {
  if (blocked()) return;
  const pickMany = multiFolderPicker();
  if (!pickMany) {
    let chosen: string | null = null;
    try { chosen = await chooseFolder('project', sidebarText('sidebar.projects.register.pickHeading')); }
    catch (reason) { toast(sidebarText('sidebar.projects.pickFailed', { reason: messageOf(reason) })); return; }
    if (chosen) await register(chosen);
    return;
  }
  let chosen: string[] = [];
  try { chosen = await pickMany('project'); }
  catch (reason) { toast(sidebarText('sidebar.projects.pickFailed', { reason: messageOf(reason) })); return; }
  // Follow the existing single-folder flow for one selection.
  if (chosen.length === 1) await register(chosen[0]!);
  else if (chosen.length > 1) await registerMany(chosen);
}

/** Open from the activity row folder picker button for adding multiple projects. Show only in local windows. */
export function openProjectPicker(): void {
  void chooseAndRegister();
}

/**
 * Register selected folders sequentially under the same rules as register. Confirm trust outside the working folder and skip declined folders.
 * Send requests sequentially within one change to refresh and render once. Switch scope once to the last registered project.
 */
async function registerMany(paths: string[]): Promise<void> {
  if (blocked()) return;
  const registered = new Set((app.snapshot?.projects ?? []).map(project => project.path));
  const seen = new Set<string>();
  const queue: Array<{ path: string; trust: boolean; broad: boolean }> = [];
  let existing = 0;
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (registered.has(path)) { existing++; continue; }
    // Ask about broad scope for each folder in turn. Skip declined folders.
    const scope = await confirmBroadFolder(path, { purpose: 'register' });
    if (scope === 'no' || (scope === 'yes' && blocked())) continue;
    const broad = scope === 'yes';
    const trust = broad || outsideRoot(path);
    if (!broad && trust && (!await confirmTrust(path) || blocked())) continue;
    queue.push({ path, trust, broad });
  }
  let added = 0;
  let failed = 0;
  let last: Project | undefined;
  if (queue.length) {
    const known = new Set((app.snapshot?.projects ?? []).map(project => project.id));
    await change(async () => {
      for (const item of queue) {
        try {
          const snapshot = await window.lair.request({ kind: 'add-project', path: item.path, ...(item.trust ? { trust: true } : {}), ...(item.broad ? { broad: true } : {}) });
          const fresh = snapshot.projects.find(project => !known.has(project.id));
          for (const project of snapshot.projects) known.add(project.id);
          if (fresh) { added++; last = fresh; } else existing++;
        } catch { failed++; }
      }
    }, sidebarText('sidebar.projects.register.failed'));
  }
  if (last) enterWorkspace(last.id);
  if (added || existing || failed) toast(sidebarText('sidebar.projects.register.multiDone', { added, existing, failed }), 4000);
}

/**
 * Use the host picker to link an existing physical folder to a sidebar folder. Confirm trust first outside the app working folder and registered projects.
 * Return null on cancellation or {path, trust} for the request.
 */
export async function pickExistingFolder(heading: string): Promise<{ path: string; trust?: boolean; broad?: true } | null> {
  let picked: KnownFolderPick | null = null;
  try { picked = await chooseKnownFolder('project', { heading }); }
  catch (reason) { toast(sidebarText('sidebar.projects.pickFailed', { reason: messageOf(reason) })); return null; }
  if (!picked) return null;
  // Use already trusted registered project and app working folder rows without confirmation.
  if (picked.known) return { path: picked.path };
  const chosen = picked.path;
  // Ask about broad scope first regardless of working folder location. Skip separate trust confirmation on acceptance.
  const scope = await confirmBroadFolder(chosen, { purpose: 'register' });
  if (scope === 'no') return null;
  if (scope === 'yes') return { path: chosen, trust: true, broad: true };
  if (!outsideRoot(chosen) || projectOf(chosen)) return { path: chosen };
  return await confirmTrust(chosen) ? { path: chosen, trust: true } : null;
}

/**
 * Register and switch list scope to the project. First ask to trust and register folders outside the app working folder.
 * Return the registered project.
 */
async function register(path: string, opts: { keepView?: boolean } = {}): Promise<Project | undefined> {
  if (blocked()) return undefined;
  // Check broad scope first regardless of location. Acceptance includes trust so skip the separate prompt.
  const scope = await confirmBroadFolder(path, { purpose: 'register' });
  if (scope === 'no' || (scope === 'yes' && blocked())) return undefined;
  const broad = scope === 'yes';
  const trust = broad || outsideRoot(path);
  if (!broad && trust && (!await confirmTrust(path, opts.keepView) || blocked())) return undefined;
  let added: Project | undefined;
  const before = new Set((app.snapshot?.projects ?? []).map(project => project.id));
  const done = await change(async () => {
    const send = (withBroad: boolean) => window.lair.request({ kind: 'add-project', path, ...(trust || withBroad ? { trust: true } : {}), ...(withBroad ? { broad: true } : {}) });
    const snapshot = await send(broad).catch(reason => retryOnBroadRefusal(reason, path, { purpose: 'register' }, () => send(true)));
    added = snapshot.projects.find(project => !before.has(project.id));
  }, sidebarText('sidebar.projects.register.failed'));
  if (done && added) { if (!opts.keepView) enterWorkspace(added.id); toast(sidebarText('sidebar.projects.register.done', { name: added.name }), 2500); }
  return done ? added : undefined;
}

export async function unregister(project: Project) {
  if (blocked()) return;
  // Unregistering an external project revokes trust unless it remains inside another registered project.
  const revoke = outsideRoot(project.path)
    && !(app.snapshot?.projects ?? []).some(other => other.id !== project.id && insideFolder(project.path, other.path));
  // Remove only membership. Preserve chats, organizational folders, working paths and open terminals.
  const members = (app.snapshot?.sessions ?? []).filter(summary => !summary.temporary && homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees)?.id === project.id).length;
  // Unregistering clears project pane favorites. Query their count once when opening confirmation and omit the line on failure.
  const favorites = await window.lair.request({ kind: 'file-favorites', projectId: project.id })
    .then(list => (list as unknown as FileFavorites).project?.items.length ?? 0, () => 0);
  if (blocked()) return;
  const body = [sidebarText('sidebar.projects.unregister.body', { name: project.name, members }), revoke ? sidebarText('sidebar.projects.unregister.revoke') : '', favorites ? libraryText('library.fav.projectRemove', { n: favorites }) : '', sidebarText('sidebar.projects.unregister.noRestore')].filter(Boolean).join(' ');
  if (!await confirmDialog({ title: sidebarText('sidebar.projects.unregister.title'), body, confirmLabel: sidebarText('sidebar.projects.unregister.confirm'), danger: true }) || blocked()) return;
  const done = await change(async () => { await window.lair.request({ kind: 'remove-project', projectId: project.id }); }, sidebarText('sidebar.projects.unregister.failed'));
  if (!done) return;
  // Keep panes and terminals open. For the selected project, return only the sidebar to Chats and clear section preferences.
  if (app.workspace === project.id) switchWorkspace('');
  if (lastProject === project.id) lastProject = '';
  saveSectionPrefs(project.id, null);
  listOpen = false;
  barKey = '';
  scheduleRender();
  toast(sidebarText('sidebar.projects.unregister.done', { name: project.name }), 2500);
}

// ---- Instruction files reuse the automatic memory panel list style and rules file editor. ----

const content = () => document.getElementById('file-preview-content')!;
const sizeLabel = (size: number) => size < 1024 ? sidebarText('sidebar.projects.rules.bytes', { n: size }) : `${(size / 1024).toFixed(1)}KB`;
const joinPath = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, '')}${separator()}${window.lair.hostPlatform === 'win32' ? name.replace(/\//g, '\\') : name}`;
const RULE_NOTE_KEYS = {
  'CLAUDE.local.md': 'sidebar.projects.rules.note.local',
  '.claude/CLAUDE.md': 'sidebar.projects.rules.note.dotClaude',
  'AGENTS.override.md': 'sidebar.projects.rules.note.override',
} as const;
const ruleNote = (name: ProjectRuleItem['name']): string => name in RULE_NOTE_KEYS ? sidebarText(RULE_NOTE_KEYS[name as keyof typeof RULE_NOTE_KEYS]) : '';


/** Project instruction list. Opening a file replaces only the content in the same panel. */
export async function openProjectRules(project: Project, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting) return;
  const context: PreviewContext = { sourceLabel: sidebarText('sidebar.projects.rules.source', { name: project.name }), projectId: project.id };
  const ticket = beginTextPanel(sidebarText('sidebar.projects.rules.title'), context, opener, sidebarText('sidebar.projects.rules.loading'));
  await loadProjectRules(ticket, project, context);
}

/** Fetch and render in the same panel. On failure show an error and retry in place. */
async function loadProjectRules(ticket: number, project: Project, context: PreviewContext) {
  try {
    const { files } = await window.lair.projectRules({ kind: 'list', projectId: project.id });
    if (!textPanelCurrent(ticket) || !files) return;
    showTextList(projectRulesPage(ticket, project, context, files));
  } catch (reason) {
    if (!textPanelCurrent(ticket)) return;
    const failed = panelState({ kind: 'error', title: sidebarText('sidebar.projects.rules.listFailed', { reason: messageOf(reason) }),
      action: { label: commonText('common.retry'), run: () => {
        if (!textPanelCurrent(ticket)) return;
        content().replaceChildren(node('p', 'lair-preview-notice', sidebarText('sidebar.projects.rules.loading')));
        // If removing Retry drops focus to body, Esc will stop the request.
        document.getElementById('file-panel-close')?.focus({ preventScroll: true });
        void loadProjectRules(ticket, project, context);
      } } });
    content().replaceChildren(failed);
    const active = document.activeElement;
    if (!active || active === document.body) failed.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  } finally { scheduleRender(); }
}

function projectRulesPage(ticket: number, project: Project, context: PreviewContext, initial: ProjectRuleItem[]): TextListPage {
  let files = initial;
  const page: TextListPage = {
    ticket, title: sidebarText('sidebar.projects.rules.title'), context,
    meta: { path: project.path, chip: fpText('filePreview.info.rules'), notices: [sidebarText('sidebar.projects.rules.notice')] },
    paint: () => {
      const now = app.snapshot?.projects.find(item => item.id === project.id) ?? project;
      const list = node('ul', 'lair-rules-files');
      for (const file of files) list.append(ruleRow(page, now, file));
      return [list];
    },
    // Refetch once after editing or creating because size and existence indicators may have changed.
    reload: async current => {
      const { files: next } = await window.lair.projectRules({ kind: 'list', projectId: project.id });
      if (!current()) return false;
      if (!next || JSON.stringify(next) === JSON.stringify(files)) return false;
      files = next;
      return true;
    },
  };
  return page;
}

function ruleRow(page: TextListPage, project: Project, file: ProjectRuleItem): HTMLElement {
  const note = (file.problem ? wireLocal(file.problemI18n, file.problem) : undefined) ?? (file.link ? sidebarText('sidebar.projects.rules.link', { link: file.link }) : !file.exists ? sidebarText('sidebar.projects.rules.none') : ruleNote(file.name));
  let sub: HTMLElement | undefined;
  if (note) {
    sub = node('span', 'lair-memory-desc', note);
    sub.title = note;
  }
  const path = joinPath(project.path, file.name);
  const canEdit = mayEditProject(project);
  // Treat links outside the project folder as read-only. The runtime also blocks writes.
  const linkOut = Boolean(file.link) && !insideFolder(file.link!, project.path);
  const creatable = !file.exists && !file.problem && canEdit;
  const open = () => openProjectRule(page, project, file, creatable);
  const row = panelRow({
    tag: 'li', cls: `lair-rules-file lair-memory-file lair-text-file${file.exists || creatable ? '' : ' is-static'}`, key: file.name,
    title: panelRowTitle(node('span', 'lair-rules-kind', ENGINE_LABELS[file.engine]), file.name), ...(sub ? { sub } : {}),
    ...(file.exists && file.size !== undefined ? { meta: sizeLabel(file.size) } : {}),
    ...(hasRuleDraft(path) ? { badges: [node('span', 'lair-rules-draft', sidebarText('sidebar.projects.rules.unsaved'))] } : {}),
    ...(creatable ? { primary: { icon: 'plus', label: sidebarText('sidebar.projects.rules.createAria', { name: file.name }), run: open } } : {}),
    ...(file.exists || creatable ? { onOpen: open } : {}),
    more: { label: commonText('common.moreActions') },
  });
  row.dataset.name = file.name;
  setTextRowMenu(row, {
    ...(file.exists ? { edit: { label: sidebarText('sidebar.projects.rules.edit'), run: () => openProjectRule(page, project, file, true),
      ...(linkOut ? { disabled: sidebarText('sidebar.projects.rules.linkBlocked') } : !canEdit ? { disabled: fpText('filePreview.rule.cantEdit') } : {}) } }
      : creatable ? { edit: { label: sidebarText('sidebar.projects.rules.create'), run: open } } : {}),
    path,
  });
  return row;
}

/** Whether instruction files can be edited or created here. */
function mayEditProject(project: Project): boolean {
  return true;
}

function openProjectRule(page: TextListPage, project: Project, file: ProjectRuleItem, edit = false) {
  const engine = ENGINE_LABELS[file.engine];
  void openEditable(page, file.name, file.name, { sourceLabel: sidebarText('sidebar.projects.rules.fileSource', { name: project.name, engine }), projectId: project.id }, {
    engine,
    canEdit: () => mayEditProject(project),
    back: sidebarText('sidebar.projects.rules.title'),
    read: () => window.lair.projectRules({ kind: 'read', projectId: project.id, name: file.name }).then(result => result.view!),
    write: (version, text) => window.lair.projectRules({ kind: 'write', projectId: project.id, name: file.name, version, text }).then(result => result.save!),
    // For missing files the runtime adds a creation-on-save notice. Omit it on subsequent edits after creation.
    editNotice: view => `${view.notice ? `${wireLocal(view.noticeI18n, view.notice)} ` : ''}${sidebarText('sidebar.projects.rules.editNotice', { engine })}`,
    editableLabel: sidebarText('sidebar.projects.rules.editable'),
  }, edit && mayEditProject(project), sidebarText('sidebar.projects.rules.loading'));
}
