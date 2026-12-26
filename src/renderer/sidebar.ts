// List active work first, then favorites, folders and uncategorized conversations. Group by date without folders.
// Keep delete last in the item menu sheet. Use only backend snapshot summaries for list data.
import { endSessionDrag, SESSION_DRAG_TYPE as DRAG_TYPE, startSessionDrag } from './pane-session-drop.js';
import { heldInOtherSet, openingPick } from './pane-sets.js';
import { isNoWorkspaceReason } from './backend-text.js';
import { BUSY, isBusy, isWorking, isRowWorking } from './session-working.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as commonText } from '../shared/i18n/common.js';
import { equalizeMenuItem } from './command-handlers.js';
import { isEngineOn } from '../logic/engines.js';
import { ENGINE_LABELS, type EngineId, type FolderPlace, type HistoryList, type Project, type SearchSession, type SessionFolder, type SessionSummary } from '../shared/contracts.js';
import { scheduleMarksOf } from './schedule-marks.js';
import { engineDisplayName, engineIdOf } from './engine-label.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { jumpToMessage, onSessionDeleted } from './file-library.js';
import { createBusy, type Busy, type BusyStep } from './busy.js';
import { icon } from './icon-render.js';
import { contentSearch, currentResult, hitsBlock, requestContentSearch } from './search.js';
import { confirmDialog, promptModal, showSheet, toast } from './modals.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { paneBasisCalc } from './pane-tree.js';
import { leaves, type Side, type TreeNode } from '../logic/pane-layout-tree.js';
import { focusCurrentPane, tryPeek } from './panes.js';
import { refreshSidebarTree, syncFilesTool, syncSidebarTree } from './files-panel.js';
import { hostSupports } from './host-features.js';
import { openGit } from './git-panel.js';
import type { ConversationColor } from '../shared/conversation-color.js';
import { deepestProject, homeProject } from './project-paths.js';
import { FAV_FOLD_KEY, UNFILED_FOLD_KEY, isActiveShadow, isVirtualFoldKey, sessionFoldGroups, sessionListModel, type SessionFoldGroup } from './sidebar-list-model.js';
import { createRowWindow, type RowBlock } from './sidebar-virtual.js';
import { pillHtml, setConvColorAttr, tagKey, tagOf } from './conversation-color.js';
import {
  folderMissing, folderTitle, inScope, pickExistingFolder, projectGroupFoldRows, projectListShape, projectListShowing, projectSearchView, relocateSessionFolder, renderProjectList, renderWorkspaceBar, saveSectionPrefs, scopeProject, scopeShape, sectionPrefs,
  type SectionPrefs,
} from './projects.js';
import { applyPanelWidth, panelWidthBounds, resetPanelWidth, scheduleWidthSeparatorSync, wireWidthDrag } from './right-split.js';
import { hostScoped } from './storage-scope.js';
import {
  allPanes, app, drafts, focusPane, focusedPane, byListOrder, listedSessions, metadata, editSessions, metadataBlocked, openSession, paneFolder, paneSession, paneShowing, paneTargetSession, refreshAllAfter, runningCompaction, setSearch, setSidebarOpen, openNewChat, swapPanes, temporarySessions, type Pane,
} from './state.js';
import { endTemporary } from './temporary-end.js';
import { trashStay } from './trash-settings.js';
import { modelLabel } from './model-picker.js';
import { gitFolder, openWorktreeSettings, projectWorktrees, toggleWorktreeList, worktreeForFolder, worktreeListCollapsed, worktreeRow } from './worktree-ui.js';
import { graphHistoryRow } from './changes.js';
import { closeContextMenuIfDetached, closeContextMenuIn, contextMenuTarget, openContextMenuFor } from './context-menu.js';
import { dockGestureActive, dockPaneTitle, wirePaneDockInteractions } from './pane-dock-interactions.js';
import { endPaneGestures, paneResizeActive } from './pane-drag.js';
import { bindDockScope, bindFoldChanged, isDockCollapsed, isHistoryCollapsed, isWorkingExpanded, setDockCollapsed, setHistoryCollapsed, setWorkingExpanded } from './sidebar-fold.js';
import { graphRowSvg, graphWidth, layoutGraph } from './history-graph.js';
import { t as changesText } from '../shared/i18n/changes.js';
import { basename, type DateBucketCode, DATE_BUCKET_ORDER, dateBucket, dateBucketLabel, escapeHtml, formatElapsed, formatRelativeTime, messageOf, node } from './util.js';
import { uiLanguage, uiLocale } from '../shared/i18n/core.js';
import { rowWait, screenRunning, screenWait } from './sub-session-strip.js';
import { attachableParentIds, buildSubTree, type SubTree, hasScatteredSubs, moveBusyReason, scatteredParentIds, setParent, summaryIndex } from './sub-sessions.js';

const COLLAPSE_KEY = hostScoped('lair-collapsed-folders');

const collapsed = new Set<string>(readCollapsed());
function readCollapsed(): string[] {
  try { const value = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]'); return Array.isArray(value) ? value.map(String) : []; }
  catch { return []; }
}
/** Return true on save. Keep user changes for this run even on failure, but roll back AI commands and report failure. */
function saveCollapsed(): boolean {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); return true; } catch { return false; }
}

// Drag from 220px to half the window width. Default to 280px (--sidebar-width in 00-tokens.css).
const WIDTH_KEY = 'lair-next.sidebar.width';
const MIN_WIDTH = 220;
/** Default sidebar width in pixels, matching --sidebar-width in 00-tokens.css. */
export const DEFAULT_SIDEBAR_WIDTH = 280;
const MAX_RATIO = 0.5;
/**
 * Set --sidebar-width on #app so the list and the workspace offset in push mode share a width.
 * The narrow screen rule (85vw) still takes precedence.
 */
function setSidebarWidth(width: number | null) {
  const root = document.getElementById('app')!;
  if (width === null) root.style.removeProperty('--sidebar-width');
  else root.style.setProperty('--sidebar-width', `${width}px`);
  scheduleWidthSeparatorSync();
}

/** Match CSS limits of 50%, 360px reserved center space (plus 320px with panel) and 85vw capped at 320px on narrow screens. */
function sidebarMaxWidth(): number {
  const vw = window.innerWidth;
  if (vw <= 640) return Math.min(Math.floor(vw * 0.85), 320);
  let max = Math.floor(vw * MAX_RATIO);
  // In push mode reserve 360px centrally plus at least 320px for an open panel. Never shrink below 220px.
  if (sidebarDocks()) {
    const panel = document.getElementById('app')?.classList.contains('panel-open') ? 320 : 0;
    max = Math.max(MIN_WIDTH, Math.min(max, vw - 360 - panel));
  }
  return max;
}

function clampSidebarWidth(width: number): number {
  const max = sidebarMaxWidth();
  const min = Math.min(MIN_WIDTH, max);
  return Math.max(min, Math.min(max, Math.round(width)));
}

/** Expose saved width (null if missing or invalid), allowed range and narrow mode to screen-ai-sidebar.ts. Narrow CSS fixes width at 85vw up to 320px and hides the handle. */
export function sidebarWidthInfo(): { savedWidth: number | null; widthMin: number; widthMax: number; narrow: boolean } {
  let saved = Number.NaN;
  try { saved = Number.parseInt(localStorage.getItem(WIDTH_KEY) || '', 10); } catch { /* Treat unreadable width as absent. */ }
  const { min, max } = panelWidthBounds(clampSidebarWidth);
  return { savedWidth: Number.isFinite(saved) && saved >= MIN_WIDTH ? saved : null, widthMin: min, widthMax: max, narrow: window.innerWidth <= 640 };
}

/** Detect user resizing via the body marker set by right-split.ts during drags without additional state. */
export function sidebarWidthDragging(): boolean {
  return document.body.classList.contains('lair-width-dragging');
}

/** Use the same clamping, application and storage as drag and keyboard resizing (applyPanelWidth). Null clears storage and resets. Return the applied width or null for default. */
export function setSidebarWidthFromAi(width: number | null): number | null {
  if (width === null) { resetPanelWidth(WIDTH_KEY, setSidebarWidth); return null; }
  return applyPanelWidth(width, clampSidebarWidth, setSidebarWidth, WIDTH_KEY, true);
}

// In push mode dock the list on the left below the title bar and shift the workspace.
// Overlay mode floats above conversations. Store mode and push-mode visibility locally per device.
export type SidebarMode = 'push' | 'overlay';
const MODE_KEY = 'lair-next.sidebar.mode';
const DOCKED_OPEN_KEY = 'lair-next.sidebar.docked-open';
/** Below this width even push mode overlays. Allow 280px for the list and 720px for the workspace (360px conversation and 360px minimum right panel). */
const WIDE = window.matchMedia('(min-width: 1000px)');

/** Default to push if the stored value is unreadable or unknown. */
export function sidebarMode(): SidebarMode {
  try { return localStorage.getItem(MODE_KEY) === 'overlay' ? 'overlay' : 'push'; } catch { return 'push'; }
}

/** Dock beside the workspace in push mode on wide windows. Keep docked lists open on selection, Escape or tab close. */
export function sidebarDocks(): boolean { return sidebarMode() === 'push' && WIDE.matches; }

function dockedOpenSaved(): boolean {
  try { return localStorage.getItem(DOCKED_OPEN_KEY) !== 'false'; } catch { return true; }
}

/** After conversation selection close only an overlay list. Leave docked lists open. */
export function closeSidebarAfterPick() {
  if (app.sidebarOpen && !sidebarDocks()) setSidebar(false);
}

function renderSidebarModeSetting() {
  const mode = sidebarMode();
  document.querySelectorAll<HTMLButtonElement>('[data-sidebar-mode]').forEach(button => {
    const on = button.dataset.sidebarMode === mode;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
}

/** When changed in settings, close on switching to overlay and restore saved visibility on switching to push. */
export function setSidebarMode(mode: SidebarMode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* If saving fails, the mode change cannot persist beyond this run. */ }
  applySidebarMode(mode);
}

function applySidebarMode(mode: SidebarMode) {
  setSidebar(mode === 'push' && WIDE.matches && dockedOpenSaved());
  renderSidebarModeSetting();
}

/** Row elapsed time origin (summary.workingSince). Return undefined for inactive rows, missing fields on older peers or unreadable values. */
function rowWorkingSince(summary: SessionSummary): string | undefined {
  // A parent with only screen work has no start of its own.
  const since = summary.workingSince ?? screenRunning(summary.id).since;
  return since && isRowWorking(summary) && Number.isFinite(Date.parse(since)) ? since : undefined;
}
/** Reply indicator dot in the time column. Include start time in the tooltip if available. CSS handles animation. */
function runDotHtml(summary: SessionSummary): string {
  const label = sidebarText('sidebar.row.replying');
  const since = rowWorkingSince(summary);
  const title = since ? `${label} · ${absoluteTime(since)}` : label;
  return `<span class="session-item-run-dot" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(title)}"></span>`;
}
const SWEEP_PERIOD_MS = 4400;
/** Insert the progress shimmer first only in activeCard. Synchronize cards by setting a negative delay once at creation using current time modulo period. */
function sweepElement(): HTMLElement {
  const sweep = node('span', 'session-item-sweep');
  sweep.setAttribute('aria-hidden', 'true');
  sweep.style.setProperty('--sweep-delay', `${-(Date.now() % SWEEP_PERIOD_MS)}ms`);
  return sweep;
}

/** Map conversation IDs to expiry in milliseconds to prevent flicker before delegation results reach the main request. */
const GRACE_MS = 3000;
const delegGrace = new Map<string, number>();
/** Conversations showing only active delegations on the previous render. */
let lastDelegOnly = new Set<string>();
let graceTimer = 0;

export function validFolderName(value: string) {
  const normalized = value.normalize('NFC').trim();
  return normalized.length >= 1 && normalized.length <= 60 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}
export function validTitle(value: string) {
  return value.trim().length >= 1 && value.trim().length <= 80 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}


/** Check for a missing app working folder lock by key first, falling back to text for older responses. */
function noWorkspaceLock(summary: SessionSummary): boolean {
  return summary.lockedReasonI18n?.key === 'wireWork.lock.noWorkspace' || (summary.lockedReason ? isNoWorkspaceReason(summary.lockedReason) : false);
}

/** Background delegation and screen work label shared by activityOf on the second row line and active cards. Empty without either. */
function delegationText(summary: SessionSummary): string {
  const delegating = summary.delegating ?? 0;
  const commands = summary.delegatingCommands ?? 0;
  const screens = screenRunning(summary.id).n;
  const own = !delegating ? '' : commands === delegating ? sidebarText('sidebar.row.delegCommands', { n: commands })
    : commands ? sidebarText('sidebar.row.delegMixed', { n: delegating, commands }) : sidebarText('sidebar.row.delegPlain', { n: delegating });
  return [own, screens ? sidebarText('sidebar.row.screenRunning', { n: screens }) : ''].filter(Boolean).join(' · ');
}

/**
 * Second-line status text and tone for read restrictions, execution, failure, uncertain results, queued and held requests.
 */
function activityOf(summary: SessionSummary): { text: string; tone: string; dot?: string; held?: string } | null {
  // Show the shared missing working folder reason only in row tooltips to avoid repeating it on every row.
  // Backend lockReason begins with this text and adds that history is preserved.
  if (summary.lockedReason) {
    const common = noWorkspaceLock(summary);
    const danger = summary.status === 'failed' || summary.status === 'unknown';
    return { text: common ? sidebarText('sidebar.row.readOnly') : sidebarText('sidebar.row.readOnlyReason', { reason: wireLocal(summary.lockedReasonI18n, summary.lockedReason) }),
      tone: danger ? 'danger' : 'attention', dot: danger ? 'danger' : undefined };
  }
  if (summary.terminal) return terminalActivity(summary);
  // Delegated screen work has no row of its own, so its parent shows that it waits, whatever the parent itself is doing.
  const screen = summary.status === 'waiting-approval' ? '' : screenWait(summary.id);
  if (screen) return { text: screen, tone: 'attention', dot: 'warn' };
  // Use the row shimmer alone while replying, stopping or compacting context. Omit the dot.
  if (summary.compacting) return { text: sidebarText(summary.summarizing ? 'sidebar.row.compactSummary' : 'sidebar.row.compactContext'), tone: 'busy' };
  switch (summary.status) {
    case 'running': return { text: sidebarText('sidebar.row.replying'), tone: 'busy' };
    // Distinguish engine questions from approvals in both text and markers. Use a yellow question mark for questions and a yellow ring for approvals.
    case 'waiting-approval': return { text: sidebarText(summary.asking ? 'sidebar.row.askWait' : 'sidebar.row.approvalWait'), tone: 'attention', dot: summary.asking ? 'ask' : 'warn' };
    case 'stopping': return { text: sidebarText('sidebar.row.stopping'), tone: 'busy' };
    case 'failed': return { text: sidebarText('sidebar.row.failed'), tone: 'danger', dot: 'danger' };
    case 'unknown': return { text: sidebarText('sidebar.row.unknown'), tone: 'danger', dot: 'danger' };
    default: break;
  }
  // Waiting for the user to return a browser tab uses the approval attention dot. Running states already returned above.
  const waiting = rowWait(summary.id);
  if (waiting) return { text: waiting, tone: 'attention', dot: 'warn' };
  // Background delegation status
  const background = delegationText(summary);
  if (background) {
    return { text: background, held: summary.held ? sidebarText('sidebar.row.held', { n: summary.held }) : undefined, tone: 'busy',
      dot: 'deleg' };
  }
  // If all remaining requests are held and none queued, use the approval attention marker because the user must release them.
  if (!summary.queued && summary.held) return { text: '', held: sidebarText('sidebar.row.held', { n: summary.held }), tone: 'attention', dot: 'warn' };
  if (summary.queued || summary.held) {
    return { text: summary.queued ? sidebarText('sidebar.row.queued', { n: summary.queued }) : '', held: summary.held ? sidebarText('sidebar.row.held', { n: summary.held }) : undefined, tone: 'queue' };
  }
  if (summary.status === 'interrupted') return { text: sidebarText('sidebar.row.stopped'), tone: 'queue' };
  return null;
}

/**
 * Engine terminal second line shows hook status while the CLI is live or idle text when resting.
 * When closed show only unread results.
 */
function terminalActivity(summary: SessionSummary): { text: string; tone: string; dot?: string } | null {
  // Show live engine terminal status even in hidden workspaces.
  const terminal = allPanes().find(pane => pane.terminal?.sessionId === summary.id)?.terminal;
  if (terminal?.resting) return { text: sidebarText('sidebar.row.resting'), tone: 'queue' };
  if (terminal?.status === 'starting') return { text: sidebarText('sidebar.row.opening'), tone: 'busy', dot: 'live' };
  if (terminal?.status === 'running') {
    if (summary.terminal?.state === 'working') return { text: sidebarText('sidebar.row.working'), tone: 'busy', dot: 'live' };
    if (summary.terminal?.state === 'asking') return { text: sidebarText('sidebar.row.approvalWait'), tone: 'attention', dot: 'warn' };
    return { text: sidebarText('sidebar.row.inputWait'), tone: 'queue' };
  }
  return null;
}

/** An open pane provides the current turn's elapsed time. */
function runningElapsed(sessionId: string): number {
  for (const pane of app.panes) {
    const session = paneSession(pane);
    if (session?.id !== sessionId) continue;
    let turn: (typeof session.turns)[number] | undefined;
    for (let index = session.turns.length - 1; index >= 0; index--) {
      if (BUSY.has(session.turns[index].status)) { turn = session.turns[index]; break; }
    }
    const started = turn?.createdAt ?? runningCompaction(session)?.createdAt;
    if (started) return Math.max(0, Math.floor((Date.now() - Date.parse(started)) / 1000));
  }
  return 0;
}

/** Whether only background delegations or screen work remain after the request finishes. */
function delegOnly(summary: SessionSummary) { return !isBusy(summary) && isWorking(summary); }

/** For open conversations measure from the earliest active delegation start without mutating the request array. */
function delegationElapsed(sessionId: string): number {
  for (const pane of app.panes) {
    const session = paneSession(pane);
    if (session?.id !== sessionId) continue;
    let earliest = Infinity;
    for (const item of session.delegations ?? []) {
      if (item.status !== 'running') continue;
      const started = Date.parse(item.createdAt);
      if (started < earliest) earliest = started;
    }
    if (Number.isFinite(earliest)) return Math.max(0, Math.floor((Date.now() - earliest) / 1000));
  }
  return 0;
}

function secondsSince(at: string | undefined): number {
  const since = Date.parse(at ?? '');
  return Number.isFinite(since) ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : 0;
}

/** Active card elapsed seconds use the request first, then delegation and screen work, otherwise zero. Use summary workingSince outside open panes. */
function cardElapsed(summary: SessionSummary): number {
  const busy = isBusy(summary);
  if (!busy && !delegOnly(summary)) return 0;
  const open = busy ? runningElapsed(summary.id) : delegationElapsed(summary.id);
  // Screen work is a conversation of its own, so its start is not among the records here.
  const screen = busy ? 0 : secondsSince(screenRunning(summary.id).since);
  return Math.max(open || secondsSince(summary.workingSince), screen);
}

function currentSessionId() {
  const pane = focusedPane();
  return pane?.terminal?.sessionId ?? (pane && !pane.showingNew ? pane.sessionId : undefined);
}

/**
 * Mark the focused pane's conversation with the .active background and no chip.
 * Show a small icon for other open panes, including those hidden by width constraints or single-pane view.
 * Apply the same rule to active cards and temporary rows without text chips.
 */
function paneChipHtml(sessionId: string) {
  if (!app.panes.some(pane => (!pane.showingNew && pane.sessionId === sessionId) || pane.terminal?.sessionId === sessionId)) return '';
  if (sessionId === currentSessionId()) return '';
  return paneIconChipHtml();
}
/** Shared conversation and shell row markup for the icon indicating another open pane. */
function paneIconChipHtml() {
  const label = escapeHtml(sidebarText('sidebar.row.chip.openTitle'));
  return `<span class="session-pane-chip session-pane-icon" role="img" title="${label}" aria-label="${label}">${icon('panes', 11, 'ic-inline')}</span>`;
}

/** The conversation tab excludes the project list and project workspaces, matching projectListShowing and scopeProject in projects.ts. */
function chatTabShowing(): boolean { return !projectListShowing() && !app.workspace; }
// Resolve the pane map collapse preference at read and write time so AI commands target the current tab after workspace changes with the sidebar closed.
bindDockScope(() => chatTabShowing() ? 'chat' : 'project');

/** With multiple panes on the conversation tab, even the collapsed map shows open conversations. Skip open chips on active cards only. */
function dockHidesCardChip(): boolean { return chatTabShowing() && Boolean(app.tree) && leaves(app.tree!).length >= 2; }

/** For unknown conversation engines use the Codex mark for display only. */
function engineOf(summary: SessionSummary): EngineId { return engineIdOf(summary.engine); }

function brandHtml(summary: SessionSummary, size: number) {
  // Add >_ beside the engine mark for terminal conversations.
  const term = summary.terminal ? `<span class="session-item-term" title="${escapeHtml(sidebarText('sidebar.row.engineTerminal'))}">&gt;_</span>` : '';
  return `<span class="session-item-brand"${engineOf(summary) === 'codex' ? ` style="--ec: ${engineMarkColor('codex')}"` : ''} aria-hidden="true">${engineBrand(engineOf(summary), size)}</span>${term}`;
}

/** Resolve a worktree's source project by registered source ID, then deepest project containing sourceRoot. Return null outside worktrees. */
function worktreeOrigin(summary: SessionSummary): { project: Project | undefined } | null {
  if (!summary.worktreeId) return null;
  const projects = app.snapshot?.projects ?? [];
  const record = app.snapshot?.worktrees.find(item => item.id === summary.worktreeId);
  const byId = record?.projectId ? projects.find(project => project.id === record.projectId) : undefined;
  const root = record?.sourceRoot ?? summary.sourceRoot;
  return { project: byId ?? (root ? deepestProject(root, projects) : undefined) };
}

/** Omit row ownership if unassigned, unknown to older hosts or already in that project's tab. */
function chipOwner(summary: SessionSummary): Project | undefined {
  if (!hostSupports(GUEST_FEATURE_SESSION_PROJECT)) return undefined;
  const owner = homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees);
  return !owner || owner.id === scopeProject()?.id ? undefined : owner;
}

