// Writes to live request records (Turn) and to the records held inside them live here, so their owner can move to the native store.
// Outside this rule: assembling a record before registration, display copies, and assembling a whole session.
// Keep this module a leaf: import only types and constants from src/shared. Saving, notifying and deciding stay with the callers.
//
// Preserve whether arrays and records are replaced or changed in place, and whether a field is empty, undefined or absent.
// Other code may still hold earlier arrays or records. Property order matters for saved JSON and fingerprints.
import type { Activity, AppActionPlanCard, Approval, ResultFile, Steer, Turn } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';

type Fields = { name: string; value: string }[];
type Checkpoint = NonNullable<Turn['checkpoint']>;
type CheckpointStage = 'before' | 'after';
type Browser = NonNullable<Turn['browser']>;
type BrowserWaitRow = NonNullable<Browser['waits']>[number];
type PlanRow = AppActionPlanCard['steps'][number];
type AsyncQuestions = NonNullable<Turn['asyncQuestions']>;
type NativeAgents = NonNullable<Turn['nativeAgents']>;

/** Splice the fields a native call judged. An empty value removes the field. */
export function applyTurnFields(target: Turn | Steer, fields: Fields): void {
  for (const { name, value } of fields) {
    if (value) Reflect.set(target, name, JSON.parse(value));
    else Reflect.deleteProperty(target, name);
  }
}

// ---- Reading stored records ----

/** Take the fields a recovery judged, keeping the registered record. */
export function mergeFields(target: Turn | Steer | Approval, patch: object): void {
  Object.assign(target, patch);
}

/** Fill a registered request with its complete stored record. Fields missing from the copy are removed. */
export function replaceTurnRecord(turn: Turn, copy: Turn): void {
  for (const key of Object.keys(turn)) Reflect.deleteProperty(turn, key);
  Object.assign(turn, copy);
}

/** Reserve an empty field now. Adding a verification timestamp later would change object shape and deoptimize V8 state calculations scanning all turns. Omitted from serialization. */
export function reserveUnknownResolved(turn: Turn): void {
  turn.unknownResolvedAt ??= undefined;
}

// ---- Status and progress ----

export function setTurnStatus(turn: Turn, status: Turn['status']): void {
  turn.status = status;
}

export function markTurnStopping(turn: Turn): void {
  turn.status = 'stopping';
  turn.stopRequestedAt = new Date().toISOString();
}

export function setCompletedAt(turn: Turn, at: string): void {
  turn.completedAt = at;
}

/** Update progress text and key together. Clear the old key when switching to unkeyed engine text. */
export function setProgress(turn: Turn, text: string, i18n?: WireText): void {
  turn.progress = text;
  if (i18n) turn.progressI18n = i18n;
  else delete turn.progressI18n;
}

export function setProgressI18n(turn: Turn, i18n: WireText): void {
  turn.progressI18n = i18n;
}

export function setProgressText(turn: Turn, text: string): void {
  turn.progress = text;
}

export function setTurnError(turn: Turn, error: string): void {
  turn.error = error;
}

export function setErrorI18n(turn: Turn, i18n: WireText): void {
  turn.errorI18n = i18n;
}

export function clearErrorI18n(turn: Turn): void {
  delete turn.errorI18n;
}

export function setFailure(turn: Turn, failure: NonNullable<Turn['failure']>): void {
  turn.failure = failure;
}

export function setFailureCause(turn: Turn, cause: NonNullable<Turn['failureCause']>): void {
  turn.failureCause = cause;
}

export function setPersistenceError(turn: Turn, error: string): void {
  turn.persistenceError = error;
}

export function clearPersistenceError(turn: Turn): void {
  delete turn.persistenceError;
}

export function setUnknownResolved(turn: Turn, at: string): void {
  turn.unknownResolvedAt = at;
}

export function setRecoveryEnd(turn: Turn, end: NonNullable<Turn['recoveryEnd']>): void {
  turn.recoveryEnd = end;
}

