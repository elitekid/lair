// What a save retry keeps of a finished request, and how it puts that back into the conversation.
import type { Session, Turn } from '../shared/contracts';
import { outcomeBinding, type OutcomeBinding } from './store-turn-end';

// The turn as it ended and the engine binding it ended with, which a restart can clear from the conversation.
// The conversation itself is read again at retry, so a change made after the failure stays.
export interface PendingResult { sessionId: string; turn: Turn; binding: OutcomeBinding }

/** The live conversation with the retained turn in place. Only the list is new; the other records are the live ones. */
export function withHeldTurn(live: Session, held: Turn): Session {
  return { ...live, turns: live.turns.map(turn => turn.id === held.id ? held : turn) };
}

/**
 * Snapshot for end-of-request result saves. Use storage copyForSave to keep unchanged earlier replies and activity lazy.
 * structuredClone loaded all lazy replies and caused storage to rewrite full request details, briefly consuming hundreds of MB per long conversation.
 */
export function resultCopy(copyForSave: (session: Session) => Session, session: Session, turn: Turn): { session: Session; turn: Turn; binding: OutcomeBinding } {
  const copy = copyForSave(session);
  return { session: copy, binding: outcomeBinding(session, turn), turn: copy.turns.find(item => item.id === turn.id) ?? structuredClone(turn) };
}
