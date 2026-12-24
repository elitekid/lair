// Chat body uses message bubbles (.message.user/.message.assistant > .message-body > .message-content), date separators,
// timestamps and cancellation markers. Approval cards and result chips match the same density and appearance.
import { syncChatFold } from './chat-folds.js';
import type { RequestSource } from '../shared/request-source.js';
import { requestSourceCard } from './request-source.js';
import { decorateReplyBlocks, watchStreamingChecks } from './reply-blocks.js';
import { replyExtras, type ReplyFilesDeps } from './reply-extras.js';
import { REPLY_IMAGE_LIMIT } from '../shared/local-images.js';
import { saveCopyButton } from './reply-files.js';
import { createBusyGroup, type BusyStep } from './busy.js';
import { type Approval, type Attachment, type Compaction, type Delegation, type EngineId, type FileTarget, type Relocation, type RestoreMark, type DocStateView, type Session, type SessionFileItem, type Steer, type Turn } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { SESSION_TURNS_MAX, type SessionTurnsWithRecords } from '../shared/turn-diff.js';
import { createThumbCache, fileThumbnailRemembered, showThumb } from './thumbs.js';
import { fileKind } from '../shared/file-types.js';
import { copiedTurn, summarizesThread, threadSlot } from '../logic/records.js';
import { sendCancelTarget, type SendCancelTarget } from '../logic/send-cancel.js';
import { syncCancelNotice } from './send-cancel.js';
import { engineIdOf } from './engine-label.js';
import { displayText, foldsAsProgress, narrationOn, splitProgress, turnDisplay, type TurnDisplay } from '../logic/narration.js';
import { activityLog, finishedElapsed, followActivityLogs, logOpen, setLogOpen, paintCollected, replyTailNoteId, setWorkFilesOpen, tailLine, viewedImageSlot, workFilesOpen } from './activity.js';
import { ensureDelegationTicker, repaintBundleFolds, progressDelegationName, approvalLine, startDelegationTicker, delegationCards, delegationKey, openDelegation, delegationBusyKey, directDelegationCards, directDelegationsOf, delegationsOf, deliveryLabel, deliveryOnly, openDelivery, openSteerDelivery, steerDeliveryIds, steerStateText, usageText, usageTitle } from './delegation.js';
import { delegationChangeBlock } from './direct-delegation.js';
import { settingsProposalCards,settingsProposalKey, settingsProposalsOf } from './settings-proposal.js';
import { settingsStartBlock } from './settings-assistant-start.js';
import { settingsNextBlock, settingsNextView } from './settings-topics.js';
import { approvalStatusEl } from './approval-result.js';
import { fileIcon, icon } from './icon-render.js';
import { splitChatRefs } from '../shared/chat-ref.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { chatRefDisplay } from './chat-ref-display.js';
import { MCP_MENTION_SOURCE } from '../shared/mcp-mention.js';
import { chatRefChipHtml, mcpMentionChipHtml, mcpMentionName, openReplyPath, renderMarkdown, renderMarkdownBlocks, renderMarkdownCached } from './markdown.js';
import { replyPathOfHref } from './reply-paths.js';
import { paintReadButton, pressReadButton } from './read-aloud.js';
import { ensureReplySummaryCounts, noteReplyTurnState, releaseReplySummaries, setReplyGrowing, setReplySummaryMarkdown, summaryActionButton, syncSummaryButton } from './reply-summary.js';
import { decorateCitations, evidenceLine, evidenceRefCount } from './evidence.js';
import { docStateBadge } from './sources.js';
import { questionCard } from './question.js';
import { asyncQuestionCards, asyncQuestionKey } from './async-question.js';
import { browserWaitCard, browserWaitCards } from './browser-wait-card.js';
import { applyButton, branchSwitchKey, branchSwitchers, cancelOnlyActions, compareRow, editingKey, regenerateButton, requestActions, requestEditor, restoreAvailability, restoreBusy, restoreRow } from './restore-ui.js';
import { browserActionCard, browserHandoffCard, browserOriginCard, mcpToolCard } from './browser-approval.js';
import { elicitationCard } from './elicitation.js';
import { appActionCard, approvalsKey, closeCardMenuIn, patchPlanCards, sentFromKey } from './app-action-approval.js';
import { appActionLines } from './app-action-lines.js';
import { answerDetail } from './answer-detail.js';
import { workGroup } from './work-line.js';
import { versionFolder } from './version-folder.js';
import { t as resultI18n } from '../shared/i18n/result.js';
import { syncWorkLine, workStatusEls } from './work-status.js';
import { attachProgress, progressKey, reportedChildren, screenWork, screenWorkCard } from './work-delegation-line.js';
import { changedFilesList, filesPartial, listedPaths } from './work-files.js';
import { closeContextMenuIfDetached, closeContextMenuIn, contextMenuTarget, openContextMenuFor, registerContextMenu } from './context-menu.js';
import { bindTurnPark, parkedTurns, reviveTurns, turnsPlaced } from './turn-park.js';
import { raiseToFullButton, raiseToFullOffered, raiseToFullRespond } from './approval-raise.js';
import { modelLabel } from './model-picker.js';
import { cardExpansionKey, changedFiles, limitResetLabel, resultCard } from './result-card.js';
import { memorySavedLines } from './common-memory.js';
import { compactionSummary, handoffSummary, openCompaction, openHandoff, fileRefMenuGroup, openPreview, sourceBoth, tokenLabel as compactTokens, type PreviewContext } from './panels.js';
import { confirmDialog, toast } from './modals.js';
import { makeImageOpenable, openConversationImage, openResultImages, openViewer, previewImageUrl, viewerCopy } from './image-gallery.js';
import { bubbleAttachmentHolders, wireClipHost } from './attachment-clips.js';
import { bubbleMedia, type BubbleMediaHost } from './attach-preview.js';
import { dropSentWait, followSentTail, holdSentPin, placeSentPin, releaseSentPin, scrollSentPin, sentPinHeld, syncHeldSentPin } from './sent-pin.js';
import { active, app, closeAnchor, ensureApprovalConsent, followAnchorRecords, isNoFolderPathShape, followChatLink, paneSession, refreshAllAndWait, refreshPane, scheduleRender, sessionBlock, sessionExists, TURN_WINDOW, setSessionBusy, setSending, showLatestWindow, setTurnWindow, beginAnchorLoad, endAnchorLoad, showAnchor, type Pane, type TurnNodes } from './state.js';
import { approvalKey, respondApproval as respondApprovalFor, type ApprovalIds, type ApprovalValue } from './approval-response.js';
import { answeredElsewhere } from './remote-settings.js';
import { inputOpen } from './view-only.js';
import { hostSupports } from './host-features.js';
import { GUEST_FEATURE_COMMAND_ALLOWS } from '../remote/shared.js';
import { forgetSessionSignature } from './snapshot-diff.js';
import { flashMessage, basename, dateKey, dateLabel, formatSize, messageJumpAt, messageOf, node, timeElement } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { priorRecordsRow, tailRestart } from './restart-tail.js';
import { startChoiceRow } from './start-choice-view.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { isWorktreeStartNotice } from './backend-text.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { accountKeyOf, recoveryBubbleText, recoveryKey, recoveryOriginalLabel, turnLimitResetsAt } from './recovery-view.js';
import { setResultMarkdown } from './delegation-result.js';
import { importCardKey, importCardRow } from './import-card.js';
import { t as migrateText } from '../shared/i18n/migrate.js';
import { turnWorkCard, workCardDetail } from './budget-bar.js';
import { holdForReveal, pushReveal, seedReveal } from './reply-reveal.js';

// Inject the answer Markdown cache for delegation results to avoid a circular import from delegation-result.ts to markdown.ts.
setResultMarkdown(renderMarkdownCached);
setReplySummaryMarkdown(renderMarkdownCached);

/** Resolve approval labels at use time so module initialization does not freeze the locale. */
const approvalLabel = (status: Approval['status']) => chatText(`chat.approval.status.${status}`);

/** Claude alias families. A runtime model containing the corresponding term belongs to that family. */
/**
 * Selectors with infinite CSS animations inside bubbles, progress logs or delegation indicators.
 * Use getAnimations to preserve phase only for new elements containing these selectors. Add new infinite animations here too.
 */
const INFINITE_ANIMATION_SELECTOR = [
  '.ic-spin', '.btn.is-loading', '.rs-hero-icon.is-info svg', '.lair-delegation.is-running .ld-dot',
  '.tool-log-wrapper:not(.finished) .tool-log-icon',
  '.action-card.running .ac-status', '.tool-item.running .tool-item-icon', '.dot-pulse', '.deleg-tray-running',
  '.tl-progress .tl-note-icon.tl-progress-icon-pulse',
].join(', ');

const MODEL_FAMILIES = ['haiku', 'sonnet', 'opus', 'fable'];

/**
 * Show requested and actual models in order when their families differ.
 * Leave blank for the default model or unknown runtime model.
 */
function modelShift(turn: Turn): string {
  const requested = (turn.execution?.model ?? '').toLowerCase().replace(/\[[^\]]*\]$/, '');
  const actual = (turn.engineModels ?? []).map(model => model.toLowerCase());
  if (!requested || requested === 'default' || !actual.length) return '';
  const family = MODEL_FAMILIES.find(word => requested === word);
  const same = family ? actual.some(model => model.includes(family)) : actual.some(model => model === requested || model.startsWith(`${requested}-`));
  return same ? '' : chatText('chat.usage.modelShift', { requested: modelLabel(turn.execution!.engine, turn.execution!.model), actual: turn.engineModels![0] });
}

/**
 * Usage below completed answers (.message-meta). Show tokens inline and cost only in the tooltip
 * as a list-price estimate. Mark missing usage unknown for dispatched requests. Omit for unsent requests.
 */
function usageMeta(turn: Turn): HTMLElement | null {
  if (active(turn.status) || turn.dispatch === 'pending' || turn.interruption === 'app-exit' || !turn.execution) return null;
  const engine = engineDisplayName(engineIdOf(turn.execution.engine));
  const usage = turn.usage;
  const shift = modelShift(turn);
  const meta = node('div', 'message-meta', [shift, usage ? usageText(usage) : chatText('chat.usage.unknown')]
    .filter(Boolean).join(' · '));
  meta.title = [
    usage ? usageTitle(usage, chatText('chat.usage.cacheUnknown'))
      : chatText('chat.usage.unreported', { engine }),
    turn.engineModels?.length ? chatText('chat.usage.model', { models: turn.engineModels.join(', ') }) : chatText('chat.usage.modelUnknown', { engine }),
    turn.costUsd !== undefined ? chatText('chat.usage.cost', { engine, cost: turn.costUsd.toFixed(4) }) : '',
  ].filter(Boolean).join('\n');
  return meta;
}

/** Append detail only to small chip text such as type and size. Keep the original label and name for aria. */
function fileChip(label: string, name: string, path: string, target: FileTarget, kind: string, context: PreviewContext, detail: string[] = []) {
  const chip = node('button', 'lair-file-chip');
  chip.type = 'button';
  chip.dataset.kind = kind;
  chip.dataset.filePreview = 'true';
  chip.title = path;
  chip.setAttribute('aria-label', chatText('chat.file.openAria', { label, name }));
  chip.insertAdjacentHTML('beforeend', `<span class="lair-file-chip-icon" aria-hidden="true">${fileIcon(name, undefined, 14)}</span>`);
  chip.append(node('span', 'lair-file-chip-name', name), node('span', 'lair-file-chip-meta', [label, ...detail].join(' · ')));
  chip.disabled = app.backendUnavailable || app.restarting;
  chip.addEventListener('click', () => { void openPreview(target, chip, context); });
  return chip;
}

/** Uppercase extension or empty string. */
function fileType(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
}

wireClipHost({ badge: docStateBadge, previewUrl: previewImageUrl, copy: viewerCopy, open: openViewer });

/** Cache uploaded photo thumbnail URLs or null on failure to avoid refetching on bubble redraw. */
const attachmentThumbs = createThumbCache(80, true, false);

/** Replace the chip icon with a thumbnail if available. */
function paintAttachmentThumb(chip: HTMLElement, target: FileTarget) {
  const box = chip.querySelector<HTMLElement>('.lair-file-chip-icon');
  if (!box) return;
  const key = JSON.stringify(target);
  const apply = (url: string | null) => {
    if (!url || box.classList.contains('has-thumb')) return;
    const kept = Array.from(box.childNodes);
    box.replaceChildren();
    box.classList.add('is-thumb');
    // Restore the file type icon on image failure.
    showThumb(box, url, false, () => {
      attachmentThumbs.forgetUrl(url);
      box.classList.remove('is-thumb');
      box.replaceChildren(...kept);
    });
  };
  const known = attachmentThumbs.get(key);
  if (known !== undefined) { apply(known); return; }
  void attachmentThumbs.load(key, () => fileThumbnailRemembered(target)).then(apply);
}

function attachmentChip(sessionId: string, attachment: Attachment, turnId?: string, prompt?: string, state?: DocStateView, thumb = false) {
  const target: FileTarget = { sessionId, turnId, attachmentId: attachment.id };
  const wrap = node('span', 'lair-attachment');
  const chip = fileChip(attachment.mode === 'copy' ? chatText('chat.attachment.copy') : chatText('chat.attachment.reference'), attachment.name, attachment.path,
    target, 'attachment', {
      sessionId, turnId, prompt, jumpKind: 'attachment',
      ...sourceBoth(language => chatText.in(language, attachment.mode === 'copy' ? 'chat.attachment.copy' : 'chat.attachment.reference')),
      sourceMode: attachment.mode,
      showFollowUp: attachment.mode === 'reference',
    }, [fileType(attachment.name), formatSize(attachment.size), chatText(attachment.origin === 'ai' ? 'chat.attachment.ai' : 'chat.attachment.mine')].filter(Boolean));
  chip.title = `${attachment.name}\n${attachment.path}`;
  // Target data for the shared enlarge action, used only for image attachments.
  chip.dataset.sessionId = sessionId;
  chip.dataset.attachmentId = attachment.id;
  if (turnId) chip.dataset.turnId = turnId;
  // For requests and follow-ups, only attachment mode (reference to original or stored copy) determines whether the menu includes paths.
  chip.dataset.attachMode = attachment.mode;
  // Match composer chip status for pending, complete, partial, failed or low-confidence document reads.
  const badge = docStateBadge(state);
  // Append status inside the description row to retain the two-line layout.
  // Wrap text separately so only the description truncates. Otherwise narrow widths hide read failures first.
  const meta = chip.querySelector('.lair-file-chip-meta');
  if (badge && meta) { meta.replaceChildren(node('span', 'lair-file-chip-meta-text', meta.textContent ?? ''), badge); chip.title = [chip.title, badge.title].filter(Boolean).join('\n'); }
  wrap.append(chip, saveCopyButton(target, attachment.name, 'lair-file-chip-download'));
  if (thumb && fileKind(attachment.name) === 'image') paintAttachmentThumb(chip, target);
  return wrap;
}

/** Limited actions for large bubble images and document cards in attach-preview.ts. Share attachmentChip preview context. */
function bubbleMediaHost(sessionId: string, turnId: string, prompt: string | undefined, state: (attachmentId: string) => DocStateView | undefined): BubbleMediaHost {
  return {
    state,
    badge: docStateBadge,
    open: (attachment, target, opener) => {
      void openPreview(target, opener, {
        sessionId, turnId, prompt, jumpKind: 'attachment',
        ...sourceBoth(language => chatText.in(language, attachment.mode === 'copy' ? 'chat.attachment.copy' : 'chat.attachment.reference')),
        sourceMode: attachment.mode,
        showFollowUp: attachment.mode === 'reference',
      });
    },
    openImage: openConversationImage,
    save: saveCopyButton,
  };
}

function approvalIds(session: Session, turn: Turn, approval: Approval): ApprovalIds {
  return { sessionId: session.id, turnId: turn.id, attemptId: approval.attemptId, approvalId: approval.id };
}

function respondApproval(session: Session, turn: Turn, approval: Approval, value: ApprovalValue) {
  const failKey = approval.kind === 'question' || approval.kind === 'elicitation' ? 'chat.approval.answerFailed' : 'chat.approval.respondFailed';
  return respondApprovalFor(approvalIds(session, turn, approval), value, reason => chatText(failKey, { reason }));
}

/** For pending cards only, offer session-wide permission locally or when the connected host advertises command-allows. Attention items use the same check. */
export function commandAllowOffered(approval: Pick<Approval, 'kind' | 'repeat'>): boolean {
  return approval.kind === 'command' && Boolean(approval.repeat) && hostSupports(GUEST_FEATURE_COMMAND_ALLOWS) && inputOpen();
}

/** Third button grants permission throughout this session. Caller controls disabling and clicks. */
export function allowSessionButton(disabled: boolean, run: () => void): HTMLButtonElement {
  const button = node('button', 'btn btn-ghost', chatText('chat.approval.allowSession'));
  button.type = 'button';
  button.title = chatText('chat.approval.allowSessionTitle');
  button.dataset.act = 'allow-session';
  button.disabled = disabled;
  button.addEventListener('click', () => { if (!button.disabled) run(); });
  return button;
}

/** Render ordered literal and translated detailsI18n fragments in the current locale, falling back to raw details. */
function approvalDetailsText(approval: Approval): string {
  const parts = approval.detailsI18n;
  return parts?.length ? parts.map(part => typeof part === 'string' ? part : wireLocal(part, '')).join('') : approval.details ?? '';
}

/** Explain command approval using only the turn's fixed engine and approval mode codes. Leave unknown combinations blank. */
function approvalWhy(turn: Turn): string {
  const engine = turn.execution?.engine;
  const mode = turn.execution?.approval ?? 'ask';
  if (turn.sentFrom?.via === 'ai' && mode !== 'full') return chatText('chat.approval.why.aiSender');
  if (engine === 'claude' && mode === 'workspace') return chatText('chat.approval.why.claudeWorkspace');
  if (engine === 'claude' && mode === 'ask') return chatText('chat.approval.why.claudeAsk');
  if (engine === 'codex' && mode === 'workspace') return chatText('chat.approval.why.codexWorkspace');
  return '';
}