/** Small owner chip, subject to chipOwner. Repeat it in the title tooltip via projectNote for narrow rows where the chip disappears. */
function projectChipHtml(summary: SessionSummary): string {
  const owner = chipOwner(summary);
  if (!owner) return '';
  const origin = worktreeOrigin(summary);
  const note = origin && origin.project?.id !== owner.id ? sidebarText('sidebar.row.worktreeOrigin', { name: origin.project?.name ?? sidebarText('sidebar.row.notRegistered') }) : '';
  return `<span class="session-project-chip" title="${escapeHtml(sidebarText('sidebar.row.projectChipTitle', { name: owner.name, note }))}">${escapeHtml(owner.name)}</span>`;
}

/** Cache key fragment using raw IDs, names and types of schedules represented by this conversation, computed in schedule-marks.ts before localization. */
function scheduleMarkKey(summary: SessionSummary): string {
  return scheduleMarksOf(summary.id).map(mark => `${mark.id}:${mark.kind}:${mark.name}`).join('\n');
}

/**
 * Small clock on each schedule's representative conversation.
 * Show one tooltip line per schedule and a count beside the clock for multiple schedules.
 */
function scheduledMarkHtml(summary: SessionSummary): string {
  const marks = scheduleMarksOf(summary.id);
  if (!marks.length) return '';
  const title = marks.map(mark => sidebarText(mark.kind === 'same' ? 'sidebar.row.scheduledSameTitle' : 'sidebar.row.scheduledTitle', { name: mark.name })).join('\n');
  const count = marks.length > 1 ? `<span class="session-item-scheduled-count">${marks.length}</span>` : '';
  return `<span class="session-item-scheduled" title="${escapeHtml(title)}">${icon('clock', 12, 'ic-inline')}${count}</span>`;
}



/** Group title and project label alone when a label exists to contain wrapping and clipping within .session-title-box. */
function titleBoxHtml(summary: SessionSummary, title: string, noChip = false): string {
  const titleHtml = `<div class="session-item-title" title="${escapeHtml([title, projectNote(summary)].filter(Boolean).join('\n'))}">${escapeHtml(title)}</div>`;
  const chip = noChip ? '' : projectChipHtml(summary);
  const pill = pillHtml(tagOf(summary.tagId), 'row');
  return chip || pill ? `<span class="session-title-box">${pill}${titleHtml}${chip}</span>` : titleHtml;
}

/** Append the project name to the title tooltip even when .session-project-chip is hidden for lack of space. */
function projectNote(summary: SessionSummary): string {
  const owner = chipOwner(summary);
  return owner ? sidebarText('sidebar.row.projectNote', { name: owner.name }) : '';
}

/** Explain in assignment dialogs and notices that only ownership changes. Instructions follow the unchanged working folder. Worktree paths may lie outside the project. */
function projectScopeNotes(summary: SessionSummary): string[] {
  const origin = worktreeOrigin(summary);
  const where = summary.noFolder ? commonText('common.noWorkFolder')
    : origin
    ? sidebarText('sidebar.row.scopeWorktree', { name: origin.project?.name ?? sidebarText('sidebar.row.notRegistered'), path: summary.projectPath })
    : sidebarText('sidebar.row.scopeOnly', { path: summary.projectPath });
  return [origin ? sidebarText('sidebar.row.scopeChanged', { where }) : where, sidebarText('sidebar.row.scopeRules')];
}

/** Gray out changes and explain why in tooltips for read-only remote access. Leave local behavior unchanged. */
function lockEdit(button: HTMLButtonElement) {
  if (inputOpen()) return;
  button.disabled = true;
  button.title = inputBlockReason();
}

function actionsElement(summary: SessionSummary, item: HTMLElement) {
  const actions = node('div', 'session-item-actions');
  const favorite = node('button', 'session-item-favorite');
  favorite.type = 'button';
  favorite.title = sidebarText(summary.pinned ? 'sidebar.row.favoriteRemove' : 'sidebar.row.favoriteAdd');
  favorite.setAttribute('aria-label', favorite.title);
  favorite.innerHTML = summary.pinned ? icon('star-fill', undefined, 'ic-inline ic-gold') : icon('star', undefined, 'ic-inline');
  favorite.addEventListener('click', event => { event.stopPropagation(); void setPinned(summary, !summary.pinned, item); });
  const move = node('button', 'session-item-move');
  move.type = 'button'; move.title = sidebarText('sidebar.row.moveToFolder'); move.setAttribute('aria-label', move.title);
  move.innerHTML = icon('folder', undefined, 'ic-inline');
  move.addEventListener('click', event => { event.stopPropagation(); showFolderPicker(summary); });
  const rename = node('button', 'session-item-rename');
  rename.type = 'button'; rename.title = commonText('common.rename'); rename.setAttribute('aria-label', rename.title);
  rename.innerHTML = icon('pencil-simple', undefined, 'ic-inline');
  rename.addEventListener('click', event => { event.stopPropagation(); void renameSession(summary); });
  const more = node('button', 'session-item-more');
  more.type = 'button'; more.title = commonText('common.more'); more.setAttribute('aria-label', more.title);
  more.innerHTML = icon('dots-three', undefined, 'ic-inline');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', event => { event.stopPropagation(); openContextMenuFor(item, more); });
  // Lock matching row buttons too since they send the same requests as the menu.
  lockEdit(favorite); lockEdit(move); lockEdit(rename);
  actions.append(favorite, move, rename, more);
  return actions;
}

/** Expose the same sidebar row actions to command-handlers.ts. */
export const sessionCommands = {
  togglePinned: (summary: SessionSummary) => setPinned(summary, !summary.pinned, document.createElement('div')),
  rename: (summary: SessionSummary) => renameSession(summary),
  moveToFolder: (summary: SessionSummary) => showFolderPicker(summary),
  setProject: (summary: SessionSummary) => showProjectPicker(summary),
  relocate: (summary: SessionSummary) => relocateSessionFolder(summary.id),
  relocateNone: (summary: SessionSummary) => relocateSessionFolder(summary.id, { noFolder: true }),
  exportChat: (summary: SessionSummary) => exportSession(summary),
  markRead: async (sessionId: string, through: string) => {
    try {
      const response = await window.lair.request({ kind: 'mark-seen', sessionId, through });
      await refreshAllAfter(response, 'list');
    } catch (reason) { toast(sidebarText('sidebar.row.markReadFailed', { reason: messageOf(reason) })); }
  },
};

function unreadDotHtml(body: HTMLElement, summary: SessionSummary): string {
  if (!summary.unreadOutcome?.answerOnly || summary.openQuestion) return '';
  body.setAttribute('aria-description', sidebarText('sidebar.row.unreadAnswer'));
  return '<span class="session-item-unread-dot" aria-hidden="true"></span>';
}

/** Synchronously check summaries for move blockers (running, attachment checks, compaction or delegation), matching deletion guards. Empty if allowed. */
export function relocateRefusal(summary: SessionSummary): string {
  return deleteRefusal(summary) ? sidebarText('sidebar.relocate.busy') : '';
}

/** Precheck deletion blockers from summaries. Execution rechecks the same conditions. */
export function deleteRefusal(summary: SessionSummary): string {
  if (app.attachmentBusy.has(summary.id) || app.sending.has(summary.id) || app.pending.has(summary.id)) return sidebarText('sidebar.delete.busyAttach');
  if (summary.compacting) return sidebarText(summary.summarizing ? 'sidebar.delete.busySummary' : 'sidebar.delete.busyCompact');
  if (BUSY.has(summary.status)) return sidebarText('sidebar.delete.busyRequest');
  if (summary.delegating) return sidebarText('sidebar.delete.busyDelegation');
  return '';
}

/**
 * Confirm deletion and include a line explaining what remains.
 * Count requests just before confirmation using conversation state containing only the latest request. Show a neutral warning if unavailable.
 */
export async function deleteSession(summary: SessionSummary) {
  if (blockedNotice()) return;
  const refusal = deleteRefusal(summary);
  if (refusal) { toast(refusal, 4000); return; }
  // Prevent overlapping deletions per conversation. Dim only during the pre-confirmation lookup and the confirmed delete request.
  if (deleteBusy.has(summary.id)) return;
  const busy = createBusy(() => document.querySelector<HTMLElement>(`.session-item[data-session-id="${CSS.escape(summary.id)}"]`), { look: 'dim' });
  deleteBusy.set(summary.id, busy);
  try {
    await busy.run(step => deleteSessionFlow(summary, step), { manual: true });
  } finally { deleteBusy.delete(summary.id); }
}

/** Track deletion dimming by conversation ID. Row builders paint it. */
const deleteBusy = new Map<string, Busy>();

async function deleteSessionFlow(summary: SessionSummary, step: BusyStep) {
  // Skip confirmation for empty conversations with no turns, attachments, queue, excluded scenes, draft, children, worktree or conversation folder.
  // Stored drafts may be absent from the UI, but undo restores them too.
  const [{ count, empty }, stay] = await step('', Promise.all([window.lair.sessionState(summary.id, 1)
    .then(state => {
      const session = state.session;
      if (!session) return { count: null, empty: false };
      const count = session.turns.length + (state.olderTurns?.ids.length ?? 0);
      const draft = drafts.get(summary.id);
      const empty = count === 0
        && !session.pendingAttachments?.length && !session.queue?.length && !session.excludedScenes?.length
        && !(draft && (draft.text.trim() || draft.savedText.trim()))
        && !summary.worktreeId && !summary.chatFolderPath
        && !(app.snapshot?.sessions ?? []).some(item => item.parentId === summary.id);
      return { count, empty };
    })
    .catch(() => ({ count: null, empty: false })), trashStay()]));
  // The conversation goes to the trash, so avoid permanent deletion warnings. Older connected computers offer only the undo button.
  const old = stay === 'none';
  const note = stay === 'none' ? sidebarText('sidebar.delete.undoNote') : stay === null ? sidebarText('sidebar.delete.trashKept')
    : stay === undefined ? sidebarText('sidebar.delete.trashNote') : sidebarText('sidebar.delete.trashDays', { n: stay });
  const detail = count === null ? '' : count === 0 ? `${sidebarText('sidebar.delete.empty')}\n` : `${sidebarText('sidebar.delete.count', { n: count })}\n`;
  const body = `${sidebarText('sidebar.delete.name', { title: summary.title.slice(0, 60).replace(/[\uD800-\uDBFF]$/, '') })}\n\n${detail}${note}\n`
    + sidebarText(old ? 'sidebar.delete.keptRecords' : 'sidebar.delete.keptFiles', { engines: (Object.keys(ENGINE_LABELS) as EngineId[]).filter(id => isEngineOn(id, app.snapshot?.engineEnabled)).map(engineDisplayName).join(uiLanguage() === 'en' ? ', ' : '·') })
    // Worktree history remains independent of conversation deletion.
    + (summary.worktreeId ? `\n${sidebarText('sidebar.delete.keptWorktree')}` : '')
    + (summary.chatFolderPath ? `\n${sidebarText('sidebar.delete.keptChatFolder', { path: summary.chatFolderPath })}` : '');
  if (empty ? blockedNotice() : !await confirmDialog({ title: sidebarText('sidebar.delete.title'), body, confirmLabel: commonText('common.delete'), danger: true }) || blockedNotice()) return;
  // Remember panes showing the deleted conversation. Reopen on undo only in panes still showing new chat.
  const shown = app.panes.filter(pane => paneTargetSession(pane) === summary.id).map(pane => pane.id);
  const deleted = await step('', editSessions([{ kind: 'delete-session', sessionId: summary.id }], sidebarText('sidebar.delete.failed')));
  if (!deleted) return;
  // Fetch after switching panes to new chat so the follow scope avoids querying the deleted conversation again.
  onSessionDeleted();
  toast(sidebarText(old ? 'sidebar.delete.done' : 'sidebar.delete.trashed', { title: summary.title.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') }), UNDO_TOAST_MS, undefined, { label: sidebarText('sidebar.delete.undo'), run: () => { void undoDelete(summary.id, shown); } });
}

/** Undo notice duration. Afterward the conversation can still be restored from the trash in Data settings. */
const UNDO_TOAST_MS = 10_000;

/** Restore the recently deleted conversation and reopen in its previous pane if still showing new chat. */
async function undoDelete(sessionId: string, shown: string[]) {
  let restored = false;
  await metadata(async () => {
    await window.lair.request({ kind: 'undo-delete-session', sessionId });
    restored = true;
  }, sidebarText('sidebar.delete.undoFailed'));
  if (!restored) return;
  // If the pane closed, use normal opening rules (focused pane).
  const back = app.panes.filter(pane => shown.includes(pane.id) && pane.showingNew);
  for (const pane of back) openSession(sessionId, pane, 'human');
  if (shown.length && shown.every(id => !app.panes.some(pane => pane.id === id)) && !app.panes.some(pane => !pane.showingNew && pane.sessionId === sessionId)) openSession(sessionId, undefined, 'human');
  // Restored conversation attachment copies leave the unused file list.
  onSessionDeleted();
  toast(sidebarText('sidebar.delete.undone'), 3000);
}

/** Export a conversation as Markdown. */
async function exportSession(summary: SessionSummary) {
  // The OS save dialog appears first. Suppress concurrent exports of the same conversation without an indicator.
  if (exporting.has(summary.id)) return;
  exporting.add(summary.id);
  try {
    const saved = await window.lair.exportSession(summary.id);
    if (saved) toast(sidebarText('sidebar.export.done', { path: saved.path }), 8000);
  } catch (reason) { toast(sidebarText('sidebar.export.failed', { reason: messageOf(reason) }), 10_000); } finally { exporting.delete(summary.id); }
}

/** Conversation IDs being exported. */
const exporting = new Set<string>();

/** Open a list selection and close the sidebar. For notifications jump to the turn in the pane showing the conversation. */
export function openListedSession(sessionId: string, fromSidebar = false, onOpened?: (pane: Pane) => void) {
  if (app.backendUnavailable || app.creating) return;
  // A conversation missing from the old list may be open in another set. Retry normal lookup after the first merge.
  if (openingPick) {
    const pane = focusedPane();
    openingPick.selected = {
      pane, before: pane.sessionId,
      run() {
        if (app.snapshot?.sessions.some(item => item.id === sessionId)) openListedSession(sessionId, fromSidebar, onOpened);
      },
    };
    return;
  }
  // Notifications target the actual pane even after automatic placement following peek view. openSession handles switching sets.
  const placed = onOpened && (paneShowing(sessionId) || heldInOtherSet(sessionId));
  if (!fromSidebar || placed || !tryPeek(sessionId, onOpened ? 'attention' : 'sidebar')) {
    openSession(sessionId, undefined, 'human');
  } else if (onOpened) {
    document.dispatchEvent(new CustomEvent('lair:pane-change'));
  }
  closeSidebarAfterPick();
  if (onOpened) {
    const pane = focusedPane();
    if (paneTargetSession(pane) === sessionId) onOpened(pane);
  }
}

function wireOpen(body: HTMLElement, summary: SessionSummary) {
  const open = () => openListedSession(summary.id, true);
  body.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault(); open();
  });
}

// Body clicks alone can miss row opens after redraws, 2px drags or clicks in row padding.
const PRESS_SLOP_PX = 6;
const PRESS_DRAG_MS = 500;
let rowPress: { sessionId: string; x: number; y: number; at: number } | null = null;

function rowAt(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  if (target.closest('button, a, input')) return null;
  return target.closest<HTMLElement>('.session-item[data-session-id]');
}

function finishRowPress(point: { clientX: number; clientY: number }, maxMs = Infinity, slop = PRESS_SLOP_PX) {
  const press = rowPress;
  rowPress = null;
  // Verify the conversation still exists because opening one deleted elsewhere after pressing would switch the viewed pane.
  if (press && performance.now() - press.at <= maxMs
    && Math.hypot(point.clientX - press.x, point.clientY - press.y) <= slop
    && app.snapshot?.sessions.some(item => item.id === press.sessionId)) {
    openListedSession(press.sessionId, true);
  }
}

function wireRowOpen(list: HTMLElement) {
  list.addEventListener('click', event => {
    // Mouse pointerup already handled opening. A second open would render twice.
    if ((event as PointerEvent).pointerType === 'mouse') return;
    const row = rowAt(event.target);
    if (row) openListedSession(row.dataset.sessionId!, true);
  });
  window.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button === 0 && event.target instanceof Node && list.contains(event.target)) {
      const row = rowAt(event.target);
      rowPress = row ? { sessionId: row.dataset.sessionId!, x: event.clientX, y: event.clientY, at: performance.now() } : null;
    } else {
      rowPress = null;
    }
  }, true);
  window.addEventListener('pointerup', event => {
    if (event.button !== 0) return;
    const sameRow = rowAt(event.target)?.dataset.sessionId === rowPress?.sessionId;
    finishRowPress(event, Infinity, sameRow ? Infinity : PRESS_SLOP_PX);
  }, true);
  // Once dragged far enough, releasing back at the start still does not count as a click.
  window.addEventListener('dragover', event => {
    if (rowPress && Math.hypot(event.clientX - rowPress.x, event.clientY - rowPress.y) > PRESS_SLOP_PX) rowPress = null;
  }, true);
  window.addEventListener('contextmenu', () => { rowPress = null; }, true);
}

function wireDrag(item: HTMLElement, summary: SessionSummary) {
  item.draggable = true;
  let dimTimer: number | undefined;
  item.addEventListener('dragstart', event => {
    // Prevent read-only remote drags because the host rejects folder moves.
    if (!inputOpen()) { event.preventDefault(); const reason = inputBlockReason(); if (reason) toast(reason, 3500); return; }
    event.dataTransfer?.setData(DRAG_TYPE, summary.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      startSessionDrag(summary.id, Boolean(summary.terminal));
    }
    // Build eligible parent IDs once at drag start for middle-band attachment. Running conversations cannot attach, so leave the set empty and allow only folder drops.
    attachDrag = { sourceId: summary.id, parentIds: moveBusyReason(summary) ? new Set() : attachableParentIds(summary) };
    // Keep the row opaque while the browser captures its drag image immediately after this handler. Dim the original on the next tick.
    item.classList.add('drag-snapshot');
    dimTimer = window.setTimeout(() => {
      dimTimer = undefined;
      item.classList.remove('drag-snapshot');
      item.classList.add('dragging');
    }, 0);
  });
  item.addEventListener('dragend', event => {
    if (dimTimer !== undefined) { window.clearTimeout(dimTimer); dimTimer = undefined; }
    item.classList.remove('drag-snapshot', 'dragging');
    endAttachDrag();
    endSessionDrag();
    finishRowPress(event, PRESS_DRAG_MS);
  });
}

/** Track the dragged conversation and eligible parent IDs from drag start until dragend. dragover only queries this set. */
let attachDrag: { sourceId: string; parentIds: Set<string> } | null = null;
let attachHover: HTMLElement | null = null;

function clearAttachHover() {
  attachHover?.classList.remove('drop-attach');
  attachHover = null;
}

function endAttachDrag() {
  clearAttachHover();
  attachDrag = null;
}

/** Attachment requires an active drag, an eligible row ID under the pointer and a hit in the middle 50% of row height. Use only set lookup. */
function attachRowAt(event: DragEvent): HTMLElement | null {
  if (!attachDrag || !(event.target instanceof Element)) return null;
  const row = event.target.closest<HTMLElement>('.session-item[data-session-id]');
  if (!row || !row.dataset.sessionId || !attachDrag.parentIds.has(row.dataset.sessionId)) return null;
  const rect = row.getBoundingClientRect();
  const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0;
  return ratio >= 0.25 && ratio <= 0.75 ? row : null;
}

/**
 * Delegate child attachment to a capture listener on the list. Intercept and stop propagation before the .folder-section listener only within the middle band.
 * Allow normal folder drops elsewhere. The single list and listener share the app lifetime.
 */
function wireAttachDrop(list: HTMLElement) {
  list.addEventListener('dragover', event => {
    const row = attachRowAt(event);
    if (!row) { clearAttachHover(); return; }
    event.preventDefault(); event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (attachHover !== row) { clearAttachHover(); attachHover = row; row.classList.add('drop-attach'); }
    row.closest('.folder-section.drop-target')?.classList.remove('drop-target');
  }, true);
  list.addEventListener('dragleave', event => {
    if (attachHover && !(event.relatedTarget instanceof Node && attachHover.contains(event.relatedTarget))) clearAttachHover();
  }, true);
  list.addEventListener('drop', event => {
    const row = attachRowAt(event);
    const source = attachDrag?.sourceId;
    clearAttachHover();
    if (!row || !source) return;
    event.preventDefault(); event.stopPropagation();
    attachDrag = null;
    const parentId = row.dataset.sessionId!;
    const summary = app.snapshot?.sessions.find(item => item.id === source);
    if (!inputOpen() || !summary) return;
    rowPress = null;
    void setParent(summary, parentId);
  }, true);
}

/** Reuse an absolute date formatter for row tooltips. With options, toLocaleDateString constructs one per call, costing about 25ms for 261 rows at 4x slowdown.
 * Clear on each renderSidebar pass so new rows reflect language and system time zone changes. */
let absoluteFormat: { locale: string; format: Intl.DateTimeFormat } | null = null;
const ABSOLUTE_OPTIONS: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
function absoluteTime(updatedAt: string): string {
  const date = new Date(updatedAt);
  const locale = uiLocale();
  // Intl throws RangeError for invalid dates. Preserve the previous Invalid Date fallback.
  if (Number.isNaN(date.getTime())) return date.toLocaleDateString(locale, ABSOLUTE_OPTIONS);
  if (absoluteFormat?.locale !== locale) absoluteFormat = { locale, format: new Intl.DateTimeFormat(locale, ABSOLUTE_OPTIONS) };
  return absoluteFormat.format.format(date);
}

