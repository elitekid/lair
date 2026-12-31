// Who asked for a delegation stored with origin 'direct'. An AI can hand work off through app actions the same way a person does.
import type { Delegation } from '../shared/contracts';
import { personSent } from './send-cancel';

/** A person on this computer, the phone or another computer handed this off. Records without a sender count as a person. */
export function askedByPerson(item: Delegation): boolean {
  return item.origin === 'direct' && personSent(item.direct?.sentFrom);
}

/** The request a delegation belongs to. One an AI asked for in this chat belongs to the calling request. */
export function delegationTurnId(sessionId: string, item: Delegation): string {
  const from = item.origin === 'direct' ? item.direct?.sentFrom : undefined;
  return from?.via === 'ai' && from.sessionId === sessionId ? from.turnId : item.turnId;
}