function approvalCard(pane: Pane, session: Session, turn: Turn, approval: Approval) {
  const key = approvalKey(approvalIds(session, turn, approval));
  // Answer engine questions through question cards.
  if (approval.kind === 'elicitation' && approval.elicitation) {
    return elicitationCard(approval, { busy: app.responding.has(key), error: app.approvalErrors.get(key),
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)),
      respond: (action, content) => { void respondApproval(session, turn, approval, { decision: action, content }); },
      openUrl: url => { void window.lair.terminal.openLink(url).catch((reason: unknown) => toast(commonText('common.toast.openLinkFailed', { reason: messageOf(reason) }), 4000)); } });
  }
  if (approval.kind === 'browser-origin') {
    return browserOriginCard(approval, { busy: app.responding.has(key), error: app.approvalErrors.get(key),
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)),
      respond: (decision, scope) => { void respondApproval(session, turn, approval, { decision, scope }); } });
  }
  if (approval.kind === 'browser-action') {
    return browserActionCard(approval, { busy: app.responding.has(key), error: app.approvalErrors.get(key), imageRef: { sessionId: session.id, turnId: turn.id },
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)),
      respond: (decision, scope) => { void respondApproval(session, turn, approval, { decision, scope }); } });
  }
  if (approval.kind === 'mcp-tool') {
    return mcpToolCard(approval, { busy: app.responding.has(key), error: app.approvalErrors.get(key),
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)),
      respond: (decision, remember) => { void respondApproval(session, turn, approval, { decision, remember }); } });
  }
  if (approval.kind === 'browser-handoff') {
    return browserHandoffCard(approval, { engine: engineDisplayName(engineIdOf(turn.execution?.engine)), busy: app.responding.has(key), error: app.approvalErrors.get(key),
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)),
      respond: (decision, handoff) => { void respondApproval(session, turn, approval, { decision, ...(handoff ? { handoff } : {}) }); } });
  }
  if (approval.kind === 'app-action') {
    return appActionCard(approval, { busy: app.responding.has(key), error: app.approvalErrors.get(key),
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)) || !inputOpen(),
      respond: decision => { void respondApproval(session, turn, approval, { decision }); } });
  }
  if (approval.kind === 'question') {
    return questionCard(approval, { sessionId: session.id, turnId: turn.id, paneId: pane.id, engine: turn.execution ? engineDisplayName(engineIdOf(turn.execution.engine)) : undefined,
      busy: app.responding.has(key), error: app.approvalErrors.get(key),
      // Disable view-only connections immediately before server rejection, as for elicitation cards.
      disabled: app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane)) || !inputOpen(),
      respond: (decision, answers) => { void respondApproval(session, turn, approval, { decision, answers }); } });
  }
  const card = node('section', `lair-approval is-${approval.status}`);
  // Jump directly here from attention items.
  card.dataset.approvalId = approval.id;
  // Identify the target for context-menu-surfaces.ts. Actions click the card buttons.
  card.dataset.sessionId = session.id;
  card.dataset.turnId = turn.id;
  card.dataset.attemptId = approval.attemptId;
  const kindLabel = approval.kind === 'command' ? chatText('chat.approval.kind.command') : chatText('chat.approval.kind.file');
  card.setAttribute('aria-label', chatText('chat.approval.aria', { kind: kindLabel }));
  const head = node('div', 'lair-approval-head');
  head.insertAdjacentHTML('beforeend', `<span class="lair-approval-icon" aria-hidden="true">${icon('shield-check', 14)}</span>`);
  head.append(node('span', 'lair-approval-title', approval.kind === 'command' ? chatText('chat.approval.title.command') : chatText('chat.approval.title.file')));
  const elsewhere = approval.status === 'accepted' || approval.status === 'declined' ? answeredElsewhere(approval) : null;
  const scopeText = approval.auto ? chatText(approval.allowedBy === 'session' ? 'chat.approval.autoSession' : 'chat.approval.auto')
    : approval.status === 'accepted' && approval.allowedFor === 'session' ? chatText('chat.approval.allowedSession') : '';
  const restText = [scopeText, elsewhere ? chatText('chat.approval.elsewhereOnly', { device: elsewhere }) : ''].filter(Boolean).join(' · ');
  const state = app.responding.has(key) ? approvalStatusEl('pending', chatText('chat.approval.responding'), '') : approvalStatusEl(approval.status, approvalLabel(approval.status), restText);
  head.append(state);
  const fields = node('dl', 'lair-approval-fields');
  // Lead with the engine's explanation and collapse the raw command if available. Exclude the app's non-command tool notice by key.
  const appToolKeys: Array<string | undefined> = ['wireExtra.approval.claudeTool', 'wireExtra.approval.grokTool', 'wireExtra.approval.grokToolUnknown', 'wireExtra.approval.network'];
  const intentShape = approval.kind === 'command' && Boolean(approval.command) && Boolean(approval.reason) && !appToolKeys.includes(approval.reasonI18n?.key);
  // Show no working folder for folderless sessions to hide the app's neutral path. Recognize older shared folders by path pattern.
  const neutralCwd = Boolean(approval.cwd) && isNoFolderPathShape(approval.cwd);
  const folderRow: [string, string, boolean] = [chatText('chat.approval.field.folder'), neutralCwd ? commonText('common.noWorkFolder') : approval.cwd, !neutralCwd];
  const rows: Array<[string, string, boolean]> = intentShape
    ? [[chatText('chat.approval.field.intent'), wireLocal(approval.reasonI18n, approval.reason ?? ''), false], folderRow]
    : [
      [chatText('chat.approval.field.action'), approval.command ? wireLocal(approval.commandI18n, approval.command) : kindLabel, true],
      folderRow,
      [chatText('chat.approval.field.reason'), approval.reason ? wireLocal(approval.reasonI18n, approval.reason) : chatText('chat.approval.noReason'), true],
    ];
  for (const [label, value, mono] of rows) {
    const dd = node('dd');
    dd.append(node(mono ? 'code' : 'span', mono ? '' : 'lair-approval-intent', value));
    fields.append(node('dt', '', label), dd);
  }
  const shownCommand = intentShape ? node('details', 'lair-approval-command') : null;
  shownCommand?.append(node('summary', '', chatText('chat.approval.showCommand')), node('pre', '', wireLocal(approval.commandI18n, approval.command ?? '')));
  const detailsText = approvalDetailsText(approval);
  const details = detailsText ? node('details', 'lair-approval-details') : null;
  details?.append(node('summary', '', chatText('chat.approval.details')), node('pre', '', detailsText));
  const why = approval.kind === 'command' && approval.status === 'pending' ? approvalWhy(turn) : '';
  card.append(head, ...(why ? [node('p', 'lair-approval-note lair-approval-why', why)] : []), fields, ...(shownCommand ? [shownCommand] : []), ...(details ? [details] : []));
  const failure = app.approvalErrors.get(key);
  if (failure) { const notice = node('p', 'lair-inline-error', failure); notice.setAttribute('role', 'alert'); card.append(notice); }
  if (approval.status === 'pending') {
    const actions = node('div', 'lair-approval-actions');
    const blocked = () => app.responding.has(key) || app.stopping.has(session.id) || !active(turn.status) || turn.status === 'stopping' || Boolean(sessionBlock(pane));
    for (const decision of ['accept', 'decline'] as const) {
      const button = node('button', decision === 'accept' ? 'btn btn-primary' : 'btn btn-ghost', decision === 'accept' ? chatText('chat.approval.allowOnce') : chatText('chat.approval.deny'));
      button.type = 'button';
      button.dataset.act = decision === 'accept' ? 'allow-once' : 'deny';
      button.disabled = blocked();
      button.addEventListener('click', () => { if (!button.disabled) void respondApproval(session, turn, approval, { decision }); });
      actions.append(button);
      if (decision === 'accept' && commandAllowOffered(approval)) {
        actions.append(allowSessionButton(blocked(), () => { void respondApproval(session, turn, approval, { decision: 'accept', allowFor: 'session' }); }));
      }
      if (decision === 'accept' && raiseToFullOffered(approval.kind, session, turn.execution?.approval ?? 'ask')) {
        const failKey = 'chat.approval.respondFailed';
        actions.append(raiseToFullButton(blocked(), () => { void raiseToFullRespond(approvalIds(session, turn, approval), reason => chatText(failKey, { reason })); }));
      }
    }
    card.append(actions);
  } else if (approval.status === 'expired') {
    card.append(node('p', 'lair-approval-note', chatText('chat.approval.expiredNote')));
  }
  return card;
}

// Render session references as chips and preserve surrounding text. markdown.ts delegates clicks at document level.
function appendPromptText(content: HTMLElement, text: string): void {
  for (const part of splitChatRefs(asyncReplyDisplay(text))) {
    if ('id' in part) {
      const holder = node('span');
      holder.innerHTML = chatRefChipHtml(part.title, part.id);
      if (holder.firstElementChild) content.append(holder.firstElementChild);
    } else appendMcpMentionText(content, part.text);
  }
}

// Render MCP server mentions as inert name chips and preserve surrounding text.
function appendMcpMentionText(content: HTMLElement, text: string): void {
  let cursor = 0;
  for (const match of text.matchAll(new RegExp(MCP_MENTION_SOURCE, 'g'))) {
    const at = match.index ?? 0;
    if (at > cursor) content.append(document.createTextNode(text.slice(cursor, at)));
    const holder = node('span');
    holder.innerHTML = mcpMentionChipHtml(mcpMentionName(match[1]));
    if (holder.firstElementChild) content.append(holder.firstElementChild);
    cursor = at + match[0].length;
  }
  if (cursor < text.length) content.append(document.createTextNode(text.slice(cursor)));
}

/**
 * Remember expanded follow-up request IDs across header rebuilds. Remove collapsed entries and
 * evict oldest expansions above the limit to avoid retaining deleted sessions.
 */
const expandedContinuations = new Set<string>();
const EXPANDED_CONTINUATIONS_MAX = 100;
const CONTINUATION_FOLD_LINES = 10;
const CONTINUATION_FOLD_CHARS = 700;

/** Render one collapsible body with its toggle as the immediate next sibling. */
function paintContinuation(body: HTMLElement, open: boolean): void {
  const toggle = body.nextElementSibling;
  if (!(toggle instanceof HTMLButtonElement) || !toggle.classList.contains('lair-continuation-toggle')) return;
  body.classList.toggle('is-folded', !open);
  syncChatFold(toggle, open, undefined, body);
  toggle.textContent = chatText(open ? 'chat.continuation.collapse' : 'chat.continuation.expand');
}

/** Sync reused headers with saved expansion for follow-ups only. Repaint only on change. */
function syncContinuation(nodes: readonly HTMLElement[], turnId: string): void {
  const open = expandedContinuations.has(turnId);
  for (const item of nodes) {
    const body = item.querySelector<HTMLElement>('.lair-continuation-body');
    if (body && body.classList.contains('is-folded') === open) paintContinuation(body, open);
  }
}

/** Collapse long Markdown follow-ups using character and line counts without layout reads. Place the toggle after the body. */
function appendContinuationBody(content: HTMLElement, paneId: string, turn: Turn): void {
  const shown = asyncReplyDisplay(turn.prompt);
  const body = node('div', 'lair-continuation-body');
  body.id = `lair-continuation-${paneId}-${turn.id}`;
  body.dataset.continuationTurn = turn.id;
  body.innerHTML = renderMarkdownCached(shown);
  content.append(body);
  if (shown.split('\n').length <= CONTINUATION_FOLD_LINES && shown.length <= CONTINUATION_FOLD_CHARS) return;
  const toggle = node('button', 'lair-continuation-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', body.id);
  content.append(toggle);
  // Toggle all panes displaying this request together. Query the document once per click only.
  const setOpen = (open: boolean) => {
    if (open) {
      expandedContinuations.add(turn.id);
      if (expandedContinuations.size > EXPANDED_CONTINUATIONS_MAX) expandedContinuations.delete(expandedContinuations.values().next().value as string);
    } else expandedContinuations.delete(turn.id);
    document.querySelectorAll<HTMLElement>(`.lair-continuation-body[data-continuation-turn="${CSS.escape(turn.id)}"]`).forEach(item => paintContinuation(item, open));
  };
  paintContinuation(body, expandedContinuations.has(turn.id));
  toggle.addEventListener('click', () => setOpen(body.classList.contains('is-folded')));
  body.addEventListener('focusin', () => { if (body.classList.contains('is-folded')) setOpen(true); });
}

function userMessage(pane: Pane, session: Session, turn: Turn, attachmentsOnly = false) {
  const message = node('div', 'message user');
  message.dataset.msgId = turn.id;
  message.dataset.ts = turn.createdAt;
  const content = node('div', 'message-content');
  content.dataset.requestLabel = convoText('convo.request');
  // Show one line for continuation requests and keep the generated instruction in the tooltip.
  const recoveryLine = attachmentsOnly ? undefined : turn.autoContinue?.round === 0 ? chatText('chat.segmentResume') : recoveryBubbleText(turn); // Round zero resumes an interrupted batch.
  if (recoveryLine) {
    content.append(document.createTextNode(recoveryLine));
    if (turn.prompt) content.title = `${recoveryOriginalLabel()}\n${chatRefDisplay(asyncReplyDisplay(turn.prompt))}`;
  } else if (!attachmentsOnly && turn.continuation && turn.prompt) {
    // Render only AI follow-ups as Markdown. Match answer IDs so path links resolve against this request.
    message.dataset.replySession = session.id;
    message.dataset.replyTurn = turn.id;
    content.classList.add('lair-continuation');
    appendContinuationBody(content, pane.id, turn);
  } else if (!attachmentsOnly && turn.prompt) {
    appendPromptText(content, turn.prompt);
  }
  // Use individual chips for ordinary attachments and one collapsed chip per video scene group (attachment-clips.ts).
  // Promote photos to large images above the bubble and documents to cards via attach-preview.ts. Only scene groups keep legacy chips.
  const lifted = bubbleMedia(session.id, turn.id, turn.attachments || [], bubbleMediaHost(session.id, turn.id, turn.prompt, id => pane.documents?.[id]));
  for (const holder of bubbleAttachmentHolders(session.id, turn.id, lifted ? lifted.rest : turn.attachments || [], attachment => attachmentChip(session.id, attachment, turn.id, turn.prompt, pane.documents?.[attachment.id], true))) content.append(holder);
  if (lifted?.media) {
    message.classList.add('has-att-media');
    message.append(lifted.media);
    if (!content.hasChildNodes()) content.hidden = true; // Avoid empty bubbles for attachment-only requests.
  }
  message.append(content);
  const time = timeElement(turn.createdAt);
  if (time) message.append(time);
  return message;
}

/**
 * Show a one-line notice and viewer for the handoff prepended to this request. The user bubble uses horizontal layout,
 * so align the notice right on the next line.
 */
function handoffNote(session: Session, turn: Turn): HTMLElement | null {
  if (!turn.handoff) return null;
  // Label imported-summary-only handoffs separately to avoid showing zero requests when from may be empty.
  const summaryOnly = Boolean(turn.handoff.importedSummary) && !turn.handoff.turns && !turn.handoff.restart;
  const note = node('p', 'lair-inline-note lair-handoff-note', `${summaryOnly ? migrateText('migrate.import.handoff.only', { to: engineDisplayName(engineIdOf(turn.execution?.engine)) }) : handoffSummary(turn)} `);
  const open = node('button', 'lair-handoff-open', chatText('chat.handoff.view'));
  open.type = 'button';
  open.addEventListener('click', () => { void openHandoff(session.id, turn, open); });
  note.append(open);
  if (turn.handoff.importedSummary && !summaryOnly) note.append(node('span', '', ` ${migrateText('migrate.import.handoff.suffix')}`));
  // Always exclude earlier imported history from handoffs.
  if (turn.handoff.importedSkipped) note.append(node('span', '', ` ${chatText('chat.import.skipped', { n: turn.handoff.importedSkipped })}`));
  return note;
}

/**
 * Show instructions injected during execution in a dashed pending bubble until the engine confirms insertion
 * into the conversation, matching Claude Code's gray state before response.
 */
function steerMessage(sessionId: string, turnId: string, steer: Steer, running: boolean, engine: string, thumb = false) {
  const delivering = steer.status === 'sending' || (steer.status === 'accepted' && running);
  const message = node('div', `message user${delivering ? ' queued-delivering' : ''}`);
  message.dataset.msgId = `steer:${steer.id}`;
  message.dataset.ts = steer.createdAt;
  const steerContent = node('div', 'message-content');
  appendPromptText(steerContent, steer.text);
  steerContent.dataset.requestLabel = convoText('convo.request');
  const state = steerProgress(steer, running);
  if (state) steerContent.dataset.stateLabel = state;
  // Use request chips for attachments injected into the current run. Chips alone keep the bubble visible.
  const lifted = thumb ? bubbleMedia(sessionId, turnId, steer.attachments || [], bubbleMediaHost(sessionId, turnId, undefined, () => undefined)) : null;
  for (const holder of bubbleAttachmentHolders(sessionId, turnId, lifted ? lifted.rest : steer.attachments || [], attachment => attachmentChip(sessionId, attachment, turnId, undefined, undefined, thumb))) steerContent.append(holder);
  if (lifted?.media) { message.classList.add('has-att-media'); message.append(lifted.media); }
  message.append(steerContent);
  const status = steerStatusNote(steer, running, engine);
  if (status) message.append(status);
  const time = timeElement(steer.createdAt);
  if (time) message.append(time);
  return message;
}

/** How far a mid-run message got: on its way, given to the engine, or read by it. Shown only while the request runs. */
function steerProgress(steer: Steer, running: boolean): string {
  if (steer.status === 'sending') return chatText('chat.queue.delivering');
  if (!running || steer.cancelled) return '';
  return steer.status === 'accepted' ? chatText('chat.queue.accepted') : steer.status === 'delivered' ? chatText('chat.queue.read') : '';
}

function steerStatusNote(steer: Steer, running: boolean, engine: string): HTMLElement | undefined {
  if (steer.cancelled && !running) return node('p', 'lair-inline-note', chatText('chat.steer.cancelled'));
  if (steer.status === 'unknown') return node('p', 'lair-inline-note', chatText('chat.steer.unknown'));
  if (steer.status === 'accepted' && !running) return node('p', 'lair-inline-note', chatText('chat.steer.acceptedUnconfirmed', { engine }));
  return undefined;
}

/**
 * Place a date-style compaction divider after the request. Offer summary viewing when available.
 * Show full failure details on hover. Report unreported compaction usage as unknown, never zero.
 */
export function compactionRow(session: Session, item: Compaction, pane?: Pane) {
  const row = node('div', `lair-compaction is-${item.status}${item.restart ? ' lair-restart' : ''}`);
  row.dataset.msgId = `compaction:${item.id}`;
  row.dataset.ts = item.completedAt || item.createdAt;
  row.setAttribute('role', 'status');
  const body = node('span', 'lair-compaction-body');
  // Show collapsed request count and toggle on the latest restart row.
  const order = pane ? [...pane.olderTurnIds, ...session.turns.map(turn => turn.id)] : [];
  // Only newWork uses this row. batch and user_asked use the top row in restart-tail.ts.
  const latest = pane && item.restart?.newWork && item.status === 'completed' && latestRestart(session, order)?.id === item.id;
  const folded = latest && item.afterTurnId ? order.indexOf(item.afterTurnId) + 1 : 0;
  // Append the collapsed history count after the restart reason. panels.ts compactionSummary builds the text.
  // Label summaries of imported terminal history accordingly while preserving viewer controls.
  const importedText = item.importedSummary
    ? item.status === 'running' ? migrateText('migrate.import.compaction.running')
      : item.status === 'completed' ? migrateText(item.importedSummary.discardedAt ? 'migrate.import.compaction.discarded' : 'migrate.import.compaction.done')
        : item.status === 'failed' ? migrateText('migrate.import.compaction.failed') : ''
    : '';
  body.append(node('span', 'lair-compaction-text', importedText || compactionSummary(item, folded)));
  if (item.hasSummary) {
    const open = node('button', 'lair-handoff-open lair-compaction-open', chatText('chat.compaction.view'));
    open.type = 'button';
    open.disabled = app.backendUnavailable || app.restarting;
    open.addEventListener('click', () => { void openCompaction(session.id, item, open); });
    body.append(open);
  }
  // Earlier segments always remain visible and need no toggle.
  if (latest && pane && !pane.anchor) {
    const expanded = pane.expandedRestart === item.id;
    const toggle = node('button', 'lair-handoff-open lair-compaction-open', expanded ? chatText('chat.compaction.collapse') : chatText('chat.compaction.expand'));
    toggle.type = 'button';
    toggle.title = expanded ? chatText('chat.compaction.collapseTitle') : chatText('chat.compaction.expandTitle');
    toggle.addEventListener('click', () => { pane.expandedRestart = expanded ? '' : item.id; pane.follow = false; scheduleRender(); });
    body.append(toggle);
  }
  row.append(body);
  if (item.kind === 'summary') { row.title = summaryTitle(item); return row; }
  // Show the values that triggered automatic compaction.
  const reason = !item.threshold ? '' : item.threshold.limit !== undefined
    ? chatText('chat.compaction.thresholdTokens', { limit: compactTokens(item.threshold.limit), tokens: compactTokens(item.threshold.tokens), max: compactTokens(item.threshold.max) })
    : chatText('chat.compaction.threshold', { percent: item.threshold.percent, tokens: compactTokens(item.threshold.tokens), max: compactTokens(item.threshold.max) });
  const engine = engineDisplayName(item.engine) ?? item.engine;
  // Distinguish the reduced count from total context.
  const size = item.status === 'completed' && item.postTokens !== undefined
    ? chatText('chat.compaction.size', { tokens: compactTokens(item.postTokens), engine }) : '';
  row.title = [reason, size, item.status === 'failed' && item.error ? wireLocal(item.errorI18n, item.error)
    : item.status === 'completed' ? chatText('chat.compaction.usageUnreported', { engine }) : ''].filter(Boolean).join('\n');
  return row;
}