/** Compute a shared owner once per group by chipOwner ID rather than name. Return undefined for empty groups, missing owners or mismatches. */
function groupProjectOf(members: SessionSummary[]): Project | undefined {
  let found: Project | undefined;
  for (const summary of members) {
    const owner = chipOwner(summary);
    if (!owner || (found && found.id !== owner.id)) return undefined;
    found = owner;
  }
  return found;
}

/** noChip omits row project chips when the group header already names the project. */
function sessionRow(summary: SessionSummary, shadow = false, noChip = false): HTMLElement {
  const item = node('div');
  item.dataset.sessionId = summary.id;
  item.dataset.updatedAt = summary.updatedAt;
  item.style.setProperty('--ec', `var(--engine-${engineOf(summary)})`);
  item.style.setProperty('--ec-rail', `var(--engine-${engineOf(summary)})`);
  const isActive = summary.id === currentSessionId();
  const title = summary.title || sidebarText('sidebar.row.untitled');
  const body = node('div', 'session-item-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  body.setAttribute('aria-label', sidebarText('sidebar.row.openAria', { title }));
  const star = summary.pinned ? `<span class="session-item-star" aria-label="${escapeHtml(sidebarText('sidebar.row.favoriteAria'))}">${icon('star-fill', undefined, 'ic-inline')}</span>` : '';
  if (shadow) {
    item.className = `session-item session-item-shadow is-single-line${isActive ? ' active' : ''}${summary.pinned ? ' favorite' : ''}`;
    // Apply dimming after assigning className to avoid clearing it.
    deleteBusy.get(summary.id)?.paint(item);
    setConvColorAttr(item, tagOf(summary.tagId)?.color);
    body.title = sidebarText('sidebar.row.shadowTitle');
    // Show a small dot in the right time slot while replying. Leave it empty for approval and grace rows since approvals have a left dot.
    const tail = isRowWorking(summary) ? runDotHtml(summary) : '';
    body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1">${summary.status === 'waiting-approval' ? `<span class="session-item-shadow-dot ${summary.asking ? 'is-ask' : 'is-wait'}" aria-hidden="true">${summary.asking ? icon('question', 12) : ''}</span>` : ''}${brandHtml(summary, 13)}${pillHtml(tagOf(summary.tagId), 'row')}<div class="session-item-title">${escapeHtml(title)}</div>${star}</div>${tail}</div>`;
    item.append(body);
    wireOpen(body, summary);
    wireDrag(item, summary);
    return item;
  }
  const activity = activityOf(summary);
  item.className = `session-item${isActive ? ' active' : ''}${isBusy(summary) ? ' busy' : ''}${summary.pinned ? ' favorite' : ''}${activity ? '' : ' is-single-line'}`;
  // Apply dimming after assigning className to avoid clearing it.
  deleteBusy.get(summary.id)?.paint(item);
  setConvColorAttr(item, tagOf(summary.tagId)?.color);
  const absolute = absoluteTime(summary.updatedAt);
  // Show a reply dot in the time slot when working with a start time. Otherwise show relative time.
  const workingSince = rowWorkingSince(summary);
  const unreadDot = !activity && !workingSince ? unreadDotHtml(body, summary) : '';
  const timeHtml = workingSince ? runDotHtml(summary) : `${unreadDot}<span class="session-item-reltime" title="${escapeHtml(absolute)}">${escapeHtml(formatRelativeTime(summary.updatedAt))}</span>`;
  body.title = [absolute, summary.noFolder ? commonText('common.noWorkFolder') : summary.projectPath ? folderTitle(summary.projectPath) : '', (summary.lockedReason ? noWorkspaceLock(summary) : false) ? wireLocal(summary.lockedReasonI18n, summary.lockedReason ?? '') : '', projectNote(summary)].filter(Boolean).join(' · ');
  const heldText = activity?.held ? `${activity.text ? '·' : ''}<span class="session-item-activity-held">${escapeHtml(activity.held)}</span>` : '';
  const secondary = activity
    ? `<span class="session-item-activity tone-${activity.tone}"><span class="session-item-activity-text">${escapeHtml(activity.text)}${heldText}</span></span>`
    : '<span class="session-item-activity is-empty" aria-hidden="true"></span>';
  const dot = activity?.dot ? `<span class="session-item-sdot sdot-${activity.dot}" aria-hidden="true">${activity.dot === 'ask' ? icon('question', 12) : activity.dot === 'danger' ? icon('exclamation-mark', 12) : ''}</span>` : '';
  body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1">${brandHtml(summary, 13)}${scheduledMarkHtml(summary)}${titleBoxHtml(summary, title, noChip)}${star}</div><span class="session-item-time-cell">${paneChipHtml(summary.id)}${timeHtml}</span></div><div class="session-item-row session-item-row-secondary">${secondary}${dot}</div>`;
  if (isActive) body.setAttribute('aria-current', 'true');
  item.append(body, actionsElement(summary, item));
  wireOpen(body, summary);
  wireDrag(item, summary);
  return item;
}

/**
 * Temporary rows at the top reuse normal engine icons, activity indicators and open chips.
 * Show only the temporary conversation label and model name in place of the title. Omit request text and title. The trailing X opens end confirmation.
 */
function temporaryRow(summary: SessionSummary): HTMLElement {
  const item = node('div');
  item.dataset.sessionId = summary.id;
  item.dataset.updatedAt = summary.updatedAt;
  item.style.setProperty('--ec', `var(--engine-${engineOf(summary)})`);
  item.style.setProperty('--ec-rail', `var(--engine-${engineOf(summary)})`);
  const activity = activityOf(summary);
  item.className = `session-item session-item-temporary${summary.id === currentSessionId() ? ' active' : ''}${isBusy(summary) ? ' busy' : ''}${activity ? '' : ' is-single-line'}`;
  // Apply dimming after assigning className to avoid clearing it.
  deleteBusy.get(summary.id)?.paint(item);
  const title = sidebarText('sidebar.temp.title', { model: modelLabel(engineOf(summary), summary.model) });
  const body = node('div', 'session-item-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  body.setAttribute('aria-label', sidebarText('sidebar.temp.openAria', { title }));
  body.title = sidebarText('sidebar.temp.hint');
  const unreadDot = !activity && !rowWorkingSince(summary) ? unreadDotHtml(body, summary) : '';
  const secondary = activity
    ? `<span class="session-item-activity tone-${activity.tone}"><span class="session-item-activity-text">${escapeHtml(activity.text)}</span></span>`
    : '<span class="session-item-activity is-empty" aria-hidden="true"></span>';
  const dot = activity?.dot ? `<span class="session-item-sdot sdot-${activity.dot}" aria-hidden="true">${activity.dot === 'ask' ? icon('question', 12) : activity.dot === 'danger' ? icon('exclamation-mark', 12) : ''}</span>` : '';
  body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1">${brandHtml(summary, 13)}<div class="session-item-title">${escapeHtml(title)}</div></div>`
    + `<span class="session-item-time-cell">${paneChipHtml(summary.id)}${unreadDot}</span></div><div class="session-item-row session-item-row-secondary">${secondary}${dot}</div>`;
  const actions = node('div', 'session-item-actions');
  const end = node('button', 'session-item-delete');
  end.type = 'button'; end.title = sidebarText('sidebar.temp.end'); end.setAttribute('aria-label', end.title);
  end.innerHTML = icon('x', undefined, 'ic-inline');
  end.addEventListener('click', event => { event.stopPropagation(); void endTemporary(summary.id); });
  const more = node('button', 'session-item-more');
  more.type = 'button';
  more.title = commonText('common.more');
  more.setAttribute('aria-label', more.title);
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.innerHTML = icon('dots-three', undefined, 'ic-inline');
  more.addEventListener('click', event => { event.stopPropagation(); openContextMenuFor(item, more); });
  actions.append(end, more);
  item.append(body, actions);
  wireOpen(body, summary);
  return item;
}

/** Show above the list only when temporary conversations exist. Reuse the open terminal and date group header. */
function temporaryBlocks(): Block[] {
  const rows = temporarySessions();
  if (!rows.length) return [];
  // Include any new temporaryRow inputs in this content key too.
  return labeledBody('temp', sidebarText('sidebar.temp.group'), rows.map(summary => ({
    key: `temp:${summary.id}`,
    content: JSON.stringify([summary, modelLabel(engineOf(summary), summary.model), terminalPart(summary), uiLanguage(), rowWait(summary.id)]),
    make: () => temporaryRow(summary),
  })));
}

/** Temporary row appearance key. Redraw the list when rows change. */
function temporaryShape() {
  return temporarySessions().map(summary => [summary.id, summary.model, summary.engine, summary.status, summary.compacting, summary.queued, summary.updatedAt, rowWait(summary.id), summary.unreadOutcome?.answerOnly]);
}

/** Expanded branch groups by rootId. Collapsed groups show only the most recently used conversation. */
const expandedBundles = new Set<string>();

/** Share branch keys and grouping between the lower list and active work. */
function bundleKeyOf(summary: SessionSummary) { return summary.branch?.rootId ?? summary.id; }
function splitBundles(sessions: SessionSummary[]) {
  const bundles = new Map<string, SessionSummary[]>();
  for (const summary of sessions) {
    const key = bundleKeyOf(summary);
    bundles.set(key, [...(bundles.get(key) ?? []), summary]);
  }
  return bundles;
}

/** Share branch chip appearance and expansion state between the lower list and active work. */
/** hidden counts actually collapsed rows when pending cards appear separately as in active work. Default to the branch count as in the lower list. */
function bundleChip(key: string, members: SessionSummary[], hidden?: number) {
  const open = expandedBundles.has(key);
  const branches = members.filter(item => item.branch).length;
  const chip = node('button', `session-branch-chip${open ? ' is-open' : ''}`, sidebarText('sidebar.bundle.chip', { n: !open && hidden !== undefined ? hidden : branches }));
  chip.type = 'button';
  chip.setAttribute('aria-expanded', String(open));
  chip.title = open ? sidebarText('sidebar.bundle.collapse') : hidden !== undefined ? sidebarText('sidebar.bundle.hidden', { n: hidden }) : sidebarText('sidebar.bundle.branched', { n: members.length });
  chip.addEventListener('click', event => {
    event.stopPropagation();
    if (expandedBundles.has(key)) expandedBundles.delete(key); else expandedBundles.add(key);
    renderSidebar();
  });
  chip.addEventListener('keydown', event => { event.stopPropagation(); });
  return chip;
}

/** Include chip inputs (expansion, branch count, group size and hidden count) in row and card keys. Return null without a chip. */
type ChipSpec = { key: string; members: SessionSummary[]; hidden?: number };
function chipPart(chip: ChipSpec | null) {
  return chip ? [chip.key, expandedBundles.has(chip.key), chip.members.filter(item => item.branch).length, chip.members.length, chip.hidden ?? null] : null;
}

/** Child tree row inputs. level controls indentation (zero for ordinary rows, relative below collapsed groups). depth is absolute in tree.nested for deep markers. */
type SubSpec = { level: number; depth: number };

/** Engine terminal pane state read by terminalActivity only for terminal conversations. */
function terminalPart(summary: SessionSummary) {
  if (!summary.terminal) return null;
  const terminal = allPanes().find(pane => pane.terminal?.sessionId === summary.id)?.terminal;
  return terminal ? [terminal.status, Boolean(terminal.resting)] : 0;
}

// Delta restoration reuses summary objects. Compare non-summary values separately.
const rowKeys = new WeakMap<SessionSummary, {
  context: number; tag: string | null; schedule: string; waiting: string; screens: string;
  level?: number; depth?: number; noChip: boolean; content: string;
}>();
let rowContext = '';
let rowRevision = 0;

/**
 * Include every row builder input in conversation row and card content keys.
 * Exclude active state and pane chips handled by applySelection. refreshTimeTexts maintains relative and elapsed times.
 *
 * Add new inputs from sessionRow, activeCard, actionsElement, activityOf, projectChipHtml and titleBoxHtml here too to prevent stale rows.
 * Inputs include the full summary, language, edit lock (inputOpen and inputBlockReason), project support, engine terminal pane state, project chip and scope details (owner and worktree source),
 * working folder lock and description (folderTitle), branch chip, shadow and branch child flags, active elapsed visibility, delegation grace card state, child level,
 * schedule clock (scheduleMarkKey with representative schedule IDs, names and types if any), isRowWorking and workingSince. Exclude elapsed text.
 */
function rowContent(summary: SessionSummary, extra: { shadow?: boolean; child?: boolean; chip?: ChipSpec | null; elapsed?: boolean; grace?: boolean; sub?: SubSpec; noChip?: boolean }) {
  // Always read dynamic card, shadow, terminal and branch group properties.
  const reusable = !extra.chip && !extra.child && !extra.shadow && !summary.terminal && extra.elapsed === undefined;
  const tag = tagKey(tagOf(summary.tagId)), schedule = scheduleMarkKey(summary), waiting = rowWait(summary.id), screens = JSON.stringify(screenRunning(summary.id));
  const level = extra.sub?.level, depth = extra.sub?.depth, noChip = Boolean(extra.noChip);
  const prior = reusable && rowKeys.get(summary);
  if (prior && prior.context === rowRevision && prior.tag === tag
    && prior.schedule === schedule && prior.waiting === waiting && prior.screens === screens && prior.level === level && prior.depth === depth
    && prior.noChip === noChip) return prior.content;
  const owner = chipOwner(summary);
  const origin = worktreeOrigin(summary);
  const content = JSON.stringify([summary, uiLanguage(), uiLocale(), inputOpen(), inputBlockReason(), hostSupports(GUEST_FEATURE_SESSION_PROJECT), terminalPart(summary),
    owner ? [owner.id, owner.name, owner.path] : null, tag, origin ? [origin.project?.id ?? null, origin.project?.name ?? null] : null, noWorkspaceLock(summary),
    summary.projectPath ? folderTitle(summary.projectPath) : '', Boolean(extra.shadow), Boolean(extra.child), chipPart(extra.chip ?? null), Boolean(extra.elapsed), Boolean(extra.grace),
    extra.sub ? [extra.sub.level, extra.sub.depth] : null, noChip, schedule, isRowWorking(summary), summary.workingSince ?? null,
    // Include pending tab returns and screen work separately since they come from outside the summary. Refresh the row when they change.
    waiting, screens, summary.unreadOutcome?.answerOnly]);
  if (reusable) rowKeys.set(summary, { context: rowRevision, tag, schedule, waiting, screens, level, depth, noChip, content });
  return content;
}

function listRowBlock(summary: SessionSummary, shadow: boolean, chip: ChipSpec | null, child = false, sub?: SubSpec, noChip = false): Block {
  // Build the content key only for rows that are drawn. Long lists read it for the visible range alone.
  let content: string | undefined;
  // Match the single-line condition in sessionRow because row height depends on it.
  const single = shadow || !activityOf(summary);
  return {
    key: `${sub?.level ? 'sub' : child ? 'child' : shadow ? 'shadow' : 'row'}:${summary.id}`,
    get content() { return content ??= rowContent(summary, { shadow, child, chip, sub, noChip }); },
    size: single ? 'single' : 'double',
    guess: single ? 40 : 48,
    sessionId: summary.id,
    make: () => {
      const row = sessionRow(summary, shadow, noChip);
      if (child) row.classList.add('session-branch-child');
      if (sub && sub.depth >= 4) {
        // From absolute depth four, indicate depth with a left vertical line and absolute number regardless of relative level.
        row.classList.add('session-sub-deep');
        const depthMark = document.createElement('span');
        depthMark.className = 'session-sub-depth';
        depthMark.textContent = String(sub.depth);
        const depthLabel = sidebarText('sidebar.sub.depthAria', { level: sub.depth });
        depthMark.title = depthLabel;
        depthMark.setAttribute('aria-label', depthLabel);
        row.querySelector('.session-item-r1')?.prepend(depthMark);
      }
      if (sub?.level) {
        // Indent by relative level up to three.
        row.classList.add(`session-sub-l${Math.min(sub.level, 3)}`);
        row.querySelector('.session-item-body')?.setAttribute('aria-label', sidebarText('sidebar.sub.openAria', { title: summary.title || sidebarText('sidebar.row.untitled') }));
      }
      if (chip) row.querySelector('.session-item-r1')?.append(bundleChip(chip.key, chip.members));
      return row;
    },
  };
}

// Keep only the previous list's per-group order and tree. Update order may change while creation order stays the same.
type OrderedGroup = { members: SessionSummary[]; positions: Map<string, number>; tree: SubTree };
let previousGroups = new Map<string, OrderedGroup>();

function orderedGroup(sessions: SessionSummary[], prior?: OrderedGroup): OrderedGroup {
  if (prior && prior.members.length === sessions.length) {
    let members = prior.members;
    let dirtyParents: Set<string> | undefined;
    let valid = true;
    for (const row of sessions) {
      const pos = prior.positions.get(row.id);
      if (pos === undefined) { valid = false; break; }
      const old = prior.members[pos];
      if (old === row) continue;
      if (old.parentId !== row.parentId || (old.createdAt || old.updatedAt) !== (row.createdAt || row.updatedAt)) {
        valid = false;
        break;
      }
      if (members === prior.members) members = members.slice();
      members[pos] = row;
      if (row.parentId && prior.tree.nested.has(row.id)) (dirtyParents ??= new Set()).add(row.parentId);
    }
    if (valid) {
      let tree = prior.tree;
      if (dirtyParents) {
        // Refresh child array summary references too. Visit each parent once even when multiple siblings change together.
        tree = { ...tree, children: new Map(tree.children) };
        for (const id of dirtyParents) {
          tree.children.set(id, tree.children.get(id)!.map(child => members[prior.positions.get(child.id)!]));
        }
      }
      return { members, positions: prior.positions, tree };
    }
  }
  const members = sessions.sort(byListOrder);
  return { members, positions: new Map(members.map((row, i) => [row.id, i])), tree: buildSubTree(members) };
}

/**
 * Build row blocks within one list. For each rootId (original conversation and all branches including nested ones), show only the most recently used conversation in this list
 * with a branch count that expands the group on click. Leave unrelated conversations unchanged. Count each conversation independently of grouping.
 */
function sessionRowBlocks(sessions: SessionSummary[], shadows: Set<string>, tree: SubTree, noChip = false): Block[] {
  const blocks: Block[] = [];
  // Exclude children with a parent in this list from branch groups and show them only beneath their parent.
  // When splitting by date or similar buckets, pass the tree built before splitting. Children appear in their top ancestor's bucket.
  const roots = tree.nested.size ? sessions.filter(summary => !tree.nested.has(summary.id)) : sessions;
  const bundles = splitBundles(roots);
  const placed = new Set<string>();
  /** One row and its descendants. base is the absolute depth displayed as zero. Indent descendants by absolute depth minus base. */
  const pushRow = (summary: SessionSummary, chip: ChipSpec | null, child: boolean, level: number, base = 0) => {
    const kids = tree.children.get(summary.id);
    // Pass absolute depth for child markers even at relative level zero.
    const absDepth = tree.nested.get(summary.id);
    blocks.push(listRowBlock(summary, shadows.has(summary.id), chip, child, absDepth !== undefined ? { level, depth: absDepth } : undefined, noChip));
    if (kids) for (const kid of kids) pushRow(kid, null, false, tree.nested.get(kid.id)! - base, base);
  };
  /** Show children of hidden rows in collapsed branch groups as ordinary rows so they remain discoverable. Indent their descendants relatively. */
  const pushOrphans = (summary: SessionSummary) => {
    for (const kid of tree.children.get(summary.id) ?? []) pushRow(kid, null, false, 0, tree.nested.get(kid.id)!);
  };
  for (const summary of roots) {
    const key = bundleKeyOf(summary);
    const members = bundles.get(key)!;
    if (members.length < 2) { pushRow(summary, null, false, 0); continue; }
    if (placed.has(key)) continue;
    placed.add(key);
    const latest = members.reduce((best, item) => byListOrder(item, best) < 0 ? item : best);
    pushRow(latest, { key, members }, false, 0);
    const others = members.filter(item => item !== latest);
    if (expandedBundles.has(key)) {
      for (const other of others.sort(byListOrder)) pushRow(other, null, true, 0);
    } else if (tree.nested.size) {
      for (const other of others) pushOrphans(other);
    }
  }
  return blocks;
}

/** Share active card elapsed text between card creation and text-only updates. */
function elapsedText(summary: SessionSummary, elapsed: number) {
  const text = formatElapsed(elapsed);
  if (delegOnly(summary)) return { title: `${delegationText(summary)} (${text})`, tail: `· ${text}` };
  return { title: `${sidebarText(summary.summarizing ? 'sidebar.active.summarizing' : summary.compacting ? 'sidebar.active.compacting' : 'sidebar.active.replying')} (${text})`, tail: `· ${text}` };
}

function activeCard(summary: SessionSummary): HTMLElement {
  const item = node('div');
  item.dataset.sessionId = summary.id;
  item.dataset.updatedAt = summary.updatedAt;
  // Use work-deleg when only delegations run and static work-grace while awaiting results after completion.
  const grace = !isWorking(summary) && delegGrace.has(summary.id);
  // Set neutral grace colors here since inline variables override work-grace styles. Keep the engine-colored rail.
  item.style.setProperty('--ec', grace ? 'var(--text-tertiary)' : `var(--engine-${engineOf(summary)})`);
  item.style.setProperty('--ec-rail', `var(--engine-${engineOf(summary)})`);
  const waiting = summary.status === 'waiting-approval';
  const screen = waiting ? '' : screenWait(summary.id);
  const deleg = delegOnly(summary);
  const screens = screenRunning(summary.id).n;
  item.className = `session-item session-active-card${summary.id === currentSessionId() ? ' active' : ''}${waiting || grace ? '' : ' busy'}${summary.pinned ? ' favorite' : ''} ${grace ? 'work-grace' : deleg ? 'work-deleg' : 'work-turn'}`;
  // Apply dimming after assigning className to avoid clearing it.
  deleteBusy.get(summary.id)?.paint(item);
  const title = summary.title || sidebarText('sidebar.row.untitled');
  const elapsed = cardElapsed(summary);
  const shown = elapsed > 0 ? elapsedText(summary, elapsed) : null;
  // Append a count for queued requests.
  const statusKey = summary.summarizing ? 'sidebar.active.summarizing' : summary.compacting ? 'sidebar.active.compacting' : waiting ? summary.asking ? 'sidebar.row.askWait' : 'sidebar.row.approvalWait' : summary.status === 'stopping' ? 'sidebar.row.stopping' : 'sidebar.row.replying';
  const queuedTail = summary.queued ? ` · ${sidebarText('sidebar.row.queued', { n: summary.queued })}` : '';
  // Delegation-only cards already show delegation status, so omit the trailing delegation count. Show the held count here.
  const heldTail = summary.held ? ` · ${sidebarText('sidebar.row.held', { n: summary.held })}` : '';
  const statusText = screen || (grace ? sidebarText('sidebar.active.delegDone')
    : deleg ? `${delegationText(summary)}${queuedTail}${heldTail}`
    : `${sidebarText(statusKey)}${queuedTail}${summary.delegating ? ` · ${sidebarText('sidebar.active.delegating', { n: summary.delegating })}` : ''}${screens ? ` · ${sidebarText('sidebar.active.screen', { n: screens })}` : ''}`);
  const body = node('div', 'session-active-body');
  body.tabIndex = 0; body.setAttribute('role', 'button'); body.setAttribute('aria-label', sidebarText('sidebar.row.openAria', { title }));
  body.title = [shown ? shown.title : statusText, projectNote(summary)].filter(Boolean).join(' · ');
  const star = summary.pinned ? `<span class="session-item-star" aria-label="${escapeHtml(sidebarText('sidebar.row.favoriteAria'))}">${icon('star-fill', undefined, 'ic-inline')}</span>` : '';
  const tail = shown ? `<span class="session-active-tail">${escapeHtml(shown.tail)}</span>` : '';
  body.innerHTML = `<div class="session-active-badge">${brandHtml(summary, 14)}</div><div class="session-active-col"><div class="session-active-title-row">${scheduledMarkHtml(summary)}${titleBoxHtml(summary, title)}${star}${dockHidesCardChip() ? '' : paneChipHtml(summary.id)}</div><div class="session-active-meta"><span class="session-active-st${grace ? ' session-active-st-grace' : ''}">${statusText}</span>${tail}</div></div>`;
  // Add shimmer only to active cards except pending approvals. isRowWorking in the content key rebuilds cards on start and finish.
  if (isRowWorking(summary)) item.append(sweepElement());
  item.append(body, actionsElement(summary, item));
  wireOpen(body, summary);
  wireDrag(item, summary);
  return item;
}

/** Date header and body blocks. scope distinguishes direct groups without folders (list) from groups under unfiled. */
function dateGroupBlocks({ members: ordered, tree }: OrderedGroup, shadows: Set<string>, scope: string, noChip = false): Block[] {
  const blocks: Block[] = [];
  const buckets = new Map<DateBucketCode, SessionSummary[]>(DATE_BUCKET_ORDER.map(code => [code, []]));
  // Build the tree before splitting by date. Bucket only top-level rows so their order determines placement and children render beneath them.
  for (const summary of ordered) if (!tree.nested.has(summary.id)) buckets.get(dateBucket(summary.createdAt || summary.updatedAt))!.push(summary);
  for (const code of DATE_BUCKET_ORDER) {
    const sessions = buckets.get(code)!;
    if (!sessions.length) continue;
    blocks.push(...labeledBody(`date:${scope}:${code}`, dateBucketLabel(code), sessionRowBlocks(sessions, shadows, tree, noChip)));
  }
  return blocks;
}

/** Group header content key. Keep collapsed state last for toggle to update. */
function groupHeaderContent(key: string, label: string, kind: string, shown: number, total: number, attention: number, folder: SessionFolder | undefined, projectTail: string, isCollapsed: boolean) {
  // Add any new groupHeader inputs here too. total captures sessions.length for folder deletion confirmation.
  return JSON.stringify([key, label, kind, shown, total, attention, folder ?? null, inputOpen(), inputBlockReason(), uiLanguage(), projectTail, isCollapsed]);
}

// Drag custom folder headers to reorder

/** Use a distinct folder header drag type to avoid conversation drop handling and highlighting (DRAG_TYPE). */
const FOLDER_DRAG_TYPE = 'application/x-lair-session-folder';
const FOLDER_MARKS = ['is-dragging', 'is-drop-before', 'is-drop-after'] as const;
let folderDrag: { id: string; header: HTMLElement } | null = null;
let folderDrop: { section: HTMLElement; side: 'is-drop-before' | 'is-drop-after' } | null = null;
let folderDragEndAt = 0;
/** Record rendered custom folder IDs in display order with positions and counts. Menu providers and moves read these instead of the DOM. */
let drawnFolderIds: string[] = [];
let folderSlots = new Map<string, { at: number; count: number }>();

function clearFolderDrop() {
  folderDrop?.section.classList.remove(folderDrop.side);
  folderDrop = null;
}

/** Clear drag state, dimming and drop position lines across sections. */
function endFolderDrag() {
  clearFolderDrop();
  folderDrag = null;
  document.querySelectorAll(`#session-list .folder-section:is(${FOLDER_MARKS.map(mark => `.${mark}`).join(', ')})`).forEach(section => section.classList.remove(...FOLDER_MARKS));
}

/** Zero-based position and count among displayed custom folders for context menu boundary checks. Return undefined if absent. */
export function folderSlot(folderId: string): { at: number; count: number } | undefined {
  return folderSlots.get(folderId);
}

/**
 * Merge drawnOrder into the backend's ordered folder array to produce the full ID list.
 * Reorder only slots occupied by rendered folders. Leave out-of-scope folders in place.
 */
function fullFolderOrder(drawnOrder: string[]): string[] {
  const drawn = new Set(drawnOrder);
  let next = 0;
  return (app.snapshot?.folders ?? []).map(folder => (drawn.has(folder.id) ? drawnOrder[next++] : folder.id));
}

async function reorderFolders(folderIds: string[]) {
  if (blockedNotice()) return;
  await metadata(() => window.lair.request({ kind: 'reorder-session-folders', folderIds }), sidebarText('sidebar.folder.reorderFailed'));
}

/** Move up (-1) or down (1) one folder unless already at that boundary. */
export async function moveFolderStep(folderId: string, step: -1 | 1) {
  if (!inputOpen()) return;
  const ids = [...drawnFolderIds];
  const at = ids.indexOf(folderId);
  const to = at + step;
  if (at < 0 || to < 0 || to >= ids.length) return;
  [ids[at], ids[to]] = [ids[to], ids[at]];
  await reorderFolders(fullFolderOrder(ids));
}

/** Send the order with source before target (after false) or after it. Skip unchanged orders. */
function dropFolderAt(sourceId: string, targetId: string, after: boolean) {
  const before = drawnFolderIds;
  const ids = before.filter(id => id !== sourceId);
  const at = ids.indexOf(targetId);
  if (at < 0 || !before.includes(sourceId)) return;
  ids.splice(after ? at + 1 : at, 0, sourceId);
  if (ids.every((id, index) => id === before[index])) return;
  void reorderFolders(fullFolderOrder(ids));
}

/** Handle folder drops by upper or lower section half. Ignore conversation drags of a different type. Listeners live and expire with their sections. */
function wireFolderReorderDrop(section: HTMLElement) {
  const mine = (event: DragEvent) => folderDrag !== null && Array.from(event.dataTransfer?.types || []).includes(FOLDER_DRAG_TYPE);
  section.addEventListener('dragover', event => {
    if (!mine(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (section.dataset.folderId === folderDrag!.id) { clearFolderDrop(); return; }
    // Remeasure bounds because the list can scroll during drag. Change marker classes only when switching sides to limit layout invalidation.
    const rect = section.getBoundingClientRect();
    const side = event.clientY < rect.top + rect.height / 2 ? 'is-drop-before' : 'is-drop-after';
    if (folderDrop?.section === section && folderDrop.side === side) return;
    clearFolderDrop();
    section.classList.add(side);
    folderDrop = { section, side };
  });
  section.addEventListener('dragleave', event => {
    if (folderDrop?.section === section && !(event.relatedTarget instanceof Node && section.contains(event.relatedTarget))) clearFolderDrop();
  });
  section.addEventListener('drop', event => {
    if (!mine(event)) return;
    event.preventDefault();
    const drop = folderDrop;
    const source = folderDrag!.id;
    endFolderDrag();
    if (!drop || drop.section !== section || !inputOpen()) return;
    dropFolderAt(source, section.dataset.folderId!, drop.side === 'is-drop-after');
  });
}

/** Enable dragging custom folder headers only when input is allowed. */
function wireFolderHeaderDrag(header: HTMLElement, folderId: string) {
  header.draggable = true;
  let dimTimer: number | undefined;
  header.addEventListener('dragstart', event => {
    if (!inputOpen()) { event.preventDefault(); const reason = inputBlockReason(); if (reason) toast(reason, 3500); return; }
    event.dataTransfer?.setData(FOLDER_DRAG_TYPE, folderId);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    folderDrag = { id: folderId, header };
    // Defer dimming the original until after the browser captures the drag image, as with conversation rows.
    dimTimer = window.setTimeout(() => { dimTimer = undefined; header.closest('.folder-section')?.classList.add('is-dragging'); }, 0);
  });
  header.addEventListener('dragend', () => {
    if (dimTimer !== undefined) { window.clearTimeout(dimTimer); dimTimer = undefined; }
    folderDragEndAt = performance.now();
    endFolderDrag();
  });
}

/** Group shell and drop target. syncHead fills the header and reconcile fills the body. */
function groupShell(key: string, kind: 'virtual' | 'manual' | 'unfiled', isCollapsed: boolean, folder?: SessionFolder) {
  const section = node('div', `folder-section folder-${kind}${isCollapsed ? ' collapsed' : ''}`);
  section.dataset.folderKey = key;
  if (folder) section.dataset.folderId = folder.id;
  const body = node('div', 'folder-body');
  body.hidden = isCollapsed;
  if (kind === 'manual' || kind === 'unfiled') {
    const target = kind === 'manual' ? folder!.id : null;
    section.addEventListener('dragover', event => {
      if (!Array.from(event.dataTransfer?.types || []).includes(DRAG_TYPE)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      section.classList.add('drop-target');
    });
    section.addEventListener('dragleave', event => {
      if (!(event.relatedTarget instanceof Node) || !section.contains(event.relatedTarget)) section.classList.remove('drop-target');
    });
    section.addEventListener('drop', event => {
      if (!Array.from(event.dataTransfer?.types || []).includes(DRAG_TYPE)) return;
      event.preventDefault();
      section.classList.remove('drop-target');
      if (!inputOpen()) return;
      const id = event.dataTransfer?.getData(DRAG_TYPE);
      const summary = app.snapshot?.sessions.find(item => item.id === id);
      if (summary && (summary.folderId || null) !== target) {
        rowPress = null;
        void moveSession(summary, target);
      }
    });
  }
  if (kind === 'manual') wireFolderReorderDrop(section);
  section.append(body);
  return section;
}

function groupBlock(key: string, label: string, group: OrderedGroup, kind: 'virtual' | 'manual' | 'unfiled', shadows: Set<string>, folder?: SessionFolder): Block {
  const sessions = group.members;
  const isCollapsed = collapsed.has(key);
  // Count rendered rows including placeholders for conversations promoted to active work.
  // Compute shared project ownership once per group. Replace repeated row chips with a header label unless it matches the group name.
  const groupProject = groupProjectOf(sessions);
  const projectTail = groupProject && groupProject.name !== label ? groupProject.name : '';
  const noChip = Boolean(groupProject);
  const children: Block[] = !sessions.length ? (kind === 'manual' ? [{ key: `folder-empty:${key}`, content: sidebarText('sidebar.folder.empty'), make: () => node('div', 'folder-empty', sidebarText('sidebar.folder.empty')) }] : [])
    : kind === 'unfiled' ? dateGroupBlocks(group, shadows, 'unfiled', noChip) : sessionRowBlocks(sessions, shadows, group.tree, noChip);
  // toggle updates the trailing collapsed flag. Reuse the element only when folderKey, folderId, kind and collapse state match.
  const attention = sessions.filter(summary => summary.held).length;
  // Refresh context menu data on every render even when reusing the header and content key. Avoid stale unread state and list scans on menu open.
  const info: FolderHeaderInfo = { folder: kind === 'manual' ? folder : undefined, sessions };
  const head = { content: groupHeaderContent(key, label, kind, sessions.length, sessions.length, attention, folder, projectTail, isCollapsed), make: () => groupHeader(key, label, sessions, kind, isCollapsed, folder, projectTail) };
  return {
    key: `section:${key}`,
    content: JSON.stringify([key, folder?.id ?? null, kind, isCollapsed]),
    make: () => groupShell(key, kind, isCollapsed, folder),
    sync: section => {
      syncHead(section, head);
      const header = section.firstElementChild;
      if (header) headerInfo.set(header, info);
      reconcileRows(section.querySelector<HTMLElement>(':scope > .folder-body')!, children);
    },
  };
}

/** Map headers to custom folders if applicable and group conversations for context-menu-sidebar.ts. Replacement headers receive fresh data. */
interface FolderHeaderInfo { folder?: SessionFolder; sessions: SessionSummary[] }
const headerInfo = new WeakMap<Element, FolderHeaderInfo>();
export function folderHeaderInfo(header: Element): FolderHeaderInfo | undefined { return headerInfo.get(header); }

/** Update and save collapse state. Roll back and return false if requireSave is set and saving fails. */
function storeFolded(key: string, now: boolean, requireSave: boolean): boolean {
  const before = collapsed.has(key);
  if (now) collapsed.add(key); else collapsed.delete(key);
  if (saveCollapsed() || !requireSave) return true;
  if (before) collapsed.add(key); else collapsed.delete(key);
  return false;
}

/** Toggle one group from header clicks, keyboard or AI commands. Return 'missing' without changes if the body is absent. */
function setFolderSectionCollapsed(section: HTMLElement, header: HTMLElement, key: string, now: boolean, requireSave = false): 'missing' | 'changed' | 'unsaved' {
  const body = section.querySelector<HTMLElement>(':scope > .folder-body');
  if (!body) return 'missing';
  if (!storeFolded(key, now, requireSave)) return 'unsaved';
  section.classList.toggle('collapsed', now);
  header.querySelector('.folder-toggle')!.innerHTML = icon(now ? 'caret-right' : 'caret-down', 10);
  header.setAttribute('aria-expanded', String(!now));
  body.hidden = now;
  // Synchronize the content key after direct DOM changes so the next render recognizes the group and header as current.
  setCollapsedKey(section, now); setCollapsedKey(header, now);
  // Long lists draw no rows in folded groups. Fill the range exposed by this change now.
  rowWindow.update();
  return 'changed';
}

/** The conversation list is visible when the sidebar is open and #session-list is visible. Collapsing project conversations retains their DOM. */
export function sidebarListVisible(): boolean {
  const list = document.getElementById('session-list');
  return app.sidebarOpen && list !== null && !list.hidden;
}

/** Rendered collapsible groups in display order. Exclude active work because its header cannot collapse. */
export function foldableFolderSections(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('#session-list .folder-section')).filter(section => section.querySelector(':scope > .folder-header.folder-header-band'));
}

/** Set a rendered group's collapse state by key for AI commands. Return 'missing' if absent, 'same' if unchanged or 'unsaved' on save failure. */
export function setDrawnFolderCollapsed(key: string, now: boolean): 'missing' | 'same' | 'changed' | 'unsaved' {
  const section = foldableFolderSections().find(item => item.dataset.folderKey === key);
  const header = section?.querySelector<HTMLElement>(':scope > .folder-header.folder-header-band');
  if (!section || !header) return 'missing';
  if (section.classList.contains('collapsed') === now) return 'same';
  return setFolderSectionCollapsed(section, header, key, now, true);
}

/** Conversations with a sidebar row. Delegated screen work is a card in its parent, so only a search lists it. */
function rowSessions(): SessionSummary[] {
  const sessions = listedSessions();
  return app.search.trim() ? sessions : sessions.filter(item => item.parentRole !== 'screen');
}

/** One AI-readable collapse group entry. key matches the future data-folder-key. */
export interface FolderFoldRow { key: string; label: string; collapsed: boolean; count: number }

/**
 * Derive groups from data and saved collapse state while hidden without reading or creating DOM.
 * Match listBlocks order and keys (favorites, folders, unfiled) for conversations or use project group bars. Search has no collapsible groups.
 * Count all rendered rows like listBlocks headers, including active work placeholders.
 */
export function folderFoldRows(): FolderFoldRow[] {
  const snapshot = app.snapshot;
  if (!snapshot || app.search.trim()) return [];
  if (projectListShowing()) return projectGroupFoldRows();
  const all = rowSessions();
  const scope = scopeProject();
  const sessions = scope ? all.filter(inScope) : all;
  // Use the same definitions as listBlocks (sessionFoldGroups and isActiveShadow in sidebar-list-model.ts).
  const model = sessionListModel(sessions, all, snapshot.folders || [], Boolean(scope));
  return sessionFoldGroups(model).map(group => ({
    key: group.key, label: foldGroupLabel(group), collapsed: collapsed.has(group.key),
    count: group.members.length,
  }));
}

/** Use fixed labels for virtual favorites and unfiled sections and folder names elsewhere. */
function foldGroupLabel(group: SessionFoldGroup): string {
  if (group.kind === 'manual') return group.folder?.name ?? '';
  return group.kind === 'virtual' ? shellText('shell.sidebarFavorites') : sidebarText('sidebar.folder.uncategorized');
}

/** Saved conversation group collapse state or null for keys outside the virtual favorites and unfiled sections and existing folders. */
export function folderCollapsedData(key: string): boolean | null {
  const known = isVirtualFoldKey(key) || (app.snapshot?.folders ?? []).some(folder => folder.id === key);
  return known ? collapsed.has(key) : null;
}

/**
 * For AI collapse commands on unrendered groups, validate keys against current data independently of saved state and store only collapse state.
 * Leave hidden list DOM untouched. Collapse state in the shape key ensures synchronization when next shown.
 */
export function setFolderCollapsedData(key: string, now: boolean): 'missing' | 'same' | 'changed' | 'unsaved' {
  if (folderCollapsedData(key) === null) return 'missing';
  if (collapsed.has(key) === now) return 'same';
  return storeFolded(key, now, true) ? 'changed' : 'unsaved';
}

function groupHeader(key: string, label: string, sessions: SessionSummary[], kind: 'virtual' | 'manual' | 'unfiled', isCollapsed: boolean, folder?: SessionFolder, projectTail = '') {
  const header = node('div', 'folder-header folder-header-band');
  header.tabIndex = 0;
  header.setAttribute('role', 'button');
  header.setAttribute('aria-expanded', String(!isCollapsed));
  const secIcon = key === FAV_FOLD_KEY ? icon('star', 12, 'ic-inline folder-sec-icon') : icon('folder', 12, 'ic-inline folder-sec-icon');
  // Count conversations needing attention in collapsed groups. CSS hides the badge when expanded.
  const attentionN = sessions.filter(summary => summary.held).length;
  const badge = attentionN ? `<span class="folder-badge"><span class="folder-badge-unread" title="${escapeHtml(sidebarText('sidebar.folder.attentionBadge', { n: attentionN }))}">${icon('chat-circle', undefined, 'ic-inline')}${attentionN}</span></span>` : '';
  header.innerHTML = `<span class="folder-toggle" aria-hidden="true">${icon(isCollapsed ? 'caret-right' : 'caret-down', 10)}</span><span class="folder-name">${secIcon}<span class="folder-label">${escapeHtml(label)}</span>${projectTail ? `<span class="folder-project" title="${escapeHtml(sidebarText('sidebar.row.projectNote', { name: projectTail }))}">· ${escapeHtml(projectTail)}</span>` : ''}</span>${badge}<span class="folder-count">${sessions.length}</span>`;
  if (kind === 'manual' && folder) {
    // On hover show the actual folder path or indicate that none exists.
    header.title = folder.path ? sidebarText('sidebar.folder.realPath', { path: folder.path }) : sidebarText('sidebar.folder.noRealPath');
    const actions = node('div', 'folder-actions');
    // Group new conversation, link path, rename and delete in the header context menu (folderHeaderGroups in context-menu-sidebar.ts). The ellipsis opens it for keyboard and touch.
    // Disable menu items via listBlock for read-only remote access.
    const more = node('button', 'folder-rename'); more.type = 'button'; more.title = sidebarText('sidebar.folder.menuTitle'); more.setAttribute('aria-label', sidebarText('sidebar.folder.menuAria', { name: folder.name }));
    more.setAttribute('aria-haspopup', 'menu');
    more.innerHTML = icon('dots-three', undefined, 'ic-inline');
    more.addEventListener('click', event => { event.stopPropagation(); openContextMenuFor(header, more); });
    actions.append(more);
    header.classList.add('folder-header-more');
    header.append(actions);
    wireFolderHeaderDrag(header, folder.id);
  }
  // Headers can be replaced independently. Resolve the group from the event header instead of capturing the original group and body.
  const toggle = () => {
    const section = header.closest<HTMLElement>('.folder-section');
    if (!section) return;
    setFolderSectionCollapsed(section, header, key, !section.classList.contains('collapsed'));
  };
  // Ignore the click immediately after dragging for collapse toggling.
  header.addEventListener('click', event => { if (!(event.target as Element).closest('.folder-actions') && performance.now() - folderDragEndAt > 100) toggle(); });
  header.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target === header) { event.preventDefault(); toggle(); }
    // Alt+Up/Down moves a custom folder header one position without conflicting with global shortcuts.
    if (kind === 'manual' && folder && event.target === header && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      void moveFolderStep(folder.id, event.key === 'ArrowUp' ? -1 : 1);
    }
  });
  return header;
}

/**
 * Reconcile keyed list blocks with previous elements.
 * Reuse elements with matching identity and content keys across positions. Create missing or changed elements and move only misplaced ones.
 * Store keys in a WeakMap to keep DOM identical to a full redraw. This helper is specific to this list.
 */
type Block = RowBlock;
const blockCache = new WeakMap<Element, { key: string; content: string }>();
/** Map previous block keys to elements. Clear on list type changes. */
let blockPool = new Map<string, HTMLElement>();
let pass = { next: new Map<string, HTMLElement>(), claimed: new Set<Element>(), leftovers: [] as ChildNode[] };
/** Keep flat search rows separate from the grouped normal list. */
let listKind: 'sessions' | 'search' | 'projects' | undefined;

function reconcileList(list: HTMLElement, blocks: Block[]) {
  pass = { next: new Map(), claimed: new Set(), leftovers: [] };
  reconcile(list, blocks);
  for (const stale of pass.leftovers) if (!pass.claimed.has(stale as Element) && stale.parentNode) stale.parentNode.removeChild(stale);
  pass.leftovers.length = 0;
  blockPool = pass.next;
}

/** Draw lists up to this many conversations in full. Longer lists keep only rows near the viewport (sidebar-virtual.ts). */
const FULL_LIST_LIMIT = 200;
const rowWindow = createRowWindow({
  // Patch one body outside a full pass using the same pool, then drop rows that left the range.
  patch(parent, blocks) {
    pass = { next: blockPool, claimed: new Set(), leftovers: [] };
    reconcile(parent, blocks);
    for (const stale of pass.leftovers) {
      if (pass.claimed.has(stale as Element)) continue;
      const key = blockCache.get(stale as Element)?.key;
      if (key !== undefined && blockPool.get(key) === stale) blockPool.delete(key);
      stale.remove();
    }
    pass.leftovers.length = 0;
  },
  drawn: key => blockPool.get(key),
  keyOf: element => blockCache.get(element)?.key,
  // Removing a drag source loses dragend, and removing an open menu's row loses its return focus.
  held: () => [contextMenuTarget(), attachDrag?.sourceId].filter(item => item !== null && item !== undefined),
});

/** Reconcile rows in one body, drawing only the kept range when the list is long. */
function reconcileRows(parent: HTMLElement, rows: Block[]) { reconcile(parent, rowWindow.place(parent, rows)); }

function reconcile(parent: HTMLElement, blocks: Block[]) {
  let prev: Node | null = null;
  const wanted = new Map(blocks.map(block => [block.key, block.content]));
  const stale = (node: ChildNode) => {
    const cached = blockCache.get(node as Element);
    return !cached || wanted.get(cached.key) !== cached.content || blockPool.get(cached.key) !== node || pass.claimed.has(node as Element);
  };
  for (const block of blocks) {
    let element = blockPool.get(block.key);
    if (!element || !element.isConnected || pass.claimed.has(element) || blockCache.get(element)?.content !== block.content) {
      element = block.make();
      blockCache.set(element, { key: block.key, content: block.content });
    }
    pass.claimed.add(element);
    pass.next.set(block.key, element);
    // Recompute the position after the previous element each time since elements may have moved.
    let at: ChildNode | null = prev ? prev.nextSibling : parent.firstChild;
    // Skip obsolete elements (changed, removed or regrouped rows) when computing positions. Inserting later rows before them
    // would detach and reattach every subsequent row for a single change, triggering style and layout work. Remove obsolete elements after rendering.
    while (at && at !== element && stale(at)) { pass.leftovers.push(at); at = at.nextSibling; }
    if (element !== at) parent.insertBefore(element, at);
    prev = element;
    block.sync?.(element);
  }
  // Remaining elements after placement may be reused elsewhere. Defer removal to the end of rendering.
  for (let rest: ChildNode | null = prev ? prev.nextSibling : parent.firstChild; rest; rest = rest.nextSibling) pass.leftovers.push(rest);
}

/** Synchronize the group header, replacing only that element if its content changed. */
function syncHead(parent: HTMLElement, head: { content: string; make: () => HTMLElement }) {
  const old = parent.firstElementChild;
  const cached = old ? blockCache.get(old) : undefined;
  if (old && cached?.key === 'head') {
    if (cached.content === head.content) return;
    const next = head.make();
    blockCache.set(next, { key: 'head', content: head.content });
    parent.replaceChild(next, old);
    return;
  }
  const next = head.make();
  blockCache.set(next, { key: 'head', content: head.content });
  parent.prepend(next);
}

/** After direct DOM updates by the collapse button, synchronize the trailing collapsed flag in the content key. */
function setCollapsedKey(element: Element, now: boolean) {
  const cached = blockCache.get(element);
  if (!cached) return;
  const parts = JSON.parse(cached.content) as unknown[];
  parts[parts.length - 1] = now;
  cached.content = JSON.stringify(parts);
}

/** Header label and body blocks for temporary conversations, open terminals and date groups. Reconcile rows as body children. */
function labeledBody(key: string, label: string, rows: Block[]): Block[] {
  return [
    { key: `${key}:head`, content: label, make: () => node('div', 'session-date-label', label) },
    { key: `${key}:body`, content: '', make: () => node('div', 'session-date-body'), sync: body => reconcileRows(body, rows) },
  ];
}

/** Before reconciliation remember the focused row key and role (body or action button class) if focus is inside the list. */
function rememberFocus(list: HTMLElement): { key: string; selector: string } | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !list.contains(active)) return null;
  if (active.classList.contains('session-active-more')) return { key: 'active:more', selector: '.session-active-more' };
  // Restore focus to the same folder header after Alt+Up/Down moves its section.
  if (active.classList.contains('folder-header-band')) {
    const sectionKey = active.parentElement ? blockCache.get(active.parentElement)?.key : undefined;
    return sectionKey ? { key: sectionKey, selector: ':scope > .folder-header-band' } : null;
  }
  const row = active.closest<HTMLElement>('.session-item');
  const key = row ? blockCache.get(row)?.key : undefined;
  if (!row || !key) return null;
  const selector = active.matches('.session-item-body, .session-active-body') ? '.session-item-body, .session-active-body'
    : active.classList.length ? `.${CSS.escape(active.classList[0])}` : '';
  return selector ? { key, selector } : null;
}
/** Moving elements loses browser focus. Restore the same role if the row key remains. */
function restoreFocus(memo: { key: string; selector: string } | null) {
  if (!memo) return;
  // If collapsing hid the focused active card, focus the show more or collapse button.
  const row = pass.next.get(memo.key);
  const target = row ? (row.matches(memo.selector) ? row : row.querySelector<HTMLElement>(memo.selector)) : memo.key.startsWith('active:') ? (pass.next.get('active:more') ?? document.querySelector<HTMLElement>('.folder-body-active .session-active-card:last-of-type .session-active-body')) : undefined;
  if (target && document.activeElement !== target) target.focus({ preventScroll: true });
}

