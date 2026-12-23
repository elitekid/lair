// Choose the recipient chat for the observed tab. Use the drawer during a peek and revert to the underlying pane when it closes.
import { t } from '../shared/i18n/browser.js';
import { app, focusedPane, paneSession, peekPane, type Pane } from './state.js';

/** Pin both pane and chat at the start and recheck both before inserting. */
export interface Aim { paneId: string; sessionId: string }

/** Only the drawer pane can receive content during a peek. Exclude the underlying pane. */
export function aimPane(id: string): Pane | undefined {
  if (peekPane) return peekPane.id === id ? peekPane : undefined;
  return app.panes.find(item => item.id === id);
}

/**
 * Resolve the observed tab's recipient from open panes in priority order: the chat requesting human input, the owner, then sharing chats.
 * If assigned but closed, return a reason without substituting another chat. If unassigned, use the pane at pin time, then the focused pane.
 * During a peek, the drawer chat takes precedence over all assignments.
 */
export function chooseAim(owners: readonly string[], pinnedPaneId: string | undefined): Aim | string {
  const candidates = peekPane ? [] : owners;
  for (const sessionId of candidates) {
    const owned = app.panes.find(item => !item.terminal && paneSession(item)?.id === sessionId);
    if (owned) return { paneId: owned.id, sessionId };
  }
  if (candidates.length) return t('browser.panel.aimNoOwnerPane');
  const chosen = pinnedPaneId ? aimPane(pinnedPaneId) : undefined;
  const chosenSession = chosen && !chosen.terminal ? paneSession(chosen) : undefined;
  if (chosen && chosenSession) return { paneId: chosen.id, sessionId: chosenSession.id };
  const pane = focusedPane();
  if (!pane) return t('browser.panel.noPane');
  if (pane.terminal) return t('browser.panel.paneIsTerminal');
  const session = paneSession(pane);
  if (!session) return t('browser.panel.noTarget');
  return { paneId: pane.id, sessionId: session.id };
}

/** Explain why a pinned target changed if the pane closed or switched chats. */
export function aimProblem(target: Aim | null): string {
  if (!target) return '';
  const pane = aimPane(target.paneId);
  return pane && !pane.terminal && paneSession(pane)?.id === target.sessionId ? '' : t('browser.panel.aimChanged');
}
