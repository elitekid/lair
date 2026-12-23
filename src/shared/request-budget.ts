// Shared request budget types and blocking defaults. src/backend/request-budget.ts handles decisions and messages.
import { BUDGET_SIZES, BUDGET_UNIT_MAX, BUDGET_UNIT_MIN } from './schedule-lists';
import type { BUDGET_COUNTERS, BUDGET_PART_KINDS, BUDGET_STATES, WORK_CARD_STATES, WORK_CARD_VERIFY_STATUSES } from './schedule-lists';
// Generated schedule-lists.ts derives sizes, states and counters from the authoritative phone contract.
export { BUDGET_SIZES };

/** time limits execution in minutes. Other items count occurrences. */
export type BudgetCounter = (typeof BUDGET_COUNTERS)[number];

/** Budget bar segment kinds match phone BudgetView.parts[].kind from BUDGET_PART_KINDS. */
export type BudgetPartKind = (typeof BUDGET_PART_KINDS)[number];

/** Per-item caps. */
export interface BudgetLimits {
  timeMinutes: number;
  delegations: number;
  commands: number;
  reviews: number;
  checks: number;
}

/** Capped counters shared by deduction and stored data validation. */
export const BUDGET_COUNT_KEYS = ['delegations', 'commands', 'reviews', 'checks'] as const;

/** Default budget for an entire request. An increase adds this amount once to each exhausted item. */
export const DEFAULT_BUDGET: BudgetLimits = { timeMinutes: 120, delegations: 24, commands: 3, reviews: 2, checks: 1 };

/** One configured unit. defaultUnlimited leaves settings unset and reserves numeric values for chips and increases. */
export interface BudgetUnit extends BudgetLimits {
  /** Unlimited by default when unset. Use numbers only for chips and increases. */
  defaultUnlimited?: true;
}

/** Recommended setting IDs and values. */
export type BudgetPresetId = 'light' | 'standard' | 'long';
export const BUDGET_PRESETS: ReadonlyArray<{ id: BudgetPresetId; limits: BudgetLimits }> = [
  { id: 'light', limits: { timeMinutes: 60, delegations: 12, commands: 2, reviews: 2, checks: 1 } },
  { id: 'standard', limits: DEFAULT_BUDGET },
  { id: 'long', limits: { timeMinutes: 480, delegations: 96, commands: 12, reviews: 10, checks: 6 } },
];

/** Choose 1, 2, 4 or 8 times the configured unit or unlimited. */
export type BudgetSize = (typeof BUDGET_SIZES)[number];

/** Per-item unit ranges in settings, with time in minutes. Generated schedule-lists.ts uses phone BUDGET_UNIT_MIN and MAX as in settings.setRequestBudget validation. */
export const BUDGET_UNIT_RANGE: Readonly<Record<keyof BudgetLimits, { min: number; max: number }>> = {
  timeMinutes: { min: BUDGET_UNIT_MIN.timeMinutes, max: BUDGET_UNIT_MAX.timeMinutes },
  delegations: { min: BUDGET_UNIT_MIN.delegations, max: BUDGET_UNIT_MAX.delegations },
  commands: { min: BUDGET_UNIT_MIN.commands, max: BUDGET_UNIT_MAX.commands },
  reviews: { min: BUDGET_UNIT_MIN.reviews, max: BUDGET_UNIT_MAX.reviews },
  checks: { min: BUDGET_UNIT_MIN.checks, max: BUDGET_UNIT_MAX.checks },
};

/** Usage. activeMs tracks execution time. tools, failures and retries are uncapped display counters. */
export interface BudgetUsage {
  activeMs: number;
  delegations: number;
  commands: number;
  reviews: number;
  checks: number;
  tools: number;
  failures: number;
  retries: number;
}

/** open means running, halted awaits a user decision at a limit and closed means finished. */
export type BudgetState = (typeof BUDGET_STATES)[number];
/** Closure due to inactivity, explicit completion or a new user message after a halt. */
export type BudgetEnd = 'quiet' | 'user-end' | 'user-message';
/** Budget initiated by user text, scheduled run, direct user delegation or resumed result delivery. */
export type BudgetOrigin = 'user' | 'schedule' | 'direct' | 'release';

export interface WorkCardVerify {
  label: string;
  status: (typeof WORK_CARD_VERIFY_STATUSES)[number];
}

/** Work cards require deliverables and completion criteria. Other fields are optional. */
export interface WorkCard {
  deliverable: string;
  done: string[];
  targets?: { confirmed: number; candidate: number; unknown: number; note?: string };
  verify?: WorkCardVerify[];
  conflicts?: string[];
  /** Codex work_card status only. Work remains, finished, awaiting user or blocked externally. */
  state?: (typeof WORK_CARD_STATES)[number];
  /** Last conversation and request to write the card. Auto-continuation checks ownership across shared budgets. */
  by?: { sessionId: string; turnId: string };
  updatedAt: string;
}

/** Automatic continuation cap per request chain originating from one user message. */
export const AUTO_CONTINUE_MAX = 2;

export interface RequestBudget {
  id: string;
  openedAt: string;
  origin: BudgetOrigin;
  state: BudgetState;
  limits: BudgetLimits;
  /** Unlimited mode keeps counting and displaying usage and limits but skips count-based stops and runtime timers. */
  unlimited?: true;
  used: BudgetUsage;
  /** ISO start of the active interval, excluded from accrued time until settlement clears it. The UI computes elapsed minutes. */
  activeSince?: string;
  halt?: { reason: BudgetCounter; at: string; stoppedDelegationIds: string[] };
  ended?: { how: BudgetEnd; at: string };
  card?: WorkCard;
  /** Track initiating userTurnId, continuation count, last completed request continued from and user stopped flag. Clear on a new user request. */
  autoContinue?: { sessionId: string; userTurnId: string; count: number; lastFrom?: string; stopped?: true };
  /** Replaced halted budget ID. Retain after the old budget disappears to distinguish user continuation from completion. */
  follows?: string;
}

/** Budget referenced by turns, delegations and queued items. Cross-conversation turns retain the sender's budget. */
export interface BudgetRef {
  sessionId: string;
  budgetId: string;
}

/** Extend or end a paused budget via a user button or an AI action approved through a confirmation card. */
export interface BudgetDecideRequest {
  kind: 'budget-decide';
  sessionId: string;
  budgetId: string;
  choice: 'extend' | 'end';
  /** Extension in batches or unlimited. Defaults to one batch for older UIs. */
  size?: BudgetSize;
}

/** Change the default single-batch budget. Humans only, unavailable via app actions. Set limits to null for unlimited use (clear the setting). */
export interface SetRequestBudgetRequest {
  kind: 'set-request-budget';
  limits: BudgetLimits | null;
}
