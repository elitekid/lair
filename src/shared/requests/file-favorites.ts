export type FavoriteScope = 'session' | 'project';

export type FileFavoriteRequest =
  /** Add or remove a file for this chat (session) or all chats in its project (project). Default to the project if available, otherwise this chat. Resolve relative paths against the chat working directory. Files may be outside the project. Rejection codes are no-project, worktree-only, missing, is-folder, limit, temporary and sensitive. Reject sensitive locations such as secret files with sensitive, as the viewer does. */
  | { kind: 'set-file-favorite'; sessionId: string; path: string; scope?: FavoriteScope; on: boolean }
  /** Read chat and shared project file favorites. Default to the calling chat. Supply only projectId for project favorites alone. +N −M counts lines added and removed since the user last opened the source directly. */
  | { kind: 'file-favorites'; sessionId?: string; projectId?: string }
  /** Update the comparison baseline for the user who opened the source directly. */
  | { kind: 'file-favorite-seen'; sessionId: string; path: string };

export interface FileFavoriteItem {
  id: string;
  scope: FavoriteScope;
  path: string;
  name: string;
  folder: string;
  outsideProject: boolean;
  state: 'ok' | 'changed' | 'missing' | 'unknown';
  mtime?: number;
  seenAt?: number;
  added?: number;
  removed?: number;
  addedLines?: string[];
  removedLines?: string[];
  moreLines?: number;
}

export interface FileFavorites {
  session: FileFavoriteItem[];
  project: { id: string; name: string; items: FileFavoriteItem[] } | null;
}

export type SetFileFavoriteResult = FileFavorites & { scope: FavoriteScope; projectName?: string; path: string; on: boolean };
