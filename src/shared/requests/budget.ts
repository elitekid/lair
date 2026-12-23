// Request budget decision types. src/backend/request-budget.ts enforces the rules.
import type { BudgetDecideRequest, SetRequestBudgetRequest } from '../request-budget';

/** Request budget decision. */
export type BudgetRequest =
  /** Increase a halted budget and resume (extend) or finish (end). App actions always require user confirmation by card before extending. */
  | BudgetDecideRequest
  /** Change the default single-batch budget in settings. Humans only, unavailable via app actions. */
  | SetRequestBudgetRequest;
