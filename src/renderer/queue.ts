// Upcoming request queue and hold bar follow the .message-queue and .held-queue-bar structure and wording.
// Add edit and send-now buttons.
import type { AppRequest, QueuedRequest, Session, Turn } from '../shared/contracts.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { chatRefPlain } from '../shared/chat-ref.js';
import { ChatRefField } from './chat-ref-field.js';
import { heldReasonText } from './backend-text.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { queuedDeliveryText } from './delegation.js';
import { closeContextMenuIn } from './context-menu.js';
import { icon } from './icon-render.js';
import { promptModal, toast } from './modals.js';
import { openWorktreeWindow, prepAction, worktreeOf } from './worktree-ui.js';
import { app, ensureApprovalConsent, openSession, paneSession, refreshAllAndWait, scheduleRender, steerFilesOf, type Pane } from './state.js';
import { escapeHtml, messageOf } from './util.js';

const busy = new Set<string>();

/** Accept queue requests only without copying the contract's overload exclusions. */
async function queueRequest(sessionId: string, request: Extract<AppRequest, { kind: 'queue-edit' | 'queue-resume' | 'queue-clear' | 'queue-send' | 'queue-cancel' }>, failure: string) {
  if (busy.has(sessionId) || app.backendUnavailable) return;
  busy.add(sessionId); scheduleRender();
  try { await window.lair.request(request); }
  catch (reason) { toast(`${failure} ${messageOf(reason)}`, 5000); }
  finally { await refreshAllAndWait(); busy.delete(sessionId); scheduleRender(); }
}