/** Publish the status and progress of an answered copy. */
export function publishAnsweredTurn(turn: Turn, answered: Turn): void {
  turn.status = answered.status;
  turn.progress = answered.progress;
  if (answered.progressI18n) turn.progressI18n = answered.progressI18n;
  else delete turn.progressI18n;
}

// ---- Dispatch and engine results ----

export function markTurnDispatched(turn: Turn): void {
  turn.dispatch = 'sent';
  turn.dispatchedAt = new Date().toISOString();
}

export function unmarkTurnDispatched(turn: Turn): void {
  turn.dispatch = 'pending';
  delete turn.dispatchedAt;
}

export function setEngineTurnId(turn: Turn, id: NonNullable<Turn['engineTurnId']>): void {
  turn.engineTurnId = id;
}

export function setEngineEndId(turn: Turn, id: NonNullable<Turn['engineEndId']>): void {
  turn.engineEndId = id;
}

export function setReply(turn: Turn, reply: string): void {
  turn.reply = reply;
}

export function setSuggestions(turn: Turn, suggestions: NonNullable<Turn['suggestions']>): void {
  turn.suggestions = suggestions;
}

export function setReport(turn: Turn, report: NonNullable<Turn['report']>): void {
  turn.report = report;
}

export function setUsage(turn: Turn, usage: Turn['usage']): void {
  turn.usage = usage;
}

export function setCostUsd(turn: Turn, cost: NonNullable<Turn['costUsd']>): void {
  turn.costUsd = cost;
}

export function setEngineModels(turn: Turn, models: NonNullable<Turn['engineModels']>): void {
  turn.engineModels = models;
}

export function setContext(turn: Turn, context: NonNullable<Turn['context']>): void {
  turn.context = context;
}

export function setRules(turn: Turn, rules: NonNullable<Turn['rules']>): void {
  turn.rules = rules;
}

export function markNarration(app: NonNullable<Turn['rules']>['app']): void {
  app.narration = true;
}

export function publishChanges(turn: Turn, changes: NonNullable<Turn['changes']>): void {
  if (changes.length) turn.changes = changes;
  else delete turn.changes;
}

export function publishChangesDropped(turn: Turn, dropped: number): void {
  if (dropped) turn.changesDropped = dropped;
  else delete turn.changesDropped;
}

export function setGenerated(turn: Turn, generated: NonNullable<Turn['generated']>): void {
  turn.generated = generated;
}

export function setAutoCompactions(turn: Turn, compactions: NonNullable<Turn['autoCompactions']>): void {
  turn.autoCompactions = compactions;
}

// ---- Request records ----

export function setSentFrom(turn: Turn, from: NonNullable<Turn['sentFrom']>): void {
  turn.sentFrom = from;
}

export function setExecutionApproval(execution: NonNullable<Turn['execution']>, approval: NonNullable<Turn['execution']>['approval']): void {
  execution.approval = approval;
}

export function setBudget(turn: Turn, budget: NonNullable<Turn['budget']>): void {
  turn.budget = budget;
}

export function clearNoParentReport(turn: Turn): void {
  delete turn.noParentReport;
}

export function setChatRefs(turn: Turn, refs: NonNullable<Turn['chatRefs']>): void {
  turn.chatRefs = refs;
}

export function setMemory(turn: Turn, memory: NonNullable<Turn['memory']>): void {
  turn.memory = memory;
}

export function deleteMemory(turn: Turn): void {
  delete turn.memory;
}

/** Absent unless the engine conversation already has this memory. */
export function publishMemoryReused(memory: NonNullable<Turn['memory']>, reused: boolean): void {
  if (reused) memory.reused = true;
  else delete memory.reused;
}

export function publishHandoff(turn: Turn, handoff: Turn['handoff']): void {
  if (handoff) turn.handoff = handoff;
  else delete turn.handoff;
}

export function publishEvidence(turn: Turn, evidence: Turn['evidence']): void {
  if (evidence) turn.evidence = evidence;
  else delete turn.evidence;
}

export function setAppActions(turn: Turn, records: NonNullable<Turn['appActions']>): void {
  turn.appActions = records;
}

