// Pane headers and temporary sidebar rows share this flow for ending temporary chats.
// Confirm and request end-temporary. On success replace affected panes with empty new chats and close that chat's right panel tabs.
// On failure show the error and preserve panes and tabs.
import { forgetTemporaryTurns } from './changes.js';
import { onSessionDeleted } from './file-library.js';
import { confirmDialog, toast } from './modals.js';
import { closeTemporaryTabs } from './panels.js';
import { app, drafts, endingNow, focusPane, peekPane, refreshAllAndWait, scheduleRender, showNewChat } from './state.js';
import { messageOf } from './util.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';

const RUNNING = new Set(['running', 'waiting-approval', 'stopping']);
const ending = new Set<string>();

/** An active temporary chat request changes confirmation to Stop and end. */
function running(sessionId: string): boolean {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  return Boolean(summary && (RUNNING.has(summary.status) || summary.compacting || summary.summarizing));
}

export async function endTemporary(sessionId: string): Promise<void> {
  if (ending.has(sessionId) || app.backendUnavailable) return;
  const stop = running(sessionId);
  const ok = await confirmDialog({ title: chatText('chat.temporary.confirmTitle'), body: chatText('chat.temporary.confirmBody'),
    confirmLabel: stop ? chatText('chat.temporary.stopAndEnd') : chatText('chat.temporary.end'), cancelLabel: commonText('common.cancel'), danger: true, defaultCancel: true });
  if (!ok || ending.has(sessionId)) return;
  ending.add(sessionId);
  endingNow.add(sessionId);
  try {
    // Stop and end if a new request started during confirmation.
    await window.lair.request({ kind: 'end-temporary', sessionId, ...(stop || running(sessionId) ? { stop: true as const } : {}) });
  } catch (reason) {
    toast(chatText('chat.temporary.endFailed', { reason: messageOf(reason) }), 7000);
    ending.delete(sessionId);
    endingNow.delete(sessionId);
    await refreshAllAndWait();
    return;
  }
  ending.delete(sessionId);
  endingNow.delete(sessionId);
  const focused = app.focusedId;
  for (const pane of [...app.panes]) {
    if (!pane.terminal && !pane.showingNew && pane.sessionId === sessionId) showNewChat(pane);
  }
  if (peekPane && !peekPane.showingNew && peekPane.sessionId === sessionId) peekPane.peek.close();
  // Restore the original pane if clearing panes moved focus.
  const back = app.panes.find(pane => pane.id === focused);
  if (focused !== app.focusedId && back) focusPane(back);
  drafts.forget(sessionId);
  closeTemporaryTabs(sessionId);
  forgetTemporaryTurns(sessionId);
  onSessionDeleted();
  scheduleRender();
  await refreshAllAndWait();
  toast(chatText('chat.temporary.ended'), 3000);
}