/**
 * Keep the top visible row in position even across full list redraws.
 * Recreating all elements leaves browser scroll anchoring without a reference. Stay at the top if already there.
 */
type ListAnchor = { scrollTop: number; key?: string; offset?: number };
/** Distinguish active cards from list rows. Treat also-shown-above placeholders like ordinary rows in the same position. */
function rowKey(row: HTMLElement) {
  return `${row.classList.contains('session-active-card') ? 'active' : 'row'}:${row.dataset.sessionId}`;
}
function captureListAnchor(list: HTMLElement): ListAnchor {
  const scrollTop = list.scrollTop;
  if (scrollTop <= 0) return { scrollTop: 0 };
  const top = list.getBoundingClientRect().top;
  for (const row of Array.from(list.querySelectorAll<HTMLElement>('.session-item[data-session-id]'))) {
    const box = row.getBoundingClientRect();
    if (box.height > 0 && box.bottom > top + 0.5) return { scrollTop, key: rowKey(row), offset: box.top - top };
  }
  return { scrollTop };
}
function restoreListAnchor(list: HTMLElement, anchor: ListAnchor) {
  // If previously at the top without an anchor, exit without reading layout.
  if (!anchor.key && anchor.scrollTop <= 0) return;
  let next = anchor.scrollTop;
  if (anchor.key) {
    // Match the same row type even for the same conversation to avoid jumping from a vanished card to a distant ordinary row.
    const row = Array.from(list.querySelectorAll<HTMLElement>('.session-item[data-session-id]')).find(item => rowKey(item) === anchor.key);
    const box = row?.getBoundingClientRect();
    // The row may lie outside the drawn range after a full redraw. Compute its position from the list model then.
    const at = box && box.height > 0 ? box.top : anchor.key.startsWith('row:') ? rowWindow.topOf(anchor.key.slice('row:'.length)) : undefined;
    if (at !== undefined) next = at - list.getBoundingClientRect().top + list.scrollTop - (anchor.offset ?? 0);
  }
  const target = Math.min(Math.max(0, next), Math.max(0, list.scrollHeight - list.clientHeight));
  // Avoid resetting unchanged scroll positions. Reapplying scroll every second during replies can interrupt momentum scrolling.
  if (Math.abs(list.scrollTop - target) >= 1) list.scrollTop = target;
}

