// Result types moved unchanged from contracts.ts and re-exported there.

/** Sidebar folder with conversations imported from the previous app. atRoot counts conversations still using the app workspace as their project folder. path is the linked directory. No path is suggested. */
export interface ImportedFolderRow { folderId: string; name: string; conversations: number; atRoot: number; path: string | null }
export interface ImportedFoldersInspection { folders: ImportedFolderRow[] }
/** Per-folder result. failed means nothing changed. skipped counts skipped conversations and gives reasons. linked tracks directory changes independently of skipped conversations. */
export interface ImportedFolderOutcome { folderId: string; name: string; changed: number; skipped: Array<{ reason: string; count: number }>; linked?: boolean; failed?: string }
export interface ImportedFoldersMapResult { results: ImportedFolderOutcome[] }

/** Startup prompt candidates are registered projects whose paths exactly match a conversation folder path and appear in the new-folder location history. */
export interface ChatFolderProjectCandidate { projectId: string; name: string; path: string; folderName: string }
export interface ChatFolderProjectsInspection { candidates: ChatFolderProjectCandidate[] }
