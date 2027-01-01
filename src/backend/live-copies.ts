// Every backend read of Session.queue, Session.childResults and Session.recovery goes through here, so their owner can
// move to the native store. A leaf module: import types only. Each returns the field itself, without copying.
import type { ChildResult, PendingRecovery } from '../shared/contracts';
import type { QueuedRequest } from '../shared/queued-request';

export function queueOf(session: { queue?: QueuedRequest[] }): QueuedRequest[] | undefined {
  return session.queue;
}

export function childResultsOf(session: { childResults?: ChildResult[] }): ChildResult[] | undefined {
  return session.childResults;
}

export function recoveryOf(session: { recovery?: PendingRecovery }): PendingRecovery | undefined {
  return session.recovery;
}