/**
 * Include all list inputs except changing time text (active card elapsed time
 * and relative row times). Include full summaries to prevent stale data. Skip rebuilding if unchanged.
 * Keep current conversation, open chips and open shell focus in selectionShape. Move only indicators if selection alone changes.
 *
 * Add new renderSidebar and helper inputs to listShape or selectionShape to prevent missed updates.
 * Inputs include full conversation summaries and visible row fields, date grouping, elapsed visibility, delegation grace conversations, folders, collapse state, project scope (scopeShape), terminal pane state, open shells,
 * out-of-scope folder membership for empty folder checks, search query, content results and errors, snapshot availability, active card expansion (isWorkingExpanded),
 * and representative conversations for schedules (per-row scheduleMarkKey from schedule-marks.ts).
 */
let renderedShape = '';
let renderedSelection = '';
let shapeRows: SessionSummary[] = [];
let listRevision = 0;
function listShape(hasSnapshot: boolean, sessions: SessionSummary[], folders: SessionFolder[], all: SessionSummary[], query: string) {
  // Include live and idle engine terminal states because they appear on the second line.
  const terminals = allPanes().filter(pane => pane.terminal?.sessionId).map(pane => [pane.terminal!.sessionId, pane.terminal!.status, Boolean(pane.terminal!.resting)]);
  const shells = scopeProject() ? openShells().map(pane => [pane.id, pane.terminal!.cwd, pane.terminal!.shellLabel, pane.terminal!.status]) : [];
  // Scoped counts and empty folder checks use all conversations including those outside the scope.
  const outside = scopeProject() && !query ? [all.length, all.filter(summary => summary.folderId).map(summary => [summary.id, summary.folderId])] : 0;
  // Search depends on query, backend results with matching lines and timestamps, and errors.
  const search = query ? [query, currentResult(app.search), contentSearch.error] : 0;
  const context = JSON.stringify([hostSupports(GUEST_FEATURE_SESSION_PROJECT), inputOpen(), inputBlockReason(), uiLanguage(), uiLocale(),
    scopeShape(), scopeProject()?.id, app.snapshot?.worktrees?.map(item => [item.id, item.projectId, item.sourceRoot])]);
  if (rowContext !== context) {
    rowContext = context;
    rowRevision++;
  }
  // Preserve search focus when full and delta responses alternate with identical content.
  // Compare contents only for replaced objects at the same position.
  if (sessions.length !== shapeRows.length || sessions.some((row, i) => {
    const old = shapeRows[i];
    return row !== old && (row.id !== old.id || JSON.stringify(row) !== JSON.stringify(old));
  })) listRevision++;
  shapeRows = sessions;
  return JSON.stringify([hasSnapshot, listRevision, rowRevision, terminals, shells, [...collapsed], [...expandedBundles], folders, outside, search,
    // Shared tag name or color changes redraw matching pills. Include only each conversation's tag display key per row instead of the full tag array.
    // Include pending tab returns from outstanding actions and screen work separately so they trigger row comparison even with an unchanged summary.
    sessions.map(summary => [dateBucket(summary.createdAt || summary.updatedAt), isWorking(summary) && cardElapsed(summary) > 0, scheduleMarkKey(summary), tagKey(tagOf(summary.tagId)), rowWait(summary.id), screenRunning(summary.id)]),
    // Search results omit active cards, so grace changes need no rebuild.
    query ? 0 : [...delegGrace.keys()].sort(), isWorkingExpanded()]);
}
/** Track the current conversation, open conversation chips and open shell focus. Move only selection indicators on change. */
function selectionShape() {
  const open = app.panes.filter(pane => !pane.showingNew && pane.sessionId).map(pane => pane.sessionId!).sort();
  const terminalOpen = allPanes().filter(pane => pane.terminal?.sessionId).map(pane => pane.terminal!.sessionId!).sort();
  const shells = scopeProject() ? openShells().map(pane => [pane.id, pane.id === app.focusedId]) : [];
  return JSON.stringify([currentSessionId() ?? null, open, terminalOpen, shells, dockHidesCardChip()]);
}
/** Synchronize chips before the time cell in ordinary rows or at the title line end in active cards. */
function syncChip(row: HTMLElement, sessionId: string) {
  const card = row.classList.contains('session-active-card');
  const wanted = card && dockHidesCardChip() ? '' : paneChipHtml(sessionId);
  const chip = row.querySelector<HTMLElement>('.session-pane-chip');
  if (!wanted) { chip?.remove(); return; }
  const template = document.createElement('template');
  template.innerHTML = wanted;
  const next = template.content.firstElementChild as HTMLElement;
  if (chip) { if (chip.className !== next.className) chip.replaceWith(next); return; }
  const cell = row.querySelector('.session-item-time-cell');
  if (cell) cell.prepend(next);
  else row.querySelector('.session-active-title-row')?.append(next);
}
/** Update only active selection and chips without rebuilding the list. */
function applySelection(list: HTMLElement) {
  const current = currentSessionId();
  for (const row of Array.from(list.querySelectorAll<HTMLElement>('.session-item[data-session-id]'))) {
    const id = row.dataset.sessionId!;
    row.classList.toggle('active', id === current);
    if (row.classList.contains('session-item-shadow')) continue;
    syncChip(row, id);
    // Use the row background for current selection and set aria-current on the body for screen readers.
    const body = row.querySelector<HTMLElement>(':scope > .session-item-body'); // Cards use .session-active-body and do not match.
    if (body) { if (id === current) body.setAttribute('aria-current', 'true'); else body.removeAttribute('aria-current'); }
  }
  for (const row of Array.from(list.querySelectorAll<HTMLElement>('.session-item[data-terminal-pane]'))) {
    const focused = row.dataset.terminalPane === app.focusedId;
    row.classList.toggle('active', focused);
    const chip = row.querySelector<HTMLElement>('.session-pane-chip');
    if (focused) chip?.remove();
    else if (!chip) {
      const template = document.createElement('template');
      template.innerHTML = paneIconChipHtml();
      row.querySelector('.session-item-time-cell')?.prepend(template.content);
    }
  }
}
/** Update only time-dependent text when retaining the list, including relative times. */
function refreshTimeTexts(list: HTMLElement, sessions: SessionSummary[]) {
  refreshCardTimes(list, sessions);
  for (const time of Array.from(list.querySelectorAll<HTMLElement>('.session-item-reltime'))) {
    const updatedAt = time.closest<HTMLElement>('.session-item')?.dataset.updatedAt;
    const text = updatedAt ? formatRelativeTime(updatedAt) : '';
    if (text && time.textContent !== text) time.textContent = text;
  }
  syncTimeTimer();
}

/**
 * Update active card elapsed text (.session-active-tail) and tooltips. Skip renderSidebar on this one-second path.
 * Return false without creating a Map if no cards exist. Return true for positive elapsed time with no tail (zero at creation).
 */
function refreshCardTimes(list: HTMLElement, sessions: SessionSummary[]): boolean {
  const cards = list.querySelectorAll<HTMLElement>('.session-active-card[data-session-id]');
  if (cards.length === 0) return false;
  const byId = new Map(sessions.map(summary => [summary.id, summary]));
  let needsRebuild = false;
  for (const card of Array.from(cards)) {
    const summary = byId.get(card.dataset.sessionId || '');
    if (!summary) continue;
    const elapsed = cardElapsed(summary);
    if (elapsed <= 0) continue;
    const tail = card.querySelector<HTMLElement>('.session-active-tail');
    if (!tail) { needsRebuild = true; continue; }
    const text = elapsedText(summary, elapsed);
    if (tail.textContent !== text.tail) tail.textContent = text.tail;
    const body = card.querySelector<HTMLElement>('.session-active-body');
    // Match activeCard formatting. Using text.title alone would erase projectNote.
    const title = [text.title, projectNote(summary)].filter(Boolean).join(' · ');
    if (body && body.title !== title) body.title = title;
  }
  return needsRebuild;
}

/**
 * Use a single timeTimer to refresh time labels while the sidebar is open.
 * With active cards excluding grace cards, update only card elapsed text every second. Otherwise tick every minute. Stop on close.
 * Minute work renders the list, updating only text if unchanged or rebuilding after date groups change at midnight. During search update only text.
 * Skip both tasks while hidden. Keep lastTimeTick so minute work runs on the first tick back. Date.now() keeps values current on return.
 */
const CARD_TICK_MS = 1000;
const TIME_TICK_MS = 60_000;
let timeTimer = 0;
let timePeriod = 0;
let lastTimeTick = 0;
function syncTimeTimer() {
  let want = 0;
  if (app.sidebarOpen) {
    want = document.getElementById('session-list')?.querySelector('.session-active-card:not(.work-grace)') ? CARD_TICK_MS : TIME_TICK_MS;
  }
  if (want === timePeriod) return;
  if (timeTimer) window.clearInterval(timeTimer);
  timePeriod = want;
  if (want) {
    if (!lastTimeTick) lastTimeTick = Date.now();
    timeTimer = window.setInterval(timeTick, want);
  } else {
    timeTimer = 0;
  }
}
function timeTick() {
  if (document.hidden) {
    syncTimeTimer();
    return;
  }
  const now = Date.now();
  if (now - lastTimeTick >= TIME_TICK_MS - CARD_TICK_MS) {
    lastTimeTick = now;
    if (app.search.trim()) refreshTimeTexts(document.getElementById('session-list')!, app.snapshot?.sessions || []);
    else renderSidebar();
  } else {
    const list = document.getElementById('session-list');
    if (list && refreshCardTimes(list, app.snapshot?.sessions || [])) renderSidebar();
  }
  syncTimeTimer();
}

/**
 * For multiple panes draw a proportional miniature layout tree. Place it between tabs and search on the conversation tab
 * and immediately after the #project-bar tabs before conversation search on the project tab. Both collapse to pane count and focused title.
 * Include panes hidden by space limits or single-pane view. Skip rebuilding if unchanged.
 */