// ---- Restart suggestion ----

export function setRestartAsk(turn: Turn, ask: NonNullable<Turn['restartAsk']>): void {
  turn.restartAsk = ask;
}

/** An empty or absent reason removes the earlier one. */
export function setRestartAskState(ask: NonNullable<Turn['restartAsk']>, state: NonNullable<Turn['restartAsk']>['state'], reason?: string): void {
  ask.state = state;
  if (reason) ask.stateReason = reason;
  else delete ask.stateReason;
}

export function markRestartAskAfterWork(ask: NonNullable<Turn['restartAsk']>): void {
  ask.afterWork = true;
}

// ---- Follow-ups ----

export function setSteers(turn: Turn, steers: Turn['steers']): void {
  turn.steers = steers;
}

export function deleteSteers(turn: Turn): void {
  delete turn.steers;
}

export function setSteerCut(steer: Steer, cut: NonNullable<Steer['cut']>): void {
  steer.cut = cut;
}

export function setSteerCancelled(steer: Steer): void {
  steer.cancelled = true;
}

// ---- Activity ----

export function activityList(turn: Turn): Activity[] {
  return turn.activity ??= [];
}

export function deleteActivity(turn: Turn): void {
  delete turn.activity;
}

export function pushActivity(list: Activity[], line: Activity): void {
  list.push(line);
}

export function replaceActivity(list: Activity[], index: number, line: Activity): void {
  list[index] = line;
}

export function removeActivity(list: Activity[], index: number): void {
  list.splice(index, 1);
}

export function countDroppedActivity(turn: Turn): void {
  turn.activityDropped = (turn.activityDropped ?? 0) + 1;
}

export function uncountDroppedActivity(turn: Turn): void {
  turn.activityDropped = Math.max(0, (turn.activityDropped ?? 1) - 1);
}

export function finishActivity(line: Activity, status: Activity['status'], detail?: string, detailI18n?: WireText): void {
  line.status = status;
  line.completedAt = new Date().toISOString();
  if (detail !== undefined) line.detail = detail;
  if (detailI18n) line.detailI18n = detailI18n;
}

/** A repeated line takes the new count and time. */
export function recountActivity(line: Activity, title: string, at: string, titleI18n?: WireText): void {
  line.title = title;
  if (titleI18n) line.titleI18n = titleI18n;
  line.completedAt = at;
}

/** An absent key removes the earlier one. */
export function retitleActivity(line: Activity, title: string, titleI18n?: WireText): void {
  line.title = title;
  if (titleI18n) line.titleI18n = titleI18n;
  else delete line.titleI18n;
}

export function setActivityDetailItems(line: Activity, items: NonNullable<Activity['detailItemsI18n']>): void {
  line.detailItemsI18n = items;
}

export function truncateActivity(line: Activity, detail: string): void {
  line.detail = detail;
  line.truncated = true;
}

// ---- Questions, subagents and result files ----

export function asyncQuestionList(turn: Turn): AsyncQuestions {
  return turn.asyncQuestions ??= [];
}

export function appendAsyncQuestion(list: AsyncQuestions, question: AsyncQuestions[number]): void {
  list.push(question);
}

export function nativeAgentList(turn: Turn): NativeAgents {
  return turn.nativeAgents ??= [];
}

export function replaceNativeAgent(list: NativeAgents, index: number, agent: NativeAgents[number]): void {
  list[index] = agent;
}

export function appendNativeAgent(list: NativeAgents, agent: NativeAgents[number]): void {
  list.push(agent);
}

export function resultFileList(turn: Turn): ResultFile[] {
  return turn.resultFiles ??= [];
}

export function markResultFileChanged(file: ResultFile): void {
  file.source = 'changed';
}

export function appendResultFile(list: ResultFile[], file: ResultFile): void {
  list.push(file);
}

export function replaceResultFile(list: ResultFile[], index: number, file: ResultFile): void {
  list[index] = file;
}

// ---- Approvals ----

