import { randomUUID } from 'node:crypto';
import type { FolderPlace, ImportedFolderOutcome, ImportedFoldersInspection, ImportedFoldersMapResult, Project, Relocation, Session, SessionFolder } from '../shared/contracts';
import { samePath } from './path-compare';

/** Minimal service dependencies for folders imported from the legacy app. Access mutable values through getters. */
export interface ImportedFoldersDeps {
  sessions: Pick<Map<string, Session>, 'values' | 'set'>;
  folders: Pick<Map<string, SessionFolder>, 'get' | 'has'>;
  workspacePath: () => string | null;
  placeFolder: (place: FolderPlace, name: string) => { path: string; created: boolean; project?: Project };
  commitFolder: (folder: SessionFolder, placed: { path: string; created: boolean; project?: Project }) => void;
  active: { has: (id: string) => boolean };
  preparing: { has: (id: string) => boolean };
  delegationRuns: { values: () => Iterable<{ sessionId: string }> };
  saveHead: (next: Session) => void;
  changed: () => void;
}

/** Group sessions imported from the legacy app by sidebar folder without reading session contents. */
export function importedByFolder(deps: ImportedFoldersDeps): Map<string, Session[]> {
  const byFolder = new Map<string, Session[]>();
  for (const session of deps.sessions.values()) {
    if (session.importedFrom?.source !== 'lair' || !session.folderId || !deps.folders.has(session.folderId)) continue;
    const group = byFolder.get(session.folderId);
    if (group) group.push(session);
    else byFolder.set(session.folderId, [session]);
  }
  return byFolder;
}

/** inspect-imported-folders reports sidebar folders containing legacy imports, imported counts, counts still at the workspace root and linked directories. Never infer matches from folder names. */
export function inspectImportedFolders(deps: ImportedFoldersDeps): ImportedFoldersInspection {
  const root = deps.workspacePath();
  const rows = [...importedByFolder(deps)].map(([folderId, sessions]) => ({ folderId, name: deps.folders.get(folderId)!.name, conversations: sessions.length,
    atRoot: root ? sessions.filter(session => samePath(session.projectPath, root)).length : 0, path: deps.folders.get(folderId)!.path ?? null }));
  return { folders: rows };
}

/**
 * map-imported-folders validates each path via projectFolder. Register paths outside the workspace and existing projects,
 * commit the sidebar link together with registration, then update project directories for imported sessions neither running nor checking attachments.
 * Never create an empty destination folder. Replace even valid current paths without requiring relocatable.
 * For sessions with turns since import, record the move for the next turn to report to the engine. Report linked separately even when sessions are skipped.
 */
export function mapImportedFolders(deps: ImportedFoldersDeps, items: Array<{ folderId: string; path: string }>, trust: boolean): ImportedFoldersMapResult {
  const byFolder = importedByFolder(deps);
  const results: ImportedFolderOutcome[] = [];
  const done = new Set<string>();
  for (const item of items) {
    const folder = deps.folders.get(item.folderId);
    const name = folder?.name ?? '';
    const outcome: ImportedFolderOutcome = { folderId: item.folderId, name, changed: 0, skipped: [] };
    results.push(outcome);
    if (done.has(item.folderId)) { outcome.failed = '같은 폴더가 두 번 들어 있어.'; continue; }
    done.add(item.folderId);
    const sessions = byFolder.get(item.folderId);
    if (!folder || !sessions) { outcome.failed = '옛 Lair에서 가져온 대화가 든 폴더를 찾을 수 없어.'; continue; }
    let target: string;
    try {
      const placed = deps.placeFolder({ path: item.path, trust }, folder.name);
      target = placed.path;
      if (folder.path !== target || placed.project) {
        deps.commitFolder({ ...folder, path: target }, placed);
        if (folder.path !== target) outcome.linked = true;
      }
    } catch (error) { outcome.failed = error instanceof Error ? error.message : String(error); continue; }
    const skip = (reason: string) => {
      const row = outcome.skipped.find(entry => entry.reason === reason);
      if (row) row.count++; else outcome.skipped.push({ reason, count: 1 });
    };
    for (const session of sessions) {
      if (deps.active.has(session.id) || deps.preparing.has(session.id)) { skip('실행이나 첨부 확인 중'); continue; }
      if ([...deps.delegationRuns.values()].some(run => run.sessionId === session.id)) { skip('위임 실행 중'); continue; }
      if (session.projectPath === target) { skip('이미 그 경로'); continue; }
      const importedAt = Date.parse(session.importedFrom!.importedAt);
      const used = session.turns.some(turn => Date.parse(turn.createdAt) > importedAt);
      const next = { ...session };
      next.projectPath = target;
      // Clear the missing-folder field after linking a real directory or the next request will revert to a neutral folder.
      delete next.noFolder;
      if (used) {
        const last = session.turns.at(-1);
        const record: Relocation = { id: randomUUID(), from: session.projectPath, to: target, at: new Date().toISOString(), ...(last ? { afterTurnId: last.id } : {}) };
        next.relocations = [...(next.relocations ?? []), record].slice(-20);
      }
      try { deps.saveHead(next); } catch { skip('저장하지 못함'); continue; }
      deps.sessions.set(next.id, next);
      outcome.changed++;
    }
  }
  deps.changed();
  return { results };
}
