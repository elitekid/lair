// Every write to Session.delegations and to the records registered in it lives here, so their owner can move to the native store.
// Outside this rule: assembling a record before registration, display copies, and merging a whole saved session.
// Keep this module a leaf: import only types and constants from src/shared. Saving, notifying and deciding stay with the callers.
//
// Preserve whether arrays are replaced or changed in place, and whether a field is empty, undefined or absent.
// Other code may still hold earlier arrays or records. Property order matters for saved JSON and fingerprints.
import type {
  Delegation, DelegationActivity, DelegationActivitySummary, DelegationApplyOp, DelegationAttempt, DelegationHandoffEvent,
  DelegationOutcome, DelegationPriorUsage, DelegationRun, DelegationStatus, DelegationWrite, DeliveryAttempt, RunEnd,
} from '../shared/delegation-types';
import type { EngineId } from '../shared/core-types';
import type { WireText } from '../shared/i18n/wire';
import type { PolicyLayer } from '../shared/role-policy';

type Holder = { delegations?: Delegation[] };
type MainApply = NonNullable<Delegation['mainApply']>;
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

/** Roll back an insertion by identity. Leave a new array even when empty. */
export function undoDelegationStart(session: Holder, delegation: Delegation): void {
  session.delegations = session.delegations!.filter(item => item !== delegation);
}

export function removeDelegationId(session: Holder, id: string): void {
  session.delegations = (session.delegations ?? []).filter(item => item.id !== id);
}

export function removeDelegatedTurns(session: Holder, drop: ReadonlySet<string>): void {
  if (session.delegations) session.delegations = session.delegations.filter(item => !drop.has(item.turnId));
}

export function transferBudget(item: Delegation, budgetId: string): void {
  item.budgetId = budgetId;
}

export function markBudgetEnded(item: Delegation): void {
  item.budgetEnded = true;
}

// ---- Delivery and corrections ----

/** Delivery attempts retained per delegation. Drop oldest first on overflow. */
const DELIVERY_ATTEMPTS_KEPT = 20;

/** Append an attempt to deliver a delegation result to the main model in a new history array. deliveredTurnId remains authoritative. */
export function recordDeliveryAttempt(item: Delegation, attempt: DeliveryAttempt): void {
  item.delivery = { attempts: [...(item.delivery?.attempts ?? []), attempt].slice(-DELIVERY_ATTEMPTS_KEPT) };
}

/** Record the carrying request in deliveredTurnId on first delivery. For corrections set correctionDeliveredTurnId, preserve prior delivery and return true. */
export function markDelivered(item: Delegation, turnId: string): boolean {
  if (!item.deliveredTurnId) { item.deliveredTurnId = turnId; return false; }
  if (item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined) { item.correctionDeliveredTurnId = turnId; return true; }
  return false;
}

/** Stamp first queue time on the last run, preserving it on requeue. For writes, stamp each candidate's last run. Skip missing runs. */
export function stampQueuedRun(item: Delegation, at: string): void {
  if (item.mode === 'write') {
    const lastOf = new Map<string, DelegationRun>();
    for (const run of item.runs ?? []) if (run.attemptId) lastOf.set(run.attemptId, run);
    for (const run of lastOf.values()) run.times.queuedAt ??= at;
    return;
  }
  const lastRun = item.runs?.[item.runs.length - 1];
  if (lastRun) lastRun.times.queuedAt ??= at;
}

/** Restore the original history object on dispatch rollback. */
export function rollbackDelivery(item: Delegation, correction: boolean, prior: Delegation['delivery']): void {
  if (correction) delete item.correctionDeliveredTurnId; else delete item.deliveredTurnId;
  if (prior) item.delivery = prior; else delete item.delivery;
}

/** Restart notices and restored reviews already identify the carrying turn. */
export function recordDeliveryTurn(item: Delegation, turnId: string): void {
  item.deliveredTurnId = turnId;
}

export function cancelDelivery(item: Delegation): void {
  item.deliveryCanceled = true;
}

export function waitForBatch(item: Delegation): void {
  item.deliveryWait = true;
}

export function leaveBatch(item: Delegation): void {
  delete item.deliveryWait;
}

export function markCorrection(item: Delegation, at: string, resetDelivery: boolean): void {
  item.correctedAt = at;
  if (resetDelivery) delete item.correctionDeliveredTurnId;
}