/** Handoff summary tooltip covering creation method, role and usage. */
function summaryTitle(item: Compaction): string {
  const engine = engineDisplayName(item.engine) ?? item.engine;
  // Include selected documents on restart. Reusing a summary requires no model call.
  const docs = item.restart?.documents.length ? chatText('chat.summary.documents', { names: item.restart.documents.map(doc => doc.name).join(', ') }) : '';
  if (item.restart?.newWork) return [chatText('chat.summary.newWork'), docs].filter(Boolean).join('\n');
  if (item.restart?.reusedId) {
    return [chatText('chat.summary.reused', { engine }), docs].filter(Boolean).join('\n');
  }
  const read = { engine, n: item.inputTurns ?? 0, skipped: item.skippedTurns ?? 0 };
  const how = item.fellBack ? chatText('chat.summary.fellBack', read)
    : item.source === 'thread' ? chatText('chat.summary.fromThread', { engine }) : chatText('chat.summary.fromApp', read);
  const usage = item.usage ? chatText('chat.summary.usage', { usage: usageText(item.usage) }) : '';
  const cost = item.costUsd !== undefined ? chatText('chat.summary.cost', { engine, cost: item.costUsd.toFixed(4) }) : '';
  const role = item.restart ? chatText('chat.summary.roleRestart') : chatText('chat.summary.roleHandoff');
  return [item.status === 'failed' && item.error ? item.error : '', how, item.status === 'completed' ? role : '', docs, usage, cost].filter(Boolean).join('\n');
}

/** Working folder move marker follows compaction placement and styling. */
function relocationRow(item: Relocation) {
  const row = node('div', 'lair-compaction is-completed lair-relocation');
  row.dataset.msgId = `relocation:${item.id}`;
  row.dataset.ts = item.at;
  row.setAttribute('role', 'status');
  const body = node('span', 'lair-compaction-body');
  body.append(node('span', 'lair-compaction-text', chatText('chat.relocation.text', { from: item.from, to: item.to })));
  row.append(body);
  const at = new Date(item.at);
  row.title = Number.isNaN(at.getTime()) ? chatText('chat.relocation.title') : chatText('chat.relocation.titleAt', { at: at.toLocaleString(uiLocale()) });
  return row;
}

/** Answers can grow while running, awaiting approval or stopping. */
function replyGrowing(turn: Turn): boolean {
  return turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping';
}
// Inject this check into reply-summary.ts to avoid a circular chat.ts import.
setReplyGrowing(replyGrowing);

/**
 * Display answer, public updates, live progress and final progress. While running, hide trailing suggestion and result blocks starting at their delimiter.
 * Omit progress for requests covered by the convention. The runner separates the blocks at completion.
 */
function shownView(turn: Turn): TurnDisplay {
  return turnDisplay(turn, replyGrowing(turn));
}

/** Compare bubble body and live progress text to decide on in-place updates. */
function viewText(view: TurnDisplay): string {
  return `${view.body}\u0000${view.live ?? ''}\u0000${view.replyProgress.length}\u0000${view.replyProgress.join('\u0001')}`;
}

/** Track the answer's request ID pending repeat acceptance. Ignore repeat clicks for that answer meanwhile. */
const repeating = new Set<string>();

/**
 * Show copy and repeat below completed answers on hover or keyboard focus.
 * The main process copies the visible answer's Markdown to the clipboard without modifying the session,
 * so read-only sessions allow copying. Repeat resends the original request with attachments.
 */
/** Latest completed restart. order lists session request IDs oldest first. */
function latestRestart(session: Session, order: string[]): Compaction | undefined {
  let found: Compaction | undefined;
  let at = -1;
  for (const item of session.compactions ?? []) {
    if (!item.restart || item.status !== 'completed' || !item.afterTurnId) continue;
    const index = order.indexOf(item.afterTurnId);
    if (index >= 0 && index >= at) { found = item; at = index; }
  }
  return found;
}

/**
 * Count earlier requests hidden by the latest restart. Return zero in earlier segments or expanded panes. ids includes all session requests.
 * newWork includes afterTurnId (index + 1). batch and user_asked exclude it (index). prior counts collapsible requests regardless of expansion.
 */
function foldedTurns(pane: Pane, session: Session, ids: string[]): { restart?: Compaction; folded: number; prior: number } {
  // Reuse results for unchanged request ID arrays (stable turnIdsOf inputs), compaction history and pane state.
  const cached = foldedMemo.get(ids);
  const anchored = Boolean(pane.anchor);
  if (cached && cached.compactions === session.compactions && cached.count === session.compactions?.length && cached.anchored === anchored && cached.expanded === pane.expandedRestart) return cached.value;
  const restart = latestRestart(session, ids);
  const prior = restart ? ids.indexOf(restart.afterTurnId!) + (restart.restart?.newWork ? 1 : 0) : 0;
  const value: { restart?: Compaction; folded: number; prior: number } = !restart ? { folded: 0, prior: 0 }
    : { restart, folded: anchored || pane.expandedRestart === restart.id ? 0 : prior, prior };
  foldedMemo.set(ids, { compactions: session.compactions, count: session.compactions?.length, anchored, expanded: pane.expandedRestart, value });
  return value;
}

const foldedMemo = new WeakMap<string[], { compactions: Session['compactions']; count: number | undefined; anchored: boolean; expanded: string; value: { restart?: Compaction; folded: number; prior: number } }>();

/** Match runner logic in the confirmation summary showing reuse or which engine will consume usage to generate it. */
function restartSummaryLine(session: Session, ask?: Turn['restartAsk']): string {
  // New work suggestions generate no summary.
  if (ask?.kind === 'new_work') return chatText('chat.restart.summaryNewWork');
  const last = session.turns.at(-1);
  const reusable = [...(session.compactions ?? [])].reverse()
    .find(item => item.kind === 'summary' && item.status === 'completed' && item.hasSummary && (item.coversTurnId ?? item.afterTurnId) === last?.id);
  if (reusable) return chatText('chat.restart.summaryReuse', { engine: engineDisplayName(reusable.engine) });
  // Match accountReady in status-bar.ts. Check engine available for default accounts and account views for additional or connected accounts.
  const can = (engine: EngineId, account?: string) => {
    const info = app.snapshot?.engines?.[engine];
    if (!info?.capabilities?.summary) return false;
    if (!account) return Boolean(info.available);
    const view = info.accounts?.find(item => item.id === account);
    return Boolean(view && view.available && !view.authBusy && view.state !== 'checking' && view.state !== 'login-required' && (!view.login || view.login.state === 'failed'));
  };
  const sent = [...session.turns].reverse().find(turn => turn.execution && turn.dispatch !== 'pending' && turn.interruption !== 'app-exit');
  const from = sent?.execution?.engine;
  const fromAccount = sent?.execution?.account?.id;
  // Bindings are engine- and account-specific. Summarize threads only with the original request account on an engine supporting summarizesThread.
  if (from && summarizesThread(from) && session.engineThreads?.[threadSlot(from, fromAccount)]?.threadId && can(from, fromAccount)) return chatText('chat.restart.summaryThread', { engine: engineDisplayName(from) });
  const to = session.engine ?? 'codex';
  if (can(to, session.account)) return chatText('chat.restart.summaryApp', { engine: engineDisplayName(to) });
  return chatText('chat.restart.summaryNone');
}

/**
 * Restart from the answer action row. Let users choose currently accessible session attachments and result files
 * in the confirmation dialog before requesting restart. Explain blocked sessions as for repeat.
 */
function restartHere(pane: Pane, sessionId: string) {
  // Show progress only while fetching the list. Keep only the lock during confirmation.
  return restartGroup.run(sessionId, 'restart', step => restartHereRun(pane, sessionId, step), { manual: true });
}

async function restartHereRun(pane: Pane, sessionId: string, step: BusyStep) {
  // Cached answer fragments may be stale. Use click-time state for summary and request count.
  const session = paneSession(pane);
  if (!session || session.id !== sessionId || app.restartBusy.has(session.id)) return;
  const blocked = sessionBlock(pane);
  if (blocked) { toast(chatText('chat.restart.failed', { reason: blocked }), 6000); return; }
  if (app.sending.has(session.id)) { toast(chatText('chat.restart.sending'), 4000); return; }
  let files: SessionFileItem[];
  try { files = (await step('', window.lair.listSessionFiles(session.id, { query: '', source: '', kind: '', hideBroken: true, forRestart: true }))).items; }
  catch (reason) { toast(chatText('chat.restart.listFailed', { reason: messageOf(reason) }), 6000); return; }
  // Capture the last request and its suggestion on click for runner validation against current values.
  const last = session.turns.at(-1);
  const ask = last?.restartAsk;
  const lastId = last?.id;
  const root = session.projectPath.replace(/[\\/]+$/, '');
  // Derive folders from paths for suggested documents without list entries. Prefer working-folder-relative paths.
  const folderOfPath = (path: string) => {
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const folder = cut > 0 ? path.slice(0, cut) : path;
    if (folder === root) return chatText('chat.restart.workFolder');
    return root && (folder.startsWith(`${root}/`) || folder.startsWith(`${root}\\`)) ? folder.slice(root.length + 1) : folder;
  };
  const placeFolder = (file: SessionFileItem) => !file.place ? folderOfPath(file.path) : file.place.inside ? file.place.folder || chatText('chat.restart.workFolder') : file.place.folder;
  // Deduplicate by host real path, assigning each to the first matching group in order of suggestions, session and temporary files.
  type DocKind = 'result' | 'attachment' | 'asked';
  const seen = new Set<string>();
  const realOf = (file: SessionFileItem | undefined, path: string) => file?.place?.realPath ?? path;
  const take = (key: string) => { if (seen.has(key)) return false; seen.add(key); return true; };
  const byPath = new Map(files.map(file => [file.path, file]));
  const asked = (ask?.documents ?? []).filter(doc => take(realOf(byPath.get(doc.path), doc.path))).map(doc => ({ path: doc.path, name: doc.name,
    kind: (doc.source === 'result' ? 'result' : doc.source === 'attachment' ? 'attachment' : 'asked') as DocKind, folder: byPath.get(doc.path) ? placeFolder(byPath.get(doc.path)!) : folderOfPath(doc.path) }));
  // Sort newest first and keep the first entry per path.
  const listed = files.filter(file => !file.loose).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const latest = new Map<string, SessionFileItem>();
  for (const file of listed) { const key = realOf(file, file.path); if (!latest.has(key)) latest.set(key, file); }
  const recent = (items: SessionFileItem[]) => items.slice(0, 50)
    .map(file => ({ path: file.path, name: file.name, kind: (file.kind === 'result' ? 'result' : 'attachment') as DocKind, folder: placeFolder(file) }));
  const fresh = [...latest.entries()].filter(([key]) => take(key)).map(([, file]) => file);
  const conversation = recent(fresh.filter(file => !file.place?.temporary));
  const temporary = recent(fresh.filter(file => file.place?.temporary));
  type DocRow = { path: string; name: string; kind: DocKind; folder: string };
  const list = node('div', 'lair-restart-docs');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', chatText('chat.restart.docsAria'));
  const docRow = (doc: DocRow, checked: boolean) => {
    const label = node('label', 'lair-restart-doc');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = doc.path;
    input.checked = checked;
    label.title = doc.path;
    label.append(input, node('span', 'lair-restart-doc-kind', chatText(`chat.restart.kind.${doc.kind}`)), node('span', 'lair-restart-doc-name', doc.name), node('span', 'lair-restart-doc-folder', doc.folder));
    return label;
  };
  const group = (title: string, rows: DocRow[], checked: boolean, fold: boolean) => {
    if (!rows.length) return;
    const box = node(fold ? 'details' : 'div', 'lair-restart-group');
    const head = node(fold ? 'summary' : 'div', 'lair-restart-group-title', chatText('chat.restart.groupCount', { title, n: rows.length }));
    box.append(head, ...rows.map(row => docRow(row, checked)));
    list.append(box);
  };
  group(chatText('chat.restart.group.asked'), asked, true, false);
  group(chatText('chat.restart.group.chat'), conversation, false, false);
  group(chatText('chat.restart.group.temporary'), temporary, false, true);
  if (!asked.length && !conversation.length && !temporary.length) list.append(node('p', 'lair-restart-empty', chatText('chat.restart.empty')));
  // Show suggested next instructions read-only and offer immediate sending after restart. Hide both controls for empty instructions such as batch closure.
  const content = node('div', 'lair-restart-content');
  let sendNext: HTMLInputElement | null = null;
  if (ask && ask.next.trim()) {
    const next = node('div', 'lair-restart-next');
    next.append(node('div', 'lair-restart-group-title', chatText('chat.restart.nextTitle')));
    const text = node('textarea', 'lair-restart-next-text');
    text.readOnly = true;
    text.value = ask.next;
    text.rows = 3;
    text.setAttribute('aria-label', chatText('chat.restart.nextTitle'));
    const choice = node('label', 'lair-restart-send');
    sendNext = document.createElement('input');
    sendNext.type = 'checkbox';
    sendNext.checked = true;
    choice.append(sendNext, node('span', '', chatText('chat.restart.sendNext')));
    next.append(text, choice);
    content.append(next);
  }
  content.append(list);
  const engine = engineDisplayName(session.engine ?? 'codex');
  const total = pane.olderTurnIds.length + session.turns.length;
  const ok = await confirmDialog({ title: chatText('chat.restart.confirmTitle'), confirmLabel: chatText('chat.restart.confirm'), content,
    body: `${chatText(ask?.kind === 'new_work' ? 'chat.restart.bodyNewWork' : 'chat.restart.body', { engine, total })}\n\n${restartSummaryLine(session, ask)}` });
  if (!ok) return;
  const documents = Array.from(list.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
  setSessionBusy('restartBusy', session.id, true); scheduleRender();
  try {
    pane.follow = true;
    const value = await window.lair.request({ kind: 'restart-session', sessionId: session.id, requestId: crypto.randomUUID(), documents,
      ...(lastId ? { afterTurnId: lastId } : {}), ...(ask ? { askId: ask.id, sendNext: Boolean(sendNext?.checked) } : {}) });
    const record = value.session?.compactions?.at(-1);
    toast(record?.status === 'completed' ? chatText('chat.restart.done', { engine }) : chatText('chat.restart.summarizing'), 5000);
  } catch (reason) { toast(chatText('chat.restart.failed', { reason: messageOf(reason) }), 7000); }
  finally { setSessionBusy('restartBusy', session.id, false); await refreshAllAndWait(); scheduleRender(); }
}

/** Read aloud the same final Markdown used for copying. */
export function replyTextForReading(_session: Session, turn: Turn): string {
  return displayText(shownView(turn));
}


function replyActions(pane: Pane, session: Session, turn: Turn, text: string): HTMLElement | null {
  const actions = node('div', 'message-actions');
  if (text) {
    const copy = node('button', 'msg-action-btn', commonText('common.copy'));
    copy.type = 'button';
    copy.dataset.act = 'copy';
    copy.title = chatText('chat.action.copyReply');
    copy.setAttribute('aria-label', chatText('chat.action.copyReply'));
    copy.addEventListener('click', () => {
      const done = (ok: boolean) => {
        copy.textContent = ok ? chatText('chat.action.copied') : chatText('chat.action.copyFailed');
        setTimeout(() => { copy.textContent = commonText('common.copy'); }, 1500);
      };
      void window.lair.copyText(text).then(() => done(true), () => done(false));
    });
    actions.append(copy);
    const read = node('button', 'msg-action-btn', chatText('chat.action.read'));
    read.type = 'button';
    read.dataset.act = 'read';
    read.dataset.session = session.id;
    read.dataset.turn = turn.id;
    paintReadButton(read);
    read.addEventListener('click', () => pressReadButton(read, pane));
    // Hide read, repeat and alternative answer buttons inline. The context and More menus trigger them via answerItems in context-menu-surfaces.ts.
    // Leave hidden for read-aloud.ts to signal unavailability. app.css hides the button only inline.
    actions.append(read);
  }
  // Look up the cached summary count once. Only the summary button stays visible when collapsed (app.css .has-summary).
  const summary = summaryActionButton(session.id, turn.id);
  if (summary) { actions.append(summary); actions.classList.add('has-summary'); }
  // Omit for requests with no resendable text or attachments, such as delegation results alone.
  const files = turn.attachments?.length ?? 0;
  // Offer repeat and restart only from the first real request after copied history.
  const copied = copiedTurn(turn);
  if ((turn.prompt.trim() || files) && !copied) {
    const again = node('button', 'msg-action-btn', repeating.has(turn.id) ? chatText('chat.action.sending') : chatText('chat.action.repeat'));
    again.type = 'button';
    again.dataset.act = 'repeat';
    again.title = files ? chatText('chat.action.repeatTitleFiles', { n: files }) : chatText('chat.action.repeatTitle');
    again.setAttribute('aria-label', again.title);
    again.addEventListener('click', () => { void repeatRequest(pane, session, turn, again); });
    again.hidden = true;
    actions.append(again);
  }
  // Request an alternative on a new branch with identical input. Repeat appends to the current session.
  const other = session.temporary ? null : regenerateButton(session, turn);
  if (other) { other.hidden = true; actions.append(other); }
  // Offer to apply completed execution answers from alternative model branches to the original folder.
  const apply = applyButton(session, turn);
  if (apply) actions.append(apply);
  // Offer restart at the last completed answer unless already restarted or restarting here.
  if (!session.temporary && !copied && turn.id === session.turns.at(-1)?.id && !(session.compactions ?? []).some(item => item.restart && item.afterTurnId === turn.id
    && (item.status === 'completed' || item.status === 'running'))) {
    // Indicate AI suggestions on the button.
    const recommended = Boolean(turn.restartAsk);
    const restart = node('button', 'msg-action-btn', app.restartBusy.has(session.id) ? chatText('chat.action.restarting') : recommended ? chatText('chat.action.restartAsked') : chatText('chat.action.restart'));
    restart.type = 'button';
    restart.dataset.act = 'restart';
    restart.title = `${chatText('chat.action.restartTitle')}${recommended ? `\n${chatText('chat.action.restartAskedTitle')}` : ''}`;
    restart.setAttribute('aria-label', restart.title);
    restart.addEventListener('click', () => { void restartHere(pane, session.id); });
    restartGroup.paint(session.id, 'restart', restart);
    actions.append(restart);
  }
  if (!actions.childElementCount) return null;
  // Open the bubble context menu below More. Locate the bubble on click because it exists only after row attachment.
  const more = node('button', 'msg-action-btn', '…');
  more.type = 'button';
  more.dataset.act = 'more';
  more.setAttribute('data-context-more', '');
  more.addEventListener('mousedown', event => event.preventDefault());
  more.title = commonText('common.moreActions');
  more.setAttribute('aria-label', more.title);
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => {
    const message = more.closest('.message.assistant[data-reply-turn]');
    if (message) openContextMenuFor(message, more);
  });
  actions.append(more);
  return actions;
}

/**
 * Resend the selected answer's request and attachments without touching composer drafts or attachments.
 * Explain blocked sessions on click while keeping the button enabled. Scroll to the end on acceptance as for composer sends.
 */
async function repeatRequest(pane: Pane, session: Session, turn: Turn, button: HTMLButtonElement) {
  if (repeating.has(turn.id)) return;
  const blocked = app.backendUnavailable ? chatText('chat.action.backendDown') : sessionBlock(pane);
  if (blocked) { toast(blocked, 5000); return; }
  if (app.sending.has(session.id)) { toast(chatText('chat.action.busy'), 4000); return; }
  if (!await ensureApprovalConsent()) return;
  repeating.add(turn.id);
  setSending(session.id, true);
  button.textContent = chatText('chat.action.sending');
  let sent = false;
  try {
    // Save the ID before sending since rendering may precede acceptance. Clear pending state below on failure.
    if (pane.sessionId === session.id) holdSentPin(pane, session);
    await window.lair.request({ kind: 'repeat-turn', sessionId: session.id, turnId: turn.id, requestId: crypto.randomUUID() });
    sent = true;
  } catch (reason) { toast(chatText('chat.action.repeatFailed', { reason: messageOf(reason) }), 5000); }
  finally {
    repeating.delete(turn.id);
    setSending(session.id, false);
    // Restore only the button text. Rebuilding the pane would jump readers back to the top.
    document.querySelectorAll(`.message.assistant[data-msg-id="${turn.id}:reply"] [data-act="repeat"]`).forEach(item => { item.textContent = chatText('chat.action.repeat'); });
    if (sent && pane.sessionId === session.id) {
      // Avoid following if the new question rendered and was already pinned before acceptance.
      if (!(pane.sentPin?.sessionId === session.id && pane.sentPin.known === null)) pane.follow = true;
      showLatestWindow(pane);
    }
    else if (!sent) dropSentWait(pane, session.id);
    await refreshAllAndWait();
    scheduleRender();
  }
}

