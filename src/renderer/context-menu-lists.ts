// Context menu items for pane headers, notifications and schedules.
// Register each surface with context-menu.ts and reuse existing button and overflow actions.
// Keep build synchronous and cheap. Read only UI elements and memory without IPC, disk or await. Reserve expensive work for run.
import { registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { paneInDirection, panesAround } from './pane-move.js';
import type { DockEdge } from '../logic/pane-layout-tree.js';
import { DOCK_EDGES } from '../shared/screen-ai-commands.js';
import { workFolderGroup } from './context-menu-surfaces.js';
import { copyText, revealItem } from './context-menu-actions.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { app, closePane, collapseToOne, focusedPane, metadataBlocked, movePanes, openSession, paneFolder, paneSession, refreshAllAndWait, scheduleRender, setStopping, splitPane, splitVertically, type Pane } from './state.js';
import { narrowHint } from './pane-tree.js';
import { openInEmptyPaneFromMenu } from './pane-place.js';
import { toggleSoloPane } from './panes.js';
import { openGit } from './git-panel.js';
import { toggleWorkMaterials } from './work-materials.js';
import { sessionCommands } from './sidebar.js';
import { detachFromParent, subSessionItems, summaryIndex } from './sub-sessions.js';
import { mergeableWorktree, subRunning } from './sub-session-strip.js';
import { budgetMenuGroups } from './budget-bar.js';
import { startMergeDialog, worktreeBusy } from './worktree-ui.js';
import { toast } from './modals.js';
import { convTagMenu, tagIdOfSession } from './conversation-color.js';
import { messageOf } from './util.js';
import { copyChatRef, equalizeMenuItem } from './command-handlers.js';
import { openAttentionItem, paintedAttentionItem } from './attention.js';
import { openInstructions, openCommonMemory } from './common-memory.js';
import { detailMenuGroups, scheduleMenuGroups } from './schedule-panel.js';
import { notepadMenuGroups } from './notepad-panel.js';
import { scriptMenuGroups } from './scripts-panel.js';
import { sourceMenuGroups } from './sources.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { canRemoveTargetBackground, removeTargetBackground } from './theme-targets.js';
import { keyOf } from './keys.js';
import { canNav, requestNav } from './session-history.js';
import { t as listsText } from '../shared/i18n/context-menu-lists.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as libraryText } from '../shared/i18n/library.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as workGitText } from '../shared/i18n/work-git.js';
import { t as startText } from '../shared/i18n/start.js';

function nonEmpty(groups: MenuGroup[]): MenuGroup[] | null {
  const kept = groups.filter(group => group.length > 0);
  return kept.length ? kept : null;
}

// Pane headers

/** Rename restriction matching sidebar.ts chat rows, empty if allowed. */
function listBlock(): string {
  if (!inputOpen()) return inputBlockReason();
  if (!metadataBlocked()) return '';
  return sidebarText(app.backendUnavailable ? 'sidebar.blocked.offline' : app.metadataBusy ? 'sidebar.blocked.saving' : 'sidebar.blocked.other');
}

const MOVE_KEYS: Record<DockEdge, 'contextMenu.lists.pane.moveUp' | 'contextMenu.lists.pane.moveDown' | 'contextMenu.lists.pane.moveLeft' | 'contextMenu.lists.pane.moveRight'> = {
  top: 'contextMenu.lists.pane.moveUp',
  bottom: 'contextMenu.lists.pane.moveDown',
  left: 'contextMenu.lists.pane.moveLeft',
  right: 'contextMenu.lists.pane.moveRight',
};

/**
 * Move submenu checks neighbor availability per direction at build time and shows unavailable directions disabled.
 * Resolve paneInDirection again at execution since layout may have changed.
 * Omit entirely in single-pane view or with only one pane.
 */