export function clearCorrection(item: Delegation): void {
  delete item.correctedAt; delete item.correctionDeliveredTurnId;
}

export function markRestartNotice(item: Delegation): void {
  item.restartNotice = true;
}

export function queueRestartNotice(item: Delegation, notice: boolean): void {
  if (notice) item.restartNotice = true;
  item.restartQueued = true;
}

// ---- Worker runs and results ----

/** Save activity details and summary even on failure, timeout or stop without result text. Add nothing if there was no activity. */
export function attachActivity(item: Delegation, taken: { activity: DelegationActivity[]; summary: DelegationActivitySummary }): void {
  if (taken.summary.total <= 0) return;
  item.activitySummary = taken.summary;
  if (taken.activity.length) item.activity = taken.activity;
}

/** On quota or overload reassignment, replace engine, model, policy layer, effort, speed and account. Write candidates reassign independently. */
export function retargetDelegation(item: Delegation, target: { engine: EngineId; model: string; policySource: PolicyLayer; effort?: string; speed?: string }, account: { id: string; name: string } | undefined): void {
  item.engine = target.engine; item.model = target.model; item.policySource = target.policySource;
  if (target.effort) item.effort = target.effort; else delete item.effort;
  if (target.speed) item.speed = target.speed; else delete item.speed;
  if (account) item.account = account; else delete item.account;
}

/** Record only the first worker invocation time. recordLaunch corrects it to process start. */
export function markLaunched(run: DelegationRun, at: string): void {
  if (!run.times.launchedAt) run.times.launchedAt = at;
  run.launches.push({ at, reason: 'start' });
}

/** Record process start and pid from adapter onPid. Correct launchedAt and attach pid to the last attempt. */
export function recordLaunch(run: DelegationRun, input: { pid: number; at: string }): void {
  run.times.launchedAt = input.at;
  const last = run.launches[run.launches.length - 1];
  if (last) last.pid = input.pid;
}

type WorkerFacts = Pick<DelegationRun, 'usage' | 'subUsage' | 'usageScope' | 'costUsd' | 'boundary' | 'rulesLoaded' | 'modelCalls'> & { firstToolAt?: string };
type WorkerOutput = Pick<Delegation, 'toolFailures' | 'usage' | 'costUsd' | 'leftover'> & { partialReply?: string; reply?: string; models?: string[] };

/** rulesLoaded limits for count and characters per entry. */
const RULES_LOADED_MAX = 100;
const RULES_LOADED_CHARS = 4096;

/** Record available worker values on the last run. */
export function recordWorkerFacts(run: DelegationRun, worker: WorkerFacts): void {
  if (worker.usage !== undefined) run.usage = worker.usage;
  if (worker.subUsage !== undefined) run.subUsage = worker.subUsage;
  if (worker.usageScope !== undefined) run.usageScope = worker.usageScope;
  if (worker.costUsd !== undefined) run.costUsd = worker.costUsd;
  if (worker.boundary !== undefined) run.boundary = worker.boundary;
  if (worker.rulesLoaded !== undefined) run.rulesLoaded = worker.rulesLoaded.slice(0, RULES_LOADED_MAX).map(path => path.slice(0, RULES_LOADED_CHARS));
  if (worker.modelCalls !== undefined) run.modelCalls = worker.modelCalls;
  if (worker.firstToolAt !== undefined) run.times.firstToolAt = worker.firstToolAt;
}

export function appendRun(runs: DelegationRun[], run: DelegationRun): void {
  runs.push(run);
}

export function recordRunEnd(run: DelegationRun, end: RunEnd, endedAt: string): void {
  run.end = end;
  run.times.endedAt = endedAt;
}

export function recordRunReport(run: DelegationRun, end: RunEnd, parsed: Pick<DelegationRun, 'reportState' | 'report'>, contractMet: boolean, endedAt: string): void {
  run.end = end;
  run.reportState = parsed.reportState;
  if (parsed.report) run.report = parsed.report;
  run.contractMet = contractMet;
  run.times.endedAt = endedAt;
}

export function recordResult(item: Delegation, reply: string): void {
  item.result = reply.slice(0, 70_000).replace(/[\uD800-\uDBFF]$/, '');
  if (reply.length > 70_000) item.resultTruncated = true;
}

