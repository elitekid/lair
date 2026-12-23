// Resolve version history locations for result cards and viewer change indicators. Import only project-paths.ts and state.ts to avoid cycles.
import { deepestProject } from './project-paths.js';
import { app } from './state.js';

/** Return the history folder and slash-separated relative path. Prefer the containing chat working folder, then a containing registered project, then the app workspace root (including other files under it even when the chat lives separately in Lair Chats/…). Return nothing if none apply. */
export function versionFolder(sessionFolder: string | undefined, path: string): { folder: string; rel: string } | undefined {
  const within = (root: string) => {
    const base = root.replace(/[\\/]+$/, '');
    return path.startsWith(`${base}/`) || path.startsWith(`${base}\\`) ? path.slice(base.length + 1).split(/[\\/]/).join('/') : '';
  };
  const own = sessionFolder ? within(sessionFolder) : '';
  if (sessionFolder && own) return { folder: sessionFolder, rel: own };
  const project = deepestProject(path, app.snapshot?.projects ?? []);
  const rel = project ? within(project.path) : '';
  if (project && rel) return { folder: project.path, rel };
  const workspace = app.snapshot?.workspace?.path;
  const workspaceRel = workspace ? within(workspace) : '';
  return workspace && workspaceRel ? { folder: workspace, rel: workspaceRel } : undefined;
}