/** Split count text around this placeholder to bold only the number. */
const COUNT_MARK = '\u0001';
function strongCount(label: string, count: string): (string | HTMLElement)[] {
  const [before, after = ''] = label.split(COUNT_MARK);
  return [before, node('strong', '', count), after];
}

/** Largest image the backend passes to reply thumbnails (THUMBNAIL_BYTES_LIMIT in src/backend/files.ts). */
const REPLY_IMAGE_BYTES = 12 * 1024 * 1024;
const replyImageLoads = new Map<string, Promise<string | null>>();

/**
 * Replace local image markers ([data-local-image]) in fully rendered answers with runner-validated thumbnails.
 * Limit to 12 per answer. Fetch each src once, coalesce pending requests across redraws.
 * On failure retain the text and add the reason with a button that opens the file.
 */
function hydrateReplyImages(content: HTMLElement, sessionId: string, turnId: string) {
  const spans = Array.from(content.querySelectorAll<HTMLElement>('[data-local-image]')).slice(0, REPLY_IMAGE_LIMIT);
  const bySrc = new Map<string, HTMLElement[]>();
  for (const span of spans) {
    const src = span.dataset.localImage ?? '';
    if (!src || span.dataset.localImageBusy) continue;
    span.dataset.localImageBusy = 'yes';
    bySrc.set(src, (bySrc.get(src) ?? []).concat(span));
  }
  for (const [src, group] of bySrc) {
    const key = `${sessionId}\n${turnId}\n${src}`;
    let load = replyImageLoads.get(key);
    if (!load) {
      load = fileThumbnailRemembered({ sessionId, turnId, replyImage: src, display: true });
      replyImageLoads.set(key, load);
      void load.finally(() => { replyImageLoads.delete(key); });
    }
    void load.then(url => {
      for (const span of group) {
        if (!span.isConnected) { delete span.dataset.localImageBusy; continue; }
        if (!url) { void explainReplyImage(span, sessionId, turnId, src); continue; }
        const alt = span.dataset.alt ?? '';
        const holder = node('div', 'inline-screenshot');
        // Target data for the shared open-as-file action.
        holder.dataset.sessionId = sessionId;
        holder.dataset.turnId = turnId;
        holder.dataset.replyImage = src;
        const img = document.createElement('img');
        img.src = url;
        img.alt = alt || chatText('chat.image.default');
        // Click to enlarge, collecting chat images once on open. Open the file panel via the context menu.
        img.addEventListener('click', () => { openConversationImage(sessionId, { sessionId, turnId, replyImage: src }, img, { label: img.alt, thumb: img.src }); });
        makeImageOpenable(img, img.alt);
        holder.append(img);
        span.replaceWith(holder);
      }
    });
  }
}

/** Say why an inline image is not shown and offer to open the file. */
async function explainReplyImage(span: HTMLElement, sessionId: string, turnId: string, src: string): Promise<void> {
  const target = { sessionId, turnId, replyImage: src };
  const info = await window.lair.fileInfo(target).catch(() => null);
  if (!span.isConnected) return;
  const reason = !info ? chatText('chat.image.unavailable')
    : info.size > REPLY_IMAGE_BYTES ? chatText('chat.image.tooLarge') : chatText('chat.image.failed');
  const open = node('button', 'btn btn-sm btn-ghost', chatText('chat.image.openFile'));
  open.type = 'button';
  // The reply image target refuses files over 20 MiB and unreadable ones. The answer path target shows file information or the error for those.
  open.addEventListener('click', () => {
    if (info) { void openPreview(target, open); return; }
    // The backend verifies the literal spelling or its encodeURI form against the answer.
    const path = replyPathOfHref(src);
    openReplyPath(path && encodeURI(path) === src ? path : src, open, sessionId, turnId);
  });
  const note = node('span', 'inline-image-failed');
  note.append(node('span', '', reason), open);
  span.after(note);
}

/** Public update row shared by main and earlier fragments. IDs track relocated text. */
function noteElement(note: TurnDisplay['notes'][number], cite?: { sessionId: string; turn: Turn }): HTMLElement {
  const item = node('div', 'message-content nf-note');
  item.dataset.noteId = note.id;
  item.innerHTML = renderMarkdown(note.text);
  // Apply the same postprocessing to answers converted to updates by follow-ups. Evidence belongs to the request.
  if (cite) decorateCitations(item, cite.sessionId, cite.turn, replyGrowing(cite.turn));
  if (note.truncated) item.append(node('p', 'nf-cut', chatText('chat.note.cut')));
  return item;
}

/** Answer-shaped fragment containing only earlier updates. Keep approvals, progress, results and actions in the main bubble. */
function notesPiece(pane: Pane, session: Session, turn: Turn, notes: TurnDisplay['notes'], cards: SettledCard[] = []): HTMLElement {
  const message = node('div', 'message assistant');
  message.dataset.msgId = `${turn.id}:notes:${notes[0].id}`;
  // Identify the session and request for inline path links.
  message.dataset.replySession = session.id;
  message.dataset.replyTurn = turn.id;
  if (replyGrowing(turn)) message.dataset.replyGrowing = '1';
  message.dataset.ts = (turn.activity ?? []).find(item => item.id === notes[0].id)?.startedAt || turn.createdAt;
  const body = node('div', 'message-body');
  // Interleave cards answered during this fragment with updates by response time.
  const settled = settledEls(pane, session, turn, cards);
  const startOf = activityStart(turn);
  for (const note of notes) {
    if (settled.length) flushBefore(body, settled, startOf(note.id));
    body.append(noteElement(note, { sessionId: session.id, turn }));
  }
  message.append(body);
  return message;
}

type SettledCard = { at: number; approval?: Approval; wait?: NonNullable<NonNullable<Turn['browser']>['waits']>[number] };

/**
 * Sort resolved approvals (including questions) and completed browser waits by response or completion time, unknown times last.
 * Group by follow-up boundaries. The last group follows the last instruction in the answer bubble. Without follow-ups return one group.
 * Partition once per request per render. Skip sorting instructions when there are no resolved cards.
 */
function settledSlots(turn: Turn): SettledCard[][] {
  const out: SettledCard[] = [];
  const time = (value: string) => { const at = Date.parse(value); return Number.isNaN(at) ? Infinity : at; };
  for (const approval of turn.approvals ?? []) if (!approval.auto && approval.status !== 'pending') out.push({ at: time(approval.resolvedAt ?? approval.createdAt), approval });
  for (const wait of turn.browser?.waits ?? []) if (wait.state !== 'waiting') out.push({ at: time(wait.endedAt ?? wait.at), wait });
  const count = turn.steers?.length ?? 0;
  const slots: SettledCard[][] = Array.from({ length: count + 1 }, () => []);
  if (!out.length) return slots;
  out.sort((a, b) => (a.at === b.at ? 0 : a.at - b.at));
  const { place } = count ? steerPlace(turn) : { place: () => 0 };
  for (const item of out) slots[place(item.at)].push(item);
  return slots;
}

function settledEls(pane: Pane, session: Session, turn: Turn, cards: SettledCard[]): Array<{ at: number; el: HTMLElement }> {
  return cards.map(item => ({ at: item.at, el: item.approval ? approvalCard(pane, session, turn, item.approval) : browserWaitCard(pane, session, turn, item.wait!) }));
}

/** Answer-shaped fragment for resolved cards outside update fragments, placed immediately before the corresponding instruction. */
function settledPiece(pane: Pane, session: Session, turn: Turn, steerId: string, cards: SettledCard[]): HTMLElement {
  const message = node('div', 'message assistant');
  message.dataset.msgId = `${turn.id}:settled:${steerId}`;
  message.dataset.replySession = session.id;
  message.dataset.replyTurn = turn.id;
  message.dataset.ts = turn.createdAt;
  const body = node('div', 'message-body');
  for (const item of settledEls(pane, session, turn, cards)) body.append(item.el);
  message.append(body);
  return message;
}

/** Move cards earlier than before into body, consuming the sorted list. */
function flushBefore(body: HTMLElement, cards: Array<{ at: number; el: HTMLElement }>, before: number) {
  while (cards.length && cards[0].at < before) body.append(cards.shift()!.el);
}

/** Map activity IDs to start times. Scan once on first access. Return NaN for unknown times. */
function activityStart(turn: Turn): (id: string) => number {
  let starts: Map<string, number> | undefined;
  return id => {
    starts ??= new Map((turn.activity ?? []).map(item => [item.id, Date.parse(item.startedAt ?? '')]));
    return starts.get(id) ?? NaN;
  };
}

/** movedNotes counts leading updates moved into earlier fragments. Copy and actions use the full original display text. */
/** Cache shared menu data per changed-file button. Use result card file actions such as open and copy. Menu providers only read this cache. */
const workFileMenus = new WeakMap<HTMLElement, { target: FileTarget; path: string; open: () => void }>();
registerContextMenu({
  selector: '.work-file-name',
  longPress: true,
  build: el => {
    const item = workFileMenus.get(el as HTMLElement);
    return item ? [fileRefMenuGroup(item.target, item.path, item.open)] : null;
  },
});

/** Called by work-files.ts to open the same preview as result cards from compact task row filenames. */
function openWorkFile(session: Session, turn: Turn, path: string, opener: HTMLElement): void {
  const versioned = versionFolder(session.projectPath, path);
  void openPreview({ sessionId: session.id, turnId: turn.id, resultPath: path }, opener,
    { sessionId: session.id, turnId: turn.id, prompt: turn.prompt, jumpKind: 'result', ...sourceBoth(language => resultI18n.in(language, 'result.file.changedSource')), showFollowUp: true, ...(versioned ? { history: versioned } : {}) });
}

/** Pass only required actions to reply-files.ts to avoid circular imports of panels and image-gallery. */
const replyFilesDeps: ReplyFilesDeps = {
  openPreview: (target, opener, info) => { void openPreview(target, opener, { sessionId: target.sessionId, turnId: target.turnId, prompt: info.prompt, jumpKind: 'result', ...sourceBoth(info.source), showFollowUp: true }); },
  menuGroup: fileRefMenuGroup,
  openImages: openResultImages,
};

function assistantMessage(pane: Pane, session: Session, turn: Turn, movedNotes = 0, hideBody = false, replyNoteId?: string, delegations: Delegation[] = []): HTMLElement | null {
  const approvals = turn.approvals || [];
  const running = active(turn.status);
  const simple = answerDetail() === 'simple';
  const preparedFiles = simple && !running ? changedFiles(turn) : undefined;
  const shownFiles = preparedFiles ?? [];
  const log = activityLog(pane.id, session, turn, shownFiles.length ? listedPaths(shownFiles, session.projectPath) : undefined);
  // For interrupted or unknown outcomes, omit the top status when the result card header already shows it.
  // result-card renders copied plan cards without buttons.
  const card = resultCard(pane, session, turn, preparedFiles);
  const hasBody = Boolean(log || turn.reply || turn.resultFiles?.length || turn.error || turn.persistenceError || approvals.length || turn.appActions?.length || turn.asyncQuestions?.length || (answerDetail() === 'simple' && delegations.length));
  if (!simple && running && !hasBody) return null;
  const stub = turn.status === 'interrupted' || turn.status === 'unknown';
  const message = node('div', `message assistant${stub ? ' msg-cancelled-stub' : ''}`);
  message.dataset.msgId = `${turn.id}:reply`;
  message.dataset.replySession = session.id;
  message.dataset.replyTurn = turn.id;
  // Expose writing state directly to the summary menu without scanning turns. State changes invalidate the render key.
  if (replyGrowing(turn)) message.dataset.replyGrowing = '1';
  message.dataset.ts = turn.completedAt || turn.createdAt;
  // Mark running answers busy to isolate layout and defer screen reader announcements until completion.
  // Leave pending approvals unmarked so cards are announced immediately.
  if (turn.status === 'running' || turn.status === 'stopping') message.setAttribute('aria-busy', 'true');
  const body = node('div', 'message-body');
  if (stub && !card) {
    const head = node('div', 'stub-head');
    head.insertAdjacentHTML('beforeend', `<span class="stub-head-icon">${icon(turn.status === 'unknown' || turn.interruption === 'app-exit' ? 'warning' : 'stop', 14)}</span>`);
    head.append(node('span', '', turn.status === 'unknown' ? chatText('chat.stub.unknown') : turn.interruption === 'app-exit' ? chatText('chat.stub.notSent') : chatText('chat.stub.canceled')));
    body.append(head);
  }
  const growing = replyGrowing(turn);
  const full = shownView(turn);
  // Skip duplicate answer text moved to an earlier update fragment. Copy still uses the full display value.
  const view = hideBody ? { ...full, body: '' } : full;
  // Order public updates, answer body, live progress, then final progress after completion.
  // Interleave resolved cards with updates and answer text by response time. Only pending cards go at the bottom.
  const settled = settledEls(pane, session, turn, settledSlots(turn).at(-1)!);
  const startOf = activityStart(turn);
  for (const note of view.notes.slice(movedNotes)) {
    if (settled.length) flushBefore(body, settled, startOf(note.id));
    body.append(noteElement(note, { sessionId: session.id, turn }));
  }
  // Use matching update time for body start and put completed answers last. While writing without a match, start time is unknown, so place cards after the body
  // regardless of update settings. Cards stay below text visible when answered and precede new text on redraw.
  if (settled.length) flushBefore(body, settled, replyNoteId ? startOf(replyNoteId) : growing ? -Infinity : Infinity);
  // Keep body and progress elements while growing, hiding empty ones for independent in-place updates.
  let replyContent: HTMLElement | null = null;
  if (view.body || growing) {
    const content = node('div',`message-content${stub ? ' cancelled-partial' : ''}${view.body ? '' : ' hidden'}`);
    content.dataset.role = 'reply';
    // Expose existing string length for summary eligibility to avoid counting textContent.
    message.dataset.replyChars = String(view.body.length);
    // Assign the last update's ID to identical answer text to preserve continuity when moved into a fragment.
    if (replyNoteId) content.dataset.noteId = replyNoteId;
    // Skip code highlighting while streaming. Completion changes the bubble key,
    // so highlight once during the rebuild.
    if (growing && session.noFolder) watchStreamingChecks(content);
    if (growing) { paintStreamingBody(content, view.body); seedReveal(content, view.body, revealPainter(content, session.id, turn)); }
    else content.innerHTML = renderMarkdown(view.body);
    decorateCitations(content, session.id, turn, growing);
    if (!growing) hydrateReplyImages(content, session.id, turn.id);
    if (!growing && session.noFolder) decorateReplyBlocks(content, session.id, turn.id);
    body.append(content);
    replyContent = content;
  }
  // Place sources, mail and files below completed answers as siblings excluded from copying and streaming comparisons. Show files even without body text.
  if (!growing && !running) { const extras = replyExtras(session, turn, session.noFolder && view.body ? replyContent : null, replyFilesDeps, replyContent); if (extras) body.append(extras); }
  // Asynchronous questions arise before blocking questions and appear first.
  // Place pending approvals and both question types after the answer near the bottom for user input.
  // Place resolved cards remaining after the flush directly after the body before pending cards.
  for (const item of settled) body.append(item.el);
  for (const approval of approvals) if (!approval.auto && approval.status === 'pending' && approval.kind !== 'question') body.append(approvalCard(pane, session, turn, approval));
  const asked = asyncQuestionCards(pane, session, turn);
  if (asked) body.append(asked);
  const waits = browserWaitCards(pane, session, turn);
  if (waits) body.append(waits);
  for (const approval of approvals) if (!approval.auto && approval.status === 'pending' && approval.kind === 'question') body.append(approvalCard(pane, session, turn, approval));
  let liveEl: HTMLElement | null = null;
  if (growing) {
    const text = simple && view.body ? '' : view.live ?? '';
    const live = node('div', `nf-live${text ? '' : ' hidden'}`, text);
    live.dataset.role = 'live';
    if (view.live) live.title = view.live;
    if (simple) liveEl = live; else body.append(live);
  }
  // Compact task history already ends with final progress. Show it separately only without a task row.
  const lastEl = !growing && view.last ? node('div', 'nf-last', chatText('chat.progress.last', { last: view.last })) : null;
  if (lastEl && !simple) body.append(lastEl);
  // Collapsed evidence row below the answer shows source and citation counts. List supplied sources even while running.
  const evidence = evidenceLine(session.id, turn, growing);
  if (evidence && !simple) body.append(evidence);
  // Show AI app tool activity immediately below the answer above progress history.
  const appActionList = appActionLines(turn, simple);
  const workDetail: HTMLElement[] = [];
  if (appActionList) { if (simple) workDetail.push(appActionList); else body.append(appActionList); }
  // When the limit card shows the reset time, omit the duplicate red warning.
  const limitShownByCard = turn.failure === 'usage-limit' && Boolean(card) && Boolean(limitResetLabel(turn));
  if (turn.error && !limitShownByCard) { const error = node('div', `message-content message-error${turn.status === 'interrupted' ? ' is-stopped' : ''}`, wireLocal(turn.errorI18n, turn.error)); body.append(error); }
  // Order answer, progress history, then result card or footer. Progress history also includes
  // automatic approval groups without individual rows.
  // Result file chips belong in the result card.
  if (log) {
    if (simple) workDetail.push(log); else body.append(log);
  }
  // In compact mode fold only headerless successful is-quiet cards into the task row.
  // Keep generated image, partial, unverified, failed and interrupted cards outside the bubble.
  const cardInWork = simple && Boolean(card) && card!.classList.contains('is-headless') && card!.classList.contains('is-quiet');
  if (cardInWork) workDetail.push(card!);
  // Show imported terminal tool counts and truncation in expanded compact task history when available, otherwise in the footer.
  const imported = !running && turn.imported && (turn.imported.tools || turn.imported.clipped)
    ? [turn.imported.tools ? chatText('chat.import.tools', { n: turn.imported.tools }) : '', turn.imported.clipped ? chatText('chat.import.clipped') : ''].filter(Boolean).join(' ') : '';
  // In compact mode move evidence, final progress and import notices to the task row end when present. Otherwise retain their positions.
  // For completed requests show only the changed file count when collapsed and list names first when expanded. Omit while running.
  const filesList = shownFiles.length ? changedFilesList(shownFiles, { openFile: (path, opener) => openWorkFile(session, turn, path, opener), bindMenu: (button, path) => workFileMenus.set(button, { target: { sessionId: session.id, turnId: turn.id, resultPath: path }, path, open: () => openWorkFile(session, turn, path, button) }), open: workFilesOpen(session.id, turn.id), onToggle: open => setWorkFilesOpen(session.id, turn.id, open) }, turn, session.projectPath) : null;
  const workCard = simple ? workCardDetail(session, turn) : null;
  if (workCard) workDetail.unshift(workCard);
  const hasWorkLine = simple;
  if (hasWorkLine) {
    if (evidence) workDetail.push(evidence);
    if (lastEl) workDetail.push(lastEl);
    if (imported) workDetail.push(node('p', 'lair-inline-note', imported));
  } else {
    if (evidence) body.append(evidence);
    if (lastEl) body.append(lastEl);
  }
  const work = simple ? workGroup(session, turn, liveEl, [...(filesList ? [filesList] : []), ...workDetail], { elapsed: finishedElapsed(turn), files: shownFiles.length, partial: filesPartial(turn, shownFiles), refs: !liveEl && hasWorkLine ? evidenceRefCount(turn) : 0, open: logOpen(session.id, turn.id, pane.id), statusEls: liveEl ? workStatusEls(turn) : undefined, outcome: liveEl ? undefined : turn.status === 'completed' ? 'ok' : turn.status === 'failed' ? 'error' : undefined }) : null;
  if (work) {
    const pending = Array.from(body.querySelectorAll<HTMLElement>(':scope > .lair-approval.is-pending, :scope > .lair-async-questions:has(.is-pending), :scope > .lair-browser-waits:has(.is-pending)'));
    if (card && !cardInWork && turn.status === 'failed') pending.push(card);
    attachProgress(pane, session, turn, delegations, work, pending, {
      openImages: openResultImages,
      cards: delegationCards, approvalLine, startDelegationTicker, viewedImageSlot, file: openWorkFile, log: (open, opener) => setLogOpen(session.id, turn.id, open, { paneId: pane.id, group: work, opener }), name: progressDelegationName,
    });
    body.prepend(work);
  }
  if (card && !cardInWork && !(work && turn.status === 'failed')) body.append(card);
  // Show memories saved at the user's word below the result card, or directly below the answer without one.
  const savedMemory = memorySavedLines(session, turn);
  if (savedMemory) body.append(savedMemory);
  // For successful headerless cards put elapsed time and progress controls at bottom left.
  const tail = (!card || card.classList.contains('is-headless')) && !running && !work ? tailLine(pane.id, session, turn, Boolean(card)) : null;
  if (turn.persistenceError) {
    body.append(node('p', 'lair-inline-error', chatText('chat.persistence.failed', { error: turn.persistenceError })));
  }
  if (!running) {
    // Group timestamp and usage on one line at the footer's left when present. Wrap the right group on narrow screens.
    const time = timeElement(turn.completedAt || turn.createdAt);
    const meta = usageMeta(turn);
    if (tail || time || meta) {
      const foot = node('div', 'tl-foot');
      if (tail) foot.append(tail);
      if (time || meta) {
        const right = node('div', 'tl-foot-meta');
        if (time) right.append(time);
        if (time && meta) right.append(node('span', 'tl-foot-sep', '·'));
        if (meta) right.append(meta);
        foot.append(right);
      }
      body.append(foot);
    }
    // Imported terminal answers show tool counts only and one notice for text truncated at the limit.
    if (imported && !hasWorkLine) body.append(node('p', 'lair-inline-note', imported));
    // Omit for failed, interrupted or unknown outcomes.
    // Their result cards handle resending.
    const actions = turn.status === 'completed' ? replyActions(pane, session, turn, displayText(full)) : null;
    if (actions) body.append(actions);
  }
  message.append(body);
  return message;
}

