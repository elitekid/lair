// After batch or user_asked restarts, collapse only history before the last request and place the restart row below follow-up chips at the bottom.
// newWork bypasses this module, collapsing through the last request and keeping the row in the request list.
import type { Compaction, Session } from '../shared/contracts.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as fpText } from '../shared/i18n/file-preview.js';
import { app, paneSession, scheduleRender, type Pane } from './state.js';
import { node } from './util.js';

/**
 * Completed restart excluding newWork with afterTurnId matching the last request. Render its row below the chips outside the request list.
 * Scan only compaction records, never all requests. Return none when viewing an earlier range.
 */
export function tailRestart(pane: Pane, session: Session | null | undefined): Compaction | undefined {
  const last = session?.turns.at(-1);
  if (!session || !last || pane.anchor) return undefined;
  let found: Compaction | undefined;
  for (const item of session.compactions ?? []) {
    if (item.restart && !item.restart.newWork && item.status === 'completed' && item.afterTurnId === last.id) found = item;
  }
  return found;
}

/** Expand or collapse the previous history count at the top of the list using .lair-compaction styling. */
export function priorRecordsRow(pane: Pane, restart: Compaction, prior: number): HTMLElement {
  const expanded = pane.expandedRestart === restart.id;
  const row = node('div', 'lair-compaction is-completed');
  row.dataset.msgId = `restart-fold:${restart.id}`;
  row.dataset.ts = restart.completedAt || restart.createdAt;
  row.setAttribute('role', 'status');
  const body = node('span', 'lair-compaction-body');
  body.append(node('span', 'lair-compaction-text', fpText('filePreview.compaction.priorTurns', { n: prior })));
  const toggle = node('button', 'lair-handoff-open lair-compaction-open', expanded ? chatText('chat.compaction.collapse') : chatText('chat.compaction.expand'));
  toggle.type = 'button';
  toggle.title = expanded ? chatText('chat.compaction.collapseTitle') : chatText('chat.compaction.expandTitle');
  toggle.addEventListener('click', () => { pane.expandedRestart = expanded ? '' : restart.id; pane.follow = false; scheduleRender(); });
  body.append(toggle);
  row.append(body);
  return row;
}

/**
 * Show the restart row below the chips even when chips are absent or disabled. build creates the row with summary viewing only and no collapse toggle.
 * Reuse the previous row when keys match. No subscriptions or timers require cleanup.
 */
export function renderRestartTail(pane: Pane, host: HTMLElement, build: (session: Session, item: Compaction) => HTMLElement) {
  const wrap = host.querySelector<HTMLElement>('[data-role="restart-tail"]');
  if (!wrap) return;
  const session = paneSession(pane);
  const item = pane.showingNew ? undefined : tailRestart(pane, session);
  wrap.classList.toggle('hidden', !item);
  // Key only fields affecting row appearance. Avoid serializing the full summary.
  const key = session && item ? [session.id, item.id, item.status, item.completedAt ?? '', item.hasSummary ? 1 : 0, app.backendUnavailable ? 1 : 0, app.restarting ? 1 : 0, uiLocale()].join('|') : '';
  if (wrap.dataset.key === key) return;
  wrap.dataset.key = key;
  wrap.replaceChildren();
  if (session && item) wrap.append(build(session, item));
}