interface DockCell { paneId: string; number: number; title: string; engine: EngineId | null; empty: boolean; busy: boolean; waiting: boolean; focus: boolean; terminal: boolean; color: ConversationColor | null }
function dockCell(paneId: string, number: number, summaries: Map<string, SessionSummary>): DockCell {
  const pane = app.panes.find(candidate => candidate.id === paneId);
  // Show >_ and the terminal title for terminal panes. Use engine terminal hook status for activity.
  // Look up linked conversation colors in the cached summary map for terminal panes.
  if (pane?.terminal) {
    const linked = pane.terminal.sessionId ? summaries.get(pane.terminal.sessionId) : undefined;
    return { paneId, number, empty: false, focus: paneId === app.focusedId, busy: false, waiting: false, engine: null, title: dockPaneTitle(pane, undefined), terminal: true, color: tagOf(linked?.tagId)?.color ?? null };
  }
  const sessionId = pane && !pane.showingNew ? pane.sessionId : undefined;
  const summary = sessionId ? summaries.get(sessionId) : undefined;
  // Waiting for approvals or questions pauses the shimmer. Exclude waiting from busy.
  const waiting = summary?.status === 'waiting-approval';
  return {
    paneId, number, empty: !sessionId, focus: paneId === app.focusedId, busy: summary ? isWorking(summary) && !waiting : false, waiting,
    engine: summary ? engineOf(summary) : null, title: dockPaneTitle(pane, summary), terminal: false,
    color: tagOf(summary?.tagId)?.color ?? null,
  };
}
/** Mirror divider drags in the map by changing only the two children's flexBasis because the tree updates on release. */
export function previewDockSize(path: Side[], ratio: number) {
  const wrap = document.getElementById('pane-dock')?.querySelector<HTMLElement>(`.pane-dock-split[data-path="${path.join(',')}"]`);
  if (!wrap || wrap.children.length !== 2) return;
  const [a, b] = Array.from(wrap.children) as HTMLElement[];
  const sizeA = ratio > 0 && ratio < 1 ? ratio : 0.5;
  a.style.flexBasis = paneBasisCalc(sizeA, '--pane-dock-gap');
  b.style.flexBasis = paneBasisCalc(1 - sizeA, '--pane-dock-gap');
}
function dockNode(tree: TreeNode, cells: Map<string, DockCell>, path: Side[] = []): HTMLElement {
  if (tree.type === 'split') {
    const wrap = node('div', `pane-dock-split pane-dock-dir-${tree.dir === 'v' ? 'v' : 'h'}`);
    wrap.dataset.path = path.join(',');
    const a = dockNode(tree.a, cells, [...path, 'a']);
    const b = dockNode(tree.b, cells, [...path, 'b']);
    const sizeA = tree.sizeA > 0 && tree.sizeA < 1 ? tree.sizeA : 0.5;
    a.style.flexGrow = '1'; a.style.flexBasis = paneBasisCalc(sizeA, '--pane-dock-gap');
    b.style.flexGrow = '1'; b.style.flexBasis = paneBasisCalc(1 - sizeA, '--pane-dock-gap');
    wrap.append(a, b);
    return wrap;
  }
  const cell = cells.get(tree.paneId)!;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = ['pane-dock-cell', cell.focus ? 'focus' : '', cell.empty ? 'empty' : '', cell.busy ? 'busy' : '', cell.waiting ? 'is-waiting' : ''].filter(Boolean).join(' ');
  button.dataset.paneId = cell.paneId;
  setConvColorAttr(button, cell.color ?? undefined);
  button.style.setProperty('--ec', cell.engine ? `var(--engine-${cell.engine})` : 'var(--engine-unknown)');
  // Use the same pane terminology as the app guidance.
  // Number panes in map order, shared with the context menu swap list and AI pane list.
  const label = sidebarText('sidebar.dock.paneLabel', { number: cell.number, title: cell.title });
  const hint = sidebarText('sidebar.dock.dragHint');
  button.setAttribute('aria-label', sidebarText(cell.focus ? 'sidebar.dock.viewingAria' : 'sidebar.dock.switchAria', { title: label }));
  button.setAttribute('aria-description', hint);
  button.title = `${label}\n${hint}`;
  const brand = cell.terminal ? '<span class="pane-dock-glyph" aria-hidden="true">&gt;_</span>'
    : cell.engine ? `<span class="session-item-brand"${cell.engine === 'codex' ? ` style="--ec: ${engineMarkColor('codex')}"` : ''} aria-hidden="true">${engineBrand(cell.engine, 11)}</span>` : '';
  button.innerHTML = `${brand}<span class="pane-dock-title">${escapeHtml(cell.title)}</span>`;
  button.addEventListener('click', () => focusDockPane(cell.paneId));
  return button;
}
/** Focus the selected pane and close the sidebar. Focus its composer after rendering the pane. */
function focusDockPane(paneId: string) {
  const pane = app.panes.find(candidate => candidate.id === paneId);
  if (!pane) return;
  focusPane(pane);
  closeSidebarAfterPick();
  queueMicrotask(focusCurrentPane);
}
let dockKey = '';
/** Cleanup for map drag and menu handlers installed only while the sidebar is open. */
let dockWire: (() => void) | null = null;
/** Comma-separated pane IDs wired to the map. Detect display-only changes during drags. */
let dockIds = '';
function wireDock(dock: HTMLElement, ids: string[], cells: Map<string, DockCell>) {
  dockIds = ids.join();
  dockWire = wirePaneDockInteractions(dock, {
    panes: ids.map((id, index) => ({ id, number: index + 1, title: cells.get(id)!.title })),
    focus: focusDockPane,
    swap: swapPanes,
    exists: id => Boolean(app.tree && leaves(app.tree).includes(id)),
    refresh: renderPaneDock,
    layoutItem: equalizeMenuItem,
  });
}
/** Before replacing or removing map DOM or closing the sidebar, end dragging, close map menus and remove handlers. */
function releasePaneDock(existing: HTMLElement | null) {
  if (existing) closeContextMenuIn(existing);
  dockWire?.();
  dockWire = null;
  dockIds = '';
}
/** Track conversation tab and collapse state so skipping renders during drags cannot miss structural changes. */
let dockMode = '';
export function renderPaneDock() {
  const tree = app.tree;
  const ids = tree ? leaves(tree) : [];
  const existing = document.getElementById('pane-dock');
  const chat = chatTabShowing();
  const scope = chat ? 'chat' : 'project';
  // Show the pane map only while maximized. Otherwise it duplicates the visible layout.
  if (!tree || ids.length < 2 || !app.soloId) { releasePaneDock(existing); existing?.remove(); dockKey = ''; dockMode = ''; return; }
  const foldedNow = isDockCollapsed();
  const mode = JSON.stringify([chat, foldedNow]);
  const summaries = new Map((app.snapshot?.sessions || []).map(summary => [summary.id, summary]));
  const cells = new Map(ids.map((id, index) => [id, dockCell(id, index + 1, summaries)]));
  const key = JSON.stringify([tree, [...cells.values()], mode, uiLanguage()]);
  // Place before conversation search in its parent or immediately after the #project-bar tabs before search. Reattach if misplaced even with the same key.
  const search = document.querySelector('.sidebar-search');
  const nav = document.querySelector('#project-bar .sidebar-workspace-nav');
  const home = chat ? search?.parentElement : nav?.parentElement;
  if (existing && key === dockKey && existing.dataset.dockScope === scope && existing.parentElement === home) {
    // Reattach removed handlers to an unchanged map only on sidebar reopen. Skip drag and menu wiring on collapsed rows.
    if (app.sidebarOpen && !dockWire && !foldedNow) wireDock(existing, ids, cells);
    return;
  }
  // Defer title and activity-only changes during map or divider drags until the next render after dragging. For layout changes such as collapse or tab switches, end dragging first and render immediately.
  if (existing && (dockGestureActive() || paneResizeActive()) && ids.join() === dockIds && mode === dockMode) return;
  releasePaneDock(existing);
  dockKey = key;
  dockMode = mode;
  const dock = node('div', `pane-dock pane-dock-top${foldedNow ? ' pane-dock-collapsed' : ''}`);
  dock.id = 'pane-dock';
  dock.dataset.dockScope = scope;
  dock.setAttribute('role', 'navigation');
  dock.setAttribute('aria-label', sidebarText('sidebar.dock.aria'));
  if (foldedNow) {
    // Show only pane count and focused title in the collapsed row. Omit the tree.
    const focusCell = [...cells.values()].find(cell => cell.focus) ?? cells.get(ids[0])!;
    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'pane-dock-summary';
    summary.setAttribute('aria-expanded', 'false');
    summary.setAttribute('aria-label', sidebarText('sidebar.dock.expand'));
    summary.innerHTML = `<span class="pane-dock-summary-text">${escapeHtml(sidebarText('sidebar.dock.summary', { n: ids.length, title: focusCell.title }))}</span>${icon('caret-down', undefined, 'ic-inline')}`;
    summary.addEventListener('click', () => setDockCollapsed(false));
    dock.append(summary);
  } else {
    const root = dockNode(tree, cells);
    root.style.flexGrow = '1'; root.style.minHeight = '0'; root.style.minWidth = '0';
    const body = node('div', 'pane-dock-body');
    body.append(root);
    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'pane-dock-fold';
    fold.setAttribute('aria-expanded', 'true');
    fold.setAttribute('aria-label', sidebarText('sidebar.dock.collapse'));
    fold.title = sidebarText('sidebar.dock.collapse');
    fold.innerHTML = icon('caret-up', undefined, 'ic-inline');
    fold.addEventListener('click', () => setDockCollapsed(true));
    dock.append(body, fold);
  }
  // Preserve keyboard focus on the same map pane across redraws or move it to the replacement collapse or expand button.
  const activeEl = existing?.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const focused = activeEl?.dataset.paneId;
  // Move focus from a pane hidden by AI collapse to the collapsed row.
  const toggled = foldedNow ? (activeEl ? '.pane-dock-summary' : '') : activeEl?.matches('.pane-dock-fold, .pane-dock-summary') ? '.pane-dock-fold' : '';
  // Move the map when switching tabs changes its position. Replace in place on the same tab at the correct position.
  // Wait for renderSidebar to create the project tab strip and call again if absent on first render.
  if (existing && existing.dataset.dockScope === scope && existing.parentElement === home) existing.replaceWith(dock);
  else {
    existing?.remove();
    if (chat) search!.before(dock);
    else if (nav) nav.after(dock);
  }
  if (app.sidebarOpen && !foldedNow) wireDock(dock, ids, cells);
  const refocus = (focused ? dock.querySelector<HTMLElement>(`[data-pane-id="${CSS.escape(focused)}"]`) : null) ?? (toggled ? dock.querySelector<HTMLElement>(toggled) : null);
  refocus?.focus();
}
// Redraw the map on collapse changes and the list when the sidebar is open. Both return early on cache hits.
bindFoldChanged(() => {
  renderPaneDock();
  if (app.sidebarOpen) renderSidebar();
});

/** Collapsed active card limit for the conversation tab. The project tab has no limit. */
const ACTIVE_CARD_LIMIT = 3;

/** Show more or collapse button block. Recreate the button when its content changes. */
function activeMoreBlock(expanded: boolean, hiddenCards: number): Block {
  return {
    key: 'active:more',
    content: JSON.stringify([expanded, hiddenCards, uiLanguage()]),
    make: () => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'session-active-more';
      button.setAttribute('aria-expanded', String(expanded));
      button.textContent = expanded ? sidebarText('sidebar.active.showLess') : sidebarText('sidebar.active.showMore', { n: hiddenCards });
      button.addEventListener('click', () => setWorkingExpanded(!isWorkingExpanded()));
      return button;
    },
  };
}

/** Active work group. Replace only the header for count changes. When capped on the conversation tab, show at most ACTIVE_CARD_LIMIT cards while collapsed. */
function activeGroupBlock(busy: SessionSummary[], capped: boolean): Block {
  const cards: Block[] = [];
  // Collapse branches by keeping every pending approval or question and only the latest remaining branch. busy is newest first.
  const bundles = splitBundles(busy);
  const placed = new Set<string>();
  for (const summary of busy) {
    const key = bundleKeyOf(summary);
    const members = bundles.get(key)!;
    const folded = members.length > 1 && !expandedBundles.has(key);
    // Keep all waiting branches and only the latest nonwaiting branch when collapsed.
    if (folded && summary.status !== 'waiting-approval' && summary !== members.find(item => item.status !== 'waiting-approval')) continue;
    // Count only hidden cards in the chip. Exclude visible waiting cards and omit the collapsed chip when nothing is hidden.
    let chip: ChipSpec | null = null;
    if (members.length > 1 && !placed.has(key)) {
      placed.add(key);
      const shown = members.filter(item => item.status === 'waiting-approval').length + (members.some(item => item.status !== 'waiting-approval') ? 1 : 0);
      const hidden = members.length - shown;
      if (!folded || hidden > 0) chip = { key, members, hidden };
    }
    cards.push({
      key: `active:${summary.id}`,
      content: JSON.stringify([rowContent(summary, { chip, elapsed: cardElapsed(summary) > 0, grace: !isWorking(summary) && delegGrace.has(summary.id) }), dockHidesCardChip()]),
      make: () => {
        const card = activeCard(summary);
        if (chip) card.querySelector('.session-active-title-row')?.append(bundleChip(chip.key, chip.members, chip.hidden));
        return card;
      },
    });
  }
  // Limit cards after branch collapse, which may differ from busy.length in the header. Keep the collapse button with four or more expanded cards.
  const expanded = isWorkingExpanded();
  const hiddenCards = capped ? Math.max(0, cards.length - ACTIVE_CARD_LIMIT) : 0;
  const shownCards = hiddenCards > 0 && !expanded ? cards.slice(0, ACTIVE_CARD_LIMIT) : cards;
  if (hiddenCards > 0) shownCards.push(activeMoreBlock(expanded, hiddenCards));
  const head = {
    content: JSON.stringify([busy.length, uiLanguage()]),
    make: () => {
      const element = node('div', 'session-active-ghead');
      element.innerHTML = `<span class="session-active-ghead-label">${escapeHtml(sidebarText('sidebar.active.group', { n: busy.length }))}</span>`;
      return element;
    },
  };
  return {
    key: 'section:__active__',
    content: '',
    make: () => {
      const section = node('div', 'folder-section folder-active-group');
      section.dataset.folderKey = '__active__';
      section.append(node('div', 'folder-body folder-body-active'));
      return section;
    },
    sync: section => { syncHead(section, head); reconcile(section.querySelector<HTMLElement>(':scope > .folder-body')!, shownCards); },
  };
}

/** Normal conversation list order outside search and project lists is temporary chats, open shells, active work, favorites, folders, unfiled (dates without folders), then empty guidance. */
function listBlocks(sessions: SessionSummary[], all: SessionSummary[], folders: SessionFolder[], scope: Project | undefined, hasSnapshot: boolean): Block[] {
  const blocks: Block[] = [...temporaryBlocks()];
  // In project view put shell terminals open in this workspace at the top.
  const shells = scope ? openShells() : [];
  if (shells.length) {
    blocks.push(...labeledBody('shell', sidebarText('sidebar.list.openTerminals'),
      shells.map(pane => ({ key: `shell:${pane.id}`, content: shellContent(pane), make: () => shellRow(pane) }))));
  }
  const busy = sessions.filter(summary => isActiveShadow(summary, delegGrace)).sort(byListOrder);
  const shadows = new Set(busy.map(summary => summary.id));
  if (busy.length) blocks.push(activeGroupBlock(busy, !scope));
  // Order favorites, folders and date groups by creation, newest first. Clicking, reading or completing requests leaves order unchanged.
  // Share virtual section order, keys and scoped folder exclusions with hidden folderFoldRows queries via sidebar-list-model.ts.
  // In project scope hide folders containing only other projects' conversations. Keep truly empty folders as move targets.
  const model = sessionListModel(sessions, all, folders, Boolean(scope));
  const drawn: string[] = [];
  const nextGroups = new Map<string, OrderedGroup>();
  const ordered = (key: string, rows: SessionSummary[]) => {
    const group = orderedGroup(rows, previousGroups.get(key));
    nextGroups.set(key, group);
    return group;
  };
  for (const group of sessionFoldGroups(model)) {
    if (group.kind === 'manual') drawn.push(group.key);
    const members = ordered(group.key, group.members);
    blocks.push(groupBlock(group.key, foldGroupLabel(group), members, group.kind, shadows, group.folder));
  }
  // Cache rendered custom folder order and positions for menus and moves without DOM scans.
  drawnFolderIds = drawn;
  folderSlots = new Map(drawn.map((id, at) => [id, { at, count: drawn.length }]));
  // Without folders use date groups in place of unfiled. They are noncollapsible and absent from sessionFoldGroups.
  if (model.unfiledAsDates) blocks.push(...dateGroupBlocks(ordered(UNFILED_FOLD_KEY, model.unfiled), shadows, 'list'));
  previousGroups = nextGroups;
  if (!sessions.length) {
    const text = sidebarText(!hasSnapshot ? 'sidebar.list.loading' : scope ? 'sidebar.list.emptyProject' : 'sidebar.list.empty');
    blocks.push({ key: 'empty-list', content: text, make: () => node('div', 'folder-empty sidebar-search-empty', text) });
  }
  return blocks;
}

/**
 * Keep former delegation-only cards in active work for a grace period of up to three seconds.
 * Switch to a normal card on a result request (isBusy) or a delegation card if delegation resumes. Run one timer only while grace cards exist.
 */
function syncDelegGrace(sessions: SessionSummary[]) {
  const byId = new Map(sessions.map(summary => [summary.id, summary]));
  const now = Date.now();
  for (const summary of sessions) {
    if (isWorking(summary)) delegGrace.delete(summary.id);
    else if (lastDelegOnly.has(summary.id) && !summary.held && summary.status !== 'failed' && summary.status !== 'unknown' && !delegGrace.has(summary.id)) delegGrace.set(summary.id, now + GRACE_MS);
  }
  for (const [id, until] of [...delegGrace]) {
    const summary = byId.get(id);
    if (!summary || summary.held || summary.status === 'failed' || summary.status === 'unknown' || until <= now) delegGrace.delete(id);
  }
  lastDelegOnly = new Set(sessions.filter(delegOnly).map(summary => summary.id));
  window.clearTimeout(graceTimer);
  graceTimer = 0;
  if (!delegGrace.size) return;
  const earliest = Math.min(...delegGrace.values());
  graceTimer = window.setTimeout(() => {
    graceTimer = 0;
    renderSidebar();
  }, Math.max(0, earliest - now));
}

/** Clear grace tracking on screens without active cards (project list) to prevent stale grace periods on return. */
function resetDelegGrace() {
  delegGrace.clear();
  lastDelegOnly = new Set();
  window.clearTimeout(graceTimer);
  graceTimer = 0;
}

export function renderSidebar() {
  renderWorkspaceBar();
  renderPaneDock();
  const list = document.getElementById('session-list')!;
  const snapshot = app.snapshot;
  const all = rowSessions();
  // Build the ID-to-summary Map for menu providers here and reuse it for unchanged lists.
  // Also build the set of parents with scattered children once for the gather children menu.
  if (snapshot) { summaryIndex(snapshot.sessions); scatteredParentIds(snapshot.sessions); }
  const folders = snapshot?.folders || [];
  const query = app.search.trim().toLocaleLowerCase();
  // Hide the conversation header count during search because results span all conversations.
  renderProjectSections(scopeProject() && !query ? all.filter(inScope).length : undefined, Boolean(query));
  // Show registered projects on the project tab, giving search results priority while searching.
  if (projectListShowing() && !query) {
    resetDelegGrace();
    const shape = `projects:${projectListShape()}`;
    if (shape === renderedShape) return;
    renderedShape = shape;
    previousGroups.clear();
    shapeRows = [];
    listKind = 'projects';
    closeContextMenuIn(list);
    rowWindow.stop();
    list.replaceChildren();
    renderProjectList(list);
    return;
  }
  // Scope the list to the selected project. Search across conversations independently of this scope.
  const scope = scopeProject();
  // On the project tab intersect search with the view filter. Include only conversations in matching projects and retain the view row above results.
  const searchView = query ? projectSearchView() : null;
  const sessions = scope && !query ? all.filter(inScope) : searchView ? all.filter(searchView.allows) : all;
  syncDelegGrace(sessions);
  // Skip rebuilding unchanged searches because the key includes query and response.
  const shape = `${listShape(Boolean(snapshot), sessions, folders, all, query)}|${query ? '' : JSON.stringify(temporaryShape())}|${searchView ? JSON.stringify(searchView.shape) : ''}`;
  const selection = selectionShape();
  if (shape === renderedShape) {
    // Move only indicators when current conversation or chips change. Update time text separately because it is outside the key.
    if (selection !== renderedSelection) { renderedSelection = selection; applySelection(list); }
    refreshTimeTexts(list, sessions);
    return;
  }
  const kind = query ? 'search' : 'sessions';
  // Replace keyboard-focused search results with new ones without retaining focus.
  const rebuild = renderedShape === '' || listKind !== kind || (kind === 'search' && list.contains(document.activeElement));
  listKind = kind;
  renderedShape = shape;
  renderedSelection = selection;
  // Reset the absolute time formatter on each build.
  absoluteFormat = null;
  const anchor = captureListAnchor(list);
  const focus = rebuild || query ? null : rememberFocus(list);
  if (rebuild || query) closeContextMenuIn(list);
  if (rebuild) {
    list.replaceChildren();
    blockPool = new Map();
  }
  if (query) {
    previousGroups.clear();
    const content = currentResult(app.search);
    const found = new Map<string, SearchSession | null>();
    // Filter titles and working folders immediately. Merge request, reply and attachment content matches when backend results arrive.
    for (const summary of sessions) {
      if (`${summary.title}\n${summary.projectPath}`.normalize('NFC').toLocaleLowerCase().includes(query.normalize('NFC'))) found.set(summary.id, null);
    }
    for (const item of content?.sessions ?? []) found.set(item.sessionId, item);
    const matches = sessions.filter(summary => found.has(summary.id)).sort(byListOrder);
    const rows = matches.map(summary => searchUnitBlock(summary, found.get(summary.id) ?? null, content?.query ?? ''));
    rowWindow.begin(list, rows.length > FULL_LIST_LIMIT);
    reconcileList(list, rows.length ? [{ key: 'search:body', content: '', make: () => node('div', 'session-search-body'), sync: body => reconcileRows(body, rows) }] : []);
    // Avoid caching query-specific views and status lines as blocks.
    if (searchView) list.prepend(searchView.line());
    if (contentSearch.error) list.append(node('div', 'sidebar-search-status is-error', sidebarText('sidebar.search.failed', { reason: contentSearch.error })));
    else if (!content) list.append(node('div', 'sidebar-search-status', sidebarText('sidebar.search.searching')));
    else if (content.truncated) list.append(node('div', 'sidebar-search-status', sidebarText('sidebar.search.truncated')));
    if (!matches.length && (content || contentSearch.error)) {
      list.append(node('div', 'folder-empty sidebar-search-empty', sidebarText('sidebar.search.empty')));
    }
  } else {
    rowWindow.begin(list, sessions.length > FULL_LIST_LIMIT);
    reconcileList(list, listBlocks(sessions, all, folders, scope, Boolean(snapshot)));
    // Close any context menu opened on an active card removed by collapse.
    closeContextMenuIfDetached('.session-active-card, .session-active-more');
    // Clear drag state, dimming and drop markers if a redraw replaced the dragged folder header.
    if (folderDrag && !folderDrag.header.isConnected) endFolderDrag();
  }
  if (query && rebuild) {
    // New search rows already include selection, pane chips and relative time.
    syncTimeTimer();
  } else {
    // Synchronize selection, pane chips and time text outside the content key on reused rows.
    applySelection(list);
    refreshTimeTexts(list, sessions);
  }
  restoreFocus(focus);
  restoreListAnchor(list, anchor);
  // Fill the range around the restored position. New rows already include current selection, chips and time text.
  rowWindow.finish();
}

/** Search result row with its content matches in one element so both scroll in and out together. */
function searchUnitBlock(summary: SessionSummary, item: SearchSession | null, query: string): Block {
  const row = listRowBlock(summary, false, null);
  let content: string | undefined;
  return {
    key: row.key,
    get content() { return content ??= item ? JSON.stringify([row.content, query, item]) : row.content; },
    // Match lines wrap to one or two lines, so measure each result with matches on its own.
    size: item ? `hits:${query}:${summary.id}` : row.size,
    guess: (row.guess ?? 0) + (item ? 6 + 26 * Math.max(1, item.hits.length) + (item.more ? 18 : 0) : 0),
    sessionId: summary.id,
    make: () => {
      const unit = node('div', 'session-search-unit');
      unit.append(row.make());
      if (item) unit.append(hitsBlock(item, query, (turnId, target) => {
        if (app.backendUnavailable) return;
        closeSidebarAfterPick();
        jumpToMessage(summary.id, turnId, target, query);
      }));
      return unit;
    },
  };
}