// Store last rendered block HTML and node lists per streaming body in a WeakMap outside DOM attributes.
// For single top-level ol or ul blocks cache the list, tag and attribute signature, children and strings (li outerHTML or marked text).
// at indexes the list in its block. pads holds surrounding whitespace text such as Marked's trailing newline.
type StreamingListMemo = { list: HTMLElement; sig: string; items: ChildNode[]; keys: string[]; at: number; pads: string[] };
const streamingBodyMemo = new WeakMap<HTMLElement, { blocks: string[]; nodes: ChildNode[][]; lists: Array<StreamingListMemo | null> }>();

/** Cache a single list surrounded only by whitespace text nodes, otherwise return null. */
function streamingListMemo(group: ChildNode[]): StreamingListMemo | null {
  const at = group.findIndex(child => child.nodeType === 1);
  if (at < 0) return null;
  const list = group[at];
  if (!(list instanceof HTMLElement) || (list.tagName !== 'OL' && list.tagName !== 'UL')) return null;
  const pads: string[] = [];
  for (let i = 0; i < group.length; i++) {
    if (i === at) continue;
    const other = group[i];
    if (other.nodeType !== 3 || (other.textContent ?? '').trim() !== '') return null;
    pads.push(other.textContent ?? '');
  }
  const sig = list.tagName + Array.from(list.attributes).map(attr => `\u0000${attr.name}=${attr.value}`).join('');
  const items = Array.from(list.childNodes);
  const keys = items.map(item => item instanceof HTMLElement ? item.outerHTML : `\u0001${item.nodeType}:${item.textContent ?? ''}`);
  return { list, sig, items, keys, at, pads };
}

/**
 * Render streaming answers by top-level token blocks. Retain nodes for identical leading strings
 * and rebuild only from the first changed block onward.
 * If both first differing blocks contain one list with matching tag and attributes, retain the list and identical leading li nodes.
 * Rebuild entirely if cache is absent or body children changed externally. For mismatched list children rebuild only that block.
 * Postprocessors such as decorateCitations skip growing answers. Replacing whole li nodes after completion triggers list child checks.
 * Inner li edits escape detection, but postprocessing is idempotent and completed answers leave this path.
 */
function paintStreamingBody(content: HTMLElement, body: string) {
  const memo = streamingBodyMemo.get(content);
  const blocks = renderMarkdownBlocks(body, { streaming: true, previousBlocks: memo?.blocks });
  const children = content.childNodes;
  let kept: ChildNode[][] = [];
  let keptLists: Array<StreamingListMemo | null> = [];
  let same = 0;
  const template = document.createElement('template');
  if (memo) {
    const flat = memo.nodes.flat();
    if (flat.length === children.length && flat.every((child, index) => children[index] === child)) {
      while (same < blocks.length && same < memo.blocks.length && blocks[same] === memo.blocks[same]) same++;
      kept = memo.nodes.slice(0, same);
      keptLists = memo.lists.slice(0, same);
      let rest = same;
      const old = same < blocks.length && same < memo.blocks.length ? memo.lists[same] : null;
      if (old && old.list.childNodes.length === old.items.length && old.items.every((item, i) => old.list.childNodes[i] === item)) {
        template.innerHTML = blocks[same];
        const fresh = streamingListMemo(Array.from(template.content.childNodes));
        if (fresh && fresh.list.tagName === old.list.tagName && fresh.sig === old.sig
          && fresh.at === old.at && fresh.pads.length === old.pads.length && fresh.pads.every((pad, i) => pad === old.pads[i])) {
          // Keep surrounding whitespace nodes too. memo.nodes[same] follows body child order.
          let common = 0;
          while (common < fresh.keys.length && common < old.keys.length && fresh.keys[common] === old.keys[common]) common++;
          for (let i = common; i < old.items.length; i++) old.items[i].remove();
          old.list.append(...fresh.items.slice(common));
          kept.push(memo.nodes[same]);
          keptLists.push({ list: old.list, sig: old.sig, items: [...old.items.slice(0, common), ...fresh.items.slice(common)], keys: fresh.keys, at: old.at, pads: old.pads });
          rest = same + 1;
        }
      }
      for (const group of memo.nodes.slice(rest)) for (const child of group) child.remove();
      same = rest;
    }
  }
  // Without a reusable prefix (missing or invalid cache or changed first block), clear all remaining children and rebuild.
  if (same === 0) content.replaceChildren();
  for (let index = same; index < blocks.length; index++) {
    template.innerHTML = blocks[index];
    const group = Array.from(template.content.childNodes);
    kept.push(group);
    keptLists.push(streamingListMemo(group));
    content.append(template.content);
  }
  streamingBodyMemo.set(content, { blocks, nodes: kept, lists: keptLists });
}

/** Render the revealed prefix and hide the body when empty. */
function revealPainter(content: HTMLElement, sessionId: string, turn: Turn): (text: string) => void {
  return text => { paintStreamingBody(content, text); decorateCitations(content, sessionId, turn, true); content.classList.toggle('hidden', !text); };
}

/**
 * Preserve the bubble and update only body and progress contents. Return false if either element is absent.
 * Only called while growing, so skip code highlighting.
 */
function patchReply(message: HTMLElement | undefined, view: TurnDisplay, turn: Turn, sessionId: string, pane: Pane): boolean {
  const content = message?.querySelector<HTMLElement>(':scope > .message-body > [data-role="reply"]');
  const live = message?.querySelector<HTMLElement>(':scope > .message-body [data-role="live"]');
  if (!content || !live) return false;
  // Set received text as the target. reply-reveal.ts renders it incrementally each frame.
  const scroller = message?.closest<HTMLElement>('.chat-container') ?? null;
  pushReveal(content, view.body, revealPainter(content, sessionId, turn), scroller ? {
    scroller,
    active: () => pane.follow && pane.sentPin?.known !== null,
    setTop: top => { pane.followTop = top; },
    release: () => { pane.follow = false; },
  } : null);
  // Skip identical text to avoid recalculating line wrapping for every chunk.
  // Current status from work-status.ts fills the task row even without progress text, preventing a lone arrow.
  const liveText = answerDetail() === 'simple' && view.body ? '' : view.live || '';
  if (live.textContent !== liveText) { live.textContent = liveText; live.title = liveText; }
  live.classList.toggle('hidden', !liveText);
  const workLine = live.closest('.work-group')?.querySelector<HTMLElement>('.work-line.is-running') ?? null;
  if (workLine) syncWorkLine(workLine);
  const log = message?.querySelector<HTMLElement>('.tool-log-wrapper > .tool-log');
  if (log) paintCollected(log, turn);
  return true;
}

/** Capture today's key at renderMessages entry for skip checks and history keys, outside shared. turnEntry reads it directly for header keys. */
let renderDay = '';

/** Request group includes date divider, request bubble (received bubble for delegation results alone), handoff and delegation notices and follow-ups. */
function headNodes(pane: Pane, session: Session, turn: Turn, divider: boolean, cancelBody: boolean): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  if (divider) {
    const line = node('div', 'date-divider');
    line.dataset.dateKey = dateKey(turn.createdAt);
    line.append(node('span', '', dateLabel(turn.createdAt)));
    nodes.push(line);
  }
  // Top notice for sessions imported from external terminals
  if (session.externalThread && session.turns[0]?.id === turn.id) {
    nodes.push(node('div', 'message-plan-of lair-continuation-note', `${chatText(session.externalThread.mode === 'same' ? 'chat.import.noteSame' : 'chat.import.noteFork')}${session.externalThread.omittedBefore ? ` ${chatText('chat.import.omitted')}` : ''}`));
  }
  // Add a short caption above AI instructions sent on restart.
  if (turn.continuation) nodes.push(node('div', 'message-plan-of lair-continuation-note', chatText('chat.continuation.note')));
  // If this request started in a new worktree, show a notice above the bubble even with collapsed progress.
  const started = turn.activity?.find(entry => entry.kind === 'notice' && (entry.titleI18n?.key.startsWith('wireWork.worktree.') || isWorktreeStartNotice(entry.title)));
  if (started) nodes.push(node('div', 'message-plan-of lair-continuation-note lair-worktree-note', wireLocal(started.titleI18n, started.title)));
  // Switch between sessions branching from the same request with the i/n row.
  nodes.push(...branchSwitchers(pane, session, turn));
  // On the first real branch request, report inputs that could not be restored.
  if (session.branch?.missing?.length && session.turns.find(item => !copiedTurn(item))?.id === turn.id) {
    nodes.push(node('div', 'message-plan-of lair-continuation-note', chatText('chat.branch.missing', { items: session.branch.missing.join(', ') })));
  }
  // Replace the bubble with the edit-and-resend editor while open.
  const editor = requestEditor(session, turn);
  if (editor) { nodes.push(editor); }
  const from = turn.sentFrom;
  const source = turn.requestSource;
  const reports = source?.result?.length ? source.result : deliverySources(session, turn.delivery?.delegationIds);
  const message: RequestSource | undefined = source?.message ?? (deliveryOnly(turn) || turn.merged?.length ? undefined
    : from?.via === 'ai' ? { kind: 'session', id: from.turnId, sessionId: from.sessionId, senderTitle: from.sessionTitle, title: '' }
    : from?.via === 'remote' && from.ai ? { kind: 'session', id: '', senderTitle: [from.deviceName, from.ai.sessionTitle].filter(Boolean).join(' · '), title: '' }
    : from?.via === 'local' && from.scheduled ? { kind: 'schedule', id: session.scheduled?.scheduleId ?? '', title: session.scheduled?.name ?? '' } : undefined);
  const anchor = { messageId: turn.id, createdAt: turn.createdAt, chainCount: from?.via === 'ai' ? from.chainCount : undefined };
  const progress = () => jumpToRequestProgress(pane, turn.id, turn.id);
  const sourced = turn.merged?.filter(item => item.requestSource?.message) ?? [];
  let bubble: HTMLElement | undefined;
  let sourceBubble: HTMLElement | undefined;
  if (!editor && sourced.length && turn.merged) {
    for (const item of sourced) {
      const card = requestSourceCard(item.requestSource!.message!, item.text, {
        progress, messageId: item.id, createdAt: item.createdAt, copyable: true,
      });
      nodes.push(card);
      if (item.id === turn.id) sourceBubble = card;
    }
    const human = turn.merged.filter(item => !item.requestSource?.message);
    if (human.length || turn.attachments?.length) {
      bubble = userMessage(pane, session, { ...turn, prompt: human.map(item => item.text).filter(Boolean).join('\n\n') }, !human.length);
      if (human[0]) bubble.dataset.msgId = human[0].id;
      else if (sourced[0].id === turn.id) delete bubble.dataset.msgId;
      nodes.push(bubble);
    }
    bubble ??= nodes.at(-1);
  } else if (message) {
    bubble = requestSourceCard(message, turn.prompt, { ...anchor, progress });
    if (!editor) nodes.push(bubble);
    if (!editor && turn.attachments?.length) {
      const attachments = userMessage(pane, session, turn, true);
      delete attachments.dataset.msgId;
      nodes.push(attachments);
    }
  } else if (!deliveryOnly(turn)) {
    bubble = userMessage(pane, session, turn);
    if (!editor) nodes.push(bubble);
  }
  if (bubble && copiedTurn(turn)) bubble.title = chatText(turn.imported ? 'chat.import.request' : 'chat.branch.copiedRequest');
  // Offer rewind to before this request. Explain unavailable rewind in the bubble tooltip.
  if (!editor && !deliveryOnly(turn)) {
    // Temporary sessions lack checkpoints and branches. Omit rewind, edit and alternative model actions.
    // Sent message cancellation remains available, so render only that button for temporary sessions.
    const actions = session.temporary ? (cancelBody ? cancelOnlyActions(session, { turnId: turn.id }) : null) : requestActions(session, turn, cancelBody);
    if (actions) {
      const target = bubble?.dataset.msgId ? bubble : sourceBubble;
      if (target) nodes.splice(nodes.indexOf(target) + 1, 0, actions);
      else nodes.push(actions);
    }
    else if (!session.temporary) { const why = restoreAvailability(session, turn); if (bubble && !why.ok && why.why) bubble.title = why.why; }
  }
  // Show execution location and side-by-side viewing above alternative model branch results.
  const compare = compareRow(pane, session, turn);
  if (compare) nodes.push(compare);
  const handoff = handoffNote(session, turn);
  if (handoff) nodes.push(handoff);
  if (turn.delivery && !deliveryOnly(turn)) {
    nodes.push(node('p', 'lair-inline-note lair-handoff-note', deliveryLabel(session, turn.delivery.delegationIds, 'sentWith', '', turn.delivery.childIds)));
  }
  if (reports.length) {
    const [result, ...results] = reports;
    nodes.push(requestSourceCard(result, async () => (await window.lair.readDelivery(session.id, turn.id)).text, {
      createdAt: turn.createdAt, ...(bubble ? {} : anchor), results, ...sourceResultActions(pane, session),
      openOriginal: button => openDelivery(session, turn, button),
    }));
  }
  return nodes;
}

// For older requests without saved provenance, build the same menu from the referenced delivery record.
function deliverySources(session: Session, ids?: string[]): RequestSource[] {
  return (ids ?? []).map(id => {
    const child = session.childResults?.find(entry => entry.id === id);
    const item = !child && session.delegations?.find(entry => entry.id === id);
    return { kind: 'delegation-result', id, sessionId: child?.childSessionId ?? (item ? session.id : undefined),
      title: child?.childTitle || (item ? progressDelegationName(item) : chatText('chat.source.delegation-result')) };
  });
}

function sourceResultActions(pane: Pane, session: Session) {
  const lookup = (source: RequestSource) => source.sessionId === session.id
    ? session.delegations?.find(item => item.id === source.id)
      ?? pane.anchorRecords?.delegations.find(item => item.id === source.id)
    : undefined;
  return {
    async resultBody(source: RequestSource, raw: () => Promise<string>) {
      const item = lookup(source);
      if (item?.hasResult) return (await window.lair.readDelegation(session.id, item.id)).result ?? '';
      const child = session.childResults?.find(entry => entry.id === source.id);
      if (child && 'chars' in child && typeof child.chars === 'number' && child.chars) return (await raw()).slice(-child.chars);
      // Even without original branch delegation history, show forwarding rules only in the source viewer.
      if (!item && !child && source.sessionId) return (await window.lair.readDelegation(source.sessionId, source.id)).result ?? '';
      return '';
    },
    resultStatus: (source: RequestSource) => lookup(source)?.status,
    openResult(source: RequestSource, button: HTMLElement) {
      const delegation = lookup(source);
      if (delegation) openDelegation(session, delegation, button);
      else if (source.sessionId && sessionExists(source.sessionId)) followChatLink(source.sessionId);
      else toast(chatText('chat.history.notFound'));
    },
  };
}

/** Render delegation result instructions as received bubbles and other follow-ups as user bubbles. */
function steerNode(pane: Pane, session: Session, turn: Turn, steer: Steer, ids: string[], cancel: boolean): HTMLElement[] {
  const [result, ...results] = steer.requestSource?.result?.length
    ? steer.requestSource.result.filter(source => !steer.delivery || ids.includes(source.id))
    : deliverySources(session, ids);
  const source = result ?? steer.requestSource?.message;
  if (source) {
    const running = active(turn.status);
    const engine = engineDisplayName(engineIdOf(turn.execution?.engine));
    const raw = steer.delivery ? async () => (await window.lair.request({ kind: 'delegation-steer-text', sessionId: session.id, turnId: turn.id, steerId: steer.id })).text : steer.text;
    const card = requestSourceCard(source, raw, { messageId: `steer:${steer.id}`, createdAt: steer.createdAt, copyable: !steer.delivery,
      progress: () => jumpToRequestProgress(pane, turn.id, `steer:${steer.id}`),
      openOriginal: steer.delivery ? button => openSteerDelivery(session, turn, steer, button) : undefined,
      results, ...sourceResultActions(pane, session),
    });
    const nodes = [card];
    const status = steerStatusNote(steer, running, engine);
    if (status) card.append(status);
    else if (ids.length && !steer.cancelled) card.append(node('p', 'lair-inline-note', deliveryLabel(session, ids, 'steer', steerStateText(steer.status))));
    else if (steerProgress(steer, running)) card.append(node('p', 'lair-inline-note', steerProgress(steer, running)));
    if (cancel) nodes.push(cancelOnlyActions(session, { turnId: turn.id, steerId: steer.id }, running));
    if (steer.attachments?.length) {
      const attachments = steerMessage(session.id, turn.id, { ...steer, text: '' }, running, engine, true);
      attachments.querySelector('.lair-inline-note')?.remove();
      delete attachments.dataset.msgId;
      nodes.push(attachments);
    }
    return nodes;
  }
  if (steer.delivery) return [];
  const bubble = steerMessage(session.id, turn.id, steer, active(turn.status), engineDisplayName(engineIdOf(turn.execution?.engine)), true);
  // Append actions immediately after cancellable instruction bubbles. The shared menu triggers these buttons.
  return cancel ? [bubble, cancelOnlyActions(session, { turnId: turn.id, steerId: steer.id }, active(turn.status))] : [bubble];
}

/** TurnNodes with cached fragments keyed by stable ID, each storing a key and element. */
type PieceNodes = TurnNodes & { pieces?: Map<string, { key: string; nodes: HTMLElement[] }> };

type Segment = Array<{ kind: 'notes'; notes: TurnDisplay['notes'] } | { kind: 'cards'; items: Delegation[] }>;

/**
 * Sort follow-ups by time. Traverse updates by start time and delegations by creation time in their original list orders,
 * assigning each before the first later instruction. Segment k, where k counts instructions, holds the rest.
 */
