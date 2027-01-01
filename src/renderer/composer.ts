// The composer uses the #input-area layout with attachments, model chips, input and send/stop icons. Send to the selected pane's chat.
// Save drafts per chat on the backend. Recheck unconfirmed submissions only with the same request ID.
// Esc preserves nonempty input to prevent losing a saved draft in one keystroke.
import { ENGINE_LABELS, type HandoffPlan, type Session, type Snapshot } from '../shared/contracts.js';
import { isInstallingRejection, isLegacySendCancelled } from './backend-text.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { buildRecorderBar, dictationNote, paintRecorderBar, releaseRecorderWave, renderDictation, settleDictationForSend, setDictationTick, type RecorderNote } from './dictation.js';
import { asyncQuestionWaiting } from './async-question.js';
import { answerQuestionFromComposer, composerQuestionTarget } from './question-composer.js';
import { DRAFT_MAX, draftTooLongMessage } from './drafts.js';
import { promptModal, toast } from './modals.js';
import { tagOfSession, setConvColorAttr } from './conversation-color.js';
import { accountLabel, clearNewChatWeb, modelLabel, webBlockReason, newChatMemoryOff, newChatWeb, openModelPicker, renderModelSummary, wireModelPicker } from './model-picker.js';
import { wireMention } from './mention.js';
import { mentionableMcpServers, newChatMentionableMcpServers } from './session-mcp.js';
import { ChatRefField } from './chat-ref-field.js';
import { dropSentWait, holdSentPin } from './sent-pin.js';
import { chatRefPlain } from '../shared/chat-ref.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { warningTexts } from './review-comments.js';
import { openPreview, sourceBoth } from './panels.js';
import { docStateBadge } from './sources.js';
import { fileBadgeIcon, fileIcon, icon as iconSvg } from './icon-render.js';
import { tabAttachBridge } from './browser-bridge.js';
import { redactUrls } from './browser-quote.js';
import { closeContextMenuIn, openContextMenu, type MenuItem } from './context-menu.js';
import { MAC_KEYS } from './mac-keys.js';
import { wireComposerChipMenu } from './composer-chip-menu.js';
import { clipChip, groupAttachments, resetClipPop, syncClipPop } from './attachment-clips.js';
import { composerTile, forgetVisibleWithin } from './attach-preview.js';
import { onUploadChange, sendQueued, takeSendQueue, toggleSendQueue, uploadEnd, uploadItems, uploadTile } from './attach-upload.js';
import { composerHeightFixed, handHeightMulti, wireComposerResize } from './composer-resize.js';
import { wireBudgetSizeChip } from './budget-size-chip.js';
import { dropSource, markOf, mentionTurnFiles, pruneClosedSessions, pruneSources, setSource, sourceKey, sourceOf, mentionTabs, type ComposerSource, type MentionTab } from './composer-sources.js';
import { deepestProject } from './project-paths.js';
import { folderDestProblem, relocateSessionFolder } from './projects.js';
import { sameFolderPath } from './github-issues.js';
import { isolationFor, placeFor, worktreeOf } from './worktree-ui.js';
import {
  setBusy, setSessionBusy, setSending, setStopping, setCancelSend, setPending, dropPending, setAttachmentBusy, setFolderHold, setOmitMissingFolders,
  budgetChoiceKey, budgetChoiceOf, defaultBudgetSize, setBudgetChoice,
  acceptMarked, active, adoptCreatedSession, attachSlotsOf, lockedFolder, app, clearPending, drafts, ensureApprovalConsent, executionBlock, finishNewChat, newChatText, newChoice, focusPane, focusedPane, paneDest, paneFolder, paneSession, refreshAll, refreshAllAndWait, refreshPane, refreshSession,
  sessionPanes, livePane, peekPane, createAccountField, newChatAccountProblem, rememberDraft, runningCompaction, turnCompacting, scheduleRender, sessionBlock, temporaryGrokNote, TURN_WINDOW, showLatestWindow, refreshStaleDraft, type Pane,
  holdDraftForRecheck, onDraftRecheckRetry, releaseDraftRecheck, unsavedDraftIds, unsavedTexts, type FolderHold,
  clearMultiPanes, normalizeMultiPanes,
} from './state.js';
import { dropPaths, sendToTerminal, terminalSettings } from './terminal.js';
import { attachFileName, mentionTerminals, terminalAttachment, terminalOutputMenuItem } from './terminal-chat.js';
import type { SourceSink } from './mention-sources.js';
import { attachmentTitle, basename, formatSize, messageOf, node } from './util.js';
import { settingsOpen } from './settings-view.js';
import { setCancelDraftSync } from './send-cancel.js';
import { startGateClosed } from './start-gate.js';
import { remoteViewOnly, targetOf } from './first-run.js';
import { openStartBoard } from './start-view.js';
import { pickLocalFiles } from './pick-files.js';
import { isWebClient } from './web-notify.js';
import { restoreSnapshot, snapshotKnownOf } from './snapshot-diff.js';
import { ACCEPTED_IMAGE_TYPES, prepareBoardImage } from './board-images.js';
import { guestConnected, inputBlockReason, inputOpen, onInputOpenChange, remoteGuestWindow, wireViewOnly } from './view-only.js';
import { uiLanguage } from '../shared/i18n/core.js';
import type { PreviewAttachCheck, PreviewAttachCheckState } from '../shared/preview-bridge.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as settingsAiText } from '../shared/i18n/settings-ai.js';
import { mountSettingsTopicsBar, setSettingsTopicSend, syncSettingsTopicsBar } from './settings-topics.js';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { paneWaitLayer } from './pane-wait.js';
import { attachMulti, hideMultiChips, multiActive, multiAttachBusy, multiAttachFull, multiComposerState, multiText, renderMultiChips, sendMulti, wireMultiSend } from './multi-send.js';
import { wireImportCard } from './import-card.js';
import { importSummaryNote } from './import-summary.js';
import { t as migrateText } from '../shared/i18n/migrate.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
/** Maximum one-second waits for interruption before sending immediately. */
const INTERRUPT_WAIT_TRIES = 20;
/** Chat awaiting interruption. Clearing this on stop cancels automatic sending. */
const interruptPending = new Set<string>();
let prompt: HTMLTextAreaElement;
let field: ChatRefField | null = null;
let historyIndex = -1;
/** wireComposer builds two floating lines after setup is deferred and still incomplete (above the input on the single-pane start screen). Show remaining requirements and a warning-colored send failure. */
let setupLine: HTMLElement | null = null;
let holdLine: HTMLElement | null = null;

/**
 * Return outstanding requirements if setup was dismissed with Later and the server still reports incomplete setup, otherwise null.
 * Read-only remote windows cannot prepare this computer and return null. Other sends bypass this check.
 */
export function setupPending(): { account: boolean; folder: boolean } | null {
  const snapshot = app.snapshot;
  const run = snapshot?.firstRun;
  if (!snapshot || !run || !run.finished || !run.later || run.ready) return null;
  if (remoteViewOnly()) return null;
  const { workspace } = snapshot;
  const folder = !workspace.path || !run.trusted || Boolean(workspace.restartRequired) || Boolean(workspace.problem);
  const target = targetOf(snapshot, snapshot.newChatDefault.engine);
  const account = Boolean(run.accountBlock) || !target.info.available || target.none || target.removed;
  // If the server gives no visible reason (e.g. blocked history storage), show the account prompt to reopen setup.
  return folder || account ? { account, folder } : { account: true, folder: false };
}

/** Show status, outstanding requirements, draft availability and resume action in one line. Skip the start screen and terminal panes. */
function renderSetupLine(pane: Pane) {
  if (!setupLine) return;
  const pending = pane.terminal || startGateClosed() ? null : setupPending();
  setupLine.classList.toggle('hidden', !pending);
  if (!pending) { setupLine.dataset.key = ''; return; }
  placeSetupLines(pane);
  const left = pending.account && pending.folder ? panesText('panes.setup.leftBoth') : pending.account ? panesText('panes.setup.leftAccount') : panesText('panes.setup.leftFolder');
  const key = `${left}\n${panesText('panes.setup.draftOk')}\n${panesText('panes.setup.prepare')}`;
  if (setupLine.dataset.key === key) return;
  setupLine.dataset.key = key;
  const open = node('button', 'lair-setup-link', panesText('panes.setup.prepare'));
  open.type = 'button';
  open.addEventListener('click', () => openStartBoard());
  setupLine.replaceChildren(node('span', 'lair-setup-badge', panesText('panes.setup.badge')), node('span', 'lair-setup-text', `${left} ${panesText('panes.setup.draftOk')}`), open);
}

/**
 * Putting both setup lines inside the input group resizes adjacent panes on each appearance. Use the floating notice position.
 * Keep them inline on the single-pane start screen without neighbors. Touch the DOM only when placement changes.
 */
function placeSetupLines(pane: Pane) {
  if (!setupLine || !holdLine) return;
  const target = noteTarget(pane);
  const parent = target && target.parent.isConnected && !target.parent.matches('.welcome-screen') ? target.parent : null;
  if (parent) { if (setupLine.parentElement !== parent) parent.append(setupLine, holdLine); return; }
  const wrapper = prompt.closest<HTMLElement>('.input-wrapper');
  if (!wrapper || setupLine.parentElement === wrapper.parentElement) return;
  (attRefs.zone.parentElement === wrapper.parentElement ? attRefs.zone : wrapper).before(setupLine, holdLine);
}

function hideHoldLine() { if (holdLine && !holdLine.hidden) { holdLine.hidden = true; holdLine.textContent = ''; } }

/** When unready, preserve text, skip submission and explain below the setup notice. Return true if blocked. */
function holdSendForSetup(): boolean {
  const pending = setupPending();
  if (!pending || !holdLine) return false;
  const left = pending.account && pending.folder ? panesText('panes.setup.blockBoth') : pending.account ? panesText('panes.setup.blockAccount') : panesText('panes.setup.blockFolder');
  holdLine.textContent = panesText('panes.setup.blocked', { left });
  holdLine.hidden = false;
  return true;
}

