// Record of account selection at AI startup when limits affect the preferred account.
import type { EngineId } from './core-types';

export type StartChoiceReason = 'limit' | 'model-limit' | 'no-model';

/** Missing id indicates engine login. name stores the display name at save time. Without an engine login alias the UI supplies the default. */
export interface StartChoiceAccount { id?: string; name?: string }

export interface StartChoice {
  engine: EngineId;
  toEngine?: EngineId;
  toModel?: string;
  fromAccount?: StartChoiceAccount;
  toAccount?: StartChoiceAccount;
  reason: StartChoiceReason;
  /** Started with a credit-enabled account because the preferred account reached its limit. */
  credit?: true;
  /** Model-specific limit window name for model-limit. */
  scope?: string;
  /** Started with the preferred account because all accounts for this engine reached their limits. */
  allBlocked?: true;
  /** Earliest reset time (ISO) for allBlocked, if known. */
  resetAt?: string;
  /** Switched the session account itself to toAccount at the start of a new request. */
  chatSwitched?: true;
}