/** Sort instructions chronologically and return the segment preceding the next instruction after at. Use the instruction count for trailing or unknown times. */
function steerPlace(turn: Turn) {
  const time = (value: string | undefined) => { const parsed = Date.parse(value ?? ''); return Number.isNaN(parsed) ? Infinity : parsed; };
  const steers = (turn.steers ?? []).map((steer, index) => ({ steer, index, at: time(steer.createdAt) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1)).map(item => item.steer);
  const stamps = steers.map(steer => time(steer.createdAt));
  const place = (at: number) => { const found = at === Infinity ? -1 : stamps.findIndex(stamp => stamp > at); return found < 0 ? steers.length : found; };
  return { steers, stamps, place, time };
}

function steerLayout(turn: Turn, notes: TurnDisplay['notes'], delegations: Delegation[]) {
  const { steers, stamps, time } = steerPlace(turn);
  const started = new Map<string, string | undefined>();
  if (notes.length) {
    for (const item of turn.activity ?? []) if (!started.has(item.id)) started.set(item.id, item.startedAt);
  }
  const noteTimes = notes.map(note => time(started.get(note.id)));
  const cardTimes = delegations.map(item => time(item.createdAt));
  const segments: Segment[] = steers.map(() => []);
  // If the next item follows the instruction, defer subsequent items too. Preserve list order even with reversed timestamps.
  let n = 0, c = 0;
  for (const [index, stamp] of stamps.entries()) {
    const segment = segments[index];
    while (noteTimes[n] < stamp || cardTimes[c] < stamp) {
      const last = segment.at(-1);
      if (noteTimes[n] < stamp && (c === cardTimes.length || noteTimes[n] <= cardTimes[c])) {
        if (last?.kind === 'notes') last.notes.push(notes[n++]);
        else segment.push({ kind: 'notes', notes: [notes[n++]] });
      } else {
        if (last?.kind === 'cards') last.items.push(delegations[c++]);
        else segment.push({ kind: 'cards', items: [delegations[c++]] });
      }
    }
  }
  return { steers, segments, movedNotes: n, movedCards: c };
}

/**
 * Each turn groups request content, answer bubble, delegation cards and subsequent compaction rows. Reuse elements with unchanged keys.
 * Include only values read by request elements so the request bubble survives streaming and completion.
 * Only disconnection and restart affect request UI state. Patch the answer body alone when only visible text grows.
 */
function turnEntry(pane: Pane, session: Session, turn: Turn, shared: string, divider: boolean, after: Compaction[], delegations: Delegation[],
  cachedNodes: TurnNodes | undefined, cancelTarget: SendCancelTarget | undefined): PieceNodes {
  const cached = cachedNodes as PieceNodes | undefined;
  // Compute cancellation target once per chat render. Include it in the header key for body targets or the matching instruction fragment key.
  const cancelBody = cancelTarget?.turnId === turn.id && !cancelTarget.steerId;
  // Only headers containing date dividers need today's key because relative date labels freeze on creation.
  const headKey = JSON.stringify([session.id, app.backendUnavailable, app.restarting, divider, divider ? renderDay : null, turn.id, turn.createdAt, turn.prompt, turn.attachments, (turn.attachments ?? []).map(item => pane.documents?.[item.id]),
    turn.delivery, turn.handoff, turn.continuation, turn.recovery, turn.autoContinue, turn.execution?.engine,
    turn.checkpoint, session.projectPath, session.worktreeId, restoreBusy(session.id), turn.copiedFrom, turn.imported, session.turns[0]?.id === turn.id ? [session.externalThread?.mode, session.externalThread?.omittedBefore] : null, branchSwitchKey(session, turn), editingKey(session, turn),
    sentFromKey(turn), turn.merged?.map(item => item.requestSource?.message), turn.requestSource?.message, turn.requestSource?.result, turn.requestSource?.message?.kind === 'schedule' ? inputOpen() : null, cancelBody,
    // Include running state because the alternative model action appears only after execution ends.
    active(turn.status),
    session.turns.find(item => !copiedTurn(item))?.id === turn.id ? session.branch : null]);
  // Close path menus from follow-up bubbles in discarded headers as for answers.
  if (cached && cached.head.key !== headKey) closeCardMenuIn(cached.head.nodes);
  const head = cached?.head.key === headKey ? cached.head : { key: headKey, nodes: headNodes(pane, session, turn, divider, cancelBody) };
  // Sync reused headers in newly visible panes with expansion changes made elsewhere while hidden.
  if (turn.continuation && head === cached?.head) syncContinuation(head.nodes, turn.id);
  // Pending approval responses and errors include request IDs in JSON keys containing session, request, attempt and approval IDs.
  const responding = [...app.responding].filter(item => item.includes(turn.id));
  const errors = [...app.approvalErrors].filter(([item]) => item.includes(turn.id));
  // Exclude answer and progress text from keys. Include only derived layout flags for bubble, body and hidden trailing description.
  const full = shownView(turn);
  const growing = replyGrowing(turn);
  // Include the last update omitted for matching a streaming answer in segmentation, matching narration.ts.
  const items = turn.activity ?? [];
  const textOf = (item: { detail?: string; title: string }) => item.detail || item.title;
  // Only the last non-progress update can match the answer. Compute this even without follow-ups.
  const lastNote = narrationOn(turn) ? [...items].reverse().find(item => item.kind === 'note' && !item.progressOnly) : undefined;
  const same = lastNote && !lastNote.truncated && textOf(lastNote).trim() === (turn.reply ?? '').trim() ? lastNote : undefined;
  // Exclude short pre-tool descriptions folded into progress by narration.ts foldsAsProgress.
  const sameText = same && !foldsAsProgress(turn, same) ? splitProgress(textOf(same), false).body : '';
  let layoutNotes = full.notes;
  if (turn.steers?.length && same && sameText.trim() && !full.notes.some(note => note.id === same.id)) {
    const order = (id: string) => items.findIndex(item => item.id === id);
    const at = full.notes.findIndex(note => order(note.id) > order(same.id));
    layoutNotes = [...full.notes];
    layoutNotes.splice(at < 0 ? layoutNotes.length : at, 0, { id: same.id, text: sameText, truncated: false });
  }
  // Skip segmentation without follow-ups.
  const layout = turn.steers?.length ? steerLayout(turn, layoutNotes, answerDetail() === 'simple' ? [] : delegations) : null;
  const bodyMoved = Boolean(same && layout?.segments.some(segment => segment.some(part => part.kind === 'notes' && part.notes.some(note => note.id === same.id))));
  const movedNotes = (layout?.movedNotes ?? 0) - (bodyMoved ? 1 : 0);
  const view = bodyMoved ? { ...full, body: '' } : full;
  const text = viewText(view);
  const replyNoteId = same && !bodyMoved ? same.id : undefined;
  // Only the last request can show restart. Its restart history and progress control the button.
  const restartKey = turn.id === session.turns.at(-1)?.id ? [app.restartBusy.has(session.id), turn.restartAsk ? [turn.restartAsk.id, turn.restartAsk.state] : null,
    (session.compactions ?? []).filter(item => item.restart && item.afterTurnId === turn.id).map(item => item.status)] : null;
  // Exclude logOpen because toggling updates the DOM directly. Rebuilding the bubble would remove the focused button.
  // Render from saved state and sync cached elements via followActivityLogs.
  // Exclude running plan step states and results. Patch changed rows below via approvalsKey and patchPlanCards.
  // Include only async question IDs and collapse decisions. Selections and input must preserve the bubble.
  const unified = answerDetail() === 'simple';
  const restCards = unified ? [] : delegations.slice(layout?.movedCards ?? 0);
  const replyKey = JSON.stringify([shared, { ...turn, reply: undefined, progress: undefined, steers: undefined, requestSource: undefined, approvals: approvalsKey(turn.approvals), asyncQuestions: undefined }, asyncQuestionKey(session, turn), Boolean(turn.reply),
    // During streaming patch body presence and progress in place. Include public updates in the key.
    growing ? null : [Boolean(view.body), view.last ?? null], view.notes.slice(movedNotes), bodyMoved, narrationOn(turn) ? null : replyTailNoteId(turn),
    responding, errors, restartKey, session.branch?.kind === 'compare' ? session.branch.compare : null,
    // Rebuild only answer fragments whose result file expansion changed.
    cardExpansionKey(turn.id), answerDetail(),
    // Per-request limit time, continuation row and alternative account button, or null if inapplicable
    recoveryKey(session, turn), unified && session.turns.at(-1)?.id === turn.id,
    unified ? reportedChildren(session, turn)?.map(r => [r.id, r.kind, r.deliveredTurnId, r.droppedAt]) : null,
    unified && delegations.length ? progressKey(pane, session, delegations, delegationKey) : null,
    // Rebuild the task row when its read-only budget card changes, including verification state.
    answerDetail() === 'simple' ? turnWorkCard(session, turn) : null,
    // Include follow-up times for resolved cards so a new instruction moves earlier cards out of the answer into the preceding fragment.
    turn.steers?.length && (turn.approvals?.some(item => item.status !== 'pending') || turn.browser?.waits?.some(item => item.state !== 'waiting')) ? turn.steers.map(steer => steer.createdAt) : null]);
  // Finish revealing remaining text before switching to completed rendering to prevent the tail appearing all at once.
  const held = !growing && cached && holdForReveal(cached.reply.nodes[0]?.querySelector<HTMLElement>(':scope > .message-body > [data-role="reply"]'), () => {
    // Skip recomputation if the pane discarded this bubble for history or another session.
    if (pane.turnNodes.get(turn.id)?.reply !== cached.reply) return;
    // Invalidate the match because renderMessages inputs and key survive reveal completion. Clearing the key would discard all request fragments.
    pane.renderedInputs = null; pane.renderedKey &&= ' ';
    scheduleRender();
  });
  let reply = held ? cached.reply : cached?.reply.key === replyKey ? cached.reply : undefined;
  if (reply && reply.text !== text) reply = growing && patchReply(reply.nodes[0], view, turn, session.id, pane) ? { ...reply, text } : undefined;
  if (!reply) {
    // Close context menus from app feature cards and activity rows in discarded bubbles.
    if (cached) {
      closeCardMenuIn(cached.reply.nodes);
      for (const old of cached.reply.nodes) closeContextMenuIn(old, '.work-group');
      // Also close command and file approval menus (.lair-approval) when discarding their bubble.
      for (const old of cached.reply.nodes) closeContextMenuIn(old, '.lair-approval[data-attempt-id]');
    }
    const message = assistantMessage(pane, session, turn, movedNotes, bodyMoved, replyNoteId, delegations);
    reply = { key: replyKey, text, nodes: message ? [message] : [] };
  } else {
    patchPlanCards(reply.nodes[0], turn);
    // Update matching answer IDs on reused elements outside the key to avoid rebuilding after every message even without follow-ups.
    const content = reply.nodes[0]?.querySelector<HTMLElement>(':scope > .message-body > [data-role="reply"]');
    if (content && content.dataset.noteId !== replyNoteId) { if (replyNoteId) content.dataset.noteId = replyNoteId; else delete content.dataset.noteId; }
  }
  const tailCards = restCards;
  const proposals = settingsProposalsOf(session, turn.id);
  const tailKey = JSON.stringify([shared, after, delegationKey(session, tailCards), settingsProposalKey(session, proposals), Boolean(pane.anchor)]);
  const tail = cached?.tail.key === tailKey ? cached.tail
    : { key: tailKey, nodes: [...delegationCards(session, tailCards), ...settingsProposalCards(session, proposals), ...after.map(item => compactionRow(session, item, pane))] };
  const pieces = new Map<string, { key: string; nodes: HTMLElement[] }>();
  const middle: HTMLElement[] = [];
  if (layout) {
    // Reuse fragment elements by stable ID and matching key.
    const piece = (id: string, pieceKey: unknown, build: () => HTMLElement[]) => {
      const key = JSON.stringify(pieceKey);
      const old = cached?.pieces?.get(id);
      // Close menus opened from discarded fragments, including path links in earlier updates.
      if (old && old.key !== key) closeCardMenuIn(old.nodes);
      const entry = old?.key === key ? old : { key, nodes: build() };
      pieces.set(id, entry);
      middle.push(...entry.nodes);
      return entry;
    };
    const engine = engineDisplayName(engineIdOf(turn.execution?.engine));
    const startOf = activityStart(turn);
    // Key resolved approvals by state and content except running plan steps patched below. Key waits by value.
    const cardsKey = (cards: SettledCard[]) => cards.map(item => item.approval ? approvalsKey([item.approval]) : item.wait);
    const slots = settledSlots(turn);
    const delivered = new Set(turn.delivery?.delegationIds);
    layout.steers.forEach((steer, index) => {
      // Place resolved cards in the first update fragment starting after their response time. Put leftovers separately just before the instruction.
      const cards = slots[index];
      for (const part of layout.segments[index]) {
        if (part.kind === 'notes') {
          const last = startOf(part.notes.at(-1)!.id);
          const mine = cards.splice(0, cards.filter(item => item.at < last).length);
          const entry = piece(`${turn.id}:notes:${part.notes[0].id}`, [part.notes, growing, turn.evidence, cardsKey(mine), mine.length ? [shared, responding, errors] : null], () => [notesPiece(pane, session, turn, part.notes, mine)]);
          // Patch only changed running plan rows in reused fragments as in answer bubbles because keys omit these steps.
          if (mine.length) patchPlanCards(entry.nodes[0], turn);
        } else piece(`delegations:${turn.id}:${part.items[0].id}`, [shared, delegationKey(session, part.items)], () => delegationCards(session, part.items, part.items[0].id));
      }
      if (cards.length) patchPlanCards(piece(`settled:${steer.id}`, [shared, cardsKey(cards), responding, errors], () => [settledPiece(pane, session, turn, steer.id, cards)]).nodes[0], turn);
      const cancelSteer = cancelTarget?.turnId === turn.id && cancelTarget.steerId === steer.id;
      const ids = steerDeliveryIds(steer, delivered, session.delegations, pane.anchorRecords?.delegations);
      if (!steer.cancelled && steer.status === 'delivered') {
        for (const id of ids) delivered.add(id);
      }
      piece(`steer:${steer.id}`, [steer, active(turn.status), engine, session.id, ids, app.backendUnavailable, app.restarting, cancelSteer, session.noFolder === true],
        () => steerNode(pane, session, turn, steer, ids, cancelSteer));
    });
  }
  return { head, reply, tail, pieces, nodes: [...head.nodes, ...middle, ...reply.nodes, ...tail.nodes] };
}

/**
 * Top bar shows offscreen request count and controls to load more or return to recent requests.
 * Keep it a sibling outside .messages to isolate it from body redraws.
 */
function syncHistoryBar(pane: Pane, messages: HTMLElement, hidden: number) {
  const host = messages.parentElement;
  if (!host) return;
  let bar = host.querySelector<HTMLElement>(':scope > [data-role="history-hide-bar"]');
  // Always offer return to recent requests while viewing history.
  const anchored = Boolean(pane.anchor);
  const expanded = anchored || pane.turnLimit > TURN_WINDOW;
  if (hidden <= 0 && !expanded) { bar?.remove(); return; }
  if (!bar) {
    bar = node('div', 'session-history-hide-bar');
    bar.dataset.role = 'history-hide-bar';
    host.insertBefore(bar, messages);
  }
  // Keep buttons stable during clicks while streaming if hidden count and expansion are unchanged.
  const barKey = `${hidden}:${expanded}:${anchored}`;
  if (bar.dataset.key === barKey) return;
  bar.dataset.key = barKey;
  const text = node('span', 'session-history-hide-text');
  if (hidden > 0) text.append(...strongCount(chatText('chat.history.older', { n: hidden, count: COUNT_MARK }), hidden.toLocaleString(uiLocale())));
  else text.append(chatText('chat.history.allSeen'));
  const actions = node('span', 'lair-history-actions');
  if (hidden > 0) {
    const more = node('button', 'btn btn-ghost session-history-restore', hidden > TURN_WINDOW ? chatText('chat.history.moreN', { n: TURN_WINDOW }) : chatText('chat.history.all'));
    more.type = 'button';
    // Earlier requests are absent from received state. Expand the window and reload before rendering, extending history upward when active.
    more.addEventListener('click', () => pressMore(pane, 'top', async () => {
      if (pane.anchor) { await extendAnchor(pane, -1); return; }
      setTurnWindow(pane, pane.turnLimit + TURN_WINDOW); pane.follow = false; await refreshPane(pane);
    }));
    historyGroup.paint(pane.id, 'top', more);
    actions.append(more);
  }
  if (expanded) {
    const recent = node('button', 'btn btn-ghost session-history-restore', chatText('chat.history.recentN', { n: TURN_WINDOW }));
    recent.type = 'button';
    recent.addEventListener('click', () => showRecent(pane));
    actions.append(recent);
  }
  bar.replaceChildren(text, actions);
}

/**
 * Below history show later request count and controls for 30 more or only the latest 30.
 * Reuse top bar components and message templates as a following sibling outside .messages.
 */
function syncNextBar(pane: Pane, messages: HTMLElement, after: number) {
  const host = messages.parentElement;
  if (!host) return;
  let bar = host.querySelector<HTMLElement>(':scope > [data-role="history-next-bar"]');
  if (!pane.anchor || after <= 0) { bar?.remove(); return; }
  if (!bar) {
    bar = node('div', 'session-history-hide-bar is-after');
    bar.dataset.role = 'history-next-bar';
    messages.after(bar);
  }
  const barKey = String(after);
  if (bar.dataset.key === barKey) return;
  bar.dataset.key = barKey;
  const text = node('span', 'session-history-hide-text');
  text.append(...strongCount(chatText('chat.history.after', { n: after, count: COUNT_MARK }), after.toLocaleString(uiLocale())));
  // Render through the session end when extension reaches the recent window (extendDown).
  const more = node('button', 'btn btn-ghost session-history-restore', after > 2 * TURN_WINDOW ? chatText('chat.history.moreN', { n: TURN_WINDOW }) : chatText('chat.history.all'));
  more.type = 'button';
  more.addEventListener('click', () => pressMore(pane, 'bottom', () => extendAnchor(pane, 1)));
  historyGroup.paint(pane.id, 'bottom', more);
  const recent = node('button', 'btn btn-ghost session-history-restore', chatText('chat.history.recentN', { n: TURN_WINDOW }));
  recent.type = 'button';
  recent.addEventListener('click', () => showRecent(pane));
  const actions = node('span', 'lair-history-actions');
  actions.append(more, recent);
  bar.replaceChildren(text, actions);
}

/** Close history and expanded windows and return to the bottom of recent requests. */
export function showRecent(pane: Pane) {
  const wide = showLatestWindow(pane);
  releaseSentPin(pane, true);
  pane.follow = true;
  scheduleRender();
  if (wide) void refreshPane(pane);
}

/** All known session request IDs oldest first, joining earlier offscreen IDs with received requests. */
function turnIdsOf(pane: Pane, session: Session): string[] {
  // Reuse the read-only array for identical session, earlier ID array and request array references.
  const cached = idsMemo.get(session);
  if (cached && cached.older === pane.olderTurnIds && cached.turns === session.turns && cached.count === session.turns.length) return cached.ids;
  const ids = [...pane.olderTurnIds, ...session.turns.map(turn => turn.id)];
  idsMemo.set(session, { older: pane.olderTurnIds, turns: session.turns, count: session.turns.length, ids });
  return ids;
}

const idsMemo = new WeakMap<Session, { older: string[]; turns: Turn[]; count: number; ids: string[] }>();

/** Current history or recent range in session indices with exclusive end, plus all request IDs. */
export function shownTurns(pane: Pane): { ids: string[]; start: number; end: number } | null {
  const session = paneSession(pane);
  if (!session) return null;
  const ids = turnIdsOf(pane, session);
  const anchored = pane.anchor ? ids.indexOf(pane.anchor[0].id) : -1;
  if (pane.anchor && anchored >= 0) return { ids, start: anchored, end: anchored + pane.anchor.length };
  // Count restart-collapsed requests as unrendered.
  const start = pane.olderTurnIds.length + Math.max(0, session.turns.length - Math.max(TURN_WINDOW, pane.turnLimit));
  return { ids, start: Math.max(start, foldedTurns(pane, session, ids).folded), end: ids.length };
}

/**
 * Merge history and pane delegations and compactions by ID when viewing history. Pane state wins ties.
 * Group delegations by request ID to avoid repeated scans. Preserve host history order within each request.
 */
function mergeAnchorRecords(session: Session, records: NonNullable<Pane['anchorRecords']>): { delegationsByTurn: Map<string, Delegation[]>; compactions: Compaction[] } {
  const stateDelegations = new Map<string, Delegation>();
  for (const item of session.delegations ?? []) stateDelegations.set(item.id, item);
  const delegationsByTurn = new Map<string, Delegation[]>();
  const place = (item: Delegation) => {
    const list = delegationsByTurn.get(item.turnId);
    if (list) list.push(item); else delegationsByTurn.set(item.turnId, [item]);
  };
  const placed = new Set<string>();
  for (const item of records.delegations) { place(stateDelegations.get(item.id) ?? item); placed.add(item.id); }
  for (const item of stateDelegations.values()) if (!placed.has(item.id)) place(item);
  const stateCompactions = session.compactions ?? [];
  // Keep history order, substitute matching pane entries and append remaining pane entries in their original order.
  const stateById = new Map(stateCompactions.map(item => [item.id, item]));
  const anchorIds = new Set(records.compactions.map(item => item.id));
  return { delegationsByTurn, compactions: [...records.compactions.map(item => stateById.get(item.id) ?? item), ...stateCompactions.filter(item => !anchorIds.has(item.id))] };
}

/** Lock older request controls by pane ID and top or bottom role. */
const historyGroup = createBusyGroup();
/** Lock restart controls by session ID and restart role. */
const restartGroup = createBusyGroup();

/** Requests to show before the target when opening history. */
const ANCHOR_BEFORE = 10;
/** Assign pane.turnsWait IDs while navigation expands the recent window. */
let turnsWaitSeq = 0;

/**
 * Set history to ids[from, to), fetching only missing requests. Keep incoming session state on the recent window.
 * Preserve the current display until all requests arrive.
 */
async function loadAnchor(pane: Pane, sessionId: string, ids: string[], from: number, to: number, veil = true, restoring = false): Promise<void> {
  const wanted = ids.slice(from, to);
  const have = new Map((pane.anchor ?? []).map(turn => [turn.id, turn]));
  const ticket = beginAnchorLoad(pane, wanted, veil);
  const started = restoring ? performance.now() : 0;
  const apply = (batches: Array<Turn[] | SessionTurnsWithRecords<Turn, Delegation, Compaction>>) => {
    if (pane.sessionId !== sessionId || !endAnchorLoad(pane, ticket)) return;
    if (restoring) {
      const element = pane.host?.querySelector('.chat-container');
      if (element && messageJumpAt(element) > started) { scheduleRender(); return; }
    }
    // Overlay incoming records on retained ones. Commit only records belonging to this range together with the requests.
    const inWanted = new Set(wanted);
    const delegations = new Map<string, Delegation>();
    const compactions = new Map<string, Compaction>();
    for (const item of pane.anchorRecords?.delegations ?? []) delegations.set(item.id, item);
    for (const item of pane.anchorRecords?.compactions ?? []) compactions.set(item.id, item);
    for (const got of batches) {
      // Older hosts return arrays. Object responses include related delegations and compactions.
      for (const turn of Array.isArray(got) ? got : got.turns) have.set(turn.id, turn);
      if (Array.isArray(got)) continue;
      for (const item of got.delegations) delegations.set(item.id, item);
      for (const item of got.compactions) compactions.set(item.id, item);
    }
    const next = wanted.map(id => have.get(id));
    if (next.some(turn => !turn)) { toast(chatText('chat.history.loadFailedChanged')); scheduleRender(); return; }
    const records = {
      delegations: [...delegations.values()].filter(item => inWanted.has(item.turnId)),
      compactions: [...compactions.values()].filter(item => item.afterTurnId !== undefined && inWanted.has(item.afterTurnId)) };
    showAnchor(pane, next as Turn[], records);
    // When opening, extending or moving history changes either endpoint, refetch range-limited pane arrays once to cover that range.
    // Covered cards follow pane arrays for deletions and status changes. Avoid repeating identical ranges.
    followAnchorRecords(pane);
    pane.follow = false;
    scheduleRender();
  };
  const missing = wanted.filter(id => !have.has(id));
  if (!missing.length) { apply([]); return; }
  // Three-dot pane loading indicator
  if (veil) scheduleRender();
  const batches: Array<Turn[] | SessionTurnsWithRecords<Turn, Delegation, Compaction>> = [];
  try {
    // Expanded history may exceed the host's per-request ID limit.
    for (let start = 0; start < missing.length; start += SESSION_TURNS_MAX) {
      const got = await window.lair.sessionTurns(sessionId, missing.slice(start, start + SESSION_TURNS_MAX), true);
      if (pane.sessionId !== sessionId || pane.anchorLoading?.ticket !== ticket) return;
      batches.push(got);
    }
  } catch (reason) {
    if (!endAnchorLoad(pane, ticket)) return;
    toast(chatText('chat.history.loadFailed', { reason: messageOf(reason) }));
    scheduleRender();
    return;
  }
  apply(batches);
}

/** Retain only history IDs for discarded panes and refetch the same range later. */
export function restoreTurnAnchor(pane: Pane, sessionId: string, ids: string[]) {
  void loadAnchor(pane, sessionId, ids, 0, ids.length, true, true);
}

/** Open 30 history requests starting 10 before the target. */
function openAnchor(pane: Pane, sessionId: string, ids: string[], index: number) {
  const from = Math.max(0, index - ANCHOR_BEFORE);
  void loadAnchor(pane, sessionId, ids, from, Math.min(ids.length, from + TURN_WINDOW));
}

/**
 * Extend history down by 30. On reaching recent requests, expand the recent window back to the first history request and close history
 * in applySession when state arrives. Retain existing elements to preserve reading position.
 */
async function extendDown(pane: Pane, sessionId: string, ids: string[], start: number, end: number, veil = true): Promise<void> {
  if (end + TURN_WINDOW < ids.length - TURN_WINDOW) { await loadAnchor(pane, sessionId, ids, start, end + TURN_WINDOW, veil); return; }
  const ticket = beginAnchorLoad(pane, ids.slice(start), veil);
  setTurnWindow(pane, ids.length - start);
  // Three-dot pane loading indicator
  if (veil) scheduleRender();
  await refreshPane(pane, true);
  // If fetching failed and applySession could not close history, close and redraw here.
  if (endAnchorLoad(pane, ticket)) scheduleRender();
}

/** Extend history up (-1) or down (1) from the corresponding bar. */
async function extendAnchor(pane: Pane, direction: 1 | -1): Promise<void> {
  const session = paneSession(pane);
  if (!session || !pane.anchor) return;
  const ids = turnIdsOf(pane, session);
  const start = ids.indexOf(pane.anchor[0].id);
  if (start < 0) return;
  const end = start + pane.anchor.length;
  pane.follow = false;
  // The load-more button already spins, so omit the pane overlay (veil=false).
  if (direction < 0) await loadAnchor(pane, session.id, ids, Math.max(0, start - TURN_WINDOW), end, false);
  else await extendDown(pane, session.id, ids, start, end, false);
}

/** Lock only bar button entry points. Leave search and link navigation unchanged. */
const pressMore = (pane: Pane, role: 'top' | 'bottom', work: () => Promise<void>): void => {
  void historyGroup.run(pane.id, role, work);
};

/**
 * Reconcile children in desired order. Return true on insertion or removal. Remove obsolete nodes first and insert new ones between retained nodes.
 * Detaching and reattaching existing nodes restarts entrance animations
 * and clears text selection inside them.
 */
function reconcile(parent: HTMLElement, desired: HTMLElement[]): boolean {
  const wanted = new Set<Node>(desired);
  let changed = false;
  for (const child of Array.from(parent.childNodes)) if (!wanted.has(child)) { child.remove(); changed = true; }
  let cursor = parent.firstChild;
  for (const child of desired) {
    if (child === cursor) { cursor = cursor.nextSibling; continue; }
    parent.insertBefore(child, cursor);
    changed = true;
  }
  while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; changed = true; }
  return changed;
}