function moveMenuItem(pane: Pane): MenuItem | null {
  if (app.soloId || app.panes.length < 2) return null;
  const around = panesAround(pane.id);
  const submenu: MenuItem[] = DOCK_EDGES.map(edge => {
    return {
      label: listsText(MOVE_KEYS[edge]),
      disabled: around[edge] ? undefined : listsText('contextMenu.lists.pane.moveNone'),
      run: () => {
        const target = paneInDirection(pane.id, edge);
        if (!target) { toast(listsText('contextMenu.lists.pane.moveFailed'), 3000); return; }
        const result = movePanes(pane.id, target, edge);
        if (!result.ok) toast(listsText('contextMenu.lists.pane.moveFailed'), 3000);
      },
    };
  });
  return { label: listsText('contextMenu.lists.pane.move'), submenu };
}

function paneGroups(el: Element): MenuGroup[] | null {
  const id = el.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  const pane: Pane | undefined = id ? app.panes.find(item => item.id === id) : undefined;
  if (!pane) return null;
  const host = pane.host;
  const terminal = Boolean(pane.terminal);
  const session = terminal ? null : paneSession(pane);
  const summary = session && app.snapshot ? summaryIndex(app.snapshot.sessions).get(session.id) : undefined;

  // Rename and references require saved chats. Temporary chats have neither.
  const names: MenuGroup = [];
  if (session) names.push({ label: commandsText('commands.chat-instructions'), icon: 'file-text', run: () => openInstructions(el as HTMLElement, session.id) });
  if (session && summary && !summary.temporary) {
    names.push({ label: `${commonText('common.rename')}…`, icon: 'pencil-simple', disabled: listBlock() || undefined, run: () => { void sessionCommands.rename(summary); } });
    // Show Shift+Cmd+C only here if focused because it copies the focused chat reference.
    names.push({ label: commandsText('commands.menu.copyRef'), icon: 'copy', shortcut: paneSession(focusedPane())?.id === session.id ? keyOf('copy-chat-ref') || undefined : undefined,
      run: () => { void copyChatRef(session.id); } });
    // Open shared memory for this chat and scroll to its section.
    names.push({ label: startText('start.memory.menu.openSession'), icon: 'notebook', disabled: app.backendUnavailable ? sidebarText('sidebar.blocked.offline') : undefined,
      run: () => { void openCommonMemory(el as HTMLElement, session.id, undefined, true); } });
  }

  // Offer color only for saved chats including linked engine terminal chats. Use one summary map lookup and rename restrictions.
  const colorSessionId = terminal ? pane.terminal?.sessionId : session && !session.temporary ? session.id : undefined;
  const color: MenuGroup = colorSessionId ? [convTagMenu(colorSessionId, tagIdOfSession(colorSessionId), listBlock() || undefined)] : [];

  // Reuse the sidebar's three child chat actions using only summary parentId.
  const subs: MenuGroup = session && summary ? subSessionItems(summary, listBlock()) : [];

  // Expose back and forward even when narrow headers hide them. Exclude terminals without chat navigation history.
  const nav: MenuGroup = [];
  if (!terminal) {
    nav.push({ label: commandsText('commands.session-back'), icon: 'caret-left', shortcut: keyOf('session-back') || undefined, disabled: canNav('back') ? undefined : panesText('panes.host.noBack'), run: () => requestNav('back', 'command') });
    nav.push({ label: commandsText('commands.session-forward'), icon: 'caret-right', shortcut: keyOf('session-forward') || undefined, disabled: canNav('forward') ? undefined : panesText('panes.host.noForward'), run: () => requestNav('forward', 'command') });
  }

  // Disable layout on narrow screens with the same reason as header buttons.
  const layout: MenuGroup = [];
  const narrow = app.display.narrow ? narrowHint() : undefined;
  layout.push({ label: panesText('panes.host.splitH'), disabled: narrow, run: () => splitPane(pane.id, 'h') });
  layout.push({ label: panesText('panes.host.splitV'), run: () => splitVertically(pane) });
  if (app.panes.length > 1) {
    layout.push({ label: listsText('contextMenu.lists.pane.solo'), checked: app.soloId === pane.id, run: () => { toggleSoloPane(pane); } });
    // Omit equal sizing in single-pane view. Reuse the command palette handler.
    const equalize = equalizeMenuItem();
    if (equalize) layout.push(equalize);
    // Offer moves only on wider screens. moveMenuItem returns null in single-pane view or with one pane.
    if (!app.display.narrow) {
      const move = moveMenuItem(pane);
      if (move) layout.push(move);
    }
  }
  // Disable closing the only chat pane. Terminals can always close.
  if (terminal || app.panes.length > 1) layout.push({ label: panesText('panes.host.close'), run: () => closePane(pane) });
  if (app.panes.length > 1) layout.push({ label: listsText('contextMenu.lists.pane.closeOthers'), shortcut: keyOf('collapse-panes') || undefined, run: () => collapseToOne(false, pane) });

  // Work materials, Git and working folder
  const work: MenuGroup = [];
  if (!terminal) {
    const pressed = host?.querySelector('[data-pane-action="materials"]')?.getAttribute('aria-pressed') === 'true';
    work.push({ label: libraryText(pressed ? 'library.materials.close' : 'library.materials.open'), icon: 'file-text', run: () => toggleWorkMaterials(pane) });
  }
  // Omit opening or copying the neutral folder path for folderless chats.
  const folder = !terminal && !pane.showingNew && session?.noFolder ? '' : paneFolder(pane);
  if (!terminal && !pane.showingNew && session && folder) {
    const opener = host?.querySelector<HTMLElement>('[data-pane-action="git"]') ?? el as HTMLElement;
    work.push({ label: listsText('contextMenu.lists.pane.git'), icon: 'git-branch', run: () => openGit(folder, opener, 'status') });
  }
  // Without summaries (terminals and new chats), offer only opening the pane folder.
  const workFolder: MenuGroup = summary ? workFolderGroup(summary) : folder ? [{ ...revealItem(folder, ''), icon: 'folder-open' }] : [];
  // Offer background removal only for targeted chats via one theme-targets memory Map lookup. Apply backgrounds through chat.
  const background: MenuGroup = session && canRemoveTargetBackground('session', session.id)
    ? [{ label: panesText('panes.targetBg.remove'), icon: 'image', run: () => { void removeTargetBackground('session', session.id); } }] : [];
  return nonEmpty([names, color, nav, subs, layout, work, workFolder, background]);
}