/** Start screen examples only fill and focus empty input. Never overwrite, append or send. */
export function fillExample(text: string): boolean {
  const pane = focusedPane();
  if (!prompt || prompt.disabled || prompt.readOnly || pane.terminal || !pane.showingNew || !inputOpen() || promptRaw().trim()) return false;
  prompt.focus();
  if (!document.execCommand('insertText', false, text)) {
    prompt.value = text;
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return prompt.value === text;
}

/**
 * The field displays numbered chat references (chat-ref-field.ts). Drafts, sends and queues use only raw @[title](chat:UUID) syntax.
 * Read through this helper for saving or sending and write via setPromptRaw. Terminal values pass through unchanged.
 */
export function promptRaw(): string { return field ? field.raw() : prompt?.value ?? ''; }

export function setPromptRaw(text: string) {
  if (field) field.setRaw(text);
  else if (prompt) prompt.value = text;
}

/** Write attributes only on change during per-character rendering. Even identical writes may invalidate styles. */
function setIf<K extends 'disabled' | 'readOnly' | 'placeholder' | 'title', T extends Record<K, unknown>>(target: T, key: K, value: T[K]) {
  if (target[key] !== value) target[key] = value;
}

/** Change the hidden class only when needed because classList.toggle may rewrite unchanged attributes. */
function setHidden(target: HTMLElement, hidden: boolean) {
  if (target.classList.contains('hidden') !== hidden) target.classList.toggle('hidden', hidden);
}

/** Last text measured for height. Appends cannot shrink content, so avoid forced layout from resetting to auto. */
let resizedFor: string | null = null;

/** .input-wrapper.is-multiline aligns buttons at the bottom for multiple lines. Read the class directly and write only on change. */
function setMultiline(next: boolean): boolean {
  const wrapper = prompt.parentElement;
  if (!wrapper || wrapper.classList.contains('is-multiline') === next) return false;
  wrapper.classList.toggle('is-multiline', next);
  return true;
}

function autoResize() {
  // Manual height (composer-resize.ts) sets min-height. Content can resize above that floor up to the larger of CSS max-height and manual height.
  const value = prompt.value;
  if (value === resizedFor && prompt.style.height) return;
  // Appending cannot shrink content. Grow only if the content exceeds the current height.
  // CSS caps height at 50vh for new chats and 33vh during chats. Avoid reading styles per character.
  if (resizedFor !== null && prompt.style.height && prompt.style.height !== 'auto' && value.startsWith(resizedFor)) {
    resizedFor = value;
    if (prompt.scrollHeight > prompt.clientHeight) {
      const height = `${prompt.scrollHeight}px`;
      if (prompt.style.height !== height) prompt.style.height = height;
      setMultiline(true);
    }
    return;
  }
  prompt.style.height = 'auto';
  // Overflow at auto height with rows=1 means multiple lines.
  let content = prompt.scrollHeight;
  // Keep multiline mode for manual heights above one line even with little content. Decide only here.
  // Stay multiline while text remains to prevent oscillation when the wider field fits the same text on one line.
  const wasMulti = !!prompt.parentElement?.classList.contains('is-multiline');
  // Layout changes alter input width, so remeasure height at the new width.
  if (setMultiline(content > prompt.clientHeight || (composerHeightFixed !== null && handHeightMulti()) || (wasMulti && value !== ''))) content = prompt.scrollHeight;
  prompt.style.height = `${content}px`;
  resizedFor = value;
}

/** Force remeasurement after width or layout changes invalidate the last measurement. */
function forceResize() {
  resizedFor = null;
  autoResize();
}

/**
 * Use the narrow layout (full top row for input) when row width minus buttons and gaps leaves too little space. Buttons do not shrink there,
 * so the calculated share at equal width cannot increase. Use separate entry and exit thresholds to prevent oscillation.
 */
let fittedWidth = -1;
let fittedChildren = -1;

/** Return true after fitting or false if width and total child width are unchanged. force bypasses skipping for child size or text changes. */
function fitComposer(wrapper: HTMLElement, force: boolean): boolean {
  // Read before writing to detect unchanged dimensions and avoid invalidation from removing and restoring classes.
  const width = wrapper.clientWidth;
  let children = 0;
  for (const child of Array.from(wrapper.children)) if (child instanceof HTMLElement && child !== prompt) children += child.offsetWidth;
  if (!force && width === fittedWidth && children === fittedChildren) return false;
  fittedWidth = width;
  fittedChildren = children;
  // Narrow mode shrinks the model button and hides the engine name. To measure the full single-line label width,
  // temporarily restore single-line layout without shrinking the button. No paint occurs within this operation.
  const wasNarrow = wrapper.classList.contains('is-narrow');
  const model = wrapper.querySelector<HTMLElement>('.composer-model-trigger');
  if (wasNarrow) wrapper.classList.remove('is-narrow');
  if (model) model.style.flexShrink = '0';
  const style = getComputedStyle(wrapper);
  const gap = parseFloat(style.columnGap) || 0;
  // Include .composer-sep widths and gaps like other children.
  let used = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  for (const child of Array.from(wrapper.children)) {
    if (!(child instanceof HTMLElement) || child === prompt || child.offsetParent === null || getComputedStyle(child).position === 'absolute') continue;
    used += child.getBoundingClientRect().width + gap;
  }
  const room = wrapper.clientWidth - used;
  if (model) model.style.flexShrink = '';
  const narrow = wasNarrow ? room <= 240 : room < 220;
  // Apply only changes. Clear cached widths after a change so the resized children are measured again next time.
  if (narrow !== wasNarrow) {
    wrapper.classList.toggle('is-narrow', narrow);
    fittedChildren = -1;
  } else if (wasNarrow) {
    wrapper.classList.add('is-narrow');
  }
  return true;
}

/** Sync the field to the chat draft on pane or chat changes. */
export function syncComposer() {
  if (!prompt) return;
  // Check the selected pane for multi-chat mode. If active, populate multiText and return.
  normalizeMultiPanes();
  if (multiActive()) {
    if (field?.isPlain || promptRaw() !== multiText()) { setPromptRaw(multiText()); autoResize(); historyIndex = -1; }
    scheduleRender();
    return;
  }
  const pane = focusedPane();
  const session = paneSession(pane);
  // Fetch full state once on focus because lightweight updates may leave drafts stale.
  // Schedule full state even if focus precedes initial chat state and only the ID exists. Fetch after any ongoing lightweight update.
  refreshStaleDraft(pane, session);
  const text = pane?.terminal ? pane.terminal.draft : session ? drafts.get(session.id)?.text ?? '' : pane?.showingNew ? newChatText(pane) : '';
  // Compare literal terminal values without expanding references and raw text in chat panes.
  const same = pane?.terminal ? prompt.value === text && Boolean(field?.isPlain) : !field?.isPlain && promptRaw() === text;
  if (!same) {
    if (pane?.terminal && field) field.setValue(text); else setPromptRaw(text);
    autoResize(); historyIndex = -1;
  }
  scheduleRender();
}

/** Replies and context compaction both occupy the chat's execution slot and show Stop. */
export function sessionRunning(session: Session | null) {
  return Boolean(session?.turns.some(turn => active(turn.status)) || runningCompaction(session));
}

/** The field contains only "/compact". */
function compactCommand(text: string) { return text.trim() === '/compact'; }

export function attachBlocked(pane: Pane): boolean {
  if (!inputOpen()) return true;
  if (multiActive()) return false;
  const session = paneSession(pane);
  if (pane.showingNew) return app.creating || Boolean(executionBlock());
  if (!session) return true;
  return Boolean(sessionBlock(pane)) || app.attachmentBusy.has(session.id) || app.sending.has(session.id) || app.stopping.has(session.id)
    || app.pending.has(session.id) || attachSlotsOf(pane) <= 0;
}

/** Create a chat in a new pane on first send or attachment. */
export async function createSessionFor(pane: Pane): Promise<Session | null> {
  const snapshot = app.snapshot;
  const block = executionBlock();
  if (block || !snapshot?.workspace.path) { toast(block || composerText('composer.send.needAppFolder')); return null; }
  if (app.creating) return null;
  // Capture the pane's text, engine, model, work location (isolation) and destination before waiting. Sidebar chat or project changes
  // during creation must not redirect this pane.
  const text = newChatText(pane);
  const choice = newChoice(pane);
  const issue = choice.issue;
  const { engine, effort, speed } = choice;
  // For sends and attachments, prompt for an account if no default exists or engine login was removed. Never silently switch to engine login.
  const accountProblem = newChatAccountProblem(choice);
  if (accountProblem) { toast(accountProblem, 6000); openModelPicker(); return null; }
  const accountField = createAccountField(choice);
  const model = choice.model.trim();
  const web = newChatWeb();
  const memoryOff = newChatMemoryOff();
  const temporary = pane.newTemporary === true;
  if (temporary && engine === 'grok') { toast(temporaryGrokNote(), 5000); return null; }
  // Use the originating folder's actual path and ID. Block missing or untrusted paths.
  const dest = paneDest(pane);
  if (dest?.folderId) {
    const problem = folderDestProblem({ folderId: dest.folderId, path: dest.path });
    if (problem) { toast(problem, 6000); return null; }
  }
  const projectPath = dest?.path || app.newChat.projectPath || snapshot.workspace.path;
  // Default to no folder without a project, originating folder or selection. Temporary chats also follow the displayed choice.
  const noFolder = !dest?.projectId && !dest?.folderId && (dest ? dest.noFolder === true : !app.newChat.projectPath);
  // Keep the originating project association. Block if unregistered during creation to avoid an unassigned chat.
  const projectId = dest?.projectId;
  if (projectId && !snapshot.projects.some(item => item.id === projectId)) {
    toast(composerText('composer.send.projectGone'), 6000);
    return null;
  }
  // Block missing registered project folders without falling back to the app working folder.
  const project = noFolder ? undefined : deepestProject(projectPath, snapshot.projects);
  if (project && snapshot.folderStatus?.[project.path]?.missing) {
    toast(composerText('composer.send.folderMissing', { name: project.name }), 6000);
    return null;
  }
  // The backend creates a requested new worktree on first execution request.
  const isolation = temporary || noFolder ? undefined : isolationFor(projectPath);
  const place = temporary || noFolder ? undefined : placeFor(projectPath);
  setBusy('creating', true); scheduleRender();
  try {
    const value = await window.lair.request({ kind: 'create-session', brief: true, ...(noFolder ? { noFolder: true as const } : { projectPath }), ...(projectId ? { projectId } : {}), ...(dest?.folderId ? { folderId: dest.folderId } : {}),
      engine, model, ...accountField,
      ...(effort ? { effort } : {}), ...(speed ? { speed } : {}), ...(web ? { web } : {}), ...(memoryOff && !temporary ? { memoryOff: true } : {}),
      ...(isolation ? { isolation } : {}), ...(place ? { place } : {}), ...(temporary ? { temporary: true as const } : {}) });
    const session = value.session;
    if (!session) throw new Error(composerText('composer.send.createNotConfirmed'));
    // Transfer the draft before switching the pane to avoid flashing an empty field.
    drafts.receive(session.id, value.draft || { text: '', revision: 0 });
    if (text) drafts.edit(session.id, text);
    finishNewChat(text, pane);
    clearNewChatWeb();
    adoptCreatedSession(pane, session);
    // Before the next render: voice chat started on this new chat follows it, also when a file created it.
    document.dispatchEvent(new CustomEvent('lair:chat-created', { detail: { paneId: pane.id, sessionId: session.id } }));
    // Transfer pending links to the chat whether created by sending or attaching.
    watcher.created?.(session.id, pane);
    // Record the originating issue once for chats started from an issue. Failure must not block sending.
    if (issue && sameFolderPath(issue.folder, session.projectPath)) {
      const linking = window.lair.changes({ kind: 'link-issue', folder: issue.folder, sessionId: session.id, number: issue.number });
      void linking.catch(reason => { toast(composerText('composer.send.issueLinkFailed', { n: issue.number, reason: messageOf(reason) }), 5000); });
    }
    return session;
  } catch (reason) {
    toast(composerText('composer.send.createFailed', { reason: messageOf(reason) }), 5000);
    return null;
  } finally { setBusy('creating', false); scheduleRender(); }
}

/**
 * Route "/compact" to context compaction without sending a message. Explain rejection and
 * preserve the input. On acceptance the execution service clears the draft.
 */
async function compact(pane: Pane, session: Session) {
  if (session.pendingAttachments?.length) { toast(composerText('composer.send.compactNoAttach'), 5000); return; }
  pane.follow = true;
  setSending(session.id, true); scheduleRender();
  try {
    if (focusedPane() === pane) rememberDraft(promptRaw(), pane);
    await drafts.flush(session.id);
    const value = await window.lair.request({ kind: 'compact', sessionId: session.id, requestId: crypto.randomUUID(),
      draftRevision: drafts.get(session.id)?.revision });
    if (!app.backendUnavailable && value.session?.id === session.id && value.draft) drafts.receive(session.id, value.draft);
    historyIndex = -1;
  } catch (reason) {
    toast(messageOf(reason), 6000);
  } finally {
    await refreshAllAndWait(); setSending(session.id, false); syncComposer();
  }
}

/** Result when submission was invoked. Otherwise send() returns null. */
export type SendOutcome = { sessionId: string; requestId: string; accepted: boolean; /** Created by the first send in a new chat pane. */ fresh?: boolean };

/**
 * Accept listeners from link-prefill.ts for the row above the field to avoid importing it here.
 * rendered runs on each render, accepted on backend acceptance of a user request, and hold supplies a reason to block creation or an empty string.
 */
interface ComposerWatch { rendered?(pane: Pane, session: Session | null): void; accepted?(outcome: SendOutcome): void; hold?(pane: Pane): string;
  /** First send created a chat before submission. Transfer pending pane setup to it. */
  created?(sessionId: string, pane: Pane): void }
let watcher: ComposerWatch = {};
export function watchComposer(next: ComposerWatch): () => void {
  watcher = next;
  return () => { if (watcher === next) watcher = {}; };
}

/**
 * Active send attempts use app.cancelSend keys, normally chat ID or pane for the first send.
 * issued means submission has started and subsequent stops also reach the backend.
 */
interface SendAttempt { keys: string[]; issued: boolean }
const liveSends = new Map<string, SendAttempt>();
const paneSendKey = (pane: Pane) => `pane:${pane.id}`;
function trackSend(attempt: SendAttempt, key: string) {
  if (!attempt.keys.includes(key)) attempt.keys.push(key);
  liveSends.set(key, attempt);
}
function sendCancelled(attempt: SendAttempt): boolean { return attempt.keys.some(key => app.cancelSend.has(key)); }
function toastSendCancelled() { toast(shellText('shell.send.cancelledBeforeSend'), 4000); }

/** Did the backend definitively reject a send stopped during preparation? Check send-cancelled including web, with backend-text.ts fallback for older versions lacking codes. */
function isSendCancelledRejection(reason: unknown): boolean {
  const raw = reason instanceof Error ? reason.message : String(reason);
  return screenCodeOf(reason) === 'send-cancelled' || isLegacySendCancelled(raw);
}

/** Input lock for any pane, matching #prompt-input.disabled when focused. Also used for board drops on unfocused panes. */
export function promptLocked(pane: Pane, session: Session | null): boolean {
  return app.backendUnavailable || (!session && !pane.showingNew)
    || (session ? app.sending.has(session.id) || app.pending.has(session.id) || drafts.isDeleting(session.id) : app.creating);
}

export function composerOpen(session: Session | null): boolean {

  return inputOpen();
}

/** One attempt per send. Clear the cancellation marker and attempt on success, failure or cancellation. */
async function send(stillValid?: (sessionId: string) => boolean, spoken?: true): Promise<SendOutcome | null> {
  // Stop dictation, insert captured text and send once. If already finalizing, require another press after completion.
  if (!await settleDictationForSend()) return null;
  if (multiActive()) { await sendMulti(); return null; }
  // Press during attachment upload to schedule sending after completion. Press again to cancel.
  const queuePane = focusedPane();
  const queueSession = queuePane.terminal ? null : paneSession(queuePane);
  const failedPrep = queueSession ? preparing.get(queueSession.id) : undefined;
  if (failedPrep?.upload && failedPrep.failed) { toast(composerText('composer.attach.failedPending'), 5000); return null; }
  if (queueSession && uploading(queueSession.id)) {
    toast(composerText(toggleSendQueue(queueSession.id) ? 'composer.attach.queued' : 'composer.attach.queueCanceled'), 4000);
    scheduleRender();
    return null;
  }
  const attempt: SendAttempt = { keys: [], issued: false };
  try {
    const outcome = await sendAttempt(stillValid, attempt, spoken);
    if (outcome?.accepted) {
      watcher.accepted?.(outcome);
      // Theme send event without text. theme-motion.ts listens only during playback.
      document.dispatchEvent(new CustomEvent('lair:send-accepted'));
    }
    return outcome;
  } finally {
    for (const key of attempt.keys) {
      if (liveSends.get(key) === attempt) liveSends.delete(key);
      setCancelSend(key, false);
    }
  }
}

async function sendAttempt(stillValid: ((sessionId: string) => boolean) | undefined, attempt: SendAttempt, spoken?: true): Promise<SendOutcome | null> {
  const pane = focusedPane();
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return null; }
  // Insert terminal input and press Enter. Korean IME composition has already finished so only committed text reaches the terminal.
  if (pane.terminal) {
    if (!terminalSettings().composer || !sendToTerminal(pane.terminal, prompt.value)) return null;
    prompt.value = '';
    rememberDraft('', pane);
    autoResize();
    scheduleRender();
    return null;
  }
  // If deferred setup remains incomplete, preserve the draft and skip submission.
  if (holdSendForSetup()) return null;
  // Warn and stop on excessive length before creating a chat or saving a draft.
  const length = promptRaw().length;
  if (length > DRAFT_MAX) { toast(draftTooLongMessage(length), 6000); return null; }
  let fresh = false;
  // Capture budget size before creation too because its key changes from pane to chat.
  const firstBudgetKey = pane.showingNew ? budgetChoiceKey(pane) : '';
  const firstBudgetSize = firstBudgetKey ? budgetChoiceOf(firstBudgetKey) : defaultBudgetSize();
  if (pane.showingNew) {
    const blocked = webBlockReason() || watcher.hold?.(pane);
    if (blocked) { toast(blocked, 5000); return null; }
    if (!prompt.value.trim() || app.creating) return null;
    // New chats have no context to compact. Avoid creating an empty chat.
    if (compactCommand(prompt.value)) { toast(composerText('composer.send.noContext'), 4000); return null; }
    // Obtain initial full-access consent before creation. Cancellation preserves input and creates no chat.
    if (!await ensureApprovalConsent()) return null;
    rememberDraft(promptRaw(), pane);
    // Accept first-send cancellation by pane marker and also by chat ID after creation.
    trackSend(attempt, paneSendKey(pane));
    const created = await createSessionFor(pane);
    if (!created) return null;
    trackSend(attempt, created.id);
    // Keep the created chat and transferred draft. Leave text in place without submitting.
    if (sendCancelled(attempt)) { toastSendCancelled(); return null; }
    fresh = true;
  }
  const session = paneSession(pane);
  if (!fresh) {
    const blocked = webBlockReason();
    if (blocked) { toast(blocked, 5000); return null; }
  }
  // Before creation we ruled out commands and transferred text to the new draft. A workspace switch during the wait means
  // the field now belongs to another workspace, so do not reread it.
  const typed = fresh ? '' : promptRaw();
  // Allow submission during replies. The execution service decides whether to steer the current request or queue for the next turn.
  if (!session || sessionBlock(pane) || app.attachmentBusy.has(session.id) || app.sending.has(session.id)) return null;
  if (!app.pending.has(session.id) && !typed.trim() && !drafts.get(session.id)?.text.trim() && !session.pendingAttachments?.length) return null;
  // Accept "/compact" only without a pending receipt check. Retry the original request unchanged.
  if (!fresh && !app.pending.has(session.id) && compactCommand(typed)) {
    // Temporary chats lack engine history to compact.
    if (session.temporary) { toast(composerText('composer.send.tempNoCompact'), 4000); return null; }
    await compact(pane, session); return null;
  }
  // Use typed text as the sole pending card's answer unless attachments require a follow-up. The backend checks length and the card shows errors.
  if (!fresh && !app.pending.has(session.id) && !app.stopping.has(session.id) && !session.pendingAttachments?.length && typed.trim() && inputOpen()) {
    const questionTarget = composerQuestionTarget(session);
    if (questionTarget) {
      // Reuse the per-chat send lock so repeated sends cannot become extra instructions.
      setSending(session.id, true); scheduleRender();
      try {
        drafts.flushScheduled(session.id);
        if (await answerQuestionFromComposer(questionTarget, session.id, typed)) {
          // Clear the original draft only if unchanged since sending, regardless of focus or pane.
          if (drafts.get(session.id)?.text === typed) {
            drafts.edit(session.id, '');
            drafts.flushScheduled(session.id);
          }
          // Clear the field only if the pane still shows that chat and text is unchanged.
          if (focusedPane() === pane && paneSession(pane)?.id === session.id && promptRaw() === typed) { setPromptRaw(''); autoResize(); }
        }
      } finally {
        setSending(session.id, false); scheduleRender();
      }
      return null;
    }
  }
  if (!fresh && !await ensureApprovalConsent(session)) return null;
  // Pause once and prompt above the input if a selected tab snapshot changed or closed. Receipt retries reuse the original request without prompting.
  if (!fresh && !app.pending.has(session.id) && await sourcesHold(session)) return null;
  // Pending attachment IDs at confirmation must match until submission to bind confirmation to this attempt.
  const checkedIds = pendingIdsOf(session.id);
  // Follow my sent message even when scrolled up.
  pane.follow = true;
  holdSentPin(pane, session);
  // Return expanded panes to recent requests. Receiving replies with expanded state slows stopping.
  // Close earlier segments too and jump to the end showing my request.
  showLatestWindow(pane);
  trackSend(attempt, session.id);
  setSending(session.id, true); scheduleRender();
  let request = app.pending.get(session.id);
  let outcome: SendOutcome | null = null;
  // Reuse the returned full chat snapshot if no pane update intervened, avoiding another fetch.
  let reply: Snapshot | undefined;
  let replyTicket = pane.ticket;
  let replyMark = pane.draftMark;
  try {
    if (focusedPane() === pane) rememberDraft(promptRaw(), pane);
    await drafts.flush(session.id);
    // If stopped while waiting, preserve input and skip both submission and app.pending.
    // Release pending question pinning on early returns before submission to avoid capturing unrelated requests.
    if (sendCancelled(attempt)) { dropSentWait(pane, session.id); toastSendCancelled(); return null; }
    // Skip voice auto-send if voice mode ended or pane state changed during the wait. Preserve text.
    if (stillValid && !stillValid(session.id)) { dropSentWait(pane, session.id); return null; }
    // Skip sending if pending attachments changed after confirmation. Recheck next send except unchanged receipt retries.
    if (!fresh && !request && !sameIds(checkedIds, pendingIdsOf(session.id))) { dropSentWait(pane, session.id); toast(composerText('composer.sources.sendChanged'), 4000); return null; }
    const draft = drafts.get(session.id)!;
    request ||= { requestId: crypto.randomUUID(), text: draft.text, draftRevision: draft.revision,
      // Send exactly the verified IDs just matched above. New chats skip confirmation and use the chat object's list.
      attachmentIds: fresh ? (session.pendingAttachments || []).map(attachment => attachment.id) : checkedIds,
      // Always bind size to request ID, even for one batch. Reuse on retry.
      budgetSize: fresh ? firstBudgetSize : budgetChoiceOf(session.id),
      // Resending without missing extra folders binds that exclusion to the request ID across retries.
      ...(app.omitMissingFolders.has(session.id) ? { omitMissingFolders: true as const } : {}),
      ...(spoken ? { spoken } : {}) };
    setPending(session.id, request);
    // Reset the new pane's choice to default once PendingSend holds the size. Even lost responses leave no pane override and retries use PendingSend.
    if (fresh && firstBudgetKey) setBudgetChoice(firstBudgetKey, defaultBudgetSize());
    const sent = { sessionId: session.id, requestId: request.requestId };
    outcome = { ...sent, accepted: false, ...(fresh ? { fresh } : {}) };
    replyTicket = pane.ticket;
    replyMark = pane.draftMark;
    // Stops after submission also reach the backend via stopRequest.
    attempt.issued = true;
    // Local windows get only the list rows that changed since this baseline.
    const base = isWebClient() || remoteGuestWindow() ? null : app.snapshot;
    const value = await window.lair.request({ kind: 'send', sessionId: session.id, requestId: request.requestId, text: request.text,
      attachmentIds: request.attachmentIds, draftRevision: request.draftRevision,
      ...(request.budgetSize ? { budgetSize: request.budgetSize } : {}),
      ...(request.omitMissingFolders ? { omitMissingFolders: true as const } : {}),
      ...(request.spoken ? { spoken: request.spoken } : {}),
      ...(base ? { known: snapshotKnownOf(base, undefined) } : {}) });
    reply = restoreSnapshot(value, base, undefined) ?? undefined;
    if (!app.backendUnavailable && value.session?.id === session.id && value.draft) drafts.receive(session.id, value.draft);
    outcome = { ...outcome, accepted: true };
    clearPending(session.id, request.requestId);
    historyIndex = -1;
  } catch (reason) {
    const rejected = (reason instanceof Error ? reason.message : String(reason)).includes('LAIR_SEND_REJECTED:');
    if (rejected && request) dropPending(session.id, request.requestId);
    // Release pinning on definite rejection or failure to create a request. Keep it for uncertain receipt since the request may have gone out.
    if (rejected || !request) dropSentWait(pane, session.id);
    const msg = messageOf(reason);
    const installing = rejected && (screenCodeOf(reason) === 'engine-installing' || isInstallingRejection(msg));
    const tooLong = drafts.get(session.id);
    // For definitive backend cancellation during preparation show one cancellation toast instead of generic failure. Already cleared pending above.
    if (rejected && isSendCancelledRejection(reason)) toastSendCancelled();
    // On definite rejection for missing extra folders, preserve the draft and show the returned message and exclusion action above input. Match only by code.
    else if (rejected && request && screenCodeOf(reason) === 'project-folders-missing') setFolderHold({ sessionId: session.id, message: msg, text: request.text });
    else toast(!request ? tooLong?.tooLong ? draftTooLongMessage(tooLong.text.length) : composerText('composer.send.draftFailed', { reason: msg }) : rejected
      ? installing ? msg : composerText('composer.send.rejected', { reason: msg })
      : composerText('composer.send.unconfirmed', { reason: msg }), 6000);
  } finally {
    // Fetch full state only for the sending pane. Backend notifications refresh others.
    // Reuse only a confirmed reply containing this chat's full state (failed and unconfirmed sends lack replies),
    // with no intervening state request or chat switch (ticket and refreshing), unchanged recent window and no remote guest view.
    const usable = reply !== undefined && outcome?.accepted === true && livePane(pane) && !app.backendUnavailable && !app.restarting
      && Array.isArray(reply.sessions) && reply.session?.id === session.id && !pane.showingNew && pane.sessionId === session.id && !pane.terminal
      && pane.ticket === replyTicket && !pane.refreshing && !pane.anchor && pane.turnLimit === TURN_WINDOW && !remoteGuestWindow();
    try {
      if (usable) {
        acceptMarked(pane, reply!, replyMark);
      } else if (livePane(pane)) await refreshPane(pane);
    }
    finally { setSending(session.id, false); syncComposer(); }
  }
  return outcome;
}

