// Every write to Session.delegations and to the records registered in it lives here, so their owner can move to the native store.
// Outside this rule: assembling a record before registration, display copies, and merging a whole saved session.
// Keep this module a leaf: import only types and constants from src/shared. Saving, notifying and deciding stay with the callers.
//
// Preserve whether arrays are replaced or changed in place, and whether a field is empty, undefined or absent.
// Other code may still hold earlier arrays or records. Property order matters for saved JSON and fingerprints.
import type {
  Delegation, DelegationApplyOp, DelegationAttempt, DelegationRun, DelegationWrite,
} from '../shared/delegation-types';
import type { WireText } from '../shared/i18n/wire';
import type { BudgetRef } from '../shared/request-budget';

type Holder = { delegations?: Delegation[] };
type ApplyFile = DelegationApplyOp['files'][number];

// ---- The delegation list ----

/** Share the caller's array, including an empty array. */
export function replaceDelegations(session: Holder, delegations: Delegation[]): void {
  session.delegations = delegations;
}

/** An absent source leaves an explicit undefined property. */
export function publishDelegationClone(target: Holder, source: Holder): void {
  target.delegations = structuredClone(source.delegations);
}

export function appendDelegation(session: Holder, delegation: Delegation): void {
  session.delegations = [...(session.delegations ?? []), delegation];
}

export function appendDelegations(session: Holder, additions: Delegation[]): void {
  session.delegations = [...(session.delegations ?? []), ...additions];
}

/** 'kept' are the positions a native call chose. An absent list stays absent. */
export function keepDelegations(session: Holder, kept: readonly number[]): void {
  if (session.delegations) session.delegations = kept.map(index => session.delegations![index]);
}

export function transferBudget(session: Holder & { id: string }, id: string, ref: BudgetRef): void {
  const item = session.delegations!.find(entry => entry.id === id)!;
  item.budgetId = ref.budgetId;
  if (ref.sessionId === session.id) delete item.budgetOwner;
  else item.budgetOwner = ref.sessionId;
}

export function markBudgetEnded(session: Holder, id: string): void {
  session.delegations!.find(item => item.id === id)!.budgetEnded = true;
}

// ---- Delivery and corrections ----

/** Restored reviews already identify the carrying turn. */
export function recordDeliveryTurn(session: Holder, id: string, turnId: string): void {
  session.delegations!.find(item => item.id === id)!.deliveredTurnId = turnId;
}

export function cancelDelivery(session: Holder, id: string): void {
  session.delegations!.find(item => item.id === id)!.deliveryCanceled = true;
}

// ---- Write candidates ----

export function releasePlace(attempt: Pick<DelegationAttempt, 'place' | 'placeRemoved'>, at: string, reason: string): void {
  attempt.placeRemoved = { at, reason };
  delete attempt.place;
}

export function expireUndo(session: Holder, ids: string[], at: string): void {
  const expired = new Set(ids);
  for (const item of session.delegations ?? []) if (expired.has(item.id)) item.write!.undoExpiredAt = at;
}

// ---- Apply and undo operations ----

/** Store a fresh clone at each save point. */
function publishOperation(target: DelegationWrite, op: DelegationApplyOp): void {
  const ops = [...(target.ops ?? [])];
  const index = ops.findIndex(entry => entry.id === op.id);
  const copy = structuredClone(op);
  if (index >= 0) ops[index] = copy; else ops.push(copy);
  target.ops = ops;
}

