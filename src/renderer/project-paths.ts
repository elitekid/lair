// Pure helpers for determining which project contains a folder. UI state also uses these for workspace separation,
// so keep this module independent of app state.
import type { Project, SessionSummary, WorktreeView } from '../shared/contracts.js';
import { GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { hostSupports } from './host-features.js';

const separator = () => window.lair.hostPlatform === 'win32' ? '\\' : '/';

/** Does path equal folder or lie inside it? */
export function insideFolder(path: string, folder: string): boolean {
  if (path === folder) return true;
  const sep = folder.startsWith('/') ? '/' : separator();
  return path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Choose the deepest project matching or containing the folder. */
export function deepestProject(path: string, projects: Project[]): Project | undefined {
  let best: Project | undefined;
  for (const project of projects) if (path && insideFolder(path, project.path) && (!best || project.path.length > best.path.length)) best = project;
  return best;
}

/**
 * Resolve conversation membership by stored projectId in the registry. A missing ID means no membership without path inference.
 * Worktree conversations also follow stored membership. Check file access, registered project discovery and working folder trust
 * separately by path containment via insideFolder and deepestProject. Membership grants neither project permissions nor a working folder.
 * Only legacy hosts without session-project omit projectId and require the old rules.
 * For worktrees prefer the recorded registered projectId, then the deepest project containing sourceRoot. Otherwise use the deepest project containing projectPath.
 * Never infer membership by path for unassigned conversations on newer hosts. hostKnows overrides the current window's host check for tests.
 */
export function homeProject(summary: Pick<SessionSummary, 'projectId'> & Partial<Pick<SessionSummary, 'projectPath' | 'worktreeId' | 'sourceRoot'>>,
  projects: Project[], worktrees: WorktreeView[] = [], hostKnows: boolean = hostSupports(GUEST_FEATURE_SESSION_PROJECT)): Project | undefined {
  if (hostKnows) return summary.projectId ? projects.find(project => project.id === summary.projectId) : undefined;
  if (summary.worktreeId) {
    const record = worktrees.find(item => item.id === summary.worktreeId);
    const linked = record?.projectId ? projects.find(project => project.id === record.projectId) : undefined;
    const root = record?.sourceRoot || summary.sourceRoot;
    return linked ?? (root ? deepestProject(root, projects) : undefined);
  }
  return summary.projectPath ? deepestProject(summary.projectPath, projects) : undefined;
}
