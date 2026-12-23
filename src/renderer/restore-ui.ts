// File restore UI includes request bubble actions, confirmation, results, interruptions and controls.
// The backend decides and writes. Only the main process can use trash, so pass the backend deletion list through project trash here and report results.
// Choose conversation and files, files only or conversation only in the restore dialog. Provide branch creation and navigation rows.
// Offer another model on requests, side-by-side viewing above branch results and applying a branch answer to the original folder with a result row.
import { icon } from './icon-render.js';
import { BRANCH_MISSING_PREFIX, type BranchInput, type BranchKind, type RestoreMark, type RestorePlan, type RestorePlanItem, type RestoreRunResult, type Session, type Turn } from '../shared/contracts.js';
import { copiedTurn } from '../logic/records.js';
import type { SendCancelTarget } from '../logic/send-cancel.js';
import { sendCancelButton, setCancelRestore } from './send-cancel.js';
import { engineIdOf } from './engine-label.js';
import { jumpToTurnMessage } from './chat.js';
import { confirmDialog, toast } from './modals.js';
import { modelChoiceBox, targetLabel, type ModelChoice } from './model-picker.js';
import { active, adoptCreatedSession, app, drafts, ensureApprovalConsent, focusedPane, openSession, paneSession, paneShowing, peekPane, refreshAllAndWait, scheduleRender, sessionPanes, splitPane, type Pane } from './state.js';
import { messageOf, node } from './util.js';
import { heldInOtherSet } from './pane-sets.js';
import { openChanges } from './changes.js';
import { openContextMenuFor } from './context-menu.js';
import { openWorktreeWindow } from './worktree-ui.js';
import { uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t } from '../shared/i18n/backup.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { ChatRefField } from './chat-ref-field.js';

const notice = () => t('backup.notice');
const applyNotice = () => t('backup.applyNotice');
/** Path limit per list before summarizing the remaining count. */
const SHOWN = 200;
const busy = new Set<string>();