/** Recovery shares the reconciled object and keeps the operations array. */
function replaceRecoveredOperation(target: DelegationWrite, id: string, copy: DelegationApplyOp): void {
  const slot = target.ops?.findIndex(candidate => candidate.id === id) ?? -1;
  if (slot >= 0) target.ops![slot] = copy;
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

// ---- Main application and review ----

export function recordConflicts(session: Holder, id: string, count: number): void {
  session.delegations!.find(item => item.id === id)!.mainApply!.conflicts = count;
}

// ---- Storage, paths and view copies ----

/** Preserve the native row's keys and order, including an absent list. */
export function loadDelegations(session: Holder, records: Holder): void {
  Object.assign(session, records);
}

export function loadCheckpointWrite(item: Record<string, unknown>, fields: Pick<Delegation, 'write'>): void {
  Object.assign(item, fields);
}

export function rebaseDirectory(session: Holder, id: string, current: string): void {
  session.delegations!.find(item => item.id === id)!.directory = current;
}

/** Relocation also visits raw records, which may have missing or malformed fields. */
export function mapDelegationPath(owner: Record<string, unknown>, key: 'root' | 'dir', map: (path: string) => string): boolean {
  const value = owner[key];
  if (typeof value !== 'string') return false;
  const next = map(value);
  if (next === value) return false;
  owner[key] = next;
  return true;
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

type SettlementFields = { name: string; value: string }[];

function applyDelegationFields(target: object, fields: SettlementFields, originals?: Record<string, unknown>, encoded?: SettlementFields): void {
  const record = target as Record<string, unknown>;
  for (const { name, value } of fields) {
    if (!value) { delete record[name]; continue; }
    if (value === 'undefined') { record[name] = undefined; continue; }
    const key = name === 'activitySummary' ? 'summary' : name;
    const original = originals?.[key];
    if (name === 'toolFailures' && Array.isArray(original)) {
      record[name] = original.slice(0, JSON.parse(value).length);
    } else if (original && typeof original === 'object' && name !== 'rulesLoaded'
      && encoded?.some(field => field.name === key && field.value === value)) {
      record[name] = original;
    } else record[name] = JSON.parse(value);
  }
}

type SettlementEdits = { index: number; fields: SettlementFields }[];

/** Splice the delivery attempts and marks that a native call judged. */
export function applyDeliveryEdits(session: Holder, edits: SettlementEdits): void {
  for (const edit of edits) applyDelegationFields(session.delegations![edit.index], edit.fields);
}

/** Preserve the registered object, runs array, individual runs and their time objects. */
export function applySettlementRows(session: Holder, changes: {
  patches: { index: number; dropKeys: string[]; fields: SettlementFields; runs: SettlementEdits; clocks: SettlementEdits;
    candidates: SettlementEdits; ops: SettlementEdits; plan: SettlementFields }[];
  target: number; fields: SettlementFields; run: SettlementFields; times: SettlementFields;
  waiting: number[]; leaving: number[]; stamps: { row: number; run: number }[];
}, at: string, originals?: Record<string, unknown>, encoded?: SettlementFields,
  observations?: { originals?: Record<string, unknown>; answer: SettlementFields }[]): void {
  const rows = session.delegations ?? [];
  if (changes.target >= 0) {
    const item = rows[changes.target];
    applyDelegationFields(item, changes.fields, originals, encoded);
    const last = item.runs?.at(-1);
    if (last) {
      applyDelegationFields(last, changes.run, originals, encoded);
      applyDelegationFields(last.times, changes.times);
    }
  }
  for (const patch of changes.patches) {
    const item = rows[patch.index];
    const plan = item.mainApply;
    for (const key of patch.dropKeys) Reflect.deleteProperty(item, key);
    // The restored run and its delegation share the usage object from the same answer.
    const source = observations?.[patch.index];
    applyDelegationFields(item, patch.fields, source?.originals, source?.answer);
    if (patch.plan.length && plan) {
      if (!item.mainApply) item.mainApply = { ...plan };
      applyDelegationFields(item.mainApply, patch.plan);
    }
    for (const edit of patch.ops) applyDelegationFields(item.write!.ops![edit.index], edit.fields);
    for (const edit of patch.candidates) applyDelegationFields(item.write!.attempts[edit.index], edit.fields);
    for (const edit of patch.runs) applyDelegationFields(item.runs![edit.index], edit.fields, source?.originals, source?.answer);
    for (const edit of patch.clocks) applyDelegationFields(item.runs![edit.index].times, edit.fields);
  }
  for (const index of changes.waiting) rows[index].deliveryWait = true;
  for (const index of changes.leaving) delete rows[index].deliveryWait;
  for (const { row, run } of changes.stamps) rows[row].runs![run].times.queuedAt = at;
}

export type RunChanges = { patches: Parameters<typeof applySettlementRows>[1]['patches']; addition: string; write: SettlementFields };

/** Splice what store_archive.pruv moved. 'ids' name the records it was given, in the same order. */
export function applyArchiveChanges(session: Holder, ids: string[], patches: RunChanges['patches']): void {
  const items = ids.map(id => session.delegations!.find(item => item.id === id)!);
  applySettlementRows({ delegations: items }, { patches, target: -1, fields: [], run: [], times: [], waiting: [], leaving: [], stamps: [] }, '');
}

/** Splice what store_run.pruv judged for one record, keeping its existing objects, then append a new run. */
export function applyRunChanges(session: Holder, id: string, changes: RunChanges,
  operation?: { kind: 'publish' | 'recover' | 'noWrite'; op: DelegationApplyOp }): string | undefined {
  const item = session.delegations!.find(entry => entry.id === id)!;
  if (operation) {
    // Preserve the other operation objects and publish ops before the outcome.
    changes.write = changes.write.filter(field => field.name !== 'ops');
    if (operation.kind === 'recover') replaceRecoveredOperation(item.write!, operation.op.id, operation.op);
    else publishOperation(item.write!, operation.op);
  }
  applySettlementRows({ delegations: [item] }, { patches: changes.patches, target: -1, fields: [], run: [], times: [], waiting: [], leaving: [], stamps: [] }, '');
  if (changes.write.length) applyDelegationFields(item.write!, changes.write);
  if (!changes.addition) return;
  const run = JSON.parse(changes.addition) as DelegationRun;
  item.runs!.push(run);
  return run.id;
}
