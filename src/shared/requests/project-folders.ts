// Additional project folder and broad scope requests. See requests/projects.ts for registration and placement and src/backend/project-folders.ts for validation.

/**
 * missing indicates an absent directory. branch identifies the HEAD branch and commit gives the first 7 commit characters for detached HEAD.
 * worktree indicates a .git file. Return empty values outside repositories. Re-exported by contracts.ts.
 */
export interface FolderStatus { missing?: true; branch?: string; commit?: string; worktree?: true }

/**
 * Replace all additional project folders (up to 8, excluding the primary) and return Snapshot.
 * Apply from the next request onward. broad grants consent only for new folders. Treat saved folders as already approved.
 */
export type SetProjectFoldersRequest = { kind: 'set-project-folders'; projectId: string; folders: string[]; broad?: true };

/** Broad scopes include drive roots, /Volumes and direct children (drive), home and ancestors (home), OS folders (system), secret folders and ancestors (secret). */
export type BroadKind = 'drive' | 'home' | 'system' | 'secret';

/** Check folder scope for user confirmation only. AI cannot call this read. Return blocked for missing paths or pseudo-filesystems. */
export type InspectFolderScopeRequest = { kind: 'inspect-folder-scope'; path: string };

/** Backend determines inspect-folder-scope results. UI selects confirmation text by kind alone. */
export interface FolderScopeInfo {
  /** Canonical path or the supplied path if resolution fails. */
  path: string;
  /** Broad scope type or null for ordinary folders. */
  kind: BroadKind | null;
  /** If this folder contains app data, warn that automatic approval excludes the data folder. */
  holdsData: boolean;
  /** Block pseudo-filesystems, paths inside app data, ordinary folders containing app data and missing paths even with consent. Show the save refusal without prompting. */
  blocked: boolean;
}
