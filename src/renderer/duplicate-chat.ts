// Duplicate a chat through the last completed request using the branch request's whole argument and open the copy.
// Read history via sessionState at execution so the source chat need not be open.
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import { GUEST_FEATURE_DUPLICATE_CHAT } from '../remote/shared.js';
import { active, adoptCreatedSession, app, chatPaneFor, drafts, focusedPane, refreshAllAndWait } from './state.js';
import { hostSupports } from './host-features.js';
import { toast } from './modals.js';
import { messageOf } from './util.js';

/** Return a synchronous summary-only disabled reason or empty text. Summaries lack request counts, so report empty chats at execution. */
export function duplicateRefusal(summary: { temporary?: true; terminal?: unknown }): string {
  if (summary.terminal) return sidebarText('sidebar.row.duplicateTerminal');
  // Block older hosts that would ignore whole and perform a normal rewind.
  if (!hostSupports(GUEST_FEATURE_DUPLICATE_CHAT)) return sidebarText('sidebar.row.duplicateHost');
  return summary.temporary ? sidebarText('sidebar.row.duplicateTemporary') : '';
}

/** Prevent overlapping copies of the same chat. */
const copying = new Set<string>();

export async function duplicateChat(sessionId: string): Promise<void> {
  if (copying.has(sessionId)) return;
  copying.add(sessionId);
  try {
    // Capture the destination before requesting so focus changes cannot redirect it. For terminals, chatPaneFor selects the last chat pane at completion as in sidebar openSession.
    const target = focusedPane();
    // Copy through the last completed request even while one runs. Only one can run, so inspect just the last few.
    const state = await window.lair.sessionState(sessionId, 3);
    const last = [...state.session?.turns ?? []].reverse().find(turn => !active(turn.status));
    if (!last) { toast(sidebarText('sidebar.duplicate.empty'), 4000); return; }
    const value = await window.lair.request({ kind: 'branch-create', sessionId, atTurnId: last.id, branchKind: 'rewind', requestId: crypto.randomUUID(), whole: true });
    const created = value.session;
    if (!created) throw new Error(sidebarText('sidebar.duplicate.noResult'));
    drafts.receive(created.id, value.draft || { text: '', revision: 0 });
    const pane = chatPaneFor(app.panes.includes(target) ? target : focusedPane());
    if (pane) adoptCreatedSession(pane, created);
    toast(sidebarText('sidebar.duplicate.done'), 5000);
  } catch (reason) {
    toast(sidebarText('sidebar.duplicate.failed', { reason: messageOf(reason) }), 8000);
  } finally {
    copying.delete(sessionId);
    await refreshAllAndWait();
  }
}
