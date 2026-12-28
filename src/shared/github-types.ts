import type { WireText } from './i18n/wire';
import type { GITHUB_CHECK_BUCKETS, GITHUB_CHECK_KINDS, GITHUB_CHECK_LOG_KINDS, GITHUB_CHECKS_SUMMARIES, GITHUB_PR_STATES, GITHUB_STATUS_KINDS } from './schedule-lists';

/**
 * The read prefix classifies GitHub PR queries as read actions in request-gate (readAction).
 * They arrive via lair:changes. service.changes forwards them directly to github.ts for gh execution outside git-changes.ts's ChangesAction.
 * Accept only a folder. The backend derives the repository, host and gh arguments from it.
 * When refresh is false, return stored records and the last status without running gh.
 */
export type GithubAction =
  /** When the PR panel opens, set seen to true to mark unseen check completions for PRs at the folder's HEAD as seen. */
  | { kind: 'read-github'; folder: string; refresh?: boolean; seen?: boolean }
  /** Preview PR creation. Use the selected base branch or derive it from defaultBase if omitted. */
  | { kind: 'read-pr-draft'; folder: string; base?: string; /** Include the issue link for this session or the most recent worktree session with a linked issue. */ sessionId?: string }
  /** List up to 50 open issues in the base repository derived from the folder. Trim search and limit it to 200 characters. */
  | { kind: 'read-issues'; folder: string; search?: string }
  /** Read one issue with up to 10,000 body characters. */
  | { kind: 'read-issue'; folder: string; number: number }
  /** Record the issue in the chat started from it (write group). The working directory for sessionId must match folder. */
  | { kind: 'link-issue'; folder: string; sessionId: string; number: number }
  /** Read a failed check log only if runId and jobId match a check in the saved PR record for the folder's HEAD. */
  | { kind: 'read-check-log'; folder: string; number: number; runId: string; jobId: string; forAi?: true;
      /** Starting UTF-16 offset. Omit for the log tail or start at 0 and follow nextOffset to read from the beginning. */
      offset?: number }
  /** Read PR review threads and review bodies without making changes. */
  | { kind: 'read-pr-reviews'; folder: string; number: number }
  /** Create a PR (write group). The host derives the repository, host and head from the folder and rejects supplied values. */
  | { kind: 'pr-create'; folder: string; base: string; title: string; body: string; draft: boolean; sessionId?: string; expect: GithubPrCreateExpect }
  /** Read Git settings. The read prefix places this in the read group. Use folder for the repository's effective author or omit for global settings only. Set refresh to reload remote hosts and gh login. */
  | { kind: 'read-git-settings'; folder?: string; refresh?: boolean; /** local reads git, https, ssh and author quickly. services reads hosts and gh. Omit for all. */ part?: 'local' | 'services' }
  /** Change commit author (write group). local requires a repository inside a registered project at folder. clear is local only and clears both name and email if neither is supplied. */
  | { kind: 'git-settings-author'; scope: 'global' | 'local'; folder?: string; name?: string; email?: string; clear?: boolean }
  /** Switch gh accounts or sign out (write group). Reject accounts using environment variable tokens. */
  | { kind: 'git-settings-gh'; op: 'switch' | 'logout'; host: string; user: string }
  /** Test connectivity with one git ls-remote --heads in a registered project using that remote host. Return only the classification. */
  | { kind: 'git-settings-check'; host: string }
  /** Open the OS installer for Git on macOS. Otherwise return a terminal command or official page. */
  | { kind: 'git-settings-install'; tool: 'git' | 'gh' }
  /** Connect Git via GitHub login with gh auth setup-git. undo restores recorded previous values. */
  | { kind: 'git-settings-gh-link'; host: string; undo?: boolean }
  /** Read one public key without opening the private key. */
  | { kind: 'git-settings-ssh-key' };
