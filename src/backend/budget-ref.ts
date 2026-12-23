// Pure budget reference helpers for lightweight queue insertion and merging without service or budget module imports.
import type { Delegation, Session } from '../shared/contracts';
import type { BudgetRef } from '../shared/request-budget';

/** Do both references identify the same budget? Two absent references match. */
export function sameBudgetRef(a: BudgetRef | undefined, b: BudgetRef | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.sessionId === b.sessionId && a.budgetId === b.budgetId);
}

/** Use the invoking request's external chat budget if referenced, otherwise the budget of the chat containing the delegation. */
export function delegationBudgetRef(session: Session, item: Delegation): BudgetRef | undefined {
  if (!item.budgetId) return undefined;
  const fromTurn = session.turns.find(turn => turn.id === item.turnId)?.budget;
  return fromTurn && fromTurn.budgetId === item.budgetId ? { ...fromTurn } : { sessionId: session.id, budgetId: item.budgetId };
}