export interface VoiceSendExpected { paneId: string; sessionId: string | null; text: string; spoken?: true }

/** Focused voice target or null outside chat panes. Caller supplies text. */
export function voiceChatTarget(): Omit<VoiceSendExpected, 'text'> | null {
  const pane = focusedPane();
  if (!pane || pane.terminal) return null;
  const session = paneSession(pane);
  return { paneId: pane.id, sessionId: session?.id ?? null };
}

/** Reason voice mode is unavailable, or null if available. */
export function voiceChatBlock(): string | null {
  if (multiActive()) return composerText('composer.block.voiceMulti');
  const pane = focusedPane();
  if (!pane || pane.terminal) return composerText('composer.block.voicePane');
  if (!inputOpen()) return inputBlockReason(true);
  if (!prompt || prompt.disabled) return composerText('composer.block.inputUnavailable');
  if (prompt.value.trim()) return composerText('composer.block.voiceClearInput');
  const session = paneSession(pane);
  if (session && (app.sending.has(session.id) || app.pending.has(session.id))) return composerText('composer.block.voiceSending');
  if (!session && app.creating) return composerText('composer.block.voiceCreating');
  return null;
}

/** Auto-send speech only if pane, chat and input still match. Files waiting in the input box go with it. */
export async function sendFromVoice(expected: VoiceSendExpected, active: () => boolean): Promise<SendOutcome | null> {
  if (multiActive()) return null;
  const now = voiceChatTarget();
  if (!now || now.paneId !== expected.paneId || now.sessionId !== expected.sessionId) return null;
  if (!prompt || prompt.value.trim() !== expected.text) return null;
  // Recheck immediately before sending. Skip original ID and field checks after new chat creation changes them.
  // Compare against the created sessionId for new panes. Also check the saved draft that will actually be sent.
  const stillValid = (sessionId: string): boolean => {
    if (!active()) return false;
    const current = voiceChatTarget();
    if (!current || current.paneId !== expected.paneId || current.sessionId !== sessionId) return false;
    if (expected.sessionId !== null && sessionId !== expected.sessionId) return false;
    if (app.pending.has(sessionId)) return false;
    // Compare displayed forms because the draft is raw and expected.text was visible text.
    return chatRefPlain(drafts.get(sessionId)?.text ?? '').trim() === expected.text;
  };
  return send(stillValid, expected.spoken);
}

/** Voice comparison reads trimmed display text and lock state. Read only on each character. */
export function voicePromptState(): { text: string; disabled: boolean } {
  return prompt ? { text: prompt.value.trim(), disabled: prompt.disabled } : { text: '', disabled: true };
}

/**
 * Send speech to a conversation the input box does not show, with the files waiting there. Its draft stays untouched.
 * Pass the same requestId and attachmentIds to retry an unconfirmed send so it cannot run twice.
 */
export async function sendVoiceDirect(session: Session, text: string, requestId: string, attachmentIds: string[], spoken: boolean): Promise<'sent' | 'unsent' | 'unconfirmed'> {
  if (app.sending.has(session.id) || app.pending.has(session.id) || !inputOpen()) return 'unsent';
  // A file that failed to upload would be missing from the message.
  const upload = preparing.get(session.id);
  if (upload?.upload && upload.failed) return 'unsent';
  if (!await ensureApprovalConsent(session)) return 'unsent';
  setSending(session.id, true); scheduleRender();
  try {
    await window.lair.request({ kind: 'send', sessionId: session.id, requestId, text, attachmentIds, budgetSize: budgetChoiceOf(session.id), ...(spoken ? { spoken: true as const } : {}) });
    document.dispatchEvent(new CustomEvent('lair:send-accepted'));
    return 'sent';
  } catch (reason) {
    const rejected = (reason instanceof Error ? reason.message : String(reason)).includes('LAIR_SEND_REJECTED:');
    toast(composerText(rejected ? 'composer.send.rejected' : 'composer.send.unconfirmed', { reason: messageOf(reason) }), 6000);
    return rejected ? 'unsent' : 'unconfirmed';
  } finally {
    setSending(session.id, false); scheduleRender();
  }
}

/** Suppress voice submission for pending approvals, questions or unanswered asynchronous questions. */
export function voiceCardWaiting(session: Session): boolean {
  return session.turns.some(turn => turn.status === 'waiting-approval') || asyncQuestionWaiting(session);
}

/**
 * Setup, resume, composer row and context menu share settings topic chips. Leave input, drafts and attachments untouched.
 * Send one settings-topic-start even with existing text or attachments. The backend queues it during execution.
 * Check live state because disabled may lag a focus change.
 */
export async function sendStartTopic(pane: Pane, sessionId: string, topic: string, text: string): Promise<unknown> {
  if (focusedPane() !== pane || pane.terminal) return null;
  const session = paneSession(pane);
  if (!session || session.id !== sessionId) return null;
  if (!composerOpen(session)) { toast(inputBlockReason(true) || settingsAiText('settingsAi.start.block.generic'), 4000); return null; }
  // Report execution blocks (working folder restart, another device in control) and web restrictions before submitting.
  const block = sessionBlock(pane) || webBlockReason();
  if (block) { toast(block, 5000); return null; }
  if (app.sending.has(sessionId) || app.pending.has(sessionId)) { toast(settingsAiText('settingsAi.start.block.sending'), 4000); return null; }
  try { return await window.lair.request({ kind: 'settings-topic-start', sessionId, requestId: crypto.randomUUID(), topic, text }); }
  catch (reason) { toast(messageOf(reason), 6000); return null; }
}

/** Sending for this pane's chat or first send. Use only Set lookups per character. */
function sendInFlight(pane: Pane, session: Session | null): boolean {
  return session ? app.sending.has(session.id) : pane.showingNew && app.creating;
}

/** Buttons, Esc and menus allow cancellation while running or sending. */
export function requestCancellable(pane: Pane): boolean {
  if (pane.terminal) return false;
  const session = paneSession(pane);
  return sessionRunning(session) || sendInFlight(pane, session) || Boolean(session && interruptPending.has(session.id));
}

/** Stop and Esc interrupt the focused pane's request. */
export async function stopFocusedRequest(): Promise<void> {
  const pane = focusedPane();
  const session = paneSession(pane);
  if (!inputOpen()) { toast(inputBlockReason(true) || composerText('composer.block.stopNow'), 4000); return; }
  await stopRequest(session ? session.id : pane.showingNew && app.creating ? paneSendKey(pane) : null, session);
}

export function stopOpenFor(session: Session | null): boolean {
  return inputOpen();
}

/** Context menu stop targets the chat ID captured on opening and only stops the same still-running turn. */
export async function stopSessionTurn(sessionId: string, turnId: string): Promise<void> {
  let session: Session | null = null;
  for (const pane of peekPane ? [peekPane, ...app.panes] : app.panes) { const found = paneSession(pane); if (found?.id === sessionId) { session = found; break; } }
  const turn = session?.turns.find(item => item.id === turnId);
  if (!session || !turn || turn.status === 'stopping' || !active(turn.status)) return;
  if (!inputOpen()) { toast(inputBlockReason(true) || composerText('composer.block.stopNow'), 4000); return; }
  await stopRequest(sessionId, session);
}

/**
 * Mark the attempt cancelled and also stop the backend if already submitted or running.
 * Before submission send() sees the marker and exits without requesting.
 */
async function stopRequest(key: string | null, session: Session | null, keepPending = false): Promise<void> {
  if (!key || app.backendUnavailable) return;
  const autoCancelled = session !== null && !keepPending && interruptPending.delete(session.id);
  // Cancel only scheduled auto-send here. Continue stopping any intervening manual send or accepted running request below.
  if (autoCancelled && !liveSends.has(key) && !sessionRunning(session)) return;
  if (session && (app.stopping.has(session.id) || session.turns.some(turn => turn.status === 'stopping'))) return;
  const attempt = liveSends.get(key);
  if (attempt) { setCancelSend(key, true); scheduleRender(); }
  // No stop target exists during creation. send() checks the marker after creation.
  if (!session) return;
  if (attempt && !attempt.issued && !sessionRunning(session)) return;
  setStopping(session.id, true); scheduleRender();
  try { await window.lair.request({ kind: 'stop', sessionId: session.id }); }
  catch (reason) { toast(composerText('composer.stopUnconfirmed', { reason: messageOf(reason) }), 5000); }
  finally { await refreshAllAndWait(); setStopping(session.id, false); scheduleRender(); }
}

/**
 * Ctrl/Cmd+Enter interrupts the current request and sends input as a new request.
 * After requesting interruption wait up to INTERRUPT_WAIT_TRIES for execution to end before send().
 * Abort silently on pane, chat or text changes. On timeout notify and preserve input.
 */
async function interruptAndSend(): Promise<void> {
  const pane = focusedPane();
  if (pane.terminal || pane.showingNew) return;
  const session = paneSession(pane);
  if (!session) return;
  if (interruptPending.has(session.id)) return;
  if (app.stopping.has(session.id) || session.turns.some(turn => turn.status === 'stopping') || app.sending.has(session.id)) return;
  const text = promptRaw().trim();
  if (!text) return;
  const sessionId = session.id;
  interruptPending.add(sessionId);
  try {
    await stopRequest(sessionId, session, true);
    // Include attempt INTERRUPT_WAIT_TRIES to check once after the last refresh.
    for (let attempt = 0; attempt <= INTERRUPT_WAIT_TRIES; attempt += 1) {
      if (!interruptPending.has(sessionId)) return;
      if (focusedPane() !== pane) return;
      const now = paneSession(pane);
      if (!now || now.id !== sessionId || promptRaw().trim() !== text) return;
      if (!sessionRunning(now) && !app.stopping.has(sessionId)) { void send(); return; }
      if (attempt === INTERRUPT_WAIT_TRIES) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
      await refreshPane(pane, true);
    }
    toast(composerText('composer.interrupt.notStopped'), 6000);
  } finally { interruptPending.delete(sessionId); }
}

