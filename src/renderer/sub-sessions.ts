// Subconversation helpers for sidebar tree layout, creation, parent navigation and detachment.
// Sidebar rows, pane headers and overflow sheets share actions. Menu builders use only lightweight synchronous canCreateSub summary checks.
import { GUEST_FEATURE_START_PICK } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import type { SessionSummary } from '../shared/contracts.js';
import { app, createAccountField, metadataBlocked, openSession, paneSession, refreshAllAndWait, scheduleRender, setBusy } from './state.js';
import type { MenuItem } from './context-menu.js';
import { engineIdOf } from './engine-label.js';
import { focusPromptInput } from './pane-place.js';
import { showSheet, toast, type SheetRow } from './modals.js';
import { messageOf } from './util.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as composerText } from '../shared/i18n/composer.js';

/** Sidebar and pane menus share three actions and conditions. Disable creation and detachment when blocked since they change the list. */
export function subSessionItems(summary: SessionSummary, block: string): MenuItem[] {
  const items: MenuItem[] = [];
  if (canCreateSub(summary)) items.push({ label: sidebarText('sidebar.sub.create'), icon: 'chat-circle', disabled: block || undefined, run: () => { void createSubSession(summary); } });
  if (summary.parentId) {
    items.push({ label: sidebarText('sidebar.sub.goParent'), icon: 'caret-up', run: () => goToParent(summary) });
    items.push({ label: sidebarText('sidebar.sub.detach'), icon: 'x', disabled: block || undefined, run: () => { void detachFromParent(summary); } });
  }
  if (canMoveUnder(summary)) items.push({ label: sidebarText('sidebar.sub.moveUnder'), icon: 'caret-down', disabled: block || moveBusyReason(summary) || undefined, run: () => showParentPicker(summary) });
  return items;
}

/** Offer reparenting only for non-temporary conversations using summary data alone. */
export function canMoveUnder(summary: SessionSummary): boolean {
  return !summary.temporary && !summary.settingsAssistant;
}

/** Running reason from summary flags or empty text. Show backend refusals for unknown states in a toast. */
export function moveBusyReason(summary: SessionSummary): string {
  const running = summary.status === 'running' || summary.status === 'waiting-approval' || summary.status === 'stopping';
  return running || summary.compacting || summary.queued || summary.held || summary.delegating ? sidebarText('sidebar.sub.moveBusy') : '';
}

/** Cap candidates per sheet since it renders all rows without search or virtualization. */
const PICKER_PAGE = 50;

/**
 * Scan the entire list for eligible parents of C only once on click or drag start.
 * Exclude C and all descendants to prevent cycles, plus temporary and setup assistant conversations. No depth limit. Backend decides eligibility.
 */
function eligibleParents(target: SessionSummary): SessionSummary[] {
  const sessions = app.snapshot?.sessions;
  if (!sessions || target.temporary || target.settingsAssistant) return [];
  const children = new Map<string, SessionSummary[]>();
  for (const item of sessions) {
    if (!item.parentId) continue;
    const siblings = children.get(item.parentId);
    if (siblings) siblings.push(item); else children.set(item.parentId, [item]);
  }
  // Visit the target and all descendants iteratively to avoid deep recursion. A visited set prevents cycles without limiting steps.
  const below = new Set<string>([target.id]);
  const pending: string[] = [target.id];
  while (pending.length) {
    const id = pending.pop() as string;
    for (const child of children.get(id) ?? []) {
      if (below.has(child.id)) continue;
      below.add(child.id);
      pending.push(child.id);
    }
  }
  return sessions
    .filter(item => !below.has(item.id) && !item.temporary && !item.settingsAssistant);
}