/** Keep the run outcome even when a completed worker returned an empty answer. */
export function recordRunResult(item: Delegation, outcome: DelegationOutcome | undefined, reply: string | undefined,
  empty?: { message: () => string; i18n: () => WireText }): void {
  if (outcome) item.outcome = outcome;
  else delete item.outcome;
  if (reply === undefined) return;
  recordResult(item, reply);
  if (empty) {
    item.status = 'failed';
    delete item.result;
    item.error = empty.message();
    item.errorI18n = empty.i18n();
  }
}

export function retainWorkerOutput(item: Delegation, worker: WorkerOutput | undefined, partial: boolean, limit: number, input: { completed: boolean; error?: unknown }): void {
  if (partial && worker?.partialReply?.trim()) {
    item.partialResult = worker.partialReply.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  }
  if (worker?.toolFailures?.length) item.toolFailures = worker.toolFailures.slice(0, 20);
  if (worker?.usage !== undefined) item.usage = worker.usage;
  if (worker?.models?.length) item.engineModels = worker.models;
  if (worker?.costUsd !== undefined) item.costUsd = worker.costUsd;
  const leftover = input.completed ? worker?.leftover : (input.error as { leftover?: string } | undefined)?.leftover;
  if (leftover) item.leftover = leftover.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
}

export function recordEmptyFailure(item: Delegation, failure: { error: string; errorI18n: WireText }): void {
  Object.assign(item, failure);
}

/** Copy the earlier entries before generating the new ID and timestamp. */
export function recordHandoff(item: Delegation, event: () => DelegationHandoffEvent): void {
  item.handoffs = [...(item.handoffs ?? []), event()];
}

export function recordPriorUsage(item: Delegation, usage: DelegationPriorUsage): void {
  item.priorUsage = [...(item.priorUsage ?? []), usage];
}

export function recordWorkerProcess(item: Delegation, worker: NonNullable<Delegation['worker']>): void {
  item.worker = worker;
}

// ---- Completion, command results and recovery ----

export function recordSupervisor(item: Delegation, started: { pid: number; startedAt: string | null; supervisorPid: number }): void {
  item.supervisor = { pid: started.pid, ...(started.startedAt ? { startedAt: started.startedAt } : {}), ...(started.supervisorPid > 0 ? { supervisorPid: started.supervisorPid } : {}) };
}

export function recordCommandStop(item: Delegation, reason: NonNullable<Delegation['stopReason']>): void {
  item.stopReason = reason;
}

/** Commands record completion before classification. Workers record it after assigning status. */
export function stampCommandEnd(item: Delegation, at: string): void {
  item.completedAt = at;
}

export function finishCommand(item: Delegation, status: DelegationStatus): Delegation {
  item.status = status;
  if (item.status === 'interrupted') { item.restartNotice = true; item.interruption = 'app-exit'; }
  return item;
}

export function finishWorker(item: Delegation, status: DelegationStatus): Delegation {
  item.status = status;
  item.completedAt = new Date().toISOString();
  if (item.status === 'interrupted') { item.restartNotice = true; item.interruption = 'app-exit'; }
  return item;
}

export function recordCommandExit(item: Delegation, resultFileError: string | undefined, outcome: { failure?: string; code: number | null }): void {
  if (resultFileError !== undefined) item.resultFileError = resultFileError;
  if (!outcome.failure) item.exitCode = outcome.code;
}

export function recordCommandOutput(item: Delegation, tail: string, truncated = false): void {
  if (tail) item.result = tail;
  if (truncated) item.outputTruncated = true;
}

export function recordOutputError(item: Delegation, error: string, i18n: () => WireText | undefined): void {
  item.outputFileError = error;
  const text = i18n();
  if (text) item.outputFileErrorI18n = text; else delete item.outputFileErrorI18n;
}

export function recordFailure(item: Delegation | DelegationAttempt, error: string, i18n: () => WireText | undefined, failureKey?: string): void {
  item.error = error;
  const text = i18n();
  if (text) item.errorI18n = text; else delete item.errorI18n;
  if (failureKey && item.errorI18n?.args) item.errorI18n.args.failureKey = failureKey;
}

