import type { WireText } from './i18n/wire';
import type { PROJECT_FILES_DISABLED } from './schedule-lists';

/** Project file path relative to the open folder with '/' separators. */
export interface ProjectFileEntry { name: string; path: string; kind: 'dir' | 'file' | 'link';
  /** Reason to skip expansion in broad scopes (pseudo-filesystem, secret folder, firmlink or app data). */
  skip?: 'pseudo' | 'secret' | 'firmlink' | 'data' }
export interface ProjectSearchHit { path: string; line: number; column: number; text: string }
/** Trash approval. Main rechecks the parent's real path and target dev and ino immediately before moving. */
/**
 * Only rewind trash approvals include expect with the SHA-256, size and type verified by the backend.
 * Rehash immediately before moving and abort on mismatch. Ordinary file browser trash requests omit expect.
 */
export interface ProjectTrashApproval { abs: string; parentReal: string; dev: number; ino: number; expect?: { sha256: string; size: number; kind: 'file' | 'exec' | 'link' } }
/** Replacement match. line starts at 1. start and end are JavaScript indices after stripping the line ending. */
export interface ProjectReplaceTarget { path: string; version: string; matches: { line: number; start: number; end: number; text: string }[] }
export interface ProjectReplacePreviewFile {
  path: string;
  version: string;
  /** Trim lineText to about 300 characters. Subtract lineOffset (omitted prefix length, default 0) from start and end for highlighting. */
  matches: { line: number; start: number; end: number; text: string; after: string; lineText: string; lineOffset?: number }[];
}
export interface ProjectTextView {
  path: string;
  abs: string;
  text: string;
  /** Content hash for version checks on save. */
  version: string;
  size: number;
  editable: boolean;
  reason?: string;
  /** Key and arguments for fixed backend reasons only. Fall back to reason. */
  reasonI18n?: WireText;
}
export type ProjectFilesAction =
  | { kind: 'list-dir'; folder: string; path: string }
  | { kind: 'read-text'; folder: string; path: string }
  | { kind: 'write-text'; folder: string; path: string; text: string; version: string }
  /** budgetMs limits heavy remote phone reads. Default to the app window limit. */
  /** Raw comma-separated include and exclude patterns in VS Code syntax. */
  | { kind: 'search'; folder: string; query: string; caseSensitive?: boolean; regex?: boolean; include?: string; exclude?: string; budgetMs?: number }
  /** folders also filters parent directories and returns typed entries (file or dir). files still contains only files. */
  | { kind: 'quick-open'; folder: string; query: string; folders?: boolean; budgetMs?: number }
  /** Create a file or directory (dir), rename within a parent or request trash approval. */
  | { kind: 'create'; folder: string; path: string; dir: boolean }
  | { kind: 'rename'; folder: string; from: string; to: string }
  /** restoreOp identifies the rewind operation moving a deleted item. Just before moving it, the backend compares the current file with its pre-deletion contents. */
  | { kind: 'trash'; folder: string; path: string; restoreOp?: string }
  /** Preview or apply replace-all. apply includes previewed file versions and selected matches in targets. */
  | { kind: 'replace'; mode: 'preview'; folder: string; query: string; replacement: string; regex?: boolean; caseSensitive?: boolean; include?: string; exclude?: string }
  | { kind: 'replace'; mode: 'apply'; folder: string; query: string; replacement: string; regex?: boolean; caseSensitive?: boolean; include?: string; exclude?: string; targets: ProjectReplaceTarget[] }
  | { kind: 'locate'; folder: string; path: string }
  /** Up to 20 existing regular files inside the folder identified from terminal output paths. */
  | { kind: 'exists'; folder: string; paths: string[] }
  /** Top-level package.json scripts and Makefile targets. */
  | { kind: 'scripts'; folder: string };
/** Script with a terminal command. Omit command for display-only names containing shell metacharacters. */
export interface ProjectScript { source: 'package' | 'make'; name: string; detail: string; command?: string }
/** Optional problemsI18n metadata matches problems by index. Use keys and arguments for fixed backend messages and raw text elsewhere. */
export interface ProjectScripts { packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun'; items: ProjectScript[]; problems: string[]; problemsI18n?: WireText[] }
export interface ProjectFilesResult {
  entries?: ProjectFileEntry[];
  dropped?: number;
  /** Broad folder listing. limited explains partial reads and disabled lists features unavailable at this scope. */
  broad?: true;
  limited?: 'entries' | 'time';
  disabled?: (typeof PROJECT_FILES_DISABLED)[number];
  text?: ProjectTextView;
  saved?: { conflict: boolean; version?: string };
  hits?: ProjectSearchHit[];
  files?: string[];
  total?: number;
  /** Partial result due to a limit or timeout. */
  cut?: boolean;
  ms?: number;
  abs?: string;
  existing?: string[];
  scripts?: ProjectScripts;
  created?: { path: string; dir: boolean };
  renamed?: { from: string; to: string };
  /** Trash validation result. Only main moves files. Clear trash and set trashed on success, otherwise return trashed false and reason. */
  trash?: ProjectTrashApproval;
  trashed?: boolean;
  reason?: string;
  replacePreview?: { files: ProjectReplacePreviewFile[]; skipped: { path: string; reason: string; reasonI18n?: WireText }[]; truncated: boolean; truncatedReason?: string; truncatedReasonI18n?: WireText };
  replaced?: { files: { path: string; count: number }[]; skipped: { path: string; line?: number; reason: string; reasonI18n?: WireText }[] };
}
