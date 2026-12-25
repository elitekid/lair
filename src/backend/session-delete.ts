import type { Session, Snapshot } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { currentEdits } from './requests/session-edits';
import { onlyScheduledRequests } from './session-delete-block';
import type { SessionStore } from './store';
import { screenWorkOf, type IndexedSessions } from './sub-sessions';

interface SessionDeletionDeps {
  store: Pick<SessionStore, 'wasRemoved'>;
  sessions: Pick<IndexedSessions, 'get' | 'values' | 'childLinks'>;
  hold(matches: (id: string) => boolean): Promise<() => void>;
  snapshot(): Snapshot;
  blocker(session: Session): WireError | undefined;
  cancelApprovals(id: string): void;
  /** Mark the conversation as deleted and take it out of the list. Its data stays. */
  toTrash(session: Session): void;
  /** End an engine a killed app left running in this conversation. */
  endLeftover(id: string): void;
  scheduleCleanup(ids: string[]): void;
  prune(ids: string[]): void;
  changed(): void;
}

export function createSessionDeletion(deps: SessionDeletionDeps) {
  const screenWork = (id: string) => screenWorkOf(id, parent => deps.sessions.childLinks(parent));

  function finish(removed: string[]): void {
    deps.scheduleCleanup(removed);
    deps.prune(removed);
  }

  function removeRecord(session: Session): void {
    deps.cancelApprovals(session.id);
    deps.toTrash(session);
    deps.endLeftover(session.id);
    const batch = currentEdits()?.deletion;
    const removed = batch?.removed ?? [];
    removed.push(session.id);
    // On partial deletion clean up only conversations actually deleted.
    if (batch) batch.finish ??= () => finish(removed);
    else finish(removed);
    deps.changed();
  }

  /**
   * Move the conversation to the trash. Only trash.ts deletes conversations for good.
   * Return the original deletion result for repeated requests to delete the same conversation.
   */
  function remove(sessionId: string): Snapshot {
    const session = deps.sessions.get(sessionId);
    if (!session) {
      if (deps.store.wasRemoved(sessionId)) return deps.snapshot();
      throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
    }
    const together = [session, ...screenWork(sessionId)];
    for (const item of together) {
      const blocker = deps.blocker(item);
      if (blocker) throw blocker;
    }
    // The conversation goes first, so whatever has a later time in the trash went along with it.
    for (const item of together) removeRecord(item);
    return deps.snapshot();
  }

  // Close retained engine connections first and prevent retention during deletion.
  async function withHold<T>(matches: (id: string) => boolean, work: () => T): Promise<T> {
    const release = await deps.hold(matches);
    try {
      return work();
    } finally {
      release();
    }
  }

  /** Also match delegated screen work of a matching conversation. */
  function within(matches: (id: string) => boolean): (id: string) => boolean {
    return id => {
      const seen = new Set<string>();
      for (let at: string | undefined = id; at !== undefined && !seen.has(at);) {
        if (matches(at)) return true;
        seen.add(at);
        const parent: Session['parent'] = deps.sessions.get(at)?.parent;
        at = parent?.role === 'screen' ? parent.sessionId : undefined;
      }
      return false;
    };
  }

  function canDeleteWithSchedule(session: Session): boolean {
    return !!session.scheduled && onlyScheduledRequests(session) && !deps.blocker(session)
      && !screenWork(session.id).some(item => deps.blocker(item));
  }

  function forSchedule(scheduleId: string): Promise<void> {
    const matches = (session: Session | undefined) => session?.scheduled?.scheduleId === scheduleId && onlyScheduledRequests(session);
    return withHold(within(id => matches(deps.sessions.get(id))), () => {
      // The user may have sent a request or the conversation may have become busy while waiting for closure.
      for (const session of deps.sessions.values()) {
        if (session.scheduled?.scheduleId === scheduleId && canDeleteWithSchedule(session)) {
          for (const item of [session, ...screenWork(session.id)]) removeRecord(item);
        }
      }
    });
  }

  return {
    remove,
    async removeHeld(id: string) {
      const batch = currentEdits()?.deletion;
      if (!batch) return withHold(within(match => match === id), () => remove(id));
      batch.release ??= await deps.hold(within(match => batch.targets.has(match)));
      return remove(id);
    },
    forSchedule, canDeleteWithSchedule,
  };
}
