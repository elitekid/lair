// Sub-session types and policy limits.
import type { ApprovalMode, SentFromRoot } from './core-types';

/**
 * Shared limits for backend checks, UI menus and app instructions. Prevent cycles without limiting depth.
 * running defaults concurrent children per parent when subSessionRunning is unset. Excess requests wait.
 * Any whole number from runningMin to runningMax can be chosen, or no limit at all (SUB_SESSION_UNLIMITED).
 * legacyRunningMax is the highest number that hosts and peers from before free entry accept.
 */
export const SUB_SESSION_LIMITS = { running: 3, runningMin: 1, runningMax: Number.MAX_SAFE_INTEGER, legacyRunningMax: 8 } as const;
export const SUB_SESSION_UNLIMITED = 'unlimited';
export type SubSessionRunning = number | typeof SUB_SESSION_UNLIMITED;

/** Child fields. reportedTurnId tracks the last request reported to the parent for deduplication and startup recovery. */
export type SessionParent = { sessionId: string; createdAt: string; by: 'ai' | 'user'; reportedTurnId?: string; reportedAt?: string;
  /** Made by a delegation of screen work. The parent shows it as a card and takes it along to the trash. */
  role?: 'screen' };

/** Parent fields of a create-session request. */
export interface CreateSessionParent {
  /** Parent chat ID. AI may supply only its own chat ID. */
  parentSessionId?: string;
  /** Set by the gateway: 'ai' for requests from an AI app action, absent for people. @gatewayOnly */
  parentBy?: 'ai';
  /** Set by the gateway for delegated screen work. @gatewayOnly */
  parentRole?: 'screen';
}

export interface SessionParentSummary {
  /** Parent session ID for children, omitted if the parent is outside the current list. */
  parentId?: string;
  /** The parent delegated this chat as screen work. Set only together with parentId. */
  parentRole?: 'screen';
  /** Parent request that sent the last instruction directly and the child request that received it. */
  parentTurnId?: string;
  childTurnId?: string;
}

export type ChildResultKind = 'done' | 'failed' | 'stopped' | 'unknown';

/** Child result pinned to the parent. id joins delegation IDs in the delivery array. text allows 24,000 characters. */
export type ChildResult = {
  id: string;
  childSessionId: string;
  childTurnId: string;
  parentTurnId?: string;
  childTitle: string;
  kind: ChildResultKind;
  text: string;
  createdAt: string;
  approval: ApprovalMode;
  chain: { chainId: string; chainCount: number; root: SentFromRoot };
  deliveredTurnId?: string;
  deliveredAt?: string;
  /** Time the user cancelled or cleared a pending delivery. Exclude it from undelivered counts and startup retries. */
  droppedAt?: string;
};

/** 'session-children' state precedence is running, waiting, held, failed for a failed last request, then idle. */
export type SubSessionChild = {
  sessionId: string;
  title: string;
  state: 'running' | 'waiting' | 'held' | 'idle' | 'failed';
  lastReportedAt?: string;
  /** Worktree ID for AI merges of worktree children. */
  worktreeId?: string;
};

/** Send character counts instead of body text to the UI. */
export type ChildResultView = Omit<ChildResult, 'text'> & { chars: number; preview?: string };
