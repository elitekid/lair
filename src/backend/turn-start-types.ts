import type { ApprovalMode, Attachment, QueuedRequest, RecoveryTarget, SentFrom, Turn, TurnRecovery } from '../shared/contracts';
import type { AppliedAnswerLanguage } from '../shared/engine-text';
import type { BudgetRef, BudgetSize } from '../shared/request-budget';
import type { StartChoice } from '../shared/start-choice';

/** Continuation options accepted by startTurn. */
export interface RecoveryStart {
  /** Interrupted turn ID. It must still be the last turn at acceptance. */
  turnId: string;
  /** Reservation ID. If provided, require the same reservation at acceptance and clear it in the same save. */
  pendingId?: string;
  chain: TurnRecovery;
  /** Execution target for this turn. Overload fallback uses only this field, preserving conversation choices. */
  to: RecoveryTarget;
  /** fallback and account update conversation engine, model and account in the same save and reset effort to the engine default. */
  select: boolean;
  /** For same-model account switches, preserve the limited turn's effort on this turn and the conversation when present. Omit for engine fallback. */
  effort?: string;
  /** Original speed for account-only switches after hitting a limit. Recheck new account support before acceptance. */
  speed?: string;
  /** For chain.kind 'account' only, replay the chain's delegation result text unchanged on this turn. Bypass queued delivery, delivery marking and queue cleanup. */
  redeliver?: NonNullable<Turn['delivery']>;
  answerLanguage?: AppliedAnswerLanguage;
}

import type { RequestSourceFields } from '../shared/request-source';

export interface TurnStartSpec extends RequestSourceFields, Pick<Turn, 'merged'> { id: string; text: string; attachments: Attachment[]; draftRevision?: number;
    fromQueue?: QueuedRequest[]; receiptRef?: { hostId: string; requestId: string }; receiptRefs?: Array<{ hostId: string; requestId: string }>;
    /** Chain record and execution target for a continuation of an interrupted turn. */
    recovery?: RecoveryStart;
    /** Automatic continuation of remaining work card tasks (auto-continue.ts). from identifies the completed turn, which must still be last just before acceptance. Drop without queuing if the folder, engine update or child slot is busy. */
    autoContinue?: { of: string; round: number; from: string; answerLanguage?: AppliedAnswerLanguage };
    /** Source pinned in Turn.sentFrom. Absence means unknown origin. */
    sentFrom?: SentFrom;
    /** For app continuations inheriting AI origin (manual, automatic or batch), use the interrupted turn's initial approval from originApprovalOf in recovery-turn.ts. Take the stricter of this and conversation approval without looking up the sending turn again. */
    originApproval?: ApprovalMode;
    /** Another conversation's AI authored the text independently of execution origin. Exclude it when inferring reply language from input. */
    aiWritten?: true;
    /** Request budget to attach. AI instructions sent through app actions use the sending conversation's budget. Otherwise infer missing budgets from queued items and message kind. */
    budget?: BudgetRef;
    /** Budget size selected in the composer for this request. Use when opening a new budget. */
    budgetSize?: BudgetSize;
    /** Scheduled execution target, model and effort for this turn only. Preserve conversation defaults. */
    execution?: QueuedRequest['execution'];
    /** Suppress results to the parent for scheduled turns with notifyParent off and their app-generated follow-ups. Clear on accepted human steering. */
    noParentReport?: true;
    /** Scheduled child turn with parent delivery enabled. Start it as reportable like a parent-assigned turn. */
    parentReport?: true;
    /** Omit missing extra project folders when the user chooses to send without them. Otherwise reject confirmation if any are missing. */
    omitMissingFolders?: true;
    /** Topic ID for requests started from an AI settings topic chip. Pin in Turn.settingsTopic. */
    settingsTopic?: string;
    /** startTurn uses pickSendStart in start-account.ts to record a switch from a blocked conversation account. This field carries that choice after folder waits and account changes for scheduled runs. Persist in Turn.startChoice. */
    startChoice?: StartChoice }
