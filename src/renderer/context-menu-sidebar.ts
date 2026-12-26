// Provide context menus for sidebar folder headers, empty space, projects and worktrees.
// context-menu-surfaces.ts handles conversation rows. Reuse existing button and overflow actions without adding new behavior.
// Keep build synchronous and cheap. Read only DOM, WeakMap and memory state. Avoid IPC, disk and await. Do expensive work only in run.
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { askItem, copyText, draftTarget, editorItem, revealItem, terminalItem } from './context-menu-actions.js';
import { equalizeMenuItem } from './command-handlers.js';
import { focusComposer } from './composer.js';
import { sidebarTreeHeadGroups } from './files-panel.js';
import { openGit } from './git-panel.js';
import { issuesAvailable, openIssuePicker } from './github-issues.js';
import { hostSupports } from './host-features.js';
import { KEYS } from './keys.js';
import { overrideSupported } from './auto-compact-settings.js';
import { openProjectAutoCompact } from './project-auto-compact.js';
import { openProjectFolders } from './project-folders.js';
import { relocateMenuBlock, relocateMenuLabel, startProjectRelocate } from './project-relocate.js';
import { renameMenuLabel, startProjectRename } from './project-rename.js';
import { projectGroupMenuGroups, projectGroupMoveItem } from './project-groups.js';
import { projectViewMenuGroups } from './project-view.js';
import { enterWorkspace, folderMissing, openProjectRules, unregister } from './projects.js';
import { createFolder, folderHeaderInfo, folderSlot, historyScopeInfo, moveFolderStep, newChatInFolder, relinkFolder, removeFolder, renameFolder, setHistoryScope } from './sidebar.js';
import { isHistoryCollapsed, isWorkingExpanded, setDockCollapsed, setHistoryCollapsed, setWorkingExpanded } from './sidebar-fold.js';
import { closeShell, showShell } from './sidebar-terminals.js';
import { app, metadataBlocked, openNewChat } from './state.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { refreshTransferPeers, transferFolderMenuGroup } from './transfer-menu.js';
import { worktreeOf } from './worktree-ui.js';
import { GUEST_FEATURE_REMOTE_EDITOR } from '../remote/shared.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as sidebarMenuText } from '../shared/i18n/context-menu-sidebar.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as worktreeText } from '../shared/i18n/work-git.js';

/** Reason list edits are blocked, matching sidebar.ts blockedNotice and button locks. Empty if allowed. */
function listBlock(): string {
  if (!inputOpen()) return inputBlockReason();
  if (!metadataBlocked()) return '';
  return sidebarText(app.backendUnavailable ? 'sidebar.blocked.offline' : app.metadataBusy ? 'sidebar.blocked.saving' : 'sidebar.blocked.other');
}

function nonEmpty(groups: MenuGroup[]): MenuGroup[] | null {
  const kept = groups.filter(group => group.length > 0);
  return kept.length ? kept : null;
}

// Folder group headers

function folderHeaderGroups(el: Element): MenuGroup[] | null {
  const info = folderHeaderInfo(el);
  if (!info) return null;
  const { folder, sessions } = info;
  const block = listBlock();
  const groups: MenuGroup[] = [];
  if (folder) {
    // Without a real folder, starting a conversation here first connects a folder. Disable in read-only mode like the button.
    const newChatWhy = folder.path ? (app.backendUnavailable ? sidebarText('sidebar.blocked.offline') : undefined) : block || undefined;
    groups.push([
      { label: sidebarText('sidebar.folder.newChat'), icon: 'plus', disabled: newChatWhy, run: () => { void newChatInFolder(folder); } },
      { label: `${commonText('common.rename')}…`, icon: 'pencil-simple', disabled: block || undefined, run: () => { void renameFolder(folder); } },
    ]);
    // Read positions only among rendered custom folders as in project group headers. Disable the corresponding action at either end.
    const slot = folderSlot(folder.id);
    if (slot) {
      groups.push([
        { label: sidebarText('sidebar.folder.moveUp'), disabled: block || (slot.at === 0 ? sidebarText('sidebar.folder.atTop') : undefined), run: () => { void moveFolderStep(folder.id, -1); } },
        { label: sidebarText('sidebar.folder.moveDown'), disabled: block || (slot.at === slot.count - 1 ? sidebarText('sidebar.folder.atBottom') : undefined), run: () => { void moveFolderStep(folder.id, 1); } },
      ]);
    }
  }
  const state: MenuGroup = [];
  const open = el.getAttribute('aria-expanded') === 'true';
  // Follow header clicks so the handler remembers collapse state and syncs indicators.
  state.push({ label: sidebarMenuText(open ? 'contextMenu.sidebar.collapse' : 'contextMenu.sidebar.expand'), icon: open ? 'caret-up' : 'caret-down', run: () => (el as HTMLElement).click() });
  groups.push(state);
  // The folder section header menu replaces the sidebar header plus button. Use the same createFolder as the empty space menu.
  groups.push([{ label: `${sidebarText('sidebar.folder.newTitle')}…`, icon: 'folder', disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { void createFolder(); } }]);
  if (folder) {
    groups.push([{ label: `${sidebarText(folder.path ? 'sidebar.folder.relink' : 'sidebar.folder.link')}…`, icon: 'folder-open', disabled: block || undefined, run: () => { void relinkFolder(folder); } }]);
    groups.push([{ label: `${commonText('common.remove')}…`, icon: 'trash', danger: true, disabled: block || undefined, run: () => { void removeFolder(folder, sessions.length); } }]);
  }
  return nonEmpty(groups);
}