/** Shell terminal panes for this project or all shells without project selection. Engine terminals appear separately as conversations. */
function openShells(): Pane[] {
  const scope = scopeProject();
  const projects = app.snapshot?.projects ?? [];
  // Only show shells whose deepest registered project containing their actual working path is this project. Other projects' shells share the same pane layout.
  return app.panes.filter(pane => pane.terminal && !pane.terminal.sessionId && (!scope || deepestProject(pane.terminal.cwd, projects)?.id === scope.id));
}

/** Include new shellRow inputs in the open shell content key. applySelection handles current state and chips. */
function shellContent(pane: Pane) {
  const terminal = pane.terminal!;
  return JSON.stringify([pane.id, terminal.cwd, terminal.shellLabel, terminal.status, uiLanguage()]);
}

/** Click an open shell row to focus its pane. Reuse conversation components and show a pane icon only when unfocused. */
function shellRow(pane: Pane): HTMLElement {
  const terminal = pane.terminal!;
  const focused = pane.id === app.focusedId;
  const item = node('div', `session-item terminal-item is-single-line${focused ? ' active' : ''}`);
  item.dataset.terminalPane = pane.id;
  const body = node('div', 'session-item-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  const label = `${terminal.shellLabel || sidebarText('sidebar.shell.label')} · ${basename(terminal.cwd)}`;
  body.setAttribute('aria-label', sidebarText('sidebar.shell.aria', { label }));
  body.title = terminal.cwd;
  // Mark ended shells with the conversation activity indicator. The pane remains until closed.
  const state = terminal.status === 'exited' || terminal.status === 'failed'
    ? `<span class="session-item-activity tone-queue"><span class="session-item-activity-text">${escapeHtml(sidebarText('sidebar.shell.ended'))}</span></span>` : '';
  body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1"><span class="terminal-item-icon" aria-hidden="true">${icon('terminal-window', 13, 'ic-inline')}</span>`
    + `<div class="session-item-title">${escapeHtml(label)}</div>${state}</div><span class="session-item-time-cell">`
    + `${focused ? '' : paneIconChipHtml()}</span></div>`;
  // Reused rows look up the current pane by ID instead of retaining the original pane object.
  const paneId = pane.id;
  const pick = () => { const current = app.panes.find(candidate => candidate.id === paneId); if (!current) return; focusPane(current); closeSidebarAfterPick(); };
  body.addEventListener('click', pick);
  body.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); } });
  item.append(body);
  return item;
}

// Project files and conversations sections

/**
 * Default file section height and minimum during divider drags. Read the conversation minimum from its single definition in app.css (112px) during dragging.
 */
const TREE_DEFAULT_H = 160;
const TREE_MIN_H = 72;
const WORKTREES_MIN_H = 64;
const HISTORY_MIN_H = 72;
/** Store both section heights alongside sectionPrefs even though SectionPrefs in projects.ts omits them. */
type SectionSizes = SectionPrefs & { worktreesHeight?: number; historyHeight?: number };
let sectionsKey = '';

function sectionHead(head: HTMLElement, label: string, iconName: string, open: boolean, toggle: () => void, count?: number, actions?: HTMLElement[], pick?: HTMLElement) {
  head.tabIndex = 0;
  head.setAttribute('role', 'button');
  head.setAttribute('aria-expanded', String(open));
  head.innerHTML = `<span class="folder-toggle" aria-hidden="true">${icon(open ? 'caret-down' : 'caret-right', 10)}</span><span class="folder-name">${icon(iconName, undefined, 'ic-inline folder-sec-icon')}`
    + `<span class="folder-label">${escapeHtml(label)}</span></span>${count === undefined ? '' : `<span class="folder-count">${count}</span>`}`;
  if (pick) head.append(pick);
  if (actions?.length) {
    const wrap = node('div', 'folder-actions sidebar-section-actions');
    wrap.append(...actions);
    head.append(wrap);
  }
  head.onclick = event => { if (!(event.target as Element).closest('.folder-actions')) toggle(); };
  head.onkeydown = event => { if ((event.key === 'Enter' || event.key === ' ') && event.target === head) { event.preventDefault(); toggle(); } };
}

function headButton(iconName: string, title: string, run: () => void): HTMLButtonElement {
  const button = node('button', 'sidebar-section-btn') as HTMLButtonElement;
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.innerHTML = icon(iconName, undefined, 'ic-inline');
  button.addEventListener('click', event => { event.stopPropagation(); run(); });
  return button;
}

function toggleSection(projectId: string, which: 'tree' | 'list') {
  // Remember the last rendered project for the header. Ignore it after switching views or teardown.
  if (projectListShowing() || scopeProject()?.id !== projectId) return;
  const prefs = sectionPrefs(projectId);
  saveSectionPrefs(projectId, which === 'tree' ? { treeCollapsed: !prefs.treeCollapsed } : { listCollapsed: !prefs.listCollapsed });
  sectionsKey = '';
  renderSidebar();
  // Synchronize the right file tool tab's tree and empty state on tree collapse or expansion.
  const project = scopeProject();
  if (which === 'tree' && project) syncFilesTool(project.path);
}

/**
 * On each project render show the file tree, divider and conversation header and apply saved heights and collapse states. Hide them elsewhere.
 * Expand the list during search to expose results even if conversations were collapsed.
 */
function renderProjectSections(count: number | undefined, searching: boolean) {
  const project = projectListShowing() ? undefined : scopeProject();
  const tree = document.getElementById('project-tree')!;
  const body = document.getElementById('project-tree-body')!;
  const split = document.getElementById('sidebar-split')!;
  const head = document.getElementById('sessions-head')!;
  const list = document.getElementById('session-list')!;
  document.getElementById('sidebar')!.classList.toggle('project-view', Boolean(project));
  if (!project) {
    // Always hide. Checking sectionsKey left the old tree and header visible when a divider drag cleared the key before leaving.
    tree.classList.add('hidden'); split.classList.add('hidden'); head.classList.add('hidden'); list.hidden = false; sectionsKey = '';
    document.getElementById('sidebar-split-worktrees')!.classList.add('hidden');
    document.getElementById('sidebar-split-history')!.classList.add('hidden');
    document.getElementById('project-worktrees')!.classList.add('hidden'); worktreesKey = '';
    document.getElementById('project-history')!.classList.add('hidden'); historyKey = ''; historyShown = false; historyTicket++;
    syncSidebarTree(body, null);
    return;
  }
  // Show the project's app-created worktree group only when worktrees exist.
  renderWorktreeSection(project);
  renderHistorySection(project);
  const prefs = sectionPrefs(project.id);
  const missing = folderMissing(project.path);
  const key = JSON.stringify([project.id, project.path, prefs, count, missing, searching, hostSupports('project-edit')]);
  if (key !== sectionsKey) {
    sectionsKey = key;
    tree.classList.remove('hidden');
    tree.classList.toggle('collapsed', Boolean(prefs.treeCollapsed));
    tree.classList.toggle('fill', Boolean(prefs.listCollapsed) && !prefs.treeCollapsed && !searching);
    tree.style.setProperty('--tree-h', `${prefs.treeHeight ?? TREE_DEFAULT_H}px`);
    // Without a folder the file section shows only guidance and is excluded from resizing. Hide the ineffective divider.
    split.classList.toggle('hidden', Boolean(prefs.treeCollapsed || prefs.listCollapsed || missing));
    // Fix worktree and history heights only when saved. Otherwise keep automatic sizing.
    const sizes = prefs as SectionSizes;
    for (const [id, name, value] of [['project-worktrees', '--wt-h', sizes.worktreesHeight], ['project-history', '--history-h', sizes.historyHeight]] as const) {
      const section = document.getElementById(id)!;
      section.classList.toggle('sized', value !== undefined);
      if (value !== undefined) section.style.setProperty(name, `${value}px`); else section.style.removeProperty(name);
    }
    head.classList.remove('hidden');
    list.hidden = Boolean(prefs.listCollapsed) && !searching;
    // Group new file, new folder, Git, content search, quick open and package view in the header context menu (sidebarTreeHeadGroups in files-panel.ts).
    // The ellipsis opens the same menu for keyboard and touch. Keep only refresh on the header.
    const treeHead = document.getElementById('project-tree-head')!;
    const treeMore = headButton('dots-three', sidebarText('sidebar.section.treeMenuTitle'), () => openContextMenuFor(treeHead, treeMore));
    treeMore.setAttribute('aria-haspopup', 'menu');
    sectionHead(treeHead, sidebarText('sidebar.section.files'), 'folder', !prefs.treeCollapsed, () => toggleSection(project.id, 'tree'), undefined,
      prefs.treeCollapsed || missing ? [] : [treeMore, headButton('arrows-clockwise', sidebarText('sidebar.section.refreshTree'), () => refreshSidebarTree())]);
    sectionHead(head, shellText('shell.sidebar.h2'), 'chat-circle', !prefs.listCollapsed, () => toggleSection(project.id, 'list'), count);
    if (missing) body.replaceChildren(node('p', 'files-tree-note', sidebarText('sidebar.section.folderMissing')));
  }
  // Synchronize visibility and collapse every time because they change independently of the key. Check list.hidden since search shows even collapsed conversations.
  const worktrees = document.getElementById('project-worktrees')!;
  const history = document.getElementById('project-history')!;
  document.getElementById('sidebar-split-worktrees')!.classList.toggle('hidden',
    worktrees.classList.contains('hidden') || !!document.getElementById('project-worktrees-body')!.hidden || !!list.hidden);
  document.getElementById('sidebar-split-history')!.classList.toggle('hidden',
    history.classList.contains('hidden') || history.classList.contains('collapsed') || !!list.hidden);
  syncSidebarTree(body, prefs.treeCollapsed || missing ? null : project.path);
}

let worktreesKey = '';
function renderWorktreeSection(project: Project) {
  const section = document.getElementById('project-worktrees')!;
  const list = projectWorktrees(project);
  const collapsed = worktreeListCollapsed();
  // Show the section for Git projects even without worktrees to allow opening setup preferences.
  const git = gitFolder(project.path);
  const key = JSON.stringify([project.id, collapsed, list, git, app.snapshot?.sessions.map(item => [item.id, item.title]), historyPlace(project)]);
  if (key === worktreesKey) return;
  worktreesKey = key;
  section.classList.toggle('hidden', !list.length && !git);
  if (!list.length && !git) return;
  const settings = headButton('gear-six', sidebarText('sidebar.section.worktreeSettings'), () => openWorktreeSettings(project, settings));
  sectionHead(document.getElementById('project-worktrees-head')!, sidebarText('sidebar.section.worktrees'), 'tree-structure', !collapsed, () => { toggleWorktreeList(); worktreesKey = ''; renderSidebar(); }, list.length, [settings]);
  const body = document.getElementById('project-worktrees-body')!;
  body.hidden = collapsed;
  // Select the worktree containing the focused conversation's working folder. Clicking a row opens its linked conversation and updates the location.
  const here = worktreeForFolder(historyPlace(project))?.id;
  body.replaceChildren(...list.map(record => worktreeRow(record, { selected: record.id === here, afterPick: closeSidebarAfterPick })));
}

// Project history section

const HISTORY_SCOPE_KEY = hostScoped('lair-sidebar-history-scope');
/** Number of visible commits at once. Direct users to the Git panel history tab for more. */
const HISTORY_ROWS = 50;
/** Narrow graph lane limit matching the narrow history panel. */
const HISTORY_LANES = 5;
export type HistoryScope = 'related' | 'all';
let historyScope: HistoryScope = (() => { try { return localStorage.getItem(HISTORY_SCOPE_KEY) === 'all' ? 'all' : 'related'; } catch { return 'related'; } })();
let historyKey = '';
let historyTicket = 0;
let historyShown = false;
/** Track rendered location, scope and content signature. Keep the list visible during same-location refreshes and skip unchanged redraws. */
let historyPaintedFor = '';
let historySignature = '';
/** Latest commit subject for the collapsed header and its source location and scope. Clear when either changes. */
let historySummaryFor = '';
let historySummaryText = '';
/** Last history read start time. Throttle focus refreshes because repeated Git calls are costly on Windows. */
let historyReadAt = 0;
const HISTORY_FOCUS_MIN_MS = 30_000;

// Refresh on window focus without adding a recurring timer. Limit reads to once every 30 seconds even during frequent switches.
// Schedule one read after the remaining interval for throttled focus events so external commits appear without requiring another focus event.
let historyFocusTimer = 0;
function historyOnFocus() {
  historyFocusTimer = 0;
  if (!historyShown) return;
  // For a closed sidebar clear only the key without a timer. setSidebar calls renderSidebar on opening to refresh.
  if (!app.sidebarOpen) { historyKey = ''; return; }
  const wait = HISTORY_FOCUS_MIN_MS - (Date.now() - historyReadAt);
  if (wait > 0) { historyFocusTimer = window.setTimeout(historyOnFocus, wait); return; }
  historyKey = '';
  renderSidebar();
}
window.addEventListener('focus', () => { if (!historyFocusTimer) historyOnFocus(); });

/** Refresh history after commit or remote operations. Update only the header summary when collapsed and skip hidden views. */
export function refreshSidebarHistory() {
  if (!historyShown) return;
  if (!app.sidebarOpen) { historyKey = ''; return; }
  historyKey = '';
  renderSidebar();
}

/** Use the focused conversation's working folder if inside this project root or its worktree. Otherwise use the project root. */
function historyPlace(project: Project): string {
  const focused = app.panes.length ? paneFolder(focusedPane()) : '';
  if (!focused) return project.path;
  const trim = (path: string) => path.replace(/[\\/]+$/, '');
  const root = trim(project.path);
  const here = trim(focused);
  if (here === root || here.startsWith(`${root}/`) || here.startsWith(`${root}\\`)) return focused;
  const tree = worktreeForFolder(focused);
  return tree && projectWorktrees(project).some(record => record.id === tree.id) ? focused : project.path;
}

/** Expose history scope and project history visibility to AI commands and context menus. shown is false with the sidebar closed. */
export function historyScopeInfo(): { scope: HistoryScope; shown: boolean } {
  return { scope: historyScope, shown: historyShown && app.sidebarOpen };
}

export function setHistoryScope(next: HistoryScope) {
  if (historyScope === next) return;
  historyScope = next;
  try { localStorage.setItem(HISTORY_SCOPE_KEY, next); } catch { /* If saving fails, start with current scope next run. */ }
  historyKey = '';
  renderSidebar();
}

function renderHistorySection(project: Project) {
  const section = document.getElementById('project-history')!;
  const missing = folderMissing(project.path);
  section.classList.toggle('hidden', missing);
  historyShown = !missing;
  if (missing) { historyKey = ''; return; }
  // Skip reads with the sidebar closed. Preserve historyKey so opening reads only for changed or cleared keys.
  if (!app.sidebarOpen) return;
  const place = historyPlace(project);
  const key = JSON.stringify([project.id, place, historyScope, isHistoryCollapsed(), uiLanguage()]);
  if (key === historyKey) return;
  historyKey = key;
  const scope = node('span', 'sidebar-history-seg');
  scope.title = sidebarText('sidebar.history.scopeTitle');
  for (const [value, label] of [['related', sidebarText('sidebar.history.scope.current')], ['all', sidebarText('sidebar.history.scope.all')]] as const) {
    const item = node('button', `sidebar-history-seg-btn${historyScope === value ? ' on' : ''}`, label) as HTMLButtonElement;
    item.type = 'button';
    item.setAttribute('aria-pressed', String(historyScope === value));
    item.addEventListener('click', event => { event.stopPropagation(); setHistoryScope(value); });
    scope.append(item);
  }
  const collapsed = isHistoryCollapsed();
  const head = document.getElementById('project-history-head')!;
  sectionHead(head, sidebarText('sidebar.section.history'), 'git-branch', !collapsed, () => setHistoryCollapsed(!isHistoryCollapsed()), undefined, collapsed ? [] : [scope]);
  const body = document.getElementById('project-history-body')!;
  body.hidden = collapsed;
  section.classList.toggle('collapsed', collapsed);
  const ticket = ++historyTicket;
  const paintedFor = JSON.stringify([place, historyScope, uiLanguage()]);
  // Create the collapsed latest commit summary once after rebuilding the header. Reuse the last subject for matching location and scope and update only text on response.
  const summary = collapsed ? node('span', 'sidebar-history-summary') : null;
  const showSummary = (text: string) => { if (summary) { summary.textContent = text; summary.title = text; } };
  if (summary) {
    if (paintedFor !== historySummaryFor) { historySummaryFor = paintedFor; historySummaryText = ''; }
    showSummary(historySummaryText);
    head.querySelector('.folder-name')?.after(summary);
  }
  if (collapsed) { dropHistoryMenu(body); body.replaceChildren(); historyPaintedFor = ''; historySignature = ''; }
  else historySummaryFor = '';
  // Keep the list visible when refreshing the same location to avoid flicker and double layout from a loading label.
  if (!collapsed && (paintedFor !== historyPaintedFor || !body.childElementCount)) {
    dropHistoryMenu(body);
    body.replaceChildren(node('p', 'files-tree-note', sidebarText('sidebar.history.reading')));
    historyPaintedFor = ''; historySignature = '';
  }
  historyReadAt = Date.now();
  // Share the Git history tab request (changes.ts readPage). Current scope covers current and tracking branches plus the base branch for worktrees.
  const base = historyScope === 'related' ? worktreeForFolder(place)?.baseRef : undefined;
  void window.lair.changes({ kind: 'list-history', folder: place, skip: 0, scope: historyScope, ...(base ? { base } : {}) })
    .then(({ history }) => {
      if (ticket !== historyTicket) return;
      if (collapsed) {
        // Show only the latest commit subject when collapsed. Clear outside repositories or without commits.
        historySummaryText = history?.git === 'none' || history?.git === 'missing' ? '' : history?.commits[0]?.subject ?? '';
        showSummary(historySummaryText);
        return;
      }
      // Skip unchanged renders, common after focus or commit refreshes.
      const signature = JSON.stringify([history?.git, history?.start, history?.more, history?.commits.slice(0, HISTORY_ROWS).map(commit => [commit.oid, commit.refs]), history?.marks]);
      if (paintedFor === historyPaintedFor && signature === historySignature) return;
      paintHistory(body, place, history);
      historyPaintedFor = paintedFor; historySignature = signature;
    })
    .catch(() => {
      if (ticket !== historyTicket) return;
      if (collapsed) { historySummaryText = ''; showSummary(''); return; }
      dropHistoryMenu(body);
      body.replaceChildren(node('p', 'files-tree-note', sidebarText('sidebar.history.error')));
      historyPaintedFor = ''; historySignature = '';
    });
}

/** Close row menus before replacing the entire history section to avoid stale targets. */
function dropHistoryMenu(body: HTMLElement) {
  closeContextMenuIn(body);
}

function paintHistory(body: HTMLElement, place: string, history: HistoryList | undefined) {
  dropHistoryMenu(body);
  const note = (key: 'sidebar.history.notRepo' | 'sidebar.history.empty' | 'sidebar.history.error') => body.replaceChildren(node('p', 'files-tree-note', sidebarText(key)));
  if (!history) { note('sidebar.history.error'); return; }
  if (history.git === 'none' || history.git === 'missing') { note('sidebar.history.notRepo'); return; }
  if (history.git === 'empty' || !history.commits.length) { note('sidebar.history.empty'); return; }
  const commits = history.commits.slice(0, HISTORY_ROWS);
  const more = history.more || history.commits.length > commits.length;
  const rows = layoutGraph(commits, history.start, more);
  const width = graphWidth(rows, HISTORY_LANES);
  const unpushed = new Set(history.marks?.unpushed ?? []);
  const incoming = new Set(history.marks?.incoming ?? []);
  // .sidebar-history CSS narrows hash and time columns and label widths.
  const list = node('div', 'history-list');
  commits.forEach((commit, at) => {
    const isIncoming = incoming.has(commit.oid);
    const isUnpushed = unpushed.has(commit.oid);
    const head = commit.oid === history.start;
    const cut = rows[at].lanes > HISTORY_LANES ? changesText('changes.history.lanesCut', { n: rows[at].lanes }) : undefined;
    // Clicking a commit opens Git history for the folder without checking out. There is no channel yet for passing commit selection.
    const row = graphHistoryRow(commit, () => openGit(place, null, 'history'),
      { graph: graphRowSvg(rows[at], width, { incoming: isIncoming, unpushed: isUnpushed, head }), color: rows[at].color, head, incoming: isIncoming, unpushed: isUnpushed, cut }, 1, { folder: place, surface: 'sidebar' });
    list.append(row);
  });
  const all = node('button', 'lair-handoff-open sidebar-history-all', sidebarText('sidebar.history.openAll')) as HTMLButtonElement;
  all.type = 'button';
  all.addEventListener('click', () => openGit(place, all, 'history'));
  body.replaceChildren(list, all);
}

type SectionZone = 'tree' | 'worktrees' | 'list' | 'history';
type SectionHeightField = 'treeHeight' | 'worktreesHeight' | 'historyHeight';
type ZoneMeasure = { zone: SectionZone; height: number; min: number };

/**
 * Resize section heights by dragging dividers as in VS Code SplitView.
 * All three dividers grow or shrink the nearest sections above and below first. Stop shrinking at each minimum and pass the remainder onward.
 * Conversations fill remaining space without a fixed height. Double-click resets files to default and clears saved worktree and history heights. Arrow keys move 24px vertically.
 */
