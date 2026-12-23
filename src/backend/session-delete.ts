import type { Draft, Session, Snapshot } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { currentEdits } from './requests/session-edits';
import { detachWritePlaces } from './delegation-write';
import { keptFilesOf, onlyScheduledRequests } from './session-delete-block';
import type { KeptFiles, SessionStore } from './store';

/** Conversation restore window, two seconds longer than the ten-second UI notice. */
export const UNDO_DELETE_MS = 12_000;

export type RemovedSession = { session: Session; draft: Draft; keptInserted: boolean; origin?: string; until: number };

interface SessionDeletionDeps {
  store: Pick<SessionStore, 'wasRemoved' | 'readDraft' | 'withDetails' | 'directory'>;
  sessions: ReadonlyMap<string, Session>;
  hold(matches: (id: string) => boolean): Promise<() => void>;
  snapshot(): Snapshot;
  blocker(session: Session): WireError | undefined;
  cancelApprovals(id: string): void;
  forget(session: Session, kept: KeptFiles | null, origin: string | undefined): number;
  remember(slot: RemovedSession): void;
  scheduleCleanup(removed: Map<string, string[]>): void;
  clearUndoLost(): void;
  prune(ids: string[]): void;
  changed(): void;
  reportError(message: string): void;
}

export function createSessionDeletion(deps: SessionDeletionDeps) {
  function finish(removed: Map<string, string[]>): void {
    deps.scheduleCleanup(removed);
    deps.prune([...removed.keys()]);
  }

  function removeRecord(session: Session): void {
    deps.cancelApprovals(session.id);
    const files = keptFilesOf(session);
    const kept = files.length ? { deletedAt: new Date().toISOString(), files } : null;
    // Capture history and draft for restoration before deletion.
    const origin = session.importedFrom?.source === 'lair' ? session.importedFrom.id : undefined;
    const draft = deps.store.readDraft(session.id);
    const saved = structuredClone(deps.store.withDetails(session)); // Restoration rewrites this snapshot, so include all details.
    // Delete write delegation copies with the conversation. Mark them deleted in the snapshot because restoration cannot recover them.
    detachWritePlaces(deps.store.directory, saved);
    const left = deps.forget(session, kept, origin);
    deps.remember({ session: saved, draft, keptInserted: Boolean(kept), origin, until: Date.now() + UNDO_DELETE_MS });
    // Delete command delegation output files after the undo window expires unless restored in the meantime.
    const batch = currentEdits()?.deletion;
    const removed = batch?.removed ?? new Map<string, string[]>();
    removed.set(session.id, (session.delegations ?? []).flatMap(item => item.outputFile ? [item.outputFile] : []));
    deps.clearUndoLost();
    // On partial deletion clean up only slots actually deleted.
    if (batch) batch.finish ??= () => finish(removed);
    else finish(removed);
    deps.changed();
    if (left) deps.reportError(`대화는 지웠지만 결과 보관 파일 ${left}개를 지우지 못했어. 앱 데이터 폴더에 남아 있어도 대화를 되살리지는 않아.`);
  }

  /**
   * Delete conversation history, draft and saved result files. Preserve copied attachments.
   * Return the original deletion result for repeated requests to delete the same conversation.
   */
  function remove(sessionId: string): Snapshot {
    const session = deps.sessions.get(sessionId);
    if (!session) {
      if (deps.store.wasRemoved(sessionId)) return deps.snapshot();
      throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
    }
    const blocker = deps.blocker(session);
    if (blocker) throw blocker;
    removeRecord(session);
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

  function canDeleteWithSchedule(session: Session): boolean {
    return !!session.scheduled && onlyScheduledRequests(session) && !deps.blocker(session);
  }

  function forSchedule(scheduleId: string): Promise<void> {
    const matches = (session: Session | undefined) => session?.scheduled?.scheduleId === scheduleId && onlyScheduledRequests(session);
    return withHold(id => matches(deps.sessions.get(id)), () => {
      // The user may have sent a request or the conversation may have become busy while waiting for closure.
      for (const session of deps.sessions.values()) {
        if (session.scheduled?.scheduleId === scheduleId && canDeleteWithSchedule(session)) removeRecord(session);
      }
    });
  }

  return {
    remove,
    async removeHeld(id: string) {
      const batch = currentEdits()?.deletion;
      if (!batch) return withHold(match => match === id, () => remove(id));
      batch.release ??= await deps.hold(match => batch.targets.has(match));
      return remove(id);
    },
    forSchedule, canDeleteWithSchedule,
  };
}