/** Can the request bubble offer restoration to before this request? Requires execution history and a prior checkpoint. May return an explanation if unavailable. */
export function restoreAvailability(session: Session, turn: Turn): { ok: true } | { ok: false; why?: string } {
  if (!turn.execution) return { ok: false };
  const slot = turn.checkpoint;
  if (!slot) return { ok: false };
  if (!slot.before && !(Array.isArray(slot.kept?.entries) && slot.kept.entries.length)) return { ok: false, why: slot.beforeMissing ? t('backup.why.noBefore', { detail: wireLocal(slot.beforeMissingI18n, slot.beforeMissing).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') }) : undefined };
  if (slot.dir !== session.projectPath || (slot.worktreeId ?? '') !== (session.worktreeId ?? '')) return { ok: false, why: t('backup.why.movedFolder') };
  return { ok: true };
}

/**
 * Show the request action row on hover using the answer message-actions style. Exclude copied read-only requests.
 * Keep the row without a checkpoint since conversation-only restoration remains available with unknown file state.
 */
export function requestActions(session: Session, turn: Turn, cancelTarget = false): HTMLElement | null {
  if (copiedTurn(turn)) return null;
  const actions = node('div', 'message-actions lair-request-actions');
  // Place cancellation first only when this request body is the cancellation target.
  if (cancelTarget) actions.append(sendCancelButton(session, { turnId: turn.id }));
  const button = node('button', 'msg-action-btn', busy.has(session.id) ? convoText('convo.restore.rewindBusy') : convoText('convo.restore.rewind'));
  button.type = 'button';
  button.dataset.act = 'rewind';
  button.title = convoText('convo.restore.rewindHint');
  button.setAttribute('aria-label', button.title);
  button.addEventListener('click', () => { void openRewind(session.id, turn.id); });
  // Hide restore and alternate model buttons in the row. The right-click and More menus trigger them via context-menu-surfaces.ts.
  button.hidden = true;
  actions.append(button);
  // Allow editing and resending only requests with text or attachments.
  if (turn.prompt.trim() || turn.attachments?.length) {
    const edit = node('button', 'msg-action-btn', convoText('convo.restore.edit'));
    edit.type = 'button';
    edit.dataset.act = 'edit-send';
    edit.title = convoText('convo.restore.editHint');
    edit.setAttribute('aria-label', edit.title);
    edit.addEventListener('click', () => openEditor(session.id, turn.id));
    actions.append(edit);
  }
  // Run the same input in a new branch with the selected engine, model and reasoning effort. Exclude running requests.
  // Exclude AI setup conversations since they have no file execution comparison and use the conversation header to switch models.
  if (!active(turn.status) && !session.settingsAssistant && (turn.prompt.trim() || turn.attachments?.length || turn.delivery)) {
    const other = node('button', 'msg-action-btn', convoText('convo.restore.compare'));
    other.type = 'button';
    other.dataset.act = 'compare';
    other.title = convoText('convo.restore.compareHint');
    other.setAttribute('aria-label', other.title);
    other.addEventListener('click', () => { void openCompare(session.id, turn.id); });
    other.hidden = true;
    actions.append(other);
  }
  // Open the preceding request bubble's context menu below More.
  const more = node('button', 'msg-action-btn', '…');
  more.type = 'button';
  more.dataset.act = 'more';
  more.setAttribute('data-context-more', '');
  more.title = commonText('common.moreActions');
  more.setAttribute('aria-label', more.title);
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => {
    const message = actions.previousElementSibling;
    if (message?.matches('.message.user[data-msg-id], .request-source[data-msg-id]')) openContextMenuFor(message, more);
  });
  actions.append(more);
  return actions;
}

/** Cancellation-only action row for temporary conversation requests and follow-up bubbles. */
export function cancelOnlyActions(session: Session, target: SendCancelTarget, pending = false): HTMLElement {
  // pending indicates a follow-up inserted during a running turn. Keep cancellation visible as for queued items.
  const actions = node('div', `message-actions lair-request-actions${pending ? ' is-pending' : ''}`);
  actions.append(sendCancelButton(session, target));
  return actions;
}

/** Can another model run this request for comparison? Execution requests require a prior checkpoint and the Git HEAD at that time. */
function compareRunState(session: Session, turn: Turn): { run: false } | { run: true; ok: true } | { run: true; ok: false; why: string } {
  if (session.settingsAssistant) return { run: false };
  const slot = turn.checkpoint;
  const no = (why: string) => ({ run: true as const, ok: false as const, why });
  if (!slot?.before) return no(slot?.beforeMissing ? t('backup.compareWhy.noBeforeDetail', { detail: wireLocal(slot.beforeMissingI18n, slot.beforeMissing).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '') }) : t('backup.compareWhy.noCheckpoint'));
  if (slot.dir !== session.projectPath || (slot.worktreeId ?? '') !== (session.worktreeId ?? '')) return no(t('backup.compareWhy.movedFolder'));
  if (!slot.git) return no(t('backup.compareWhy.noGit'));
  if (!slot.git.head) return no(t('backup.compareWhy.noCommit'));
  return { run: true, ok: true };
}

/**
 * Offer applying an answer to the original folder only for completed execution answers in alternate model comparison branches with a baseline and post-answer checkpoint.
 * Open the application plan dialog independently of merging into the base branch.
 */
export function applyButton(session: Session, turn: Turn): HTMLButtonElement | null {
  const compare = session.branch?.compare;
  if (session.branch?.kind !== 'compare' || compare?.where !== 'worktree' || !compare.baseline) return null;
  if (copiedTurn(turn) || turn.status !== 'completed' || !turn.checkpoint?.after) return null;
  const button = node('button', 'msg-action-btn', convoText('convo.restore.apply'));
  button.type = 'button';
  button.dataset.act = 'apply';
  button.title = convoText('convo.restore.applyHint');
  button.setAttribute('aria-label', button.title);
  button.addEventListener('click', () => { void openRestore(session.id, { applyTurnId: turn.id }); });
  return button;
}

/** Offer another answer only for completed, uncopied requests with text, attachments or a delegation delivery. */
export function regenerateButton(session: Session, turn: Turn): HTMLButtonElement | null {
  if (copiedTurn(turn) || active(turn.status)) return null;
  if (!turn.prompt.trim() && !turn.attachments?.length && !turn.delivery) return null;
  const button = node('button', 'msg-action-btn', convoText('convo.restore.regenerate'));
  button.type = 'button';
  button.dataset.act = 'regenerate';
  button.title = convoText('convo.restore.regenerateHint');
  button.setAttribute('aria-label', button.title);
  button.addEventListener('click', () => { void openRegenerate(session.id, turn.id); });
  return button;
}

/** Find the conversation pane in both pane sets and the peek drawer since peek supports restore and edit/resend. */
function sessionOf(sessionId: string): { session: Session; pane: Pane } | undefined {
  for (const pane of sessionPanes()) { const session = paneSession(pane); if (session?.id === sessionId) return { session, pane }; }
  return undefined;
}

/** Offer both and files-only scopes with known file state. Otherwise explain why only conversation remains. Return the selection or null on cancellation. */
async function chooseScope(fileState: ReturnType<typeof restoreAvailability>): Promise<'both' | 'files' | 'chat' | null> {
  const content = node('div', 'lair-rewind-scope');
  const options: Array<{ value: 'both' | 'files' | 'chat'; label: string; note: string; enabled: boolean }> = [
    { value: 'both', label: t('backup.scope.both'), note: t('backup.scope.bothNote'), enabled: fileState.ok },
    { value: 'files', label: t('backup.scope.files'), note: t('backup.scope.filesNote'), enabled: fileState.ok },
    { value: 'chat', label: t('backup.scope.chat'), note: t('backup.scope.chatNote'), enabled: true },
  ];
  const first = fileState.ok ? 'both' : 'chat';
  for (const option of options) {
    const label = node('label', `lair-rewind-option${option.enabled ? '' : ' is-disabled'}`);
    const radio = node('input');
    radio.type = 'radio';
    radio.name = 'lair-rewind-scope';
    radio.value = option.value;
    radio.disabled = !option.enabled;
    radio.checked = option.value === first;
    const text = node('span', 'lair-rewind-text');
    text.append(node('span', 'lair-rewind-label', option.label), node('span', 'lair-rewind-note', option.note));
    label.append(radio, text);
    content.append(label);
  }
  if (!fileState.ok) content.append(node('p', 'lair-restore-warn', fileState.why ?? t('backup.why.unknownFiles')));
  const sure = await confirmDialog({ title: t('backup.rewind.title'), body: t('backup.rewind.body'), confirmLabel: commonText('common.next'), cancelLabel: commonText('common.cancel'), content });
  if (!sure) return null;
  const chosen = content.querySelector<HTMLInputElement>('input[name="lair-rewind-scope"]:checked');
  return chosen && (chosen.value === 'both' || chosen.value === 'files' || chosen.value === 'chat') ? chosen.value : null;
}

/**
 * Restore to before this request. For both scopes, branch only after successful file restoration and confirmation of any skips.
 * Never branch after failure, partial failure or cancellation. Branch immediately for conversation only and leave the conversation unchanged for files only.
 */
export async function openRewind(sessionId: string, turnId: string): Promise<void> {
  if (busy.has(sessionId)) return;
  if (app.backendUnavailable || app.restarting) { toast(t('backup.disconnected'), 5000); return; }
  const found = sessionOf(sessionId);
  const turn = found?.session.turns.find(item => item.id === turnId);
  if (!found || !turn) { toast(t('backup.turnNotFound'), 5000); return; }
  // Without a checkpoint file state is unknown. Allow only conversation restoration and use restoreAvailability for the reason.
  const scope = await chooseScope(fileStateOf(found.session, turn));
  if (!scope) return;
  if (scope === 'chat') { await makeBranch(sessionId, turnId); return; }
  const outcome = await openRestore(sessionId, { turnId }, scope === 'both');
  if (scope === 'files') return;
  if (outcome.state === 'noop') { await makeBranch(sessionId, turnId, undefined, t('backup.rewind.noopBranch')); return; }
  if (outcome.state !== 'done') return;
  // Skipped files may differ from their pre-request state. Require confirmation before branching.
  if (outcome.result.skipped > 0) {
    const go = await confirmDialog({ title: t('backup.skipped.title'), body: t('backup.skipped.branchBody', { count: outcome.result.skipped }), confirmLabel: t('backup.skipped.makeBranch'), cancelLabel: t('backup.skipped.noBranch') });
    if (!go) { toast(t('backup.skipped.branchNotMade'), 6000); return; }
  }
  await makeBranch(sessionId, turnId, outcome.result.opId);
}

/** Is pre-request file state known? Return a reason such as a missing checkpoint if unknown. */
function fileStateOf(session: Session, turn: Turn, forSend = false): { ok: true } | { ok: false; why: string } {
  const state = restoreAvailability(session, turn);
  if (state.ok) return state;
  return { ok: false, why: state.why ?? t(forSend ? 'backup.why.noStateSend' : 'backup.why.noState') };
}

/**
 * Request a branch and switch the pane to it. Restoration preloads request text and attachments without sending. With branch for edit/resend or another answer,
 * also send the reconstructed input as the first request. Report failed sends and any inputs that could not be included.
 */
async function makeBranch(sessionId: string, turnId: string, startOp?: string, note?: string,
  branch?: { kind: 'edit' | 'regenerate' | 'compare'; send: NonNullable<BranchInput['send']>; pick?: ModelChoice }): Promise<boolean> {
  busy.add(sessionId);
  scheduleRender();
  // Capture the originating pane before awaiting so a peek branch cannot overwrite another pane if the drawer changes or closes.
  const startPane = sessionOf(sessionId)?.pane;
  const startPeek = peekPane && startPane === peekPane ? peekPane : undefined;
  let peekBranch: { from: NonNullable<typeof peekPane>; to: string } | undefined;
  try {
    const value = await window.lair.request({ kind: 'branch-create', sessionId, atTurnId: turnId, branchKind: branch?.kind ?? 'rewind', requestId: crypto.randomUUID(),
      ...(startOp ? { startOp } : {}), ...(branch?.pick ? { engine: branch.pick.engine, model: branch.pick.model, effort: branch.pick.effort } : {}),
      ...(branch ? { input: { send: branch.send } } : {}) });
    const created = value.session;
    if (!created) throw new Error(t('backup.branch.noResult'));
    drafts.receive(created.id, value.draft || { text: '', revision: 0 });
    // Switch the peek drawer to its branch without displacing set panes. Open in finally since the new summary requires a list refresh.
    if (startPeek) peekBranch = { from: startPeek, to: created.id };
    // Replace a set pane only if it still shows the original conversation. If the user switched conversations or sets,
    // preserve the focused pane and drawer. The branch remains available in notifications and the list.
    else if (startPane && app.panes.includes(startPane) && !startPane.showingNew && startPane.sessionId === sessionId) {
      adoptCreatedSession(startPane, created);
      if (branch) startPane.follow = true;
    }
    if (branch) {
      const first = created.branch?.first;
      const missing = created.branch?.missing ?? [];
      if (first?.error) toast(t('backup.branch.firstFailed', { error: first.error }) + (missing.length ? t('backup.branch.missingSuffix', { list: missing.join(', ') }) : ''), 10000);
      else if (missing.length) toast(t('backup.branch.sentMissing', { list: missing.join(', ') }), 10000);
      else toast(note ?? t('backup.branch.sent'), 5000);
    } else toast(note ?? t('backup.branch.rewound'), 5000);
    return true;
  } catch (reason) {
    toast(t(startOp ? 'backup.branch.failedAfterRewind' : 'backup.branch.failed', { reason: messageOf(reason) }), 8000);
    return false;
  } finally {
    busy.delete(sessionId);
    await refreshAllAndWait();
    if (peekBranch) {
      // Switch an unchanged drawer to the branch. Use normal opening rules if that fails, for example when the set shrinks to one pane.
      // Respect any intervening drawer switch or closure and preserve set panes. The branch remains in notifications and the list.
      if (peekPane === peekBranch.from && peekPane.sessionId === sessionId) {
        peekBranch.from.peek.follow(peekBranch.to);
        if (!paneShowing(peekBranch.to) && peekPane?.sessionId !== peekBranch.to) openSession(peekBranch.to, undefined, 'human');
      }
    }
    scheduleRender();
  }
}

/**
 * Did this or any later request change files? Prefer TurnCheckpoint.changed from checkpoint history. Use engine file tool summaries (changes) only as supplementary evidence
 * since they miss shell-only edits. Return yes for any change, no only if all are confirmed unchanged, otherwise unknown.
 */
function changedFiles(session: Session, turn: Turn): 'yes' | 'no' | 'unknown' {
  const at = session.turns.findIndex(item => item.id === turn.id);
  if (at < 0) return 'unknown';
  let unknown = false;
  for (const item of session.turns.slice(at)) {
    if (copiedTurn(item)) continue;
    if (item.checkpoint?.changed === 'yes' || (item.changes?.length ?? 0) > 0 || (item.changesDropped ?? 0) > 0) return 'yes';
    if (item.checkpoint?.changed !== 'no') unknown = true;
  }
  return unknown ? 'unknown' : 'no';
}

/** For edit/resend and another answer, disable both with a reason during running requests or unknown file state. Default to both for changed or uncertain checkpoint history and conversation only for confirmed absence of changes. */
function sendScopeOf(session: Session, turn: Turn): { both: boolean; why?: string; byDefault: 'both' | 'chat' } {
  if (session.turns.some(item => active(item.status)) || app.sending.has(session.id)) return { both: false, byDefault: 'chat', why: t('backup.why.running') };
  const state = fileStateOf(session, turn, true);
  if (!state.ok) return { both: false, byDefault: 'chat', why: state.why };
  const changed = changedFiles(session, turn);
  if (changed === 'yes') return { both: true, byDefault: 'both' };
  if (changed === 'unknown') return { both: true, byDefault: 'both', why: t('backup.why.unknownChanged') };
  return { both: true, byDefault: 'chat', why: t('backup.why.unchanged') };
}

let scopeSeq = 0;
/** Show radio options for both or conversation only. Explain below if both is disabled. */
function scopeBox(box: HTMLElement, scope: ReturnType<typeof sendScopeOf>, chosen: 'both' | 'chat', onPick: (value: 'both' | 'chat') => void, bothNote: string): void {
  box.replaceChildren();
  const name = `lair-send-scope-${++scopeSeq}`;
  const value = scope.both ? chosen : 'chat';
  const rows: Array<{ value: 'both' | 'chat'; label: string; note: string; enabled: boolean }> = [
    { value: 'both', label: t('backup.scope.both'), note: bothNote, enabled: scope.both },
    { value: 'chat', label: t('backup.scope.chat'), note: t('backup.scope.chatNoteSend'), enabled: true },
  ];
  for (const row of rows) {
    const label = node('label', `lair-rewind-option${row.enabled ? '' : ' is-disabled'}`);
    const radio = node('input');
    radio.type = 'radio';
    radio.name = name;
    radio.value = row.value;
    radio.disabled = !row.enabled;
    radio.checked = row.value === value;
    radio.addEventListener('change', () => { if (radio.checked) onPick(row.value); });
    const text = node('span', 'lair-rewind-text');
    text.append(node('span', 'lair-rewind-label', row.label), node('span', 'lair-rewind-note', row.note));
    label.append(radio, text);
    box.append(label);
  }
  if (scope.why) box.append(node('p', scope.both ? 'lair-rewind-note' : 'lair-restore-warn', scope.why));
}

/**
 * Send the branched input as the first request in a new branch. Obtain full-access consent first, then open file restoration if both were selected.
 * Create the branch and send only after success and confirmation of skips. Never send after failure, partial failure or cancellation.
 */
async function sendFromTurn(sessionId: string, turnId: string, kind: 'edit' | 'regenerate', scope: 'both' | 'chat', send: NonNullable<BranchInput['send']>): Promise<boolean> {
  if (busy.has(sessionId)) return false;
  if (app.backendUnavailable || app.restarting) { toast(t('backup.disconnected'), 5000); return false; }
  const found = sessionOf(sessionId);
  const turn = found?.session.turns.find(item => item.id === turnId);
  if (!found || !turn) { toast(t('backup.turnNotFound'), 5000); return false; }
  const input = { ...send };
  if (!await ensureApprovalConsent(found.session)) return false;
  // Check attachment copies and unrecoverable input before restoring files. If copying fails, neither restore nor send.
  const checked = await preflight(sessionId, turnId, kind, input);
  if (!checked) return false;
  Object.assign(input, checked);
  let startOp: string | undefined;
  let note: string | undefined;
  if (scope === 'both') {
    const outcome = await openRestore(sessionId, { turnId }, true, 'send');
    if (outcome.state === 'noop') note = t('backup.send.noop');
    else if (outcome.state !== 'done') {
      if (outcome.state === 'failed') toast(t('backup.send.notRewound'), 6000);
      return false;
    } else {
      if (outcome.result.skipped > 0) {
        const go = await confirmDialog({ title: t('backup.skipped.title'), body: t('backup.skipped.sendBody', { count: outcome.result.skipped }), confirmLabel: t('backup.skipped.send'), cancelLabel: t('backup.skipped.noSend') });
        if (!go) { toast(t('backup.skipped.notSent'), 6000); return false; }
      }
      startOp = outcome.result.opId;
    }
  }
  return makeBranch(sessionId, turnId, startOp, note, { kind, send: input });
}

/** Another answer opens a compact scope-only dialog without an editor and reproduces the same input in a new branch. */
async function openRegenerate(sessionId: string, turnId: string): Promise<void> {
  if (busy.has(sessionId)) return;
  const found = sessionOf(sessionId);
  const turn = found?.session.turns.find(item => item.id === turnId);
  if (!found || !turn) { toast(t('backup.turnNotFound'), 5000); return; }
  const scope = sendScopeOf(found.session, turn);
  let chosen: 'both' | 'chat' = scope.byDefault;
  const content = node('div', 'lair-rewind-scope');
  scopeBox(content, scope, chosen, value => { chosen = value; }, t('backup.regenerate.bothNote'));
  const sure = await confirmDialog({ title: t('backup.regenerate.title'), body: t('backup.regenerate.body'),
    confirmLabel: t('backup.receive'), cancelLabel: commonText('common.cancel'), content });
  if (!sure) return;
  await sendFromTurn(sessionId, turnId, 'regenerate', chosen, {});
}

/**
 * Before restoring files or branching, ask the backend to check attachment copying and unrecoverable input without creating anything.
 * Explain and stop on copy failure. List missing inputs and require explicit consent to omit them (allowMissing). Return sendable input or null.
 */
async function preflight(sessionId: string, turnId: string, kind: 'edit' | 'regenerate' | 'compare', send: NonNullable<BranchInput['send']>, pick?: ModelChoice): Promise<NonNullable<BranchInput['send']> | null> {
  try {
    await window.lair.request({ kind: 'branch-create', sessionId, atTurnId: turnId, branchKind: kind, requestId: crypto.randomUUID(),
      ...(pick ? { engine: pick.engine, model: pick.model, effort: pick.effort } : {}), input: { send: { ...send, check: true } } });
    return send;
  } catch (reason) {
    const raw = reason instanceof Error ? reason.message : String(reason);
    const at = raw.indexOf(BRANCH_MISSING_PREFIX);
    if (at < 0) { toast(t('backup.branch.failed', { reason: messageOf(reason) }), 8000); return null; }
    const items = raw.slice(at + BRANCH_MISSING_PREFIX.length).split('\n').map(item => item.trim()).filter(Boolean);
    const content = node('ul', 'lair-restore-list');
    for (const item of items) content.append(node('li', '', item));
    const go = await confirmDialog({ title: t('backup.preflight.title'), body: t('backup.preflight.body'), confirmLabel: t('backup.preflight.confirm'), cancelLabel: t('backup.preflight.cancel'), defaultCancel: true, content });
    return go ? { ...send, allowMissing: true } : null;
  }
}

/**
 * Choose engine, model and reasoning effort in the model picker and send the same input to a new branch.
 * Never restore files here. For execution requests the backend recreates the prior Git commit and file state in a new worktree and runs there. If impossible, explain and skip sending.
 */
async function openCompare(sessionId: string, turnId: string): Promise<void> {
  if (busy.has(sessionId)) return;
  if (app.backendUnavailable || app.restarting) { toast(t('backup.disconnected'), 5000); return; }
  const found = sessionOf(sessionId);
  const turn = found?.session.turns.find(item => item.id === turnId);
  if (!found || !turn) { toast(t('backup.turnNotFound'), 5000); return; }
  const run = compareRunState(found.session, turn);
  const picker = modelChoiceBox({ engine: engineIdOf(found.session.engine), model: found.session.model, effort: found.session.effort ?? null });
  const content = node('div', 'lair-rewind-scope');
  content.append(picker.el);
  if (!run.run) content.append(node('p', 'lair-rewind-note', t('backup.compare.noChange')));
  else if (run.ok) content.append(node('p', 'lair-rewind-note', t('backup.compare.worktreeNote')));
  else content.append(node('p', 'lair-restore-warn', t('backup.compare.cannot', { why: run.why })));
  const sure = await confirmDialog({ title: t('backup.compare.title'), body: t('backup.compare.body'),
    confirmLabel: t('backup.receive'), cancelLabel: commonText('common.cancel'), content });
  if (!sure) return;
  const choice = picker.get();
  if (choice.problem) { toast(choice.problem, 7000); return; }
  if (run.run && !run.ok) { toast(t('backup.compare.cannot', { why: run.why }), 8000); return; }
  const input: NonNullable<BranchInput['send']> = {};
  if (!await ensureApprovalConsent(found.session)) return;
  const pick: ModelChoice = { engine: choice.engine, model: choice.model, effort: choice.effort };
  const checked = await preflight(sessionId, turnId, 'compare', input, pick);
  if (!checked) return;
  await makeBranch(sessionId, turnId, undefined, t('backup.compare.sent', { target: targetLabel(choice.engine, choice.model) }) + (run.run ? t('backup.compare.sentWorktree') : ''),
    { kind: 'compare', send: checked, pick });
}

/** Keep one open edit/resend editor per request. Reuse its element to preserve text across rerenders. */
const editors = new Map<string, { el: HTMLElement; update: (session: Session, turn: Turn) => void }>();
const editorKey = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;

/** Editor visibility flag for the bubble cache key. */
export function editingKey(session: Session, turn: Turn): string { return editors.has(editorKey(session.id, turn.id)) ? 'editing' : ''; }

/** Return the open editor in place of the bubble and reevaluate scope availability against current state while open. */
export function requestEditor(session: Session, turn: Turn): HTMLElement | null {
  const entry = editors.get(editorKey(session.id, turn.id));
  entry?.update(session, turn);
  return entry?.el ?? null;
}

function closeEditor(sessionId: string, turnId: string): void {
  editors.delete(editorKey(sessionId, turnId));
  const found = sessionOf(sessionId);
  if (found) found.pane.renderedKey = '';
  scheduleRender();
}

/** Known unrecoverable inputs include follow-ups with uncertain delivery or delegation results. The backend reports older records missing delegation delivery text on send. */
function knownGaps(turn: Turn): string[] {
  const steers = turn.steers ?? [];
  const unsure = steers.filter(item => !item.delivery && item.text.trim() && (item.cancelled || (item.status !== 'accepted' && item.status !== 'delivered'))).length;
  const viaDelegation = steers.filter(item => item.delivery).length;
  return [...unsure ? [t('backup.gap.unsure', { count: unsure })] : [], ...viaDelegation ? [t('backup.gap.delegation', { count: viaDelegation })] : []];
}

/**
 * Replace the request bubble with a compact composer containing original text, editable follow-ups received during execution, removable attachments,
 * scope (both or conversation only), cancel and send.
 */
function openEditor(sessionId: string, turnId: string): void {
  const found = sessionOf(sessionId);
  const turn = found?.session.turns.find(item => item.id === turnId);
  if (!found || !turn || editors.has(editorKey(sessionId, turnId))) return;
  const received = (turn.steers ?? []).filter(item => !item.delivery && !item.cancelled && item.text.trim() && (item.status === 'accepted' || item.status === 'delivered')).map(item => asyncReplyDisplay(item.text).trim());
  const box = node('div', 'lair-edit-box');
  box.dataset.msgId = turn.id;
  box.dataset.ts = turn.createdAt;
  box.append(node('div', 'lair-edit-label', t('backup.edit.heading')));
  const text = node('textarea', 'lair-edit-text');
  const original = asyncReplyDisplay(turn.prompt);
  const field = new ChatRefField(text);
  field.setRaw(original);
  text.rows = Math.min(10, Math.max(3, original.split('\n').length + 1));
  text.setAttribute('aria-label', t('backup.edit.text'));
  box.append(text);
  let extraField: ChatRefField | undefined;
  if (received.length) {
    box.append(node('div', 'lair-edit-label', t('backup.edit.extra')));
    const extra = node('textarea', 'lair-edit-text lair-edit-extra');
    extraField = new ChatRefField(extra);
    extraField.setRaw(received.join('\n\n'));
    extra.rows = Math.min(8, Math.max(2, extra.value.split('\n').length + 1));
    extra.setAttribute('aria-label', t('backup.edit.extra'));
    box.append(extra);
  }
  const kept = new Map((turn.attachments ?? []).map(file => [file.id, file.name]));
  const chips = node('div', 'lair-edit-files');
  const paintChips = () => {
    chips.replaceChildren();
    chips.classList.toggle('hidden', !kept.size);
    for (const [id, name] of kept) {
      const chip = node('span', 'lair-edit-chip');
      const remove = node('button', 'lair-edit-chip-x');
      remove.innerHTML = icon('x', 12);
      remove.type = 'button';
      remove.title = t('backup.edit.removeAttachment', { name });
      remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', () => { kept.delete(id); paintChips(); });
      chip.append(node('span', 'lair-edit-chip-name', name), remove);
      chips.append(chip);
    }
  };
  paintChips();
  box.append(chips);
  const notes = node('div', 'lair-edit-notes');
  const gaps = knownGaps(turn);
  if (turn.delivery) notes.append(node('p', 'lair-rewind-note', t('backup.edit.delivery', { count: turn.delivery.delegationIds.length })));
  if (gaps.length) notes.append(node('p', 'lair-restore-warn', t('backup.edit.gaps', { list: gaps.join(', ') })));
  box.append(notes);
  const scopeHolder = node('div', 'lair-rewind-scope');
  let chosen: 'both' | 'chat' | undefined;
  let scope = sendScopeOf(found.session, turn);
  const paintScope = () => scopeBox(scopeHolder, scope, chosen ?? scope.byDefault, value => { chosen = value; },
    t('backup.send.bothNoteEdit'));
  paintScope();
  box.append(scopeHolder);
  const buttons = node('div', 'lair-edit-buttons');
  const cancel = node('button', 'btn btn-ghost', commonText('common.cancel'));
  cancel.type = 'button';
  cancel.addEventListener('click', () => closeEditor(sessionId, turnId));
  const send = node('button', 'btn btn-primary', commonText('common.send'));
  send.type = 'button';
  send.addEventListener('click', () => {
    const now = sessionOf(sessionId);
    const current = now?.session.turns.find(item => item.id === turnId);
    if (!now || !current) return;
    const raw = field.raw();
    const extra = extraField?.raw();
    if (!raw.trim() && !extra?.trim() && !kept.size && !current.delivery) { toast(t('backup.edit.empty'), 4000); return; }
    const live = sendScopeOf(now.session, current);
    const pick = live.both ? chosen ?? live.byDefault : 'chat';
    const sameFiles = kept.size === (current.attachments?.length ?? 0);
    send.disabled = true;
    void sendFromTurn(sessionId, turnId, 'edit', pick, { text: raw, ...(extra !== undefined ? { extra } : {}), ...(sameFiles ? {} : { attachmentIds: [...kept.keys()] }) })
      .then(sent => { if (sent) closeEditor(sessionId, turnId); }).finally(() => { send.disabled = false; });
  });
  buttons.append(cancel, send);
  box.append(buttons);
  // Escape cancels editing like Cancel. During Korean IME composition leave Escape to cancel composition. Prevent global Escape handlers such as stopping a request.
  box.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    closeEditor(sessionId, turnId);
  });
  editors.set(editorKey(sessionId, turnId), { el: box, update: (session, current) => {
    scope = sendScopeOf(session, current);
    paintScope();
    send.disabled = busy.has(sessionId) || app.backendUnavailable;
  } });
  found.pane.renderedKey = '';
  scheduleRender();
  window.setTimeout(() => text.focus(), 0);
}