function wireSectionSplit() {
  const list = document.getElementById('session-list')!;
  const sections = {
    tree: { element: document.getElementById('project-tree')!, variable: '--tree-h', field: 'treeHeight' as SectionHeightField, sized: false },
    worktrees: { element: document.getElementById('project-worktrees')!, variable: '--wt-h', field: 'worktreesHeight' as SectionHeightField, sized: true },
    history: { element: document.getElementById('project-history')!, variable: '--history-h', field: 'historyHeight' as SectionHeightField, sized: true },
  };
  const sectionZones = Object.keys(sections) as Array<keyof typeof sections>;
  /** Measure visible heights and minima once at drag start. Remeasuring during drag would let applied heights shift the limits. */
  const measure = (): Map<SectionZone, ZoneMeasure> => {
    const project = scopeProject();
    const shown: Array<[SectionZone, HTMLElement, number]> = [];
    const tree = sections.tree.element;
    if (project && !tree.classList.contains('hidden') && !tree.classList.contains('collapsed') && !folderMissing(project.path)) shown.push(['tree', tree, TREE_MIN_H]);
    const worktrees = sections.worktrees.element;
    if (!worktrees.classList.contains('hidden') && !document.getElementById('project-worktrees-body')!.hidden) shown.push(['worktrees', worktrees, WORKTREES_MIN_H]);
    if (!list.hidden) shown.push(['list', list, parseFloat(getComputedStyle(list).minHeight) || 0]);
    const history = sections.history.element;
    if (!history.classList.contains('hidden') && !history.classList.contains('collapsed')) shown.push(['history', history, HISTORY_MIN_H]);
    return new Map(shown.map(([zone, element, min]) => [zone, { zone, height: Math.round(element.getBoundingClientRect().height), min }]));
  };
  /** Compute heights for delta d with each side ordered nearest first. Clamp d by total shrink capacity without a maximum height. */
  const plan = (start: Map<SectionZone, ZoneMeasure>, up: SectionZone[], down: SectionZone[], d: number): Map<SectionZone, number> => {
    const result = new Map<SectionZone, number>();
    const above = up.map(zone => start.get(zone)).filter((item): item is ZoneMeasure => Boolean(item));
    const below = down.map(zone => start.get(zone)).filter((item): item is ZoneMeasure => Boolean(item));
    if (!above.length || !below.length) return result;
    const give = (items: ZoneMeasure[]) => items.reduce((sum, item) => sum + Math.max(0, item.height - item.min), 0);
    const move = Math.round(Math.max(-give(above), Math.min(give(below), d)));
    if (move === 0) return result;
    const grow = move > 0 ? above : below;
    const shrink = move > 0 ? below : above;
    let rest = Math.abs(move);
    result.set(grow[0].zone, grow[0].height + rest);
    for (const item of shrink) {
      const take = Math.min(rest, Math.max(0, item.height - item.min));
      if (take > 0) result.set(item.zone, item.height - take);
      rest -= take;
      if (rest <= 0) break;
    }
    return result;
  };
  /** Track one drag or arrow action. Save initial inline variables and .sized to restore if unchanged. */
  const begin = (up: SectionZone[], down: SectionZone[]) => {
    const start = measure();
    const before = sectionZones.map(zone => {
      const { element, variable } = sections[zone];
      return { zone, value: element.style.getPropertyValue(variable), sized: element.classList.contains('sized') };
    });
    let result = new Map<SectionZone, number>();
    /**
     * Set CSS variables only for files, worktrees and history. Leave conversations flexible. On movement fix all visible sized sections at displayed or new heights.
     * Otherwise flex would proportionally shrink already compressed sections again (e.g. files at 72 instead of 260 in a short window), invalidating calculations.
     * Restore initial state for zero movement.
     */
    const paint = (next: Map<SectionZone, number>) => {
      result = next;
      for (const { zone, value, sized } of before) {
        const { element, variable, sized: marks } = sections[zone];
        const height = next.size ? next.get(zone) ?? start.get(zone)?.height : undefined;
        if (height !== undefined) {
          if (marks) element.classList.add('sized');
          element.style.setProperty(variable, `${height}px`);
        } else {
          if (marks) element.classList.toggle('sized', sized);
          if (value) element.style.setProperty(variable, value); else element.style.removeProperty(variable);
        }
      }
    };
    /** If any section changed, save all visible heights as displayed. Skip saving if unchanged. */
    const commit = () => {
      const project = scopeProject();
      if (!project || !result.size) return;
      const prefs: SectionSizes = {};
      for (const zone of sectionZones) {
        const height = result.get(zone) ?? start.get(zone)?.height;
        if (height !== undefined) prefs[sections[zone].field] = Math.round(height);
      }
      saveSectionPrefs(project.id, prefs);
      sectionsKey = '';
    };
    return { plan: (d: number) => plan(start, up, down, d), paint, commit };
  };
  const wire = (splitId: string, up: SectionZone[], down: SectionZone[], reset: () => void) => {
    const split = document.getElementById(splitId)!;
    split.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !scopeProject()) return;
      event.preventDefault();
      const startY = event.clientY;
      const drag = begin(up, down);
      split.setPointerCapture(event.pointerId);
      split.classList.add('dragging');
      const move = (next: PointerEvent) => drag.paint(drag.plan(next.clientY - startY));
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        split.classList.remove('dragging');
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', finish);
        split.removeEventListener('pointercancel', finish);
        split.removeEventListener('lostpointercapture', finish);
        drag.commit();
      };
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', finish);
      split.addEventListener('pointercancel', finish);
      split.addEventListener('lostpointercapture', finish);
    });
    split.addEventListener('dblclick', reset);
    split.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      const step = begin(up, down);
      step.paint(step.plan(event.key === 'ArrowDown' ? 24 : -24));
      step.commit();
    });
  };
  const clear = (field: 'worktreesHeight' | 'historyHeight') => () => {
    const project = scopeProject();
    if (!project) return;
    const prefs: SectionSizes = { [field]: undefined };
    saveSectionPrefs(project.id, prefs);
    sectionsKey = '';
    renderSidebar();
  };
  wire('sidebar-split', ['tree'], ['worktrees', 'list', 'history'], () => {
    const project = scopeProject();
    if (project) { saveSectionPrefs(project.id, { treeHeight: TREE_DEFAULT_H }); sectionsKey = ''; renderSidebar(); }
  });
  wire('sidebar-split-worktrees', ['worktrees', 'tree'], ['list', 'history'], clear('worktreesHeight'));
  wire('sidebar-split-history', ['list', 'worktrees', 'tree'], ['history'], clear('historyHeight'));
}

export function setSidebar(open: boolean, keepSearch = false) {
  // End pane drags on sidebar toggles because workspace movement or an overlay invalidates the original coordinates.
  if (open !== app.sidebarOpen) endPaneGestures(true);
  setSidebarOpen(open);
  // A docked list shifts the workspace by its width without a backdrop.
  const docked = open && sidebarDocks();
  const appRoot = document.getElementById('app')!;
  // Apply push mode instantly to avoid per-frame pane layout. Set the no-transition marker before changing spacing.
  appRoot.classList.toggle('sidebar-push-mode', sidebarDocks());
  appRoot.classList.toggle('sidebar-docked', docked);
  document.getElementById('sidebar')!.classList.toggle('hidden', !open);
  document.getElementById('sidebar-overlay')!.classList.toggle('hidden', !open || docked);
  document.getElementById('sidebar-toggle')!.classList.toggle('active', open);
  // Remember visibility only in push mode. Ignore overlay openings in narrow windows.
  if (sidebarDocks()) { try { localStorage.setItem(DOCKED_OPEN_KEY, String(open)); } catch { /* If saving fails, start open next run. */ } }
  syncTimeTimer();
  scheduleWidthSeparatorSync();
  // Remove map drag and menu handlers on close and reattach to the same map on reopen.
  if (!open) releasePaneDock(document.getElementById('pane-dock'));
  if (open && !keepSearch) {
    const search = document.getElementById('search-input') as HTMLInputElement;
    search.value = ''; setSearch('');
    requestContentSearch('', () => {});
    renderSidebar();
  } else if (open) renderPaneDock();
  // A list rendered while hidden has no viewport height, so its visible rows are drawn on opening.
  if (open) rowWindow.update();
}

function blockedNotice(): boolean {
  if (!metadataBlocked()) return false;
  toast(sidebarText(app.backendUnavailable ? 'sidebar.blocked.offline' : app.metadataBusy ? 'sidebar.blocked.saving' : 'sidebar.blocked.other'), 3500);
  return true;
}

async function setPinned(summary: SessionSummary, pinned: boolean, item: HTMLElement) {
  if (blockedNotice()) return;
  item.classList.toggle('favorite', pinned);
  // After direct row changes force the next render to rebuild the list from saved values.
  // Clearing keys forces full reconstruction during reconciliation. Do the same for any new direct row mutations.
  renderedShape = '';
  await metadata(() => window.lair.request({ kind: 'set-session-pinned', sessionId: summary.id, pinned }), sidebarText('sidebar.pin.failed'), undefined, 'list');
}

async function renameSession(summary: SessionSummary) {
  if (blockedNotice()) return;
  const title = await promptModal({ title: commonText('common.rename'), value: summary.title, confirmLabel: commonText('common.save'), maxLength: 80,
    validate: value => validTitle(value) ? '' : sidebarText('sidebar.rename.invalid') });
  if (!title || title === summary.title || blockedNotice()) return;
  await editSessions([{ kind: 'rename-session', sessionId: summary.id, title }], sidebarText('sidebar.rename.failed'));
}

async function moveSession(summary: SessionSummary, folderId: string | null) {
  if (blockedNotice()) return;
  await editSessions([{ kind: 'move-session-folder', sessionId: summary.id, folderId }], sidebarText('sidebar.move.failed'));
}

/** Check only the set prepared by renderSidebar for descendants in other organizational folders. */
export function hasScatteredSubsFor(summary: SessionSummary): boolean {
  const sessions = app.snapshot?.sessions;
  return Boolean(sessions) && hasScatteredSubs(sessions!, summary.id);
}

export function gatherSubsLabel(summary: SessionSummary): string {
  return sidebarText(summary.folderId ? 'sidebar.sub.gatherHere' : 'sidebar.sub.gatherUnfiled');
}

/** Gather children in the parent's organizational folder. The backend moves the conversation and all descendants (folderId is null for an unfiled parent). */
export async function gatherSubs(summary: SessionSummary) {
  await moveSession(summary, summary.folderId ?? null);
}

/** Existing folder picker result shared by new folder creation and physical folder linking. */
type PickedPlace = { path: string; trust?: boolean };

function nameOfPath(path: string): string {
  return basename(path).normalize('NFC').slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * The new folder dialog takes a name to create a directory under the configured location.
 * Choosing an existing directory fills in its name and links that directory.
 */
export async function createFolder(): Promise<SessionFolder | null> {
  if (blockedNotice()) return null;
  let picked: PickedPlace | null = null;
  let pickedName = '';
  const name = await promptModal({ title: sidebarText('sidebar.folder.newTitle'), placeholder: sidebarText('sidebar.folder.namePlaceholder'), confirmLabel: sidebarText('sidebar.folder.create'), maxLength: 60,
    validate: value => validFolderName(value) ? '' : sidebarText('sidebar.folder.nameInvalid'),
    pick: { label: sidebarText('sidebar.folder.pickExisting'), run: async () => {
      const place = await pickExistingFolder(sidebarText('sidebar.folder.pickHeading'));
      if (!place) return null;
      picked = place; pickedName = nameOfPath(place.path);
      return { name: pickedName, note: sidebarText('sidebar.folder.linkNote', { path: place.path }) };
    } } });
  if (!name || blockedNotice()) return null;
  // Clearing the name cannot switch back to creation. Always link the selected directory and retain any edited name.
  const place: FolderPlace = picked ? picked : 'new';
  let created: SessionFolder | null = null;
  const before = new Set((app.snapshot?.folders ?? []).map(folder => folder.id));
  await metadata(async () => {
    const value = await window.lair.request({ kind: 'create-session-folder', name, place });
    created = value.folders.find(folder => !before.has(folder.id)) || value.folders.find(folder => folder.name === name) || null;
    return value;
  }, sidebarText('sidebar.folder.createFailed'));
  return created;
}

/** To start a conversation from the folder header, resolve any missing physical folder first and then open a new chat pane. */
export async function newChatInFolder(folder: SessionFolder) {
  if (app.backendUnavailable) return;
  let path = folder.path;
  if (!path) {
    const linked = await chooseLinkPlace(folder, sidebarText('sidebar.folder.needReal'));
    if (!linked) return;
    path = linked;
  }
  openNewChat(false, { dest: { folderId: folder.id, path } });
  setSidebar(false);
  focusCurrentPane();
}

/** Offer directory creation or existing directory selection and link it. Return the linked path or null on cancellation or failure. */
function chooseLinkPlace(folder: SessionFolder, heading: string): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    let working = false;
    const finish = (value: string | null) => { if (!settled) { settled = true; resolve(value); } };
    const link = async (pick: boolean) => {
      working = true;
      if (blockedNotice()) { finish(null); return; }
      let place: FolderPlace | null = 'new';
      if (pick) place = await pickExistingFolder(sidebarText('sidebar.folder.pickHeadingNamed', { name: folder.name }));
      if (!place || blockedNotice()) { finish(null); return; }
      await metadata(() => window.lair.request({ kind: 'set-session-folder-path', folderId: folder.id, place: place! }),
        sidebarText('sidebar.folder.linkFailed'));
      finish(app.snapshot?.folders.find(item => item.id === folder.id)?.path ?? null);
    };
    showSheet(heading, [
      { label: sidebarText('sidebar.folder.makeReal'), iconName: 'folder', run: () => { void link(false); } },
      { label: sidebarText('sidebar.folder.pickExisting'), iconName: 'folder-open', run: () => { void link(true); } },
    ]);
    // Check shortly afterward for sheet dismissal to avoid waiting indefinitely for a result.
    const watch = window.setInterval(() => {
      if (settled) { window.clearInterval(watch); return; }
      if (!document.querySelector('.folder-picker-overlay') && !working) { window.clearInterval(watch); finish(null); }
    }, 300);
  });
}

/** Change or establish the physical folder link from the header menu without moving existing conversation working folders. */
export async function relinkFolder(folder: SessionFolder) {
  if (blockedNotice()) return;
  await chooseLinkPlace(folder, sidebarText(folder.path ? 'sidebar.folder.relink' : 'sidebar.folder.link'));
}

function showFolderPicker(summary: SessionSummary) {
  const folders = app.snapshot?.folders || [];
  const current = summary.folderId || null;
  showSheet(sidebarText('sidebar.row.moveToFolder'), [
    { label: sidebarText('sidebar.folder.uncategorized'), iconName: 'folder-open', current: !current, run: () => { if (current) void moveSession(summary, null); } },
    ...folders.map(folder => ({ label: folder.name, current: current === folder.id, run: () => { if (current !== folder.id) void moveSession(summary, folder.id); } })),
  ], { label: sidebarText('sidebar.folder.newInList'), run: () => { void createFolder().then(folder => { if (folder) void moveSession(summary, folder.id); }); } });
}

/**
 * Change project ownership (null clears it). Preserve organizational folder, working folder and worktree history.
 * Explain in the result notice that only ownership changed and the working folder stayed the same.
 */
async function setSessionProject(summary: SessionSummary, project: Project | null) {
  if (blockedNotice()) return;
  const done = await editSessions([{ kind: 'set-session-project', sessionId: summary.id, projectId: project?.id ?? null }], sidebarText('sidebar.project.setFailed'));
  if (done) toast(`${project ? sidebarText('sidebar.project.setDone', { name: project.name }) : sidebarText('sidebar.project.cleared')} ${projectScopeNotes(summary).join(' · ')}`, 7000);
}

/** Offer no project and registered projects, marking the current owner. Explain above the list that the working folder stays unchanged. */
function showProjectPicker(summary: SessionSummary) {
  const projects = app.snapshot?.projects ?? [];
  const current = homeProject(summary, projects, app.snapshot?.worktrees)?.id ?? null;
  showSheet(sidebarText('sidebar.row.setProject'), [
    { label: sidebarText('sidebar.project.none'), iconName: 'folder-open', current: !current, run: () => { if (current) void setSessionProject(summary, null); } },
    ...projects.map(project => ({ label: project.name, iconName: 'folder', current: current === project.id, run: () => { if (current !== project.id) void setSessionProject(summary, project); } })),
  ]);
  const note = node('div', 'project-pick-note');
  for (const line of projectScopeNotes(summary)) note.append(node('div', 'project-pick-note-line', line));
  document.querySelector('.folder-picker-overlay .folder-picker-title')?.after(note);
}

export async function renameFolder(folder: SessionFolder) {
  if (blockedNotice()) return;
  const name = await promptModal({ title: sidebarText('sidebar.folder.renameTitle'), value: folder.name, confirmLabel: commonText('common.save'), maxLength: 60,
    validate: value => validFolderName(value) ? '' : sidebarText('sidebar.folder.nameInvalid') });
  if (!name || name === folder.name || blockedNotice()) return;
  await metadata(() => window.lair.request({ kind: 'rename-session-folder', folderId: folder.id, name }), sidebarText('sidebar.folder.renameFailed'));
}

export async function removeFolder(folder: SessionFolder, count: number) {
  if (blockedNotice()) return;
  const lines = [sidebarText('sidebar.folder.deleteName', { name: folder.name })];
  if (count > 0) lines.push(sidebarText('sidebar.folder.deleteMoved', { n: count }));
  // Remove only the sidebar entry.
  lines.push(folder.path ? sidebarText('sidebar.folder.deleteKeepReal', { path: folder.path }) : sidebarText('sidebar.folder.deleteNoReal'));
  const body = lines.join('\n\n');
  // Skip confirmation only for organizational folders with no conversations. Check the full snapshot because display count excludes favorites. Ask if unavailable.
  const empty = !!app.snapshot && !app.snapshot.sessions.some(session => session.folderId === folder.id);
  if (!empty && !await confirmDialog({ title: sidebarText('sidebar.folder.deleteConfirm'), body, confirmLabel: commonText('common.delete'), danger: true }) || blockedNotice()) return;
  await metadata(() => window.lair.request({ kind: 'remove-session-folder', folderId: folder.id }), sidebarText('sidebar.folder.deleteFailed'));
}

export function wireSidebar() {
  document.getElementById('sidebar-toggle')!.addEventListener('click', () => setSidebar(!app.sidebarOpen));
  document.getElementById('sidebar-overlay')!.addEventListener('click', () => setSidebar(false));
  // Drag the right edge to resize. CSS limits only displayed width if stored width exceeds half the window.
  const sidebar = document.getElementById('sidebar')!;
  const saved = Number.parseInt(localStorage.getItem(WIDTH_KEY) || '', 10);
  if (Number.isFinite(saved) && saved >= MIN_WIDTH) setSidebarWidth(saved);
  wireWidthDrag(sidebar.querySelector<HTMLElement>('.sidebar-resize-handle')!, sidebar, {
    key: WIDTH_KEY, edge: 'right', apply: setSidebarWidth,
    clamp: clampSidebarWidth,
    cssRoot: document.getElementById('app')!,
    cssProp: '--sidebar-width',
    defaultWidth: DEFAULT_SIDEBAR_WIDTH,
  });
  // Offer folder creation in context menus on blank space, conversation rows and folder headers. Show the disabled reason for read-only remote access there.
  // Resynchronize the list when input availability changes.
  onInputOpenChange(() => { renderSidebar(); });
  wireSectionSplit();
  // Handle session list settings and window width transitions. Close the docked list when narrowing and restore saved visibility when widening.
  document.querySelectorAll<HTMLButtonElement>('[data-sidebar-mode]').forEach(button =>
    button.addEventListener('click', () => setSidebarMode(button.dataset.sidebarMode === 'overlay' ? 'overlay' : 'push')));
  renderSidebarModeSetting();
  const followMode = (event: StorageEvent): void => {
    if (event.key === MODE_KEY && event.storageArea === localStorage) applySidebarMode(sidebarMode());
  };
  window.addEventListener('storage', followMode);
  const stopFollowing = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    window.removeEventListener('storage', followMode);
    window.removeEventListener('pagehide', stopFollowing);
  };
  window.addEventListener('pagehide', stopFollowing);
  // The main process forwards mobile session list mode changes from settings.setScreen to this window.
  window.addEventListener('lair-screen-settings', event => {
    const mode = (event as CustomEvent<{ sidebarMode?: unknown }>).detail?.sidebarMode;
    if (mode === 'push' || mode === 'overlay') setSidebarMode(mode);
  });
  WIDE.addEventListener('change', () => { if (sidebarMode() === 'push') setSidebar(WIDE.matches && dockedOpenSaved()); });
  if (sidebarDocks() && dockedOpenSaved()) setSidebar(true);
  const search = document.getElementById('search-input') as HTMLInputElement;
  let frame = 0;
  let contentTimer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener('input', () => {
    cancelAnimationFrame(frame);
    clearTimeout(contentTimer);
    frame = requestAnimationFrame(() => { setSearch(search.value); renderSidebar(); });
    // Send content searches after 100ms, reduced from 300ms to shorten perceived wait.
    // search.ts discards stale responses via seq.
    contentTimer = setTimeout(() => requestContentSearch(search.value, () => { if (app.search.trim()) renderSidebar(); }), 100);
  });
  // From search, Down enters results and Escape clears. Navigate the list with Up and Down.
  const list = document.getElementById('session-list')!;
  wireAttachDrop(list);
  wireRowOpen(list);
  const focusables = () => Array.from(list.querySelectorAll<HTMLElement>('.session-item-body, .session-active-body, .search-hit'))
    // Check ordinary conversation row visibility directly to avoid forcing layout of offscreen bodies.
    .filter(element => (element.classList.contains('session-item-body') ? element.parentElement! : element).offsetParent !== null);
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && search.value) {
      event.preventDefault();
      event.stopPropagation();
      cancelAnimationFrame(frame); clearTimeout(contentTimer);
      search.value = ''; setSearch('');
      requestContentSearch('', () => {});
      renderSidebar();
    } else if (event.key === 'ArrowDown' && app.search.trim()) {
      const first = focusables()[0];
      if (first) { event.preventDefault(); first.focus(); }
    }
  });
  list.addEventListener('keydown', event => {
    if (!app.search.trim() || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    const items = focusables();
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) { search.focus(); return; }
    items[Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
  });
}