export function appendApproval(turn: Turn, approval: Approval): void {
  (turn.approvals ??= []).push(approval);
}

export function setApprovalStatus(approval: Approval, status: Approval['status']): void {
  approval.status = status;
}

export function resolveApproval(approval: Approval, status: Approval['status']): void {
  approval.status = status;
  approval.resolvedAt = new Date().toISOString();
}

export function answerElicitation(approval: Approval, status: Approval['status'], action: NonNullable<Approval['action']>, content: Approval['content']): void {
  approval.status = status;
  approval.action = action;
  if (content) approval.content = content;
  approval.resolvedAt = new Date().toISOString();
}

export function setAnsweredBy(approval: Approval, by: string): void {
  approval.answeredBy = by;
}

export function setAnsweredDevice(approval: Approval, device: string): void {
  approval.answeredDevice = device;
}

export function setAnsweredFrom(approval: Approval, from: NonNullable<Approval['answeredFrom']>): void {
  approval.answeredFrom = from;
}

export function setAnsweredAi(approval: Approval, ai: NonNullable<Approval['answeredAi']>): void {
  approval.answeredAi = ai;
}

export function allowForSession(approval: Approval): void {
  approval.allowedFor = 'session';
}

export function setRaisedToFull(approval: Approval, raised: NonNullable<Approval['raisedToFull']>): void {
  approval.raisedToFull = raised;
}

export function setHandoffNext(approval: Approval, next: NonNullable<Approval['handoffNext']>): void {
  approval.handoffNext = next;
}

export function setApprovalAnswers(approval: Approval, answers: NonNullable<Approval['answers']>): void {
  approval.answers = answers;
}

export function setApprovalScope(approval: Approval, scope: NonNullable<Approval['scope']>): void {
  approval.scope = scope;
}

export function rememberMcpApproval(mcp: NonNullable<Approval['mcp']>): void {
  mcp.remember = true;
}

/** Keep the registered object and take the saved copy's fields. */
export function replaceApprovalFields(approval: Approval, saved: Approval): void {
  Object.assign(approval, saved);
}

export function restoreApprovalPlan(action: NonNullable<Approval['appAction']>, plan: AppActionPlanCard): void {
  action.plan = plan;
}

// ---- App action plan cards ----

export function markPlanStopRequested(plan: AppActionPlanCard): void {
  plan.stopRequested = true;
}

export function setPlanState(plan: AppActionPlanCard, state: AppActionPlanCard['state']): void {
  plan.state = state;
}

export function setPlanSummary(plan: AppActionPlanCard, summary: NonNullable<AppActionPlanCard['summary']>): void {
  plan.summary = summary;
}

export function setPlanStepStatus(row: PlanRow, status: PlanRow['status']): void {
  row.status = status;
}

export function setPlanStepResult(row: PlanRow, result: PlanRow['result']): void {
  row.result = result;
}

export function setPlanStepResultI18n(row: PlanRow, result: NonNullable<PlanRow['resultI18n']>): void {
  row.resultI18n = result;
}

// ---- Checkpoint slot ----

/** Keep an existing slot. */
export function checkpointSlot(turn: Turn, fresh: Checkpoint): Checkpoint {
  return turn.checkpoint ??= fresh;
}

export function markCheckpointMixed(slot: Checkpoint): void {
  slot.mixed = true;
}

export function concurrentList(slot: Checkpoint): NonNullable<Checkpoint['concurrent']> {
  return slot.concurrent ??= [];
}

export function appendConcurrent(list: NonNullable<Checkpoint['concurrent']>, hold: NonNullable<Checkpoint['concurrent']>[number]): void {
  list.push(hold);
}

export function markConcurrentOverflow(slot: Checkpoint): void {
  slot.concurrentOverflow = true;
}

export function setCheckpointRecord(slot: Checkpoint, stage: CheckpointStage, id: string): void {
  slot[stage] = id;
}

export function publishCheckpointGit(slot: Checkpoint, git: Checkpoint['git']): void {
  if (git) slot.git = git;
  else delete slot.git;
}

