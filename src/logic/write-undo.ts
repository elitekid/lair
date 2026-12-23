// Pure undo eligibility rules shared by the runtime and UI.
import type { DelegationApplyOp, DelegationWrite } from '../shared/contracts';

export const CHECKPOINT_KEEP_REQUESTS = 5;

/** Undo covers apply operations since the last completed undo, in chronological order, if they wrote or deleted paths (done, partial, failed or interrupted). */
export function undoSources(write: Pick<DelegationWrite, 'ops' | 'undoExpiredAt'>): DelegationApplyOp[] {
  if (write.undoExpiredAt) return [];
  const ops = write.ops ?? [];
  const lastUndo = ops.map(op => op.kind === 'undo' && op.stage === 'done').lastIndexOf(true);
  return ops.filter((op, index) => index > lastUndo && op.kind === 'apply' && op.files.some(file => file.result === 'written' || file.result === 'deleted'));
}
