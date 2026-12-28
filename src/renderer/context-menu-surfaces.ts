// Context menu items for conversation bodies and sidebar conversation rows.
// Register each surface with context-menu.ts and reuse existing button and More handlers without adding actions.
// Keep build synchronous and cheap. Read only rendered elements and existing state without IPC, disk access or await. Defer expensive work to run.
import { requestSourceActions } from './request-source.js';
import { registerContextMenu, type ContextMenuRegistration, type MenuContext, type MenuGroup, type MenuItem } from './context-menu.js';
import { active as activeStatus, app, focusedPane, metadataBlocked, paneSession, sessionPanes, type Pane } from './state.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { isWebClient } from './web-notify.js';
import { toast } from './modals.js';
import { fillComposer, stopOpenFor, stopSessionTurn } from './composer.js';
import { startSettingsTopic } from './settings-topics.js';
import { convTagMenu } from './conversation-color.js';
import { transferMenuGroup, refreshTransferPeers } from './transfer-menu.js';
import { createFolder, deleteRefusal, deleteSession, gatherSubs, gatherSubsLabel, hasScatteredSubsFor, openListedSession, relocateRefusal, sessionCommands } from './sidebar.js';
import { copyChatName, copyChatRef } from './command-handlers.js';
import { duplicateChat, duplicateRefusal } from './duplicate-chat.js';
import { endTemporary } from './temporary-end.js';
import { t as instructionsText } from '../shared/i18n/settings.js';
import { openInstructions, openCommonMemory } from './common-memory.js';
import { openSendToComputer, sendToComputerAvailable } from './send-to-computer.js';
import { openInEmptyPaneFromMenu } from './pane-place.js';
import { linkTargetOf, openLinkAnywhere } from './local-link.js';
import { recoveryBubbleText } from './recovery-view.js';
import { keyOf } from './keys.js';
import { requestConversationSummary, replySummaryMenuGroup } from './reply-summary.js';
import { openConversationImage } from './image-gallery.js';
import { openPreview, showTextPanel } from './panels.js';
import { t as summaryText } from '../shared/i18n/reply-summary.js';
import { node } from './util.js';
import { fileRefSaveItem } from './panels/viewer.js';
import { fileMenuGroups } from './file-menu.js';
import { favoriteSpec } from './file-favorite-cache.js';
import { openReplyPath, replyPathOf } from './markdown.js';
import { sendOneFromRow, questionCopyText } from './async-question.js';
import { t as asyncText } from '../shared/i18n/async-question.js';
import { browserWaitMenuGroups } from './browser-wait-card.js';
import { revealItem } from './context-menu-actions.js';
import { subSessionItems, summaryIndex } from './sub-sessions.js';
import { chatPickable, scheduleLinkMenu } from './schedule-panel.js';
import { t as workPanelsText } from '../shared/i18n/work-panels.js';
import type { ApprovalMode, FileTarget, Session, SessionSummary, Turn } from '../shared/contracts.js';
import { GUEST_FEATURE_OTHER_FOLDER, GUEST_FEATURE_SESSION_APPROVAL, GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { APPROVAL_NAMES } from './model-picker.js';
import { setSessionApproval } from './session-approval.js';
import { asyncReplyDisplay } from '../shared/async-reply.js';
import { t as viewerText } from '../shared/i18n/image-viewer.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as resultText } from '../shared/i18n/result.js';
import { resultMenuState, saveDelegationFile } from './delegation-result.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { t as startText } from '../shared/i18n/start.js';

/** Line limit for code or content in request drafts, matching quotes in composer.ts. */
const DRAFT_MAX_LINES = 200;
const DRAFT_MAX_CHARS = 8000;
/** Image attachment names eligible for enlargement use the same extensions as result card thumbnails. */
const IMAGE_NAME = /\.(png|jpe?g|webp|gif)$/i;

function copyText(text: string): void {
  void window.lair.copyText(text).then(() => toast(commonText('common.copied'), 2000), () => toast(commonText('common.copyFailed'), 3500));
}

/** Find the containing pane by the data-pane-id ancestor of the body. */
function paneOf(el: Element): Pane | undefined {
  const id = el.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
  return id ? sessionPanes().find(pane => pane.id === id) : undefined;
}

/** Look up one request by ID without rendering or scanning the list. Older requests live in the pane's anchor range. */
function turnOf(pane: Pane, session: Session, turnId: string): Turn | undefined {
  for (let index = session.turns.length - 1; index >= 0; index--) if (session.turns[index].id === turnId) return session.turns[index];
  return pane.anchor?.find(turn => turn.id === turnId);
}

/** Only absolute answer paths (/ on macOS and Linux, drive or UNC on Windows) support external opening and full paths. */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/;

/** Allow real path actions in remote windows only when the peer advertises other-folder access, as in the file browser and viewer. */
function filePathOk(): boolean {
  return !remoteGuestWindow() || hostSupports(GUEST_FEATURE_OTHER_FOLDER);
}

/** Offer only copy for selected text since conversation bodies lack quoting. */
function selectionGroup(ctx: MenuContext): MenuGroup {
  const text = ctx.selectionText;
  return text ? [{ label: contextText('contextMenu.selection.copy'), icon: 'copy', run: () => copyText(text) }] : [];
}

function nonEmpty(groups: MenuGroup[]): MenuGroup[] | null {
  const kept = groups.filter(group => group.length > 0);
  return kept.length ? kept : null;
}

// Request drafts go into the input without sending.

function fenced(text: string, language = ''): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

function draftItem(label: string, sessionId: string, text: string, tooLong: string): MenuItem {
  const reason = !inputOpen() ? inputBlockReason(true) : tooLong;
  return {
    label,
    disabled: reason || undefined,
    run: () => { void fillComposer(sessionId, text).then(done => { if (!done) toast(contextText('contextMenu.blocked.busy'), 3500); }); },
  };
}

// Answers

/** Trigger existing completed answer action buttons in row order, including hidden buttons and excluding More. Only completed answers have this row. */
function answerItems(message: HTMLElement): MenuItem[] {
  const items: MenuItem[] = [];
  const actions = message.querySelector(':scope > .message-body > .message-actions');
  if (!actions) return items;
  for (const button of Array.from(actions.querySelectorAll<HTMLButtonElement>(':scope > .msg-action-btn:not([data-act="more"]):not([data-act="summary"])'))) {
    // A hidden read button means read-aloud is unavailable (paintReadButton in read-aloud.ts).
    if (button.dataset.act === 'read' && button.hidden) continue;
    const label = button.dataset.act === 'copy' ? chatText('chat.action.copyReply') : button.textContent;
    if (label) items.push({ label, disabled: button.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => button.click() });
  }
  return items;
}

/** Place the answer submenu last in menus for links, code, images and activity logs. */
function answerSubmenu(from: Element): MenuGroup {
  const message = from.closest<HTMLElement>('.message.assistant');
  const items = message ? answerItems(message) : [];
  return items.length ? [{ label: contextText('contextMenu.answer.submenu'), submenu: items }] : [];
}

// Sidebar

/** Reason list changes are blocked, matching blockedNotice and editRow in sidebar.ts. Empty if allowed. */
function listBlock(): string {
  if (!inputOpen()) return inputBlockReason();
  if (!metadataBlocked()) return '';
  return sidebarText(app.backendUnavailable ? 'sidebar.blocked.offline' : app.metadataBusy ? 'sidebar.blocked.saving' : 'sidebar.blocked.other');
}

export function workFolderGroup(summary: SessionSummary): MenuGroup {
  const group: MenuGroup = [];
  // Temporary conversations cannot move folders but retain read actions for opening and copying paths.
  if (!summary.temporary) {
    const disabled = listBlock() || relocateRefusal(summary) || undefined;
    group.push({ label: `${sidebarText('sidebar.row.relocate')}…`, icon: 'folder', disabled, run: () => { void sessionCommands.relocate(summary); } });
    if (!summary.noFolder && !summary.worktreeId) {
      group.push({ label: sidebarText('sidebar.row.relocateNone'), icon: 'folder', disabled, run: () => { void sessionCommands.relocateNone(summary); } });
    }
  }
  const path = summary.projectPath;
  if (!summary.noFolder && path) {
    group.push({ ...revealItem(path, ''), icon: 'folder-open' });
    group.push({ label: contextText('contextMenu.session.copyPath'), icon: 'copy', run: () => copyText(path) });
  }
  return group;
}

function sessionGroups(el: Element, ctx: MenuContext): MenuGroup[] | null {
  const id = (el as HTMLElement).dataset.sessionId ?? '';
  const summary = app.snapshot ? summaryIndex(app.snapshot.sessions).get(id) : undefined;
  if (!summary) return null;
  const block = listBlock();
  const busy = app.backendUnavailable || app.creating ? contextText('contextMenu.blocked.busy') : undefined;
  const groups: MenuGroup[] = [selectionGroup(ctx)];
  const openGroup: MenuGroup = [{ label: commonText('common.open'), icon: 'arrow-square-out', disabled: busy, run: () => openListedSession(id, true) }];
  // Use only the summary for opening in an empty pane. Exclude engine terminal conversations, which follow terminal pane rules exclusively.
  if (!summary.terminal) openGroup.push({ label: contextText('contextMenu.session.openInEmptyPane'), icon: 'arrow-square-out', disabled: busy, run: () => openInEmptyPaneFromMenu(id) });
  if (summary.canSummarizeConversation && summary.engine && app.snapshot?.engines[summary.engine]?.capabilities?.summary) {
    const label = summaryText('replySummary.menu.conversation');
    openGroup.push({ label, icon: 'file-text', disabled: busy ?? (inputOpen() ? undefined : inputBlockReason()), run: () => {
      void showTextPanel(label, { sessionId: id, sourceLabel: summary.title }, el as HTMLElement, summaryText('replySummary.loading'), async () => {
        const result = await requestConversationSummary(id);
        return { nodes: [node('pre', 'lair-preview-text', result.text)] };
      }, summaryText('replySummary.error.failed'));
    } });
  }
  const through = summary.unreadOutcome?.at;
  if (through) openGroup.push({
    label: sidebarText('sidebar.row.markRead'), icon: 'check', disabled: block || undefined,
    run: () => { void sessionCommands.markRead(id, through); },
  });
  groups.push(openGroup);
  // Disable copying temporary and terminal conversations with an explanation. Allow running conversations through the last completed request.
  const duplicate: MenuItem = { label: sidebarText('sidebar.row.duplicate'), icon: 'copy', disabled: block || duplicateRefusal(summary) || undefined, run: () => { void duplicateChat(id); } };
  if (summary.temporary) groups.push([duplicate]);
  else {
    groups.push([
      { label: `${commonText('common.rename')}…`, icon: 'pencil-simple', disabled: block || undefined, run: () => { void sessionCommands.rename(summary); } },
      duplicate,
      { label: sidebarText(summary.pinned ? 'sidebar.row.favoriteRemove' : 'sidebar.row.favoriteAdd'), icon: summary.pinned ? 'star' : 'star-fill', disabled: block || undefined,
        run: () => { void sessionCommands.togglePinned(summary); } },
      { label: `${sidebarText('sidebar.row.moveToFolder')}…`, icon: 'folder', disabled: block || undefined, run: () => sessionCommands.moveToFolder(summary) },
      // Only for parents with descendants in another organizational folder. Read the set built during sidebar rendering.
      ...(hasScatteredSubsFor(summary) ? [{ label: gatherSubsLabel(summary), icon: 'folder', disabled: block || undefined, run: () => { void gatherSubs(summary); } }] : []),
      // Replace the former sidebar header plus button using the same createFolder as the empty space menu.
      ...([{ label: `${sidebarText('sidebar.folder.newTitle')}…`, icon: 'folder', disabled: inputOpen() ? undefined : inputBlockReason(), run: () => { void createFolder(); } }]),
      ...(hostSupports(GUEST_FEATURE_SESSION_PROJECT)
        ? [{ label: `${sidebarText('sidebar.row.setProject')}…`, icon: 'folder-open', disabled: block || undefined, run: () => sessionCommands.setProject(summary) }]
        : []),
      // Offer sending to another computer only with an active external connection and available recipient. Read arrays synchronously. List locks do not apply since the conversation stays unchanged.
      ...(sendToComputerAvailable() ? [{ label: sidebarText('sidebar.sendToComputer.menu'), icon: 'paper-plane-tilt', run: () => openSendToComputer(id) }] : []),
      { label: sidebarText('sidebar.row.export'), icon: 'export', run: () => { void sessionCommands.exportChat(summary); } },
      // Open shared memory for this conversation and scroll to its section. Exclude temporary conversations.
      { label: instructionsText('settings.ai.chat'), icon: 'file-text', run: () => openInstructions(el as HTMLElement, id) },
      { label: startText('start.memory.menu.openSession'), icon: 'notebook', disabled: busy, run: () => { void openCommonMemory(el as HTMLElement, id, undefined, true); } },
    ]);
  }
  groups.push(workFolderGroup(summary));
  // Check for child conversations once on activation to avoid scanning the list during menu construction.
  groups.push(transferMenuGroup({ selection: { kind: 'sessions', ids: [id] }, blocked: busy, hasChildren: () => app.snapshot?.sessions.some(item => item.parentId === id) ?? true }));
  // Use summaries to offer schedules only for eligible conversations. schedule-panel.ts uses prepared data for linked and other schedules and creating one that continues here.
  if (chatPickable(summary)) {
    groups.push([{ label: workPanelsText('workPanels.schedule.chat.menu'), icon: 'clock', submenuHint: workPanelsText('workPanels.schedule.chat.menuDefaultHint'), submenu: scheduleLinkMenu(summary, busy ?? (inputOpen() ? undefined : inputBlockReason())) }]);
  }
  // Read approval mode from the summary and use the conversation ID captured on open. Exclude older hosts without support and settings assistant conversations.
  if (!summary.settingsAssistant && hostSupports(GUEST_FEATURE_SESSION_APPROVAL)) {
    const picked = summary.approvalOverride ?? null;
    const why = inputOpen() ? undefined : inputBlockReason();
    const entry = (value: ApprovalMode | null, label: string): MenuItem => ({ label, checked: value === picked, disabled: why,
      run: () => { void setSessionApproval(id, value); } });
    groups.push([{ label: sidebarText('sidebar.row.approvalMenu'), submenu: [
      ...(['ask', 'workspace', 'full'] as const).map(mode => entry(mode, APPROVAL_NAMES[mode])),
      entry(null, sidebarText('sidebar.row.approvalFollow')),
    ] }]);
  }
  // Read color only from the summary. Temporary conversations have none. Apply the same restrictions as renaming.
  if (!summary.temporary) groups.push([convTagMenu(id, summary.tagId, block || undefined)]);
  // Determine child conversation eligibility from the summary alone without a depth limit.
  groups.push(subSessionItems(summary, block));
  const copies: MenuItem[] = [{ label: commandsText('commands.menu.copyName'), run: () => { void copyChatName(id); } }];
  // Show ⇧⌘C only on the focused pane's conversation since it copies that conversation's reference.
  if (!summary.temporary) copies.push({ label: commandsText('commands.menu.copyRef'), shortcut: paneSession(focusedPane())?.id === id ? keyOf('copy-chat-ref') || undefined : undefined, run: () => { void copyChatRef(id); } });
  groups.push([{ label: commonText('common.copy'), icon: 'copy', submenu: copies }]);
  if (summary.temporary) {
    groups.push([{ label: `${sidebarText('sidebar.temp.end')}…`, icon: 'x', danger: true, disabled: app.backendUnavailable ? busy : undefined, run: () => { void endTemporary(id); } }]);
  } else {
    groups.push([{ label: `${commonText('common.delete')}…`, icon: 'trash', danger: true, disabled: block || deleteRefusal(summary) || undefined, run: () => { void deleteSession(summary); } }]);
  }
  return nonEmpty(groups);
}

// Registration

export function wireChatContextMenus(): void {
  refreshTransferPeers();
  // Refresh peers outside menu providers on main process notifications of connection, disconnection or peer version and capability changes. Unsubscribe on window close.
  const stopPeers = window.lair?.onComputersChanged?.(refreshTransferPeers);
  // Wait for actual page exit since blocked navigation can cancel beforeunload and leave a live window missing updates.
  if (stopPeers) {
    const onPageHide = (event: PageTransitionEvent): void => { if (event.persisted) return; window.removeEventListener('pagehide', onPageHide); stopPeers(); };
    window.addEventListener('pagehide', onPageHide);
  }
  // Requests and follow-ups both use .message.user[data-msg-id].
  // Preserve native text selection by skipping mobile long press on messages and answers. Mobile uses answer action buttons.
  const buildUserMenu: ContextMenuRegistration['build'] = (el, ctx) => {
    const pane = paneOf(el);
    const session = pane ? paneSession(pane) : null;
    const { msgId = '', sourceMenuText } = (el as HTMLElement).dataset;
    let text = '';
    if (sourceMenuText !== undefined) text = asyncReplyDisplay(sourceMenuText).trim();
    else if (msgId.startsWith('steer:')) text = el.querySelector('.message-content')?.textContent?.trim() ?? '';
    else if (pane && session) {
      const turn = turnOf(pane, session, msgId);
      // Continuation instructions are generated by the app.
      if (turn && !recoveryBubbleText(turn)) text = asyncReplyDisplay(turn.prompt).trim();
    }
    const group: MenuGroup = [];
    // Show Stop only on the running turn's request bubble, excluding follow-ups. Capture conversation and turn IDs now for the composer to recheck on activation.
    if (pane && session && !msgId.startsWith('steer:')) {
      const turn = turnOf(pane, session, msgId);
      if (turn && turn.status !== 'stopping' && activeStatus(turn.status)) {
        const sessionId = session.id;
        const turnId = turn.id;
        group.push({ label: contextText('contextMenu.user.stop'), icon: 'stop', shortcut: 'Esc', disabled: app.backendUnavailable || !stopOpenFor(session) ? contextText('contextMenu.blocked.busy') : undefined,
          run: () => { void stopSessionTurn(sessionId, turnId); } });
      }
    }
    if (text) group.push({ label: contextText('contextMenu.user.copy'), icon: 'copy', run: () => copyText(text) });
    if (text && session) {
      const sessionId = session.id;
      group.push({ ...draftItem(contextText('contextMenu.user.toComposer'), sessionId, text, ''), icon: 'arrow-bend-up-left' });
    }
    // Use the next sibling action row from requestActions in restore-ui.ts for editing and resending, reverting or trying another model. Exclude More.
    const rowActions: MenuGroup = [];
    const row = el.nextElementSibling;
    if (row?.classList.contains('lair-request-actions')) {
      // Offer cancellation on request and follow-up bubbles only when the row has a cancel button and trigger that button.
      const cancel = row.querySelector<HTMLButtonElement>(':scope > .msg-action-btn[data-act="send-cancel"]');
      if (cancel) rowActions.push({ label: contextText('contextMenu.user.cancel'), icon: 'arrow-bend-up-left', disabled: cancel.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => cancel.click() });
      for (const button of Array.from(row.querySelectorAll<HTMLButtonElement>(':scope > .msg-action-btn:not([data-act="more"]):not([data-act="send-cancel"])'))) {
        if (button.textContent) rowActions.push({ label: button.textContent, disabled: button.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => button.click() });
      }
    }
    return nonEmpty([selectionGroup(ctx), group, requestSourceActions(el), rowActions]);
  };
  registerContextMenu({ selector: '.message.user[data-msg-id]', build: buildUserMenu });
  registerContextMenu({ selector: '.request-source[data-msg-id]', longPress: true, build: buildUserMenu });

  // Queue rows above the input support copying, inserting into the input and triggering the existing send now, edit and cancel buttons.
  // Find text by data-qid in the conversation queue. App-generated delegation results (delivery) get buttons only.
  registerContextMenu({
    selector: '.message-queue .queue-item[data-qid]',
    longPress: true,
    build: (el, ctx) => {
      const pane = paneOf(el);
      const session = pane ? paneSession(pane) : null;
      const queueId = (el as HTMLElement).dataset.qid;
      const item = session?.queue?.find(entry => entry.id === queueId);
      const text = item && !item.delivery ? asyncReplyDisplay(item.text).trim() : '';
      const group: MenuGroup = [];
      if (text) group.push({ label: contextText('contextMenu.user.copy'), icon: 'copy', run: () => copyText(text) });
      if (text && session) {
        const sessionId = session.id;
        group.push({ ...draftItem(contextText('contextMenu.user.toComposer'), sessionId, text, ''), icon: 'arrow-bend-up-left' });
      }
      const rowActions: MenuGroup = [];
      for (const button of Array.from(el.querySelectorAll<HTMLButtonElement>(':scope > .queue-item-send, :scope > .queue-item-edit, :scope > .queue-item-cancel'))) {
        if (button.title) rowActions.push({ label: button.title, disabled: button.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => button.click() });
      }
      return nonEmpty([selectionGroup(ctx), group, rowActions]);
    },
  });

  // Send a suggested next message directly or insert it into the input for editing before sending.
  registerContextMenu({
    selector: '.next-suggestion-row',
    longPress: true,
    build: (el, ctx) => {
      const button = el as HTMLButtonElement;
      const text = el.querySelector('.next-suggestion-text')?.textContent?.trim() ?? '';
      const sessionId = button.dataset.sessionId ?? '';
      const group: MenuGroup = [{ label: contextText('contextMenu.suggest.send'), icon: 'paper-plane-tilt', disabled: button.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => button.click() }];
      if (text && sessionId) {
        const tooLong = text.length > DRAFT_MAX_CHARS ? contextText('contextMenu.blocked.tooLong') : '';
        group.push({ ...draftItem(contextText('contextMenu.suggest.edit'), sessionId, text, tooLong), icon: 'arrow-bend-up-left' });
      }
      return nonEmpty([selectionGroup(ctx), group]);
    },
  });

  // Reuse AI setup topic buttons at conversation end and above the input. The input row is outside the pane, so fall back to the focused pane if needed.
  registerContextMenu({
    selector: '.settings-topic-pill[data-topic]',
    longPress: true,
    build: el => {
      const topic = (el as HTMLElement).dataset.topic;
      const pane = paneOf(el) ?? focusedPane();
      const session = paneSession(pane);
      if (!topic || !session) return null;
      const sessionId = session.id;
      const blocked = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';
      return [[{ label: contextText('contextMenu.settingsTopic.start'), icon: 'paper-plane-tilt', disabled: blocked ? contextText('contextMenu.blocked.busy') : undefined,
        run: () => { void startSettingsTopic(pane, sessionId, topic); } }]];
    },
  });

  // AI answers offer copy and read only when complete with an action row.
  registerContextMenu({
    selector: '.message.assistant[data-reply-turn]',
    build: (el, ctx) => {
      // Place answer summary first. Check only this request for ongoing work including pending approval, beyond aria-busy alone.
      const message = el as HTMLElement;
      return nonEmpty([replySummaryMenuGroup(message, ctx, message.dataset.replyGrowing === '1'), selectionGroup(ctx), answerItems(message)]);
    },
  });

  // Async question cards copy question text and option rows send their answer immediately. Read only card and row data attributes.
  registerContextMenu({
    selector: '.message.assistant .lair-async-question',
    longPress: true,
    build: (el, ctx) => {
      const row = ctx.target instanceof Element ? ctx.target.closest<HTMLElement>('.lair-question-option[data-async-option]') : null;
      const groups: MenuGroup[] = [selectionGroup(ctx)];
      const one = row ? sendOneFromRow(row) : null;
      if (one) groups.push([{ label: asyncText('asyncQuestion.menu.sendOne'), icon: 'paper-plane-tilt', disabled: !inputOpen() ? inputBlockReason(true) : undefined, run: one }]);
      const text = questionCopyText(el as HTMLElement);
      if (text) groups.push([{ label: asyncText('asyncQuestion.menu.copy'), icon: 'copy', run: () => copyText(text) }]);
      return nonEmpty(groups);
    },
  });

  // Trigger the rendered return and view tab buttons on the waiting card.
  registerContextMenu({
    selector: '.message.assistant .lair-browser-wait',
    longPress: true,
    build: (el, ctx) => nonEmpty([selectionGroup(ctx), ...(browserWaitMenuGroups(el as HTMLElement) ?? [])]),
  });

  // Code blocks
  registerContextMenu({
    selector: '.message.assistant .code-block-wrapper',
    build: (el, ctx) => {
      const code = el.querySelector('pre code');
      const text = (code?.textContent ?? '').replace(/\s+$/, '');
      if (!code || !text) return nonEmpty([selectionGroup(ctx), answerSubmenu(el)]);
      const sessionId = el.closest<HTMLElement>('.message.assistant')?.dataset.replySession ?? '';
      const language = /(?:^|\s)language-([\w+#.-]+)/.exec(code.className)?.[1] ?? '';
      const tooLong = text.split('\n').length > DRAFT_MAX_LINES ? contextText('contextMenu.blocked.codeLong', { max: DRAFT_MAX_LINES }) : '';
      const block = fenced(text, language);
      const groups: MenuGroup[] = [selectionGroup(ctx), [{ label: chatText('chat.code.copy'), icon: 'copy', run: () => copyText(text) }]];
      if (sessionId) {
        groups.push([{ label: contextText('contextMenu.ask.submenu'), submenu: [
          draftItem(contextText('contextMenu.ask.explainCode'), sessionId, contextText('contextMenu.draft.explainCode', { code: block }), tooLong),
          draftItem(contextText('contextMenu.ask.fixCode'), sessionId, contextText('contextMenu.draft.fixCode', { code: block }), tooLong),
        ] }]);
      }
      groups.push(answerSubmenu(el));
      return nonEmpty(groups);
    },
  });

  // On web and mobile, use the app link menu only when Lair's browser can open the link. Otherwise use the browser menu.
  registerContextMenu({
    selector: '.message.assistant a.md-link:not(.md-path)',
    build: (el, ctx) => {
      const href = el.getAttribute('href') ?? '';
      if (!href || href === '#') return null;
      const target = linkTargetOf(href);
      if (isWebClient() && target !== 'pane') return null;
      const paneId = el.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
      const fail = (message: string, link?: string) => toast(message, link ? 10000 : 4000, undefined, undefined, link);
      const open = (): void => openLinkAnywhere(href, { paneId }, fail);
      const opens: MenuItem[] = [];
      if (target === 'pane') opens.push({ label: contextText('contextMenu.link.openLair'), icon: 'arrow-square-out', run: open });
      else if (target === 'external') opens.push({ label: contextText('contextMenu.link.openExternal'), icon: 'arrow-square-out', run: open });
      else if (target === 'new-tab') opens.push({ label: contextText('contextMenu.link.openExternal'), icon: 'arrow-square-out', run: open });
      else if (target === 'blocked') opens.push({ label: contextText('contextMenu.link.openLair'), icon: 'arrow-square-out', disabled: contextText('contextMenu.link.blocked') });
      else if (target === 'no-pane') opens.push({ label: contextText('contextMenu.link.openLair'), icon: 'arrow-square-out', disabled: contextText('contextMenu.link.noPane') });
      return nonEmpty([selectionGroup(ctx), [...opens, { label: contextText('contextMenu.link.copy'), icon: 'copy', run: () => copyText(href) }], answerSubmenu(el)]);
    },
  });

  // Answer paths including question cards support viewing, saving a copy (downloading on web) and copying the path. Build targets from the click handler's data attributes.
  registerContextMenu({
    selector: 'a.md-path',
    longPress: true,
    build: el => {
      const found = replyPathOf(el);
      if (!found) return null;
      const { path, sessionId, turnId, delegationId } = found;
      const target: FileTarget = { sessionId, turnId, replyPath: path, ...(delegationId ? { delegationId } : {}) };
      // In file-menu.ts only absolute answer paths support external opening and full paths. Treat others as relative to the working folder.
      const absolute = ABSOLUTE_PATH.test(path);
      // A folder link only shows its listing: opening in an app, saving a copy and favorites are for files.
      const folder = (el as HTMLElement).dataset.pathKind === 'folder';
      const groups = fileMenuGroups({
        name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
        dir: folder,
        preview: { block: app.backendUnavailable || app.restarting ? contextText('contextMenu.blocked.busy') : undefined, run: () => openReplyPath(path, el as HTMLElement, sessionId, turnId, delegationId) },
        ...(absolute && filePathOk() ? { abs: path, ...(folder ? {} : { open: { folder: '', path, source: 'path' as const, target } }) } : {}),
        ...(absolute ? {} : { rel: path }),
        // Exclude worker-relative delegation paths from favorites. The backend resolves relative paths against the conversation folder.
        ...(delegationId || folder ? {} : favoriteSpec(sessionId, path)),
      });
      // Surface-specific action to save a copy or download on web.
      if (!folder) groups.push([fileRefSaveItem(target)]);
      return groups;
    },
  });

  // Items of a folder opened from an answer link.
  registerContextMenu({
    selector: '.lair-preview-entry',
    longPress: true,
    build: el => [[{ label: commonText('common.open'), icon: 'arrow-square-out', run: () => (el as HTMLButtonElement).click() }]],
  });

  // Reuse the image click handler for enlarging local answer thumbnails and retain Open as File for the file panel.
  registerContextMenu({
    selector: '.message.assistant .inline-screenshot',
    longPress: true,
    build: (el, ctx) => {
      const image = el.querySelector<HTMLElement>('img');
      const { sessionId, turnId, replyImage } = (el as HTMLElement).dataset;
      const open: MenuGroup = [];
      if (image) open.push({ label: contextText('contextMenu.image.open'), icon: 'arrow-square-out', run: () => image.click() });
      if (image && sessionId && turnId && replyImage) {
        open.push({ label: viewerText('imageViewer.openAsFile'), run: () => { void openPreview({ sessionId, turnId, replyImage }, image); } });
      }
      return nonEmpty([selectionGroup(ctx), open, answerSubmenu(el)]);
    },
  });

  // Attachment and result file chips
  registerContextMenu({
    selector: '.message .lair-file-chip',
    longPress: true,
    build: (el, ctx) => {
      const chip = el as HTMLButtonElement;
      const busy = chip.disabled ? contextText('contextMenu.blocked.busy') : undefined;
      // Attachment tooltips contain name, then newline and path for original references only. Other chips show just the path (fileChip and attachmentChip in chat.ts).
      const lines = chip.title.split('\n');
      const path = (chip.dataset.kind === 'attachment' ? lines[1] : lines[0]) ?? '';
      const download = chip.parentElement?.querySelector<HTMLButtonElement>(':scope > .lair-file-chip-download') ?? null;
      const { sessionId, turnId, attachmentId } = chip.dataset;
      // Only original references have real paths in file-menu.ts. Omit path actions for stored copies or missing modes, matching outsideMoreShown in viewer.ts.
      // Read only data-attach-mode set by attachmentChip in chat.ts without scanning the list.
      const real = path && sessionId && turnId && attachmentId && filePathOk() && chip.dataset.attachMode === 'reference';
      const name = chip.querySelector('.lair-file-chip-name')?.textContent || (chip.dataset.kind === 'attachment' ? lines[0] : path.split(/[\\/]/).pop()) || '';
      const groups = fileMenuGroups({
        name,
        // For large image or document cards in attach-preview.ts, prefer a sibling preview button when present since clicking the chip may enlarge it.
        preview: { block: busy, run: () => (chip.parentElement?.querySelector<HTMLButtonElement>(':scope > .lair-att-preview') ?? chip).click() },
        ...(real ? { abs: path, open: { folder: '', path, source: 'path' as const, target: { sessionId: sessionId!, turnId, attachmentId: attachmentId! } } } : {}),
      });
      // Also open image attachments in the conversation image gallery. Keep chip clicks targeting the file panel and offer download.
      const own: MenuItem[] = [];
      if (chip.dataset.kind === 'attachment' && sessionId && attachmentId && IMAGE_NAME.test(lines[0] ?? '')) {
        own.push({ label: contextText('contextMenu.image.open'), icon: 'arrow-square-out', disabled: busy, run: () => {
          openConversationImage(sessionId, { sessionId, turnId, attachmentId }, chip, { label: lines[0] });
        } });
      }
      if (download) own.push({ label: chatText('chat.attachment.download'), icon: 'arrow-down', disabled: download.disabled ? contextText('contextMenu.blocked.busy') : undefined, run: () => download.click() });
      return nonEmpty([selectionGroup(ctx), ...groups, own]);
    },
  });

  // Toggle captured video scenes by triggering the group chip in attachment-clips.ts.
  registerContextMenu({
    selector: '.message .lair-clip-bubble-toggle',
    longPress: true,
    build: (el, ctx) => {
      const chip = el as HTMLButtonElement;
      const open = chip.getAttribute('aria-expanded') === 'true';
      return nonEmpty([selectionGroup(ctx), [{ label: composerText(open ? 'composer.clip.menuCollapse' : 'composer.clip.menuExpand'), icon: open ? 'caret-up' : 'caret-down', run: () => chip.click() }]]);
    },
  });

  // Use only rendered input and body text for activity log tool rows.
  registerContextMenu({
    selector: '.tool-log .tool-item[data-activity-id]',
    build: (el, ctx) => {
      const input = el.querySelector<HTMLElement>('.tool-item-input')?.title.trim() ?? '';
      const body = el.querySelector('.tool-item-body')?.textContent?.trim() ?? '';
      const copies: MenuGroup = [];
      if (input) copies.push({ label: contextText('contextMenu.tool.copyInput'), icon: 'copy', run: () => copyText(input) });
      if (body) copies.push({ label: contextText('contextMenu.tool.copyBody'), icon: 'copy', run: () => copyText(body) });
      const groups: MenuGroup[] = [selectionGroup(ctx), copies];
      const sessionId = el.closest<HTMLElement>('.tool-log-wrapper')?.dataset.sessionId ?? '';
      if (body && sessionId && el.classList.contains('error')) {
        const tooLong = body.length > DRAFT_MAX_CHARS ? contextText('contextMenu.blocked.tooLong') : '';
        groups.push([{ label: contextText('contextMenu.ask.submenu'), submenu: [
          draftItem(contextText('contextMenu.ask.explainError'), sessionId, contextText('contextMenu.draft.explainError', { body: fenced(body) }), tooLong),
        ] }]);
      }
      groups.push(answerSubmenu(el));
      return nonEmpty(groups);
    },
  });

  // Trigger existing expand and collapse buttons for completed delegation groups and question cards.
  registerContextMenu({
    selector: '.lair-delegations .ld-bundle, .lair-question.is-done-fold',
    longPress: true,
    build: (el, ctx) => {
      const button = el.matches('.ld-bundle') ? el as HTMLButtonElement : el.querySelector<HTMLButtonElement>(':scope > .lair-approval-head > .lair-question-toggle');
      const label = button?.matches('.ld-bundle') ? button.querySelector('.ld-bundle-toggle')?.textContent ?? '' : button?.textContent ?? '';
      const open = button?.getAttribute('aria-expanded') === 'true';
      return nonEmpty([selectionGroup(ctx), button ? [{ label, icon: open ? 'arrow-up' : 'arrow-down', run: () => button.click() }] : []]);
    },
  });

  // Collapse delegations within task rows through the row itself. Use existing detail buttons for regular cards and built-in subagents.
  registerContextMenu({
    selector: '.lair-delegation[data-msg-id]',
    build: (el, ctx) => {
      const id = ((el as HTMLElement).dataset.msgId ?? '').replace(/^delegation:/, '');
      const actions = el.querySelector(':scope > .ld-foot > .ld-actions');
      const view = el.matches('.is-native')
        ? actions?.querySelector<HTMLButtonElement>(':scope > .lair-handoff-open')
        : el.querySelector<HTMLButtonElement>(':scope > .ld-head > .ld-open-detail');
      const stop = actions?.querySelector<HTMLButtonElement>(':scope > .ld-stop') ?? null;
      const busy = contextText('contextMenu.blocked.busy');
      const main: MenuGroup = [];
      const row = el.closest('.progress-child [data-open], .work-detail')?.previousElementSibling;
      if (!view && row instanceof HTMLButtonElement && row.matches('.progress-row')) {
        main.push({ label: resultText('result.deleg.result.menuFold'), icon: 'arrow-up', run: () => row.click() });
      }
      if (view) main.push({ label: view.getAttribute('aria-label') ?? view.textContent ?? '', icon: 'arrow-square-out', disabled: view.disabled ? busy : undefined, run: () => view.click() });
      // If results can fold, add the action for their current state using only card DOM data and the existing button handler.
      const fold = resultMenuState(el);
      const foldButton = fold && el.querySelector<HTMLButtonElement>(':scope > .ld-result .ld-result-toggle');
      if (fold && foldButton) main.push({ label: resultText(fold.open ? 'result.deleg.result.menuFold' : 'result.deleg.result.menuShowAll'), icon: fold.open ? 'arrow-up' : 'arrow-down', run: () => foldButton.click() });
      const sessionId = (el as HTMLElement).dataset.sessionId ?? '';
      if (id && sessionId && (el as HTMLElement).dataset.delegSave === '1') {
        main.push({ label: resultText('result.deleg.save'), icon: 'download-simple', disabled: app.backendUnavailable || app.restarting ? busy : undefined, run: () => { void saveDelegationFile(sessionId, id); } });
      }
      if (id) main.push({ label: contextText('contextMenu.deleg.copyId'), icon: 'copy', run: () => copyText(id) });
      const danger: MenuGroup = stop ? [{ label: stop.textContent ?? '', icon: 'stop', danger: true, disabled: stop.disabled ? busy : undefined, run: () => stop.click() }] : [];
      return nonEmpty([selectionGroup(ctx), main, danger]);
    },
  });

  // Trigger command and file approval buttons directly to preserve disabled and pending behavior. Check only presence and disabled state in the card DOM.
  registerContextMenu({
    // Browser approval cards (browser-approval.ts, data-approval-id) lack data-act on buttons, so list all card buttons in order below.
    selector: '.lair-approval[data-attempt-id], .lair-browser-approval[data-approval-id]',
    build: el => {
      const actions = el.querySelector(':scope > .lair-approval-actions');
      if (!actions) return null;
      const busy = contextText('contextMenu.blocked.busy');
      const items: MenuItem[] = [];
      if (el.matches('.lair-browser-approval')) {
        for (const button of Array.from(actions.querySelectorAll<HTMLButtonElement>(':scope > button'))) items.push({ label: button.textContent ?? '', disabled: button.disabled ? busy : undefined, run: () => button.click() });
        return items.length ? [items] : null;
      }
      for (const act of ['allow-once', 'allow-session', 'raise-full', 'deny']) {
        const button = actions.querySelector<HTMLButtonElement>(`:scope > button[data-act="${act}"]`);
        if (button) items.push({ label: button.textContent ?? '', disabled: button.disabled ? busy : undefined, run: () => button.click() });
      }
      return items.length ? [items] : null;
    },
  });

  // Conversation lists, current task cards and temporary sidebar rows all use .session-item[data-session-id].
  registerContextMenu({
    selector: '.session-item[data-session-id]',
    longPress: true,
    build: (el, ctx) => sessionGroups(el, ctx),
  });
}