async function attach(asked: 'choose' | 'paste' | 'drop', files: File[] = []) {
  if (multiActive()) { await attachMulti(asked, files); return; }
  const pane = focusedPane();
  if (attachBlocked(pane)) return;
  // Installed connected windows use file input and drop uploads. The main picker uploads individually without exposing the count,
  // losing placeholders after first confirmation. Like multi-send.ts, open immediately on click before chat creation. Web uses bridge.ts.
  let method = asked;
  if (asked === 'choose' && remoteGuestWindow() && !isWebClient()) {
    files = await pickLocalFiles(true);
    if (!files.length || attachBlocked(pane)) return;
    method = 'drop';
  }
  let session = paneSession(pane);
  if (!session && pane.showingNew) {
    rememberDraft(promptRaw(), pane);
    session = await createSessionFor(pane);
  }
  if (!session || attachBlocked(pane)) return;
  if (method !== 'choose' && files.length > attachSlotsOf(pane)) {
    toast(composerText('composer.attach.max', { max: ATTACHMENTS_PER_REQUEST }), 5000); return;
  }
  const id = session.id;
  // Dropped and pasted files have known names. Picker and image paste start unnamed. Web reports names and progress after selection via attach-upload.ts.
  uploadEnd(id);
  // Save previous retry files before preparation overwrites them. Restore if picker cancellation or failure leaves nothing.
  const earlier = preparing.get(id);
  const prep: Preparing = { names: method !== 'choose' ? files.map(file => file.name) : [], failed: false, upload: true, before: new Set((session.pendingAttachments || []).map(item => item.id)) };
  preparing.set(id, prep);
  setAttachmentBusy(id, true); scheduleRender();
  // 'ok' means attached, 'canceled' means picker or size prompt cancellation (null), 'failed' means failure.
  let outcome: 'ok' | 'canceled' | 'failed' = 'failed';
  // Confirmed attachment ID if connected upload succeeded but listing failed. Scheduled send waits for this ID in the list.
  let confirmed: string[] = [];
  let partial = 0;
  try {
    let result;
    if (method === 'drop' && pane === peekPane && !isWebClient() && window.lair.terminal.filePaths(files).length !== files.length) {
      // Browser image drops may lack disk paths. Attach the dropped image itself without using the clipboard.
      for (const file of files) {
        if (window.lair.terminal.filePaths([file]).length) result = await window.lair.dropFiles(id, [file]);
        else if (ACCEPTED_IMAGE_TYPES.includes(file.type)) {
          const image = await prepareBoardImage(file, false);
          result = await window.lair.boardAttachImage(id, image.original, 'drop.png');
        } else if (file.type.startsWith('text/') && /\.(txt|md)$/.test(file.name)) {
          result = await window.lair.attachText(id, file.name, await file.text());
        } else result = await window.lair.dropFiles(id, [file]);
        if (!result) break;
        if ('attachmentIds' in result) {
          confirmed.push(...result.attachmentIds);
          if (result.failed) throw new Error(result.failed);
        }
        partial++;
      }
    } else {
      result = method === 'choose' ? await window.lair.chooseFiles(id) : method === 'drop' ? await window.lair.dropFiles(id, files) : await window.lair.pasteImage(id, files);
      if (result && 'attachmentIds' in result) {
        confirmed = result.attachmentIds;
        // After partial confirmation keep only remaining files for failure tiles and retries.
        if (result.failed) { partial = confirmed.length; throw new Error(result.failed); }
      }
    }
    outcome = result ? 'ok' : 'canceled';
  } catch (reason) {
    // Offer retry only for reusable File objects from drops (including connected pickers) or web reports, excluding successful uploads.
    // Desktop picks and pastes cannot reproduce input. Offer removal only.
    const known = uploadItems(id);
    const left = known ? known.filter(item => !item.done).map(item => item.file) : method === 'drop' ? files.slice(partial) : [];
    // If all web uploads succeeded but final listing failed, omit blocking failure tiles and skip auto-send.
    // Show paste failure tiles only for retryable files after partial web failure. Notify only if no image or file exists.
    if ((method !== 'paste' || left.length) && (!known || left.length)) {
      preparing.set(id, { names: known ? left.map(file => file.name) : prep.names.slice(partial), failed: true, upload: true, files: left.length ? left : undefined });
    }
    // Use an addition failure message after partial success because the picker message implies no files were sent.
    toast(asked === 'choose' && !partial
      ? composerText('composer.attach.chooseFailed', { reason: messageOf(reason) })
      : composerText('composer.attach.addFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    uploadEnd(id);
    // Swap placeholders for actual tiles together after listing. Keep preparation visible for scheduling or cancelling sends meanwhile.
    await refreshAllAndWait();
    if (preparing.get(id) === prep) {
      // Drop retries already reuse failed files so skip restoration even on failure. Restore previous tiles on other cancellations or failures.
      if (earlier?.failed && (outcome === 'canceled' || (outcome === 'failed' && asked !== 'drop'))) preparing.set(id, earlier);
      else preparing.delete(id);
    }
    setAttachmentBusy(id, false); scheduleRender();
    queuedSendAfter(id, outcome, prep.before ?? new Set(), confirmed);
  }
}

/** Send scheduled uploads only after complete success. Notify without sending on failure, focus mismatch or multi-chat sending. */
function queuedSendAfter(sessionId: string, outcome: 'ok' | 'canceled' | 'failed', before: ReadonlySet<string>, confirmed: string[] = []) {
  if (!takeSendQueue(sessionId)) return;
  if (outcome !== 'ok') { toast(composerText(outcome === 'canceled' ? 'composer.attach.queueCanceled' : 'composer.attach.queueStopped'), 6000); scheduleRender(); return; }
  const pane = focusedPane();
  if (multiActive() || pane.terminal || paneSession(pane)?.id !== sessionId) { toast(composerText('composer.attach.queueMoved'), 6000); scheduleRender(); return; }
  // Block if confirmed attachments are missing after connected listing failure. Sending uses displayed IDs and would omit them.
  // Also block paths lacking confirmed IDs (normal Snapshot) when failed refresh leaves a stale list with no new attachments.
  const listed = new Set(pendingIdsOf(sessionId));
  const fresh = confirmed.length ? confirmed.every(attachmentId => listed.has(attachmentId)) : [...listed].some(attachmentId => !before.has(attachmentId));
  if (!fresh) { toast(composerText('composer.attach.queueUnlisted'), 6000); scheduleRender(); return; }
  void send();
}

/** Allow scheduling only during file uploads (attach), excluding tab snapshot and path preparation. */
function uploading(sessionId: string): boolean {
  const prep = preparing.get(sessionId);
  return Boolean(prep?.upload && !prep.failed && app.attachmentBusy.has(sessionId));
}

/** Per-chat preparation and failure chips. Clear on success and retain failures until retry or removal. */
interface Preparing {
  names: string[]; failed: boolean; retry?: () => void;
  /** Only file preparation (attach) controls scheduling and blocking after failure. */
  upload?: boolean;
  /** Retryable File objects in names order. Remove individually and retry remaining files. */
  files?: File[];
  /** Pending IDs before upload. Remove placeholders only as actual tiles appear. */
  before?: ReadonlySet<string>;
}
const preparing = new Map<string, Preparing>();

/** Remove and retry controls for failed chips and tiles. Retry requires reusable input. */
function prepButtons(pane: Pane, session: Session, prep: Preparing, fileName: string, index: number): HTMLButtonElement[] {
  if (!prep.failed) return [];
  const buttons: HTMLButtonElement[] = [];
  const label = fileName || composerText('composer.attach.failedUnnamed');
  // For multiple remaining files offer Retry all only on the first chip. Otherwise retry the sole chip.
  const retryAll = (prep.files?.length ?? 0) > 1;
  const retryRun = prep.files?.length ? () => { void attach('drop', prep.files!); } : prep.retry;
  if (retryRun && (!retryAll || index === 0)) {
    const retry = node('button', 'file-preview-retry', composerText(retryAll ? 'composer.attach.retryAll' : 'composer.attach.retry'));
    retry.type = 'button';
    retry.disabled = app.backendUnavailable;
    retry.addEventListener('click', () => {
      if (attachBlocked(pane)) { toast(composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000); return; }
      retryRun();
    });
    buttons.push(retry);
  }
  // Remove just this chip and clear preparation when empty.
  const dismiss = node('button', 'file-preview-retry', composerText('composer.attach.dismiss'));
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', composerText('composer.attach.dismissAria', { name: label }));
  dismiss.addEventListener('click', () => {
    const names = prep.names.filter((_, at) => at !== index);
    if (!names.length) preparing.delete(session.id);
    else preparing.set(session.id, { ...prep, names, files: prep.files?.filter((_, at) => at !== index) });
    scheduleRender();
  });
  buttons.push(dismiss);
  return buttons;
}

/** Uppercase extension or empty string. */
function fileType(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
}

function removalBlocked(pane: Pane, session: Session) {
  return !inputOpen() || app.backendUnavailable || Boolean(sessionBlock(pane)) || app.attachmentBusy.has(session.id) || app.sending.has(session.id)
    || app.stopping.has(session.id) || app.pending.has(session.id);
}

async function removeAttachment(session: Session, attachmentId: string) {
  const pane = focusedPane();
  if (paneSession(pane)?.id !== session.id || removalBlocked(pane, session)) return;
  setAttachmentBusy(session.id, true); scheduleRender();
  try { await window.lair.request({ kind: 'remove-attachment', sessionId: session.id, attachmentId }); }
  catch (reason) { toast(composerText('composer.attach.removeFailed', { reason: messageOf(reason) }), 6000); }
  finally { await refreshAllAndWait(); setAttachmentBusy(session.id, false); scheduleRender(); }
}

// Tab snapshot attachments and pre-send confirmation

/** First chip title line by source type, e.g. tab snapshot and URL. */
const SOURCE_TITLE = { tab: 'composer.chip.tabTitle', selection: 'composer.chip.selectionTitle', pick: 'composer.chip.pickTitle' } as const;

/** Read pending IDs only from the chat object already in the UI. */
function pendingIdsOf(sessionId: string): string[] {
  const pane = sessionPanes().find(item => paneSession(item)?.id === sessionId);
  return (pane ? paneSession(pane)?.pendingAttachments ?? [] : []).map(attachment => attachment.id);
}

/**
 * Attach text via lair:attach-text and record its source for selection and annotation chips. Propagate exceptions for caller notification.
 * Leave a generic attachment if renaming and multiple additions prevent identification.
 */
export async function attachTextWithSource(sessionId: string, name: string, text: string, source: ComposerSource, options: { held?: boolean } = {}): Promise<void> {
  // held means the caller manages preparation across a batch such as element annotations. Neither acquire nor release here.
  // Never release another operation's lock. If busy, notify without attaching.
  if (!options.held && app.attachmentBusy.has(sessionId)) throw new Error(composerText('composer.sources.rereadBusy'));
  if (!options.held) { setAttachmentBusy(sessionId, true); scheduleRender(); }
  try {
    const before = new Set(pendingIdsOf(sessionId));
    const value = await window.lair.attachText(sessionId, name, text);
    const added = (value?.session?.id === sessionId ? value.session.pendingAttachments ?? [] : []).filter(attachment => !before.has(attachment.id));
    const fresh = added.length === 1 ? added[0] : added.find(attachment => attachment.name === name);
    if (fresh) setSource(sessionId, fresh.id, source);
  } finally {
    await refreshAllAndWait();
    if (!options.held) { setAttachmentBusy(sessionId, false); scheduleRender(); }
  }
}

/** Attach body text from the @-selected tab. On failure notify and leave a retry/remove chip. */
async function attachTabCopy(tab: MentionTab): Promise<void> {
  if (multiActive()) { toast(composerText('composer.multi.attachOnlyFiles'), 4000); return; }
  const pane = focusedPane();
  const bridge = tabAttachBridge();
  const session = paneSession(pane);
  if (!bridge?.attachTab || !session || pane.terminal) return;
  if (attachBlocked(pane)) { toast(composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000); return; }
  const id = session.id;
  const label = tab.title || tab.host || tab.url;
  preparing.set(id, { names: [label], failed: false });
  setAttachmentBusy(id, true);
  scheduleRender();
  try {
    const result = await bridge.attachTab(id, tab.id, uiLanguage());
    preparing.delete(id);
    if (result.attachmentId) setSource(id, result.attachmentId, { tabId: tab.id, url: tab.url, title: tab.title, kind: 'tab' });
  } catch (reason) {
    preparing.set(id, { names: [label], failed: true, retry: () => { void attachTabCopy(tab); } });
    toast(composerText('composer.attach.tabFailed', { reason: messageOf(reason) }), 6000);
  } finally { await refreshAllAndWait(); setAttachmentBusy(id, false); scheduleRender(); }
}

/**
 * For @ terminal, change and memo selections capture chat ID and lock immediately before requesting data.
 * Attach by captured ID without rereading the pane after the read. Block Enter until unlocked.
 * Block multi-chat mode with the same message as adding a terminal. run reports failures and empty results via sink.notify.
 */
async function attachSource(run: (sink: SourceSink) => Promise<void>): Promise<void> {
  if (multiActive()) { toast(composerText('composer.plus.terminalMulti'), 4000); return; }
  const pane = focusedPane();
  if (pane.terminal) return;
  const blocked = () => toast(executionBlock() || sessionBlock(pane) || composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000);
  if (attachBlocked(pane)) { blocked(); return; }
  let session = paneSession(pane);
  if (!session && pane.showingNew) {
    rememberDraft(promptRaw(), pane);
    session = await createSessionFor(pane);
  }
  if (!session || attachBlocked(pane)) { if (session) blocked(); return; }
  const id = session.id;
  preparing.set(id, { names: [], failed: false });
  setAttachmentBusy(id, true);
  scheduleRender();
  const text = async (name: string, body: string) => {
    try { await window.lair.attachText(id, name, body); }
    catch (reason) { toast(composerText('composer.attach.addFailed', { reason: messageOf(reason) }), 6000); }
  };
  try {
    await run({
      text,
      fileName: attachFileName,
      terminal: async terminalId => { const file = terminalAttachment(terminalId); if (file) await text(file.name, file.text); },
      notify: message => toast(message, 4000),
    });
  } catch (reason) {
    toast(composerText('composer.attach.addFailed', { reason: messageOf(reason) }), 6000);
  } finally { preparing.delete(id); await refreshAllAndWait(); setAttachmentBusy(id, false); scheduleRender(); }
}

/** Synchronous table lookup for why the current page cannot refresh a snapshot. Empty if allowed. */
function rereadBlock(sessionId: string, attachmentId: string): string {
  const pane = focusedPane();
  const session = paneSession(pane);
  const source = sourceOf(sessionId, attachmentId);
  if (!source || source.kind !== 'tab' || !session || session.id !== sessionId || !tabAttachBridge()) return composerText('composer.sources.noTab');
  if (markOf(sessionId, attachmentId) === 'closed') return composerText('composer.sources.closedTab');
  if (attachSlotsOf(pane) <= 0) return composerText('composer.sources.rereadFull', { max: ATTACHMENTS_PER_REQUEST });
  if (removalBlocked(pane, session)) return composerText('composer.sources.rereadBusy');
  return '';
}

/** Attach the current snapshot first, then remove the old one. Preserve the original on failure. */
async function rereadTab(sessionId: string, attachmentId: string): Promise<boolean> {
  const block = rereadBlock(sessionId, attachmentId);
  if (block) { toast(block, 4000); return false; }
  const source = sourceOf(sessionId, attachmentId)!;
  const bridge = tabAttachBridge()!;
  const live = mentionTabs(sessionId).find(tab => tab.id === source.tabId);
  setAttachmentBusy(sessionId, true);
  scheduleRender();
  try {
    let fresh: string;
    try {
      const copied = (await bridge.attachTab!(sessionId, source.tabId, uiLanguage())).attachmentId;
      if (!copied) throw new Error(composerText('composer.sources.rereadNoCopy'));
      fresh = copied;
    } catch (reason) {
      toast(composerText('composer.sources.rereadFailed', { reason: messageOf(reason) }), 6000);
      return false;
    }
    setSource(sessionId, fresh, { tabId: source.tabId, url: live?.url ?? source.url, title: live?.title ?? source.title, kind: 'tab' });
    try {
      await window.lair.request({ kind: 'remove-attachment', sessionId, attachmentId });
      dropSource(sessionId, attachmentId);
    } catch (reason) {
      toast(composerText('composer.sources.rereadRemoveFailed', { reason: messageOf(reason) }), 6000);
    }
    return true;
  } finally { await refreshAllAndWait(); setAttachmentBusy(sessionId, false); scheduleRender(); }
}

/** One paused pre-send check per chat. Prune missing pending IDs while rendering the notice. */
interface SendHold { states: Record<string, Exclude<PreviewAttachCheckState, 'same'>>; ids: string[]; rereading: boolean }
const sendHolds = new Map<string, SendHold>();
/** Skip once for Send as is only with the confirmed pending IDs. Discard and recheck on list changes. */
const sendBypass = new Map<string, string[]>();
/** Chats awaiting confirmation to prevent overlapping sends. */
const sourceChecking = new Set<string>();
/** Last chat array used to prune closed chats from sources. Skip identical arrays. */
let prunedSessionList: readonly { id: string }[] | null = null;
/** Maximum rechecks when attachments keep changing after confirmation. */
const SOURCE_CHECK_ROUNDS = 3;

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Before sending, query the local tab bridge for every pending ID so an empty UI source table after reopening cannot bypass checks.
 * Pause once (true) for changed, closed or unknown tabs. Treat omitted IDs as ordinary attachments and restore missing UI entries from replies.
 * On query failure pause with known snapshots marked unknown. Send as is remains available.
 * Lock preparation against removal, refresh, new attachments and concurrent sends. Require unchanged target chat and pending IDs after confirmation.
 * On passage (false) the caller marks sending in the same tick.
 */
async function sourcesHold(session: Session): Promise<boolean> {
  if (sourceChecking.has(session.id)) return true;
  if (app.attachmentBusy.has(session.id) || app.sending.has(session.id)) { toast(composerText('composer.sources.rereadBusy'), 4000); return true; }
  const bypass = sendBypass.get(session.id);
  if (bypass) {
    sendBypass.delete(session.id);
    sendHolds.delete(session.id);
    if (sameIds(bypass, pendingIdsOf(session.id))) return false;
  }
  const bridge = tabAttachBridge();
  for (let round = 0; round < SOURCE_CHECK_ROUNDS; round++) {
    const ids = pendingIdsOf(session.id);
    if (!bridge?.attachCheck || !ids.length) { sendHolds.delete(session.id); return false; }
    sourceChecking.add(session.id);
    setAttachmentBusy(session.id, true);
    scheduleRender();
    try {
      let answer: PreviewAttachCheck | null = null;
      try { answer = await bridge.attachCheck(session.id, ids); } catch { answer = null; }
      // Continue with the original pane and chat even if focus changes during confirmation.
      if (!sameIds(ids, pendingIdsOf(session.id))) continue;
      const states: SendHold['states'] = {};
      for (const id of ids) {
        const entry = answer?.[id];
        if (entry && !sourceOf(session.id, id)) setSource(session.id, id, { tabId: entry.tabId, url: entry.url, title: entry.title, kind: 'tab' });
        // Treat all pending attachments as unknown on query failure. An empty source table after reopening cannot bypass failure.
        const state = answer ? entry?.state : 'unknown';
        if (state && state !== 'same') states[id] = state;
      }
      if (!Object.keys(states).length) { sendHolds.delete(session.id); return false; }
      sendHolds.set(session.id, { states, ids, rereading: false });
      return true;
    } finally { setAttachmentBusy(session.id, false); sourceChecking.delete(session.id); scheduleRender(); }
  }
  toast(composerText('composer.sources.sendChanged'), 4000);
  return true;
}

/** Refresh nonclosed snapshots sequentially from the paused notice. Stop at first failure and leave the rest untouched. */
async function rereadHeld(sessionId: string): Promise<void> {
  const hold = sendHolds.get(sessionId);
  if (!hold || hold.rereading) return;
  hold.rereading = true;
  scheduleRender();
  try {
    for (const id of Object.keys(hold.states)) {
      if (hold.states[id] === 'closed') continue;
      if (!await rereadTab(sessionId, id)) break;
    }
  } finally { hold.rereading = false; scheduleRender(); }
}

/** Above input show changed tabs, refresh unless all closed, and Send as is. */
function holdNote(session: Session, hold: SendHold): ComposerNote {
  const rereadable = Object.keys(hold.states).filter(id => hold.states[id] !== 'closed');
  const why = rereadable.length && !hold.rereading ? rereadBlock(session.id, rereadable[0]) : '';
  const base = composerText(rereadable.length ? 'composer.sources.holdChanged' : 'composer.sources.holdClosed');
  return {
    text: why ? `${base} ${why}` : base,
    ...(rereadable.length ? { action: { label: composerText(hold.rereading ? 'composer.sources.rereading' : 'composer.sources.reread'), title: composerText('composer.sources.rereadTitle'),
      ...(hold.rereading || why ? { disabled: hold.rereading ? composerText('composer.sources.rereading') : why } : {}), run: () => { void rereadHeld(session.id); } } } : {}),
    second: { label: composerText('composer.sources.sendAsIs'), run: () => {
      sendBypass.set(session.id, hold.ids);
      sendHolds.delete(session.id);
      void send().finally(() => { sendBypass.delete(session.id); scheduleRender(); });
    } },
  };
}

/** Show missing-folder rejection and exclusion action above input. Resubmit identical text with a new ID and omitMissingFolders. */
function folderHoldNote(session: Session, hold: FolderHold): ComposerNote {
  return { text: hold.message, action: { label: composerText('composer.folders.sendWithout'), run: () => {
    setFolderHold(null);
    setOmitMissingFolders(session.id, true);
    void send().finally(() => { setOmitMissingFolders(session.id, false); scheduleRender(); });
  } } };
}

/** Keep one request ID per chat across retries and discard on success. */
const takeOverIds = new Map<string, string>();

/**
 * Summary handoff above input uses the chat's execution slot to generate a summary.
 * Queue incoming sends meanwhile. Preserve input and attachments.
 */
async function summarizeHandoff(pane: Pane, session: Session) {
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  if (app.backendUnavailable || app.summarizing.has(session.id)) return;
  setSessionBusy('summarizing', session.id, true); scheduleRender();
  try {
    pane.follow = true;
    await window.lair.request({ kind: 'summarize-handoff', sessionId: session.id, requestId: crypto.randomUUID() });
  } catch (reason) { toast(composerText('composer.summary.failed', { reason: messageOf(reason) }), 7000); }
  finally { setSessionBusy('summarizing', session.id, false); await refreshAllAndWait(); scheduleRender(); }
}

/** Describe the summarizing engine and warn about earlier requests excluded from the next handoff. */
function handoffNote(plan: HandoffPlan): { text: string; title: string } {
  const by = ENGINE_LABELS[plan.by];
  return { text: composerText('composer.handoff.text', { to: ENGINE_LABELS[plan.to], omitted: plan.omitted, covered: plan.covered ?? 0 }),
    title: composerText(plan.source === 'thread' ? 'composer.handoff.titleThread' : 'composer.handoff.titleRecords', { by }) };
}

/** If disabled is supplied disable the button and use its reason as title, e.g. refreshing at attachment capacity. */
type NoteAction = { label: string; run: () => void; title?: string; disabled?: string };
/** Show hint as the field placeholder instead of a floating notice. */
type ComposerNote = { text: string; hint?: { placeholder: string; title?: string }; action?: NoteAction; second?: NoteAction; recorder?: RecorderNote; full?: boolean };
function composerNote(pane: Pane, session: Session | null): ComposerNote | null {
  // Recording, dictation and voice model downloads take precedence.
  const dictation = dictationNote();
  if (dictation) return dictation;
  if (app.backendUnavailable) return { text: composerText('composer.note.disconnected') };
  // Explain read-only, unverified access or reconnection and allow copying existing text.
  if (!inputOpen()) {
    const text = pane.showingNew ? newChatText(pane) : session ? drafts.get(session.id)?.text ?? '' : '';
    return { text: inputBlockReason(true), ...(text.trim() ? { action: { label: composerText('composer.note.copyText'), title: composerText('composer.note.copyTextTitle'),
      run: () => { void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2500), reason => toast(composerText('composer.note.copyFailed', { reason: messageOf(reason) }), 5000)); } } } : {}) };
  }
  // Show missing-folder notices only in the affected chat pane. Clear on chat change.
  if (app.folderHold && app.folderHold.sessionId !== session?.id) setFolderHold(null);
  // Float web search restrictions so the reason remains visible after typing.
  // In new panes float only web search restrictions because panes.ts folderBanner shows other reasons.
  const webBlock = webBlockReason();
  const webHint: ComposerNote | null = webBlock ? { text: webBlock } : null;
  if (pane.showingNew) return webHint ?? (newChatText(pane).length > DRAFT_MAX ? { text: draftTooLongMessage(newChatText(pane).length) } : null);
  if (!session) return null;
  const block = sessionBlock(pane);
  // Offer relocation when this chat's working folder blocks input. Show lock reasons whole: the next step comes last.
  if (block) {
    if (!(pane.relocatable && !executionBlock() && lockedFolder(pane, block))) return { text: block, full: true };
    // Worktree chats can resume directly in the original folder even after worktree cleanup.
    const recorded = session.worktreeId ? worktreeOf(session.worktreeId)?.sourceRoot : undefined;
    // A folder recorded by another system, as in a Windows backup opened on macOS, cannot be chosen here.
    const source = recorded?.startsWith('/') === app.snapshot?.workspace.path?.startsWith('/') ? recorded : undefined;
    return { text: block, full: true, action: { label: app.relocating ? composerText('composer.note.moving') : composerText('composer.note.move'), run: () => { void relocateSessionFolder(session.id); } },
      ...(source ? { second: { label: composerText('composer.note.moveBack'), title: composerText('composer.note.moveBackTitle', { source }), run: () => { void relocateSessionFolder(session.id, { sourceRoot: source }); } } } : {}) };
  }
  // Prune missing pending snapshots from paused checks. Hide the notice if none remain.
  const hold = sendHolds.get(session.id);
  if (hold) {
    const live = new Set((session.pendingAttachments ?? []).map(attachment => attachment.id));
    for (const id of Object.keys(hold.states)) if (!live.has(id)) delete hold.states[id];
    if (Object.keys(hold.states).length) return holdNote(session, hold);
    sendHolds.delete(session.id);
  }
  const draft = drafts.get(session.id);
  // Clear missing-folder rejection on text edits.
  if (app.folderHold) {
    if (draft?.text === app.folderHold.text) return folderHoldNote(session, app.folderHold);
    setFolderHold(null);
  }
  // Offer a choice for drafts changed on another device, like the file window banner.
  if (draft?.conflict) return { text: composerText('composer.draft.changed'), action: { label: composerText('composer.draft.useLatest'), title: composerText('composer.draft.useLatestTitle'), run: () => { drafts.takeLatest(session.id); syncComposer(); } },
    second: { label: composerText('composer.draft.keepMine'), title: composerText('composer.draft.keepMineTitle'), run: () => drafts.keepMine(session.id) } };
  if (draft?.tooLong) return { text: draftTooLongMessage(draft.text.length) };
  if (draft?.error) return { text: composerText('composer.draft.saveFailed', { reason: messageOf(draft.error) }), action: { label: composerText('composer.draft.retrySave'), run: () => { void drafts.flush(session.id).catch(reason => toast(composerText('composer.draft.saveFailedToast', { reason: messageOf(reason) }))); } } };
  if (app.stopping.has(session.id) || session.turns.some(turn => turn.status === 'stopping')) return { text: composerText('composer.note.stopping'), hint: { placeholder: composerText('composer.note.stoppingHint') } };
  const waiting = session.turns.find(turn => turn.status === 'waiting-approval');
  // Direct pending engine questions to the question card.
  if (waiting) {
    const asking = waiting.approvals?.some(item => item.status === 'pending' && item.kind === 'question');
    return { text: composerText(asking ? 'composer.note.asking' : 'composer.note.approving'), hint: { placeholder: composerText(asking ? 'composer.note.askingHint' : 'composer.note.approvingHint') } };
  }
  if (webHint) return webHint;
  if (app.pending.has(session.id) && !app.sending.has(session.id)) return { text: composerText('composer.note.pending') };
  const compaction = runningCompaction(session);
  if (compaction || turnCompacting(session.turns.at(-1))) {
    const text = composerText(compaction?.restart ? 'composer.note.compactRestart' : compaction?.kind === 'summary' ? 'composer.note.compactSummary' : 'composer.note.compactContext');
    return { text, hint: { placeholder: composerText(compaction?.kind === 'summary' || compaction?.restart ? 'composer.note.summarizingHint' : 'composer.note.compactingHint'), title: text } };
  }
  if (sessionRunning(session)) {
    const text = composerText('composer.note.running');
    return { text, hint: { placeholder: composerText('composer.note.runningHint'), title: text } };
  }
  // Warn and offer summarization when limits exclude earlier requests from the next handoff.
  if (pane.handoffPlan && !session.temporary) {
    const { text, title } = handoffNote(pane.handoffPlan);
    const busy = app.summarizing.has(session.id);
    return { text, action: { label: busy ? composerText('composer.note.summarizing') : composerText('composer.note.summarize'), title, run: () => { void summarizeHandoff(pane, session); } } };
  }
  // Offer import-summary.ts handoff when imported terminal history cannot reach the selected session.engine and account used by the model picker.
  return importSummaryNote(pane, session, { account: accountLabel, model: modelLabel });
}