/** Restore dialog outcome (canceled, nothing to restore or execution result) used to decide whether both scopes should branch. */
type RestoreOutcome = { state: 'cancelled' | 'noop' | 'failed' } | { state: 'done'; result: RestoreRunResult };

function planList(title: string, items: RestorePlanItem[], protectedList = false): HTMLElement | null {
  if (!items.length) return null;
  const section = node('div', 'lair-restore-section');
  section.append(node('div', 'lair-restore-heading', `${title} ${items.length}`));
  const list = node('ul', 'lair-restore-list');
  for (const item of items.slice(0, SHOWN)) {
    const line = node('li', 'lair-restore-item');
    if (protectedList && !item.wouldDo && !item.source) {
      line.append(node('span', 'lair-restore-path', item.path), node('div', 'lair-restore-note', wireLocal(item.noteI18n, item.note ?? '')));
    } else if (protectedList) {
      const label = node('label', 'lair-restore-protect');
      const check = node('input');
      check.type = 'checkbox';
      check.dataset.path = item.path;
      check.setAttribute('aria-label', t('backup.plan.overwriteAria', { path: item.path }));
      const name = node('span', 'lair-restore-path', item.path);
      label.append(check, name, node('span', 'lair-restore-overwrite', item.wouldDo === 'trash' ? t('backup.plan.overwriteTrash') : t('backup.plan.overwrite')));
      line.append(label, node('div', 'lair-restore-note', wireLocal(item.noteI18n, item.note ?? '')));
    } else {
      line.append(node('span', 'lair-restore-path', item.path));
      // Application plan source of the target for this path.
      if (item.source) line.append(node('span', 'lair-restore-source', item.source === 'branch' ? (item.branchStatus === 'D' ? t('backup.plan.srcDeleted') : item.branchStatus === 'A' ? t('backup.plan.srcCreated') : t('backup.plan.srcContent')) : t('backup.plan.srcBefore')));
    }
    if (protectedList && item.source) line.append(node('div', 'lair-restore-note', item.source === 'branch' ? t('backup.plan.noteBranch') : t('backup.plan.noteBefore')));
    list.append(line);
  }
  if (items.length > SHOWN) list.append(node('li', 'lair-restore-more', t('backup.plan.more', { count: items.length - SHOWN })));
  section.append(list);
  return section;
}