/** One issue list entry. */
export interface GithubIssueSummary { number: number; title: string; labels: string[]; assignees: string[]; author: string; updatedAt: string; url: string }
/** Issue with a body limited to 10,000 characters. Set truncated for longer bodies. */
export interface GithubIssueDetail { number: number; title: string; body: string; truncated: boolean; author: string; url: string; state: string }
/** read-issues result. issues is empty unless status is connected. */
export interface GithubIssuesResult { status: GithubStatus; issues: GithubIssueSummary[]; readError?: string; readErrorI18n?: WireText }
/** read-issue result. issue appears only after a successful read with connected status. */
export interface GithubIssueResult { status: GithubStatus; issue?: GithubIssueDetail; readError?: string; readErrorI18n?: WireText }
/** Conversation issue link in github_issue_links. repo is the base repository. */
export interface GithubIssueLink { host: string; repo: string; number: number; title: string; url: string; at: string }
/** Issue link in read-pr-draft. sameRepo checks the base host and repository. Use Fixes or Refs #N for matches and owner/repo#N otherwise. */
export interface GithubDraftIssue { host: string; repo: string; number: number; title: string; url: string; sameRepo: boolean }
/**
 * For kind 'log', read-check-log returns the last 20,000 characters. droppedChars counts earlier characters and redactions counts masked known secret patterns.
 * Detection can miss secrets. truncatedByLimit means only the start of a log over 4 MB was fetched. in-progress means still running and unavailable gives the failure reason.
 */
export type GithubCheckLogResult =
  | { kind: 'log'; check: GithubCheck; text: string; droppedChars: number; redactions: number; truncatedByLimit: boolean }
  | { kind: 'in-progress'; check: GithubCheck }
  | { kind: 'unavailable'; check: GithubCheck; reason: string; reasonI18n?: WireText };
