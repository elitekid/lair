import { projectOf } from './projects.js';
import { isNoFolderPathShape } from './state.js';
import { worktreeForFolder } from './worktree-ui.js';

/** Browser group for this pane. key identifies storage and tabs, folder sets the new tab working directory and port is the optional worktree port. */
export interface Target { key: string; folder: string; port?: number }

/** Use the same grouping with just a folder, such as the calling chat's working directory for AI UI commands. */
export function targetOfFolder(folder: string): Target {
  // Each folderless chat has its own neutral directory. Key by its exact path without merging into a broader parent project.
  if (folder && isNoFolderPathShape(folder)) return { key: folder, folder };
  const worktree = folder ? worktreeForFolder(folder) : undefined;
  if (worktree) return { key: projectOf(worktree.sourceRoot)?.path ?? worktree.sourceRoot, folder: worktree.dir, port: worktree.port };
  return { key: projectOf(folder)?.path ?? folder, folder };
}
