// Attach additional folders to projects using injected callbacks without service or runtime imports.
// Apply changes from the next request. Active runs retain the initial run.folders list.
import { WireError, wire } from '../../shared/i18n/wire';
import type { Project, Snapshot } from '../../shared/contracts';
import type { FolderScopeInfo, InspectFolderScopeRequest, SetProjectFoldersRequest } from '../../shared/requests/project-folders';
import { broadKind, canonicalPath, checkBroad, holdsData } from '../broad-scope';
import { validateProjectFolders } from '../project-folders';
import type { AppRequestHandlers } from './types';

export type ProjectFolderKind = SetProjectFoldersRequest['kind'] | InspectFolderScopeRequest['kind'];

export interface ProjectFolderDeps {
  project(id: string): Project | undefined;
  /** App data directory for external project overlap checks. */
  dataDirectory(): string;
  /** Save one project row and throw on failure. */
  saveProject(project: Project): void;
  changed(): void;
  snapshot(): Snapshot;
}

export function createProjectFolderRequests(deps: ProjectFolderDeps) {
  return {
    /** Persist validated folders before updating memory. Remove the field for an empty list. */
    set(projectId: string, folders: string[], broad = false): Snapshot {
      const project = deps.project(projectId);
      if (!project) throw new WireError(wire('wireWork.projectFolders.noProject'), '프로젝트를 찾을 수 없어.');
      const checked = validateProjectFolders(project.path, folders, { dataDirectory: deps.dataDirectory() },
        project.folders?.map(folder => folder.path), { broad });
      const next: Project = { ...project };
      if (checked.length) next.folders = checked.map(path => ({ path })); else delete next.folders;
      deps.saveProject(next);
      if (next.folders) project.folders = next.folders; else delete project.folders;
      deps.changed();
      return deps.snapshot();
    },
    /**
     * Broad scope confirmation reads only canonical paths and one sensitive location list from disk. Reclassify blocked cases only. Return unresolvable paths unchanged as blocked.
     * Assume consent and check the first three unconditional blocks only. Reject pseudo-filesystems, paths inside app data and non-broad paths containing app data.
     */
    inspect(path: string): FolderScopeInfo {
      const data = deps.dataDirectory();
      let canonical: string;
      try { canonical = canonicalPath(path); } catch { return { path, kind: null, holdsData: false, blocked: true }; }
      let blocked = false;
      let kind: FolderScopeInfo['kind'];
      try { kind = checkBroad(canonical, { dataDirectory: data, consent: 'inherited' }); } catch { blocked = true; kind = broadKind(canonical, data); }
      return { path: canonical, kind, holdsData: holdsData(canonical, data), blocked };
    },
  };
}

export type ProjectFolderRequests = ReturnType<typeof createProjectFolderRequests>;

/** Request handlers by kind. */
export function projectFolderHandlers(requests: ProjectFolderRequests): AppRequestHandlers<ProjectFolderKind> {
  return {
    'set-project-folders': request => requests.set(request.projectId, request.folders, request.broad === true),
    'inspect-folder-scope': request => requests.inspect(request.path),
  };
}