export interface GithubCheckLogPage { kind: 'log'; check: GithubCheck; offset: number; end: number; textTotal: number; nextOffset?: number; text: string; redactions: number; truncatedByLimit: boolean }
/** GithubStatus and GithubCheckLogResult are object unions that cannot be derived from the lists. Fail compilation if their variant names differ from the generated lists. */
type SameKinds<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type MustBeTrue<T extends true> = T;
export type GithubStatusKindsMatch = MustBeTrue<SameKinds<GithubStatus['kind'], (typeof GITHUB_STATUS_KINDS)[number]>>;
export type GithubCheckLogKindsMatch = MustBeTrue<SameKinds<GithubCheckLogResult['kind'], (typeof GITHUB_CHECK_LOG_KINDS)[number]>>;
export interface GithubReviewComment { author: string; body: string; truncated: boolean; url: string; createdAt: string }
export interface GithubReviewThread { path: string; line: number | null; originalLine: number | null; resolved: boolean; outdated: boolean; comments: GithubReviewComment[] }
export interface GithubReview { author: string; state: string; body: string; truncated: boolean; submittedAt: string; url?: string }
/** read-pr-reviews returns whichever of threads and reviews succeeded and records any partial failure in readError. */
export interface GithubReviewsResult { threads: GithubReviewThread[]; reviews: GithubReview[]; readError?: string; readErrorI18n?: WireText }
export type GithubCheckBucket = (typeof GITHUB_CHECK_BUCKETS)[number];
/** Summary values include unknown for lookup failure, none for no checks and skip-only for skipped or neutral checks only. */
export type GithubChecksSummary = (typeof GITHUB_CHECKS_SUMMARIES)[number];
export type GithubChecksCounts = Record<GithubCheckBucket, number>;
/** One statusCheckRollup entry with GitHub's original status, conclusion and state. */
export interface GithubCheck {
  kind: (typeof GITHUB_CHECK_KINDS)[number];
  name: string;
  workflow?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  url?: string;
  startedAt?: string;
  completedAt?: string;
  runId?: string;
  jobId?: string;
  headOid?: string;
  required: boolean | 'unknown';
  bucket: GithubCheckBucket;
}
export interface GithubPrRecord {
  host: string;
  baseRepo: string;
  number: number;
  url: string;
  title: string;
  state: (typeof GITHUB_PR_STATES)[number];
  isDraft: boolean;
  headRepo: string;
  headBranch: string;
  baseBranch: string;
  headOid: string;
  reviewDecision: string;
  mergeable: string;
  mergeStateStatus: string;
  mergedAt?: string;
  closedAt?: string;
  updatedAt: string;
  checks: GithubCheck[];
  checksSummary: GithubChecksSummary;
  checksCounts: GithubChecksCounts;
  /** Last verification through gh (ISO time). */
  lastCheckedAt: string;
  /** ID of the conversation that created the PR in this app. */
  createdSession?: string;
  /** Real path of the folder that last read or created this PR. */
  folder?: string;
  /** Head OID for which the app saw pending checks. Notify on success only for a matching OID. */
  pendingSeenOid?: string;
}
/** Check completion event in github_check_events. Notify only once per event. */
export interface GithubCheckEvent {
  prId: string;
  number: number;
  title: string;
  headOid: string;
  outcome: 'pass' | 'fail';
  at: string;
  seen: boolean;
  /** Conversation selected for notification. If absent, only record the event. */
  sessionId?: string;
  folder?: string;
  url?: string;
}
/** Head shown in the creation dialog (headRepo, headBranch and headOid from read-pr-draft). Abort creation if a fresh lookup differs. */
export interface GithubPrCreateExpect { headRepo: string; headBranch: string; headOid: string }
/** Creation stage record. unknown means creation is uncertain and failed means it did not finish. */
export type GithubPrCreateStage = 'pushing' | 'pushed' | 'creating' | 'linked' | 'failed' | 'unknown';
export interface GithubPrCreateRecord {
  stage: GithubPrCreateStage;
  at: string;
  base: string;
  title: string;
  draft: boolean;
  sessionId?: string;
  folder: string;
  headOid?: string;
  number?: number;
  url?: string;
  reason?: string;
  /** Present only for app-generated reasons. Omitted for raw gh or git output. */
  reasonI18n?: WireText;
}
export interface GithubPrDraftCommit { oid: string; short: string; subject: string }
/** Candidate verification details from agent reports on turns in this folder. The app has not verified them. Exclude original request text. */
export interface GithubVerifyItem { sessionId: string; turnId: string; sessionTitle: string; finishedAt: string; verified: string[]; /** Always empty. Remote views up to 0.45 read this list without a check. */ unverified: [] }
/** read-pr-draft result. Other fields are empty unless status is connected. */
export interface GithubPrDraft {
  status: GithubStatus;
  baseBranches: string[];
  defaultBase: string;
  /** Base branch used for this calculation. */
  base: string;
  headRepo: string;
  headBranch: string;
  headOid: string;
  hasUpstream: boolean;
  commits: GithubPrDraftCommit[];
  /** Total commits relative to base (commits holds up to 50). Null on Git failure, with details in gitError. */
  commitCount: number | null;
  /** No local remote-tracking ref because the base branch has yet to be fetched. */
  baseMissing: boolean;
  /** Changed file count, or null on Git lookup failure. */
  changedFiles: number | null;
  /** Uncommitted change count, or null on Git lookup failure. */
  uncommitted: number | null;
  /** Git lookup error that left the preceding values unknown. Absent if all reads succeeded. */
  gitError?: string;
  /** Wire text for gitError, one entry per failure with a generic fallback for empty output. The UI renders each and joins them with ' / '. */
  gitErrorI18n?: WireText[];
  template: string;
  titleSuggestion: string;
  openPr?: GithubPrRecord;
  create?: GithubPrCreateRecord;
  verify: GithubVerifyItem[];
  /** Reason the PR lookup failed. Whether an open PR exists is unknown. */
  readError?: string;
  readErrorI18n?: WireText;
  /** Issue link for the requested conversation or the most recent conversation linked to the worktree. */
  issue?: GithubDraftIssue;
}
export interface GithubPrCreateResult { create: GithubPrCreateRecord; pr?: GithubPrRecord }
/** PR panel status. Hide the panel for not-github. unchecked means gh has yet to check this GitHub repository. */
export type GithubStatus =
  | { kind: 'not-github' }
  | { kind: 'no-git' | 'detached'; reason: string; reasonI18n?: WireText }
  | { kind: 'gh-missing'; reason: string; reasonI18n?: WireText }
  | { kind: 'gh-old'; reason: string; reasonI18n?: WireText; version?: string }
  | { kind: 'logged-out'; host: string; reason: string; reasonI18n?: WireText }
  | { kind: 'no-access'; repo: string; reason: string; reasonI18n?: WireText }
  | { kind: 'error'; reason: string; reasonI18n?: WireText }
  | { kind: 'unchecked'; host: string; headRepo: string; headBranch: string }
  | {
    kind: 'connected'; host: string; login: string; baseRepo: string; headRepo: string; headBranch: string; defaultBranch: string;
    /** Same repository with the default branch as head, so PR creation is unavailable. */
    sameAsBase: boolean;
  };
export interface GithubReadResult {
  status: GithubStatus;
  prs: GithubPrRecord[];
  lastCheckedAt?: string;
  /** Reason refresh failed. Stored records remain unchanged. */
  refreshError?: string;
  refreshErrorI18n?: WireText;
}
