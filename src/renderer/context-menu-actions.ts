// Shared menu helpers for secondary surfaces including sidebar, files and panels.
// Build items synchronously using current state only for disabled reasons. Defer IPC such as listing and opening until run.
// Reveal files and launch editors through the same window.lair.editors and openInEditor APIs as changes.ts showEditorMenu.
// file-open-actions.ts handles availability and execution for file reveal and opening HTML in a browser so viewer header buttons avoid heavy dependencies here.
import { closeContextMenu, isContextMenuOpen, openContextMenu, type MenuContext, type MenuItem } from './context-menu.js';
import { EDITOR_KEY, editorLabel } from './external-editor.js';
import { editorBlocked, openWith, where, type Source } from './file-open-actions.js';
import { appendToComposer, composerOpen, fillComposer, promptLocked, reviewTarget, type ReviewTarget } from './composer.js';
import { toast } from './modals.js';
import { app, drafts, focusedPane, newChatText, openShellTerminal, paneSession, sessionPanes, type Pane } from './state.js';
import { messageOf } from './util.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import type { ExternalEditor } from '../shared/contracts.js';
import { t as changesText } from '../shared/i18n/changes.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

export { revealItem } from './file-open-actions.js';
import { DRAFT_MAX, draftTooLongMessage } from './drafts.js';
import { copyText } from './context-menu-open.js';
export { copyText, editorItem, pickEditor, terminalItem } from './context-menu-open.js';


/**
 * Target an Ask AI draft at the chat focused when the menu opened if it belongs to one of the folders.
 * Reuse the lightweight synchronous Git quote check (composer.reviewTarget). Return the first folder's reason if blocked.
 */
export interface DraftTarget { sessionId: string; reason?: string; /** For a pane without a chat yet, target its composer at menu open via the existing Git quote appendToComposer. */ fresh?: ReviewTarget }

export function draftTarget(folders: string[]): DraftTarget {
  let first: ReviewTarget | undefined;
  for (const folder of folders) {
    if (!folder) continue;
    const target = reviewTarget(folder);
    if (target.ok && target.sessionId && !composerOpen(paneSession(focusedPane()) ?? null)) return { sessionId: '', reason: inputBlockReason(true) || contextText('contextMenu.blocked.busy') };
    if (target.ok) return target.sessionId ? { sessionId: target.sessionId } : { sessionId: '', fresh: target };
    first ??= target;
  }
  return { sessionId: '', reason: first?.reason || contextText('contextMenu.blocked.busy') };
}

/**
 * Capture the focused chat at menu open regardless of folder for notepad insertion.
 * Use the focused chat, fresh for a new chat or a reason for terminals. Check input as in draftTarget.
 */
export function focusedDraftTarget(): DraftTarget {
  return draftTargetFor(focusedPane());
}

/** Apply focusedDraftTarget checks to the supplied pane. Read promptLocked from pane state because the composer DOM can still reflect the previous focus. */
export function draftTargetFor(pane: Pane): DraftTarget {
  if (pane.terminal) return { sessionId: '', reason: composerText('composer.review.paneTerminal') };
  const session = paneSession(pane) ?? null;
  if (promptLocked(pane, session)) return { sessionId: '', reason: composerText('composer.block.inputUnavailable') };
  if (!inputOpen()) return { sessionId: '', reason: inputBlockReason(true) || contextText('contextMenu.blocked.busy') };
  if (session && !composerOpen(session)) return { sessionId: '', reason: inputBlockReason(true) || contextText('contextMenu.blocked.busy') };
  if (session) return { sessionId: session.id };
  return { sessionId: '', fresh: { ok: true, title: composerText('composer.review.newChat'), reason: '', paneId: pane.id, sessionId: '' } };
}

/** Append after a blank line in the captured composer without sending. Recheck input on click and return true on insertion. */
export async function insertDraft(target: DraftTarget, text: string): Promise<boolean> {
  if (target.reason) return false;
  if (target.fresh) {
    // Pin new chats by pane because they lack IDs. appendToComposer requires unchanged focus and state.
    if (appendToComposer(text, target.fresh)) return true;
    toast(contextText('contextMenu.blocked.busy'), 3500);
    return false;
  }
  // Recheck input permissions that may have changed since opening. Keep the original target chat.
  const session = sessionPanes().map(paneSession).find(item => item?.id === target.sessionId);
  if (session ? !composerOpen(session) : !inputOpen()) { toast(inputBlockReason(true) || contextText('contextMenu.blocked.busy'), 3500); return false; }
  if (await fillComposer(target.sessionId, text)) return true;
  toast(contextText('contextMenu.blocked.busy'), 3500);
  return false;
}

/** Composer draft character limit matches the request draft limit. */
const QUOTE_MAX = 8000;

/** Use > lines as in browser selectionInline. Omit the source line for in-app content. */
function quoted(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '').split('\n').map(line => `> ${line}`.trimEnd()).join('\n');
}

export function copySelectionItem(text: string): MenuItem {
  return { label: contextText('contextMenu.selection.copy'), icon: 'copy', run: () => copyText(text) };
}

export function quoteSelectionItem(chat: DraftTarget, text: string): MenuItem & { run: () => void } {
  const tooLong = text.length > QUOTE_MAX ? contextText('contextMenu.selection.tooLong') : undefined;
  return { label: contextText('contextMenu.selection.toChat'), icon: 'chat-circle', disabled: chat.reason ?? tooLong, run: () => {
    const body = quoted(text);
    const freshPane = chat.fresh ? sessionPanes().find(item => item.id === chat.fresh!.paneId) : undefined;
    const base = (chat.sessionId ? drafts.get(chat.sessionId)?.text : freshPane ? newChatText(freshPane) : '') ?? '';
    const total = (base.trim() ? base.replace(/\s+$/, '').length + 2 : 0) + body.length;
    if (total > DRAFT_MAX) { toast(draftTooLongMessage(total), 4000); return; }
    void insertDraft(chat, body);
  } };
}

/** Use fillComposer to append after a blank line in the chat chosen at menu open. Never send. */
export function askItem(label: string, target: DraftTarget, text: () => string): MenuItem {
  return { label, disabled: target.reason, run: () => { void insertDraft(target, text()); } };
}