/**
 * Reveal missing targets from search, files, attention items or in-session find. Within 30 requests of a rendered edge,
 * extend that side. For more distant targets fetch and render only the surrounding range.
 * Return true if rendering is expected. Caller triggers redraw.
 */
export function ensureTurnShown(pane: Pane, turnId: string): boolean {
  const session = paneSession(pane);
  if (!session) return false;
  // Text handed to a running request shows inside that request.
  turnId = session.turns.find(turn => turn.steers?.some(steer => steer.id === turnId))?.id ?? turnId;
  const ids = turnIdsOf(pane, session);
  const index = ids.indexOf(turnId);
  if (index < 0) return false;
  // Bring back a parked target now so the caller finds its elements right after this call.
  reviveTurns(pane, [turnId]);
  // Wait for targets in pending ranges. Navigation retries until rendered, so fetch only once.
  if (pane.anchorLoading?.ids.includes(turnId)) return true;
  // Discard late history responses when navigating elsewhere before restoration.
  const cancelledLoad = !pane.anchor && !!pane.anchorLoading;
  if (cancelledLoad) closeAnchor(pane);
  // First request in the incoming recent window. Use the latest 30 while viewing history.
  const recent = ids.length - Math.max(TURN_WINDOW, pane.turnLimit);
  const anchored = pane.anchor ? ids.indexOf(pane.anchor[0].id) : -1;
  // Expand restart-hidden recent targets in this pane. History ignores folding.
  const unfold = () => {
    const { restart, folded } = foldedTurns(pane, session, ids);
    if (!restart || index >= folded) return false;
    pane.expandedRestart = restart.id;
    return true;
  };
  if (pane.anchor && anchored < 0) closeAnchor(pane);
  if (pane.anchor) {
    const end = anchored + pane.anchor.length;
    if (index >= anchored && index < end) return false;
    if (index < recent - TURN_WINDOW) {
      if (index < anchored && anchored - index <= TURN_WINDOW) void loadAnchor(pane, session.id, ids, Math.max(0, anchored - TURN_WINDOW), end);
      else if (index >= end && index - end < TURN_WINDOW) void extendDown(pane, session.id, ids, anchored, end);
      else openAnchor(pane, session.id, ids, index);
      return true;
    }
    // Close history for targets in or within 30 requests of the recent window and show them there.
    closeAnchor(pane);
    if (index >= recent) { unfold(); return true; }
  } else if (index >= recent) return unfold() || cancelledLoad;
  if (recent - index > TURN_WINDOW) { openAnchor(pane, session.id, ids, index); return true; }
  unfold();
  // Adjust only the rendered range for loaded targets. For earlier targets extend and reload state.
  setTurnWindow(pane, Math.ceil((ids.length - index) / TURN_WINDOW) * TURN_WINDOW);
  if (index < pane.olderTurnIds.length) {
    // Show three dots while reloading the expanded range. Clear only for the same request ID.
    const t = ++turnsWaitSeq;
    pane.turnsWait = t;
    scheduleRender();
    void refreshPane(pane).finally(() => { if (pane.turnsWait === t) { pane.turnsWait = 0; scheduleRender(); } });
  }
  return true;
}

/**
 * Navigate to the msgId bubble in this pane's session. Expand and render offscreen requests before locating them.
 */
function jumpToRequestProgress(pane: Pane, turnId: string, fallbackId: string) {
  const replyId = `${turnId}:reply`;
  reviveTurns(pane, [turnId]);
  const reply = pane.host?.querySelector(`[data-msg-id="${CSS.escape(replyId)}"]`);
  jumpToTurnMessage(pane, turnId, reply ? replyId : fallbackId);
}

