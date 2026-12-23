/** Sort session folders and handle reorder-session-folders. */
import type { SessionFolder } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';

export interface SessionFolderOrderDeps {
  folders: Map<string, SessionFolder>;
  saveFolder(folder: SessionFolder): void;
  changed(): void;
}

/** Sort folders with order first by that value, then unordered folders by creation time and ID. */
export function sortedFolders(folders: Iterable<SessionFolder>): SessionFolder[] {
  return [...folders].sort((a, b) => {
    if (a.order !== b.order && (a.order === undefined || b.order === undefined)) return a.order === undefined ? 1 : -1;
    return (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  });
}

/**
 * Put supplied IDs first, append omitted folders in existing order and save order as 0..n-1.
 * Reject unknown or duplicate IDs without saving anything.
 */
export function reorderSessionFolders(deps: SessionFolderOrderDeps, folderIds: string[]): void {
  const seen = new Set<string>();
  for (const id of folderIds) {
    if (!deps.folders.has(id)) throw new WireError(wire('wireRequests.service.sessionFolderNotFound'), '대화 폴더를 찾을 수 없어.');
    if (seen.has(id)) throw new WireError(wire('wireRequests.service.sessionFolderNotFound'), '겹친 대화 폴더 번호가 있어.');
    seen.add(id);
  }
  const rest = sortedFolders(deps.folders.values()).filter(folder => !seen.has(folder.id));
  const next = [...folderIds.map(id => deps.folders.get(id)!), ...rest].map((folder, order): SessionFolder => ({ ...folder, order }));
  // Save only changed folders and update memory as each save succeeds.
  // Notify once even on partial save failure because some folders may already have changed.
  try {
    for (const folder of next) {
      if (deps.folders.get(folder.id)?.order === folder.order) continue;
      deps.saveFolder(folder);
      deps.folders.set(folder.id, folder);
    }
  } finally { deps.changed(); }
}
