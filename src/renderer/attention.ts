import { chatRefDisplay } from './chat-ref-display.js';
import { ENGINE_IDS } from '../shared/contracts.js';
import { SCHEDULE_ALL_BLOCKED } from '../shared/schedules.js';
import { t as workText } from '../shared/i18n/work-panels.js';
// Manage the header bell and popover, precise navigation, the next-item shortcut,
// read receipts for visible conversations and in-app notifications. The runtime builds the list from conversation history and sends a snapshot.
import type { BrowserOriginScope } from '../shared/browser-origins.js';
import type { AttentionItem, AttentionTarget, Session, SessionSummary } from '../shared/contracts.js';
import { approvalKey, respondApproval } from './approval-response.js';
import { raiseToFullButton, raiseToFullOfferedFor, raiseToFullRespond } from './approval-raise.js';
import { appActionExternalNote, appActionFields, appActionTitle } from './app-action-approval.js';
import { browserActionActions, browserActionBody, browserActionRemember, browserActionNotes, browserHandoffActions, browserHandoffLines, browserOriginActions, browserOriginLines, handoffUnavailable, handoffWebNote } from './browser-approval.js';
import { openChanges } from './changes.js';
import { heldReasonText } from './backend-text.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { allowSessionButton, commandAllowOffered, ensureTurnShown } from './chat.js';
import { hostSupports } from './host-features.js';
import { icon } from './icon-render.js';
import { toast } from './modals.js';
import { homeProject } from './project-paths.js';
import { GUEST_FEATURE_SESSION_APPROVAL, GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { inputOpen } from './view-only.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { openSchedulePanel } from './schedule-panel.js';
import { afterLeavingSettings, engineAccountRowId, leaveRemoteScreen, onSettingsClose, revealSetting, settingsOpen, workspaceCovered } from './settings-view.js';
import { onRemoteScreenClosed } from './remote-screen.js';
import { startBlocked } from './start-gate.js';
import { closeSidebarAfterPick, openListedSession } from './sidebar.js';
import { app, peekPane, sessionPanes, ensureApprovalConsent, focusedPane, isNoFolderPathShape, isTemporarySession, livePane, paneSession, paneTargetSession, paneVisible, refreshAllAndWait, scheduleRender, seenAsTemporary, sessionExists, type Pane } from './state.js';
import { revealAcrossSets } from './pane-place.js';
import { showPaneAlert } from './pane-alert.js';
import { flashMessage, escapeHtml, formatRelativeTime, messageOf, node } from './util.js';
import { keyLabel, onKeysChange } from './keybindings.js';
import { notifyBrowser } from './web-notify.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as attentionText } from '../shared/i18n/attention.js';
import { t as commonText } from '../shared/i18n/common.js';
import { panelNav, panelState, syncRows, type PanelNav, type SyncItem } from './panel-kit.js';
import { t as appActionsText } from '../shared/i18n/app-actions.js';

/** Resolve labels with t() at use time so module initialization does not freeze the text. */
const kindLabel = (kind: keyof typeof KIND_ICON) => attentionText(`attention.kind.${kind}`);
const KIND_ICON = {
  approval: 'shield-check', question: 'chat-circle', failed: 'x-circle', unknown: 'warning', held: 'pause', result: 'check-circle',
  delegation: 'hourglass-high', checks: 'x-circle', schedule: 'clock',
  budget: 'warning', 'browser-wait': 'arrow-bend-up-left',
};
const GROUPS: { label: () => string; kinds: AttentionItem['kind'][]; seg: 'waiting' | 'problems' | 'other' }[] = [
  { label: () => attentionText('attention.group.waiting'), kinds: ['approval', 'question', 'budget', 'browser-wait'], seg: 'waiting' },
  { label: () => attentionText('attention.group.problems'), kinds: ['failed', 'unknown', 'schedule'], seg: 'problems' },
  { label: () => attentionText('attention.kind.checks'), kinds: ['checks'], seg: 'other' },
  { label: () => attentionText('attention.kind.held'), kinds: ['held'], seg: 'other' },
  { label: () => attentionText('attention.kind.delegation'), kinds: ['delegation'], seg: 'other' },
  { label: () => attentionText('attention.kind.result'), kinds: ['result'], seg: 'other' },
];
/** Use the waiting and issue groups directly from GROUPS to color the bell badge.
 * Held items have a separate group but require manual resumption, so both rows and badges use the waiting warning color from app.css. */
const WAITING_KINDS = GROUPS.find(group => group.seg === 'waiting')!.kinds;
const PROBLEM_KINDS = GROUPS.find(group => group.seg === 'problems')!.kinds;

type AttentionFilter = 'all' | 'waiting' | 'problems' | 'other';
let filter: AttentionFilter = 'all';
let nav: PanelNav | null = null;
let shownMinute = 0;
/** Display values for card comparisons, supplied by the renderer to avoid looking up conversations per card. */
/** noFolderCwd marks the neutral directory of a folderless conversation. Show the no-working-folder label instead of the approval path. */
interface CardView { project: string; temporary: boolean; noFolderCwd: boolean }
/** Index rendered items by key so menu providers can reuse them without scanning the list. */
const paintedItems = new Map<string, AttentionItem>();
export function paintedAttentionItem(key: string | undefined): AttentionItem | undefined { return key === undefined ? undefined : paintedItems.get(key); }
// Schedules have no conversation. Only seen sent on expansion in the schedule panel clears them, never a read receipt.
const READ_CLEARS = new Set<AttentionItem['kind']>(['failed', 'unknown', 'result']);

/** Last read timestamp sent per conversation. Never resend the same timestamp. */
const sentSeen = new Map<string, string>();
let lastJumpKey = '';
let busy = false;
/** The bell popover handle alone tracks whether it is open. Closing sets it to null. */
let popover: PopoverHandle | null = null;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Rendered panes only. Respect single-pane mode and width limits. None are visible under settings, the remote overlay or remote screen. */
function visiblePanes(): Pane[] {
  if (workspaceCovered()) return [];
  return peekPane?.peek.full() ? [peekPane] : sessionPanes().filter(paneVisible);
}

export function visibleSessionIds(): Set<string> {
  return new Set(visiblePanes().map(pane => paneSession(pane)?.id).filter((id): id is string => Boolean(id)));
}

/**
 * Latest completion rendered in this pane. Take the later of the request completion used by the runtime for unread status
 * and the completion of a restart or compaction entry.
 */
function latestEndedAt(session: Session): string | undefined {
  const ended = [...session.turns].reverse().find(turn => turn.status === 'completed' || turn.status === 'failed'
    || turn.status === 'unknown' || turn.status === 'interrupted');
  const times = ended ? [ended.completedAt ?? ended.createdAt] : [];
  // Include restart and compaction completions rendered in this conversation. The server compares automatic restart failures against that timestamp.
  for (const item of session.compactions ?? []) if (item.completedAt) times.push(item.completedAt);
  return times.length ? times.reduce((a, b) => Date.parse(b) > Date.parse(a) ? b : a) : undefined;
}

/** After each render and on window focus, mark unread results in visible panes as read if the window is in front. */
export function markVisibleSeen() {
  const snapshot = app.snapshot;
  if (!snapshot || app.backendUnavailable || document.visibilityState !== 'visible' || !document.hasFocus()) return;
  const unread = new Set(snapshot.sessions.filter(summary => summary.unread).map(summary => summary.id));
  if (!unread.size) return;
  for (const pane of visiblePanes()) {
    // Mark visible engine terminal panes as read through the end of the last turn.
    const terminalId = pane.terminal?.sessionId;
    if (terminalId) {
      const through = snapshot.sessions.find(item => item.id === terminalId)?.terminal?.doneAt;
      if (!through || !unread.has(terminalId) ||sentSeen.get(terminalId) === through) continue;
      sentSeen.set(terminalId, through);
      window.lair.request({ kind: 'mark-seen', sessionId: terminalId, through }).catch(reason => console.warn('mark-seen failed', messageOf(reason)));
      continue;
    }
    const session = paneSession(pane);
    if (!session || !unread.has(session.id)) continue;
    const through = latestEndedAt(session);
    if (!through || sentSeen.get(session.id) === through) continue;
    sentSeen.set(session.id, through);
    window.lair.request({ kind: 'mark-seen', sessionId: session.id, through })
      .catch(reason => console.warn('mark-seen failed', messageOf(reason)));
  }
}

/** Target the approval card, the bottom queue row for a stalled wait, or otherwise the reply, falling back to the request bubble. */
function targetElement(pane: Pane, target: AttentionTarget): HTMLElement | null {
  const host = pane.host;
  if (!host) return null;
  const find = (selector: string) => host.querySelector<HTMLElement>(selector);
  if (target.kind === 'held' && target.queueItemId) return find(`[data-role="message-queue"] .queue-item[data-qid="${CSS.escape(target.queueItemId)}"]`);
  // Jump to the delegation card for pending delegated command approval.
  if (target.delegationId) {
    const cardSelector = `[data-msg-id="${CSS.escape(`delegation:${target.delegationId}`)}"]`;
    let card = find(cardSelector);
    // Successful delegations are grouped. If collapsed, click the group button to expand and search again without importing delegation.ts.
    if (!card) {
      const bundle = find(`.ld-bundle[data-delegation-ids~="${CSS.escape(target.delegationId)}"]`);
      if (bundle?.getAttribute('aria-expanded') === 'false') { bundle.click(); card = find(cardSelector); }
    }
    if (card) return card;
  }
  if (target.approvalId) {
    const card = find(`[data-approval-id="${CSS.escape(target.approvalId)}"]`);
    if (card) return card;
  }
  if (!target.turnId) return null;
  return find(`[data-msg-id="${CSS.escape(`${target.turnId}:reply`)}"]`) ?? find(`[data-msg-id="${CSS.escape(target.turnId)}"]`) ?? find(`[data-msg-id="${CSS.escape(`steer:${target.turnId}`)}"]`);
}

/** Open the conversation using the list rules and jump to the exact item location. */
export function goTo(target: AttentionTarget, source: 'attention' | 'schedule' = 'attention') {
  // While the welcome screen is open, attention items and OS or in-app notifications must not enter the workspace.
  if (startBlocked()) return;
  // Close the remote screen first so the destination conversation is visible.
  leaveRemoteScreen();
  // OS notifications, in-app notifications and next-item navigation must pass the settings exit check before switching conversations.
  if (settingsOpen()) { afterLeavingSettings(() => goTo(target, source)); return; }
  if (app.backendUnavailable) return;
  // Schedule failures have no conversation. Open the schedule panel and expand the schedule.
  if (target.scheduleId) { openSchedulePanel(target.scheduleId); return; }
  // Notify the user without opening deleted conversations.
  if (!sessionExists(target.sessionId)) { toast(attentionText('attention.toast.deleted')); return; }
  // An enlarged view (one pane or the full preview) carries over to the destination. Read it before navigation switches sets or closes the preview.
  const enlarged = Boolean(app.soloId) || peekPane?.peek.full() === true;
  const arrive = (pane: Pane) => {
    if (!enlarged) { arriveAt(target, pane); return; }
    if (pane === peekPane) peekPane.peek.expand(); else setPaneSolo(pane, true);
    // Locate the request after the enlarged layout is rendered, or the text reflows away from the scrolled position.
    requestAnimationFrame(() => arriveAt(target, pane));
  };
  if (source === 'schedule') {
    revealAcrossSets(target.sessionId).then(shown => {
      if (!shown) return;
      closeSidebarAfterPick();
      arrive(focusedPane());
    }).catch(reason => console.warn('reveal across sets failed', messageOf(reason)));
    return;
  }
  openListedSession(target.sessionId, true, arrive);
}

/** In the destination pane, handle check notifications or scroll to and highlight the request. */
function arriveAt(target: AttentionTarget, pane: Pane) {
  scheduleRender();
  // For checks, navigate first, then open the changed files panel on the PR tab for the item's folder. Opening sends seen with read-github to clear the item.
  if (target.kind === 'checks' && target.checks?.folder) {
    const folder = target.checks.folder;
    window.setTimeout(() => { void openChanges(folder, pane.host ?? document.body, undefined, { pr: true }); }, 0);
    return;
  }
  if (pane.terminal) return; // Engine terminal notifications have no request to locate in the body.
  // Wait for unloaded conversations to render before jumping so automatic bottom scrolling does not override the jump.
  const deadline = Date.now() + 5000;
  const tryJump = () => {
    if (!livePane(pane) || paneTargetSession(pane) !== target.sessionId) return;
    // In long conversations, extend the rendered window to include the request before locating it.
    if (target.turnId && ensureTurnShown(pane, target.turnId)) scheduleRender();
    const element = targetElement(pane, target);
    if (!element) { if (Date.now() < deadline) window.setTimeout(tryJump, 60); return; }
    // Queue rows sit outside the body, so leave automatic bottom scrolling enabled.
    if (element.closest('.chat-container')) pane.follow = false;
    element.scrollIntoView({ block: 'center' });
    flashMessage(element);
  };
  window.setTimeout(tryJump, 0);
}

/** Row clicks and the Open context menu action share this path. Also use this item as the starting point for next-item navigation. */
export function openAttentionItem(item: AttentionItem) {
  lastJumpKey = item.key;
  // Close the popover on navigation if still open.
  popover?.close();
  goTo(item);
}

/** Skip the last visited item if it still heads the list, for example while awaiting approval. */
export function goToNext() {
  if (startBlocked()) return;
  // Close the remote screen first to keep the underlying settings exit prompt from appearing over it.
  leaveRemoteScreen();
  // Choose only after passing the settings exit check. Going back preserves the navigation position.
  if (settingsOpen()) { afterLeavingSettings(goToNext); return; }
  const items = app.snapshot?.attention.filter(item => Object.hasOwn(KIND_ICON, item.kind)) ?? [];
  if (!items.length) { toast(attentionText('attention.toast.none'), 2500); return; }
  const index = items.findIndex(item => item.key === lastJumpKey);
  const item = index >= 0 ? items[(index + 1) % items.length] : items[0];
  lastJumpKey = item.key;
  goTo(item);
}

async function respond(item: AttentionItem, decision: 'accept' | 'decline', scope?: BrowserOriginScope, allowFor?: 'session', handoff?: 'agent') {
  const approval = item.approval!;
  await respondApproval({ sessionId: item.sessionId, turnId: item.turnId!, attemptId: approval.attemptId, approvalId: approval.id },
    { decision, ...(scope ? { scope } : {}), ...(allowFor ? { allowFor } : {}), ...(handoff ? { handoff } : {}) }, reason => attentionText('attention.error.approvalResponse', { reason }));
}

async function resume(item: AttentionItem) {
  if (app.backendUnavailable || busy) return;
  // Check consent using the approval mode of the conversation being resumed.
  if (!await ensureApprovalConsent(app.snapshot?.sessions.find(session => session.id === item.sessionId) ?? null)) return;
  busy = true; scheduleRender();
  try { await window.lair.request({ kind: 'queue-resume', sessionId: item.sessionId }); }
  catch (reason) { toast(attentionText('attention.error.resume', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); busy = false; scheduleRender(); }
}

async function markAllSeen() {
  if (app.backendUnavailable || busy) return;
  busy = true; scheduleRender();
  try { await window.lair.request({ kind: 'mark-all-seen' }); }
  catch (reason) { toast(attentionText('attention.error.markAll', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); busy = false; scheduleRender(); }
}

/** Inline approvals offer the same three options and share response state with chat approval cards. */
function approvalBlock(item: AttentionItem, view: CardView): HTMLElement {
  const approval = item.approval!;
  const key = approvalKey({ sessionId: item.sessionId, turnId: item.turnId!, attemptId: approval.attemptId, approvalId: approval.id });
  const block = node('div', 'attention-approval');
  if (approval.kind === 'browser-origin') {
    block.append(node('p', 'attention-note', attentionText('attention.approval.origin.head')), browserOriginLines({ origin: approval.origin, url: approval.url }),
      node('p', 'lair-approval-note', attentionText('attention.approval.origin.note')));
    const failure = app.approvalErrors.get(key);
    if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
    const closed = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    block.append(browserOriginActions(closed, (decision, scope) => { void respond(item, decision, scope); }, app.responding.has(key) ? attentionText('attention.approval.responding') : ''));
    return block;
  }
  if (approval.kind === 'browser-action') {
    block.append(node('p', 'attention-note', browserText('browser.approval.action.title')), browserActionBody(approval, { sessionId: item.sessionId, turnId: item.turnId! }), ...browserActionNotes(approval));
    const failure = app.approvalErrors.get(key);
    if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
    const closed = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    block.append(browserActionActions(browserActionRemember(approval), closed, (decision, scope) => { void respond(item, decision, scope); }, app.responding.has(key) ? attentionText('attention.approval.responding') : ''));
    return block;
  }
  if (approval.kind === 'mcp-tool') {
    const mcp = approval.mcp;
    if (!mcp) {
      block.append(node('p', 'attention-note', attentionText('attention.approval.mcp.head')), node('p', 'lair-approval-note', attentionText('attention.approval.mcp.note')));
      return block;
    }
    const head = node('p', 'attention-note', `${mcp.label} · ${mcp.title || mcp.tool}`);
    head.title = mcp.tool;
    const kindText = attentionText(mcp.readOnly ? 'attention.approval.mcp.read' : mcp.destructive ? 'attention.approval.mcp.destructive' : 'attention.approval.mcp.write');
    const badge = node('span', 'sp-ap-badge', kindText);
    badge.title = attentionText('attention.approval.mcp.badgeTitle');
    head.append(' ', badge);
    if (mcp.writeConfirm) head.append(' ', node('span', 'lair-approval-note', attentionText('attention.approval.mcp.writeConfirm')));
    block.append(head);
    if (mcp.changed) block.append(node('p', 'lair-approval-note', attentionText('attention.approval.mcp.changed')));
    if (mcp.input) {
      const details = node('details', 'lair-approval-details');
      details.append(node('summary', '', attentionText('attention.approval.mcp.input')), node('pre', '', mcp.input));
      block.append(details);
    }
    const failure = app.approvalErrors.get(key);
    if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
    const closed = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    const actions = node('div', 'lair-approval-actions');
    for (const decision of ['accept', 'decline'] as const) {
      const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost',
        app.responding.has(key) ? attentionText('attention.approval.responding') : attentionText(decision === 'accept' ? 'attention.approval.allowOnce' : 'attention.approval.deny'));
      button.dataset.act = decision;
      button.type = 'button';
      button.disabled = closed;
      button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) void respond(item, decision); });
      actions.append(button);
    }
    block.append(actions);
    return block;
  }
  if (approval.kind === 'browser-handoff') {
    block.append(node('p', 'attention-note', attentionText('attention.approval.handoff.head', { reason: chatRefDisplay(approval.reason ?? '') || attentionText('attention.approval.handoff.noReason') })), browserHandoffLines(approval));
    if (handoffUnavailable()) block.append(node('p', 'lair-approval-note', handoffWebNote()));
    const failure = app.approvalErrors.get(key);
    if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
    const closed = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    const answer = (decision: 'accept' | 'decline', handoff?: 'agent') => { void respond(item, decision, undefined, undefined, handoff); };
    block.append(browserHandoffActions(closed, answer, app.responding.has(key) ? attentionText('attention.approval.responding') : ''));
    return block;
  }
  if (approval.kind === 'app-action') {
    // Without appAction after truncation, the scope is unknown. Offer only navigation to the conversation, with no allow or deny actions.
    if (!approval.appAction) {
      const go = node('button', 'btn btn-ghost', appActionsText('appActions.attention.goChat'));
      go.type = 'button';
      go.dataset.act = 'go';
      go.addEventListener('click', event => { event.stopPropagation(); openAttentionItem(item); });
      const actions = node('div', 'attention-actions');
      actions.append(go);
      block.append(node('p', 'attention-note', appActionsText('appActions.attention.noInfo')), actions);
      return block;
    }
    // App approvals reuse the chat card components for title, action, target, changed value and undo, and share allow/deny response state.
    block.append(node('p', 'attention-note', appActionTitle(approval)), appActionFields(approval));
    const external = appActionExternalNote(approval);
    if (external) block.append(external);
    const failure = app.approvalErrors.get(key);
    if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
    const closed = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    const actions = node('div', 'lair-approval-actions');
    // Chain continuation cards use the same Continue and Stop labels as appActionCard in app-action-approval.ts.
    const chain = Boolean(approval.appAction.chain) && approval.appAction.action === 'chain.continue';
    for (const decision of ['accept', 'decline'] as const) {
      const label = chain ? appActionsText(decision === 'accept' ? 'appActions.chain.continue' : 'appActions.chain.stop')
        : attentionText(decision === 'accept' ? 'attention.approval.allowOnce' : 'attention.approval.deny');
      const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost',
        app.responding.has(key) ? attentionText('attention.approval.responding') : label);
      button.dataset.act = decision;
      button.type = 'button';
      button.disabled = closed;
      button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) void respond(item, decision); });
      actions.append(button);
    }
    block.append(actions);
    return block;
  }
  const fields = node('dl', 'lair-approval-fields');
  for (const [label, value] of [
    [attentionText('attention.approval.field.action'), approval.command ? wireLocal(approval.commandI18n, approval.command) : attentionText(approval.kind === 'command' ? 'attention.approval.runCommand' : 'attention.approval.changeFiles')],
    [attentionText('attention.approval.field.folder'), view.noFolderCwd ? commonText('common.noWorkFolder') : approval.cwd],
    [attentionText('attention.approval.field.reason'), approval.reason ? wireLocal(approval.reasonI18n, approval.reason) : attentionText('attention.approval.noReason')],
  ]) {
    const dd = node('dd');
    dd.append(node('code', '', value));
    fields.append(node('dt', '', label), dd);
  }
  block.append(fields);
  const failure = app.approvalErrors.get(key);
  if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); block.append(notice); }
  const actions = node('div', 'lair-approval-actions');
  for (const decision of ['accept', 'decline'] as const) {
    const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost',
      app.responding.has(key) ? attentionText('attention.approval.responding') : attentionText(decision === 'accept' ? 'attention.approval.allowOnce' : 'attention.approval.deny'));
    button.dataset.act = decision;
    button.type = 'button';
    button.disabled = app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable;
    button.addEventListener('click', event => { event.stopPropagation(); if (!button.disabled) void respond(item, decision); });
    actions.append(button);
    if (decision === 'accept' && commandAllowOffered(approval)) {
      const always = allowSessionButton(app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable, () => { void respond(item, 'accept', undefined, 'session'); });
      always.dataset.act = 'allow-session';
      always.addEventListener('click', event => { event.stopPropagation(); });
      actions.append(always);
    }
    // Items lack the request's execution approval mode. Look it up in an open pane, falling back to the conversation summary.
    if (decision === 'accept' && (raiseOfferMemo.get(item.key) ?? raiseToFullOfferedFor(item.sessionId, item.turnId, approval.kind))) {
      const raise = raiseToFullButton(app.responding.has(key) || app.stopping.has(item.sessionId) || app.backendUnavailable, () => {
        void raiseToFullRespond({ sessionId: item.sessionId, turnId: item.turnId!, attemptId: approval.attemptId, approvalId: approval.id },
          reason => attentionText('attention.error.approvalResponse', { reason }));
      });
      raise.dataset.act = 'raise';
      raise.addEventListener('click', event => { event.stopPropagation(); });
      actions.append(raise);
    }
  }
  block.append(actions);
  return block;
}

