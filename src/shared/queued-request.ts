import type { RequestSourceFields } from './request-source';
import type { WireText } from './i18n/wire';
import type { Attachment } from './session-run';
import type { ApprovalMode, EngineId, SentFrom } from './core-types';
import type { BudgetRef, BudgetSize } from './request-budget';
import type { StartChoice } from './start-choice';

/**
 * Execution target for one scheduled request. Preserve Session engine, model, effort and account defaults.
 * Recovery, automatic restart and wakeup reuse this target.
 */
export interface RequestExecution { engine: EngineId; model: string; effort?: string; account?: string }

/** Pending request. On start, remove it from the queue and retain its ID. */
export interface QueuedRequest extends RequestSourceFields {
  id: string;
  text: string;
  attachments?: Attachment[];
  createdAt: string;
  /** Sender, unknown if omitted. Never merge or inject entries across different sources. */
  sentFrom?: SentFrom;
  /** Another conversation's AI wrote or edited this text via request.send. Track separately from sentFrom and ignore for input-based reply language. */
  aiWritten?: true;
  /** Preserve recorded AI origin approval during folder waits, including batch continuations. Restore TurnStartSpec.originApproval on wakeup. */
  originApproval?: ApprovalMode;
  /**
   * pending starts after the preceding request. held waits for explicit user resumption.
   * waiting wakes automatically when another conversation releases the shared folder.
   */
  state: 'pending' | 'held' | 'waiting';
  heldReason?: string;
  /** Localization key and arguments created and removed with heldReason. */
  heldReasonI18n?: WireText;
  /** Conversation holding the folder. Update if another conversation acquires it after release. */
  /** prep waits for worktree setup and uses the worktree ID as sessionId. */
  /** Display stuck when the app cannot confirm release of the resource. */
  omitMissingFolders?: true;
  /** admin waits for management work such as rewind or branch operations. Both admin and title contain the operation name. */
  waitingFor?: { sessionId: string; title: string; titleI18n?: WireText; prep?: true; stuck?: string; stuckI18n?: WireText; admin?: string; /** Waiting for an engine update. */ engineUpdate?: true;
    /** Sibling conversations reached the concurrency limit. sessionId and title identify the parent. */ children?: true };
  /**
   * Keep entries originally queued for folder access separate from other queued items,
   * even after they move to held.
   */
  folderWait?: true;
  /** Delegation IDs for app-generated result delivery entries with empty text. */
  delivery?: string[];
  /** Restart record ID for an AI follow-up instruction. Keep separate from other queued text. */
  continuation?: string;
  /** First interrupted request ID in the failure chain. Successful continuation releases only this held item. */
  heldFor?: string;
  /** Preserve the child result chain limit marker on resume to avoid blocking twice. */
  chainHeld?: true;
  /** Attached request budget. Merge only entries sharing a budget. */
  budget?: BudgetRef;
  /** User-selected budget size at send time. Keep the larger size when merging. */
  budgetSize?: BudgetSize;
  /** Dedicated scheduled or automatic restart target overrides conversation defaults on wakeup, resume and receipt recheck. Prevent merging. */
  execution?: RequestExecution;
  /** Starting account change from a scheduled run. Reattach to the turn after a folder wait. */
  startChoice?: StartChoice;
  /** Suppress parent delivery for scheduled runs with notifyParent off and app follow-ups. Clear on accepted user steering. */
  noParentReport?: true;
  /** Preserve scheduled child runs' parent notification flag through folder waits to avoid silent starts. */
  parentReport?: true;
  /** Topic ID for entries sent via the AI setup topic chip. Never merge with other entries. */
  settingsTopic?: string;
}