// Child chat strip chips

/**
 * Stop children even outside panes. Share composer stopRequest's app.stopping lock until list refresh
 * to prevent duplicate stops from stale running summaries on menu reopen.
 */
async function stopSubSession(sessionId: string): Promise<void> {
  if (app.stopping.has(sessionId)) return;
  setStopping(sessionId, true); scheduleRender();
  try { await window.lair.request({ kind: 'stop', sessionId }); }
  catch (reason) { toast(composerText('composer.stopUnconfirmed', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); setStopping(sessionId, false); scheduleRender(); }
}

/**
 * Build chip menus synchronously from render-time indexes and summaries only.
 * Show Stop only during actual execution and Merge under existing worktree button conditions. Omit parent navigation inside the parent pane.
 */
function subChipGroups(el: Element): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.sessionId;
  const sessions = app.snapshot?.sessions;
  const summary = id && sessions ? summaryIndex(sessions).get(id) : undefined;
  if (!id || !summary) return null;
  const block = listBlock();
  const main: MenuGroup = [{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => openSession(id, undefined, 'human') }];
  // Offer opening child chats in empty panes since chips open only inside parents. Use summaries only and exclude engine terminal chats.
  if (!summary.terminal) main.push({ label: contextText('contextMenu.session.openInEmptyPane'), icon: 'arrow-square-out', run: () => openInEmptyPaneFromMenu(id) });
  if (subRunning(summary)) {
    // Share composer stop restrictions for read-only connections, disconnected backends and already requested or ongoing stops.
    const stopBlock = !inputOpen() ? inputBlockReason() : app.backendUnavailable ? sidebarText('sidebar.blocked.offline')
      : app.stopping.has(id) || summary.status === 'stopping' ? sidebarText('sidebar.sub.chipBusy') : '';
    main.push({ label: commonText('common.stop'), icon: 'stop', disabled: stopBlock || undefined, run: () => { void stopSubSession(id); } });
  }
  const record = mergeableWorktree(summary);
  if (record) {
    const mergeBlock = !inputOpen() ? inputBlockReason() : !record.baseRef ? workGitText('workGit.wt.pop.noBase')
      : worktreeBusy(record.id) ? sidebarText('sidebar.sub.chipBusy') : '';
    main.push({ label: workGitText('workGit.wt.pop.merge'), icon: 'git-branch', disabled: mergeBlock || undefined, run: () => startMergeDialog(record.id) });
  }
  const more: MenuGroup = [{ label: commandsText('commands.menu.copyRef'), icon: 'copy', run: () => { void copyChatRef(id); } }];
  if (summary.parentId) more.push({ label: sidebarText('sidebar.sub.detach'), icon: 'x', disabled: block || undefined, run: () => { void detachFromParent(summary); } });
  return nonEmpty([main, more]);
}

