// Helpers for detached operations, import records and display copies. Registered records are read-only.
import type { Delegation, DelegationApplyOp, DelegationAttempt } from '../shared/delegation-types';
import type { WireText } from '../shared/i18n/wire';

type Holder = { delegations?: Delegation[] };
type ApplyFile = DelegationApplyOp['files'][number];

// ---- The delegation list ----

/** Share the caller's array, including an empty array. */
export function replaceDelegations(session: Holder, delegations: Delegation[]): void {
  session.delegations = delegations;
}

// ---- Write candidates ----

export function releasePlace(attempt: Pick<DelegationAttempt, 'place' | 'placeRemoved'>, at: string, reason: string): void {
  attempt.placeRemoved = { at, reason };
  delete attempt.place;
}

/** Failure of the initial save leaves the completion time untouched. */
export function failOperation(op: DelegationApplyOp, error: () => string, completed: boolean): void {
  op.stage = 'failed';
  op.error = error();
  if (completed) op.completedAt = new Date().toISOString();
}

export function beginWriting(op: DelegationApplyOp, before: string): void {
  op.beforeCheckpoint = before;
  op.stage = 'writing';
}

export function recordFileResult(file: ApplyFile, result: ApplyFile['result'], reason?: string, i18n?: WireText, skip?: ApplyFile['skip']): void {
  file.result = result;
  if (reason !== undefined) file.reason = reason;
  if (i18n) file.reasonI18n = i18n;
  if (skip) file.skip = skip;
}

export function refuseFile(file: ApplyFile, reason: () => string, localize: () => WireText | undefined): void {
  file.result = 'failed';
  file.reason = reason();
  const i18n = localize();
  if (i18n) file.reasonI18n = i18n;
}

export function stampOperationEnd(op: DelegationApplyOp, at: string): void {
  op.completedAt = at;
}

export function finishOperation(op: DelegationApplyOp, stage: DelegationApplyOp['stage'], after?: string): void {
  if (after !== undefined) op.afterCheckpoint = after;
  op.stage = stage;
}

export function recordSnapshotError(op: DelegationApplyOp, text: WireText): WireText {
  op.errorI18n = text;
  return op.errorI18n;
}

export function recordOperationError(op: DelegationApplyOp, error: string): void {
  op.error = error;
}

export function loadCheckpointWrite(item: Record<string, unknown>, fields: Pick<Delegation, 'write'>): void {
  Object.assign(item, fields);
}

export function hideResult(item: Delegation): void {
  if (item.result !== undefined || item.archived?.result) item.hasResult = true;
  delete item.result;
}

export function showProgress(item: Delegation, progress: NonNullable<Delegation['progress']>): void {
  item.progress = progress;
}

export function showApproval(item: Delegation, approval: NonNullable<Delegation['pendingApproval']>): void {
  item.pendingApproval = approval;
}

export function trimPreview(item: Delegation, waiting: boolean, previewChars: number): void {
  if (waiting) item.applyWaiting = true;
  if (item.task.length > previewChars) item.task = item.task.slice(0, previewChars).replace(/[\uD800-\uDBFF]$/, '');
  // Include only the start of write delegation worker replies. Stored replies are already capped at 10,000 characters.
  for (const attempt of item.write?.attempts ?? []) if (attempt.reply && attempt.reply.length > 1000) attempt.reply = attempt.reply.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
}
