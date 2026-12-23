import type { WireText } from '../i18n/wire';

// Restore stages, kinds, per-path results, records and plans.
/** On restart, restore operations left in writing become interrupted. */
export type RestoreStage = 'planned' | 'writing' | 'done' | 'failed' | 'interrupted';
/** rewind restores files to before a request, undo reverses a rewind and apply brings another model branch's answer into the original folder. */
export type RestoreKind = 'rewind' | 'undo' | 'apply';
/**
 * Per-path results include written, trashed, skipped and pending trash moves.
 * unknown means the trash notification was lost. Include it in undo and update to trashed or skipped on late notification.
 */
export interface RestoreFileResult {
  path: string;
  action: 'write' | 'trash';
  outcome: 'written' | 'trashed' | 'skipped' | 'pending' | 'unknown';
  reason?: string;
  reasonI18n?: WireText;
}

/** Restore operation stored in restore_ops independently of conversations. */
export interface RestoreOp {
  omittedPaths?: string[];
  id: string;
  sessionId: string;
  kind: RestoreKind;
  /** Target request for rewind or operation ID for undo. */
  targetTurnId?: string;
  undoOf?: string;
  key: string;
  dir: string;
  stage: RestoreStage;
  /** Before (op stage) and after snapshot IDs. */
  before?: string;
  after?: string;
  /** Target snapshot ID for the state being restored. */
  target?: string;
  results: RestoreFileResult[];
  requestId: string;
  createdAt: string;
  updatedAt: string;
  planHash: string;
  /** Failure or interruption reason. */
  error?: string;
  /** Protected paths selected for overwrite. */
  overwrite?: string[];
  /** For apply, record original conversation and request, branch answer, subsequent checkpoint and comparison baseline. sessionId identifies the initiating branch and key and dir identify the original folder. */
  apply?: { originSessionId: string; originTurnId: string; branchTurnId: string; branchAfter: string; baseline: string; worktreeId?: string };
  /** Initial Git HEAD and repository-relative path for creating an automatic worktree at that commit when branching from restored state. Omit if unknown. */
  git?: { head?: string; rel: string };
  /** For trash deletions confirmed after completion, record the resulting out-of-request snapshot ID and deleted paths attributed to this operation. */
  late?: { snapshot: string; paths: string[] };
}
/** Conversation restore row. afterTurnId identifies the latest request at the time. */
export interface RestoreMark {
  id: string;
  kind: RestoreKind;
  targetTurnId?: string;
  /** First line of the target request for display. */
  title: string;
  afterTurnId?: string;
  stage: RestoreStage;
  wrote: number;
  trashed: number;
  skipped: number;
  /** Unknown trash outcomes, omitted in older rows. */
  unknown?: number;
  at: string;
  /** This rewind was reversed (undone) or retried after interruption (redone). */
  resolved?: 'undone' | 'redone';
  /** Branch worktree ID for cleanup suggestions on apply result rows. */
  worktreeId?: string;
}

/** branch-excluded means size, verification failure or manifest truncation excluded the path from the post-answer snapshot, leaving branch deletion uncertain. */
export type RestoreProtectReason = 'outside' | 'other-session' | 'shared' | 'mixed' | 'unconfirmed' | 'broken' | 'changed' | 'overlap' | 'unknown' | 'later' | 'branch-excluded';
/** Planned path. protect prevents overwrite by default. wouldDo describes the action if overwrite is selected. */
export interface RestorePlanItem {
  path: string;
  group: 'restore' | 'trash' | 'protect';
  wouldDo?: 'write' | 'trash';
  reason?: RestoreProtectReason;
  /** Human-readable reason. */
  note?: string;
  /** Key and arguments for fixed backend messages only. Fall back to note. */
  noteI18n?: WireText;
  /** Conversation for other-session. */
  sessionTitle?: string;
  /** sessionTitle and note refer to a temporary conversation. The phone substitutes a generic temporary conversation label. */
  temporary?: true;
  /** Apply target from branch answer (branch) or original pre-request state (origin) and branch change type (A added, M modified, D deleted). */
  source?: 'branch' | 'origin';
  branchStatus?: string;
}
export interface RestorePlan {
  ok: boolean;
  /** Reason restore is unavailable when ok is false. */
  reason?: string;
  /** Key and arguments for fixed backend messages only. Fall back to reason. */
  reasonI18n?: WireText;
  sessionId: string;
  kind: RestoreKind;
  turnId?: string;
  opId?: string;
  /** First line of the target request. */
  title: string;
  hash: string;
  items: RestorePlanItem[];
  /** Other conversations that ran under the same key after this request. */
  otherSessions: Array<{ sessionId: string; title: string; temporary?: true }>;
  /** Branch worktree ID for suggesting cleanup after apply. */
  worktreeId?: string;
  /** The apply baseline predates setup commands, so their changes may be included. */
  prepMixed?: true;
}
/** restore-run and restore-undo responses. With pendingTrash, the UI must move files to trash and report via restore-trashed to finish. */
export interface RestoreRunResult {
  /** Working-directory-relative path included only in AI restore results. */
  notRestored?: string[];
  opId: string;
  kind: RestoreKind;
  stage: RestoreStage;
  results: RestoreFileResult[];
  wrote: number;
  trashed: number;
  skipped: number;
  /** Count of unknown trash outcomes. */
  unknown?: number;
  pendingTrash?: Array<{ folder: string; path: string }>;
  error?: string;
  errorI18n?: WireText;
}