/** The request this queue waits behind, if one is running. */
function runningTurn(session: Session | null): Turn | undefined {
  const turn = session?.turns.at(-1);
  return turn && (turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping') ? turn : undefined;
}

/** A schedule run keeps its own engine, model and account, which a running request cannot change. */
function otherTarget(turn: Turn, item: QueuedRequest): boolean {
  const run = turn.execution, pick = item.execution;
  return Boolean(pick && (pick.engine !== run?.engine || pick.model !== run.model || pick.account !== run.account?.id));
}

/** Why a queued item has not gone to the engine yet. Empty when nothing is running, because it starts right away. */
function pendingReason(session: Session, item: QueuedRequest, steerable: boolean, files: boolean): string {
  const turn = runningTurn(session);
  if (!turn) return '';
  if (turn.status === 'stopping') return composerText('composer.queue.reason.ending');
  if (turn.execution && !app.snapshot?.engines?.[turn.execution.engine]?.capabilities?.steer) return composerText('composer.queue.reason.engine');
  if (otherTarget(turn, item)) return composerText('composer.queue.reason.target');
  if (!steerable) return composerText('composer.queue.reason.starting');
  if (item.attachments?.length && !files) return composerText('composer.queue.reason.files');
  return composerText('composer.queue.reason.refused');
}

async function editItem(sessionId: string, item: QueuedRequest) {
  // Attach the same field to modal input to display chat references as numbered title markers and recover original text on confirmation without a chip row.
  // Show readable asynchronous answers and retain their original canonical format if saved unchanged.
  const shown = asyncReplyDisplay(item.text);
  const text = await promptModal({ title: composerText('composer.queue.editTitle'), value: shown, confirmLabel: commonText('common.save'), maxLength: 50000, multiline: true,
    field: input => {
      const field = new ChatRefField(input, { onReleased: () => toast(composerText('composer.chatRef.released'), 3000) });
      field.setRaw(shown);
      return () => field.raw();
    },
    validate: value => value.trim() || item.attachments?.length ? '' : composerText('composer.queue.needText') });
  // Compare against initial text normalized to NFC and trimmed like modal output.
  if (text === null || text === shown.normalize('NFC').trim()) return;
  await queueRequest(sessionId, { kind: 'queue-edit', sessionId, itemId: item.id, text }, composerText('composer.queue.editFailed'));
}

/** Render the hold bar and queue below the pane. Skip rebuilding identical contents. */
export function renderQueueBars(pane: Pane, host: HTMLElement) {
  const heldBar = host.querySelector<HTMLElement>('[data-role="held-queue-bar"]');
  const normal = host.querySelector<HTMLElement>('[data-role="message-queue"]');
  if (!heldBar || !normal) return;
  const session = pane.showingNew ? null : paneSession(pane);
  const queue = session?.queue ?? [];
  const running = runningTurn(session);
  // Attach a single pending delivery to progress. Keep editing, holds and multi-item ordering in the existing queue.
  const inline = queue.length === 1 && queue[0].delivery && queue[0].state === 'pending'
    ? host.querySelector<HTMLElement>('.work-progress-current > .progress-queue') : null;
  const list = inline ?? normal;
  const disabled = !session || busy.has(session.id) || app.backendUnavailable;
  const steerFiles = steerFilesOf(pane);
  const key = JSON.stringify([session?.id ?? '', queue, disabled, pane.steerable, steerFiles, running?.id, running?.status, app.snapshot?.worktrees?.map(item => [item.id, item.stage, item.error])]);
  if (host.dataset.queueKey === key && !list.classList.contains('hidden') === Boolean(queue.length)) return;
  host.dataset.queueKey = key;
  const old = inline ? normal : host.querySelector<HTMLElement>('.progress-queue:not(.hidden)');
  if (old && !old.classList.contains('hidden')) {
    closeContextMenuIn(old);
    old.classList.add('hidden');
    old.replaceChildren();
  }
  const held = queue.filter(item => item.state === 'held');
  // Use a hold-style bar for items waiting on another chat in the same folder, with navigation to that chat.
  let waitBar = host.querySelector<HTMLElement>('[data-role="folder-wait-bar"]');
  if (!waitBar) {
    waitBar = document.createElement('div');
    waitBar.className = 'held-queue-bar folder-wait-bar hidden';
    waitBar.dataset.role = 'folder-wait-bar';
    heldBar.before(waitBar);
  }
  const waiting = queue.find(item => item.state === 'waiting' && item.waitingFor);
  waitBar.classList.toggle('hidden', !waiting);
  waitBar.replaceChildren();
  waitBar.classList.remove('prep-failed');
  if (session && waiting?.waitingFor?.prep) {
    // For items waiting on worktree setup offer choices if the setup command failed.
    const record = worktreeOf(waiting.waitingFor.sessionId);
    if (record?.stage === 'setup-failed') {
      waitBar.classList.add('prep-failed');
      waitBar.innerHTML = `
        <span class="held-queue-label">${escapeHtml(record.error || composerText('composer.queue.prepFailed'))}</span>
        <button type="button" class="held-queue-resume" data-action="prep-rerun">${composerText('composer.queue.prepRerun')}</button>
        <button type="button" class="held-queue-clear" data-action="prep-skip">${composerText('composer.queue.prepSkip')}</button>
        <button type="button" class="held-queue-clear" data-action="prep-output">${composerText('composer.queue.prepOutput')}</button>`;
      waitBar.querySelector<HTMLButtonElement>('[data-action="prep-rerun"]')!.addEventListener('click', () => { void prepAction('rerun', record.id); });
      waitBar.querySelector<HTMLButtonElement>('[data-action="prep-skip"]')!.addEventListener('click', () => { void prepAction('skip', record.id); });
      const output = waitBar.querySelector<HTMLButtonElement>('[data-action="prep-output"]')!;
      output.addEventListener('click', () => openWorktreeWindow(record.id, output, session, true));
    } else {
      waitBar.innerHTML = `<span class="held-queue-label">${composerText('composer.queue.waitPrep')}</span>`;
    }
  } else if (session && waiting?.waitingFor) {
    const other = waiting.waitingFor;
    // For administrative operations such as rewinds or branch work show only the operation name without chat navigation.
    if (other.admin) {
      waitBar.innerHTML = `<span class="held-queue-label">${escapeHtml(composerText('composer.queue.waitAdmin', { admin: wireLocal(other.titleI18n, other.admin) }))}</span>`;
    } else {
      const known = app.snapshot?.sessions.some(entry => entry.id === other.sessionId);
      waitBar.innerHTML = `
        <span class="held-queue-label">${other.stuck ? escapeHtml(wireLocal(other.stuckI18n, other.stuck)) : escapeHtml(composerText(other.children ? 'composer.queue.waitChildren' : 'composer.queue.waitFolder', { title: wireLocal(other.titleI18n, other.title) }))}</span>
        ${known ? `<button type="button" class="held-queue-resume" data-action="goto-waiting">${composerText('composer.queue.gotoWaiting')}</button>` : ''}`;
      waitBar.querySelector<HTMLButtonElement>('[data-action="goto-waiting"]')?.addEventListener('click', () => { openSession(other.sessionId, undefined, 'human'); scheduleRender(); });
    }
  }
  heldBar.classList.toggle('hidden', !held.length);
  heldBar.replaceChildren();
  if (session && held.length) {
    heldBar.innerHTML = `
      <span class="held-queue-label">${escapeHtml(composerText('composer.queue.heldLabel', { n: held.length }))}</span>
      <button type="button" class="held-queue-resume" data-action="resume-held">${composerText('composer.queue.resume')}</button>
      <button type="button" class="held-queue-clear" data-action="clear-held">${composerText('composer.queue.clearAll')}</button>`;
    const label = heldBar.querySelector<HTMLElement>('.held-queue-label')!;
    label.title = held[0].heldReason ? wireLocal(held[0].heldReasonI18n, heldReasonText(held[0].heldReason)) : '';
    const resume = heldBar.querySelector<HTMLButtonElement>('[data-action="resume-held"]')!;
    const clear = heldBar.querySelector<HTMLButtonElement>('[data-action="clear-held"]')!;
    resume.disabled = clear.disabled = disabled;
    resume.addEventListener('click', () => { void ensureApprovalConsent().then(ok => { if (ok) void queueRequest(session.id, { kind: 'queue-resume', sessionId: session.id }, composerText('composer.queue.resumeFailed')); }); });
    clear.addEventListener('click', () => { void queueRequest(session.id, { kind: 'queue-clear', sessionId: session.id }, composerText('composer.queue.clearFailed')); });
  }
  list.classList.toggle('hidden', !queue.length);
  // Close context menus from this list before rebuilding it to avoid referencing removed rows.
  closeContextMenuIn(list);
  list.replaceChildren();
  if (!session || !queue.length) return;
  list.innerHTML = (inline ? `<div class="queue-header">${escapeHtml(convoText('convo.progress.queued', { n: queue.length }))}</div>` : `<div class="queue-header">${icon('clipboard', undefined, 'ic-inline')} ${escapeHtml(composerText('composer.queue.header', { n: queue.length }))}</div>`)
    + queue.map((item, index) => {
      const wait = item.state === 'held' ? 'held' : item.state === 'waiting' ? (item.waitingFor?.prep ? 'prep' : item.waitingFor?.admin ? 'admin' : item.waitingFor?.children ? 'children' : 'folder') : 'queued';
      // Say why queued text waits, excluding app-inserted delegation results and AI instructions.
      const reason = item.state === 'pending' && !item.delivery && !item.continuation ? pendingReason(session, item, pane.steerable, steerFiles) : '';
      const waitText = composerText(`composer.queue.wait.${wait}`) + (reason ? ` · ${reason}` : '');
      const shownText = item.delivery ? queuedDeliveryText(session, item) : chatRefPlain(asyncReplyDisplay(item.text)) || composerText('composer.queue.attachmentsOnly');
      // Show the wait target on hover like the pause reason.
      const waitTitle = item.state === 'held' && item.heldReason ? wireLocal(item.heldReasonI18n, heldReasonText(item.heldReason))
        : item.state === 'waiting' && item.waitingFor ? (item.waitingFor.admin ? wireLocal(item.waitingFor.titleI18n, item.waitingFor.admin) : wireLocal(item.waitingFor.titleI18n, item.waitingFor.title)) : '';
      return `<div class="queue-item" data-qid="${escapeHtml(item.id)}" data-wait="${wait}">
        ${inline ? '' : `<span class="queue-item-num">${index + 1}.</span>`}
        <span class="queue-item-text" title="${escapeHtml(shownText)}">${item.continuation ? `<span class="lair-queue-chip">${escapeHtml(composerText('composer.queue.aiInstruction'))}</span>` : ''}${escapeHtml(shownText)}</span>
        ${inline ? '' : `<span class="queue-item-wait"${waitTitle ? ` title="${escapeHtml(waitTitle)}"` : ''}>${waitText}</span>`}
        ${item.attachments?.length ? `<span class="queue-item-files">${icon('paperclip', undefined, 'ic-inline')} ${item.attachments.length}</span>` : ''}
        ${pane.steerable && !item.continuation && item.state !== 'waiting' && (item.text.trim() || item.attachments?.length) && (!item.attachments?.length || steerFiles) && !(running && otherTarget(running, item)) ? `<button type="button" class="queue-item-send" data-qid="${escapeHtml(item.id)}" title="${composerText('composer.queue.sendNow')}" aria-label="${composerText('composer.queue.sendNow')}">${icon('paper-plane-tilt', undefined, 'ic-inline')}</button>` : ''}
        ${item.delivery ? '' : `<button type="button" class="queue-item-edit" data-qid="${escapeHtml(item.id)}" title="${commonText('common.edit')}" aria-label="${commonText('common.edit')}">${icon('pencil-simple', undefined, 'ic-inline')}</button>`}
        <button type="button" class="queue-item-cancel" data-qid="${escapeHtml(item.id)}" title="${item.delivery ? composerText('composer.queue.cancelDelivery') : commonText('common.cancel')}" aria-label="${commonText('common.cancel')}">${icon('x', undefined, 'ic-inline')}</button>
      </div>`;
    }).join('');
  list.querySelectorAll<HTMLButtonElement>('.queue-item-send, .queue-item-edit, .queue-item-cancel').forEach(button => {
    button.disabled = disabled;
    const item = queue.find(entry => entry.id === button.dataset.qid);
    if (!item) return;
    button.addEventListener('click', () => {
      if (button.classList.contains('queue-item-edit')) void editItem(session.id, item);
      else if (button.classList.contains('queue-item-send')) void ensureApprovalConsent().then(ok => { if (ok) void queueRequest(session.id, { kind: 'queue-send', sessionId: session.id, itemId: item.id }, composerText('composer.queue.sendFailed')); });
      else void queueRequest(session.id, { kind: 'queue-cancel', sessionId: session.id, itemId: item.id }, composerText('composer.queue.cancelFailed'));
    });
  });
}