/** Resolve the project name from stored conversation membership. Return empty text for missing membership or older hosts without membership support. */
function projectName(sessionId: string): string {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  return summary && hostSupports(GUEST_FEATURE_SESSION_PROJECT) ? homeProject(summary, app.snapshot?.projects ?? [], app.snapshot?.worktrees)?.name ?? '' : '';
}

function row(item: AttentionItem & { kind: keyof typeof KIND_ICON }, view: CardView): HTMLElement {
  const wrap = node('div', `attention-row kind-${item.kind}`);
  wrap.setAttribute('role', 'listitem');
  wrap.dataset.key = item.key;
  const open = node('button', 'attention-open');
  open.type = 'button';
  open.title = attentionText('attention.row.open');
  open.dataset.act = 'open';
  const count = item.kind === 'held' && item.count && item.count > 1 ? attentionText('attention.row.heldCount', { n: item.count }) : '';
  // Localize generated conflict-copy titles only with explicit summary metadata. Preserve the original text if either is missing.
  open.innerHTML = `<span class="attention-icon" aria-hidden="true">${icon(KIND_ICON[item.kind], 15)}</span>`
    + '<span class="attention-main">'
    + `<span class="attention-top"><span class="attention-title">${escapeHtml(view.temporary ? attentionText('attention.row.temporary') : item.sessionTitle || attentionText('attention.row.untitled'))}</span>`
    + (view.project ? `<span class="attention-project" title="${escapeHtml(attentionText('attention.row.project'))}">${escapeHtml(view.project)}</span>` : '')
    + `<span class="attention-time" data-at="${escapeHtml(String(item.at))}" title="${escapeHtml(new Date(item.at).toLocaleString(uiLocale()))}">${escapeHtml(formatRelativeTime(item.at))}</span></span>`
    + `<span class="attention-line"><span class="attention-kind">${escapeHtml(kindLabel(item.kind))}${count}</span>`
    + (item.request && !view.temporary ? `<span class="attention-request">${escapeHtml(wireLocal(item.requestI18n, item.request))}</span>` : '') + '</span>'
    + `<span class="attention-detail">${escapeHtml(wireLocal(item.detailI18n, heldReasonText(item.detail)))}</span>`
    + '</span>';
  open.addEventListener('click', () => openAttentionItem(item));
  wrap.append(open);
  // Include approval fields for tool questions so phones can identify the type. Navigate to the card for answers.
  if ((item.kind === 'approval' || item.kind === 'question') && item.approval && item.approval.kind !== 'elicitation') wrap.append(approvalBlock(item, view));
  // The CLI prompts for engine terminal approvals.
  else if (item.key.startsWith('terminal-ask:')) wrap.append(node('p', 'attention-note', attentionText('attention.note.terminal')));
  else if (item.kind === 'approval') wrap.append(node('p', 'attention-note', attentionText('attention.note.approvalLong')));
  else if (item.kind === 'question') wrap.append(node('p', 'attention-note', attentionText('attention.note.question')));
  else if (item.kind === 'checks') wrap.append(node('p', 'attention-note', attentionText('attention.note.checks')));
  else if (item.kind === 'budget') wrap.append(node('p', 'attention-note', wireLocal({ key: 'budget.attention.note' }, '')));
  if (item.kind === 'held') {
    const actions = node('div', 'attention-actions');
    const button = node('button', 'btn btn-ghost', attentionText('attention.resume'));
    button.type = 'button';
    button.disabled = busy || app.backendUnavailable;
    button.dataset.act = 'resume';
    button.addEventListener('click', event => { event.stopPropagation(); void resume(item); });
    actions.append(button);
    wrap.append(actions);
  }
  // Show guidance only for command approvals (delegation-approval: prefix). Pending writes (delegation-apply:) open the delegation card without guidance or buttons.
  if (item.kind === 'delegation' && item.delegationId && item.key.startsWith('delegation-approval:')) wrap.append(node('p', 'attention-note', attentionText('attention.note.delegationApproval')));
  if (item.kind === 'schedule') {
    wrap.append(node('p', 'attention-note', attentionText('attention.note.schedule')));
    if (item.detailI18n?.args?.code === SCHEDULE_ALL_BLOCKED) {
      const actions = node('div', 'attention-actions');
      const button = node('button', 'btn btn-ghost', workText('workPanels.schedule.openAccountSettings'));
      button.type = 'button';
      button.addEventListener('click', event => {
        event.stopPropagation();
        popover?.close();
        const target = item.detailI18n?.args;
        const engine = ENGINE_IDS.find(id => id === target?.engine);
        const account = typeof target?.account === 'string' && target.account || 'default';
        revealSetting(engine ? { page: 'engines', detail: engine, row: engineAccountRowId(engine, account) } : { page: 'engines' });
      });
      actions.append(button);
      wrap.append(actions);
    }
  }
  if (item.kind === 'failed' || item.kind === 'unknown') {
    wrap.append(node('p', 'attention-note', attentionText(item.kind === 'failed' ? 'attention.note.failed' : 'attention.note.unknown')));
  }
  return wrap;
}