export function jumpToTurnMessage(pane: Pane, turnId: string, msgId: string) {
  const deadline = Date.now() + 5000;
  const tryJump = () => {
    if (ensureTurnShown(pane, turnId)) scheduleRender();
    const element = pane.host?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`);
    if (!element) { if (Date.now() < deadline) window.setTimeout(tryJump, 60); else toast(chatText('chat.history.notFound')); return; }
    pane.follow = false;
    element.scrollIntoView({ block: 'center' });
    flashMessage(element);
  };
  window.setTimeout(tryJump, 0);
}

/** Account opener from the last render of each pane, reused when parked requests return between renders. */
const accountOpeners = new WeakMap<object, Parameters<typeof startChoiceRow>[1]>();
bindTurnPark({
  menuTarget: contextMenuTarget,
  rebuild(target) {
    const pane = target as Pane;
    // Bypass the unchanged checks without clearing the key, which would discard every request fragment. Keep the session to compare against.
    pane.renderedInputs = pane.renderedInputs ? [pane.renderedInputs[0]] : null;
    pane.renderedKey &&= ' ';
    const messages = pane.host?.querySelector<HTMLElement>('[data-role="messages"]');
    const opener = accountOpeners.get(pane);
    if (messages && opener && !pane.showingNew && messages.dataset.sessionId === paneSession(pane)?.id) {
      renderMessages(pane, messages, opener);
      // Kept elements missed document-wide updates while detached.
      repaintBundleFolds();
      ensureDelegationTicker();
    } else scheduleRender();
  },
});

/**
 * Render a window of the latest requests and rebuild only changed requests.
 * Leave unchanged content intact to preserve scrolling and selection.
 */
export function renderMessages(pane: Pane, messages: HTMLElement, openAccounts: Parameters<typeof startChoiceRow>[1], restoreWindow?: string | null, bottoms?: { pane: Pane; scroller: HTMLElement }[]) {
  const session = paneSession(pane);
  // When closing, deleting or switching sessions, clear summary counts only if no pane still shows that session.
  const leftSessionId = messages.dataset.sessionId;
  if (leftSessionId && leftSessionId !== session?.id && !app.panes.some(other => other !== pane && other.sessionId === leftSessionId)) releaseReplySummaries(leftSessionId);
  if (!session) {
    if (messages.dataset.sessionId) { messages.replaceChildren(); delete messages.dataset.sessionId; pane.renderedKey = ''; pane.turnNodes.clear(); pane.rowNodes.clear(); }
    messages.parentElement?.querySelectorAll(':scope > [data-role="history-hide-bar"], :scope > [data-role="history-next-bar"]').forEach(bar => bar.remove());
    return;
  }
  ensureReplySummaryCounts(session);
  // Refresh counts once when the last active turn ends to include summaries created through AI app actions.
  noteReplyTurnState(session);
  // Check cancellation notices before render shortcuts using value comparison. Shared state prevents duplicates across panes.
  syncCancelNotice(session);
  const changedSession = messages.dataset.sessionId !== session.id;
  const batchBottom = changedSession && pane.follow && !pane.sentPin && bottoms;
  if (changedSession && restoreWindow !== session.id) {
    showLatestWindow(pane);
    pane.expandedRestart = '';
  }
  // Shared state changes rebuild visible answers, delegations and compaction rows. Request groups check only disconnection and restart.
  // Keep today's key outside shared to prevent midnight answer DOM replacement and loss of selection or focus.
  // Use it only for skip checks and history keys so midnight refreshes just request date dividers for today and yesterday.
  renderDay = dateKey(new Date().toISOString());
  const shared = JSON.stringify([session.id, session.noFolder === true, app.stopping.has(session.id), sessionBlock(pane), app.backendUnavailable, app.restarting,
    // Refresh delegation buttons and explanations on remote connection or permission changes.
    delegationChangeBlock()]);
  // Before building a large whole-request key, compare source references and primitive values with the previous inputs.
  // Fresh session objects and immutable request and queue updates make identity sufficient. Forced redraws clear renderedKey to bypass this check.
  // Cards use turn.execution.engine. Include reset times for all renderable limited requests, but engine status, default account type and accounts only for a limited last request. Check scheduled recovery too. Ignore unrelated accounts. See recoveryKey in replyKey.
  // Include each limited request account's reset time for card timing and red warning visibility.
  const limitedResets = [...new Set([...session.turns, ...(pane.anchor ?? [])]
    .filter(turn => turn.status === 'failed' && turn.failure === 'usage-limit').map(turn => turnLimitResetsAt(turn) ?? ''))];
  const lastTurn = session.turns[session.turns.length - 1];
  const lastLimitedEngine = lastTurn?.status === 'failed' && lastTurn.failure === 'usage-limit' ? engineIdOf(lastTurn.execution?.engine) : null;
  const accountsNow = JSON.stringify([limitedResets,
    lastLimitedEngine ? accountKeyOf(session, lastTurn, lastLimitedEngine) : null,
    session.recovery ?? null]);
  const restoreBusyNow = restoreBusy(session.id);
  const delegationBusyNow = delegationBusyKey();
  // Include detail level to redraw once when task rows, progress, results and completed delegations change placement.
  const detailNow = answerDetail();
  const proposalsNow = JSON.stringify(settingsProposalKey(session));
  const respondingNow = [...app.responding].join('\u0000');
  const approvalErrorsNow = JSON.stringify([...app.approvalErrors]);
  // Include expansion for renderable results because module state can change independently of incoming objects.
  const expansionNow = [...session.turns, ...(pane.anchor ?? [])].map(turn => cardExpansionKey(turn.id)).join(',');
  // Keep hidden setup assistant welcome state constant to avoid redrawing unrelated sessions.
  const startShown = Boolean(session.settingsAssistant) && session.turns.length === 0 && (session.queue?.length ?? 0) === 0 && pane.olderTurnIds.length === 0 && !pane.anchor;
  const startNow = startShown ? JSON.stringify([true, app.sending.has(session.id), app.pending.has(session.id), Boolean(session.settingsAssistant?.fromSessionId)]) : '';
  // Compute trailing setup topics only in assistant sessions. Keep hidden state constant to spare other sessions.
  const nextView = settingsNextView(session);
  const nextNow = nextView ? JSON.stringify([nextView, app.sending.has(session.id), app.pending.has(session.id)]) : '';
  // import-card.ts supplies continuation state only for imported last requests outside history. Use a constant empty string otherwise to avoid unrelated redraws.
  const cardNow = pane.anchor ? '' : importCardKey(session);
  // Children are not part of the session, so their rows need a key of their own. Stopping state changes the button.
  const screens = screenWork(session, id => turnIdsOf(pane, session).includes(id), detailNow === 'simple');
  const screensNow = screens ? JSON.stringify([...screens].map(([id, rows]) => [id, rows.map(({ id: rowId, title, who, state, status, since, child }) =>
    [rowId, title, who, state, status, since, child!.stop, app.stopping.has(child!.sessionId)])])) : '';
  const inputsNow = (): unknown[] => [session, pane.turnLimit, pane.anchor, pane.anchorRecords, pane.olderTurnIds, pane.expandedRestart, pane.documents, session.turns, session.turns.length,
    session.queue, session.compactions, session.relocations, session.restores, session.delegations, session.childResults, shared, restoreBusyNow, delegationBusyNow, detailNow, proposalsNow,
    respondingNow, approvalErrorsNow, expansionNow, startNow, nextNow, accountsNow, renderDay, cardNow, screensNow];
  // Capture previously rendered session state before overwriting renderedInputs below.
  const previousSession = pane.renderedInputs?.[0] as Session | undefined;
  if (!changedSession && pane.renderedKey && pane.renderedInputs) {
    const before = pane.renderedInputs;
    const now = inputsNow();
    if (before.length === now.length && now.every((value, index) => Object.is(value, before[index]))) {
      if (pane.anchor) pane.follow = false;
      return;
    }
  }
  // Render only separately fetched history requests while viewing history, independent of the incoming recent window.
  const ids = turnIdsOf(pane, session);
  const anchored = pane.anchor ? ids.indexOf(pane.anchor[0].id) : -1;
  if (pane.anchor && anchored < 0) closeAnchor(pane);
  const anchor = pane.anchor;
  // State arrives windowed. Trim further after shrinking to recent requests until refreshed state arrives.
  const start = anchor ? 0 : Math.max(0, session.turns.length - Math.max(TURN_WINDOW, pane.turnLimit));
  let shown = anchor ?? session.turns.slice(start);
  let hidden = anchor ? anchored : pane.olderTurnIds.length + start;
  // Collapse requests before the latest restart by default and show one restart row at the top. Count only offscreen post-restart requests above.
  // Leave history and restarts expanded in this pane visible.
  const { restart, folded, prior } = foldedTurns(pane, session, ids);
  if (folded) {
    const first = pane.olderTurnIds.length + start;
    if (folded > first) { shown = session.turns.slice(folded - pane.olderTurnIds.length); hidden = 0; }
    else hidden = first - folded;
  }
  // Carry over the previous date only directly below the collapsed row. Offscreen IDs lack dates.
  const foldedAt = folded && !hidden && shown.length ? session.turns[folded - pane.olderTurnIds.length - 1]?.createdAt : undefined;
  const foldedDay = foldedAt ? dateKey(foldedAt) : '';
  const after = anchor ? ids.length - anchored - anchor.length : 0;
  // Disable bottom following in history because its bottom may precede session end.
  if (anchor) pane.follow = false;
  // History requests remain unchanged after loading. Key only by ID to avoid redraws on recent streaming updates.
  // Include history delegations and compactions absent from pane state for redraws. Use null outside history.
  const key = JSON.stringify([shared, hidden, after, folded, foldedDay, anchor ? anchor.map(turn => turn.id) : [pane.turnLimit, shown, session.queue], anchor ? pane.anchorRecords : null, session.compactions,
    session.relocations, session.restores, restoreBusyNow, session.delegations, session.childResults?.map(r => [r.id, r.kind, r.deliveredTurnId, r.droppedAt]), delegationBusyNow, detailNow, proposalsNow, respondingNow, approvalErrorsNow,
    // Refresh attachment chips even on completed or stopped requests when reading finishes later.
    pane.documents ? shown.flatMap(turn => turn.attachments ?? []).map(item => pane.documents?.[item.id]) : null, expansionNow, startNow, nextNow, accountsNow, renderDay, cardNow, screensNow, session.budget?.card ?? null]);
  if (key === pane.renderedKey) { pane.renderedInputs = inputsNow(); return; }
  // Forced redraws with cleared keys also rebuild request fragments, including result card actions.
  if (!pane.renderedKey || changedSession) { pane.turnNodes.clear(); pane.rowNodes.clear(); }
  const previousHidden = changedSession ? undefined : Number(messages.dataset.hidden);
  pane.renderedKey = key;
  pane.renderedInputs = inputsNow();
  messages.dataset.sessionId = session.id;
  messages.dataset.hidden = String(hidden);
  // Place compaction after the last request at initiation. Hide with offscreen requests and append at the end if missing.
  const compactions = new Map<string, Compaction[]>();
  // Collect all request IDs in the session only when linking history rows to requests.
  let known: Set<string> | undefined;
  const hasTurn = (id: string) => (known ??= new Set(ids)).has(id);
  const trailing: Compaction[] = [];
  // Merge possibly range-limited pane arrays with history by ID once per render. Prefer pane state.
  const merged = anchor && pane.anchorRecords ? mergeAnchorRecords(session, pane.anchorRecords) : null;
  // restart-tail.ts separately renders batch and user_asked restarts targeting the last request below the chip strip. Avoid duplicates.
  const tailItem = tailRestart(pane, session);
  for (const item of merged?.compactions ?? session.compactions ?? []) {
    if (item === tailItem) continue;
    if (item.afterTurnId && hasTurn(item.afterTurnId)) compactions.set(item.afterTurnId, [...(compactions.get(item.afterTurnId) ?? []), item]);
    else trailing.push(item);
  }
  // Place folder moves after the last request at move time or at the end if missing.
  const moves = new Map<string, Relocation[]>();
  const trailingMoves: Relocation[] = [];
  for (const item of session.relocations ?? []) {
    if (item.afterTurnId && hasTurn(item.afterTurnId)) moves.set(item.afterTurnId, [...(moves.get(item.afterTurnId) ?? []), item]);
    else trailingMoves.push(item);
  }
  // Place file rewind results after the then-last request or at the end if missing.
  const restores = new Map<string, RestoreMark[]>();
  const trailingRestores: RestoreMark[] = [];
  for (const item of session.restores ?? []) {
    if (item.afterTurnId && hasTurn(item.afterTurnId)) restores.set(item.afterTurnId, [...(restores.get(item.afterTurnId) ?? []), item]);
    else trailingRestores.push(item);
  }
  const desired: HTMLElement[] = [];
  // Reuse trailing compaction elements for unchanged entries.
  const rows = new Map<string, { key: string; node: HTMLElement }>();
  const row = (id: string, rowKey: string, build: () => HTMLElement) => {
    const cached = pane.rowNodes.get(id);
    const entry = cached?.key === rowKey ? cached : { key: rowKey, node: build() };
    rows.set(id, entry);
    desired.push(entry.node);
  };
  if (session.startChoice && !hidden && !folded) row('start-choice', JSON.stringify([session.startChoice, renderDay, uiLocale()]), () => startChoiceRow(session.startChoice!, openAccounts));
  const kept = new Map<string, TurnNodes>();
  if (startShown) row(`settings-start:${session.id}`, JSON.stringify([shared, startNow]), () => settingsStartBlock(pane, session));
  // Place the collapsed restart row above the first subsequent request unless offscreen post-restart requests require the bar first.
  if (folded && restart?.restart?.newWork && !hidden) row(`restart:${restart.id}`, JSON.stringify([shared, restart, folded, pane.expandedRestart]), () => compactionRow(session, restart, pane));
  // For batch and user_asked collapse only before the last request. Keep the top toggle even after expansion. Omit in history.
  else if (restart && !restart.restart?.newWork && prior && !anchor && (!hidden || pane.expandedRestart === restart.id)) row(`restart-fold:${restart.id}`, JSON.stringify([shared, restart.id, prior, pane.expandedRestart]), () => priorRecordsRow(pane, restart, prior));
  let lastDate = foldedDay;
  // Compute the cancellation target once per render and pass it to each request to avoid repeated session scans.
  const cancelTarget = sendCancelTarget(session);
  accountOpeners.set(pane, openAccounts);
  // Skip requests parked far from the viewport (turn-park.ts). The latest window and active requests always stay. History parks only once extended.
  const latestFrom = anchor && shown.length > TURN_WINDOW ? shown.length : shown.length - TURN_WINDOW;
  const { parked, revived } = parkedTurns(pane, shown.map((turn, index) => ({ id: turn.id, fixed: index >= latestFrom || active(turn.status) })), changedSession);
  for (const turn of shown) {
    const day = dateKey(turn.createdAt);
    const divider = day !== lastDate;
    lastDate = day;
    // If a new user request bypasses a blocked session account, show the alternative account above it using the session start component.
    if (turn.startChoice) row(`start-choice:${turn.id}`, JSON.stringify([turn.startChoice, uiLocale()]), () => startChoiceRow(turn.startChoice!, openAccounts, 'request'));
    const spacer = parked.get(turn.id);
    if (spacer) {
      // Touched requests keep their fragments here. turnEntry compares keys again when they return.
      const old = pane.turnNodes.get(turn.id);
      if (old) kept.set(turn.id, old);
      desired.push(spacer);
    } else {
      const entry = turnEntry(pane, session, turn, shared, divider, compactions.get(turn.id) ?? [], merged ? merged.delegationsByTurn.get(turn.id) ?? [] : delegationsOf(session, turn), pane.turnNodes.get(turn.id), cancelTarget);
      kept.set(turn.id, entry);
      desired.push(...entry.nodes);
      if (revived.has(turn.id)) for (const item of entry.nodes) {
        for (const message of [item, ...Array.from(item.querySelectorAll<HTMLElement>('.message'))]) {
          message.classList.add('no-enter');
          if (message.matches('.message.assistant[data-reply-turn]')) syncSummaryButton(message, session.id, turn.id);
        }
        item.querySelectorAll<HTMLElement>('[data-act="read"]').forEach(paintReadButton);
      }
    }
    const placed = screens?.get(turn.id);
    if (placed) row(`screen-work:${turn.id}`, JSON.stringify([shared, screensNow]), () => screenWorkCard(placed, startDelegationTicker));
    for (const item of moves.get(turn.id) ?? []) row(`relocation:${item.id}`, JSON.stringify(item), () => relocationRow(item));
    for (const item of restores.get(turn.id) ?? []) row(`restore:${item.id}`, JSON.stringify([item, restoreBusy(session.id), app.backendUnavailable, app.restarting]), () => restoreRow(session, item));
  }
  pane.turnNodes = kept;
  // Omit session-end rows such as unmatched compactions while viewing history.
  if (!anchor) {
    for (const item of trailing) row(`compaction:${item.id}`, JSON.stringify([shared, item]), () => compactionRow(session, item, pane));
    for (const item of trailingMoves) row(`relocation:${item.id}`, JSON.stringify(item), () => relocationRow(item));
    for (const item of trailingRestores) row(`restore:${item.id}`, JSON.stringify([item, restoreBusy(session.id), app.backendUnavailable, app.restarting]), () => restoreRow(session, item));
    // Group direct user delegations without matching requests at session end using the same approval, stop, results and retry cards.
    const direct = directDelegationsOf(session);
    if (direct.length) row('delegations:direct', JSON.stringify([shared, delegationKey(session, direct)]), () => directDelegationCards(session, direct)[0]);
    const loose = screens?.get('');
    if (loose) row('screen-work:', JSON.stringify([shared, screensNow]), () => screenWorkCard(loose, startDelegationTicker));
    // Show pending requests only in the queue below.
    if (nextView) row(`settings-next:${session.id}`, JSON.stringify([shared, nextNow]), () => settingsNextBlock(pane, session, nextView));
    // Show continuation only while the last request is imported. A new request clears cardNow. Key by last request, target, summary state and plan time. Read folder data only when rebuilding.
    if (cardNow) row(`import-card:${session.id}`, cardNow, () => importCardRow(pane, session));
  }
  pane.rowNodes = rows;
  const scroller = messages.closest<HTMLElement>('.chat-container');
  // Preserve reading position when prepending requests.
  const fromBottom = scroller && previousHidden !== undefined && hidden < previousHidden ? scroller.scrollHeight - scroller.scrollTop : undefined;
  // Rebuild changed groups except for growing answers patched in place. Restarting entrance effects for existing messages
  // would make their bubbles transparent.
  // Skip entrance effects on replacements with attached IDs to match a single entrance followed by body updates.
  const fresh = desired.filter(item => !item.isConnected);
  if (fresh.length) {
    const shownIds = new Set(Array.from(messages.querySelectorAll<HTMLElement>('.message[data-msg-id]'), item => item.dataset.msgId));
    // Skip animation when visible updates merely move into earlier fragments.
    // Include text IDs from main answer bodies too.
    const shownNotes = new Set(Array.from(messages.querySelectorAll<HTMLElement>('[data-note-id]'), item => item.dataset.noteId));
    const added: HTMLElement[] = [];
    const created: HTMLElement[] = [];
    for (const item of fresh) {
      for (const message of [item, ...Array.from(item.querySelectorAll<HTMLElement>('.message[data-msg-id]'))]) {
        if (!message.matches('.message[data-msg-id]')) continue;
        created.push(message);
        if (shownIds.has(message.dataset.msgId) || Array.from(message.querySelectorAll<HTMLElement>('.nf-note[data-note-id]')).some(item => shownNotes.has(item.dataset.noteId))) message.style.animation = 'none';
        else added.push(message);
      }
    }
    // Disable entrances when adding multiple bubbles together on open or history expansion. Removing the marker would restart effects.
    if (added.length >= 2) for (const message of added) message.classList.add('no-enter');
    // Treat session switches including first open (changed messages.dataset.sessionId) and bulk history prepends (decreased hidden) as full renders.
    // Keep skipping for speed because these prepend many elements without relying on bottom scrolling. For other same-session renders,
    // mark every new .message to prevent initial skipping regardless of count, including prior answers rebuilt alongside questions and rule logs.
    // This prevents estimated 400px heights from skewing bottom scrolling. Remove markers after two frames to retain actual measured heights.
    // This is independent of no-enter.
    const wholeRender = changedSession || (previousHidden !== undefined && hidden < previousHidden);
    if (!wholeRender) {
      for (const message of created) message.classList.add('cv-fresh');
      if (created.length) requestAnimationFrame(() => requestAnimationFrame(() => { for (const message of created) message.classList.remove('cv-fresh'); }));
    }
  }
  // Rendering after upward wheel input but before requestAnimationFrame scroll checks could undo user movement with a final bottom write.
  // Check before replacing elements to avoid mistaking clamped scrollTop (0) for user input.
  // Read only on fresh insertions that can write bottom position. Avoid forced layout during body-only streaming.
  if (scroller && !changedSession && pane.follow && fresh.length
    && leftBottom(pane, scroller.scrollTop, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)) pane.follow = false;
  // When reading without following, reconcile removes old nodes first on rebuild, shrinking scrollHeight and clamping scrollTop to zero.
  // This caused jumps after acknowledging unknown outcomes. Save and restore the reading position.
  // Skip reading position calculations while holding a sent question. Write only the pinned top after element changes.
  // On fresh insertions only, read once before replacement to detect upward scrolling before pending scroll checks while pinned.
  if (scroller && !changedSession && fresh.length && sentPinHeld(pane)) scrollSentPin(pane, scroller.scrollTop);
  const sentHeld = sentPinHeld(pane);
  const readingTop = scroller && !changedSession && !pane.follow && !sentHeld && fromBottom === undefined ? scroller.scrollTop : undefined;
  // Always anchor to the first visible direct child. Also anchor by text ID when its first visible body block has one.
  let anchorAt: { id: string; top: number; noteId?: string; noteTop?: number } | undefined;
  if (scroller && readingTop !== undefined) {
    const sRect = scroller.getBoundingClientRect();
    for (const child of Array.from(messages.children) as HTMLElement[]) {
      if (!child.dataset.msgId) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom <= sRect.top) continue;
      anchorAt = { id: child.dataset.msgId, top: rect.top - sRect.top };
      for (const block of Array.from(child.querySelectorAll<HTMLElement>(':scope > .message-body > *'))) {
        const blockRect = block.getBoundingClientRect();
        if (blockRect.height === 0 || blockRect.bottom <= sRect.top || blockRect.top >= sRect.bottom) continue;
        if (block.dataset.noteId) { anchorAt.noteId = block.dataset.noteId; anchorAt.noteTop = blockRect.top - sRect.top; }
        break;
      }
      break;
    }
  }
  const changed = reconcile(messages, desired);
  turnsPlaced(pane);
  // Close menus from detached app cards, destination rows, inline path links and result file rows.
  closeContextMenuIfDetached('.laa-card, .laa-sent, a.md-path, .rc-file, .work-file-name, .message.user, .message.assistant, .lair-import-card, .ld-bundle, .request-source');
  if (scroller && readingTop !== undefined) {
    const sameNote = anchorAt?.noteId === undefined ? undefined
      : Array.from(messages.querySelectorAll<HTMLElement>('[data-note-id]')).find(item => item.dataset.noteId === anchorAt?.noteId && item.getBoundingClientRect().height !== 0);
    const same = sameNote ?? (anchorAt ? (Array.from(messages.children) as HTMLElement[]).find(child => child.dataset.msgId === anchorAt?.id) : undefined);
    if (same && anchorAt) {
      const before = sameNote ? anchorAt.noteTop ?? anchorAt.top : anchorAt.top;
      const shift = same.getBoundingClientRect().top - scroller.getBoundingClientRect().top - before;
      if (shift) scroller.scrollTop += shift;
    } else if (scroller.scrollTop !== readingTop) scroller.scrollTop = readingTop;
  }
  // Always exempt the actual last request from skipping. Change classes without rebuilding.
  const latestId = session.turns.at(-1)?.id;
  for (const item of Array.from(messages.querySelectorAll<HTMLElement>(':scope > .message'))) {
    const id = item.dataset.msgId;
    item.classList.toggle('cv-latest', Boolean(latestId) && (id === latestId || id?.startsWith(`${latestId}:`)));
  }
  // New repeating animations such as progress spinners restart at their initial angle. Align starts to document time zero to preserve phase.
  // Query animations once. Per-element queries scan all document animations each time,
  // taking 70 seconds for 972 requests in one render.
  if (fresh.some(item => item.matches(INFINITE_ANIMATION_SELECTOR) || item.querySelector(INFINITE_ANIMATION_SELECTOR))) {
    const freshSet = new Set<Element>(fresh);
    for (const animation of messages.getAnimations({ subtree: true })) {
      if (!(animation instanceof CSSAnimation) || animation.effect?.getTiming().iterations !== Infinity) continue;
      let target = (animation.effect as KeyframeEffect).target;
      while (target && target !== messages && !freshSet.has(target)) target = target.parentElement;
      if (target && target !== messages) animation.startTime = 0;
    }
  }
  syncHistoryBar(pane, messages, hidden);
  syncNextBar(pane, messages, after);
  // Delegate bottom following to the panes.ts resize observer for body-only updates without node insertion or removal. Reading height here
  // would force synchronous layout. Unchanged progress history needs no scrolling.
  // Track the latest growing request per pane to detect casual chat completion. Retain it for the next render if completion replaced no elements.
  const latestTurn = session.turns.at(-1);
  const answerEnded = Boolean(latestTurn) && !changedSession && growingAnswers.get(pane) === latestTurn!.id && !replyGrowing(latestTurn!);
  if (latestTurn && replyGrowing(latestTurn)) growingAnswers.set(pane, latestTurn.id);
  else if (changed || changedSession) growingAnswers.delete(pane);
  // Detect additions below completed requests such as cards and notices. Exclude expansion and other UI redraws of identical session state.
  if (scroller && !changedSession && previousSession !== session && sentPinHeld(pane) && latestTurn && !active(latestTurn.status)) followSentTail(pane, scroller);
  if (!changed && !changedSession) return;
  followActivityLogs(messages);
  // Open other sessions at the latest message. Scroll .chat-container within a session only when following.
  // Release sent question pins and spacers on session switches, preserving pending pins just sent to the destination.
  // Keep only unmatched pending pins with known IDs for this session.
  if (changedSession) { if (!(pane.sentPin?.sessionId === session.id && pane.sentPin.known)) releaseSentPin(pane, true); pane.follow = true; }
  // A held sent pin implies no user scroll even with pane.follow off. Pin the first answer line and release the question pin on success.
  if (scroller && (pane.follow || sentPinHeld(pane)) && answerEnded && session.noFolder && latestTurn && pinAnswerTop(pane, scroller, messages, latestTurn.id)) { releaseSentPin(pane, false); /* Aligned to the first answer line. */ }
  else if (scroller && pane.follow && !pane.sentPin && batchBottom) batchBottom.push({ pane, scroller });
  else if (scroller && pane.follow) { scroller.scrollTop = scroller.scrollHeight; pane.followTop = scroller.scrollTop; }
  else if (scroller && fromBottom !== undefined) scroller.scrollTop = scroller.scrollHeight - fromBottom;
  // Align a pending new user bubble to the pane top. For held pins only apply the pinned top after element changes. Exit immediately without pins.
  if (scroller && pane.sentPin) {
    if (sentHeld && !changedSession) syncHeldSentPin(pane, scroller); // Align to the bubble's current position.
    else placeSentPin(pane, session, messages, scroller);
  }
}

/** Track the latest growing request ID per pane for casual chat completion pinning. Clear on completion. Weak keys release closed panes. */
const growingAnswers = new WeakMap<Pane, string>();

/**
 * For completed answers taller than the viewport align the first body line (.message-content[data-role=reply]) to the pane top and stop following to show the down button.
 * Fall back to bubble top without a body. For short answers return false and stay at bottom. Read layout once here.
 */
function pinAnswerTop(pane: Pane, scroller: HTMLElement, messages: HTMLElement, turnId: string): boolean {
  const reply = messages.querySelector<HTMLElement>(`:scope > .message.assistant[data-msg-id="${CSS.escape(`${turnId}:reply`)}"]`);
  if (!reply) return false;
  const rect = reply.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  if (rect.height <= scroller.clientHeight) return false;
  const firstLine = reply.querySelector<HTMLElement>(':scope > .message-body > [data-role="reply"]')?.getBoundingClientRect() ?? rect;
  const top = Math.max(0, scroller.scrollTop + firstLine.top - view.top);
  scroller.scrollTop = top;
  pane.follow = false;
  pane.followTop = top;
  pane.host?.querySelector('.scroll-bottom-fab')?.classList.remove('hidden');
  return true;
}

/** Distances strictly below this pixel threshold count as reaching bottom. */
export const BOTTOM_GAP = 2;

/**
 * Detect upward movement away from pane.followTop using numbers alone without rereading layout.
 * Check bottom distance to exclude browser clamping after content shrinks.
 */
export function leftBottom(pane: Pane, top: number, gap: number): boolean {
  return gap >= BOTTOM_GAP && top < pane.followTop - 1;
}

/** Progress label and start time for a thinking indicator with elapsed minutes and seconds. */
export function runningTurn(pane: Pane): Turn | undefined {
  const session = paneSession(pane);
  return session ? [...session.turns].reverse().find(turn => active(turn.status)) : undefined;
}