/**
 * Fetch the plan and show a shared confirmation for pre-request restore (turnId) and undo (opId). Execute on confirmation and report results.
 * This dialog handles files only. Branching for conversation-only and combined scopes is handled separately.
 */
export async function openRestore(sessionId: string, target: { turnId: string } | { opId: string } | { applyTurnId: string }, withBranch = false, purpose: 'branch' | 'send' = 'branch'): Promise<RestoreOutcome> {
  if (busy.has(sessionId)) return { state: 'cancelled' };
  if (app.backendUnavailable || app.restarting) { toast(t('backup.disconnected'), 5000); return { state: 'cancelled' }; }
  busy.add(sessionId);
  scheduleRender();
  let plan: RestorePlan;
  try { plan = await window.lair.request({ kind: 'restore-plan', sessionId, ...target }); }
  catch (reason) { busy.delete(sessionId); scheduleRender(); toast(t('backup.plan.failed', { reason: messageOf(reason) }), 7000); return { state: 'failed' }; }
  busy.delete(sessionId);
  scheduleRender();
  if (!plan.ok) { toast((plan.reason ? wireLocal(plan.reasonI18n, plan.reason) : '') || t('backup.plan.cannot'), 7000); return { state: 'failed' }; }
  const restore = plan.items.filter(item => item.group === 'restore');
  const trash = plan.items.filter(item => item.group === 'trash');
  const protect = plan.items.filter(item => item.group === 'protect');
  const guidance = plan.reason ? wireLocal(plan.reasonI18n, plan.reason) : '';
  if (!restore.length && !trash.length && !protect.length) {
    // For both scopes record an empty restore even without file changes to pin the post-operation snapshot and Git HEAD as the branch starting state.
    // Without that state, an automatic worktree created while the folder is occupied would start at HEAD and lose uncommitted changes.
    if (withBranch && plan.kind === 'rewind') {
      if (guidance) toast(guidance, 7000);
      return runRestore(plan, []);
    }
    if (!withBranch) toast([t(plan.kind === 'apply' ? 'backup.plan.noopApply' : 'backup.plan.noopRewind'), guidance].filter(Boolean).join(' '), guidance ? 7000 : 5000);
    return { state: 'noop' };
  }
  const undo = plan.kind === 'undo';
  const applying = plan.kind === 'apply';
  const content = node('div', 'lair-restore-plan');
  if (applying) content.append(node('p', 'lair-restore-lead', t('backup.plan.leadApply', { title: plan.title })));
  else if (undo) content.append(node('p', 'lair-restore-lead', t('backup.plan.leadUndo', { title: plan.title })));
  else content.append(node('p', 'lair-restore-lead', t('backup.plan.leadRewind', { title: plan.title })));
  if (guidance) content.append(node('p', 'lair-restore-warn', guidance));
  if (plan.otherSessions.length) {
    const warn = node('p', 'lair-restore-warn', t('backup.plan.otherSessions', { titles: plan.otherSessions.map(item => `'${item.title}'`).join(', ') }));
    warn.setAttribute('role', 'alert');
    content.append(warn);
  }
  if (plan.prepMixed) content.append(node('p', 'lair-restore-warn', t('backup.plan.prepMixed')));
  for (const section of [planList(t('backup.plan.sectionRestore'), restore), planList(t('backup.plan.sectionTrash'), trash), planList(t('backup.plan.sectionProtect'), protect, true)]) if (section) content.append(section);
  const sure = await confirmDialog({
    title: applying ? t('backup.plan.titleApply') : undo ? t('backup.plan.titleUndo') : withBranch ? (purpose === 'send' ? t('backup.plan.titleSend') : t('backup.plan.titleBoth')) : t('backup.plan.titleFiles'), body: applying ? applyNotice() : notice(),
    confirmLabel: applying ? t('backup.plan.confirmApply') : undo ? t('backup.plan.confirmUndo') : withBranch ? (purpose === 'send' ? t('backup.plan.confirmSend') : t('backup.plan.confirmBranch')) : t('backup.plan.confirmRewind'), cancelLabel: commonText('common.cancel'),
    danger: true, defaultCancel: true, content,
  });
  if (!sure) return { state: 'cancelled' };
  const overwrite = Array.from(content.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).filter(box => box.checked).map(box => box.dataset.path ?? '').filter(Boolean);
  if (!restore.length && !trash.length && !overwrite.length) {
    // If only protected paths remain and overwrite was declined, no files were restored. Skip branching for the combined scope too.
    toast(t(applying ? 'backup.plan.noneApply' : 'backup.plan.noneRewind'), 6000);
    return { state: 'failed' };
  }
  return runRestore(plan, overwrite);
}

