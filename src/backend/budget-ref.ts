// Pure budget reference helpers for lightweight queue insertion and merging without service or budget module imports.
import type { Delegation, Session, Turn } from '../shared/contracts';
import type { BudgetRef } from '../shared/request-budget';
import { storeNative } from './store-native';

/** Use the invoking request's external chat budget if referenced, otherwise the recorded owner's or that of the chat containing the delegation. */
export function delegationBudgetRef(session: Session, item: Delegation, turn?: Turn | null): BudgetRef | undefined {
  if (!item.budgetId) return undefined;
  // Callers that judge many delegations pass the originating turn (null if gone) instead of scanning for each.
  const fromTurn = (turn === undefined ? session.turns.find(entry => entry.id === item.turnId) : turn)?.budget;
  // The rule is native (store_delivery.pruv wd_from_turn), shared with queued delivery entries.
  return fromTurn && storeNative<{ wdFromTurn(found: boolean, turnBudget: string, budget: string): boolean }>()
    .wdFromTurn(true, fromTurn.budgetId, item.budgetId) ? { ...fromTurn } : { sessionId: item.budgetOwner ?? session.id, budgetId: item.budgetId };
}