/** Cache Allow All visibility by item key for new cards during renderAttention. approvalBlock reuses it until syncRows finishes. */
const raiseOfferMemo = new Map<string, boolean>();

/** Create the filter bar once before the body. */
function ensureNav(body: HTMLElement): PanelNav {
  if (nav) return nav;
  nav = panelNav({ seg: { label: attentionText('attention.filter.aria'), value: filter,
    options: (['all', 'waiting', 'problems', 'other'] as const).map(value => ({ value, label: attentionText(`attention.filter.${value}`) })),
    onChange: value => { filter = value as AttentionFilter; renderAttention(); } } });
  body.before(nav.el);
  body.tabIndex = -1;
  body.setAttribute('role', 'list');
  return nav;
}

/** Position the popover below the header bell with their right edges aligned. */
function placeAttention(button: HTMLElement, panel: HTMLElement) {
  const rect = button.getBoundingClientRect();
  panel.style.top = `${Math.round(rect.bottom + 6)}px`;
  // On narrow screens the bell sits on the left. Limit the right margin to fit the popover (380px or viewport minus 16px) without left overflow.
  const width = Math.min(380, window.innerWidth - 16);
  const right = Math.min(Math.round(window.innerWidth - rect.right), window.innerWidth - 8 - width);
  panel.style.right = `${Math.max(8, right)}px`;
}

