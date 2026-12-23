// The terminal and remote gateway can open folders under the workspace, registered projects or recorded roots, plus the neutral folder for folderless sessions.
// Share this policy across the desktop main process and server by injecting only the required values and functions.
import { isNoFolderPath } from '../backend/no-folder';

interface FolderSnapshot { workspace: { path: string | null }; projects: Array<{ path: string }>; folderRoot?: { history?: string[] } }

export function workspaceOrProjectFolderOf(deps: { callBackend: (request: { kind: 'snapshot' }) => Promise<unknown>; insideFolder: (path: string, root: string) => boolean; dataDirectory: string }): (path: string) => Promise<boolean> {
  return async path => {
    // The empty folder under app data belongs to neither a workspace nor a project. Allow only an exact match, never a prefix.
    if (isNoFolderPath(deps.dataDirectory, path)) return true;
    const state = await deps.callBackend({ kind: 'snapshot' }) as FolderSnapshot;
    return Boolean(state.workspace.path && (deps.insideFolder(path, state.workspace.path)
      || state.projects.some(project => deps.insideFolder(path, project.path))
      || (state.folderRoot?.history ?? []).some(root => deps.insideFolder(path, root))));
  };
}
