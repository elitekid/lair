/** Workspace listing row. relative is relative to the searched directory. */
export interface WorkspaceFile { path: string; relative: string; name: string; size: number; modifiedAt: string }
/** Other folder entry. Search results use the full path to a file in a subdirectory. */
export interface FolderEntry { name: string; path: string; kind: 'dir' | 'file'; size?: number; modifiedAt?: string; problem?: 'sensitive' | 'denied' }
/** Other folder listing. problem leaves entries empty. parent is null at root. outside means outside the working root. */
export interface FolderListing {
  root: string; path: string; parent: string | null; entries: FolderEntry[]; truncated: boolean;
  cut?: 'entries' | 'matches' | 'time'; limit?: number; query?: string;
  problem?: 'missing' | 'denied' | 'sensitive' | 'not-folder' | 'outside' | 'broad'; outside?: true;
}
export interface WorkspaceListing { root: string; items: WorkspaceFile[]; truncated: boolean;
  /** Reason and limit only when truncated by count (latest N without a query or N search results). */
  cut?: 'recent' | 'matches'; limit?: number;
  /** broad skips scanning a wide directory and leaves items empty. */
  skipped?: 'broad' }
export type WorkspaceScope = { sessionId: string } | { projectPath: string };
/** Session file source filters from the phone contract's FILE_FILTER_SOURCES via generated schedule-lists.ts. Used by backend input schemas and the library UI. */
export { FILE_FILTER_SOURCES as SESSION_FILE_SOURCES } from './schedule-lists';
import type { FILE_FILTER_SOURCES } from './schedule-lists';
export type SessionFileSource = typeof FILE_FILTER_SOURCES[number];
