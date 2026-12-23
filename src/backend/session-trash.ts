// Connects the trash with the running app: what leaves memory on deletion, what comes back, and what is cleaned up at the very end.
import type { Project, Session, SessionFolder, Snapshot } from '../shared/contracts';
import { TRASH_KEEP_DEFAULT, type TrashView } from '../shared/requests/trash';
import { wire, WireError } from '../shared/i18n/wire';
import { branchCheckpoints, checkpointsBeforePacking, type BranchCheckpointDeps } from './branch-checkpoints';
import type { SessionRemovalCleanup } from './session-removal-cleanup';
import type { AppSettings, SessionStore } from './store';
import { createTrash } from './trash';

export interface SessionTrashDeps {
  store: Pick<SessionStore, 'trash' | 'directory' | 'remove' | 'removeOutcomes' | 'saveHead' | 'readRemovedImports' | 'storedTurn' | 'readRestoreOp'>;
  sessions: Map<string, Session>;
  folders: ReadonlyMap<string, SessionFolder>;
  projects: ReadonlyMap<string, Project>;
  keepDays(): number | null;
  saveKeepDays(days: number | null): void;
  /** Another job reads or replaces the whole history, or the app is closing. */
  busy(): boolean;
  /** Throw while conversations must not come back. */
  refuseRestore(): void;
  aiCall(): boolean;
  /** Drop what memory holds for the conversation besides `sessions`. */
  forget(session: Session): void;
  /** Take up a restored conversation that is already in `sessions`. */
  adopt(session: Session): void;
  cleanup: Pick<SessionRemovalCleanup, 'cancel' | 'finish'>;
  goodCopy(location: string, sha256: string): Promise<string | null>;
  changed(): void;
  snapshot(): Snapshot;
}

/** Days until a conversation in the trash is deleted for good. Null keeps it. */
export const trashKeepDays = (settings: AppSettings): number | null => settings.trashKeepDays === undefined ? TRASH_KEEP_DEFAULT : settings.trashKeepDays;

/** The ID this conversation had in the Lair it was imported from. Importing again skips deleted ones. */
const originOf = (session: Session): string | undefined => session.importedFrom?.source === 'lair' ? session.importedFrom.id : undefined;

export function createSessionTrash(deps: SessionTrashDeps) {
  const { store, sessions } = deps;
  /** Live conversations and those in the trash. Every cleanup of files must protect both. */
  const protectedSessions = (): Session[] => [...sessions.values(), ...trash.sessions.values()];
  const branches: BranchCheckpointDeps = {
    sessions: protectedSessions, storedTurn: (id, turnId) => store.storedTurn(id, turnId), readRestoreOp: id => store.readRestoreOp(id),
  };
  const trash = createTrash({
    directory: store.directory, store: store.trash, keepDays: deps.keepDays, busy: deps.busy,
    removeRows: session => store.remove(session.id, [], null, originOf(session)),
    async purged(session) {
      store.removeOutcomes(session.id);
      await deps.cleanup.finish(session);
    },
    checkpointsOf: session => checkpointsBeforePacking(session, branches),
    goodCopy: deps.goodCopy, changed: deps.changed,
  });
  const removedImports = store.readRemovedImports();
  for (const session of trash.sessions.values()) { const origin = originOf(session); if (origin) removedImports.add(origin); }

  const view = (): TrashView => ({ items: trash.list(), keepDays: deps.keepDays() });

  return {
    trash,
    /** Imports skip these. Holds conversations in the trash and those deleted for good. */
    removedImports: removedImports as ReadonlySet<string>,
    protectedSessions,
    /** Checkpoints of branches, including what was noted before the rows of a conversation went into a pack. */
    branchCheckpoints: (): string[] => [...branchCheckpoints(branches), ...store.trash.packed().flatMap(row => row.tables?.checkpoints ?? [])],
    /** Conversations in the trash that use this account. */
    accountUsers(id: string): number {
      let count = 0;
      for (const session of trash.sessions.values()) if (session.account === id) count++;
      return count;
    },
    protectedIds: (): Set<string> => new Set([...sessions.keys(), ...trash.sessions.keys()]),
    has: (sessionId: string): boolean => trash.sessions.has(sessionId) || trash.sessions.has(sessionId.toLowerCase()),
    move(session: Session): void {
      trash.move(session);
      sessions.delete(session.id);
      deps.forget(session);
      const origin = originOf(session);
      if (origin) removedImports.add(origin);
    },
    async restore(sessionId: string): Promise<Snapshot> {
      deps.refuseRestore();
      if (!trash.sessions.has(sessionId)) throw new WireError(wire('wireWork.undo.expired'));
      const session = await trash.restore(sessionId);
      let detached = false;
      // If the folder or project is gone, only the grouping is lost. Never infer it again from the path.
      if (session.folderId !== undefined && !deps.folders.has(session.folderId)) { delete session.folderId; detached = true; }
      if (session.projectId !== undefined && !deps.projects.has(session.projectId)) { delete session.projectId; detached = true; }
      deps.cleanup.cancel(sessionId);
      sessions.set(sessionId, session);
      const origin = originOf(session);
      if (origin) removedImports.delete(origin);
      if (detached) store.saveHead(session, false);
      deps.adopt(session);
      deps.changed();
      return deps.snapshot();
    },
    view,
    /** Only the user deletes for good, or time running out. */
    async purge(sessionIds: readonly string[]): Promise<TrashView> {
      if (deps.aiCall()) throw new WireError(wire('wireWork.trash.userOnly'));
      await trash.purge(sessionIds);
      return view();
    },
    setKeepDays(days: number | null): TrashView {
      if (deps.aiCall()) throw new WireError(wire('wireWork.trash.userOnly'));
      deps.saveKeepDays(days);
      trash.keepChanged();
      return view();
    },
  };
}

export type SessionTrash = ReturnType<typeof createSessionTrash>;