// Empty sidebar space

function listBlankGroups(): MenuGroup[] | null {
  const main: MenuGroup = [];
  {
    main.push({
      label: convoText('convo.newMenu.chat'), icon: 'plus', shortcut: KEYS.newChat || undefined,
      disabled: app.creating || app.backendUnavailable ? contextText('contextMenu.blocked.busy') : undefined,
      run: () => { openNewChat(); focusComposer(); },
    });
    main.push({ label: `${sidebarText('sidebar.folder.newTitle')}…`, icon: 'folder', disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { void createFolder(); } });
  }
  const search = document.getElementById('search-input') as HTMLInputElement | null;
  if (search) main.push({ label: sidebarMenuText('contextMenu.sidebar.findChat'), icon: 'magnifying-glass', run: () => { search.focus(); search.select(); } });
  return nonEmpty([main]);
}

// Pane map collapse and active work expansion buttons

function dockFoldGroups(el: Element): MenuGroup[] | null {
  // Expand from the collapsed map's single-line button or anywhere inside the collapsed map. Otherwise collapse using the button's setter.
  const collapsed = el.classList.contains('pane-dock-summary') || el.closest('.pane-dock-collapsed') !== null;
  const groups: MenuGroup[] = [[{
    label: sidebarText(collapsed ? 'sidebar.dock.expand' : 'sidebar.dock.collapse'),
    icon: collapsed ? 'caret-down' : 'caret-up',
    run: () => setDockCollapsed(!collapsed),
  }]];
  const equalize = equalizeMenuItem();
  if (equalize) groups.push([equalize]);
  return groups;
}

function workingMoreGroups(): MenuGroup[] | null {
  const expanded = isWorkingExpanded();
  return [[{
    label: sidebarText(expanded ? 'sidebar.active.menuCollapse' : 'sidebar.active.menuExpand'),
    icon: expanded ? 'caret-up' : 'caret-down',
    run: () => setWorkingExpanded(!expanded),
  }]];
}

// Project rows

/** Block missing folders as in the existing overflow menu's disabled: missing. */
function unlessMissing(item: MenuItem, why: string | undefined): MenuItem {
  return why ? { ...item, disabled: why } : item;
}