/** panes.ts always renders a temporary chat notice per pane even before first send. Avoid promising no traces anywhere. */
// Look up translations at use time to avoid freezing text during module initialization.
// Remote windows specify that data resides in the host computer's memory.
export const temporaryLine = () => composerText(window.lair.remote.mode === 'remote' ? 'composer.temporary.lineRemote' : 'composer.temporary.line');
export const temporaryLineTitle = () => composerText('composer.temporary.title');

/** Terminal panes send to the terminal without attachments, stop or model selection. */
function renderTerminalComposer(pane: Pane) {
  const state = pane.terminal!;
  const on = terminalSettings().composer;
  const running = state.status === 'running';
  prompt.disabled = !on || !running || app.backendUnavailable;
  prompt.readOnly = !inputOpen();
  prompt.placeholder = !inputOpen() ? composerText('composer.terminal.noSend') : !on ? composerText('composer.terminal.typeDirect') : running ? composerText('composer.terminal.placeholder', { key: 'Enter' })
    : composerText('composer.terminal.waitOpen');
  const sendButton = el<HTMLButtonElement>('send-btn');
  sendButton.classList.remove('is-queued');
  sendButton.disabled = prompt.disabled || !inputOpen();
  sendButton.classList.toggle('hidden', !inputOpen());
  sendButton.title = composerText('composer.terminal.send', { key: 'Enter' });
  sendButton.setAttribute('aria-label', sendButton.title);
  el('stop-btn').classList.add('hidden');
  renderDictation();
  el<HTMLButtonElement>('attach-btn').disabled = true;
  el('attach-btn').title = composerText('composer.terminal.attachTitle');
  renderModelSummary();
  // Skip scanning pending observations when already empty because every terminal input rerenders.
  if (attRefs.list.firstChild) { forgetVisibleWithin(attRefs.list); attRefs.list.replaceChildren(); }
  previewCache = null;
  attRefs.list.classList.add('hidden');
  prompt.title = '';
  placeNote(pane, null);
}

/** Sync multi-mode (app.css hides model, approval and budget buttons) and shared attachment chips only on change. */
let composerWrapper: HTMLElement | null = null;
function setMultiMode(on: boolean) {
  if (composerWrapper && composerWrapper.classList.contains('multi-mode') !== on) composerWrapper.classList.toggle('multi-mode', on);
  if (!on && attRefs?.list.dataset.multiStage) { hideMultiChips(attRefs.list); previewCache = null; }
}

/** Multi-chat input targets all selected panes with shared chips above it. Omit stop, terminal output and pane notices. */
function renderMultiComposer(pane: Pane) {
  const state = multiComposerState();
  const open = inputOpen();
  setIf(prompt, 'disabled', app.backendUnavailable);
  setIf(prompt, 'readOnly', !open || state.sending);
  setIf(prompt, 'placeholder', composerText('composer.multi.placeholder', { count: state.count }));
  setIf(prompt, 'title', '');
  const sendButton = el<HTMLButtonElement>('send-btn');
  sendButton.classList.remove('is-queued');
  setIf(sendButton, 'disabled', !open || app.backendUnavailable || !state.canSend);
  setHidden(sendButton, !open);
  if (sendButton.hasAttribute('aria-disabled')) sendButton.removeAttribute('aria-disabled');
  const sendTitle = state.sending ? shellText('shell.sendBtn.sending') : shellText('shell.sendBtn.title');
  setIf(sendButton, 'title', sendTitle);
  if (sendButton.getAttribute('aria-label') !== sendTitle) sendButton.setAttribute('aria-label', sendTitle);
  setHidden(el('stop-btn'), true);
  renderDictation();
  const attachButton = el<HTMLButtonElement>('attach-btn');
  setIf(attachButton, 'disabled', attachBlocked(pane) || state.sending || state.staging);
  setIf(attachButton, 'title', shellText('shell.attachBtn.title'));
  // Render shared attachments as large tiles alongside pending ones. placeAttachments floats them at the pane bottom.
  if (!attRefs.list.dataset.multiStage && attRefs.list.childElementCount) closeContextMenuIn(attRefs.list, '.file-preview-item');
  resetClipPop();
  previewCache = null;
  placeNote(pane, null);
  renderMultiChips(attRefs.list);
}

/** Disable start screen examples when input is blocked or already contains text. */
function syncExamples(blocked: boolean) {
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#view-container .welcome-example'))) button.disabled = blocked;
}

/** Cache pending list inputs to avoid rebuilding per character. Reset when terminal panes clear it. */
let previewCache: { sessionId: string | null; prep: unknown; retry: unknown; key: string; base: string } | null = null;
/** Previous count in the horizontal attachment row. Scroll to the end for additions and new preparing or failed chips. */
let previewCount: { sessionId: string | null; count: number; prep: string } = { sessionId: null, count: 0, prep: '' };

/** Remember whether the last render contained text to detect empty/nonempty input transitions. */
let renderedHasText = false;

/** Focused pane ID just before locking or ''. Consume once and clear on unlock render. */
let focusBeforeLock = '';

/** Chat ID at lock or '' for new panes. Restore for initially empty IDs assigned on first send, but never after a nonempty ID changes. */
let focusBeforeLockSession = '';

/** Cancel focus restoration on any click while locked. */
const cancelFocusRestore = () => clearFocusRestore();

/** Clear saved focus and detach the pointer handler only when saved state exists. */
function clearFocusRestore() {
  if (!focusBeforeLock) return;
  focusBeforeLock = '';
  document.removeEventListener('pointerdown', cancelFocusRestore, true);
}

function basePlaceholderOf(pane: Pane, session: Session | null, open: boolean): string {
  return !open ? shellText('shell.promptInput.closed') : pane.showingNew || session ? shellText('shell.promptInput.placeholder') : pane.loadFailed ? shellText('shell.promptInput.loadFailed') : shellText('shell.promptInput.loading');
}

/** typing marks input-driven rendering. Skip the text-independent model summary. */
/** Limit small text chips excluding tiles. Collapse extras under a count and remember the expanded chat ID. */
const FOLD_AT = 4;
const foldedOpen = new Set<string>();

