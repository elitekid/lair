// Share delegation copy paths and checkpoint retention rules between checkpoints.ts and delegation-write.ts to avoid a circular dependency.
import { join } from 'node:path';
import type { Delegation, DelegationAttempt } from '../shared/contracts';
import { undoSources } from '../logic/write-undo';

/** Copy directory under app data (delegation ID/candidate ID). */
export const PLACES_FOLDER = 'delegation-places';

export const placesRoot = (dataDir: string) => join(dataDir, PLACES_FOLDER);
export const placeDir = (dataDir: string, delegationId: string, attemptId: string) => join(placesRoot(dataDir), delegationId, attemptId);

/** Retention period for individual undo and temporary checkpoints after confirmed completion, release and application or discard. */
export const RELEASED_HOLD_MS = 6 * 60 * 60 * 1000;

/** Check that application or discard and candidate termination are both final. Use the same check before recording release. */
export function settledWrite(item: Pick<Delegation, 'status' | 'write'>, now: number, hold: number): boolean {
  const write = item.write;
  const ended = (status: string) => ['completed', 'failed', 'timeout', 'stopped'].includes(status)
    || (status === 'interrupted' && write?.outcome?.kind === 'discarded');
  return Boolean(write && ended(item.status) && write.attempts.every(candidate => ended(candidate.status)
    && !candidate.pid && !candidate.resultUnknown && !candidate.reapFailed)
    && !write.ops?.some(op => ['preparing', 'writing', 'interrupted'].includes(op.stage))
    && (!write.outcome || Date.parse(write.outcome.at) <= now - hold));
}

/** Release temporary checkpoints only after confirmed termination and copy release. The vault separately verifies directory absence under lock. */
export function releasedCheckpointAttempt(item: Pick<Delegation, 'status' | 'write'>, attempt: DelegationAttempt, now = Date.now(), hold = 0): boolean {
  const past = (at: string | undefined) => at !== undefined && Date.parse(at) <= now - hold;
  const write = item.write;
  if (!write || !settledWrite(item, now, hold) || attempt.place || !past(attempt.completedAt) || !past(attempt.placeRemoved?.at)) return false;
  return Boolean(write.outcome && ['applied', 'discarded'].includes(write.outcome.kind))
    || Boolean(attempt.placeRemoved?.reason === 'no-changes' && attempt.files?.length === 0 && !attempt.filesError && !attempt.blocked);
}

/** Referenced snapshot IDs include the baseline, pending candidates, states before and after apply or undo, and candidate results needed for undo. */
export function referencedCheckpoints(item: Pick<Delegation, 'write'> & Partial<Pick<Delegation, 'status'>>): string[] {
  const write = item.write;
  if (!write) return [];
  // Once release and expiration are confirmed, normal retention also covers the original and pre- and post-apply snapshots.
  // Calls omit status while deletion can be undone. Protect everything during that window.
  if (write.undoExpiredAt && item.status && settledWrite({ status: item.status, write }, Date.now(), RELEASED_HOLD_MS)
    && write.attempts.every(attempt => !attempt.place)) return [];
  const ids: Array<string | undefined> = [write.baseCheckpoint];
  const undoAttempts = new Set(undoSources(write).map(op => op.attemptId));
  for (const attempt of write.attempts) {
    // Preserve comparison data until the release deadline even for conversations restored after cleanup began.
    if (!item.status || !releasedCheckpointAttempt({ ...item, status: item.status }, attempt, Date.now(), RELEASED_HOLD_MS)) ids.push(attempt.startCheckpoint, attempt.afterCheckpoint);
    else if (undoAttempts.has(attempt.id)) ids.push(attempt.afterCheckpoint);
  }
  for (const op of write.ops ?? []) ids.push(op.beforeCheckpoint, op.afterCheckpoint);
  return ids.filter((id): id is string => Boolean(id));
}
