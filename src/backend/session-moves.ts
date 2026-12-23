/** Move a conversation and all descendants, including grandchildren, to the same organizational folder or project. */
import type { AppRequest, Session, Snapshot } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { childrenByParent, currentEdits } from './requests/session-edits';

export interface SessionMoveDeps {
  sessions: ReadonlyMap<string, Session>;
  hasFolder(folderId: string): boolean;
  hasProject(projectId: string): boolean;
  saveHead(next: Session): void;
  changed(): void;
  snapshot(id: string): Snapshot;
}

/** Include this conversation and all descendants. Visit each once so cycles terminate. */
function withDescendants(deps: Pick<SessionMoveDeps, 'sessions'>, root: Session, destination: string | null): Session[] {
  // Share visited state only across consecutive trees moving to the same destination.
  const batch = currentEdits();
  if (batch && batch.destination !== destination) {
    batch.moved?.clear();
    batch.destination = destination;
  }
  if (batch?.moved?.has(root.id)) return [];
  const children = childrenByParent(deps.sessions.values());
  const seen = batch?.moved ?? new Set<string>();
  seen.add(root.id);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i].id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      queue.push(child);
    }
  }
  return queue;
}

/** Update memory after each successful save and notify once. Stop at the first save failure. */
function applyAll(deps: SessionMoveDeps, targets: Session[], change: (session: Session) => void): void {
  try {
    for (const session of targets) {
      const next = { ...session };
      change(next);
      deps.saveHead(next);
      change(session);
    }
  } finally { deps.changed(); }
}

type SessionMove = Extract<AppRequest, { kind: 'move-session-folder' | 'set-session-project' }>;

/** Change membership only, preserving working paths and worktree records even during execution. */
export function moveSession(deps: SessionMoveDeps, session: Session, request: SessionMove): Snapshot {
  if (request.kind === 'move-session-folder') {
    const { folderId } = request;
    if (folderId !== null && !deps.hasFolder(folderId)) throw new WireError(wire('wireRequests.service.moveFolderMissing'), '대화를 옮길 폴더를 찾을 수 없어.');
    applyAll(deps, withDescendants(deps, session, folderId), target => { if (folderId === null) delete target.folderId; else target.folderId = folderId; });
  } else {
    const { projectId } = request;
    if (projectId !== null && !deps.hasProject(projectId)) throw new WireError(wire('wireRequests.service.ownerProjectMissing'), '소속으로 정할 프로젝트를 찾을 수 없어.');
    applyAll(deps, withDescendants(deps, session, projectId), target => { if (projectId === null) delete target.projectId; else target.projectId = projectId; });
  }
  return deps.snapshot(session.id);
}