export function recordUnknown(item: Delegation, text: WireText, reason: () => string, processState?: Delegation['unknownProcess']): void {
  item.status = 'unknown';
  item.unknownReason = reason();
  item.unknownReasonI18n = text;
  if (processState) item.unknownProcess = processState; else delete item.unknownProcess;
}

export function stampUnknownEnd(item: Delegation, now: string): void {
  item.completedAt ??= now;
}

export function releaseUnknown(item: Delegation, at: string): void {
  item.unknownReleasedAt = at;
}

export function recordProcessCheck(item: Delegation, state: NonNullable<Delegation['unknownProcess']>): void {
  item.unknownProcess = state;
}

/** Clear unknown fields when an unknown outcome becomes final. */
function clearUnknown(item: Delegation): void {
  delete item.unknownReason; delete item.unknownReasonI18n; delete item.unknownProcess; delete item.unknownReleasedAt;
}

export function restoreCommandResult(item: Delegation, completedAt: string, code: number | null, truncated: boolean): void {
  clearUnknown(item);
  item.completedAt = completedAt;
  item.exitCode = code;
  if (truncated) item.outputTruncated = true;
}

export function restoreCommandStatus(item: Delegation, status: DelegationStatus): DelegationStatus {
  item.status = status;
  if (status === 'interrupted') item.interruption = 'app-exit';
  return item.status;
}

type Answer = WorkerOutput & { reply: string; at: string };

export function restoreWorkerResult(item: Delegation, answer: Answer): void {
  clearUnknown(item);
  delete item.interruption;
  delete item.restartNotice;
  delete item.partialResult;
  delete item.error;
  delete item.errorI18n;
  item.status = 'completed';
  item.completedAt = answer.at;
  item.usage = answer.usage;
  item.engineModels = answer.models;
  item.costUsd = answer.costUsd;
}

// ---- Write candidates ----

export function recordWriteBase(write: DelegationWrite, checkpoint: string): void {
  write.baseCheckpoint = checkpoint;
}

export function endPreparation(attempt: DelegationAttempt, status: DelegationAttempt['status'], leftover: DelegationAttempt['place']): string {
  if (leftover) attempt.place = leftover;
  attempt.status = status;
  attempt.completedAt = new Date().toISOString();
  delete attempt.pid; delete attempt.pidStartedAt;
  return attempt.completedAt;
}

export function recordPreparedPlace(attempt: DelegationAttempt, place: NonNullable<DelegationAttempt['place']>, checkpoint: string, running: boolean): void {
  attempt.place = place;
  attempt.startCheckpoint = checkpoint;
  if (running) attempt.status = 'running';
}

/** A stop before launch records removal without clearing an earlier place. */
export function stopPreparedPlace(attempt: DelegationAttempt, place: NonNullable<DelegationAttempt['place']>, removed: boolean): void {
  if (removed) attempt.placeRemoved = { at: new Date().toISOString(), reason: 'no-changes' };
  else attempt.place = place;
}

export function markWorkerStarted(attempt: DelegationAttempt): void {
  attempt.workerStarted = true;
}

export function recordAttemptProcess(attempt: DelegationAttempt, pid: number, startedAt: number): void {
  attempt.pid = pid;
  attempt.pidStartedAt = startedAt;
}

export function recordAttemptOutput(attempt: DelegationAttempt, partial: WorkerOutput | undefined, completed: boolean): void {
  if (partial?.reply) attempt.reply = partial.reply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
  // Retain available answer fragments and tool diagnostics on failure or stop. Leave missing answers absent.
  if (!completed && partial?.partialReply?.trim()) attempt.partialReply = partial.partialReply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
  if (partial?.toolFailures?.length) attempt.toolFailures = partial.toolFailures.slice(0, 20);
  if (partial?.usage !== undefined) attempt.usage = partial.usage;
  if (partial?.models?.length) attempt.engineModels = partial.models;
  if (partial?.costUsd !== undefined) attempt.costUsd = partial.costUsd;
}

export function markReapFailure(attempt: DelegationAttempt): void {
  attempt.reapFailed = true;
}

