// Usage limit types.
import type { WireText } from './i18n/wire';

/** One usage window reported by the engine. Keep only reported values, with percentages from 0 to 100. */
export interface LimitWindow {
  /** five_hour · seven_day(Claude), primary · secondary(Codex) */
  id: string;
  /** Model name for a model-specific window, e.g. Claude "Current week (Fable)". */
  scope?: string;
  /** Window length in minutes, omitted if unknown. */
  minutes?: number;
  /** Label for windows that minutes cannot describe, such as Grok's calendar month. */
  label?: string;
  labelI18n?: WireText;
  usedPercent: number;
  resetsAt?: string;
  /** Original engine text if the reset time could not be parsed. */
  resetsText?: string;
  /** When the window data arrived. */
  checkedAt: string;
}

/**
 * Credit status reported by Codex. Absence means unknown.
 * balance is the engine's numeric string and may be negative. Omit it for an unknown balance.
 */
export interface EngineCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string;
}

/**
 * Codex limit reset credits. A missing field means the count is unknown.
 * earliestExpiresAt is the earliest known expiration in the list, omitted if none is known.
 */
export interface EngineResetCredits {
  available: number;
  earliestExpiresAt?: string;
}

/**
 * The UI and AI use this code to interpret redemption results. reset, nothingToReset, noCredit and alreadyRedeemed come directly from Codex.
 * unknown leaves redemption uncertain. unsupported indicates an incompatible Codex version or account.
 * busy means another request is pending for the account. unavailable means the account could not be used and no request was sent.
 */
export type ResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed' | 'unknown' | 'unsupported' | 'busy' | 'unavailable';

export interface ResetCreditResult {
  outcome: ResetCreditOutcome;
  /** True if a refresh returned the credit count after redemption. Omitted for unsent requests. */
  limitsRead?: boolean;
}

export interface EngineLimits {
  windows: LimitWindow[];
  /** Codex credit status. A missing balance is unknown and may differ from zero. */
  credits?: EngineCredits;
  /** Codex reset credits. An absent count is unknown and may differ from zero. */
  resetCredits?: EngineResetCredits;
  /** When data last arrived, omitted until the first result. */
  checkedAt?: string;
  /** Start of the latest lookup, even if it failed. */
  attemptedAt?: string;
  checking?: boolean;
  /** Latest lookup failure reason. Keep the previous values. */
  error?: string;
  errorI18n?: WireText;
}