// Registration

export function wireListContextMenus(): void {
  // Shared chat and terminal headers. Avoid phone long presses that conflict with dragging and double-clicks.
  registerContextMenu({
    selector: '.pane-bar[data-role="pane-bar"]',
    build: el => paneGroups(el),
  });

  // Register right-click, menu key and long press on sub-session-strip.ts chips.
  registerContextMenu({ selector: '.pane-subs .sub-chip[data-session-id]', longPress: true, build: el => subChipGroups(el) });

  // Read budget-bar.ts budget and task card items from render-time values.
  registerContextMenu({ selector: '.pane-budget', longPress: true, build: el => budgetMenuGroups(el) });

  // Look up notifications by key in the current in-memory list.
  // No individual read or delete handlers exist. Avoid bulk markAllSeen.
  registerContextMenu({
    selector: '.attention-row[data-key]',
    longPress: true,
    build: el => {
      const key = (el as HTMLElement).dataset.key;
      const item = key ? paintedAttentionItem(key) : undefined;
      if (!item) return null;
      return [[{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => openAttentionItem(item) }]];
    },
  });

  // Notepad tabs and all memo rows share items. build reads only in-memory summaries.
  registerContextMenu({ selector: '.np-tab[data-note-id]', longPress: true, build: el => notepadMenuGroups(el) });
  registerContextMenu({ selector: '.np-row[data-note-id]', longPress: true, build: el => notepadMenuGroups(el) });

  // Read only values attached to script and resource rows.
  registerContextMenu({ selector: '.scripts-row[data-script-key]', longPress: true, build: el => scriptMenuGroups(el, copyText) });
  registerContextMenu({ selector: '.sources-row[data-source-id]', longPress: true, build: el => sourceMenuGroups(el) });

  // Schedule row headers use the group's data-id as schedule ID.
  registerContextMenu({
    selector: '.cron-mgmt-block > .cron-mgmt-row',
    longPress: true,
    build: el => { const id = el.parentElement?.dataset.id; const schedule = id ? app.snapshot?.schedules.find(item => item.id === id) : undefined; return schedule ? scheduleMenuGroups(schedule) : null; },
  });

  // Schedule detail header shares the overflow button menu.
  registerContextMenu({
    selector: '.pk-detail-head[data-id]',
    longPress: true,
    build: el => { const id = (el as HTMLElement).dataset.id; return id ? detailMenuGroups(id) : null; },
  });
}
