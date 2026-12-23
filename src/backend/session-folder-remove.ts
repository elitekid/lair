/** Remove a conversation folder and ungroup its conversations, formerly handled in service.ts. */
import type { Session, SessionFolder } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { copySession } from './turn-detail';

export interface SessionFolderRemoveDeps {
  folders: Map<string, SessionFolder>;
  sessions: ReadonlyMap<string, Session>;
  removeFolder(folderId: string, unfiled: Session[]): void;
  changed(): void;
}

export function removeSessionFolder(deps: SessionFolderRemoveDeps, folderId: string): void {
  if (!deps.folders.has(folderId)) throw new WireError(wire('wireRequests.service.sessionFolderNotFound'), '대화 폴더를 찾을 수 없어.');
  const members = [...deps.sessions.values()].filter(session => session.folderId === folderId);
  const unfiled = members.map(session => {
    const next = copySession(session);
    delete next.folderId;
    return next;
  });
  deps.removeFolder(folderId, unfiled);
  // Only clear grouping. Preserve live sessions and turns in place.
  for (const session of members) delete session.folderId;
  deps.folders.delete(folderId);
  deps.changed();
}