export function reassignAttempt(attempt: DelegationAttempt, engine: EngineId, model: string, account: DelegationAttempt['account'],
  next: Pick<DelegationAttempt, 'engine' | 'model' | 'effort' | 'speed' | 'account'>): void {
  // Retain previous account and usage separately across reassignment.
  attempt.priorUsage = [...(attempt.priorUsage ?? []), { engine, model, ...(account ? { account } : {}),
    ...(attempt.usage !== undefined ? { usage: attempt.usage } : {}), ...(attempt.engineModels?.length ? { engineModels: attempt.engineModels } : {}),
    ...(attempt.costUsd !== undefined ? { costUsd: attempt.costUsd } : {}) }];
  for (const key of ['place', 'startCheckpoint', 'workerStarted', 'pid', 'pidStartedAt', 'reply', 'partialReply', 'toolFailures', 'usage', 'engineModels', 'costUsd'] as const) delete attempt[key];
  attempt.status = 'preparing';
  attempt.engine = next.engine; attempt.model = next.model;
  if (next.effort) attempt.effort = next.effort; else delete attempt.effort;
  if (next.speed) attempt.speed = next.speed; else delete attempt.speed;
  if (next.account) attempt.account = next.account; else delete attempt.account;
}

export function restoreAttemptAnswer(attempt: DelegationAttempt, answer: Answer): void {
  attempt.reply = answer.reply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
  attempt.usage = answer.usage;
  attempt.engineModels = answer.models;
  attempt.costUsd = answer.costUsd;
}

export function interruptAttempt(attempt: DelegationAttempt, now: string): void {
  attempt.status = 'interrupted';
  attempt.completedAt ??= now;
}

export function releasePlace(attempt: Pick<DelegationAttempt, 'place' | 'placeRemoved'>, at: string, reason: string): void {
  attempt.placeRemoved = { at, reason };
  delete attempt.place;
}

/** Record the final status and snapshot before the caller checks whether the copy can be removed. */
export function settleAttempt(target: DelegationAttempt, got: { status: DelegationAttempt['status']; error?: string; errorI18n?: WireText; unconfirmed: boolean; afterId?: string;
  files?: DelegationAttempt['files']; filesError?: string; filesErrorI18n?: WireText; blocked?: string; blockedI18n?: WireText }): void {
  const { status, error, errorI18n, unconfirmed, afterId, files, filesError, filesErrorI18n, blocked, blockedI18n } = got;
  target.status = status;
  target.completedAt = new Date().toISOString();
  if (unconfirmed) target.resultUnknown = true;
  else {
    // Retain pid when the caller marks reapFailed so retention and reassignment checks continue to protect this candidate.
    if (!target.reapFailed) { delete target.pid; delete target.pidStartedAt; }
    delete target.resultUnknown;
  }
  if (error) recordFailure(target, error.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), () => errorI18n);
  if (afterId) target.afterCheckpoint = afterId;
  if (files) target.files = files; else delete target.files;
  if (filesError) { target.filesError = filesError; if (filesErrorI18n) target.filesErrorI18n = filesErrorI18n; else delete target.filesErrorI18n; } else { delete target.filesError; delete target.filesErrorI18n; }
  if (blocked) { target.blocked = blocked; if (blockedI18n) target.blockedI18n = blockedI18n; else delete target.blockedI18n; } else { delete target.blocked; delete target.blockedI18n; }
}

export function recordIgnoredFiles(target: DelegationAttempt, ignoredNew: string[] | undefined): void {
  if (ignoredNew) target.ignoredNew = ignoredNew; else delete target.ignoredNew;
}

export function finishWriteReview(item: Delegation, status: () => DelegationStatus): void {
  item.applyReview = 'main';
  item.status = status();
  item.completedAt = new Date().toISOString();
}

/** Copy only the records and write objects about to expire, before saving. */
export function withExpiredUndo(session: Holder, ids: ReadonlySet<string>, at: string): Holder {
  const delegations = session.delegations?.map(item => ids.has(item.id) && item.write
    ? { ...item, write: { ...item.write, undoExpiredAt: at } }
    : item);
  return { delegations };
}

export function expireUndo(write: DelegationWrite, at: string): void {
  write.undoExpiredAt = at;
}

// ---- Apply and undo operations ----

/** Store a fresh clone at each save point. */
export function publishOperation(target: DelegationWrite, op: DelegationApplyOp): void {
  const ops = [...(target.ops ?? [])];
  const index = ops.findIndex(entry => entry.id === op.id);
  const copy = structuredClone(op);
  if (index >= 0) ops[index] = copy; else ops.push(copy);
  target.ops = ops;
}

