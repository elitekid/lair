// Worktree and merge stages, merge history and setup command records.
import type { WireText } from './i18n/wire';
import type { WORKTREE_MERGE_METHODS, WORKTREE_MERGE_OUTCOMES } from './schedule-lists';

/**
 * Worktree management record retained independently after session deletion.
 * Stages include creating, ready for use, removed and broken requiring recovery.
 */
export type WorktreeStage = 'creating' | 'preparing' | 'setup-failed' | 'ready' | 'merging' | 'recovery-needed' | 'removed' | 'broken';
/** squash combines changes into one commit and merge preserves commits with --no-ff. */
export type WorktreeMergeMethod = (typeof WORKTREE_MERGE_METHODS)[number];
/** Persist the current merge phase so startup can reconcile it with the original repository after interruption. */
export interface WorktreeMergeStep {
  phase: 'start' | 'merge' | 'squash' | 'squash-commit';
  /** Original HEAD before merging (full OID). */
  sourceHead: string;
  /** Worktree HEAD to merge (full OID). */
  worktreeHead: string;
  method: WorktreeMergeMethod;
  startedAt: string;
  /** Squash recovery data includes pre-merge original and worktree HEAD tree OIDs, commit message and intended files only when at most 500. */
  sourceTree?: string;
  worktreeTree?: string;
  message?: string;
  planned?: string[];
}
/** Merge history includes worktree commit, resulting original commit, method and time. */
export interface WorktreeMerged { sourceOid: string; resultOid: string; method: WorktreeMergeMethod; at: string }
/** Setup command run with output stored in logFile under the app data directory. */
export interface WorktreeSetup {
  command: string;
  startedAt: string;
  finishedAt?: string;
  /** Exit code, omitted for signals, timeouts and launch failures. */
  exitCode?: number;
  /** Last 200 lines of output on failure. */
  tail?: string;
  logFile: string;
  /** User chose to skip setup and start. */
  skipped?: true;
}

/** Cleanup preview. lose includes the count and first 10 names of items at risk. */
export interface WorktreeCleanPreview {
  error?: string;
  /** Localization key for fixed app errors only. Fall back to error and omit the key for messages containing raw Git output. */
  errorI18n?: WireText;
  /** Worktree directory already missing. */
  missing?: true;
  head: string;
  /** Unmerged commits since the last merged worktree commit or base if never merged. Use the smaller count when GitHub merge evidence applies. */
  unmerged: number;
  /** GitHub merge evidence from a numbered PR contributed to the commit loss estimate. */
  remoteMerged?: { number: number; url: string };
  tracked: number;
  untracked: number;
  ignored: number;
  submodules: number;
  lose: { count: number; names: string[]; /** Localization keys parallel to names for fixed app messages only. Fall back to names. */ namesI18n?: Array<WireText | null> };
  branch: { name: string; exists: boolean; /** Automatically delete app-owned branches matching the last merged worktree commit. */ autoDelete: boolean };
}

/** 'worktree-merge' response with fields specific to the outcome. */
export interface WorktreeMergeResult {
  outcome: (typeof WORKTREE_MERGE_OUTCOMES)[number];
  message: string;
  /** Localization key for fixed app messages. Fall back to message. */
  messageI18n?: WireText;
  /** Conflicting files for conflict or sync-conflict. */
  conflicts?: string[];
  /** New original HEAD after a merge (full OID). */
  resultOid?: string;
  /** First 30 lines of git status --short in the original repository for recovery-needed. */
  status?: string[];
}

/** Copy preview. skipped lists omitted entries such as links and their reasons. */
export interface WorktreeIncludePreview {
  sourceRoot: string;
  /** Original repository root contains .worktreeinclude. */
  hasPatternFile: boolean;
  hash: string;
  files: Array<{ path: string; size: number }>;
  skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }>;
  count: number;
  bytes: number;
  /** Exceeding 1,000 files or 200MB total blocks approval. */
  overLimit?: string;
  overLimitI18n?: WireText;
  /** Current revision matches the approved one. */
  approved: boolean;
  /** Previously approved revision has changed. */
  changed: boolean;
}

/** One-line suffix for the service's worktree creation notice with a Korean message and equivalent localization key. */
export interface StartNote { text: string; i18n: WireText }