export function setCheckpointChanged(slot: Checkpoint, changed: NonNullable<Checkpoint['changed']>): void {
  slot.changed = changed;
}

export function clearCheckpointChanged(slot: Checkpoint): void {
  delete slot.changed;
}

export function clearCheckpointFiles(slot: Checkpoint): void {
  delete slot.files;
  delete slot.filesDropped;
  delete slot.filesPartial;
}

export function setCheckpointFiles(slot: Checkpoint, files: NonNullable<Checkpoint['files']>): void {
  slot.files = files;
}

export function setCheckpointFilesDropped(slot: Checkpoint, dropped: number): void {
  slot.filesDropped = dropped;
}

export function markCheckpointFilesPartial(slot: Checkpoint): void {
  slot.filesPartial = true;
}

export function markNoRestorableChanges(slot: Checkpoint): void {
  slot.noRestorableChanges = true;
}

export function setCheckpointMissing(slot: Checkpoint, stage: CheckpointStage, reason: string): void {
  slot[stage === 'before' ? 'beforeMissing' : 'afterMissing'] = reason;
}

export function publishCheckpointMissingI18n(slot: Checkpoint, stage: CheckpointStage, i18n: WireText | undefined): void {
  const key = stage === 'before' ? 'beforeMissingI18n' : 'afterMissingI18n';
  if (i18n) slot[key] = i18n;
  else delete slot[key];
}

export function setRestoreNotice(slot: Checkpoint, notice: NonNullable<Checkpoint['restoreNotice']>): void {
  slot.restoreNotice = notice;
}

export function markCheckpointBroad(slot: Checkpoint): void {
  slot.broad = true;
}

export function crossEditList(slot: Checkpoint): NonNullable<Checkpoint['crossEdits']> {
  return slot.crossEdits ??= [];
}

export function appendCrossEdit(list: NonNullable<Checkpoint['crossEdits']>, line: NonNullable<Checkpoint['crossEdits']>[number]): void {
  list.push(line);
}

export function deleteCrossEdits(slot: Checkpoint): void {
  delete slot.crossEdits;
}

export function clearFileUncertain(file: NonNullable<Checkpoint['files']>[number]): void {
  delete file.uncertain;
}

// ---- Browser record ----

export function browserRecord(turn: Turn): Browser {
  return turn.browser ??= { actions: 0, blocked: 0, captures: [] };
}

export function countBrowserAction(record: Browser): void {
  record.actions++;
}

export function countBlocked(record: Browser, count: number): void {
  record.blocked += count;
}

export function appendCapture(record: Browser, capture: Browser['captures'][number]): void {
  record.captures.push(capture);
}

export function stepList(record: Browser): NonNullable<Browser['steps']> {
  return record.steps ??= [];
}

export function appendStep(list: NonNullable<Browser['steps']>, step: NonNullable<Browser['steps']>[number]): void {
  list.push(step);
}

export function countDroppedStep(record: Browser): void {
  record.stepsDropped = (record.stepsDropped ?? 0) + 1;
}

export function countHandoff(record: Browser): void {
  record.handoffs = (record.handoffs ?? 0) + 1;
}

export function waitList(record: Browser): BrowserWaitRow[] {
  return record.waits ??= [];
}

export function appendWait(list: BrowserWaitRow[], wait: BrowserWaitRow): void {
  list.push(wait);
}

export function removeWait(list: BrowserWaitRow[], index: number): void {
  list.splice(index, 1);
}

export function setWaits(record: Browser, waits: BrowserWaitRow[]): void {
  record.waits = waits;
}

export function deleteWaits(record: Browser): void {
  delete record.waits;
}

export function closeWait(wait: BrowserWaitRow, state: BrowserWaitRow['state']): void {
  wait.state = state;
  wait.endedAt = new Date().toISOString();
}

export function setWaitAuto(wait: BrowserWaitRow, auto: NonNullable<BrowserWaitRow['auto']>): void {
  wait.auto = auto;
}

export function clearWaitAuto(wait: BrowserWaitRow): void {
  delete wait.auto;
}
