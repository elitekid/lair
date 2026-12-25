// Which original folder a path inside a managed worktree or isolated copy stands for. A leaf module: the worktree store uses it too.
import { isAbsolute, join, relative, sep } from 'node:path';
import type { WorktreeRecord } from '../shared/contracts';
import { within } from './workspace';

export type WorktreeAt = (path: string) => Pick<WorktreeRecord, 'dir' | 'sourceRoot' | 'prepRoot' | 'projectId'> | undefined;

/** Maximum hops through nested worktrees. */
const ORIGIN_HOPS = 4;

/**
 * Resolve original paths inside known worktrees as (prepRoot ?? sourceRoot) plus relative path. Repeat up to ORIGIN_HOPS for nested worktrees.
 * With projectPath, a worktree root resolves to the project it was made for when that project sits below the copied folder.
 */
export function originPath(path: string, worktree: WorktreeAt, projectPath?: (projectId: string) => string | undefined): string {
  // Only the worktree's own project counts: a parent's project says nothing about where a nested worktree was made.
  const own = worktree(path);
  const made = own?.projectId && !relative(own.dir, path) ? projectPath?.(own.projectId) : undefined;
  if (own && made && within(originPath(own.prepRoot ?? own.sourceRoot, worktree), made)) return made;
  let current = path;
  for (let hop = 0; hop < ORIGIN_HOPS; hop++) {
    const record = worktree(current);
    if (!record) break;
    const rest = relative(record.dir, current);
    if (isAbsolute(rest) || rest === '..' || rest.startsWith('..' + sep)) break;
    current = join(record.prepRoot ?? record.sourceRoot, rest);
  }
  return current;
}