/** Open the popover. On close, hide and retain the DOM because context menus use rendered rows and paintedItems. */
function openAttention() {
  const button = el('attention-btn');
  const panel = el('attention-panel');
  panel.hidden = false;
  let handle: PopoverHandle | null = null;
  handle = openPopover({
    anchor: button,
    content: panel,
    place: () => placeAttention(button, panel),
    // Adding or removing header buttons moves the bell.
    observe: button.parentElement ? [button.parentElement] : [],
    onClose: () => {
      const hadFocus = panel.contains(document.activeElement);
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      button.classList.remove('active');
      if (popover === handle) popover = null;
      // Escape returns focus to the bell. Do the same on row clicks to avoid leaving focus in the hidden popover.
      if (hadFocus && button.isConnected) button.focus({ preventScroll: true });
    },
  });
  if (!handle) { panel.hidden = true; return; }
  popover = handle;
  button.setAttribute('aria-expanded', 'true');
  renderAttention();
  const first = el('attention-body').querySelector<HTMLElement>('[data-act="open"]') ?? el('attention-body');
  first.focus({ preventScroll: true });
}

/** Shared toggle for the bell, shortcut and command palette. */
function toggleAttention() {
  if (popover?.open) { popover.close(); return; }
  openAttention();
}

/** Render the header bell and popover. Match by key and sig to rebuild only changed cards and preserve expanded inputs and focus. */
export function renderAttention() {
  const items = app.snapshot?.attention.filter((item): item is AttentionItem & { kind: keyof typeof KIND_ICON } => Object.hasOwn(KIND_ICON, item.kind)) ?? [];
  const button = el('attention-btn');
  const badge = el('attention-count');
  // Check waiting items and issues in one pass. Badge color precedence is waiting, issues, then default.
  // needsYou controls the response-needed description. warn controls the warning color and includes held items.
  let needsYou = false;
  let warn = false;
  let problem = false;
  for (const item of items) {
    if (WAITING_KINDS.includes(item.kind)) needsYou = warn = true;
    else if (item.kind === 'held') warn = true;
    else if (PROBLEM_KINDS.includes(item.kind)) problem = true;
    if (needsYou && problem) break;
  }
  badge.textContent = items.length > 99 ? '99+' : String(items.length);
  badge.classList.toggle('hidden', !items.length);
  badge.classList.toggle('needs-you', warn);
  badge.classList.toggle('has-problem', problem && !warn);
  const open = popover?.open === true;
  button.classList.toggle('active', open);
  const label = items.length ? shellText(needsYou ? 'shell.attentionBtn.countNeeds' : 'shell.attentionBtn.count', { n: items.length }) : shellText('shell.attentionBtn.title');
  button.title = shellText('shell.attentionBtn.titleKeys', { label, key: keyLabel('attention'), next: keyLabel('next-attention') });
  button.setAttribute('aria-label', label);
  // Leave the list DOM untouched while closed.
  if (!open) return;
  // Build the conversation summary Map once on first use in this render.
  let summaries: Map<string, SessionSummary> | undefined;
  const summaryOf = (sessionId: string) => {
    summaries ??= new Map((app.snapshot?.sessions ?? []).map(summary => [summary.id, summary] as const));
    return summaries.get(sessionId);
  };
  // Compute Allow All visibility once per approval card for approvalBlock to reuse. Clear after syncRows.
  raiseOfferMemo.clear();
  const body = el('attention-body');
  const navNow = ensureNav(body);
  navNow.el.hidden = !items.length;
  const markAll = el<HTMLButtonElement>('attention-mark-all');
  markAll.disabled = busy || app.backendUnavailable || !items.some(item => READ_CLEARS.has(item.kind));
  // Changes to these shared conditions rebuild all cards regardless of individual values.
  const shared = JSON.stringify([busy, app.backendUnavailable, hostSupports(GUEST_FEATURE_SESSION_APPROVAL), inputOpen()]);
  const knowsProject = hostSupports(GUEST_FEATURE_SESSION_PROJECT);
  const projects = app.snapshot?.projects ?? [];
  const worktrees = app.snapshot?.worktrees;
  paintedItems.clear();
  const rows: SyncItem[] = [];
  const counts = { waiting: 0, problems: 0, other: 0 };
  for (const group of GROUPS) {
    const members = items.filter(item => group.kinds.includes(item.kind));
    counts[group.seg] += members.length;
    for (const item of members) paintedItems.set(item.key, item);
    if (!members.length || (filter !== 'all' && filter !== group.seg)) continue;
    const caption = `${group.label()} · ${members.length}`;
    rows.push({ key: `caption:${group.kinds[0]}`, sig: caption, build: () => { const head = node('div', 'sp-caption attention-caption', caption); head.setAttribute('role', 'presentation'); return head; } });
    for (const item of members) {
      const summary = summaryOf(item.sessionId);
      const view: CardView = {
        project: summary && knowsProject ? homeProject(summary, projects, worktrees)?.name ?? '' : '',
        temporary: summary?.temporary === true || seenAsTemporary(item.sessionId),
        // Use the cached summary's noFolder flag and path equality to avoid rescanning the list per row.
        noFolderCwd: Boolean(item.approval?.cwd) && isNoFolderPathShape(item.approval?.cwd ?? ''),
      };
      let state: unknown[] = [];
      if (item.approval && item.turnId) {
        const approvalId = approvalKey({ sessionId: item.sessionId, turnId: item.turnId, attemptId: item.approval.attemptId, approvalId: item.approval.id });
        const offered = raiseToFullOfferedFor(item.sessionId, item.turnId, item.approval.kind, summaryOf);
        raiseOfferMemo.set(item.key, offered);
        state = [app.responding.has(approvalId), app.approvalErrors.get(approvalId), app.stopping.has(item.sessionId), commandAllowOffered(item.approval), offered];
      }
      rows.push({ key: `card:${item.key}`, sig: JSON.stringify([shared, item, view, state]), build: () => row(item, view) });
    }
  }
  if (!items.length) rows.push({ key: 'state:empty', sig: '', build: () => node('p', 'attention-empty', attentionText('attention.empty')) });
  else if (!rows.length) rows.push({ key: 'state:no-match', sig: '', build: () => panelState({ kind: 'no-match', title: attentionText('attention.filter.none'), action: { label: commonText('common.clearFilter'), run: () => { filter = 'all'; nav?.setSeg('all'); renderAttention(); } } }) });
  if (app.snapshot && !app.snapshot.notifications.os) {
    rows.push({ key: 'hint', sig: '', build: () => {
      const hint = node('div', 'attention-hint');
      hint.append(node('span', '', attentionText('attention.osHint')));
      const open = node('button', 'btn btn-ghost', attentionText('attention.openSettings'));
      open.type = 'button';
      open.addEventListener('click', () => revealSetting({ page: 'notify', row: 'row-notify-os' }));
      hint.append(open);
      return hint;
    } });
  }
  try { syncRows(body, rows); } finally { raiseOfferMemo.clear(); }
  navNow.setSegLabel('all', `${attentionText('attention.filter.all')} ${items.length}`);
  navNow.setSegLabel('waiting', `${attentionText('attention.filter.waiting')} ${counts.waiting}`);
  navNow.setSegLabel('problems', `${attentionText('attention.filter.problems')} ${counts.problems}`);
  navNow.setSegLabel('other', `${attentionText('attention.filter.other')} ${counts.other}`);
  // Update only relative time text when the minute changes, preserving expanded inputs and focus without rebuilding cards.
  const minute = Math.floor(Date.now() / 60000);
  if (minute !== shownMinute) {
    shownMinute = minute;
    body.querySelectorAll<HTMLElement>('.attention-time').forEach(time => {
      const text = formatRelativeTime(time.dataset.at);
      if (time.textContent !== text) time.textContent = text;
    });
  }
}

