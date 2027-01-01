// On save retry merge independently updated conversation records into the retained snapshot without a service object.
import { publishDelegationClone } from './delegation-state';
import type { Session, Turn } from '../shared/contracts';
import { publishQueueClone, setChildResults } from './queue-state';
import { childResultsOf } from './live-copies';

/**
 * Delegations, queues, child results and undo entries change independently. The live conversation is newer after a request ends with a failed result save.
 * Preserve snapshot requests, replies, usage and engine bindings. Storage checks result equality using only requests and engine bindings.
 */
export function carryLiveRecords(restored: Session, live: Session): void {
  publishDelegationClone(restored, live);
  publishQueueClone(restored, live);
  setChildResults(restored, structuredClone(childResultsOf(live)));
  restored.restores = structuredClone(live.restores);
}

/**
 * Snapshot for end-of-request result saves. Use storage copyForSave to keep unchanged earlier replies and activity lazy.
 * structuredClone loaded all lazy replies and caused storage to rewrite full request details, briefly consuming hundreds of MB per long conversation.
 */
export function resultCopy(copyForSave: (session: Session) => Session, session: Session, turn: Turn): { session: Session; turn: Turn } {
  const copy = copyForSave(session);
  return { session: copy, turn: copy.turns.find(item => item.id === turn.id) ?? structuredClone(turn) };
}

/**
 * Materialize lazy replies in the result retained for retry after a save failure.
 * If the failure also blocks reads and cloning throws, keep the snapshot to avoid losing the result and save error notice. Verify positions when reading remaining lazy replies.
 */
export function heldResult(value: { session: Session; turn: Turn }): { session: Session; turn: Turn } {
  try { return structuredClone(value); } catch { return value; }
}
