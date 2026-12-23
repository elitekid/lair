// Share approval requests, busy indicators and errors between chat cards and the review list.
// Callers provide the user-facing failure message in failText.
import type { BrowserOriginScope } from '../shared/browser-origins.js';
import type { Approval, ElicitationValue } from '../shared/contracts.js';
import { app, endApprovalResponse, refreshAllAndWait, scheduleRender, setApprovalError, startApprovalResponse } from './state.js';
import { messageOf } from './util.js';

export interface ApprovalIds { sessionId: string; turnId: string; attemptId: Approval['attemptId']; approvalId: Approval['id'] }
export interface ApprovalValue {
  decision: 'accept' | 'decline' | 'cancel';
  answers?: Record<string, string>;
  content?: Record<string, ElicitationValue>;
  scope?: BrowserOriginScope;
  remember?: true;
  allowFor?: 'session';
  handoff?: 'agent';
  /** Allow once and grant full conversation access only with decision 'accept'. Never send with other choices. */
  raiseToFull?: true;
}

/** Key for busy and error indicators. */
export function approvalKey(ids: ApprovalIds): string {
  return JSON.stringify([ids.sessionId, ids.turnId, ids.attemptId, ids.approvalId]);
}

export async function respondApproval(ids: ApprovalIds, value: ApprovalValue, failText: (reason: string) => string): Promise<boolean> {
  const key = approvalKey(ids);
  if (app.backendUnavailable || app.responding.has(key)) return false;
  startApprovalResponse(key); scheduleRender();
  let ok = false;
  try {
    await window.lair.request({ kind: 'respond-approval', sessionId: ids.sessionId, turnId: ids.turnId,
      attemptId: ids.attemptId, approvalId: ids.approvalId, decision: value.decision,
      ...(value.answers ? { answers: value.answers } : {}), ...(value.content ? { content: value.content } : {}),
      ...(value.scope ? { scope: value.scope } : {}), ...(value.remember ? { remember: value.remember } : {}),
      ...(value.allowFor ? { allowFor: value.allowFor } : {}), ...(value.handoff ? { handoff: value.handoff } : {}),
      ...(value.raiseToFull ? { raiseToFull: value.raiseToFull } : {}) });
    ok = true;
  } catch (reason) {
    setApprovalError(key, failText(messageOf(reason)));
  } finally {
    // Always clear busy state even if refetching fails.
    try { await refreshAllAndWait(); } finally { endApprovalResponse(key); scheduleRender(); }
  }
  return ok;
}