async function runRestore(plan: RestorePlan, overwrite: string[]): Promise<RestoreOutcome> {
  const sessionId = plan.sessionId;
  busy.add(sessionId);
  scheduleRender();
  const requestId = crypto.randomUUID();
  let outcome: RestoreOutcome = { state: 'failed' };
  try {
    const send = (id: string): Promise<RestoreRunResult> => plan.kind === 'undo'
      ? window.lair.request({ kind: 'restore-undo', sessionId, opId: plan.opId!, requestId: id, planHash: plan.hash, overwrite })
      : window.lair.request({ kind: 'restore-run', sessionId, turnId: plan.turnId!, ...(plan.kind === 'apply' ? { apply: true as const } : {}), requestId: id, planHash: plan.hash, overwrite });
    let result: RestoreRunResult = await send(requestId);
    if (result.pendingTrash?.length) {
      // The main process uses project trash. Report the outcome to finish the restore operation.
      const moved: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }> = [];
      for (const item of result.pendingTrash) {
        try {
          const done = await window.lair.projectFiles({ kind: 'trash', folder: item.folder, path: item.path, restoreOp: result.opId });
          // Report rejection only for an explicit trashed false. Missing trashed means the outcome is unknown.
          if (done.trashed === true) moved.push({ path: item.path, trashed: true });
          else if (done.trashed === false) moved.push({ path: item.path, trashed: false, reason: done.reason ?? '' });
          else moved.push({ path: item.path, trashed: false, unknown: true, reason: t('backup.run.moveNoResult') });
        } catch (reason) {
          // A failed call such as a lost remote response or missing reply may still have moved files on the host. Avoid declaring failure.
          moved.push({ path: item.path, trashed: false, unknown: true, reason: messageOf(reason) });
        }
      }
      result = await window.lair.request({ kind: 'restore-trashed', opId: result.opId, results: moved });
    }
    const verb = t(plan.kind === 'undo' ? 'backup.run.undone' : plan.kind === 'apply' ? 'backup.run.applied' : 'backup.run.rewound');
    toast(result.stage === 'done' ? [verb, t('backup.run.files', { count: result.wrote + result.trashed }), t('backup.run.skipped', { count: result.skipped }), ...unknownParts(result.unknown), ...plan.kind === 'apply' ? [t('backup.run.cleanup')] : []].join(' · ')
      : t('backup.run.incomplete', { error: wireLocal(result.errorI18n, result.error ?? '') }).trim(), 6000);
    // Report completion only on success. Never branch after partial or total failure.
    if (result.stage === 'done') outcome = { state: 'done', result };
  } catch (reason) { toast(t('backup.run.failed', { reason: messageOf(reason) }), 8000); }
  finally { busy.delete(sessionId); await refreshAllAndWait(); scheduleRender(); }
  return outcome;
}

