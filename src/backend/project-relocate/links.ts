// Keep repairs in place because they reflect actual disk locations.
// Run git worktree repair <worktree paths...> once per source repository to reconnect moved worktrees.

/** Match gitRun in src/backend/git-changes.ts. Run Git arguments in cwd and return exit code and output. */
export type RunGit = (cwd: string, args: string[]) => Promise<{ code: number; out: string }>;

export interface RepairRepo { sourceRoot: string; worktreeDirs: string[] }

export interface RepairResult {
  ok: boolean;
  /** Successful sourceRoot values in execution order. */
  repaired: string[];
  /** First failure. Skip subsequent sources. */
  failed?: { sourceRoot: string; out: string };
}

/** Run once per source until the first failure. Skip sources with empty worktreeDirs. */
export async function repairWorktrees(runGit: RunGit, repos: Array<{ sourceRoot: string; worktreeDirs: string[] }>): Promise<RepairResult> {
  const repaired: string[] = [];
  for (const repo of repos) {
    if (!repo.worktreeDirs.length) continue;
    const result = await runGit(repo.sourceRoot, ['worktree', 'repair', ...repo.worktreeDirs]);
    if (result.code !== 0) return { ok: false, repaired, failed: { sourceRoot: repo.sourceRoot, out: result.out } };
    repaired.push(repo.sourceRoot);
  }
  return { ok: true, repaired };
}
