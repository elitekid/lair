import type { Session } from '../shared/contracts';
import type { QueueResult } from './store-delegations';
import { setRecoveryEnd } from './turn-state';

/** The native command owns the queue, child results and schedule. */
export function applyQueueResult(session: Session, result: QueueResult): void {
  if (result.pendingAttachments) session.pendingAttachments = JSON.parse(result.pendingAttachments);
  if (result.recoveryEnd) {
    const turn = session.turns.find(item => item.id === result.recoveryTurnId);
    if (turn) setRecoveryEnd(turn, result.recoveryEnd);
  }
}