/** Text for the number of unknown trash outcomes. */
function unknownParts(count: number | undefined): string[] { return count ? [t('backup.run.unknown', { count })] : []; }

/** Append restore history after the last request with completion, cancellation or interruption. Offer retry and undo on interruption. */
export function restoreRow(session: Session, mark: RestoreMark): HTMLElement {
  const row = node('div', 'lair-compaction is-completed lair-relocation lair-restore');
  row.dataset.msgId = `restore:${mark.id}`;
  row.dataset.ts = mark.at;
  row.setAttribute('role', 'status');
  const body = node('span', 'lair-compaction-body');
  const files = mark.wrote + mark.trashed;
  const counts = [t('backup.run.files', { count: files }), t('backup.run.skipped', { count: mark.skipped }), ...unknownParts(mark.unknown)];
  const failedNote = mark.stage === 'failed' ? [t('backup.row.recordFailed')] : [];
  const resolvedNote = mark.resolved === 'undone' ? [t('backup.row.resolved')] : [];
  let text: string;
  if (mark.stage === 'interrupted') text = t(mark.kind === 'apply' ? 'backup.row.interruptedApply' : 'backup.row.interruptedRewind', { files });
  else if (mark.stage === 'writing' || mark.stage === 'planned') text = t(mark.kind === 'apply' ? 'backup.row.writingApply' : 'backup.row.writingRewind');
  else if (mark.kind === 'apply') text = [t('backup.run.applied'), ...counts, ...failedNote, ...resolvedNote].join(' · ');
  else if (mark.kind === 'undo') text = [t('backup.run.undone'), ...counts, ...failedNote].join(' · ');
  // Empty combined operations still pin the starting state. Report no changes without offering undo.
  else if (mark.stage === 'done' && !files && !mark.skipped && !mark.unknown) text = t('backup.row.noChange', { title: mark.title });
  else text = [t('backup.row.rewound', { title: mark.title }), ...counts, ...failedNote, ...resolvedNote].join(' · ');
  body.append(node('span', 'lair-compaction-text', text));
  const empty = mark.kind === 'rewind' && mark.stage === 'done' && !files && !mark.skipped && !mark.unknown;
  const checkpoint = session.turns.find(turn => turn.id === mark.targetTurnId)?.checkpoint;
  const keptOnly = mark.kind === 'rewind' && !checkpoint?.before && !!checkpoint?.kept;
  const undoable = !keptOnly && !empty && !mark.resolved && (mark.kind === 'rewind' || mark.kind === 'apply') && (mark.stage === 'done' || mark.stage === 'failed' || mark.stage === 'interrupted');
  const block = busy.has(session.id) || app.backendUnavailable || app.restarting;
  const applyAgain = mark.kind === 'apply' ? mark.afterTurnId : undefined;
  if (mark.stage === 'interrupted' && !mark.resolved && (mark.kind === 'apply' ? applyAgain : mark.targetTurnId)) {
    const again = node('button', 'lair-handoff-open lair-compaction-open', t('backup.row.again'));
    again.type = 'button';
    again.disabled = block;
    again.title = t('backup.row.againHint');
    again.addEventListener('click', () => { void openRestore(session.id, applyAgain ? { applyTurnId: applyAgain } : { turnId: mark.targetTurnId! }); });
    body.append(again);
  }
  if (undoable) {
    const undo = node('button', 'lair-handoff-open lair-compaction-open', t('backup.plan.confirmUndo'));
    undo.type = 'button';
    undo.disabled = block;
    undo.title = t(mark.stage === 'interrupted' ? 'backup.row.undoHintInterrupted' : 'backup.row.undoHint');
    undo.addEventListener('click', () => { void openRestore(session.id, { opId: mark.id }); });
    body.append(undo);
  }
  // Suggest worktree cleanup after application. Use the worktree window cleanup button independently of merging into the base branch.
  const cleanup = mark.kind === 'apply' && mark.stage === 'done' && mark.worktreeId ? app.snapshot?.worktrees?.find(item => item.id === mark.worktreeId && item.stage !== 'removed') : undefined;
  if (cleanup) {
    body.append(node('span', 'lair-compaction-text', ` · ${t('backup.run.cleanup')}`));
    const open = node('button', 'lair-handoff-open lair-compaction-open', t('backup.row.cleanup'));
    open.type = 'button';
    open.title = t('backup.row.cleanupHint');
    open.addEventListener('click', () => openWorktreeWindow(mark.worktreeId!, open, session));
    body.append(open);
  }
  row.append(body);
  const at = new Date(mark.at);
  row.title = `${Number.isNaN(at.getTime()) ? '' : t('backup.row.at', { time: at.toLocaleString(uiLocale()) })}${notice()}`;
  return row;
}

