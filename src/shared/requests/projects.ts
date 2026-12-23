// Conversation folder, project registration and legacy Lair import folder mapping requests for AppRequest in contracts.ts.
import type { InspectFolderScopeRequest, SetProjectFoldersRequest } from './project-folders';
import type { RelocateProjectRequest, RenameProjectRequest } from './project-relocate';

// Re-export here for AppRequestResult in contracts.ts.
export type { RelocatePlan } from './project-relocate';

/** Bind a directory. 'new' creates under the new-folder location. path selects an existing folder. Require trust outside the workspace and broad consent for broad scopes. AI can supply trust and broad directly with path. */
export type FolderPlace = 'new' | { path: string; trust?: boolean; broad?: true };

export interface SessionFolder {
  id: string;
  name: string;
  /** Canonical absolute path independent of the folder name. Omit for organization-only folders. */
  path?: string;
  /**
   * Mark the default organization folder created automatically for a new project conversation.
   * Distinguish these folders by ID and never merge them by name.
   */
  auto?: true;
  createdAt: string;
  /** Zero-based sidebar order for manually created folders. Unordered folders follow in creation order. */
  order?: number;
}

export type ProjectPlaceRequest =
  /**
   * Set place to 'new' to create and link a directory under the new folder location or {path, trust} to link a selected existing directory.
   * Omit place for an organizational folder without a path.
   */
  | { kind: 'create-session-folder'; name: string; place?: FolderPlace }
  /** Create a backing directory or switch to a selected existing one. Preserve existing chat working directories. */
  | { kind: 'set-session-folder-path'; folderId: string; place: FolderPlace }
  /** New folder location. Accept only a directory selected by the main process. */
  | { kind: 'set-folder-root'; path: string }
  | { kind: 'rename-session-folder'; folderId: string; name: string }
  | { kind: 'remove-session-folder'; folderId: string }
  /** Move a chat and all descendants to an organizational folder (null for none). Preserve parent relationships and working directories. Return UI state (Snapshot). */
  | { kind: 'move-session-folder'; sessionId: string; folderId: string | null }
  /**
   * Reorder user-created folders. folderIds lists IDs from top to bottom. Reject unknown or duplicate IDs.
   * Append omitted folders in their existing order. Return UI state (Snapshot).
   */
  | { kind: 'reorder-session-folders'; folderIds: string[] }
  /** Change only project membership (null clears it) for the chat and all descendants. Preserve organizational folders and working paths. */
  | { kind: 'set-session-project'; sessionId: string; projectId: string | null }
  /** Register or unregister a project. Unregistering removes only the record. */
  /**
   * Registration outside the workspace requires trust. The UI supplies it only after explicit confirmation.
   * Broad folders require confirmed broad consent, which includes trust.
   * For AI app actions, the gateway supplies trust and broad after applying the conversation's approval mode.
   */
  | { kind: 'add-project'; path: string; trust?: boolean; broad?: true }
  | { kind: 'remove-project'; projectId: string }
  /** Align project paths by sidebar folder for chats imported from earlier Lair versions. Both operations require change permission. */
  | { kind: 'inspect-imported-folders' }
  | { kind: 'map-imported-folders'; items: Array<{ folderId: string; path: string }>; trust: boolean }
  /** Compute candidates for the startup prompt (read only, desktop window only, unavailable to remote guests). */
  | { kind: 'list-chat-folder-projects' }
  | SetProjectFoldersRequest
  | InspectFolderScopeRequest
  | RelocateProjectRequest
  | RenameProjectRequest;
