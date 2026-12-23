// Update titles and pins via rename-session and set-session-pinned. conversation-tags.ts handles tags.
// Inject only the required functions without importing the service or runtime.
import type { Session, Snapshot } from '../../shared/contracts';

export interface SessionDisplayDeps {
  /** Save only the session header and throw on failure. */
  saveHead(session: Session): void;
  changed(): void;
  changedList(): void;
  snapshot(sessionId: string): Snapshot;
}

export type SessionDisplayRequest = { kind: 'rename-session'; title: string } | { kind: 'set-session-pinned'; pinned: boolean };

export function setSessionDisplay(deps: SessionDisplayDeps, session: Session, request: SessionDisplayRequest): Snapshot {
  const next = { ...session };
  if (request.kind === 'rename-session') {
    next.title = request.title;
    next.customTitle = true;
  } else next.pinned = request.pinned;
  deps.saveHead(next);
  // Apply only saved display fields to preserve object references used by runs and attachment preparation.
  if (request.kind === 'rename-session') {
    session.title = next.title;
    session.customTitle = true;
  } else session.pinned = request.pinned;
  if (request.kind === 'set-session-pinned') deps.changedList(); else deps.changed();
  return deps.snapshot(session.id);
}
