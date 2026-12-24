// Popup windows and dialogs that pages open: when the panel follows a popup, where it returns on close and when a dialog is news.
import type { PreviewTab } from '../shared/contracts.js';

/** A person opened or reopened this popup from the tab on screen. */
export function popupRaised(change: PreviewTab, previous: PreviewTab | undefined, shownId: string | undefined): boolean {
  return Boolean(change.raised && change.raised !== previous?.raised && change.openerTabId && change.openerTabId === shownId);
}

/** Point remembered selections of a closed tab at its opener, or drop them. */
export function moveSelections(selections: Map<string, string>, closedId: string, openerId: string | undefined): void {
  for (const [key, tabId] of [...selections]) {
    if (tabId !== closedId) continue;
    if (openerId) selections.set(key, openerId); else selections.delete(key);
  }
}

/** A closing popup gives its place to the tab that opened it, if that is still open. Return the opener ID. */
export function returnToOpener(
  list: readonly PreviewTab[], closed: PreviewTab, shownId: string | undefined, sessionId: string | undefined, byProject: Map<string, string>, bySession: Map<string, string>,
): string | undefined {
  const openerId = closed.openerTabId;
  if (!openerId || !list.some(tab => tab.id === openerId)) return undefined;
  // The popup may be on screen as a fallback, without a remembered selection.
  if (sessionId && shownId === closed.id) bySession.set(sessionId, openerId);
  moveSelections(byProject, closed.id, openerId);
  moveSelections(bySession, closed.id, openerId);
  return openerId;
}

/** Known pending dialogs. */
const wasDialog = new Set<string>();

/** Is this dialog a new wait? */
export function dialogArrived(change: PreviewTab): boolean {
  if (!change.dialog) { wasDialog.delete(change.id); return false; }
  if (wasDialog.has(change.id)) return false;
  wasDialog.add(change.id);
  return true;
}

export function forgetDialog(tabId: string): void {
  wasDialog.delete(tabId);
}
