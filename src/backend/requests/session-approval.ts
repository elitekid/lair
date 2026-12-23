// Set or clear per-session approval modes using injected functions without importing the service or runtime.
// Allow changes during runs. Preserve execution.approval for the active request and apply changes on the next one.
import { WireError, wire } from '../../shared/i18n/wire';
import type { Session, Snapshot } from '../../shared/contracts';
import type { SessionApprovalRequest } from '../../shared/requests/session-approval';
import type { AppRequestHandlers } from './types';

export type SessionApprovalKind = SessionApprovalRequest['kind'];

export interface SessionApprovalDeps {
  session(id: string): Session | undefined;
  /** Whether app settings record initial consent for full access. */
  approvalConsent(): boolean;
  /** Save only the session header, leaving request rows untouched. Throw on failure. */
  saveHead(session: Session): void;
  changed(sessionId: string): void;
  snapshot(sessionId: string): Snapshot;
}

export function createSessionApprovalRequests(deps: SessionApprovalDeps) {
  return {
    /** Persist the new object before updating memory. */
    set(sessionId: string, approval: SessionApprovalRequest['approval']): Snapshot {
      const session = deps.session(sessionId);
      if (!session) throw new WireError(wire('wireWork.sessionApproval.noSession'));
      // The settings assistant (ask) uses fixed approval (effectiveApproval in session-approval.ts).
      if (session.settingsAssistant) throw new WireError(wire('wireWork.sessionApproval.fixed'));
      if (approval === 'full' && !deps.approvalConsent()) throw new WireError(wire('wireWork.sessionApproval.noConsent'));
      const next = { ...session };
      if (approval) next.approvalOverride = approval; else delete next.approvalOverride;
      deps.saveHead(next);
      if (approval) session.approvalOverride = approval; else delete session.approvalOverride;
      deps.changed(sessionId);
      return deps.snapshot(sessionId);
    },
  };
}

/**
 * Selecting full access in settings clears all session overrides, including stricter modes, so sessions follow settings.
 * Skip fixed sessions such as the settings assistant. Update memory only after each successful save.
 */
export function clearApprovalOverrides(sessions: Iterable<Session>, saveHead: SessionApprovalDeps['saveHead'], changed: (sessionId?: string) => void, snapshot: () => Snapshot): Snapshot {
  let cleared = false;
  try {
    for (const session of sessions) {
      if (!session.approvalOverride || session.settingsAssistant) continue;
      const next = { ...session };
      delete next.approvalOverride;
      saveHead(next);
      delete session.approvalOverride;
      changed(session.id);
      cleared = true;
    }
  } finally {
    // Notify once to refresh other windows even when unchanged settings emit no save event. Report cleared overrides even on partial failure.
    if (cleared) changed();
  }
  return snapshot();
}

export type SessionApprovalRequests = ReturnType<typeof createSessionApprovalRequests>;

/** Handlers by kind. */
export function sessionApprovalHandlers(requests: SessionApprovalRequests): AppRequestHandlers<SessionApprovalKind> {
  return {
    'set-session-approval': request => requests.set(request.sessionId, request.approval),
  };
}