function projectGroups(el: Element): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.projectId ?? '';
  const project = app.snapshot?.projects.find(item => item.id === id);
  if (!project) return null;
  const opener = el as HTMLElement;
  const missing = folderMissing(project.path) ? sidebarText('sidebar.projects.folderMissing') : undefined;
  // Offer Open only on sidebar rows since the project header is already inside that project.
  const groups: MenuGroup[] = el.matches('.session-item.project-item')
    ? [[{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => enterWorkspace(project.id) }]]
    : [];
  {
    const tools: MenuGroup = [
      unlessMissing({ label: sidebarMenuText('contextMenu.sidebar.git'), run: () => { openGit(project.path, opener); } }, missing),
      unlessMissing(revealItem(project.path, ''), missing),
      unlessMissing(terminalItem(project.path), missing),
    ];
    // Omit the editor only for older remote computers that did not advertise support.
    if (!(remoteGuestWindow() && !hostSupports(GUEST_FEATURE_REMOTE_EDITOR))) tools.push(unlessMissing(editorItem(project.path, ''), missing));
    groups.push(tools);
  }
  const more: MenuGroup = [];
  {
    more.push({ label: sidebarText('sidebar.projects.menu.rulesEdit'), icon: 'file-md', disabled: missing, run: () => { void openProjectRules(project, opener); } });
    if (issuesAvailable()) {
      more.push({ label: sidebarText('sidebar.projects.menu.issues'), icon: 'chat-circle', disabled: missing, run: () => { openIssuePicker(project.path, opener); } });
    }
    more.push({ label: sidebarText('sidebar.projects.menu.folders'), icon: 'folder', disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { openProjectFolders(project.id); } });
    // Hide the automatic compaction threshold dialog entry on older hosts without override support.
    if (overrideSupported()) more.push({ label: shellText('shell.autoCompact.project.menu'), icon: 'gear-six', disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { openProjectAutoCompact(project.id); } });
    more.push({ label: renameMenuLabel(), icon: 'pencil-simple', disabled: missing || relocateMenuBlock(), run: () => { void startProjectRename(project); } });
    more.push({ label: relocateMenuLabel(), icon: 'folder-open', disabled: relocateMenuBlock(), run: () => { void startProjectRelocate(project); } });
  }
  groups.push(more);
  // Only offer transfer to another computer if this computer has connected to one before (transfer-menu.ts).
  groups.push(transferFolderMenuGroup(project.path).map(item => unlessMissing(item, item.disabled ? undefined : missing)));
  groups.push([projectGroupMoveItem(project, inputOpen() ? undefined : inputBlockReason())]);
  groups.push([{
    label: commonText('common.copy'), icon: 'copy',
    submenu: [
      { label: contextText('contextMenu.chip.copyPath'), run: () => copyText(project.path) },
      { label: sidebarMenuText('contextMenu.sidebar.copyName'), run: () => copyText(project.name) },
    ],
  }]);
  {
    groups.push([{
      label: `${sidebarText('sidebar.projects.menu.unregister')}…`, icon: 'x-circle', danger: true,
      disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { void unregister(project); },
    }]);
  }
  return nonEmpty(groups);
}

// Worktree rows

function worktreeGroups(el: Element): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.worktreeId ?? '';
  const record = worktreeOf(id);
  if (!record) return null;
  // Click existing row buttons to preserve afterPick for conversations and button focus placement for the worktree dialog.
  const line = el.querySelector<HTMLButtonElement>(':scope > .lair-wt-item');
  const more = el.querySelector<HTMLButtonElement>(':scope > .lair-wt-row-more');
  const hasChat = Boolean(line) && (el as HTMLElement).dataset.hasChat === 'true';
  // For cleaned worktrees or paths outside the work root, open only the worktree dialog. Never invoke folder or Git actions.
  const folderUsable = record.stage !== 'removed' && !record.outOfRoot;
  const main: MenuGroup = [];
  if (hasChat && line) main.push({ label: worktreeText('workGit.wt.pop.openChat'), icon: 'chat-circle', run: () => line.click() });
  if (folderUsable) main.push({ label: sidebarMenuText('contextMenu.sidebar.git'), icon: 'git-branch', run: () => { openGit(record.dir, line ?? (el as HTMLElement)); } });
  if (more) main.push({ label: worktreeText('workGit.wt.row.more'), icon: 'arrow-square-out', run: () => more.click() });
  const groups: MenuGroup[] = [main];
  if (folderUsable) groups.push([revealItem(record.dir, ''), terminalItem(record.dir)]);
  const copies: MenuItem[] = [];
  if (record.kind !== 'copy' && record.branch) copies.push({ label: sidebarMenuText('contextMenu.sidebar.copyBranch'), run: () => copyText(record.branch) });
  copies.push({ label: contextText('contextMenu.chip.copyPath'), run: () => copyText(record.dir) });
  groups.push([{ label: commonText('common.copy'), icon: 'copy', submenu: copies }]);
  // Offer AI requests only for uncleaned worktrees with a branch. Pin the conversation on open and populate a draft without sending.
  if (folderUsable && record.kind !== 'copy' && record.branch) {
    const target = draftTarget([record.sourceRoot, record.dir]);
    const branch = record.branch;
    const base = record.baseRef || sidebarMenuText('contextMenu.sidebar.ask.baseFallback');
    groups.push([{ label: contextText('contextMenu.ask.submenu'), submenu: [
      askItem(sidebarMenuText('contextMenu.sidebar.ask.merge'), target, () => sidebarMenuText('contextMenu.sidebar.draft.merge', { branch, base })),
      askItem(sidebarMenuText('contextMenu.sidebar.ask.pr'), target, () => sidebarMenuText('contextMenu.sidebar.draft.pr', { branch })),
    ] }]);
  }
  return nonEmpty(groups);
}

// History section header