export function restoreBusy(sessionId: string): boolean { return busy.has(sessionId); }

/**
 * Group conversations branching from request T in conversation X for branch navigation. Include X and branches
 * with branch.fromSessionId = X and atTurnId = T. Put X first followed by creation order. Deleted conversations drop out.
 * If X was deleted, group only its branches. Return an empty list for fewer than two members.
 */
function branchGroup(fromId: string, atTurnId: string): string[] {
  const list = app.snapshot?.sessions ?? [];
  const branches = list.filter(item => item.branch?.fromSessionId === fromId && item.branch.atTurnId === atTurnId)
    .sort((a, b) => a.branch!.createdAt.localeCompare(b.branch!.createdAt) || a.id.localeCompare(b.id)).map(item => item.id);
  const members = list.some(item => item.id === fromId) ? [fromId, ...branches] : branches;
  return members.length >= 2 ? members : [];
}

/** Show branches from this request and, for a branch's first actual request, its own parent group. at identifies the fork request in the original conversation. */
function branchGroupsFor(session: Session, turn: Turn): Array<{ members: string[]; at: string }> {
  const groups: Array<{ members: string[]; at: string }> = [];
  if (copiedTurn(turn)) return groups;
  const own = branchGroup(session.id, turn.id);
  if (own.length) groups.push({ members: own, at: turn.id });
  const first = session.turns.find(item => !copiedTurn(item));
  if (session.branch && first?.id === turn.id) {
    const parent = branchGroup(session.branch.fromSessionId, session.branch.atTurnId);
    if (parent.length) groups.push({ members: parent, at: session.branch.atTurnId });
  }
  return groups;
}

