// Connects the trash with the running app: what leaves memory on deletion, what comes back, and what is cleaned up at the very end.
import type { Project, Session, SessionFolder, Snapshot, Turn } from '../shared/contracts';
import { TRASH_KEEP_DEFAULT, type TrashView } from '../shared/requests/trash';
import { wire, WireError } from '../shared/i18n/wire';
import { branchCheckpoints, checkpointsBeforePacking, type BranchCheckpointDeps } from './branch-checkpoints';
import { logLine } from './app-log';
import type { SessionRemovalCleanup } from './session-removal-cleanup';
import type { AppSettings, SessionStore } from './store';
import type { TrashRow } from './store-trash';
import { screenWorkOf } from './sub-sessions';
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
  /** Take up a restored conversation. Called once everything restored together is in `sessions`. */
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
  /** Branch points that were read from packs. A cleanup must not open a pack each time, and needs them while a drive is away. */
  const packedPoints = new Map<string, Turn>();
  const branches: BranchCheckpointDeps = {
    sessions: protectedSessions, readRestoreOp: id => store.readRestoreOp(id),
    storedTurn(id, turnId) {
      const key = `${id}/${turnId}`;
      if (!store.trash.readsPack(id)) { packedPoints.delete(key); return store.storedTurn(id, turnId); }
      const turn = packedPoints.get(key) ?? store.storedTurn(id, turnId);
      if (turn) packedPoints.set(key, turn);
      return turn;
    },
  };
  /** A branch made from an archived conversation needs checkpoints its pack was not recorded with. Note them, so they stay known without the pack. */
  function notePackedPoints(rows: readonly TrashRow[]): void {
    const sources = new Set(protectedSessions().flatMap(session => session.branch ? [session.branch.fromSessionId] : []));
    for (const row of rows) {
      if (!row.location || !sources.has(row.sessionId) || !store.trash.readsPack(row.sessionId)) continue;
      const known = new Set(row.tables?.checkpoints);
      const ids = branchCheckpoints({ ...branches, sessions: () => protectedSessions().filter(session => session.id === row.sessionId || session.branch?.fromSessionId === row.sessionId) });
      if (ids.some(id => !known.has(id))) store.trash.noteCheckpoints(row.sessionId, ids);
    }
  }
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

  function view(): TrashView {
    const items = trash.list();
    const along = trashedWith(items);
    return {
      items: items.map(item => {
        const screenWork = along(item.id).length;
        return screenWork ? { ...item, screenWork } : item;
      }),
      keepDays: deps.keepDays(),
    };
  }

  async function restoreOne(sessionId: string): Promise<void> {
    deps.refuseRestore();
    if (!trash.sessions.has(sessionId)) throw new WireError(wire('wireWork.undo.expired'));
    const session = await trash.restore(sessionId);
    let detached = false;
    // If the folder or project is gone, only the grouping is lost. Never infer it again from the path.
    if (session.folderId !== undefined && !deps.folders.has(session.folderId)) { delete session.folderId; detached = true; }
    if (session.projectId !== undefined && !deps.projects.has(session.projectId)) { delete session.projectId; detached = true; }
    // Screen work brought back without its conversation becomes its own, so it is no longer deleted along with that one.
    if (session.parent?.role && !sessions.has(session.parent.sessionId)) { delete session.parent.role; detached = true; }
    deps.cleanup.cancel(sessionId);
    sessions.set(sessionId, session);
    const origin = originOf(session);
    if (origin) removedImports.delete(origin);
    if (detached) store.saveHead(session, false);
  }

  /** Delegated screen work that went to the trash along with a conversation. What was deleted earlier by itself is left out. */
  function trashedWith(items = trash.list()): (sessionId: string) => Session[] {
    const work = new Map<string, Session[]>();
    for (const session of trash.sessions.values()) {
      if (!session.parent?.role) continue;
      const found = work.get(session.parent.sessionId);
      if (found) found.push(session);
      else work.set(session.parent.sessionId, [session]);
    }
    const movedAt = new Map(work.size ? items.map(item => [item.id, item.movedAt]) : []);
    return sessionId => screenWorkOf(sessionId, parent => work.get(parent) ?? [])
      .filter(item => movedAt.get(item.id)! >= movedAt.get(sessionId)!);
  }

  return {
    trash,
    /** Imports skip these. Holds conversations in the trash and those deleted for good. */
    removedImports: removedImports as ReadonlySet<string>,
    protectedSessions,
    /** Checkpoints of branches, including what was noted before the rows of a conversation went into a pack. */
    branchCheckpoints(): string[] {
      const rows = store.trash.packed();
      const ids = branchCheckpoints(branches);
      notePackedPoints(rows);
      return [...ids, ...rows.flatMap(row => row.tables?.checkpoints ?? [])];
    },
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
    /** Delegated screen work that went to the trash along with the conversation comes back with it. */
    async restore(sessionId: string): Promise<Snapshot> {
      const together = trashedWith()(sessionId);
      await restoreOne(sessionId);
      const back = [sessionId];
      for (const { id } of together) {
        // What cannot come back stays in the trash, where it can be restored by itself.
        try { if (trash.sessions.has(id)) { await restoreOne(id); back.push(id); } }
        catch (error) { logLine('backend', `trash: screen work not restored with its conversation: ${error}`); }
      }
      // Only now, so a chat coming back with the one it borrowed from does not take it for removed.
      // Read each again because a request started in the meantime replaces the object.
      for (const id of back) { const session = sessions.get(id); if (session) deps.adopt(session); }
      deps.changed();
      return deps.snapshot();
    },
    view,
    /** Only the user deletes for good, or time running out. Screen work that came along with a conversation goes with it. */
    async purge(sessionIds: readonly string[]): Promise<TrashView> {
      if (deps.aiCall()) throw new WireError(wire('wireWork.trash.userOnly'));
      const along = trashedWith();
      await trash.purge([...new Set(sessionIds.flatMap(id => [id, ...along(id).map(item => item.id)]))]);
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