export function attachCandidates(target: SessionSummary): SessionSummary[] {
  return eligibleParents(target).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** Build eligible parent IDs once at drag start. */
export function attachableParentIds(target: SessionSummary): Set<string> {
  return new Set(eligibleParents(target).map(item => item.id));
}

/** Compute parent candidates once on click. Show More reopens the sheet with the next batch if any remain. */
export function showParentPicker(target: SessionSummary): void {
  if (metadataBlocked()) return;
  openParentSheet(target, attachCandidates(target), 0);
}

function openParentSheet(target: SessionSummary, candidates: SessionSummary[], offset: number): void {
  const shown = candidates.slice(offset, offset + PICKER_PAGE);
  const remaining = candidates.length - offset - shown.length;
  const rows: SheetRow[] = [];
  if (target.parentId && offset === 0) rows.push({ label: sidebarText('sidebar.sub.detach'), iconName: 'x', run: () => { void detachFromParent(target); } });
  for (const item of shown) {
    const title = item.title || sidebarText('sidebar.row.untitled');
    rows.push({ label: title, current: item.id === target.parentId, run: () => { void setParent(target, item.id); } });
  }
  if (!candidates.length && !rows.length) rows.push({ label: sidebarText('sidebar.sub.moveNone'), disabled: true, run: () => {} });
  showSheet(sidebarText('sidebar.sub.movePickTitle'), rows,
    remaining > 0 ? { label: sidebarText('sidebar.sub.moveMore', { count: remaining }), run: () => openParentSheet(target, candidates, offset + PICKER_PAGE) } : undefined);
}

/** Sheet rows and drag-and-drop share reparenting. Show failures including running-state refusals in a toast. */
export async function setParent(target: SessionSummary, parentSessionId: string): Promise<void> {
  if (metadataBlocked()) return;
  setBusy('metadataBusy', true); scheduleRender();
  try {
    await window.lair.request({ kind: 'session-set-parent', sessionId: target.id, parentSessionId });
    if (target.parentId !== parentSessionId) toast(sidebarText('sidebar.sub.moveDone'), 5000);
  }
  catch (reason) { toast(sidebarText('sidebar.sub.moveFailed', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); setBusy('metadataBusy', false); scheduleRender(); }
}

/**
 * Build an ID-to-summary Map once per sessions array during renderSidebar. Menu providers read only cached values
 * without scanning the list during construction. Rebuild on the next render after array replacement.
 */
const summaryIndexes = new WeakMap<SessionSummary[], Map<string, SessionSummary>>();

export function summaryIndex(sessions: SessionSummary[]): Map<string, SessionSummary> {
  let index = summaryIndexes.get(sessions);
  if (!index) {
    index = new Map(sessions.map(item => [item.id, item]));
    summaryIndexes.set(sessions, index);
  }
  return index;
}

/**
 * For gathering children, cache IDs of parents with descendants in other organizational folders once per sessions array.
 * Build during renderSidebar. Menus only read the cached set through hasScatteredSubs.
 * A folder mismatch between parent and child implicates that parent and every ancestor. Matching pairs preserve the folder along a chain.
 * Mark each affected parent and its ancestors until reaching a marked node. This bounds total work to O(n) and stops cycles.
 */
const scatteredIndexes = new WeakMap<SessionSummary[], Set<string>>();

export function scatteredParentIds(sessions: SessionSummary[]): Set<string> {
  let marked = scatteredIndexes.get(sessions);
  if (marked) return marked;
  marked = new Set<string>();
  const byId = summaryIndex(sessions);
  for (const child of sessions) {
    const parent = child.parentId ? byId.get(child.parentId) : undefined;
    if (!parent || child.parentRole === 'screen' || (parent.folderId ?? null) === (child.folderId ?? null)) continue;
    let up: SessionSummary | undefined = parent;
    while (up && !marked.has(up.id)) {
      marked.add(up.id);
      up = up.parentId ? byId.get(up.parentId) : undefined;
    }
  }
  scatteredIndexes.set(sessions, marked);
  return marked;
}

/** Menus read only the existing set. Return false without computing if absent. */
export function hasScatteredSubs(sessions: SessionSummary[], sessionId: string): boolean {
  return scatteredIndexes.get(sessions)?.has(sessionId) ?? false;
}

/** Allow child creation for non-temporary conversations without depth limits. Backend makes the final decision. */
export function canCreateSub(summary: SessionSummary): boolean {
  return !summary.temporary;
}

/** Within the rendered list, nested maps indented conversation IDs to depths of at least one and children maps parents to child summaries in list order. */
export interface SubTree { nested: Map<string, number>; children: Map<string, SessionSummary[]> }

/**
 * Build the parent-to-children Map in one O(n) pass per rendered list. Use ordinary rows for missing parents.
 * Depth is the unbounded length of the in-list ancestor chain. Compute once per ID using a depth cache.
 * Keep cyclic parent chains as ordinary rows outside nested and children.
 */
export function buildSubTree(sessions: SessionSummary[]): SubTree {
  const byId = new Map<string, SessionSummary>();
  for (const summary of sessions) byId.set(summary.id, summary);
  // Map IDs to depths with -1 for ordinary rows due to cycles. visiting tracks pending calculations.
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const levelOf = (start: SessionSummary): number => {
    const known = levels.get(start.id);
    if (known !== undefined) return known;
    // Stack unknown conversations while ascending. Cache on descent after reaching a root, external parent, known depth or cycle.
    const stack: SessionSummary[] = [];
    let base = 0;
    let current: SessionSummary | undefined = start;
    while (current) {
      const memo = levels.get(current.id);
      if (memo !== undefined) { base = memo; break; }
      if (visiting.has(current.id)) { base = -1; break; }
      visiting.add(current.id);
      stack.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
      // Without a parent in the list, the top conversation has depth zero.
      if (!current) base = 0;
    }
    for (let index = stack.length - 1; index >= 0; index--) {
      const item = stack[index];
      visiting.delete(item.id);
      // Assign -1 to the entire chain on cycles. Otherwise increment down from the top, starting at zero for parentless roots.
      const hasParentInList = Boolean(item.parentId && byId.has(item.parentId));
      base = base < 0 ? -1 : hasParentInList ? base + 1 : 0;
      levels.set(item.id, base);
    }
    return levels.get(start.id) ?? 0;
  };
  const nested = new Map<string, number>();
  const children = new Map<string, SessionSummary[]>();
  for (const summary of sessions) {
    if (!summary.parentId) continue;
    const level = levelOf(summary);
    if (level < 1) continue;
    nested.set(summary.id, level);
    const siblings = children.get(summary.parentId);
    if (siblings) siblings.push(summary); else children.set(summary.parentId, [summary]);
  }
  return { nested, children };
}

/** Parent accounts are absent from summaries. Check open pane conversations first, then read conversation state once if needed. */
async function parentAccount(sessionId: string): Promise<string | undefined> {
  for (const pane of app.panes) {
    const session = paneSession(pane);
    if (session?.id === sessionId) return session.account;
  }
  const value = await window.lair.sessionState(sessionId, 1);
  return value.session?.id === sessionId ? value.session.account : undefined;
}

/** Create and open a child inheriting the parent's working folder, project, organizational folder, engine, model and account. */
export async function createSubSession(parent: SessionSummary): Promise<void> {
  if (metadataBlocked() || !canCreateSub(parent)) return;
  const engine = engineIdOf(parent.engine);
  // Remember focus before creation locks the composer so unlocking restores it via focusBeforeLock in composer.ts.
  focusPromptInput();
  setBusy('creating', true); scheduleRender();
  try {
    const account = await parentAccount(parent.id);
    const value = await window.lair.request({ kind: 'create-session', projectPath: parent.projectPath, ...(parent.projectId ? { projectId: parent.projectId } : {}),
      ...(parent.folderId ? { folderId: parent.folderId } : {}), engine, model: parent.model, ...createAccountField({ engine, account, accountPicked: true }),
      ...(hostSupports(GUEST_FEATURE_START_PICK) ? { accountAuto: true as const } : {}), parentSessionId: parent.id });
    const created = value.session;
    if (!created) throw new Error(composerText('composer.send.createNotConfirmed'));
    await refreshAllAndWait();
  } catch (reason) {
    toast(sidebarText('sidebar.sub.createFailed', { reason: messageOf(reason) }), 5000);
  } finally { setBusy('creating', false); scheduleRender(); }
}

/** Open the parent. Do nothing when the list lacks a parent (no parentId). */
export function goToParent(summary: SessionSummary): void {
  if (summary.parentId) openSession(summary.parentId, undefined, 'human');
}

/** Detach without confirmation since the action is reversible. */
export async function detachFromParent(summary: SessionSummary): Promise<void> {
  if (metadataBlocked() || !summary.parentId) return;
  setBusy('metadataBusy', true); scheduleRender();
  try { await window.lair.request({ kind: 'session-detach-parent', sessionId: summary.id }); }
  catch (reason) { toast(sidebarText('sidebar.sub.detachFailed', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); setBusy('metadataBusy', false); scheduleRender(); }
}
