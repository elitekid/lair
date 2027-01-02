// On save retry merge independently updated conversation records into the retained snapshot without a service object.
import type { Session, Turn } from '../shared/contracts';
import { outcomeBinding, type OutcomeBinding } from './store-turn-end';

// A restart can clear the live slot before retry. Keep the original outcome fields for the retained file comparison.
export interface PendingResult { session: Session; turn: Turn; binding: OutcomeBinding }

/**
 * Undo entries change independently. The live conversation is newer after a request ends with a failed result save.
 * Preserve the snapshot requests, replies and usage. The header uses current live fields.
 */
export function carryLiveRecords(restored: Session, live: Session): void {
  restored.restores = structuredClone(live.restores);
}

/**
 * Snapshot for end-of-request result saves. Use storage copyForSave to keep unchanged earlier replies and activity lazy.
 * structuredClone loaded all lazy replies and caused storage to rewrite full request details, briefly consuming hundreds of MB per long conversation.
 */
export function resultCopy(copyForSave: (session: Session) => Session, session: Session, turn: Turn): PendingResult {
  const copy = copyForSave(session);
  return { session: copy, binding: outcomeBinding(session, turn), turn: copy.turns.find(item => item.id === turn.id) ?? structuredClone(turn) };
}

/**
 * Materialize lazy replies in the result retained for retry after a save failure.
 * If the failure also blocks reads and cloning throws, keep the snapshot to avoid losing the result and save error notice. Verify positions when reading remaining lazy replies.
 */
export function heldResult(value: PendingResult): PendingResult {
  try { return structuredClone(value); } catch { return value; }
}
