// Registered working directory types re-exported by contracts.ts.
import type { RolePolicy } from './role-policy';
import type { StoredAutoCompactField } from './requests/auto-compact';

/** Canonical absolute path of an additional project folder. */
export interface ProjectFolder { path: string }

/** Limit extra folders to fit engine arguments and the UI. */
export const PROJECT_FOLDER_LIMIT = 8;

/** Keep the registered folder name current on registration, rename and relocation. Change autoCompactTokens only through 'set-auto-compact-override'. */
export interface Project extends StoredAutoCompactField {
  id: string;
  name: string;
  path: string;
  /** Up to 8 folders in addition to the primary path. Omit for a single-folder project. */
  folders?: ProjectFolder[];
  /** Default organization folder ID survives renames. Recreate a deleted folder on the first new conversation. */
  defaultFolderId?: string;
  createdAt: string;
  /** Project group ID. Missing or deleted groups leave the project ungrouped. */
  groupId?: string;
  /** App-only project delegation policy. Fall back to global policy. */
  rolePolicy?: RolePolicy;
  /** Policy read status matches conversation rolePolicyState and defaults to ok. Keep rolePolicyRaw only in backend memory. */
  rolePolicyState?: 'retired' | 'unknown' | 'invalid';
  /** Opaque project policy revision populated only in project views and never persisted. */
  rolePolicyRevision?: string;
}