/** Recovery shares the reconciled object and keeps the operations array. */
export function replaceRecoveredOperation(target: DelegationWrite, id: string, copy: DelegationApplyOp): void {
  const slot = target.ops?.findIndex(candidate => candidate.id === id) ?? -1;
  if (slot >= 0) target.ops![slot] = copy;
}

export function interruptOperation(op: DelegationApplyOp, now: string): void {
  op.stage = 'interrupted';
  op.completedAt ??= now;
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

export function recordMainApply(item: Delegation, plan: MainApply): void {
  item.mainApply = plan;
}

export function clearMainApply(item: Delegation): void {
  delete item.mainApply;
}

export function resumeAutoApply(plan: MainApply): void {
  plan.by = 'auto';
}

export function recordConflicts(plan: MainApply, count: number): void {
  plan.conflicts = count;
}

export function reopenReview(item: Delegation): void {
  item.applyReview = 'main';
  delete item.deliveredTurnId;
}

export function scheduleAutoApply(item: Delegation, attempt: number, at: () => string): void {
  item.applyReview = 'main';
  item.mainApply = { attempt, at: at(), state: 'scheduled', by: 'auto' };
}

export function cancelReview(item: Delegation): void {
  delete item.mainApply;
  item.applyReview = 'canceled';
}

export function finishMainApply(item: Delegation, plan: MainApply, state: MainApply['state'], conflicts: number, detail: string): void {
  item.mainApply = { attempt: plan.attempt, at: new Date().toISOString(), state, ...(conflicts ? { conflicts } : {}), detail: detail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), ...(plan.by ? { by: plan.by } : {}) };
  delete item.deliveredTurnId;
}

export function discardPlaces(target: DelegationWrite, record: Delegation, at: () => string, keepOutcome: boolean): void {
  if (record.mainApply) delete record.mainApply.conflicts;
  if (!keepOutcome) target.outcome = { kind: 'discarded', at: at() };
  for (const candidate of target.attempts) if (candidate.place) releasePlace(candidate, at(), 'discarded');
}

export function markApplied(target: DelegationWrite, attemptId: string, opId: string, at: string, by?: 'main' | 'user'): void {
  target.outcome = { kind: 'applied', attemptId, opId, at, ...(by ? { by } : {}) };
}

/** A no-write application and its outcome share a single timestamp. */
export function recordNoWriteApply(target: DelegationWrite, delegation: Delegation, op: DelegationApplyOp, attempt: DelegationAttempt,
  doneAt: string, by: 'main' | 'user' | undefined, mainDetail?: string): void {
  target.ops = [...(target.ops ?? []), structuredClone(op)];
  markApplied(target, attempt.id, op.id, doneAt, by);
  if (mainDetail !== undefined) delegation.mainApply = { attempt: attempt.index, at: doneAt, state: 'done', detail: mainDetail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), ...(delegation.mainApply?.by ? { by: delegation.mainApply.by } : {}) };
}

// ---- Storage, paths and view copies ----

/** Preserve the native row's keys and order, including an absent list. */
export function loadDelegations(session: Holder, records: Holder): void {
  Object.assign(session, records);
}

export function loadCheckpointWrite(item: Record<string, unknown>, fields: Pick<Delegation, 'write'>): void {
  Object.assign(item, fields);
}

export function rebaseDirectory(item: Pick<Delegation, 'directory'>, current: string): void {
  item.directory = current;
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

export function archiveTexts(item: Delegation, texts: Pick<Delegation, 'result' | 'partialResult' | 'activity'> | undefined,
  task: string | undefined, at: string, previewChars: number): void {
  item.archived = { at, ...(texts?.result || item.archived?.result ? { result: true as const } : {}), ...(texts?.partialResult || item.archived?.partialResult ? { partialResult: true as const } : {}),
    ...(texts?.activity || item.archived?.activity ? { activity: true as const } : {}), ...(task !== undefined || item.archived?.task ? { task: true as const } : {}) };
  if (task !== undefined) item.task = task.slice(0, previewChars).replace(/[\uD800-\uDBFF]$/, '');
  delete item.result;
  delete item.partialResult;
  delete item.activity;
  for (const attempt of item.write?.attempts ?? []) { delete attempt.reply; delete attempt.partialReply; }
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