/** Represent branch groups in the request bubble cache key so group changes rebuild the row. */
export function branchSwitchKey(session: Session, turn: Turn): string {
  return JSON.stringify([branchGroupsFor(session, turn), compareOrigin(session, turn) ?? null]);
}

/**
 * For an alternate model branch's first actual request, return the original conversation for side-by-side viewing and the execution location. Omit if the original was deleted or the request is later.
 * Return plain values suitable for cache keys.
 */
function compareOrigin(session: Session, turn: Turn): { originId: string; atTurnId: string; where: 'worktree' | 'folder'; target: string } | undefined {
  const link = session.branch;
  if (link?.kind !== 'compare' || !link.compare || copiedTurn(turn)) return undefined;
  if (session.turns.find(item => !copiedTurn(item))?.id !== turn.id) return undefined;
  if (!app.snapshot?.sessions.some(item => item.id === link.fromSessionId)) return undefined;
  return { originId: link.fromSessionId, atTurnId: link.atTurnId, where: link.compare.where, target: targetLabel(engineIdOf(session.engine), session.model) };
}

/**
 * Above alternate model results show execution location and side-by-side viewing in two split panes. Compare changed files against
 * pre-request state instead of the Git merge base. The local changed file view has a fixed baseline, so the application plan shows per-path diffs.
 */
export function compareRow(pane: Pane, session: Session, turn: Turn): HTMLElement | null {
  const info = compareOrigin(session, turn);
  if (!info) return null;
  const row = node('div', 'message-actions lair-compare-row');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('backup.compareRow.aria'));
  const base = session.branch?.compare?.baseline;
  row.append(node('span', 'lair-compare-text', info.where === 'worktree'
    ? t('backup.compareRow.worktree', { target: info.target }) + (base ? '' : t('backup.compareRow.baseLater'))
    : t('backup.compareRow.folder', { target: info.target })));
  const side = node('button', 'msg-action-btn', t('backup.compareRow.side'));
  side.type = 'button';
  side.dataset.act = 'side-by-side';
  side.title = t('backup.compareRow.sideHint');
  side.setAttribute('aria-label', side.title);
  side.addEventListener('click', () => sideBySide(pane, info.originId, info.atTurnId));
  row.append(side);
  // Open changed files directly from a comparison branch with its explicit conversation ID to avoid inference from open panes.
  if (info.where === 'worktree' && base) {
    const changes = node('button', 'msg-action-btn', t('backup.compareRow.changes'));
    changes.type = 'button';
    changes.dataset.act = 'compare-changes';
    changes.title = t('backup.compareRow.changesHint');
    changes.setAttribute('aria-label', changes.title);
    changes.addEventListener('click', () => { void openChanges(session.projectPath, changes, undefined, { base: true, compare: session.id }); });
    row.append(changes);
  }
  return row;
}

/** Keep this pane and open the original alongside it, focusing an existing pane if already open. */
function sideBySide(pane: Pane, originId: string, atTurnId: string): void {
  if (app.display.narrow) { toast(t('backup.compareRow.narrow'), 5000); return; }
  // Follow openSession rules to focus an existing pane and explicitly split only if none exists.
  // Navigate to the request in the actual pane returned by opening.
  const open = app.panes.find(other => other !== pane && ((other.sessionId === originId && !other.showingNew && !other.terminal) || other.terminal?.sessionId === originId));
  let holder: Pane;
  if (open || heldInOtherSet(originId)) holder = openSession(originId, open, 'human');
  else {
    const before = app.panes.length;
    splitPane(pane.id, 'h');
    if (app.panes.length === before) return;
    holder = openSession(originId, focusedPane(), 'human');
  }
  const deadline = Date.now() + 6000;
  const wait = () => {
    const loaded = paneSession(holder);
    if (loaded?.id === originId) { const turn = loaded.turns.find(item => item.id === atTurnId); if (turn) jumpToTurnMessage(holder, turn.id, turn.id); return; }
    if (Date.now() < deadline) window.setTimeout(wait, 80);
  };
  window.setTimeout(wait, 0);
}

/** Switch to target and navigate to the fork point, atTurnId in the original or the first actual request in a branch. */
function goToBranch(pane: Pane, targetId: string, atTurnId: string): void {
  // Reuse any pane already showing the branch and navigate in the actual pane returned by opening.
  const holder = openSession(targetId, pane, 'human');
  const deadline = Date.now() + 6000;
  const wait = () => {
    const loaded = paneSession(holder);
    if (loaded?.id === targetId) {
      const turn = loaded.turns.find(item => item.id === atTurnId) ?? loaded.turns.find(item => !copiedTurn(item)) ?? loaded.turns.at(-1);
      if (turn) jumpToTurnMessage(holder, turn.id, turn.id);
      return;
    }
    if (Date.now() < deadline) window.setTimeout(wait, 80);
  };
  window.setTimeout(wait, 0);
}

/**
 * Show a compact msg-action-btn navigation row < i/n > above the request bubble. Click to switch conversations in that pane and jump to the request.
 * Return an empty list if there are no groups.
 */
export function branchSwitchers(pane: Pane, session: Session, turn: Turn): HTMLElement[] {
  return branchGroupsFor(session, turn).map(({ members, at }) => {
    const row = node('div', 'message-actions lair-branch-switch');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', t('backup.switch.aria'));
    const index = members.indexOf(session.id);
    const move = (to: number) => goToBranch(pane, members[(to + members.length) % members.length], at);
    const previous = node('button', 'msg-action-btn', '<');
    previous.type = 'button';
    previous.title = t('backup.switch.prev');
    previous.setAttribute('aria-label', previous.title);
    previous.addEventListener('click', () => move(index - 1));
    const next = node('button', 'msg-action-btn', '>');
    next.type = 'button';
    next.title = t('backup.switch.next');
    next.setAttribute('aria-label', next.title);
    next.addEventListener('click', () => move(index + 1));
    const label = node('span', 'lair-branch-count', `${index + 1}/${members.length}`);
    label.title = members.map((id, position) => `${position + 1}. ${app.snapshot?.sessions.find(item => item.id === id)?.title ?? ''}`).join('\n');
    row.append(previous, label, next);
    return row;
  });
}

// The cancellation notice's file restore button uses the files-only flow.
setCancelRestore((sessionId, turnId) => { void openRestore(sessionId, { turnId }); });
