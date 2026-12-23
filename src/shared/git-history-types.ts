import type { WireText } from './i18n/wire';
import type { GIT_COMMIT_FILE_KINDS, GIT_HISTORY_REF_KINDS, GIT_HISTORY_STATES } from './schedule-lists';

/** History label. head marks the current HEAD target. */
export interface HistoryRef { name: string; kind: (typeof GIT_HISTORY_REF_KINDS)[number]; head?: boolean }
export interface HistoryCommit { oid: string; short: string; parents: string[]; author: string; /** Author timestamp in seconds. */ at: number; subject: string; refs: HistoryRef[] }
export interface HistoryList {
  /** missing means Git is unavailable, none is outside a repository, empty has no commits and ok provides the list. */
  git: (typeof GIT_HISTORY_STATES)[number];
  /** Reason git is not ok or the initial commit could not be read. */
  note?: string;
  noteI18n?: WireText;
  /** Starting oid pinned to HEAD on the first call. If HEAD changes, newer counts intervening commits. */
  start?: string;
  head?: string;
  newer: number;
  commits: HistoryCommit[];
  more: boolean;
  /** Show the time or output limit that interrupted the read so a partial result does not look like an empty list. */
  incomplete?: string;
  incompleteI18n?: WireText;
  /** Starting refs resolved and pinned on the first scope read. The UI passes their oids as tips on subsequent pages. */
  tips?: Array<{ name: string; oid: string }>;
  /** True if resolving the same scope again yields a different set from the supplied tips. */
  refsMoved?: boolean;
  /** First page only (skip 0). Outgoing and incoming commit hashes (up to 2,000, then truncated) and summary counts. */
  marks?: { unpushed: string[]; incoming: string[]; truncated?: boolean };
  ahead?: number;
  behind?: number;
  unpushed?: number;
}
export interface CommitFile { path: string; /** Previous path in the parent for a rename. */ oldPath?: string; kind: (typeof GIT_COMMIT_FILE_KINDS)[number] }
export interface CommitDetail {
  oid: string; short: string; parents: string[]; subject: string; body: string; bodyTruncated?: boolean;
  author: string; authorAt: number; committer: string; committerAt: number;
  /** Parent used for comparison. The initial commit uses an empty tree. */
  parent?: string;
  files: CommitFile[];
  incomplete?: string;
  incompleteI18n?: WireText;
}
export interface FileHistoryItem { oid: string; short: string; author: string; at: number; subject: string; /** Path at that commit. */ path: string; oldPath?: string; kind: CommitFile['kind'] }
export interface FileHistory { path: string; items: FileHistoryItem[]; more: boolean; incomplete?: string; incompleteI18n?: WireText; note?: string; noteI18n?: WireText }