export function renderComposer(typing = false) {
  if (!prompt) return;
  // Restore the original draft when stale pane selection ends multi-chat mode.
  if (normalizeMultiPanes()) syncComposer();
  const pane = focusedPane();
  // Hide single-chat settings topics in multi-chat mode.
  if (topicsHost && !typing) syncSettingsTopicsBar(topicsHost, pane, pane.terminal || multiActive() ? null : paneSession(pane));
  // Apply the focused chat color via attribute only on change. Engine terminals inherit the linked chat color.
  setConvColorAttr(el('input-area'), pane.showingNew ? undefined : tagOfSession(pane.terminal ? pane.terminal.sessionId : pane.sessionId)?.color);
  const multi = multiActive();
  setMultiMode(multi);
  if (multi) { clearFocusRestore(); renderMultiComposer(pane); renderedHasText = Boolean(prompt.value.trim()); renderSetupLine(pane); hideHoldLine(); placeAttachments(pane); syncExamples(true); watcher.rendered?.(pane, null); return; }
  if (pane.terminal) { clearFocusRestore(); renderTerminalComposer(pane); renderedHasText = Boolean(prompt.value.trim()); renderSetupLine(pane); hideHoldLine(); placeAttachments(pane); syncExamples(true); watcher.rendered?.(pane, null); return; }
  const session = paneSession(pane);
  const running = sessionRunning(session);
  const sending = session ? app.sending.has(session.id) : app.creating;
  const retry = session ? app.pending.has(session.id) : false;
  // Skip unchanged classes and attributes during per-character rendering to avoid style invalidation.
  const locked = promptLocked(pane, session);
  // Locking blurs input. Remember focus immediately beforehand and restore on unlock unless the user moved it.
  if (locked && !focusBeforeLock && document.activeElement === prompt) {
    focusBeforeLock = pane.id || '';
    focusBeforeLockSession = session?.id || '';
    if (focusBeforeLock) document.addEventListener('pointerdown', cancelFocusRestore, true);
  }
  setIf(prompt, 'disabled', locked);
  if (!locked && focusBeforeLock) {
    const same = focusBeforeLock === pane.id && (!focusBeforeLockSession || focusBeforeLockSession === session?.id);
    clearFocusRestore();
    const active = document.activeElement;
    if (same && (!active || active === document.body)) prompt.focus({ preventScroll: true });
  }
  // Reevaluate each render. Keep input readable and copyable until full remote guest access is verified.
  const open = composerOpen(session);
  const stopOpen = inputOpen();
  setIf(prompt, 'readOnly', !open);
  // Write the final placeholder once below because note.hint may override the default. Resetting first would write twice per character.
  const basePlaceholder = basePlaceholderOf(pane, session, open);
  const hasText = Boolean(prompt.value.trim());
  renderedHasText = hasText;
  const sendButton = el<HTMLButtonElement>('send-btn');
  const canSendNew = pane.showingNew && hasText && !app.creating && !executionBlock();
  // Allow scheduling a send during upload.
  const queueable = Boolean(session) && uploading(session!.id);
  const canSendSession = Boolean(session) && !sessionBlock(pane) && (!app.attachmentBusy.has(session!.id) || queueable) && !sending
    && (retry || hasText || Boolean(session!.pendingAttachments?.length) || queueable);
  setIf(sendButton, 'disabled', !open || !(canSendNew || canSendSession) || (Boolean(webBlockReason())));
  setHidden(sendButton, !open);
  // While unready keep the button clickable to explain why and style via aria-disabled. Release immediately when ready.
  const held = Boolean(setupPending());
  // Apply disabled styling even when already blocked for another reason to avoid an active orange button.
  if (held) { if (sendButton.getAttribute('aria-disabled') !== 'true') sendButton.setAttribute('aria-disabled', 'true'); } else if (sendButton.hasAttribute('aria-disabled')) sendButton.removeAttribute('aria-disabled');
  if (!held) hideHoldLine();
  renderSetupLine(pane);
  syncExamples(hasText || prompt.disabled || !open);
  const queued = queueable && sendQueued(session!.id);
  sendButton.classList.toggle('is-queued', queued);
  const stopping = Boolean(session && (app.stopping.has(session.id) || session.turns.some(turn => turn.status === 'stopping')));
  const sendTitle = sending ? shellText('shell.sendBtn.sending') : queued ? composerText('composer.attach.queuedTitle')
    : queueable ? composerText('composer.attach.queueTitle') : retry ? shellText('shell.sendBtn.retry')
    : shellText(running && !stopping ? 'shell.sendBtn.running' : 'shell.sendBtn.title');
  setIf(sendButton, 'title', sendTitle);
  if (sendButton.getAttribute('aria-label') !== sendTitle) sendButton.setAttribute('aria-label', sendTitle);
  const stopButton = el<HTMLButtonElement>('stop-btn');
  // Show during sends including the first in a new chat. Add only a Set lookup.
  setHidden(stopButton, !running && !sendInFlight(pane, session));
  setIf(stopButton, 'disabled', stopping || app.backendUnavailable || !stopOpen);
  const stopTitle = stopping ? shellText('shell.stopBtn.stopping') : shellText('shell.stopBtn.titleKey', { label: shellText('shell.stopBtn.title') });
  setIf(stopButton, 'title', stopTitle);
  if (stopButton.getAttribute('aria-label') !== stopTitle) stopButton.setAttribute('aria-label', stopTitle);
  renderDictation();
  const attachButton = el<HTMLButtonElement>('attach-btn');
  setIf(attachButton, 'disabled', attachBlocked(pane));
  setIf(attachButton, 'title', app.creating ? shellText('shell.attachBtn.creating') : session && app.attachmentBusy.has(session.id) ? shellText('shell.attachBtn.busy') : shellText('shell.attachBtn.title'));
  // New chats select engine and model. Existing chats select within their engine.
  if (!typing) renderModelSummary();
  watcher.rendered?.(pane, session);
  // Pending attachments
  const list = attRefs.list;
  const pending = session?.pendingAttachments || [];
  // Removed video frames outside pending attachments. Keep the 0/6 chip even without pending siblings.
  const excluded = session?.excludedScenes || [];
  const entries = groupAttachments(pending, excluded);
  const prep = session ? preparing.get(session.id) : undefined;
  // Prune sources after removal or sending. Skip while attaching to preserve additions awaiting listing.
  if (session && session.pendingAttachments && !app.attachmentBusy.has(session.id)) pruneSources(session.id, pending.map(item => item.id));
  // Prune closed or deleted chat tables on list receipt instead of each tab event. Return immediately without tables.
  // Build one Set only when the array changes. Identical lists cost nothing on per-character renders.
  const knownSessions = app.snapshot?.sessions;
  if (knownSessions && knownSessions !== prunedSessionList) {
    prunedSessionList = knownSessions;
    const ids = new Set(knownSessions.map(item => item.id));
    pruneClosedSessions(id => ids.has(id));
    // Release retry Files held by deleted chats' failure tiles. attach() cleans up active uploads on completion.
    for (const id of preparing.keys()) if (!ids.has(id) && !app.attachmentBusy.has(id)) preparing.delete(id);
  }
  // Skip rebuilding for unchanged chat ID, pane, attachments, preparation, read status, restrictions and source markers.
  // IPC recreates chat objects so avoid identity comparisons. Resolve the pane's current chat on click.
  const baseKey = JSON.stringify([pane.id, pending, prep ? [prep.names, prep.failed, Boolean(prep.retry)] : null, pending.map(item => pane.documents?.[item.id]),
    app.backendUnavailable, app.restarting, session && (pending.length || excluded.length) ? removalBlocked(pane, session) : null, session ? pending.map(item => sourceKey(session.id, item.id)) : null,
    excluded.map(item => item.id)]);
  const listKey = baseKey + (session && foldedOpen.has(session.id) ? '+open' : '');
  const sessionId = session?.id ?? null;
  const sameBase = Boolean(previewCache && previewCache.sessionId === sessionId && previewCache.prep === prep && previewCache.retry === prep?.retry && previewCache.base === baseKey);
  const rebuild = !(sameBase && previewCache!.key === listKey);
  // For folding changes preserve the first FOLD_AT entries and rebuild only trailing entries, preparation tiles and toggle.
  const keepFirst = rebuild && sameBase && entries.length > FOLD_AT ? FOLD_AT : 0;
  // Before rebuilding close chip context menus and detach visibility observers from removed entries.
  if (rebuild) {
    closeContextMenuIn(list, '.file-preview-item');
    previewCache = { sessionId, prep, retry: prep?.retry, key: listKey, base: baseKey };
    const dropped = Array.from(list.children).slice(keepFirst);
    for (const el of dropped) { forgetVisibleWithin(el); el.remove(); }
  }
  setHidden(list, !entries.length && !prep);
  // Captured chat objects go stale on long-lived chips. Resolve the current matching ID in this pane on click.
  const currentSession = (): Session => { const now = paneSession(pane); return now && now.id === sessionId ? now : session!; };
  // Render video groups as one chip at the first frame's position. Handle ordinary attachments below.
  const blockedNow = (): boolean => { const now = focusedPane(); const current = paneSession(now); return !current || removalBlocked(now, current); };
  // Skip folded entries. Count only attachments because preparing and failed tiles always remain visible.
  const chipCount = entries.length;
  const shown = chipCount > FOLD_AT && !(session && foldedOpen.has(session.id)) ? FOLD_AT : chipCount;
  for (const entry of rebuild ? entries.slice(keepFirst, shown) : []) {
    if (entry.clip) {
      list.append(clipChip(entry.clip, { pane, sessionId: session!.id, blocked: blockedNow }));
      continue;
    }
    const attachment = entry.attachment;
    // Horizontal pill with icon, read dot, name and removal. Put description and status in the name button's title and aria-label.
    // Sourced chips (snapshots, selections, annotations) show tab badge, title and changed/closed flags. Context menus use data-attachment-id.
    const source = session ? sourceOf(session.id, attachment.id) : undefined;
    const sourceMark = session && source ? markOf(session.id, attachment.id) : undefined;
    const item = node('div', `file-preview-item${source ? ` is-source is-${source.kind}` : ''}`);
    item.dataset.attachmentId = attachment.id;
    const icon = node('span', 'file-preview-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = source ? iconSvg('globe', 13) : fileIcon(attachment.name, undefined, 13);
    const name = node('button', 'file-preview-name lair-file-preview-open', source?.kind === 'tab' ? source.title || attachment.name : attachment.name);
    name.type = 'button';
    const modeLabel = attachment.mode === 'copy' ? chatText('chat.attachment.copy') : chatText('chat.attachment.reference');
    // Document reading progress (page n/N), complete, partial, failed or low confidence. Include notes and missing ranges.
    const badge = docStateBadge(pane.documents?.[attachment.id]);
    // Type, size and original reference or copy. Omit unknown size (0).
    const meta = [modeLabel, fileType(attachment.name), formatSize(attachment.size), attachment.origin === 'ai' ? chatText('chat.attachment.ai') : ''].filter(Boolean).join(' · ');
    const stateText = badge ? [badge.textContent, badge.title].filter(Boolean).join(' - ') : '';
    // Source type and masked address plus a line explaining any flag.
    const sourceLine = source ? composerText(SOURCE_TITLE[source.kind], { url: redactUrls(source.url) || composerText('composer.chip.noUrl') }) : '';
    const markLine = sourceMark ? composerText(sourceMark === 'closed' ? 'composer.chip.closedTitle' : 'composer.chip.changedTitle') : '';
    name.title = [sourceLine, markLine, attachmentTitle(attachment), meta, stateText].filter(Boolean).join('\n');
    name.setAttribute('aria-label', [source?.kind === 'tab' ? source.title : '', attachment.name, sourceMark ? composerText(sourceMark === 'closed' ? 'composer.chip.closed' : 'composer.chip.changed') : '', meta, stateText].filter(Boolean).join(' · '));
    name.addEventListener('click', () => {
      const id = currentSession().id;
      void openPreview({ sessionId: id, attachmentId: attachment.id }, name, {
        sessionId: id, jumpKind: 'attachment',
        ...sourceBoth(language => chatText.in(language, attachment.mode === 'copy' ? 'chat.attachment.copy' : 'chat.attachment.reference')),
        sourceMode: attachment.mode,
        showFollowUp: attachment.mode === 'reference',
      });
    });
    const remove = node('button', 'remove-file');
    remove.innerHTML = iconSvg('x', 12);
    remove.type = 'button';
    remove.title = composerText('composer.attach.removeTitle');
    remove.setAttribute('aria-label', composerText('composer.attach.removeAria', { name: attachment.name }));
    remove.disabled = removalBlocked(pane, session!);
    remove.addEventListener('click', () => { void removeAttachment(currentSession(), attachment.id); });
    const markEl = sourceMark ? node('span', `file-preview-mark is-${sourceMark}`, composerText(sourceMark === 'closed' ? 'composer.chip.closed' : 'composer.chip.changed')) : null;
    const stateDot = badge && !badge.classList.contains('is-done') ? badge : null;
    if (stateDot) stateDot.setAttribute('aria-hidden', 'true');
    if (session) {
      // Use 84px attach-preview.ts tiles for photos, PDFs and documents regardless of folder. Reuse name and remove buttons and data-attachment-id for identical menus, removal and preview.
      composerTile(item, {
        target: { sessionId: session.id, attachmentId: attachment.id }, name: attachment.name, size: attachment.size, source: Boolean(source), live: attachment.mode === 'reference',
        iconHtml: source ? iconSvg('globe', 20) : fileBadgeIcon(attachment.name, undefined, 40), nameButton: name, remove, state: stateDot, mark: markEl,
      });
      list.append(item);
      continue;
    }
    // Other files (logs, code, snapshots) use small text chips. Fold combined tiles and chips above FOLD_AT with a remaining count toggle.
    item.append(icon);
    // Omit dots for is-done. Prefix names only for reading, partial, low confidence and failed states.
    if (stateDot) item.append(stateDot);
    item.append(name);
    if (markEl) item.append(markEl);
    item.append(remove);
    list.append(item);
  }
  // Preparing and failed files. Offer removal and, only for reusable inputs, retry on each failed chip.
  if (rebuild && session && prep) {
    // Web reports selected names and progress via attach-upload.ts. Desktop lacks progress. Both remove placeholders as actual tiles arrive.
    const known = prep.failed ? undefined : uploadItems(session.id);
    const names = known ? known.map(item => item.file.name) : prep.names.length ? prep.names : [''];
    // Sequential uploads list only confirmed files. Remove matching leading placeholders on arrival even before completion signals. Keep at 100% until then to avoid flicker.
    const before = prep.before;
    const added = before ? pending.reduce((count, item) => count + (before.has(item.id) ? 0 : 1), 0) : 0;
    for (const [index, fileName] of names.entries()) {
      if (index < added) continue;
      list.append(uploadTile(session.id, index, fileName, known?.[index], prep.failed, prepButtons(pane, session, prep, fileName, index)));
    }
  }
  if (rebuild && session) {
    // Maintain expansion history only on rebuild. Evict one oldest entry on expansion to cap at 50.
    if (chipCount <= FOLD_AT) foldedOpen.delete(session.id);
    list.classList.toggle('is-expanded', chipCount > FOLD_AT && foldedOpen.has(session.id));
    if (chipCount > FOLD_AT) {
      const sid = session.id;
      const open = foldedOpen.has(sid);
      const toggle = node('button', 'att-fold-toggle', open ? composerText('composer.attach.fold.less') : composerText('composer.attach.fold.more', { n: String(chipCount - FOLD_AT) }));
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.addEventListener('click', () => {
        if (foldedOpen.has(sid)) foldedOpen.delete(sid);
        else {
          foldedOpen.add(sid);
          if (foldedOpen.size > 50) foldedOpen.delete(foldedOpen.values().next().value!);
        }
        // Folding changes --att-zone-h. Preserve bottom alignment so expanded tiles cannot hide the last line.
        if (attHost) keepBottom(attHost, () => renderComposer());
        else renderComposer();
      });
      list.append(toggle);
    }
  }
  if (rebuild) {
    const grew = previewCount.sessionId === sessionId && pending.length > previewCount.count;
    // Scroll only for new or changed preparing or failed chips to prevent jumps during read progress rerenders.
    const prepKey = prep ? JSON.stringify([prep.names, prep.failed]) : '';
    const prepChanged = Boolean(prep) && (previewCount.sessionId !== sessionId || prepKey !== previewCount.prep);
    previewCount = { sessionId, count: pending.length, prep: prepKey };
    // .att-scroll inside the input row handles horizontal scrolling.
    // Scroll just enough to reveal the newest attachment even with trailing reference chips.
    if ((grew || prepChanged) && list.parentElement) {
      const lastItem = Array.from(list.querySelectorAll<HTMLElement>('.file-preview-item:not(.hidden)')).pop();
      if (lastItem) { revealInScroller(list.parentElement, lastItem); pinLastAttachment = true; }
    }
  }
  // Overlay video frame controls above the strip as its sibling within the attachment row. Reuse on equal keys.
  syncClipPop({ pane, session: session ?? null, zone: attRefs.zone, groups: entries.flatMap(entry => entry.clip ? [entry.clip] : []), blocked: blockedNow });
  // Show each notice once via placeholder, floating notice or toast for transient failure.
  const note = composerNote(pane, session);
  setIf(prompt, 'placeholder', note?.hint && open && basePlaceholder === shellText('shell.promptInput.placeholder') ? note.hint.placeholder : basePlaceholder);
  setIf(prompt, 'title', note?.hint?.title || '');
  placeNote(pane, note?.hint ? null : note ?? null);
  placeAttachments(pane);
}

/**
 * Keep a module reference to the sole #composer-attachments row so removal with a closed host cannot break lookup.
 * With chips, move directly under the focused host and set has-att-zone to preserve composer height. Restore inline without chips or host.
 * Touch the DOM only on host or chip presence changes.
 */
let attRefs: { zone: HTMLElement; scroller: HTMLElement; list: HTMLElement; more: HTMLElement } = null as never;
let attHost: HTMLElement | null = null;

function placeAttachments(pane: Pane) {
  if (!attRefs) return;
  const { zone, scroller } = attRefs;
  const hasChips = Boolean(scroller.querySelector(':scope > :not(.hidden)'));
  // The single new chat start screen replaces the pane, detaching pane.host. Keep attachments inline since there are no adjacent panes to resize.
  // Float tiles like chips at the pane bottom without resizing content. Increase only trailing reply padding for tiles (has-att-tiles).
  const hasTile = Boolean(scroller.querySelector('.lair-att-tile:not(.hidden)'));
  // During multi-chat sends float shared attachments even with terminal focus to preserve content height.
  const target = hasChips && (!pane.terminal || multiActive()) && pane.host?.isConnected ? pane.host : null;
  if (target === attHost && (!target || zone.parentElement === target)) {
    if (target && target.classList.contains('has-att-tiles') !== hasTile) keepBottom(target, () => target.classList.toggle('has-att-tiles', hasTile));
    return;
  }
  if (attHost) attHost.classList.remove('has-att-zone', 'has-att-tiles');
  attHost = target;
  if (!target) {
    const wrapper = document.querySelector<HTMLElement>('#input-area > .input-wrapper');
    if (wrapper && zone.parentElement !== wrapper.parentElement) wrapper.before(zone);
    return;
  }
  // Adding the class increases scroll height by .pane-note-slot and may obscure the last line. Check bottom alignment before applying and restore afterward.
  keepBottom(target, () => {
    if (zone.parentElement !== target) target.append(zone);
    target.classList.add('has-att-zone');
    target.classList.toggle('has-att-tiles', hasTile);
  });
}

/** Preserve bottom alignment while changing reply padding to keep the last line visible. */
function keepBottom(host: HTMLElement, change: () => void) {
  const chat = host.querySelector<HTMLElement>(':scope > .chat-container');
  const atBottom = Boolean(chat) && chat!.scrollHeight - chat!.scrollTop - chat!.clientHeight < 4;
  change();
  if (atBottom) chat!.scrollTop = chat!.scrollHeight;
}

/**
 * Move the single module-held floating notice to the focused .chat-container's final sticky .pane-note-slot.
 * Place below guidance on start or empty panes, detach for terminals and hide without a slot.
 */
let noteElement: HTMLElement | null = null;
function noteHost(): HTMLElement {
  if (!noteElement) {
    noteElement = node('div', 'lair-composer-note hidden');
    noteElement.setAttribute('role', 'status');
  }
  return noteElement;
}

function noteTarget(pane: Pane): { parent: HTMLElement; after: Element | null } | null {
  if (pane.terminal) return null;
  // Look for the initial single-pane start screen first because it has no host (host: null).
  if (pane.showingNew) {
    const welcome = app.panes.length === 1 && pane === app.panes[0] ? document.querySelector<HTMLElement>('#view-container > .welcome-screen') : null;
    if (welcome) {
      const banners = welcome.querySelectorAll(':scope > .lair-folder-banner');
      const last = banners[banners.length - 1];
      return { parent: welcome, after: last ?? welcome.querySelector('.welcome-text') };
    }
    const inner = pane.host?.querySelector<HTMLElement>('.pane-placeholder-inner');
    return inner ? { parent: inner, after: null } : null;
  }
  // Put the notice inside loading or error overlays while they obscure chat rows.
  const layer = paneWaitLayer(pane);
  if (layer) return { parent: layer, after: null };
  const slot = pane.host?.querySelector<HTMLElement>(':scope > .chat-container > .pane-note-slot');
  return slot ? { parent: slot, after: null } : null;
}

function placeNote(pane: Pane, note: ComposerNote | null) {
  const element = noteHost();
  // Within one recording phase update time and bars only to avoid recreating observers and bars on each input.
  const reuse = !!note?.recorder && element.classList.contains('is-recorder') && element.dataset.phase === (note.recorder.finishing ? 'finishing' : 'recording') && element.childElementCount > 0;
  if (!reuse) { element.replaceChildren(); if (!note?.recorder) releaseRecorderWave(element); }
  const target = note ? noteTarget(pane) : null;
  if (!note || !target) { element.classList.add('hidden'); element.remove(); releaseRecorderWave(element); return; }
  // Exclude dictation controls (cancel, waveform, elapsed time, finish) from status announcements because time changes frequently.
  element.classList.toggle('is-recorder', Boolean(note.recorder));
  element.classList.toggle('is-full', Boolean(note.full));
  if (note.recorder) {
    element.setAttribute('aria-live', 'off');
    if (reuse) paintRecorderBar(element, note.recorder); else buildRecorderBar(element, note.recorder);
  } else {
    element.removeAttribute('aria-live');
    delete element.dataset.phase;
    const text = node('span', '', note.text);
    text.title = note.text;
    element.append(text);
    for (const action of [note.action, note.second]) {
      if (!action) continue;
      const button = node('button', 'lair-note-action', action.label);
      button.type = 'button';
      if (action.title) button.title = action.title;
      if (action.disabled) { button.disabled = true; button.title = action.disabled; }
      button.addEventListener('click', action.run);
      element.append(button);
    }
  }
  element.classList.remove('hidden');
  element.classList.toggle('is-floating', target.parent.classList.contains('pane-note-slot'));
  const placed = element.parentElement === target.parent && (target.after ? element.previousElementSibling === target.after : !element.nextElementSibling);
  if (!placed) { if (target.after) target.after.after(element); else target.parent.append(element); }
}

/**
 * The 500ms recording clock updates only notice text.
 * Schedule one full render if the structure changed.
 */
export function refreshComposerNote(): void {
  if (!prompt) return;
  const pane = focusedPane();
  if (pane.terminal || multiActive()) return;
  const session = paneSession(pane);
  const open = composerOpen(session);
  const basePlaceholder = basePlaceholderOf(pane, session, open);
  const note = composerNote(pane, session);
  setIf(prompt, 'placeholder', note?.hint && open && basePlaceholder === shellText('shell.promptInput.placeholder') ? note.hint.placeholder : basePlaceholder);
  setIf(prompt, 'title', note?.hint?.title || '');
  const floating = note?.hint ? null : note ?? null;
  const shown = Boolean(noteElement && noteElement.isConnected && !noteElement.classList.contains('hidden'));
  if (!floating) { if (shown) scheduleRender(); return; }
  const target = noteTarget(pane);
  if (!target) { if (shown) scheduleRender(); return; }
  if (!noteElement || !shown || noteElement.parentElement !== target.parent) { scheduleRender(); return; }
  // Update only time and bars within a phase. Schedule one full render on recording/transcription phase or type changes.
  if (floating.recorder || noteElement.classList.contains('is-recorder')) {
    if (floating.recorder && noteElement.classList.contains('is-recorder') && noteElement.dataset.phase === (floating.recorder.finishing ? 'finishing' : 'recording')) paintRecorderBar(noteElement, floating.recorder);
    else scheduleRender();
    return;
  }
  const actions = [floating.action, floating.second].filter((action): action is NoteAction => Boolean(action));
  const buttons = noteElement.querySelectorAll<HTMLElement>(':scope > button.lair-note-action');
  const text = noteElement.firstElementChild as HTMLElement | null;
  let same = Boolean(text) && text!.tagName === 'SPAN' && buttons.length === actions.length && noteElement.children.length === actions.length + 1;
  if (same) buttons.forEach((button, index) => { if (button.textContent !== actions[index].label) same = false; });
  if (!same || !text) { scheduleRender(); return; }
  if (text.textContent !== floating.text) text.textContent = floating.text;
  if (text.title !== floating.text) text.title = floating.text;
}

function historyPrompts(): string[] {
  const session = paneSession(focusedPane());
  return session ? session.turns.map(turn => asyncReplyDisplay(turn.prompt)).filter(Boolean).reverse() : [];
}

export function focusComposer() { if (prompt && !prompt.disabled) prompt.focus(); }

export function focusComposerEnd() {
  if (!prompt || prompt.disabled) return;
  prompt.focus();
  prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  prompt.scrollTop = prompt.scrollHeight;
}

/**
 * For nonempty input first Esc shows a hint. A second Esc clears text only while the hint remains visible.
 * Lair uses two seconds because Claude Code publishes no timeout.
 * Panes share one input and state. Remember the first focused pane and treat Esc elsewhere as a new first press without clearing.
 * Disarm on second Esc, two-second timeout, input, blur or rewiring wireComposer.
 * Absolute positioning keeps the hint outside document flow so visibility never resizes input.
 */
const ESC_CLEAR_MS = 2000;
let escHint: HTMLElement | null = null;
let escTimer = 0;
let escPane: Pane | null = null;
// Abort signal for detaching blur listeners when rewiring wireComposer.
let escAbort: AbortController | null = null;

function disarmEscClear(): void {
  if (escTimer) { clearTimeout(escTimer); escTimer = 0; }
  escPane = null;
  if (escHint) escHint.hidden = true;
}

/**
 * Return true when handled so callers preventDefault and stop. Ignore composition, repeats, events outside input and empty fields.
 * Caller supplies otherEscape for higher-priority voice, pending voice auto-send or read-aloud exits to avoid imports.
 * Call only for nonempty clear candidates before hinting or clearing. If handled, return true without arming.
 */
export function composerEscape(event: KeyboardEvent, otherEscape?: () => boolean): boolean {
  if (!prompt || event.target !== prompt || prompt.disabled || prompt.readOnly) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (!prompt.value.trim()) { disarmEscClear(); return false; }
  if (otherEscape && otherEscape()) { disarmEscClear(); return true; }
  if (event.repeat) return true;
  const pane = focusedPane();
  if (escTimer && escPane === pane) {
    disarmEscClear();
    // Select all and delete via execCommand for Cmd/Ctrl+Z support. Preserve text on failure to prevent irreversible deletion.
    prompt.select();
    document.execCommand('delete');
    return true;
  }
  // First Esc or another pane starts a new wait for that pane.
  if (escTimer) { clearTimeout(escTimer); escTimer = 0; }
  escPane = pane;
  if (escHint) {
    escHint.textContent = composerText('composer.escClear.hint');
    escHint.hidden = false;
  }
  escTimer = window.setTimeout(disarmEscClear, ESC_CLEAR_MS);
  return true;
}

/** Maximum quoted lines per insertion. Beyond this include only path and line range. */
const QUOTE_MAX_LINES = 200;

/**
 * Compute a working-folder-relative path (absolute outside), path:start-end and fenced text with trailing newline for up to 200 lines, otherwise null.
 * Shared by Cmd+L quotes and change review comments.
 */
export function quoteParts(abs: string, quote: { from: number; to: number; text: string }, base: string): { path: string; head: string; fenced: string | null; lines: number } {
  const folder = base.replace(/[\\/]+$/, '');
  const inside = folder && (abs.startsWith(`${folder}/`) || abs.startsWith(`${folder}\\`));
  const path = inside ? abs.slice(folder.length + 1).split('\\').join('/') : abs;
  const head = `${path}:${quote.from}${quote.to > quote.from ? `-${quote.to}` : ''}`;
  const lines = quote.to - quote.from + 1;
  if (lines > QUOTE_MAX_LINES) return { path, head, fenced: null, lines };
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  const language = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  // Use a longer fence to accommodate embedded triple backticks.
  const longest = Math.max(0, ...(quote.text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return { path, head, fenced: `${fence}${language}\n${quote.text}\n${fence}\n`, lines };
}

export interface ReviewTarget {
  ok: boolean;
  /** Destination chat title */
  title: string;
  /** Reason when unsuccessful */
  reason: string;
  /** Capture the target pane and chat on click. New panes have empty sessionId. */
  paneId: string;
  sessionId: string;
}

/** Target the focused chat for review comments. Return ok=false for terminals, projects outside its working folder or unavailable input. */
export function reviewTarget(projectFolder: string): ReviewTarget {
  const pane = focusedPane();
  const session = paneSession(pane);
  const base: ReviewTarget = { ok: false, title: session?.title || (pane.terminal ? composerText('composer.review.terminal') : composerText('composer.review.newChat')), reason: '', paneId: pane.id, sessionId: session?.id ?? '' };
  if (pane.terminal) return { ...base, reason: composerText('composer.review.paneTerminal') };
  const norm = (path: string) => path.replace(/[\\/]+$/, '').split('\\').join('/');
  const root = norm(paneFolder(pane));
  const folder = norm(projectFolder);
  if (!root || !(folder === root || folder.startsWith(`${root}/`))) return { ...base, reason: composerText('composer.review.outside') };
  if (!prompt || prompt.disabled) return { ...base, reason: composerText('composer.block.inputUnavailable') };
  if (!inputOpen()) return { ...base, reason: inputBlockReason(true) };
  return { ...base, ok: true };
}

/**
 * Populate without sending, appending after a blank line if text exists. Briefly wait for a newly opened chat's draft
 * when inserting a conflict resolution request.
 */
export async function fillComposer(sessionId: string, text: string): Promise<boolean> {
  // Exit multi-chat mode and restore this draft before editing it directly. Preserve multiText.
  if (focusedPane().sessionId === sessionId && clearMultiPanes()) syncComposer();
  for (let tries = 0; tries < 20; tries++) {
    const draft = drafts.get(sessionId);
    if (draft) {
      drafts.edit(sessionId, draft.text.trim() ? `${draft.text.replace(/\s+$/, '')}\n\n${text}` : text);
      if (!multiActive() && focusedPane().sessionId === sessionId) {
        syncComposer();
        focusComposer();
      }
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Append and focus unless the target changed. Use insertText for undo and input events.
 * Return true only after verifying actual insertion at the end.
 */
export function appendToComposer(text: string, target: ReviewTarget): boolean {
  const pane = focusedPane();
  if (!prompt || prompt.disabled || pane.terminal || !inputOpen() || pane.id !== target.paneId || (paneSession(pane)?.id ?? '') !== target.sessionId) return false;
  const before = prompt.value;
  const gap = !before ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const inserted = `${gap}${text}`;
  prompt.focus();
  prompt.setSelectionRange(before.length, before.length);
  if (!document.execCommand('insertText', false, inserted)) {
    prompt.value = before + inserted;
    prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return prompt.value === before + inserted;
}

/**
 * Insert selected editor lines at the focused chat cursor. Start with path:start-end
 * then fence the selection. Use relative paths inside the working folder and absolute outside. Dispatch input for undo.
 */
export function quoteToComposer(abs: string, quote: { from: number; to: number; text: string }): boolean {
  const pane = focusedPane();
  if (pane.terminal) { toast(composerText('composer.quote.terminal'), 3500); return false; }
  if (!prompt || prompt.disabled) { toast(composerText('composer.block.inputUnavailable'), 3000); return false; }
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return false; }
  const parts = quoteParts(abs, quote, paneFolder(pane));
  const block = `${parts.head}\n${parts.fenced ?? ''}`;
  if (parts.fenced === null) toast(composerText('composer.quote.long', { lines: parts.lines, max: QUOTE_MAX_LINES }), 4000);
  const start = prompt.selectionStart;
  const end = prompt.selectionEnd;
  const before = prompt.value.slice(0, start);
  const inserted = `${before && !before.endsWith('\n') ? '\n' : ''}${block}`;
  prompt.focus();
  prompt.setSelectionRange(start, end);
  // Preserve typing events and undo. On failure edit directly and dispatch input as for dictation.
  if (!document.execCommand('insertText', false, inserted)) {
    prompt.value = before + inserted + prompt.value.slice(end);
    prompt.setSelectionRange(before.length + inserted.length, before.length + inserted.length);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}

/** Attach a working folder file by reference. Create a chat first for new panes. */
/** A supplied root identifies a folder chosen in another folder view. The execution service validates it. */
export async function attachWorkspacePath(pane: Pane, path: string, root?: string): Promise<boolean> {
  if (multiActive()) { toast(composerText('composer.multi.attachOnlyFiles'), 4000); return false; }
  if (attachBlocked(pane)) {
    toast(executionBlock() || sessionBlock(pane) || composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000);
    return false;
  }
  let session = paneSession(pane);
  if (!session && pane.showingNew) session = await createSessionFor(pane);
  if (!session || attachBlocked(pane)) return false;
  const id = session.id;
  const names = [basename(path)];
  preparing.set(id, { names, failed: false });
  setAttachmentBusy(id, true);
  scheduleRender();
  try {
    const value = root ? await window.lair.attachFolderFiles(id, root, [path]) : await window.lair.attachWorkspaceFiles(id, [path]);
    if (!value) throw new Error(composerText('composer.attach.outside'));
    preparing.delete(id);
    await refreshAllAndWait();
    return true;
  } catch (reason) {
    // Retry with the same path.
    preparing.set(id, { names, failed: true, retry: () => { void attachWorkspacePath(pane, path, root); } });
    toast(composerText('composer.attach.addFailed', { reason: messageOf(reason) }), 6000);
    return false;
  } finally {
    setAttachmentBusy(id, false);
    scheduleRender();
  }
}

/**
 * On full access restoration fetch the latest host revision for each unsaved draft. Show the existing conflict banner for intervening device edits,
 * otherwise retry saving against that revision. Suspend saves pending verification and preserve text under suspension if verification fails.
 */
const rechecking = new Set<string>();
async function recheckDraft(id: string) {
  if (rechecking.has(id)) return;
  rechecking.add(id);
  try {
    const value = await window.lair.request({ kind: 'snapshot', sessionId: id });
    if (!inputOpen()) return;
    if (value.session?.id !== id) { releaseDraftRecheck(id); return; }
    releaseDraftRecheck(id);
    drafts.receive(id, value.draft || { text: '', revision: 0 });
    if (drafts.dirty(id) && !drafts.get(id)?.conflict) await drafts.flush(id);
  } catch { /* Keep suspension on failure. Recheck on save retry or another permission change. */ }
  finally { rechecking.delete(id); syncComposer(); }
}

// Remember last reported input availability to refresh only on transitions.
let lastInputOpen = true;

function recheckDrafts() {
  for (const id of unsavedDraftIds()) { holdDraftForRecheck(id); void recheckDraft(id); }
}

/**
 * Keep the latest attachment visible until manual scrolling, even if +n narrows the area or rerendering changes pill width.
 * wireAttachmentsMore restores visibility. Track a flag because state changes recreate pills.
 */
let pinLastAttachment = false;

/**
 * Scroll horizontally just enough within this region only. Leave visible items alone.
 * Align oversized items only at the right removal edge. Alternating edges causes endless oscillation on scroll events.
 */
function revealInScroller(scroller: HTMLElement, item: HTMLElement) {
  const box = scroller.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  const delta = rect.right > box.right + 1 || rect.width > box.width ? rect.right - box.right : rect.left < box.left - 1 ? rect.left - box.left : 0;
  if (Math.abs(delta) > 1) scroller.scrollLeft += delta;
}

/** Count clipped and offscreen attachments and references in +n. Hide without overflow. Click reveals the first hidden item. */
function wireAttachmentsMore() {
  const { scroller, more } = attRefs;
  // Read only. Count each item once even if clipped on both sides and prioritize right overflow.
  const clipped = () => {
    const box = scroller.getBoundingClientRect();
    const items = Array.from(scroller.querySelectorAll<HTMLElement>('.file-preview-item, .lair-chat-ref-item')).filter(item => item.offsetWidth > 0);
    const right: HTMLElement[] = [];
    const left: HTMLElement[] = [];
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      if (rect.right > box.right + 1) right.push(item);
      else if (rect.left < box.left - 1) left.push(item);
    }
    return { right, left, box };
  };
  let frame = 0;
  const update = () => {
    frame = 0;
    // Batch reads before writes. Add back visible +n width and gap when testing overflow.
    const { right, left } = clipped();
    const count = right.length + left.length;
    const gap = more.hidden ? 0 : parseFloat(getComputedStyle(more.parentElement ?? more).columnGap) || 6;
    const room = scroller.clientWidth + (more.hidden ? 0 : more.offsetWidth + gap);
    const overflow = scroller.scrollWidth > room + 1;
    more.hidden = !overflow;
    more.style.visibility = count ? '' : 'hidden';
    // Reveal pinned attachments again on resize or scroll. Measure once more only while pinned since pills can grow about 11px after attachment.
    const pinned = pinLastAttachment ? scroller.querySelector<HTMLElement>('.att-fold-toggle') ?? Array.from(scroller.querySelectorAll<HTMLElement>('#file-preview .file-preview-item:not(.hidden)')).pop() : undefined;
    if (pinned) revealInScroller(scroller, pinned); else pinLastAttachment = false;
    const text = `+${count}`;
    if (more.textContent === text) return;
    more.textContent = text;
    more.setAttribute('aria-label', composerText('composer.attach.more', { count }));
  };
  // Defer resize changes to the next frame to avoid ResizeObserver loops.
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  const observer = new ResizeObserver(schedule);
  observer.observe(scroller);
  for (const child of Array.from(scroller.children)) observer.observe(child);
  scroller.addEventListener('scroll', schedule, { passive: true });
  // Release on manual scroll.
  const release = () => { pinLastAttachment = false; };
  scroller.addEventListener('wheel', release, { passive: true });
  scroller.addEventListener('pointerdown', release);
  more.addEventListener('click', () => {
    release();
    // Align hidden items to the region's left edge. Avoid scrollIntoView because it can scroll ancestors.
    const { right, left, box } = clipped();
    const target = right[0] ?? left[left.length - 1];
    if (!target) return;
    const rect = target.getBoundingClientRect();
    let delta = rect.left - box.left;
    // For oversized items already left-aligned advance one viewport up to the end.
    if (right[0] === target && delta <= 1) delta = Math.min(rect.right - box.right, box.width);
    scroller.scrollLeft += delta;
  });
}

/** Unregister chip context menus before rewiring wireComposer. */
let unwireChipMenu: (() => void) | null = null;
let unwireBudgetChip: (() => void) | null = null;
let unwireMulti: (() => void) | null = null;
let unwireImportCard: (() => void) | null = null;

/**
 * The resume card in import-card.ts fills empty input and uses normal send checks for locks and duplicates.
 * Append without sending ('filled') if text exists. Focus the card's pane first.
 */
async function sendImportCard(pane: Pane, sessionId: string, text: string): Promise<'sent' | 'filled' | 'blocked'> {
  const session = paneSession(pane);
  if (!session || session.id !== sessionId || pane.terminal) return 'blocked';
  if (!composerOpen(session)) { toast(inputBlockReason(true) || composerText('composer.block.inputUnavailable'), 4000); return 'blocked'; }
  if (app.sending.has(sessionId) || app.pending.has(sessionId)) { toast(migrateText('migrate.import.card.busy'), 3000); return 'blocked'; }
  if (focusedPane() !== pane) focusPane(pane);
  // Wait for drafts up to the fillComposer limit before checking text to prevent auto-sending over a late draft.
  for (let tries = 0; tries < 20 && !drafts.get(sessionId); tries++) await new Promise(resolve => setTimeout(resolve, 100));
  if (!drafts.get(sessionId)) return 'blocked';
  if ((drafts.get(sessionId)?.text ?? '').trim()) { await fillComposer(sessionId, text); return 'filled'; }
  if (!await fillComposer(sessionId, text)) return 'blocked';
  // send() uses current focus. Skip submission after pane or chat changes during the wait, leaving inserted text.
  if (focusedPane() !== pane || paneSession(pane)?.id !== sessionId) return 'blocked';
  await send();
  return 'sent';
}

/** Settings topics slot above input (settings-topics.ts) */
let topicsHost: HTMLElement | null = null;

/** Button clicks and open-add-menu share the file, image paste, terminal output submenu and chat/tab reference menu. Ignore disabled buttons. */
export function openAddMenu() {
  const button = el<HTMLButtonElement>('attach-btn');
  if (!button || button.disabled || button.hidden || button.classList.contains('hidden')) return;
  const items: MenuItem[] = [
    { label: composerText('composer.plus.file'), icon: 'paperclip', run: () => { void attach('choose'); } },
    { label: composerText('composer.plus.paste'), icon: 'clipboard-text', shortcut: MAC_KEYS ? '⌘V' : 'Ctrl+V', run: () => { void attach('paste'); } },
  ];
  const terminalItem = terminalOutputMenuItem(composerText('composer.plus.terminal'), multiActive() ? composerText('composer.plus.terminalMulti') : undefined);
  const reference: MenuItem = { label: composerText('composer.plus.mention'), icon: 'chat-circle', shortcut: '@', run: () => {
    // Insert @ like typing so wireMention opens on input. Prefix a space when touching preceding text.
    prompt.focus();
    const at = prompt.selectionStart;
    const before = prompt.value[at - 1];
    const text = at > 0 && !/\s/.test(before) ? ' @' : '@';
    if (!document.execCommand('insertText', false, text)) {
      prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, 'end');
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
    }
  } };
  openContextMenu([items, [terminalItem], [reference]], button, { label: composerText('composer.plus.menu') });
}

let removeUploadChange = (): void => undefined;
/** Called by app.ts beforeunload. */
export function unwireComposer() { removeUploadChange(); }

export function wireComposer() {
  setDictationTick(refreshComposerNote);
  setSettingsTopicSend(sendStartTopic);
  setCancelDraftSync(id => { void recheckDraft(id); });
  prompt = el<HTMLTextAreaElement>('prompt-input');
  const wrapper = prompt.closest<HTMLElement>('.input-wrapper');
  composerWrapper = wrapper;
  // Pass helpers to multi-send.ts to avoid importing composer.ts there. Disconnect previous wiring first.
  unwireMulti?.();
  unwireMulti = wireMultiSend({ composerOpen, holdSendForSetup, compactCommand, syncComposer });
  // Pass field actions to import-card.ts for the same reason. Disconnect prior wiring including context menus first.
  unwireImportCard?.();
  unwireImportCard = wireImportCard({
    fill: (pane, sessionId, text) => { if (focusedPane() !== pane) focusPane(pane); return fillComposer(sessionId, text); },
    organize: sendImportCard,
  });
  // Create the chat reference row after attachment pills in #composer-attachments at runtime, leaving desktop and web HTML unchanged.
  const chipBar = node('div', 'lair-chat-ref-bar hidden');
  chipBar.setAttribute('role', 'group');
  chipBar.setAttribute('aria-label', composerText('composer.chatRef.barAria'));
  const attList = el('file-preview');
  attRefs = { zone: el('composer-attachments'), scroller: attList.parentElement as HTMLElement, list: attList, more: el('composer-more') };
  attList.after(chipBar);
  wireAttachmentsMore();
  // Create both setup lines above input before any attachment row, then position during rendering. Leave desktop and web HTML unchanged.
  setupLine = node('div', 'lair-setup-line hidden');
  setupLine.setAttribute('role', 'status');
  holdLine = node('div', 'lair-setup-hold');
  holdLine.setAttribute('role', 'alert');
  holdLine.hidden = true;
  if (wrapper) (wrapper.previousElementSibling?.id === 'composer-attachments' ? wrapper.previousElementSibling : wrapper).before(setupLine, holdLine); else chipBar.after(setupLine, holdLine);
  // Upper-left settings topics slot only for AI setup chats. Remove the previous slot on rewiring.
  topicsHost?.remove();
  topicsHost = mountSettingsTopicsBar();
  setupLine.before(topicsHost);
  field = new ChatRefField(prompt, { chipsHost: chipBar, onChipsChanged: () => placeAttachments(focusedPane()), onReleased: () => toast(composerText('composer.chatRef.released'), 3000) });
  // Top edge resize handle. Detach previous handle on rewiring.
  wireComposerResize(prompt, forceResize);
  if (wrapper) {
    // Refit layout and height for panel, split or window resizing. Button visibility and model names also affect width.
    // Fitting changes height. Defer until next paint to avoid ResizeObserver loops.
    // During #workspace margin-left sidebar transitions fit immediately on first notification and once after 120ms of quiet for subsequent frames.
    // Fit immediately on transitionend or cancellation, otherwise next frame outside transitions. Ignore zero width behind settings.
    let frame = 0;
    let quiet = 0;
    let deferred = false;
    let childChanged = false;
    let transitioning = false;
    const run = () => {
      frame = 0;
      const force = childChanged;
      childChanged = false;
      if (fitComposer(wrapper, force)) forceResize();
    };
    const observer = new ResizeObserver(entries => {
      // Skip only a zero-width composer row behind settings. Hidden buttons reaching zero width still require child layout checks.
      if (entries.some(entry => entry.target === wrapper && entry.contentRect.width < 0.5)) return;
      if (entries.some(entry => entry.target !== wrapper)) childChanged = true;
      if (!transitioning) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(run);
        return;
      }
      if (quiet) {
        clearTimeout(quiet);
        deferred = true;
        quiet = window.setTimeout(settle, 120);
        return;
      }
      quiet = window.setTimeout(settle, 120);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(run);
    });
    function settle() {
      quiet = 0;
      if (!deferred) return;
      deferred = false;
      cancelAnimationFrame(frame);
      run();
    }
    const workspace = document.getElementById('workspace');
    const marginTransition = (event: Event) => event.target === workspace && (event as TransitionEvent).propertyName === 'margin-left';
    const begin = (event: Event) => { if (marginTransition(event)) transitioning = true; };
    const finish = (event: Event) => {
      if (!marginTransition(event)) return;
      transitioning = false;
      clearTimeout(quiet);
      quiet = 0;
      deferred = false;
      cancelAnimationFrame(frame);
      frame = 0;
      childChanged = false;
      fitComposer(wrapper, true);
      forceResize();
    };
    if (workspace) {
      workspace.addEventListener('transitionrun', begin);
      workspace.addEventListener('transitionstart', begin);
      workspace.addEventListener('transitionend', finish);
      workspace.addEventListener('transitioncancel', finish);
    }
    observer.observe(wrapper);
    for (const child of Array.from(wrapper.children)) if (child !== prompt && child instanceof HTMLElement) observer.observe(child);
  }
  // Rerender on remote guest permission changes. On full access check latest host draft revisions before normal conflict-aware saves.
  wireViewOnly();
  onDraftRecheckRetry(id => { if (inputOpen()) void recheckDraft(id); });
  lastInputOpen = inputOpen();
  onInputOpenChange(open => {
    const changed = open !== lastInputOpen;
    lastInputOpen = open;
    // Suspend in the same tick input opens so typing or retries before lookup completion cannot save stale revisions.
    if (open) recheckDrafts();
    // Input availability affects host snapshot scope including temporary chats. Refresh all panes while connected after suspending drafts.
    // Skip reason-only changes and closures caused by disconnection.
    if (changed && remoteGuestWindow() && guestConnected()) refreshAll();
    scheduleRender();
  });
  // Report unsaved text when requested by app-controlled exits such as web logout.
  window.addEventListener('lair-collect-unsaved', event => {
    const add = (event as CustomEvent<{ add?: (text: string) => void }>).detail?.add;
    if (!add) return;
    for (const text of unsavedTexts()) add(text);
    // Unresolved review comments and unconfirmed comment field text
    for (const text of warningTexts()) add(text);
  });
  // Save committed composition like typed input, once after composition because ranges remain provisional until then.
  prompt.addEventListener('compositionend', () => {
    // Multi-chat mode checks only inputOpen. sendMulti checks per-chat restrictions for each target.
    if (multiActive() ? !inputOpen() : !composerOpen(paneSession(focusedPane()))) return;
    rememberDraft(promptRaw());
  });
  // Small gray Esc hint above input. Clear previous line and timer and detach blur listener before rewiring.
  escAbort?.abort();
  escAbort = new AbortController();
  disarmEscClear();
  escHint?.remove();
  escHint = node('div', 'lair-esc-hint');
  escHint.setAttribute('role', 'status');
  escHint.hidden = true;
  if (wrapper) wrapper.before(escHint); else chipBar.after(escHint);
  prompt.addEventListener('blur', disarmEscClear, { signal: escAbort.signal });
  prompt.addEventListener('input', () => {
    disarmEscClear();
    // Hide the blocked setup send notice on edits.
    hideHoldLine();
    // While closed reject all changes regardless of source and restore the saved draft.
    if (multiActive() ? !inputOpen() : !composerOpen(paneSession(focusedPane()))) { syncComposer(); return; }
    historyIndex = -1;
    rememberDraft(promptRaw());
    autoResize();
    // Update only input-related UI. Even empty/nonempty transitions require no full render.
    // Only renderComposer reads input for send, notices and start screen syncExamples. Unsaved draft status (renderBanner)
    // updates separately on drafts.edit notifications. Skip text-independent model summaries while typing.
    renderComposer(true);
  });
  // Register @ selection before keydown below so it gets priority over send keys.
  wireMention(prompt, {
    folder: () => {
      const pane = focusedPane();
      if (pane.terminal || prompt.disabled || !inputOpen()) return '';
      return paneFolder(pane);
    },
    canType: () => !focusedPane().terminal && !prompt.disabled && inputOpen(),
    currentSession: () => { const pane = focusedPane(); return pane.showingNew ? undefined : pane.sessionId; },
    insertChatRef: (title, id, from, to) => field?.insertRef(title, id, from, to),
    attachTab: tab => { void attachTabCopy(tab); },
    mcpServers: () => { const pane = focusedPane(); return pane.terminal ? [] : pane.showingNew ? newChatMentionableMcpServers(pane) : mentionableMcpServers(paneSession(pane)); },
    terminals: mentionTerminals,
    turnFiles: () => {
      const pane = focusedPane();
      const turns = pane.terminal ? [] : paneSession(pane)?.turns ?? [];
      return turns.length ? mentionTurnFiles(turns[turns.length - 1]) : [];
    },
    // Capture target chat ID and lock at selection to preserve the destination across focus changes during reads.
    attachSource: run => { void attachSource(run); },
    attachBlocked: () => multiActive() || attachBlocked(focusedPane()),
  });
  // Keep one pending chip context menu registration by removing previous wiring.
  unwireChipMenu?.();
  unwireChipMenu = wireComposerChipMenu({
    sessionId: () => { const pane = focusedPane(); return pane.terminal ? undefined : paneSession(pane)?.id; },
    rereadBlock,
    reread: (sessionId, attachmentId) => { void rereadTab(sessionId, attachmentId); },
  });
  // Likewise replace the budget chip context menu registration.
  unwireBudgetChip?.();
  unwireBudgetChip = wireBudgetSizeChip();
  prompt.addEventListener('keydown', event => {
    // Enter committing Korean composition must never send.
    if (event.isComposing || event.keyCode === 229) return;
    if (multiActive() ? !inputOpen() : !composerOpen(paneSession(focusedPane()))) {
      // While closed prevent Enter and vertical arrows from changing values or sending. Preserve copying and other navigation.
      if (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown') event.preventDefault();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || event.metaKey) && !multiActive()
      && sessionRunning(paneSession(focusedPane())) && promptRaw().trim() && !el<HTMLButtonElement>('send-btn').disabled) {
      event.preventDefault();
      void interruptAndSend();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!el<HTMLButtonElement>('send-btn').disabled) void send();
      return;
    }
    // With empty input use vertical arrows to recall messages sent in this chat.
    // Reserve Alt, Meta and Ctrl arrows for app shortcuts such as pane navigation.
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.altKey && !event.metaKey && !event.ctrlKey && (prompt.value === '' || historyIndex >= 0)) {
      const items = historyPrompts();
      if (!items.length) return;
      const next = event.key === 'ArrowUp' ? Math.min(historyIndex + 1, items.length - 1) : historyIndex - 1;
      if (event.key === 'ArrowDown' && historyIndex < 0) return;
      event.preventDefault();
      historyIndex = next;
      setPromptRaw(next >= 0 ? items[next] : '');
      rememberDraft(promptRaw());
      autoResize();
      scheduleRender();
    }
  });
  prompt.addEventListener('paste', event => {
    if (!inputOpen()) { event.preventDefault(); return; }
    // Finder and Explorer files arrive via clipboardData.files. Desktop attaches native files by path. Preserve normal paste without images or files.
    const files = Array.from(event.clipboardData?.files || []);
    if (!files.length && !Array.from(event.clipboardData?.items || []).some(item => item.type.startsWith('image/'))) return;
    // During multi-chat upload or sending block paste before capacity checks. attachMulti reports the specific state.
    if (multiActive() && multiAttachBusy()) { event.preventDefault(); void attach('paste', files); return; }
    if (files.length && (multiActive() ? multiAttachFull() : attachBlocked(focusedPane()))) return; // Allow ordinary filename text paste when attachments are blocked.
    event.preventDefault();
    void attach('paste', files);
  });
  el('send-btn').addEventListener('click', () => { void send(); });
  // Register once per view. Redraw placeholders on web filename reports and fetch real tiles as each file completes.
  removeUploadChange = onUploadChange((sessionId, kind) => {
    const prep = preparing.get(sessionId);
    if (!prep || prep.failed) { uploadEnd(sessionId); return; }
    // Clear only preview cache to rebuild tiles. Copying preparation breaks identity checks at attach() completion and leaves uploading tiles behind.
    if (kind === 'begin') { previewCache = null; scheduleRender(); return; }
    // Refresh only the affected chat after each file. Real tiles change the list key and trigger rendering.
    refreshSession(sessionId);
  });
  el('stop-btn').addEventListener('click', () => { void stopFocusedRequest(); });
  // The shared add menu offers files, image paste, terminal output submenu and chat/tab references. It flips upward near the bottom.
  el('attach-btn').addEventListener('click', () => openAddMenu());
  wireModelPicker();
  // Attach files dropped anywhere in the window to the selected chat pane.
  const overlay = el('drop-overlay');
  let depth = 0;
  const dropKind = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes('Files')) return 'file';
    const target = event.target;
    if (peekPane && event.dataTransfer?.types.includes('text/plain') && target instanceof HTMLElement && target.closest('.set-peek')
      && (target === prompt || (!target.closest('input,textarea') && !target.isContentEditable))) return 'text';
    return null;
  };
  // Drops over terminals insert file paths into terminal input instead of attaching.
  const terminalAt = (event: DragEvent) => {
    const id = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.pane-host.is-terminal')?.dataset.paneId;
    return id ? app.panes.find(pane => pane.id === id && pane.terminal) : undefined;
  };
  // Disable drop indicators and attachments while settings are open.
  // Apply the same restriction on the start screen.
  const refuseDrop = (event: DragEvent) => {
    if (!settingsOpen() && !startGateClosed()) return false;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    overlay.classList.remove('active');
    depth = 0;
    return true;
  };
  window.addEventListener('dragenter', event => {
    if (dropKind(event) !== 'file') return;
    if (refuseDrop(event)) return;
    event.preventDefault();
    depth += 1;
    overlay.classList.toggle('active', !(event.target as Element)?.closest?.('#board-panel') && !attachBlocked(focusedPane()));
  });
  window.addEventListener('dragover', event => {
    const kind = dropKind(event);
    if (kind === 'text' && event.dataTransfer) {
      event.preventDefault();
      event.dataTransfer.dropEffect = prompt.disabled || prompt.readOnly || !inputOpen() ? 'none' : 'copy';
      return;
    }
    if (kind !== 'file') return;
    if (refuseDrop(event)) return;
    event.preventDefault();
    if ((event.target as Element)?.closest?.('#board-panel')) return;
    const terminal = multiActive() ? undefined : terminalAt(event);
    overlay.classList.toggle('active', !terminal && !attachBlocked(focusedPane()));
    if (event.dataTransfer) event.dataTransfer.dropEffect = terminal ? 'copy' : attachBlocked(focusedPane()) ? 'none' : 'copy';
  });
  window.addEventListener('dragleave', event => {
    if (dropKind(event) !== 'file') return;
    depth = Math.max(0, depth - 1);
    if (!depth) overlay.classList.remove('active');
  });
  window.addEventListener('drop', event => {
    const kind = dropKind(event);
    if (kind === 'text') {
      event.preventDefault();
      const text = event.dataTransfer?.getData('text/plain');
      if (text && !prompt.readOnly && !refuseDrop(event)) appendToComposer(text, reviewTarget(''));
      return;
    }
    if (kind !== 'file') return;
    if (refuseDrop(event)) return;
    event.preventDefault();
    depth = 0; overlay.classList.remove('active');
    if ((event.target as Element)?.closest?.('#board-panel')) return;
    const files = Array.from(event.dataTransfer?.files || []);
    // Multi-chat mode uploads shared attachments even over terminals without inserting paths.
    if (multiActive()) { if (files.length && !attachBlocked(focusedPane())) void attach('drop', files); return; }
    const terminal = terminalAt(event);
    if (terminal) { if (files.length && inputOpen()) dropPaths(terminal.terminal!, files); return; }
    if (files.length && !attachBlocked(focusedPane())) void attach('drop', files);
  });
}

/** Before closing defer while send receipt is pending and save all drafts. */
export async function prepareClose() {
  if (!app.backendUnavailable && (app.sending.size > 0 || app.pending.size > 0)) {
    throw new Error(`LAIR_SEND_PENDING: ${composerText('composer.close.pending')}`);
  }
  if (prompt) rememberDraft(promptRaw());
  // Remote guests with closed input cannot save. Keep handling in-flight responses without waiting. Immediately offer copy, discard or return for unsaved text.
  if (remoteGuestWindow() && !inputOpen()) return;
  if (!remoteGuestWindow()) { await drafts.flushAll(); return; }
  // If input closes while waiting due to disconnect or reduced access, stop waiting and offer choices. Preserve in-flight response handling.
  let stopWaiting = () => {};
  const closed = new Promise<void>(resolve => { stopWaiting = onInputOpenChange(open => { if (!open) resolve(); }); });
  const flushing = drafts.flushAll();
  flushing.catch(() => {});
  try { await Promise.race([flushing, closed]); } finally { stopWaiting(); }
}
