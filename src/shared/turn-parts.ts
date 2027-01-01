import type { RestartDocument } from './handoff-record';
import type { StartChoice } from './start-choice';

/** One automatic engine compaction during this request. preTokens counts tokens before compaction when reported. */
export interface TurnCompactionFields {
  autoCompactions?: Array<{ preTokens?: number }>;
  /** The engine is compacting inside this request. Read it only while the turn is active. */
  compacting?: true;
}

/** Recorded only when a blocked session account forces a new user request to start with another account on the same engine. */
export interface TurnStartChoiceFields { startChoice?: StartChoice }

/** One file change summary computed from engine-reported changes across the turn. */
export interface FileChangeSummary {
  /** Absolute path resolved against the working directory. */
  path: string;
  kind: 'added' | 'deleted' | 'renamed' | 'modified';
  added: number;
  removed: number;
}

/** Failure category used by the result card to select available actions. */
export type FailureKind = 'usage-limit' | 'context-window' | 'retry-later' | 'auth' | 'policy' | 'sandbox' | 'other';
/** Detailed failure reason with identical values allowed for stored and imported records. */
export const FAILURE_CAUSES = ['overloaded', 'local-input', 'backend-exit'] as const;
export type FailureCause = typeof FAILURE_CAUSES[number];

/** Agent's own work report at the end of the final reply, unverified by the app. */
export interface AgentReport {
  verified?: string[];
  remaining?: string[];
}

/**
 * AI recommendation via restart_and_continue to restart and resume after this request.
 * pending means scheduled, started means automatic restart began, done signals completion, skipped means unmet conditions or failed start, failed/interrupted indicate summary failure or interruption,
 * and cancelled means a user message arrived after invocation.
 */
export interface RestartAsk {
  id: string;
  next: string;
  reason?: string;
  /** Handoff reason defaults to batch. */
  kind?: 'batch' | 'new_work' | 'user_asked';
  /** Skip automatic restart if this request changed files after scheduling new_work. */
  afterWork?: true;
  documents: RestartDocument[];
  askedAt: string;
  state: 'pending' | 'started' | 'done' | 'skipped' | 'failed' | 'interrupted' | 'cancelled';
  stateReason?: string;
}

/** Codex image with an absolute path under generated_images in Codex home. */
export interface GeneratedImage { path: string; engine: 'codex'; at: string; prompt?: string }

/** Question asked by Codex while continuing work without waiting for a reply. */
export interface AsyncQuestion { id: string; at: string; text?: string; questions: { title: string; options?: string[] }[] }