function historyHeadGroups(): MenuGroup[] {
  const collapsed = isHistoryCollapsed();
  // Scope buttons appear only when expanded. Allow switching to another scope while collapsed via the same setHistoryScope.
  const other = historyScopeInfo().scope === 'related' ? 'all' : 'related';
  return [[{
    label: sidebarText(collapsed ? 'sidebar.history.menuExpand' : 'sidebar.history.menuCollapse'),
    icon: collapsed ? 'caret-down' : 'caret-up',
    run: () => setHistoryCollapsed(!collapsed),
  }, {
    label: sidebarText(other === 'all' ? 'sidebar.history.menuScopeAll' : 'sidebar.history.menuScopeCurrent'),
    icon: 'git-branch',
    run: () => setHistoryScope(other),
  }]];
}

/** Extra folder rows in the grouping dialog support copying paths and removing folders. Defer opening until file actions cover extra library roots. */
function extraFolderGroups(el: Element): MenuGroup[] | null {
  const path = (el as HTMLElement).dataset.folderPath;
  const remove = el.querySelector<HTMLButtonElement>('button');
  if (!path || !remove) return null;
  return [
    [{ label: contextText('contextMenu.chip.copyPath'), icon: 'copy', run: () => copyText(path) }],
    [{ label: sidebarText('sidebar.folders.remove'), icon: 'x-circle', danger: true, disabled: remove.disabled ? sidebarText('sidebar.blocked.saving') : undefined, run: () => remove.click() }],
  ];
}

// Registration

export function wireSidebarContextMenus(): void {
  // Start fetching folder transfer destinations once at startup. build reads only the cached list.
  refreshTransferPeers();
  // Register history headers first where folder headers overlap because the generic handler returns no menu without folderHeaderInfo.
  registerContextMenu({ selector: '#project-history-head', longPress: true, build: () => historyHeadGroups() });
  // Project group bands share .folder-header.folder-header-band with conversation folders and must register first.
  registerContextMenu({ selector: '.folder-section.project-group > .folder-header', longPress: true, build: el => projectGroupMenuGroups((el as HTMLElement).dataset.projectGroupId!) });
  // Right-click and Shift+F10 on project view buttons open the same menu as a click.
  registerContextMenu({ selector: '.project-view-button', longPress: true, build: () => projectViewMenuGroups() });
  // Register project file headers first because folder-header-band overlaps folder headers below. The overflow button shares this menu.
  registerContextMenu({ selector: '#project-tree-head', longPress: true, build: el => sidebarTreeHeadGroups(el) });
  // Folder group headers and rows take precedence over empty space as closer matches.
  registerContextMenu({ selector: '.folder-header.folder-header-band', longPress: true, build: el => folderHeaderGroups(el) });
  // Project rows have only data-project-id so they never match .session-item[data-session-id].
  registerContextMenu({ selector: '.session-item.project-item[data-project-id]', longPress: true, build: el => projectGroups(el) });
  // Project page headers share the overflow menu and lack .session-item, avoiding overlap with sidebar rows.
  registerContextMenu({ selector: '.sidebar-project-head[data-project-id]', longPress: true, build: el => projectGroups(el) });
  // Worktree rows exclude other .lair-wt-row elements in Git panels lacking data-worktree-id.
  registerContextMenu({ selector: '.lair-wt-row[data-worktree-id]', longPress: true, build: el => worktreeGroups(el) });
  // Extra folder rows have data-folder-path unlike the primary folder. Click the row's remove button to respect locks during saves.
  registerContextMenu({ selector: '.modal-overlay[data-project-folders] .lair-folders-row[data-folder-path]', longPress: true, build: el => extraFolderGroups(el) });
  // Pane map toggles and active work expansion buttons win as innermost matches even inside #session-list, ahead of empty space.
  registerContextMenu({ selector: '.pane-dock-fold, .pane-dock-summary', longPress: true, build: el => dockFoldGroups(el) });
  registerContextMenu({ selector: '.session-active-more', longPress: true, build: () => workingMoreGroups() });
  registerContextMenu({ selector: '.session-item.terminal-item[data-shell-id]', longPress: true, build: el => shellGroups(el) });
  // Closer registrations above win over empty sidebar space. The shared component excludes inputs such as search.
  registerContextMenu({ selector: '#session-list', build: () => listBlankGroups() });
}

/** Open shell rows offer what a click and the close button do. */
function shellGroups(el: Element): MenuGroup[] {
  const id = (el as HTMLElement).dataset.shellId!;
  return [
    [{ label: sidebarText('sidebar.shell.open'), icon: 'terminal-window', run: () => showShell(id) }],
    [{ label: sidebarText('sidebar.shell.close'), icon: 'x', run: () => { void closeShell(id); } }],
  ];
}
