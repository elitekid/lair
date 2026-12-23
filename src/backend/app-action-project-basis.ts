// Check project registration plan paths using only the necessary service values.
import { wireOf } from '../shared/i18n/wire';
import type { Project } from '../shared/contracts';
import type { AppActionProjectBasis } from './app-actions';
import { noWorkspaceError } from './file-targets';
import { projectFolder as projectFolderOf } from './folder-placement';
import { message } from './requests/common';
import { projectName } from './requests/projects';

/** Read the app workspace (null if absent), data directory and registered projects. */
export interface AppActionProjectBasisReads { workspacePath: string | null; dataDirectory: string; projects: Iterable<Project> }

/** Use add-project's projectFolder checks inside and outside the workspace to resolve canonical paths and detect existing registrations without throwing. */
export function readAppActionProjectBasis(path: string, reads: AppActionProjectBasisReads): AppActionProjectBasis {
  const root = reads.workspacePath;
  if (!root) { const none = noWorkspaceError(); return { error: none.message, errorI18n: none.i18n }; }
  try {
    const real = projectFolderOf(path, true, { workspaceRoot: root, dataDirectory: reads.dataDirectory, broad: true });
    return { path: real, name: projectName(real), registered: [...reads.projects].some(project => project.path === real) };
  } catch (error) {
    return { error: message(error), errorI18n: wireOf(error) };
  }
}
