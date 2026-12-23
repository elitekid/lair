// The chat approval card and pending items list share visibility rules, button and click handler for granting full access to this conversation only.
// One backend respond-approval request (raiseToFull) confirms one-time approval and upgrades both the conversation setting and running turn.
import type { Approval, ApprovalMode, Session, SessionSummary } from '../shared/contracts.js';
import { GUEST_FEATURE_SESSION_APPROVAL } from '../remote/shared.js';
import { raiseToFullAllowed } from '../logic/approval-raise-offer.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { respondApproval, type ApprovalIds } from './approval-response.js';
import { hostSupports } from './host-features.js';
import { ensureFullConsent } from './session-approval.js';
import { app, paneSession } from './state.js';
import { inputOpen } from './view-only.js';
import { node } from './util.js';

/** Prevent duplicate clicks during consent. respondApproval handles duplicates while responding. */
let consenting = false;

/**
 * Offer full access for this conversation only for command or file change approvals when turn approval is below full,
 * the conversation is outside the setup assistant, input is enabled and the host advertises support.
 * Callers pass turn.execution?.approval ?? 'ask' for the turn's execution mode.
 */
export function raiseToFullOffered(kind: Approval['kind'], session: Pick<Session, 'settingsAssistant'>, executionApproval: ApprovalMode): boolean {
  return raiseToFullAllowed(kind, session, executionApproval) && inputOpen() && hostSupports(GUEST_FEATURE_SESSION_APPROVAL);
}

/**
 * Pending items lack execution approval mode. Look up the turn in an open pane for an exact check.
 * Otherwise use the unopened conversation's summary. Unknown execution mode means showing the button even if already full.
 * In that case the backend skips upgrading and saves only the conversation setting. Summary approval applies to the next turn.
 * Pass a per-render Map lookup as summaryOf. Without it, scan app.snapshot.
 */
export function raiseToFullOfferedFor(sessionId: string, turnId: string | undefined, kind: Approval['kind'],
  summaryOf?: (sessionId: string) => SessionSummary | undefined): boolean {
  if (!turnId) return false;
  for (const pane of app.panes) {
    const session = paneSession(pane);
    if (session?.id !== sessionId) continue;
    const turn = session.turns.find(item => item.id === turnId);
    if (turn) return raiseToFullOffered(kind, session, turn.execution?.approval ?? 'ask');
  }
  const summary = summaryOf ? summaryOf(sessionId) : app.snapshot?.sessions.find(item => item.id === sessionId);
  return !!summary && raiseToFullAllowed(kind, summary, 'ask') && inputOpen() && hostSupports(GUEST_FEATURE_SESSION_APPROVAL);
}

/** Full access button for this conversation only. Caller controls disabling and clicks. */
export function raiseToFullButton(disabled: boolean, run: () => void): HTMLButtonElement {
  const button = node('button', 'btn btn-ghost', chatText('chat.approval.raiseFull'));
  button.type = 'button';
  button.title = chatText('chat.approval.raiseFullTitle');
  button.dataset.act = 'raise-full';
  button.disabled = disabled;
  button.addEventListener('click', () => { if (!button.disabled) run(); });
  return button;
}

/** Request consent only once, then send one-time approval plus full access upgrade. Send nothing on cancellation. */
export async function raiseToFullRespond(ids: ApprovalIds, failText: (reason: string) => string): Promise<void> {
  if (consenting) return;
  consenting = true;
  let agreed = false;
  try {
    agreed = await ensureFullConsent({
      title: modelsText('models.sessionApproval.consent.title'),
      body: modelsText('models.sessionApproval.consent.body'),
      confirm: modelsText('models.sessionApproval.consent.confirm'),
      saveFailed: reason => modelsText('models.sessionApproval.consent.saveFailed', { reason }),
    });
  } finally { consenting = false; }
  if (!agreed) return;
  await respondApproval(ids, { decision: 'accept', raiseToFull: true }, failText);
}