/** app.ts supplies the pane function at startup, since importing panes.ts here would close an import cycle. */
let setPaneSolo: (pane: Pane, on: boolean) => unknown = () => undefined;

export function wireAttention(paneSolo: typeof setPaneSolo) {
  setPaneSolo = paneSolo;
  el('attention-btn').addEventListener('click', () => toggleAttention());
  el('attention-mark-all').addEventListener('click', () => { void markAllSeen(); });
  // Up and Down move between row Open buttons in the popover. Leave inputs and filter buttons alone.
  el('attention-panel').addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const body = el('attention-body');
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || (active !== body && !(active.dataset.act === 'open' && body.contains(active)))) return;
    const rows = Array.from(body.querySelectorAll<HTMLElement>('[data-act="open"]'));
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.indexOf(active);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + step));
    rows[next].focus();
  });
  // The next-attention command handles the shortcut in keybindings.ts. Redraw the hint when the binding changes.
  const stopKeysChange = onKeysChange(renderAttention);
  window.addEventListener('pagehide', stopKeysChange, { once: true });
  window.addEventListener('focus', () => markVisibleSeen());
  // Recheck read status when closing settings or the remote screen reveals conversations. The check skips panes still covered.
  onSettingsClose(() => { window.setTimeout(markVisibleSeen, 0); });
  onRemoteScreenClosed(() => { window.setTimeout(markVisibleSeen, 0); });
  document.addEventListener('visibilitychange', () => markVisibleSeen());
  if (!window.lair) return;
  // With the window in front, show clickable one-line alerts for new attention items in hidden conversations.
  window.lair.onAttention(event => {
    // Suppress both browser and in-app completion alerts for turns the user did not send. Keep list and badge entries.
    if (event.auto) return;
    // Use the status label as title and content as body only when titleI18n is present. Otherwise retain the legacy layout.
    const shown = { ...event, title: event.titleI18n ? wireLocal(event.titleI18n, event.title) : event.title,
      body: event.titleI18n ? wireLocal(event.detailI18n, wireLocal(event.bodyI18n, event.body)) : wireLocal(event.bodyI18n, event.body) };
    if (notifyBrowser(shown, () => goTo(event))) return;
    if (visibleSessionIds().has(event.sessionId)) return;
    const where = projectName(event.sessionId);
    const text = `${where ? `${where} · ` : ''}${isTemporarySession(event.sessionId) ? attentionText('attention.row.temporary') : shown.title || attentionText('attention.row.chat')} · ${shown.body}`;
    if (!showPaneAlert(focusedPane(), text, 6000, () => goTo(event))) toast(text, 6000, () => goTo(event));
  });
}
