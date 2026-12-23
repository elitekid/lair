// Project relocation request and preview types. src/backend/project-relocate/ validates and computes plans.

/**
 * Point a registered project to its new disk location. Retain its ID, delegation policy, sources and memory.
 * Update only app records for the project and nested extra folders, conversations, organization folders, worktrees, schedules, sources, browser permissions and rewind history. Leave files in place.
 * dryRun returns only a RelocatePlan with change counts, blockers and planId.
 * Confirmation requires matching preview expectFrom and planId. Reject intervening changes or blockers.
 * Only users can open the picker, so accept the new path directly. Require trust outside the app workspace.
 * Broad drive, home, system or secret folders require broad from user confirmation or an AI app action. Block AI-originated instructions because this expands permissions.
 * When AI confirms within its own request and only its conversation blocks relocation, defer until completion and return outcome scheduled.
 */
export type RelocateProjectRequest = {
  kind: 'relocate-project';
  projectId: string;
  path: string;
  trust?: true;
  broad?: true;
  dryRun?: true;
  expectFrom?: string;
  planId?: string;
};

/**
 * Rename a registered directory within its parent and update the project name and recorded paths. Preserve ID, delegation policy, sources and memory.
 * The project name follows the folder. Trim name and reject separators, control or Windows-forbidden characters, reserved names, over 255 bytes, case-insensitive matches to the current name and existing folders.
 * dryRun returns only RelocatePlan with new path to, old and new names in rename, counts, blockers and planId.
 * Confirm only with matching preview expectFrom and planId. Reject intervening changes or blockers. Return Snapshot on confirmation.
 * Leave everything unchanged if another program prevents renaming. Reject app workspace or data directories, ancestors of either, folders containing other projects and names creating broad scope.
 * When AI confirms within its own request and only its conversation blocks renaming, defer until completion and return outcome scheduled.
 */
export type RenameProjectRequest = { kind: 'rename-project'; projectId: string; name: string; dryRun?: true; expectFrom?: string; planId?: string };

/**
 * no-workspace indicates a missing app workspace, restart-pending a pending workspace restart and running execution, attachment preparation, restart or planning.
 * terminal covers engine terminals, delegation active delegation, apply pending or active application, restore file restore locks and worktree-busy creation, setup, merge, cleanup or management locks.
 * schedule-precheck indicates scheduled preflight checks and pr-create active PR creation.
 * old-alive-worktrees indicates an existing old path with attached Git worktrees. source-read covers starting or ongoing project source reads.
 * github-read covers manual or watched GitHub PR queries under old or new paths or Git roots.
 */
export type RelocateBlockCode = 'no-workspace' | 'restart-pending' | 'running' | 'terminal' | 'delegation' | 'apply' | 'restore'
  | 'worktree-busy' | 'schedule-precheck' | 'pr-create' | 'old-alive-worktrees' | 'source-read' | 'github-read';

/** Group blockers by code and include affected sessionIds and path. */
export interface RelocateBlock { code: RelocateBlockCode; sessionIds?: string[]; path?: string }

/** Counts of stored fields that confirmation would update under the old path only. */
export interface RelocateCounts {
  sessions: number;
  sessionFolders: number;
  worktrees: number;
  schedules: number;
  sources: number;
  browserKeys: number;
  checkpoints: number;
  delegations: number;
  githubPrs: number;
  ruleTargets: number;
  extraFolders: number;
}

/** relocate-project dryRun result. At confirmation, recompute and compare planId by hashing from, to, affected conversations, counts and unmanaged worktrees. */
export interface RelocatePlan {
  kind: 'relocate-plan';
  projectId: string;
  from: string;
  to: string;
  planId: string;
  /** Old path still exists on disk, as when switching to a copy. */
  oldExists: boolean;
  counts: RelocateCounts;
  /** Sorted affected conversation IDs. */
  sessionIds: string[];
  /** Git worktrees untracked by Lair, queried only at preview and confirmation. root identifies the Git source at the new location. */
  unmanagedWorktrees: Array<{ root: string; path: string }>;
  /** Report Git roots where worktree listing failed instead of assuming an empty list. */
  unmanagedUnknown: string[];
  blocks: RelocateBlock[];
  /** rename-project only. Current and new folder names with destination to and actual disk state oldExists. */
  rename?: { fromName: string; toName: string };
  /** Defer confirmed changes until this AI request ends if its running conversation is the sole blocker. */
  deferred?: true;
}
