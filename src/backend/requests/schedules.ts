import { requestTitle } from '../request-source';
import type { RequestSource } from '../../shared/request-source';
import { SCHEDULE_ALL_BLOCKED, type AutoRunCause, type ScheduleStart } from '../../shared/schedules';
import type { StartChoice } from '../../shared/start-choice';
import { scheduleAllBlocked, scheduledTargetLimit, scheduleStartUnavailable } from '../schedule-credit-stop';
import type { EngineInfo, Turn } from '../../shared/contracts';
import { scheduleCreditEngine, scheduleSpendState } from '../process-decision-state';
import type { TurnExecution } from '../../shared/turn-execution';
import type { TaskEvent } from '../../shared/task-actions';
import type { AutoGapRow } from '../store-automation';
import type { TaskActionRequest } from '../../shared/requests/task-actions';
import { TASK_ACTION_DEFAULTS, type TaskActionSettings } from '../../shared/task-actions';
import { checkSettings } from '../automation/action-requests';
import { createObserver } from '../automation/observe';
import { createTaskActions, localDay } from '../automation/action-setup';
import { rearmScriptClocks } from '../automation/script-host';
// Schedules and GitHub event triggers.
// Use closure state, local functions and injected service dependencies.
import { WireError, wire, wireKo, wireLocal, wireOf, type WireText } from '../../shared/i18n/wire';
import { wireReason } from '../wire-reason';
import { storedInstructionLanguage, type EngineLanguage } from '../../shared/engine-text';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { taskFramesExchange } from '../automation/frame-exchange';
import { statSync } from 'node:fs';
import type { AppRequest, Attachment, AttentionEvent, AttentionItem, EngineAccount, EngineId, GithubStatus, Project, Schedule, ScheduleDoneReason, ScheduleEventInfo, ScheduleFinishResult, ScheduleGithubError, ScheduleGithubState, ScheduleListResult, ScheduleRun, ScheduleView, SentFrom, Session, Snapshot } from '../../shared/contracts';
import { redactProviderKeys } from '../provider-accounts';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { assertEngineOn, assertLocalModelsPublic } from '../engine-switch';
import { logLine } from '../app-log';
import { UNDECIDED_MAX_POLLS, UNDECIDED_POLL_MS } from '../schedule-limit-gate';
import type { ScheduleInput, ScheduleLocalLog, ScriptTrigger } from '../../shared/schedules';
import { createEffectGate, prepareEffect } from '../automation/effect-gate';
import { createLocalRunner, type LocalTask } from '../automation/runner';
import { LOCAL_TIMEOUT_DEFAULT, SCHEDULE_DONE_NOTE_MAX, SCHEDULE_ENDED_KEEP, SCHEDULE_MAX, checkRepeat, fillEditOmitted, checkScheduleInput, checkScheduleSaveInput, checkScheduleEngineChat, checkScheduleModel, pickScheduleStart, type ScheduleStartOptions, eventPromptText, nextOccurrence, pickRun, precheckPromptText, sameChatUsable, sameRepeat, sameTrigger, scheduleDoneReason, scheduleStopContext, runsReached, trimRuns, untilPassed } from '../schedules';
import { runPrecheck } from '../schedule-precheck';
import { POLL_BACKOFF_MS, POLL_EVERY_MS, matchEvents, mergeSeen, permission, pollRepo, type PermissionVerdict } from '../github-events';
import { githubPausedUntil, githubStatus, pauseGithub, rateLimitPause } from '../github';
import { restoreNoFolder } from '../no-folder';
import { withinPath } from '../path-compare';
import type { SessionStore } from '../store';
import type { BudgetRef } from '../../shared/request-budget';
import type { RequestExecution } from '../../shared/queued-request';
import type { AppRequestHandlers } from './types';
import { sentRemotely } from '../browser-target';
import { queueOf, recoveryOf } from '../live-copies';
import { MAINTENANCE_TEXT, RUNNING, firstLine, identifier, message } from './common';

/** Maximum age of repository verification before running a scheduled event. */
const REPO_CHECK_FRESH_MS = 5 * 60_000;
/** Recent runs included per schedule in schedule-list. */
const SCHEDULE_LIST_RUNS = 5;
export const AUTOMATION_LOG_PAGE = 50;

interface PrecheckVerdict {
  go: boolean;
  output?: { text: string; collectionNotice?: WireText; tail?: string };
  gen?: number;
}

/** Compose bilingual failure reasons from wire text. Append any untranslated precheck stderr tail to both versions. */
function composedReason(raw: string, i18n: WireText, tail?: string): { reason: string; reasonEn: string } {
  const base = wireReason(new WireError(i18n, raw));
  if (!tail) return base;
  const added = wire('wireWork.schedule.precheckTail', { tail });
  return { reason: `${base.reason} ${wireLocal(added, '', 'ko')}`, reasonEn: `${base.reasonEn} ${wireLocal(added, '', 'en')}` };
}

/** Take the first line of each localized reason and enforce length limits for wire arguments. */
function reasonArgs(reasons: { reason: string; reasonEn: string }, limit: number): { reason: string; reasonEn: string } {
  return { reason: firstLine(reasons.reason, limit), reasonEn: firstLine(reasons.reasonEn, limit) };
}

/** Pending judgment. merged counts earlier judgments folded in, and calmAt records a later unchanged result to report at dispatch without cancellation. */
interface JudgeWait { lines: WireText[]; ready: boolean; merged: number; calmAt?: string }

/** The service supplies arrow functions at construction. Access each dependency on demand using only the fields needed here. */
export interface ScheduleRequestDeps {
  /** Look up a session by ID in the service sessions map. */
  session(id: string): Session | undefined;
  /** Also remove eligible sessions used exclusively by schedules. */
  deleteSession: { forSchedule(scheduleId: string): Promise<void> };
  /** Check in-memory preparation, planning, execution and restart state. */
  occupied(id: string): boolean;
  startOptions: ScheduleStartOptions;
  /**
   * Check whether another device owns the session or it is busy running (including compaction or summaries), restarting or locked (lockReasonOf, e.g. missing folder).
   * Read preparation, last request and queue state directly from memory. Avoid this potentially disk-backed check on frequent paths such as snapshots.
   */
  chatGate(session: Session, paths?: ProjectChecks): { busy: boolean };
  /** Open a fresh budget for each user-created schedule run. Close or replace finished budgets, including stopped ones. Return blocked if work remains attached. */
  scheduleFreshBudget(session: Session): { ref?: BudgetRef; blocked?: 'halted' };
  /** Check for an open budget with attached work before accepting a run. Close idle budgets during the busy check. */
  scheduleFreshBusy(session: Session): boolean;
  /** Call only the required deps.store methods directly on the service store to preserve binding. */
  store: Pick<SessionStore, 'saveSchedule' | 'saveDraft' | 'saveScheduleClock' | 'removeSchedule' | 'directory' | 'automation' | 'actions'>;
  /** Forward local monitoring send requests. Accept a prior submission with the same request ID and text. */
  sendText(sessionId: string, requestId: string, text: string, source: RequestSource): Promise<void>;
  reportError(message: string, i18n?: WireText): void;
  attentionOut(message: { kind: 'attention'; event: AttentionEvent; os: boolean }): void;
  /** Read the OS notification setting. */
  osNotifications(): boolean;
  changed(): void;
  closing(): boolean;
  /** Check for overlapping administrative locks such as file undo or folder relocation immediately before running a precheck. */
  adminHeld(path: string): boolean;
  /** Whether server updates have put the app in maintenance mode. */
  maintenance(): boolean;
  /** Pending engine status check (engineRequests.pendingCheck). */
  pendingCheck(engine: EngineId): Promise<void> | undefined;
  /** Completion only for pending account checks (done from accountChecks.get). */
  accountCheck(id: string): { done: Promise<unknown> } | undefined;
  createSession(request: Extract<AppRequest, { kind: 'create-session' }>, extra: { id: string; title: string; scheduled: NonNullable<Session['scheduled']>; startChoice?: StartChoice }): Session;
  /** execution fixes the engine, model, effort and account at acceptance. */
  /** noParentReport suppresses parent reporting for runs continuing a session without notifyParent enabled. */
  /** Whether the chat is running a request whose engine takes text mid-run. A target set on the schedule itself must match it. */
  takesRun(session: Session, target?: RequestExecution): boolean;
  /** Hand a run to the request already running in the chat. */
  joinRun(session: Session, spec: Parameters<ScheduleRequestDeps['startTurn']>[1]): void;
  startTurn(session: Session, spec: { id: string; text: string; attachments: Attachment[]; sentFrom?: SentFrom; budget?: BudgetRef; execution?: RequestExecution; requestSource?: Turn['requestSource']; noParentReport?: true; parentReport?: true }): Promise<Snapshot>;
  /** Budget reference of the request that created or edited a schedule via an AI action, or undefined if absent. */
  callerBudget(caller: SentFrom | undefined): BudgetRef | undefined;
  /** Run budget decision. Skip blocked runs, attach to ref if supplied, otherwise open a new 'schedule' budget. */
  scheduleBudget(ref: BudgetRef): { ref?: BudgetRef; blocked?: 'halted' | 'ended' | 'replaced' };
  snapshot(): Snapshot;
  checkedProject(path: string): string;
  project(id: string): Project | undefined;
  accountById(id: string): Pick<EngineAccount, 'engine' | 'creditUse' | 'provider'> | undefined;
  /** Preserve all arguments including the third target argument. */
  assertEngineLogin(engine: EngineId, account?: string | null, subject?: '대화' | '대상'): void;
  /** Resolved engineEnabled settings filter only newly selected engines when saving schedules. */
  engineEnabled(): EngineEnabled;
  /** Backend startup time captured during service field initialization. Reuse it instead of sampling at construction. */
  bootAt: number;
  accountInfo(id: string): EngineInfo;
  /** Refresh limits for the engine and account without a model call. Wait up to 30 seconds and ignore read errors. */
  readLimits(engine: EngineId, account?: string): Promise<void>;
}

/** Local run accepted by the minute tick and persisted in schedule JSON. */
type DeferredRun = NonNullable<Schedule['deferred']>;
type ProjectChecks = Map<string, { value: string } | { error: unknown }>;
/** Retain the request ID, target and completed precheck result with the schedule for resubmission. */
type DeferredRetry = { run: ScheduleRun; precheck?: PrecheckVerdict };
type StoredSchedule = Schedule & { deferredBudget?: BudgetRef; deferredRetry?: DeferredRetry; localDispatch?: { id: string; cause: AutoRunCause } };

export function createScheduleRequests(deps: ScheduleRequestDeps) {
  // Recheck the actual destination's latest settings after waiting.
  function limitSpends(engine: EngineId, id?: string) {
    return scheduleSpendState(engine, id, Date.now());
  }

  /** Acquire the per-schedule starting lock synchronously before the first await. */
  const schedules = new Map<string, StoredSchedule>();
  const runTurnPositions = new WeakMap<ScheduleRun, number>();
  const scheduleStarting = new Set<string>();
  /** In-memory runs committed to existing sessions. Fail if deleted during precheck instead of recreating the same ID. Startup only reconciles starting runs. */
  const resumeRuns = new Set<string>();
  /** In-memory runs committed after target deletion. Unlink and fail these runs. Startup only reconciles starting runs. */
  const unlinkedRuns = new Set<string>();
  /** In-memory runs committed with same-session mode and no ID. Only these may write a newly created ID to chat, protecting subsequent link changes. */
  const newChatRuns = new Set<string>();
  /** Active schedule prechecks by run ID. Cancel and await all at shutdown. */
  const precheckRuns = new Map<string, { controller: AbortController; done: Promise<unknown>; projectPath: string }>();
  let scheduleTimer: NodeJS.Timeout | undefined;
  /** Track next poll, consecutive failures and previous successful poll per repository, plus in-memory last check per schedule. */
  const githubSlots = new Map<string, { nextAt: number; failures: number }>();
  const githubCheckedAt = new Map<string, string>();
  const githubLastOk = new Map<string, number>();
  /** In-memory verification timestamp per schedule and repository. Confirm the repository still matches before running events. */
  const githubRepoChecked = new Map<string, { repo: string; at: number }>();
  let githubRound: Promise<void> | undefined;
  const githubAbort = new AbortController();
  let scheduleBootTick: number | undefined;
  let schedulePrevTick: number | undefined;

  /**
   * useLocalChanged lets the runtime scope local run history notifications to 'schedules', refreshing only lists and history.
   * Default to global changed until connected. Other changes such as saves and deletions still call deps.changed().
   */
  let localChanged: () => void = () => deps.changed();
  /** Runner for local command tasks and scripts. */
  const recordEffect = createEffectGate(deps.store.automation.appendEffect);
  const observer = createObserver();
  const taskActions = createTaskActions({
    actions: deps.store.actions,
    appendEffect: row => deps.store.automation.appendEffect(row),
    setEffectResult: (id, result, label) => deps.store.automation.updateEffectResult(id, result, label),
    tables: deps.store.automation,
    sendText: (sessionId, requestId, text, source) => deps.sendText(sessionId, requestId, text, { ...source, senderTitle: schedules.get(source.id)?.name }),
    createImported: (id, definition) => importTask(id, definition),
    bootAt: deps.bootAt,
    directory: deps.store.directory,
    schedule: id => schedules.get(id),
    schedules: () => [...schedules.values()],
    judge: (id, evidence, eventId) => launchJudge(id, evidence, eventId),
    calm: id => {
      const at = new Date().toISOString();
      const waiting = judgeWaiting.get(id);
      for (const entry of waiting?.values() ?? []) entry.calmAt ??= at;
      // Also mark evidence for judgments already converted into runs awaiting acceptance.
      for (const evidence of judgeEvidence.values()) if (waiting?.has(evidence.eventId)) evidence.calmAt ??= at;
    },
    finished: id => finishScript(id),
    notify: (id, notice) => noticeAction(id, notice),
    record: recordEffect,
    recordRun: (id, cause, startedAt, result, trace): void => { runner.recordScript(id, cause, startedAt, result, trace); },
    runsSaved: (id): void => { runner.savedElsewhere(id); },
    releaseIdle: (id): void => { runner.releaseIdle(id); },
    closing: () => deps.closing(),
    changed: () => localChanged(),
    reportError: error => { const text = wire('wireWork.schedule.localRecordFailed', wireReason(error)); deps.reportError(wireKo(text), text); },
  });
  // Apply the observer's path lock check immediately before reserving action or test slots so relocation can block startup.
  taskActions.runner.useBlocked(cwd => deps.maintenance() || deps.adminHeld(cwd));
  const runner = createLocalRunner({
    observe: async (task, signal, cause) => {
      if (task.kind === 'local') return observer.observe(task, signal);
      const id = task.id;
      const manual = cause === 'manual';
      if (signal.aborted) return;
      if (manual ? taskActions.runner.held(id) || taskActions.runner.acting(id) : taskActions.runner.busy(id)) return;
      if (!taskActions.runner.has(id)) return;
      const inserted = deps.store.actions.insertEvent({ id: randomUUID(), scheduleId: id, at: new Date().toISOString(), state: 'pending', attempts: 0, cause });
      if (inserted || manual) taskActions.runner.wake(id, manual);
    },
    release: taskFramesExchange.release,
    held: id => taskActions.runner.held(id),
    acting: id => taskActions.runner.acting(id),
    recordEffect,
    task: id => localTask(schedules.get(id)),
    tasks: () => [...schedules.values()].flatMap(item => localTask(item) ?? []),
    tables: deps.store.automation,
    blocked: cwd => deps.maintenance() || deps.adminHeld(cwd),
    closing: () => deps.closing(),
    changed: () => localChanged(),
    restoreFolder: cwd => restoreNoFolder(deps.store.directory, cwd),
    reportError: error => { const text = wire('wireWork.schedule.localRecordFailed', wireReason(error)); deps.reportError(wireKo(text), text); },
  });

  /** Notify users of action results requiring human input or retry outcomes. */
  function noticeAction(id: string, notice: WireText): void {
    const item = schedules.get(id);
    if (!item) return;
    try {
      deps.attentionOut({ kind: 'attention', os: deps.osNotifications(), event: { sessionId: '', kind: 'schedule', scheduleId: id, title: item.name, body: wireKo(notice), bodyI18n: notice } });
    } catch (error) { deps.reportError(`확인할 일 알림을 보내지 못했어. ${message(error)}`, wire('wireWork.notice.attentionNotSent', { reason: message(error) })); }
  }

  /** Completion states that prevent wakeups. Exclude once because it records done before execution. */
  function wakeBlocked(item: Schedule): boolean {
    return Boolean(item.done) && scheduleDoneReason(item) !== 'once';
  }

  /** A script's done result indicates the stop condition was met. */
  function finishScript(id: string): void {
    const item = schedules.get(id);
    // Set the reason to condition even for consumed once runs so pending judgments cannot wake the session at acceptance or startup.
    if (!item?.script || wakeBlocked(item)) return;
    saveSchedule(endedSchedule(item, 'condition', new Date().toISOString()));
    // Persist canceled judgments to prevent startup recovery from restoring them after reactivation.
    dropJudges(id);
    localChanged();
  }

  /** Cancel and persist all pending judgments to prevent startup recovery. The final acceptance check skips runs already near submission. */
  function dropJudges(id: string): void {
    deps.store.actions.voidJudges(id);
    judgeWaiting.delete(id);
  }

  /** Match run evidence and action generation by event ID just before acceptance. */
  const judgeEvidence = new Map<string, { eventId: string; lines: WireText[]; epoch: number; closedAt: string; merged: number; calmAt?: string }>();
  /** Keep unaccepted judgments per task and event independently of merged history rows. */
  const judgeWaiting = new Map<string, Map<string, JudgeWait>>();
  /** Track the date and generation for tasks at the daily limit. Skip minute-tick storage reads while unchanged. */
  const judgeLimited = new Map<string, string>();

  function launchJudge(id: string, evidence: WireText[], eventId: string): void {
    if (!schedules.get(id)?.script || deps.store.actions.aiAccepted(eventId)) return;
    const waiting = judgeWaiting.get(id) ?? new Map<string, JudgeWait>();
    // Merge earlier pending judgments into the latest one and persist cancellations to avoid waking sessions with stale state.
    let merged = 0;
    for (const [queuedId, queued] of waiting) if (queuedId !== eventId) { merged += 1 + queued.merged; waiting.delete(queuedId); }
    if (merged) deps.store.actions.voidJudges(id, eventId);
    waiting.set(eventId, { lines: evidence, ready: true, merged });
    judgeWaiting.set(id, waiting);
    resumeJudge(id, false, eventId);
    // Refresh schedule list indicators when waiting on a session or daily limit. Dispatched runs notify via history.
    if (hasReadyJudge(id)) localChanged();
  }

  /** Check limits and events first. Inspect session state only at dispatch. */
  function resumeJudge(id: string, retarget: boolean, justFinished?: string, paths?: ProjectChecks): void {
    const waiting = judgeWaiting.get(id);
    const item = schedules.get(id);
    if (!waiting || !item?.script || (item.paused && !justFinished) || wakeBlocked(item) || deps.closing() || deps.maintenance()) return;
    if (retarget) for (const entry of waiting.values()) entry.ready = true;
    // Skip storage reads on the minute timer when no judgments need resubmission.
    if (scheduleStarting.has(id) || !hasReadyJudge(id) || scheduleRunning(item, paths)) return;
    // Retry reads only after the date changes or settings advance the generation for a capped task.
    // Read the date once to keep lookup and recording on the same day across midnight.
    const day = localDay();
    const limitKey = `${day} ${taskActions.runner.epoch(id)}`;
    if (!justFinished && judgeLimited.get(id) === limitKey) return;
    const candidates: string[] = [];
    for (const [eventId, entry] of waiting) {
      if (!entry.ready || (item.paused && eventId !== justFinished)) continue;
      candidates.push(eventId);
    }
    const gate = deps.store.actions.judgeGate(id, day, candidates);
    if (gate.missing) { judgeWaiting.delete(id); return; }
    if (gate.limited !== undefined) {
      judgeLimited.set(id, limitKey);
      if (justFinished) noticeAction(id, wire('wireWork.taskRun.aiLimit', { max: gate.limited }));
      return;
    }
    for (let i = 0; i < gate.discarded; i++) waiting.delete(candidates[i]);
    if (gate.error) throw gate.error;
    if (gate.ready) {
      const { eventId, closedAt } = gate.ready;
      const entry = waiting.get(eventId)!;
      const at = new Date().toISOString();
      const run: ScheduleRun = { id: randomUUID(), due: at, at, trigger: 'event', phase: 'starting', sessionId: runSessionId(item), turnId: randomUUID(), taskEventId: eventId };
      judgeEvidence.set(run.id, { eventId, lines: entry.lines, epoch: taskActions.runner.epoch(id), closedAt, merged: entry.merged, ...(entry.calmAt ? { calmAt: entry.calmAt } : {}) });
      entry.ready = false;
      try { commitScheduleRun(item, [], run, 'keep'); }
      catch (error) {
        if (!scheduleStarting.has(id)) { judgeEvidence.delete(run.id); entry.ready = true; }
        throw error;
      }
      return;
    }
    if (!waiting.size) judgeWaiting.delete(id);
  }

  /** Report merged count, subsequent unchanged status and event age at actual dispatch. Omit ages under 5 minutes. */
  function judgeStaleLines(judge: { closedAt: string; merged: number; calmAt?: string }): WireText[] {
    const lines: WireText[] = [];
    const minutes = Math.floor((Date.now() - Date.parse(judge.closedAt)) / 60_000);
    if (minutes >= 60) lines.push(wire('wireWork.taskRun.judgeAgeHours', { hours: Math.floor(minutes / 60) }));
    else if (minutes >= 5) lines.push(wire('wireWork.taskRun.judgeAgeMinutes', { minutes }));
    if (judge.merged) lines.push(wire('wireWork.taskRun.judgeMerged', { count: judge.merged }));
    if (judge.calmAt) lines.push(wire('wireWork.taskRun.judgeCalm'));
    return lines;
  }

  function hasReadyJudge(id: string): boolean {
    for (const entry of judgeWaiting.get(id)?.values() ?? []) if (entry.ready) return true;
    return false;
  }

  /** Event-triggered scripts also use run history status. The runner skips periodic ticks for them. */
  function localTask(item: Schedule | undefined): LocalTask | undefined {
    if ((!item?.local && !item?.script) || item.repeat.kind === 'github') return undefined;
    return { kind: item.script ? 'script' : 'local', script: item.script, id: item.id, command: item.local?.command ?? '', timeoutSeconds: item.local?.timeoutSeconds ?? LOCAL_TIMEOUT_DEFAULT, cwd: item.projectPath,
      seconds: item.repeat.kind === 'every' ? item.repeat.seconds : undefined, enabled: !item.paused && !item.done,
      ...(item.local && !item.paused && scheduleDoneReason(item) === 'once' ? { consumed: true as const } : {}) };
  }

  // Schedules and recurrence

  /** Check other work in the session, including preparation, a running last request and pending or waiting items. Allow held and unknown outcomes here. Strict checks lock unknown outcomes. */
  function sessionOccupied(session: Session): boolean {
    if (deps.occupied(session.id) || recoveryOf(session)) return true;
    const last = session.turns.at(-1);
    if (last && RUNNING.has(last.status)) return true;
    return (queueOf(session) ?? []).some(item => item.state === 'pending' || item.state === 'waiting');
  }

  /** A deferred run of an automatic schedule picks its account again, so it follows the current account switching setting. */
  function deferredLaunch(schedule: StoredSchedule): ScheduleRun | undefined {
    const run = schedule.deferredRetry?.run;
    if (!run?.start || schedule.account !== 'auto') return run;
    const { start: _stored, ...rest } = run;
    return rest;
  }

  /** Check in-memory occupancy first and reuse folder checks only within the same tick. */
  function scheduleRunning(schedule: StoredSchedule, paths?: ProjectChecks, retryTarget?: string): boolean {
    if (scheduleStarting.has(schedule.id)) return true;
    // An earlier run of this schedule keeps the next one waiting, on its own turn or inside another request.
    if (scheduleRunActive(schedule, true)) return true;
    const last = !retryTarget && !schedule.script && schedule.lastSessionId ? deps.session(schedule.lastSessionId) : undefined;
    const targetId = retryTarget ?? sameTargetId(schedule.chat);
    const chat = targetId ? deps.session(targetId) : undefined;
    if (chat && joins(chat, schedule, () => deferredLaunch(schedule)?.start ?? pickScheduleStart(schedule, chat, Date.now(), deps.engineEnabled(), deps.startOptions))) return false;
    if ((last && sessionOccupied(last)) || (chat && sessionOccupied(chat))) return true;
    const lastGate = last ? deps.chatGate(last, paths) : undefined;
    if (lastGate?.busy) return true;
    if (!chat) return false;
    const gate = lastGate && last?.id === chat.id ? lastGate : deps.chatGate(chat, paths);
    return chatUsable(chat) && (gate.busy || (!(retryTarget && schedule.deferredBudget) && deps.scheduleFreshBusy(chat)));
  }

  function executionOf(start: ScheduleStart): RequestExecution {
    return { engine: start.engine, model: start.model, effort: start.effort, account: start.account };
  }

  /** Whether the schedule names its own engine, model and account. Otherwise a run in an existing chat uses whatever that chat runs. */
  function ownTarget(schedule: Pick<Schedule, 'script' | 'engineAny'>): boolean {
    return Boolean(schedule.script || schedule.engineAny?.tier);
  }

  /** What the request this run would join runs on. Absent when the run starts a request of its own. */
  function runningStart(scheduleId: string, run: ScheduleRun): ScheduleStart | undefined {
    const schedule = schedules.get(scheduleId);
    const chat = run.sessionId ? deps.session(run.sessionId) : undefined;
    if (!schedule || !chat || ownTarget(schedule) || !joins(chat, schedule, () => undefined)) return undefined;
    const execution = chat.turns.find(turn => RUNNING.has(turn.status))?.execution;
    return execution && { engine: execution.engine, model: execution.model, ...(execution.effort ? { effort: execution.effort } : {}), ...(execution.account ? { account: execution.account.id } : {}) };
  }

  /** Whether other work running in the chat can take this run now instead of making it wait. */
  function joins(chat: Session, schedule: Pick<Schedule, 'script' | 'engineAny'>, pick: () => ScheduleStart | undefined): boolean {
    if (!chatUsable(chat)) return false;
    if (!ownTarget(schedule)) return deps.takesRun(chat);
    const start = pick();
    return start !== undefined && !start.choice?.allBlocked && deps.takesRun(chat, executionOf(start));
  }

  /** The turn a run started, or the running turn it was handed to. */
  function turnOfRun(session: Session, turnId: string | undefined): number {
    return turnId === undefined ? -1 : session.turns.findIndex(turn => turn.id === turnId || turn.steers?.some(steer => steer.id === turnId));
  }

  /** Display only executing turns, but include folder waits when checking duplicate submissions. */
  function scheduleRunActive(item: Pick<Schedule, 'runs'>, includeQueued = false): boolean {
    const run = item.runs.find(entry => entry.phase === 'started' || entry.phase === 'starting');
    const session = run?.sessionId ? deps.session(run.sessionId) : undefined;
    if (!run || !session) return false;
    const queued = queueOf(session)?.find(entry => entry.id === run.turnId);
    // A stopped run waits for a person, so it no longer keeps the next one back.
    if (queued) return includeQueued && queued.state !== 'held';
    const cached = runTurnPositions.get(run) ?? session.turns.length - 1;
    const known = session.turns[cached];
    if (known && (known.id === run.turnId || known.steers?.some(steer => steer.id === run.turnId))) return RUNNING.has(known.status);
    const index = turnOfRun(session, run.turnId);
    if (index < 0) return false;
    runTurnPositions.set(run, index);
    return RUNNING.has(session.turns[index].status);
  }

  /** Check whether the session can continue, including child sessions. */
  function chatUsable(session: Session | undefined): session is Session {
    return sameChatUsable(session);
  }

  /** Pin an existing same-session ID or allocate a new ID. commitScheduleRun fails deleted targets without creating a session. */
  function runSessionId(schedule: Schedule): string {
    const chat = schedule.chat;
    return chat?.kind === 'same' && chat.sessionId && deps.session(chat.sessionId) ? chat.sessionId : randomUUID();
  }

  /** Unlinked schedules disable automatic runs, event monitoring and manual runs. */
  function chatNone(schedule: Pick<Schedule, 'chat'>): boolean {
    return schedule.chat?.kind === 'none';
  }

  /**
   * When a designated session is deleted, set chat to none and clear nextAt.
   * Script tasks use chat only for judgments. Switch to a new session and retain nextAt.
   */
  function unlinkedSchedule(item: Schedule): Schedule {
    const updatedAt = new Date().toISOString();
    if (item.script) {
      const { notifyParent: _np, ...rest } = item;
      return { ...rest, chat: { kind: 'new' }, updatedAt };
    }
    const { nextAt: _n, ...rest } = item;
    return { ...rest, chat: { kind: 'none' }, updatedAt };
  }

  /** Failure reason for deleted targets. Script tasks use different text because their UI has no session picker. */
  function deletedChatError(scheduleId: string): WireError {
    return new WireError(wire(schedules.get(scheduleId)?.script ? 'wireWork.schedule.scriptChatDeleted' : 'wireGithub.schedule.chatDeletedUnlinked'));
  }

  /** If the committed session was deleted, unlink only if the latest link still points to it. Preserve user changes. */
  function unlinkDeleted(scheduleId: string, sessionId: string): void {
    const latest = schedules.get(scheduleId);
    if (latest?.chat?.kind !== 'same' || latest.chat.sessionId !== sessionId) return;
    saveSchedule(unlinkedSchedule(latest));
    deps.changed();
  }

  /** Record the stop condition generation at run start only for schedules with stop.when text. */
  function stopFields(item: Schedule): { stopGen?: number } {
    return item.stop?.when ? { stopGen: item.stopGen ?? 0 } : {};
  }

  function scheduleViews(): ScheduleView[] {
    return [...schedules.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(({ github, precheck, local, script, deferredBudget: _budget, deferredRetry: _retry, localDispatch: _dispatch, ...item }) => {
        if (script) {
          // Check memory for running observations, actions, tests and judge AI calls.
          const state = taskActions.runner.engine.state(item.id);
          const busy = state.running || scheduleRunActive(item);
          const judgeWait = hasReadyJudge(item.id)
            ? judgeLimited.get(item.id) === `${localDay()} ${taskActions.runner.epoch(item.id)}` ? 'limit' as const : 'chat' as const
            : undefined;
          const observed = runner.state(item.id);
          const actionRev = taskActions.actionRev(item.id);
          return { ...item, running: busy, script: { set: true as const, ...(script.on ? { on: script.on.source } : {}), ...(judgeWait ? { judgeWait } : {}), ...(state.waiting ? { waiting: true as const } : {}), ...(actionRev ? { actionRev } : {}) },
            localState: observed && busy ? { ...observed, running: true } : observed };
        }
        // Omit raw local commands too. Read summaries from runner memory.
        if (local) {
          const localState = runner.state(item.id);
          return { ...item, running: false, local: { set: true as const, timeoutSeconds: local.timeoutSeconds ?? LOCAL_TIMEOUT_DEFAULT }, ...(localState ? { localState } : {}) };
        }
        // Snapshots expose only precheck presence and output attachment settings, omitting raw commands.
        const checkView = precheck ? { precheck: { set: true as const, ...(precheck.attachOutput ? { attachOutput: true as const } : {}) } } : {};
        // Omit seen from UI data and add the in-memory last check time.
        if (!github) return { ...item, ...checkView, running: scheduleRunActive(item) };
        const { seen: _seen, ...shown } = github;
        const checkedAt = githubCheckedAt.get(item.id);
        return { ...item, ...checkView, running: scheduleRunActive(item), github: { ...shown, ...(checkedAt ? { checkedAt } : {}) } };
      });
  }

  /** One attention item per schedule with unread failures. Exclude skips. */
  function scheduleAttention(): AttentionItem[] {
    const items: AttentionItem[] = [];
    for (const item of schedules.values()) {
      const seen = item.seenFailSeq ?? 0;
      if ((item.failSeq ?? 0) <= seen) continue;
      const failed = item.runs.filter(run => (run.failSeq ?? 0) > seen);
      const latest = failed.reduce<ScheduleRun | undefined>((best, run) => !best || (run.failSeq ?? 0) > (best.failSeq ?? 0) ? run : best, undefined);
      // Compose wire text only for the latest selected failure if the record contains it.
      const detailText = firstLine(latest?.error, 200);
      const remedyTarget = latest?.start?.remedies?.[0] ?? latest?.start;
      const allBlocked = latest?.errorI18n?.args?.code === SCHEDULE_ALL_BLOCKED;
      const detailI18n = allBlocked && latest?.errorI18n ? { ...latest.errorI18n, args: { ...latest.errorI18n.args,
        ...(remedyTarget ? { engine: remedyTarget.engine, account: remedyTarget.account ?? '' } : {}) } }
        : !detailText ? wire('wireWork.schedule.runFailed')
        : latest?.error && latest.errorI18n ? wire('wireWork.schedule.failureDetail', reasonArgs(composedReason(latest.error, latest.errorI18n, latest.errorTail), 200)) : undefined;
      items.push({ key: `schedule:${item.id}`, kind: 'schedule', sessionId: '', sessionTitle: item.name, scheduleId: item.id,
        detail: detailText || '예약을 실행하지 못했어.', ...(detailI18n ? { detailI18n } : {}), at: latest?.at ?? item.updatedAt, count: Math.max(1, failed.length) });
    }
    return items;
  }

  /** Supply settings only for script command changes. Commit with the schedule, then stop running scripts before updating the runner, clearing cached settings too. */
  function saveSchedule(next: StoredSchedule, settings?: TaskActionSettings): void {
    if (settings) deps.store.automation.acceptSchedule(next, { settings });
    else deps.store.saveSchedule(next);
    schedules.set(next.id, next);
    if (settings) taskActions.runner.engine.stop(next.id);
    // Propagate local task creation, edits, pauses and resumes to the runner. Ignore other tasks.
    runner.sync(next.id);
    // Synchronize wakeup indexes and linked commands too.
    taskActions.sync(next.id);
  }

  /**
   * On completion, clear nextAt and record done, reason and time. Leave active runs alone.
   * Advance the event monitoring generation to invalidate outstanding polls and unstarted events.
   */
  function endedSchedule(item: StoredSchedule, reason: ScheduleDoneReason, stamp: string, extra: Pick<Schedule, 'doneNote' | 'doneRun'> = {}): Schedule {
    const { nextAt: _n, deferred, deferredBudget, deferredRetry, ...rest } = item;
    const manual = deferred?.trigger === 'manual' ? { deferred, deferredBudget, deferredRetry } : {};
    return { ...rest, ...manual, done: true, doneReason: reason, doneAt: stamp, updatedAt: stamp, ...extra, ...(item.github ? { github: { ...item.github, gen: item.github.gen + 1 } } : {}) };
  }

  /**
   * Check the end time and start limit. Save done with until or count if newly reached. Return true even if already complete.
   * A true result prevents new runs and pending events. Save and notify only on state changes.
   */
  function stopReached(scheduleId: string, now: number): boolean {
    const item = schedules.get(scheduleId);
    const reason = !item ? undefined : untilPassed(item, now) ? 'until' as const : runsReached(item) ? 'count' as const : undefined;
    if (!item || !reason) return false;
    if (!item.done) {
      saveSchedule(endedSchedule(item, reason, new Date(now).toISOString()));
      deps.changed();
    }
    return true;
  }

  /** A run is queued (held included), or its chat still works or waits to continue. Limit stops and credit checks need the schedule. */
  function runPending(item: Pick<Schedule, 'runs'>): boolean {
    return item.runs.some(run => {
      const session = run.sessionId ? deps.session(run.sessionId) : undefined;
      return session !== undefined && (sessionOccupied(session) || Boolean(queueOf(session)?.some(entry => entry.id === run.turnId)));
    });
  }

  /** Only schedules that have not ended take one of the SCHEDULE_MAX places. */
  function isFull(): boolean {
    let open = 0;
    for (const item of schedules.values()) if (!item.done) open += 1;
    return open >= SCHEDULE_MAX;
  }

  /** Reject a new or reopened schedule when every place is taken. */
  function assertRoom(): void {
    if (isFull()) throw new WireError(wire('wireGithub.schedule.limit', { max: SCHEDULE_MAX }), `끝나지 않은 예약은 ${SCHEDULE_MAX}개까지 둘 수 있어. 안 쓰는 예약을 지워 줘.`);
  }

  /** A completed schedule can still owe work, for example a one-time schedule records done before its only run. */
  function owesWork(item: StoredSchedule): boolean {
    if (item.deferred || item.localDispatch || scheduleStarting.has(item.id) || runPending(item) || judgeWaiting.has(item.id)) return true;
    if (item.local || item.script) {
      if (runner.state(item.id)?.running) return true;
    }
    return Boolean(item.script) && (taskActions.runner.busy(item.id) || deps.store.actions.openEvent(item.id) !== undefined);
  }

  /** Delete the schedule with its timers, records and task folder. Chats it created stay. */
  function removeSchedule(id: string): void {
    deps.store.removeSchedule(id);
    schedules.delete(id);
    judgeWaiting.delete(id);
    judgeLimited.delete(id);
    githubCheckedAt.delete(id);
    githubRepoChecked.delete(id);
    runner.remove(id);
    // Remove the wakeup index entry and stop the linked command.
    taskActions.sync(id);
    // Delete the task folder after scripts and pending UI saves finish.
    const acting = taskActions.runner.acting(id);
    taskActions.runner.remove(id);
    void Promise.resolve(acting).finally(() =>
      rm(join(deps.store.directory, 'automation', id), { recursive: true, force: true, maxRetries: 3 })
    ).catch(() => undefined);
    try { deps.store.actions.removeSchedule(id); }
    catch (error) { const text = wire('wireWork.schedule.localRecordFailed', wireReason(error)); deps.reportError(wireKo(text), text); }
  }

  /** Keep the SCHEDULE_ENDED_KEEP most recently completed schedules. Older ones that owe work or that another task waits for also stay. */
  function pruneEnded(): void {
    const done = [...schedules.values()].filter(item => item.done);
    if (done.length <= SCHEDULE_ENDED_KEEP) return;
    const awaited = new Set([...schedules.values()].map(item => item.script?.on?.source === 'task' ? item.script.on.scheduleId : undefined));
    // Older one-shot records have no doneAt, so their last run stands in for it.
    const endedAt = (item: StoredSchedule): string => item.doneAt ?? item.runs[0]?.at ?? item.updatedAt;
    // Check for owed work only past the kept ones: it reads storage and this runs every tick.
    const old = done.filter(item => !awaited.has(item.id))
      .sort((a, b) => endedAt(b).localeCompare(endedAt(a)) || a.id.localeCompare(b.id))
      .slice(SCHEDULE_ENDED_KEEP).filter(item => !owesWork(item));
    for (const item of old) removeSchedule(item.id);
    if (old.length) deps.changed();
  }

  /** Reconcile 'starting' records at startup without resending. */
  function recoverSchedules(): void {
    for (const item of [...schedules.values()]) {
      for (const run of item.runs.filter(entry => entry.phase === 'starting')) {
        // If interrupted during precheck, report unknown command effects without running it again.
        try { const stopped = run.checking ? wire('wireWork.schedule.precheckAppStopped') : wire('wireWork.schedule.appStoppedBeforeStart'); reconcileScheduleRun(item.id, run.id, run.checking ? wireKo(stopped) : '시작하는 중에 앱이 꺼져 실행하지 않았어.', stopped); }
        catch (error) { deps.reportError(`예약 기록을 정리하지 못했어. ${message(error)}`, wire('wireWork.notice.scheduleCleanFailed', wireReason(error))); }
      }
    }
    // Restore unaccepted judgments from stored events because run rows may be merged or truncated.
    for (const item of schedules.values()) {
      if (!item.script || wakeBlocked(item)) continue;
      try {
        const restored = deps.store.actions.recoverJudge(item.id, scheduleDoneReason(item) === 'once');
        if (!restored) continue;
        const { eventId, note, merged, calmAt } = restored;
        const lines = [wire('wireWork.taskRun.judgeTask', { name: item.name })];
        if (item.script.url) lines.push(wire('wireWork.taskRun.judgeStartUrl', { url: item.script.url }));
        if (note) lines.push(wire('wireWork.taskRun.judgeNote', { note }));
        judgeWaiting.set(item.id, new Map([[eventId, { lines, ready: true, merged, ...(calmAt ? { calmAt } : {}) }]]));
        resumeJudge(item.id, false);
      }
      catch (error) { const text = wire('wireWork.notice.scheduleCleanFailed', wireReason(error)); deps.reportError(wireKo(text), text); }
    }
  }

  /**
   * Reconcile 'starting' as started when the session contains the matching request or queue item.
   * Otherwise the engine never accepted it. Mark failed, increment failSeq and raise an attention item.
   */
  function reconcileScheduleRun(scheduleId: string, runId: string, failure?: string, failureI18n?: WireText): void {
    const current = schedules.get(scheduleId);
    const run = current?.runs.find(entry => entry.id === runId);
    if (!current || !run || run.phase !== 'starting') return;
    const session = run.sessionId ? deps.session(run.sessionId) : undefined;
    const acceptedAt = session !== undefined && run.turnId !== undefined
      ? ((queueOf(session) ?? []).find(item => item.id === run.turnId) ?? session.turns[turnOfRun(session, run.turnId)])?.createdAt : undefined;
    const accepted = acceptedAt !== undefined;
    // Count daily judge AI usage once per accepted event using the acceptance date. Exclude skips and failures before acceptance.
    // Throw on transaction failure to leave the run unreconciled for next startup instead of marking it started.
    if (accepted && run.taskEventId) {
      deps.store.actions.aiAccept(scheduleId, run.taskEventId, localDay(new Date(acceptedAt)));
      const waiting = judgeWaiting.get(scheduleId);
      if (waiting?.delete(run.taskEventId) && !waiting.size) judgeWaiting.delete(scheduleId);
    }
    const next: Schedule = { ...current, runs: current.runs.map(entry => ({ ...entry })) };
    const line = next.runs.find(entry => entry.id === runId)!;
    delete line.checking;
    if (accepted) {
      line.phase = 'started';
      // Increment starts once in the same save as starting → started. Exclude skips and failures before acceptance.
      // Exclude manual runs of completed schedules to preserve the final count. Resume resets it to zero.
      if (!current.done) next.startedRuns = (current.startedRuns ?? 0) + 1;
    } else {
      const failSeq = (next.failSeq ?? 0) + 1;
      next.failSeq = failSeq;
      line.phase = 'failed';
      line.failSeq = failSeq;
      line.error = (failure ?? '시작하지 못했어.').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
      const errorI18n = failureI18n ?? (failure === undefined ? wire('wireWork.schedule.notStarted') : undefined);
      if (errorI18n) line.errorI18n = errorI18n; else delete line.errorI18n;
      delete line.errorTail;
      if (!session) delete line.sessionId;
    }
    // Complete the schedule in the same save when the count limit is reached. Let active runs finish.
    const limit = next.stop?.maxRuns;
    saveSchedule(accepted && !next.done && limit !== undefined && next.startedRuns! >= limit ? endedSchedule(next, 'count', new Date().toISOString()) : next);
    if (!accepted) {
      // If session creation succeeded but acceptance failed, offer the scheduled prompt as a draft for resending. Preserve history even if drafting fails.
      // Skip preexisting sessions to avoid overwriting user drafts.
      if (session && session.turns.length === 0 && !(Date.parse(session.createdAt) < Date.parse(run.at))) {
        try { deps.store.saveDraft(session.id, run.event ? `${next.prompt}\n\n${eventPromptText(run.event)}` : next.prompt, 0); } catch { /* Drafts are optional. */ }
      }
      try {
        const raw = line.error ?? '';
        const reasons = line.errorI18n ? composedReason(raw, line.errorI18n) : { reason: raw, reasonEn: raw };
        deps.attentionOut({ kind: 'attention', os: deps.osNotifications(), event: { sessionId: '', kind: 'schedule', scheduleId, title: next.name,
          body: `예약을 실행하지 못했어 · ${firstLine(line.error, 120)}`, bodyI18n: wire('wireWork.schedule.runFailedNotice', reasonArgs(reasons, 120)) } });
      } catch (error) { deps.reportError(`확인할 일 알림을 보내지 못했어. ${message(error)}`, wire('wireWork.notice.attentionNotSent', { reason: message(error) })); }
    }
    deps.changed();
  }

  /** Chain unref'ed timeouts one second past each minute boundary without blocking shutdown. */
  function armScheduleTimer(): void {
    if (deps.closing()) return;
    scheduleTimer = setTimeout(() => { try { scheduleTick(); } finally { armScheduleTimer(); } }, 60_000 - (Date.now() % 60_000) + 1000);
    scheduleTimer.unref();
  }

  /** Process due schedules and save the last check time. During maintenance leave nextAt unchanged until the next check. */
  function scheduleTick(): void {
    if (deps.closing()) return;
    const now = Date.now();
    if (!deps.maintenance()) {
      const paths: ProjectChecks = new Map();
      for (const id of judgeWaiting.keys()) {
        try { resumeJudge(id, false, undefined, paths); }
        catch (error) { const text = wire('wireWork.notice.scheduleCleanFailed', wireReason(error)); deps.reportError(wireKo(text), text); }
      }
      for (const item of [...schedules.values()]) {
        if (item.local || item.script) {
          if (item.repeat.kind !== 'every' && item.repeat.kind !== 'github' && !item.script?.on) {
            try { processTaskDue(item, now); }
            catch (error) { deps.reportError(wireKo(wire('wireWork.schedule.localRecordFailed', wireReason(error)))); }
          }
          continue;
        }
        // Complete expired schedules before processing runs or pending events. Skip catch-up.
        let stopped = false;
        try { stopped = stopReached(item.id, now); }
        catch (error) { deps.reportError(wireKo(wire('wireWork.schedule.endFailed', { name: item.name, ...wireReason(error) })), wire('wireWork.schedule.endFailed', { name: item.name, ...wireReason(error) })); }
        try {
          let current = schedules.get(item.id)!;
          if (current.deferred && !chatNone(current)
            && (current.deferred.trigger === 'manual' || (!stopped && !current.paused && !current.done))
            && !scheduleRunning(current, paths, current.deferredRetry?.run.sessionId)) {
            const { deferred, deferredBudget, deferredRetry, ...rest } = current;
            const consumedOnce = deferred.trigger !== 'manual' && current.repeat.kind === 'once' && !current.nextAt;
            const launch = deferredLaunch(current) ?? startingRun(rest, deferred, now);
            commitScheduleRun(rest, [], launch, consumedOnce ? { done: true } : 'keep', undefined, deferredBudget, deferredRetry);
            current = schedules.get(item.id)!;
          }
          if (stopped || current.paused || current.done || chatNone(current)) continue;
          if (current.repeat.kind === 'github') {
            if (!current.github?.pending.length || current.deferred) continue;
            try { launchPendingEvent(current, now, paths); }
            catch (error) { deps.reportError(`"${current.name}" 예약의 이벤트를 처리하지 못했습니다. ${message(error)}`); }
          } else if (current.nextAt && Date.parse(current.nextAt) <= now) processScheduleDue(current, now, paths);
        }
        catch (error) { deps.reportError(`"${item.name}" 예약을 처리하지 못했습니다. ${message(error)}`); }
      }
      try { pruneEnded(); }
      catch (error) { const text = wire('wireWork.notice.scheduleCleanFailed', wireReason(error)); deps.reportError(wireKo(text), text); }
    }
    if (!deps.maintenance() && !githubRound) {
      const round = githubPollRound(now).catch(error => deps.reportError(`GitHub 이벤트 조회를 처리하지 못했습니다. ${message(error)}`)).finally(() => { if (githubRound === round) githubRound = undefined; });
      githubRound = round;
    }
    schedulePrevTick = now;
    try { deps.store.saveScheduleClock(new Date(now).toISOString()); }
    catch (error) { deps.reportError(`예약 확인 시각을 저장하지 못했습니다. ${message(error)}`); }
  }

  /** Select timed runs as for AI, but record acceptance in the command slot or event queue. */
  function processTaskDue(item: StoredSchedule, now: number): void {
    if (item.paused) return;
    if (item.localDispatch) {
      const dispatch = item.localDispatch;
      runner.runScheduled(item.id, dispatch.cause, () => {
        const current = schedules.get(item.id);
        if (!current?.local || current.paused || current.localDispatch?.id !== dispatch.id) return undefined;
        const { localDispatch: _claimed, ...next } = current;
        const effect = prepareEffect({ actor: { kind: 'task', scheduleId: current.id, runId: dispatch.id },
          action: 'local-command', target: current.id, args: { timeoutSeconds: current.local.timeoutSeconds ?? LOCAL_TIMEOUT_DEFAULT },
          result: 'unknown', effectKey: dispatch.id });
        deps.store.automation.acceptSchedule(next, { effect });
        schedules.set(next.id, next);
        return effect.id;
      });
      return;
    }
    if (item.done || !item.nextAt || Date.parse(item.nextAt) > now) return;
    const from = Date.parse(item.nextAt);
    const picked = pickRun({ repeat: item.repeat, nextAt: from, now, prevTickAt: schedulePrevTick, bootAt: deps.bootAt, lastTickAt: scheduleBootTick });
    const at = new Date(now).toISOString();
    const cause = picked.run?.trigger === 'catch-up' ? 'resume' : 'time';
    const busy = Boolean(item.script && (taskActions.runner.busy(item.id) || deps.store.actions.openEvent(item.id)));
    const ready = !item.script || (!busy && taskActions.runner.has(item.id));
    if (picked.run && item.repeat.kind === 'once' && !ready) return;
    const event: TaskEvent | undefined = picked.run && item.script && ready
      ? { id: randomUUID(), scheduleId: item.id, at, state: 'pending', attempts: 0, cause, scheduled: true }
      : undefined;
    // Separate past gaps from current busy runs because their reasons differ.
    const busyDue = picked.run && busy ? new Date(picked.run.due).toISOString() : undefined;
    const missed = picked.skipped.reduce((total, skip) => total + (skip.count ?? 1), 0) + (picked.run && !ready && !busy ? 1 : 0);
    const gaps: AutoGapRow[] = [];
    if (missed || (cause === 'resume' && !busyDue)) gaps.push({ id: randomUUID(), scheduleId: item.id, fromAt: item.nextAt, toAt: busyDue ?? at, missed, cause: from < deps.bootAt ? 'app-off' : 'stall', recordedAt: at });
    if (busyDue) gaps.push({ id: randomUUID(), scheduleId: item.id, fromAt: busyDue, toAt: at, missed: 1, cause: 'busy', recordedAt: at });
    const first = nextOccurrence(item.repeat, now);
    const { nextAt: _elapsed, ...rest } = item;
    const next: StoredSchedule = { ...rest, updatedAt: at,
      ...(first !== undefined ? { nextAt: new Date(first).toISOString() } : { done: true, doneReason: 'once', doneAt: at }),
      ...(picked.run && item.local ? { localDispatch: { id: randomUUID(), cause } } : {}) };
    deps.store.automation.acceptSchedule(next, { event, gaps });
    schedules.set(next.id, next);
    // Advancing alone leaves the runner specification unchanged. Sync only on completion to avoid rescanning timers for every task in the minute.
    if (next.done) runner.sync(next.id);
    if (gaps.length) runner.gapSaved(next.id);
    if (event) taskActions.runner.wake(next.id);
    if (next.localDispatch) processTaskDue(next, now);
    localChanged();
  }

  /** Select one candidate, record other occurrences as skipped and advance nextAt to the first future occurrence. */
  function processScheduleDue(item: StoredSchedule, now: number, paths: ProjectChecks): void {
    const picked = pickRun({ repeat: item.repeat, nextAt: Date.parse(item.nextAt!), now, prevTickAt: schedulePrevTick, bootAt: deps.bootAt, lastTickAt: scheduleBootTick });
    const at = new Date(now).toISOString();
    const trigger = picked.run?.trigger ?? 'time';
    const lines: ScheduleRun[] = picked.skipped.map(skip => ({ id: randomUUID(), due: new Date(skip.due).toISOString(), at, trigger, phase: 'skipped' as const,
      skip: skip.reason, ...(skip.count !== undefined ? { count: skip.count } : {}) }));
    const processed = picked.run ? picked.run.due : Date.parse(item.nextAt!);
    const following = item.repeat.kind === 'once' && picked.run ? undefined : nextOccurrence(item.repeat, Math.max(now, processed));
    const candidate = picked.run && { due: new Date(picked.run.due).toISOString(), at, trigger: picked.run.trigger };
    if (candidate && (item.deferred || scheduleRunning(item, paths))) {
      const { nextAt: _old, ...rest } = item;
      deferRun(rest, candidate, lines, following === undefined ? (item.deferred?.trigger === 'manual' ? { done: true } : 'keep') : { nextAt: new Date(following).toISOString() });
      return;
    }
    const move = following === undefined ? { done: true as const } : { nextAt: new Date(following).toISOString() };
    commitScheduleRun(item, lines, candidate && startingRun(item, candidate, now), move);
  }

  function startingRun(item: Schedule, candidate: DeferredRun, now: number): ScheduleRun {
    return { ...candidate, id: randomUUID(), at: new Date(now).toISOString(), phase: 'starting', sessionId: runSessionId(item), turnId: randomUUID(),
      ...(item.precheck && candidate.trigger !== 'manual' ? { checking: true as const } : {}), ...stopFields(item) };
  }

  function deferRun(item: StoredSchedule, deferred: DeferredRun, lines: ScheduleRun[], move: { nextAt: string } | { done: true } | 'keep', budget?: BudgetRef): void {
    const { deferred: previous, deferredBudget: _budget, deferredRetry: retry, ...rest } = item;
    if (previous?.trigger === 'manual') {
      lines.push({ ...deferred, id: randomUUID(), phase: 'skipped', skip: 'previous-running' });
      commitScheduleRun(item, lines, undefined, move);
      return;
    }
    if (previous) lines.push({ ...previous, at: deferred.at, id: retry?.run.id ?? randomUUID(), phase: 'skipped', skip: 'previous-running' });
    commitScheduleRun({ ...rest, deferred, ...(budget ? { deferredBudget: budget } : {}) }, lines, undefined, move);
  }

  /**
   * Commit history and nextAt in one row transaction before creating a session. Acquire the acceptance lock synchronously before the first await.
   * lines are oldest first. Prepend new entries to history.
   */
  function commitScheduleRun(item: StoredSchedule, lines: ScheduleRun[], launch: ScheduleRun | undefined, move: { nextAt: string } | { done: true } | 'keep', github?: ScheduleGithubState, budget?: BudgetRef, retry?: DeferredRetry): void {
    // If a designated target (same + sessionId) is missing, skip precheck, fail via launchSchedule and unlink via unlinkedSchedule in the same save without creating a session.
    const deletedTarget = !retry && launch !== undefined && item.chat?.kind === 'same' && item.chat.sessionId !== undefined && !deps.session(item.chat.sessionId);
    const started = launch && deletedTarget ? withoutChecking(launch) : launch;
    if (started && !deletedTarget && !started.start) started.start = pickStart(item, started);
    const blockedStart = started?.start?.choice?.allBlocked && (started.trigger !== 'manual' || started.manualAI || budget);
    const fresh = started ? [...lines, started] : lines;
    const base = deletedTarget ? unlinkedSchedule(item) : item;
    const { nextAt: _old, ...rest } = base;
    // For same-session mode without an ID, write chat only after launchSchedule creates the session. Earlier failures would otherwise look like deleted targets on the next run.
    const stamp = new Date().toISOString();
    const timing = deletedTarget ? (base.nextAt ? { nextAt: base.nextAt } : {})
      : move === 'keep' ? (item.nextAt ? { nextAt: item.nextAt } : {}) : 'done' in move ? { done: true as const, doneAt: stamp } : { nextAt: move.nextAt };
    const next: Schedule = { ...rest, ...timing,
      runs: trimRuns([...fresh.reverse(), ...item.runs]), updatedAt: stamp, ...(started?.start && !blockedStart ? { lastSessionId: started.sessionId } : {}), ...(github ? { github } : {}) };
    if (started) scheduleStarting.add(item.id);
    if (started && deletedTarget) unlinkedRuns.add(started.id);
    else if (started && (retry || deps.session(started.sessionId!))) resumeRuns.add(started.id);
    else if (started && item.chat?.kind === 'same' && item.chat.sessionId === undefined) newChatRuns.add(started.id);
    try { saveSchedule(next); }
    catch (error) {
      if (started) {
        scheduleStarting.delete(item.id);
        resumeRuns.delete(started.id);
        unlinkedRuns.delete(started.id);
        newChatRuns.delete(started.id);
      }
      throw error;
    }
    try { deps.changed(); }
    catch (error) { if (started) void launchStarted(item.id, started, budget, retry?.precheck); throw error; }
    if (started) void launchStarted(item.id, started, budget, retry?.precheck);
  }

  /** Clear judge evidence after every launchSchedule return, including early exits. */
  function launchStarted(scheduleId: string, run: ScheduleRun, budget?: BudgetRef, precheck?: PrecheckVerdict): Promise<void> {
    return launchSchedule(scheduleId, run, budget, precheck).finally(() => { judgeEvidence.delete(run.id); });
  }

  /** Remove the checking marker from the run. Skip precheck commands for deleted targets. */
  function withoutChecking(run: ScheduleRun): ScheduleRun {
    const { checking: _c, ...plain } = run;
    return plain;
  }

  /**
   * Recheck expiration just before acceptance. If expired, mark the row skipped as 'changed', release the lock and return true.
   * Allow explicit manual runs.
   */
  function skipIfUntil(scheduleId: string, run: ScheduleRun): boolean {
    if (run.trigger === 'manual' || !stopReached(scheduleId, Date.now())) return false;
    updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; line.phase = 'skipped'; line.skip = 'changed'; delete line.sessionId; delete line.turnId; });
    scheduleStarting.delete(scheduleId);
    resumeRuns.delete(run.id);
    newChatRuns.delete(run.id);
    return true;
  }

  function pickStart(item: Schedule, run: ScheduleRun): ScheduleStart | undefined {
    const linked = run.sessionId ? deps.session(run.sessionId) : undefined;
    return pickScheduleStart(item, linked, Date.now(), deps.engineEnabled(), deps.startOptions);
  }

  /** Create a session and start its first request. Reconcile the outcome and release the lock on completion. */
  async function launchSchedule(scheduleId: string, run: ScheduleRun, callerBudget?: BudgetRef, precheck?: PrecheckVerdict): Promise<void> {
    const repeat = schedules.get(scheduleId)?.repeat;
    let failure: string | undefined;
    let failureI18n: WireText | undefined;
    // User-triggered manual runs bypass limits as with expiration. Check limits for AI manual runs (callerBudget present) and automatic runs.
    const humanPress = run.trigger === 'manual' && !run.manualAI && !callerBudget;
    try {
      if (unlinkedRuns.has(run.id)) throw deletedChatError(scheduleId);
      // A run going into a request already running uses whatever that request runs, so the limits and readiness of the chat's own choice do not matter.
      const running = runningStart(scheduleId, run);
      const given = running ?? run.start;
      if (!given) throw new WireError(scheduleStartUnavailable());
      let start: ScheduleStart = given;
      if (!humanPress && start.choice?.allBlocked) {
        stopRunForLimit(scheduleId, run.id, scheduleAllBlocked(start), { start, retryEvent: run });
        scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id);
        return;
      }
      if (run.checking) {
        // Run prechecks before creating sessions. Continue below only when execution should proceed.
        let verdict: PrecheckVerdict;
        try { verdict = await runSchedulePrecheck(scheduleId, run); }
        catch (error) {
          deps.reportError(`예약 사전 검사를 처리하지 못했습니다. ${message(error)}`);
          verdict = { go: false };
        }
        if (!verdict.go) { scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id); return; }
        precheck = verdict;
      }
      let item = schedules.get(scheduleId);
      if (!item) throw new WireError(wire('wireGithub.schedule.deleted'), '예약이 지워졌어.');
      // For Codex accounts that may spend credits at the limit, refresh limits before sending (no model call, 30 seconds maximum). Changes to normal usage eligibility synchronously queue a readiness check awaited below.
      if (!running && !humanPress && scheduleCreditEngine(start.engine)) {
        await deps.readLimits(start.engine, start.account);
        item = schedules.get(scheduleId);
        if (!item) throw new WireError(wire('wireGithub.schedule.deleted'), '예약이 지워졌어.');
      }
      // Recheck status after pending engine or account checks to avoid consuming startup catch-up runs on transient errors.
      // Recheck only the previously committed target.
      let undecidedPolls = 0;
      for (;;) {
        const checkAccount = start.account;
        const checking = deps.pendingCheck(start.engine);
        const accountCheck = checkAccount ? deps.accountCheck(checkAccount) : undefined;
        if (!checking && !accountCheck) {
          // With Codex credits disabled and status checking, wait for known limits before deciding to send. One-shot timers need no cleanup and stop at shutdown.
          if (humanPress || deps.closing() || limitSpends(start.engine, start.account) !== 'undecided' || undecidedPolls++ >= UNDECIDED_MAX_POLLS) break;
          await new Promise<void>(resolve => { setTimeout(resolve, UNDECIDED_POLL_MS); });
          item = schedules.get(scheduleId);
          if (!item) throw new WireError(wire('wireGithub.schedule.deleted'), '예약이 지워졌어.');
          continue;
        }
        await (checking ?? accountCheck!.done);
        item = schedules.get(scheduleId);
        if (!item) throw new WireError(wire('wireGithub.schedule.deleted'), '예약이 지워졌어.');
      }
      // Reject new submissions if the end time passed while waiting.
      if (skipIfUntil(scheduleId, run)) return;
      // Discard stale events if the schedule paused or conditions changed during engine checks.
      if (run.event && run.gen !== undefined && ((item.paused === true && run.trigger === 'event') || item.github?.gen !== run.gen)) throw new WireError(wire('wireGithub.schedule.eventChanged'), '예약을 멈추거나 조건을 바꿔서 이 이벤트 실행을 시작하지 않았어.');
      if (run.event) {
        // Resolve the folder's base repository again just before launch and require an event match. Resolve local remotes every time and cache gh repo view for 5 minutes.
        const found = await githubStatus(item.projectPath).catch(() => undefined);
        const now = found?.status.kind === 'connected' ? `${found.status.host}/${found.status.baseRepo}` : undefined;
        if (now !== run.event.repo) throw new WireError(wire('wireGithub.schedule.eventRepoChanged'), '이 예약 폴더의 GitHub 저장소를 확인하지 못했거나 바뀌어서 옛 이벤트로 시작하지 않았어.');
        item = schedules.get(scheduleId);
        if (!item) throw new WireError(wire('wireGithub.schedule.deleted'), '예약이 지워졌어.');
        if (run.gen !== undefined && item.github?.gen !== run.gen) throw new WireError(wire('wireGithub.schedule.eventChanged'), '예약을 멈추거나 조건을 바꿔서 이 이벤트 실행을 시작하지 않았어.');
      }
      if (deps.closing()) throw new WireError(wire('wireWork.schedule.closing'), '앱을 닫는 중이라 시작하지 않았어.');
      if (deps.maintenance()) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
      // Recheck just before session creation to discard precheck results if the schedule changed while awaiting engine or account checks.
      if (precheck?.gen !== undefined) {
        const latest = schedules.get(scheduleId);
        if (!latest || latest.paused || wakeBlocked(latest) || (latest.precheckGen ?? 0) !== precheck.gen) {
          if (latest) updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; line.phase = 'skipped'; line.skip = 'changed'; delete line.sessionId; delete line.turnId; });
          scheduleStarting.delete(scheduleId);
          resumeRuns.delete(run.id);
          newChatRuns.delete(run.id);
          return;
        }
      }
      // Recheck immediately before acceptance after waits such as repository verification.
      if (skipIfUntil(scheduleId, run)) return;
      // Reject judge runs if the action generation changed due to removal or pause, or the daily cap was reached during engine checks. No awaits before startTurn.
      let judgeNote: string | undefined;
      if (run.taskEventId) {
        const judge = judgeEvidence.get(run.id);
        // Read the event and cap before sampling the local day, then recheck usage and acceptance.
        const event = deps.store.actions.inspectJudge(scheduleId, run.taskEventId);
        const day = localDay();
        const { limited, accepted } = deps.store.actions.launchJudge(scheduleId, run.taskEventId, day, event.cap);
        judgeNote = event.note;
        // Return the judgment to waiting instead of recording failure if the target session became busy during engine checks.
        const receiver = deps.session(run.sessionId!);
        const gate = receiver ? deps.chatGate(receiver) : undefined;
        // For unavailable sessions, let acceptance checks below record the reason without waiting.
        const occupied = receiver !== undefined && gate !== undefined && chatUsable(receiver) && !joins(receiver, item, () => start) && (sessionOccupied(receiver) || gate.busy || deps.scheduleFreshBusy(receiver));
        if (occupied || judge?.eventId !== run.taskEventId || !item.script || wakeBlocked(item) || !event.cap || limited !== undefined || accepted
          || !judgeWaiting.get(scheduleId)?.has(run.taskEventId) || !event.matches
          || taskActions.runner.epoch(scheduleId) !== judge.epoch) {
          updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; line.phase = 'skipped'; line.skip = occupied ? 'previous-running' : 'changed'; delete line.sessionId; delete line.turnId; });
          scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id); unlinkedRuns.delete(run.id);
          const waiting = judgeWaiting.get(scheduleId);
          const entry = waiting?.get(run.taskEventId);
          // Discard evidence from obsolete action generations so the next tick cannot send it under a new generation.
          if (accepted || !event.valid || (judge && taskActions.runner.epoch(scheduleId) !== judge.epoch)) waiting?.delete(run.taskEventId);
          else if (entry) entry.ready = true;
          if (waiting && !waiting.size) judgeWaiting.delete(scheduleId);
          if (limited !== undefined) {
            judgeLimited.set(scheduleId, `${day} ${taskActions.runner.epoch(scheduleId)}`);
            noticeAction(scheduleId, wire('wireWork.taskRun.aiLimit', { max: limited }));
          }
          return;
        }
      }
      // Automatic and user-triggered manual runs open fresh schedule budgets regardless of who created the schedule.
      // Only AI manual runs inherit the caller's open budget and count as one delegation. Report stopped or user-ended budgets via a failure row and attention item without starting.
      // Continue only in the committed run.sessionId regardless of later chat changes. Fail the run if unavailable without creating another session.
      const target = deps.session(run.sessionId!);
      // If the committed session disappeared during precheck, never recreate its ID. Storage rejects writes and submissions for deleted IDs.
      // Record failure and set the link to none only if it still points to the deleted session. Preserve intervening user changes.
      if (!target && resumeRuns.has(run.id)) {
        unlinkDeleted(scheduleId, run.sessionId!);
        throw deletedChatError(scheduleId);
      }
      const gate = target ? deps.chatGate(target) : undefined;
      if (target && gate && !chatUsable(target)) throw new WireError(wire(item.script ? 'wireWork.schedule.scriptChatUnusable' : 'wireGithub.schedule.chatUnusable'));
      if (!run.taskEventId && run.trigger !== 'manual' && repeat && !sameRepeat(repeat, item.repeat)) {
        updateScheduleRun(scheduleId, run.id, line => { delete line.sessionId; delete line.turnId; line.phase = 'skipped'; line.skip = 'changed'; });
        scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id);
        return;
      }
      const joined = target !== undefined && joins(target, item, () => start);
      const follows = joined && !ownTarget(item);
      // The request it would have joined ended meanwhile, so the run starts on its own choice.
      if (running && !joined && run.start) start = run.start;
      if (!run.taskEventId && target && !joined && (gate?.busy || sessionOccupied(target) || (!callerBudget && deps.scheduleFreshBusy(target)))) {
        const { due, at, trigger, requestId, remoteRun, manualAI } = run;
        const deferred = { due, at, trigger, ...(requestId !== undefined ? { requestId } : {}), ...(remoteRun ? { remoteRun } : {}), ...(manualAI ? { manualAI } : {}) };
        // Preserve any queue slot claimed by a newer automatic run or manual request during checks.
        if (item.deferred && (item.deferred.trigger === 'manual' || trigger !== 'manual')) {
          updateScheduleRun(scheduleId, run.id, line => {
            delete line.checking; delete line.sessionId; delete line.turnId;
            line.phase = 'skipped'; line.skip = 'previous-running';
          });
          scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id);
          return;
        }
        const lines = item.deferred
          ? [{ ...item.deferred, id: randomUUID(), phase: 'skipped' as const, skip: 'previous-running' as const }]
          : [];
        const next = { ...item, deferred, deferredBudget: callerBudget, deferredRetry: { run: withoutChecking(run), precheck },
          runs: trimRuns([...lines, ...item.runs.filter(line => line.id !== run.id)]) };
        // Keep a deferred one-shot run until actual turn acceptance even if the timer consumed it.
        // Not held to SCHEDULE_MAX, which would drop a due run. The count can pass it until the run starts.
        if (trigger !== 'manual' && scheduleDoneReason(next) === 'once') delete next.done;
        saveSchedule(next);
        deps.changed();
        scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id);
        return;
      }
      // Verify login against the committed target even when continuing a session.
      if (target && !joined) deps.assertEngineLogin(start.engine, start.account);
      // Check only the committed target if limits change during queries or waits. Stop before creating a session or charging the budget.
      if (!humanPress && !joined) {
        const limited = scheduledTargetLimit(start, Date.now(), deps.startOptions.accounts);
        if (limited || limitSpends(start.engine, start.account) === 'spends') {
          stopRunForLimit(scheduleId, run.id, limited ? scheduleAllBlocked(limited) : wire('wireWork.schedule.limitStopped'), { start: limited, retryEvent: run });
          scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); newChatRuns.delete(run.id); unlinkedRuns.delete(run.id);
          return;
        }
      }
      const budgetRef = callerBudget;
      let budgeted: { ref?: BudgetRef; blocked?: 'halted' | 'ended' | 'replaced' } = budgetRef ? deps.scheduleBudget(budgetRef) : {};
      if (budgeted.blocked) throw new WireError(wire(budgeted.blocked === 'ended' ? 'budget.schedule.ended' : budgeted.blocked === 'replaced' ? 'budget.schedule.replaced' : 'budget.schedule.halted'));
      const session = target ?? deps.createSession({ kind: 'create-session', projectPath: item.projectPath, engine: start.engine, model: start.model,
        ...(start.effort ? { effort: start.effort } : {}), ...(start.account ? { account: start.account } : {}), ...(item.projectId ? { projectId: item.projectId } : {}),
        ...(item.isolation ? { isolation: item.isolation } : {}) },
      { id: run.sessionId!, title: item.name, startChoice: humanPress && start.choice?.allBlocked ? undefined : start.choice, scheduled: { scheduleId: item.id, runId: run.id, name: item.name } });
      // In same-session mode without an ID, write the ID to chat only after creation and only if the link stayed unchanged.
      if (!target && newChatRuns.has(run.id)) {
        const linked = schedules.get(scheduleId);
        if (linked?.chat?.kind === 'same' && linked.chat.sessionId === undefined) saveSchedule({ ...linked, chat: { kind: 'same', sessionId: session.id }, updatedAt: new Date().toISOString() });
      }
      // For automatic and user-triggered runs without request budgets, pass startTurn a fresh schedule budget even if the session has an open one.
      // A run handed to a running request counts toward that request's budget.
      if (!budgetRef && !joined) {
        budgeted = deps.scheduleFreshBudget(session);
        if (budgeted.blocked) throw new WireError(wire('budget.schedule.halted'));
      }
      // Preserve session.scheduled on continuation. Look up stop text by request ID in schedule history.
      const execution = executionOf(start);
      const language = storedInstructionLanguage(session.instructionLanguage);
      const judge = judgeEvidence.get(run.id);
      const judged = judge && [...judge.lines, ...judgeStaleLines(judge), wire('wireWork.taskRun.judgeRepair', { id: scheduleId, eventId: judge.eventId })].map(line => wireLocal(line, '', language)).join('\n');
      const checkText = precheck?.output && precheckPromptText(precheck.output.text, language, precheck.output.collectionNotice, precheck.output.tail);
      const spec: Parameters<ScheduleRequestDeps['startTurn']>[1] = { id: run.turnId!, text: `${item.prompt}${run.event ? `\n\n${eventPromptText(run.event)}` : ''}${checkText ? `\n\n${checkText}` : ''}${judged ? `\n\n${judged}` : ''}`, attachments: [],
        requestSource: { message: { kind: 'schedule', id: scheduleId, senderTitle: item.name, title: requestTitle(judgeNote || item.name) } },
        // Scheduled requests originate on this computer. Mark them as having no user submission page.
        // Set remoteRun for manual runs from connected windows, web or phone to prevent the local browser panel opening automatically.
        sentFrom: { via: 'local', scheduled: true, ...(run.remoteRun ? { remoteRun: true as const } : {}) }, ...(budgeted.ref ? { budget: budgeted.ref } : {}), ...(follows ? {} : { execution }),
        // Suppress parent reporting for continued sessions unless notifyParent is enabled. Omit this flag for new sessions.
        // Record account changes above the turn for continued sessions. New sessions already show the account in the header.
        ...(target && !follows && start.choice && !(humanPress && start.choice.allBlocked) ? { startChoice: start.choice } : {}),
        ...(target && item.notifyParent !== true ? { noParentReport: true as const } : {}),
        // Treat runs with parent reporting enabled as parent-delegated requests even in child sessions.
        ...(target && item.notifyParent === true ? { parentReport: true as const } : {}) };
      if (joined) deps.joinRun(session, spec); else await deps.startTurn(session, spec);
    } catch (error) { failure = message(error); failureI18n = wireOf(error); }
    try { reconcileScheduleRun(scheduleId, run.id, failure, failureI18n); }
    catch (error) { deps.reportError(`예약 기록을 정리하지 못했어. ${message(error)}`, wire('wireWork.notice.scheduleCleanFailed', wireReason(error))); }
    finally { scheduleStarting.delete(scheduleId); resumeRuns.delete(run.id); unlinkedRuns.delete(run.id); newChatRuns.delete(run.id); }
  }

  /**
   * Precheck timed runs after reserving a slot and committing the run (starting, checking), before session creation.
   * With go false, the run is already skipped or failed. Skip session creation. Keep raw commands out of history and errors.
   */
  async function runSchedulePrecheck(scheduleId: string, run: ScheduleRun): Promise<PrecheckVerdict> {
    const held = schedules.get(scheduleId);
    if (!held) return { go: false };
    const check = held.precheck;
    const gen = held.precheckGen ?? 0;
    if (!check) { updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; }); return { go: true }; }
    // Even isolated runs use the original folder for prechecks because the session does not exist yet.
    // Restore the neutral directory for folderless sessions before checking, even if deleting the original session removed it.
    try { await restoreNoFolder(deps.store.directory, held.projectPath); } catch { /* The existence check below handles creation failures. */ }
    let folder = false;
    try { folder = statSync(held.projectPath).isDirectory(); } catch { folder = false; }
    if (deps.closing()) return { go: false };
    // Skip the command and record previous-running for overlapping administrative locks such as file undo or project relocation.
    if (folder && deps.adminHeld(held.projectPath)) {
      updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; line.phase = 'skipped'; line.skip = 'previous-running'; delete line.sessionId; delete line.turnId; });
      return { go: false };
    }
    let outcome: Awaited<ReturnType<typeof runPrecheck>> = { kind: 'fail' as const, fail: 'no-folder' as const, stderr: '' };
    if (folder) {
      const controller = new AbortController();
      const running = runPrecheck(check.command, held.projectPath, check.attachOutput === true, controller.signal);
      precheckRuns.set(run.id, { controller, done: running, projectPath: held.projectPath });
      try { outcome = await running; } finally { precheckRuns.delete(run.id); }
    }
    // Check once immediately after precheck whether the committed session was deleted and unlink it at once.
    // This prevents stale links across early returns for cancellation, pause, completion or precheck changes.
    const targetGone = resumeRuns.has(run.id) && !deps.session(run.sessionId!);
    if (targetGone) unlinkDeleted(scheduleId, run.sessionId!);
    // On shutdown cancellation, leave the run starting and checking for reconciliation at next startup without rerunning.
    if (outcome.kind === 'aborted') return { go: false };
    // Discard stale results if the schedule disappeared, paused or changed precheck, folder or isolation during checks.
    const now = schedules.get(scheduleId);
    if (!now || now.paused || wakeBlocked(now) || (now.precheckGen ?? 0) !== gen) {
      if (now) updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; line.phase = 'skipped'; line.skip = 'changed'; delete line.sessionId; delete line.turnId; });
      return { go: false };
    }
    // If the designated session disappeared during precheck, handle deletion as failure and unlink instead of recording no-work or failure from the check.
    // Return go so launchSchedule fails without recreating the same ID.
    // targetGone already unlinked it. Avoid a second unlink even if expiration, shutdown or maintenance ends the run first.
    if (targetGone) return { go: true, gen };
    if (outcome.kind === 'run') {
      updateScheduleRun(scheduleId, run.id, (line) => { delete line.checking; });
      if (!check.attachOutput) return { go: true, gen };
      const head = redactProviderKeys(outcome.stdout);
      const text = outcome.stdoutTail === undefined ? head.trim() : head.trimStart();
      const tail = outcome.stdoutTail === undefined ? undefined : redactProviderKeys(outcome.stdoutTail).trimEnd() || undefined;
      const collectionNotice = outcome.stdoutOmittedBytes
        ? wire('wireWork.schedule.precheckCollectionLimit', { kib: outcome.stdoutLimitBytes / 1024, bytes: outcome.stdoutOmittedBytes }) : undefined;
      return { go: true, gen, ...(text || tail || collectionNotice ? { output: { text, collectionNotice, tail } } : {}) };
    }
    if (outcome.kind === 'empty') {
      updateScheduleRun(scheduleId, run.id, (line, next, index) => {
        delete line.checking; delete line.sessionId; delete line.turnId;
        const before = next.runs[index + 1];
        if (before && before.phase === 'skipped' && before.skip === 'precheck-empty') {
          before.count = (before.count ?? 1) + 1; before.due = line.due; before.at = line.at;
          next.runs.splice(index, 1);
        } else { line.phase = 'skipped'; line.skip = 'precheck-empty'; }
      });
      return { go: false };
    }
    const tail = redactProviderKeys(outcome.stderr).trim().slice(-300).replace(/^[\uDC00-\uDFFF]/, '');
    const base = outcome.fail === 'exit' ? wire('wireWork.schedule.precheckExit', { code: outcome.exitCode ?? 0 })
      : outcome.fail === 'signal' ? wire('wireWork.schedule.precheckSignal') : outcome.fail === 'timeout' ? wire('wireWork.schedule.precheckTimeout')
        : outcome.fail === 'no-folder' ? wire('wireWork.schedule.precheckNoFolder') : wire('wireWork.schedule.precheckSpawn');
    const error = `${wireKo(base)}${tail ? ` ${wireKo(wire('wireWork.schedule.precheckTail', { tail }))}` : ''}`.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
    let raised = false;
    updateScheduleRun(scheduleId, run.id, (line, next, index) => {
      delete line.checking; delete line.sessionId; delete line.turnId;
      line.phase = 'failed'; line.precheckFail = outcome.fail; line.error = error; line.errorI18n = base; if (tail) line.errorTail = tail;
      if (outcome.exitCode !== undefined) line.exitCode = outcome.exitCode;
      // Suppress repeat attention items for identical failure reasons and exit codes. Codes 0 and 1 reset suppression.
      const before = next.runs[index + 1];
      if (before && before.phase === 'failed' && before.precheckFail === outcome.fail && before.exitCode === outcome.exitCode) return;
      const failSeq = (next.failSeq ?? 0) + 1;
      next.failSeq = failSeq; line.failSeq = failSeq; raised = true;
    });
    if (raised) {
      const item = schedules.get(scheduleId);
      if (item) {
        try {
          const reasons = composedReason(wireKo(base), base, tail);
          deps.attentionOut({ kind: 'attention', os: deps.osNotifications(), event: { sessionId: '', kind: 'schedule', scheduleId, title: item.name, body: `예약 사전 검사가 실패했어 · ${firstLine(error, 120)}`,
            bodyI18n: wire('wireWork.schedule.precheckFailedNotice', reasonArgs({ reason: reasons.reason.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), reasonEn: reasons.reasonEn.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') }, 120)) } });
        } catch (failure) { deps.reportError(`확인할 일 알림을 보내지 못했어. ${message(failure)}`, wire('wireWork.notice.attentionNotSent', { reason: message(failure) })); }
      }
    }
    return { go: false };
  }

  /**
   * Record limit blocks as failures. Merge consecutive failures of the same kind by incrementing the preceding row and removing this one.
   * Merged failures skip failSeq and alerts to avoid hourly notification floods. Otherwise increment failSeq and issue attention and OS notifications.
   */
  function stopRunForLimit(scheduleId: string, runId: string, i18n: WireText,
    { start, pending, retryEvent }: { start?: ScheduleStart; pending?: ScheduleRun; retryEvent?: ScheduleRun } = {},
  ): void {
    const error = wireKo(i18n).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
    let raised = false;
    const fail = (line: ScheduleRun, next: Schedule, index: number) => {
      if (start) line.start = start;
      const event = retryEvent?.trigger === 'event' ? retryEvent.event : undefined;
      const github = next.github;
      if (event && github && github.gen === retryEvent?.gen) {
        // Restore the queue and record failure in one save.
        const key = event.key;
        next.github = { ...github, pending: [event, ...github.pending.filter(entry => entry.key !== key)],
          seen: github.seen.filter(([seenKey]) => seenKey !== key) };
      }
      delete line.checking; delete line.sessionId; delete line.turnId;
      const before = next.runs[index + 1];
      if (before && before.phase === 'failed' && before.errorI18n?.key === i18n.key && before.errorI18n.args?.code === i18n.args?.code) {
        before.count = (before.count ?? 1) + 1; before.due = line.due; before.at = line.at;
        if (line.start) before.start = line.start;
        before.error = error; before.errorI18n = i18n;
        next.runs.splice(index, 1);
        return;
      }
      line.phase = 'failed'; line.error = error; line.errorI18n = i18n; delete line.errorTail;
      const failSeq = (next.failSeq ?? 0) + 1;
      next.failSeq = failSeq; line.failSeq = failSeq; raised = true;
    };
    if (pending) {
      const item = schedules.get(scheduleId);
      if (!item || (item.runs[0]?.phase === 'failed' && item.runs[0].errorI18n?.key === i18n.key
        && item.runs[0].errorI18n.args?.code === i18n.args?.code
        && JSON.stringify(item.runs[0].start) === JSON.stringify(pending.start))) return;
      const next = { ...item, runs: [pending, ...item.runs.map(run => ({ ...run }))], updatedAt: pending.at };
      fail(pending, next, 0);
      next.runs = trimRuns(next.runs);
      saveSchedule(next);
      deps.changed();
    } else updateScheduleRun(scheduleId, runId, fail);
    if (raised) announceLimitStop(scheduleId, error, i18n);
  }

  /** Report limit stops via attention items and OS notifications as in reconcileScheduleRun. Preserve history if notification fails. */
  function announceLimitStop(scheduleId: string, error: string, i18n: WireText): void {
    const item = schedules.get(scheduleId);
    if (!item) return;
    try {
      const notice = wire('wireWork.schedule.runFailedNotice', reasonArgs(composedReason(error, i18n), 120));
      deps.attentionOut({ kind: 'attention', os: deps.osNotifications(), event: { sessionId: '', kind: 'schedule', scheduleId, title: item.name, body: wireKo(notice), bodyI18n: notice } });
    } catch (failure) { deps.reportError(`확인할 일 알림을 보내지 못했어. ${message(failure)}`, wire('wireWork.notice.attentionNotSent', { reason: message(failure) })); }
  }

  /** Reread, edit and save one history row from the current schedule. Ignore missing schedules or rows. */
  function updateScheduleRun(scheduleId: string, runId: string, change: (line: ScheduleRun, next: Schedule, index: number) => void): void {
    const current = schedules.get(scheduleId);
    const index = current ? current.runs.findIndex(entry => entry.id === runId) : -1;
    if (!current || index < 0) return;
    const next: Schedule = { ...current, runs: current.runs.map(entry => ({ ...entry })), updatedAt: new Date().toISOString() };
    change(next.runs[index]!, next, index);
    saveSchedule(next);
    deps.changed();
  }

  /**
   * Run the oldest pending event. Leave it queued if a prior run is active or three scheduled runs are active app-wide.
   * Save the launch record and move the event from pending to seen together (commitScheduleRun with move 'keep').
   */
  function launchPendingEvent(item: Schedule, now: number, paths?: ProjectChecks): void {
    const state = item.github;
    const event = state?.pending[0];
    if (!state || !event) return;
    // Auto-run only after verifying this repository within 5 minutes to exclude stale events after repository changes. Otherwise retry next check.
    if (!githubRepoFresh(item, now)) return;
    if (item.deferred || scheduleRunning(item, paths)) return;
    const at = new Date(now).toISOString();
    const launch: ScheduleRun = { id: randomUUID(), due: event.at, at, trigger: 'event', phase: 'starting', event, gen: state.gen, sessionId: runSessionId(item), turnId: randomUUID(), ...stopFields(item) };
    const linkedGone = item.chat?.kind === 'same' && item.chat.sessionId !== undefined && item.chat.sessionId !== launch.sessionId;
    // Inside a request already running, the limits of the chat's own choice do not matter.
    const running = linkedGone ? undefined : runningStart(item.id, launch);
    const start = linkedGone ? undefined : running ?? pickStart(item, launch);
    launch.start = start;
    // Record the limit failure and keep the event pending.
    if (start?.choice?.allBlocked) {
      stopRunForLimit(item.id, launch.id, scheduleAllBlocked(start), { pending: launch });
      return;
    }
    if (start && !running) {
      const spend = limitSpends(start.engine, start.account);
      if (spend === 'undecided') return;
      if (spend === 'spends') {
        stopRunForLimit(item.id, launch.id, wire('wireWork.schedule.limitStopped'), { pending: launch });
        return;
      }
    } else if (!start && !linkedGone) {
      stopRunForLimit(item.id, launch.id, scheduleStartUnavailable(), { pending: launch });
      return;
    }
    const merged = mergeSeen(state.seen, [event.key], now);
    if (merged.overflow) logLine('backend', `예약 ${item.id} 의 처리 기억이 상한을 넘어 오래된 ${merged.overflow}개를 지웠어.`);
    commitScheduleRun(item, [], launch, 'keep', { ...state, pending: state.pending.slice(1), seen: merged.seen });
  }

  /**
   * Check that repository verification within the last 5 minutes matches the recorded repository.
   * The 5-minute githubStatus cache can delay remote change detection. Return false until the first startup poll finishes.
   */
  function githubRepoFresh(item: Schedule, now: number): boolean {
    const checked = githubRepoChecked.get(item.id);
    const repo = item.github?.repo;
    return checked !== undefined && repo !== undefined && checked.repo === repo && now >= checked.at && now - checked.at <= REPO_CHECK_FRESH_MS;
  }

  /** Merge poll results in one save only for an existing unpaused row matching the captured gen and repo. Skip unchanged saves. */
  function githubCommit(held: { id: string; gen: number; repo: string | undefined }, build: (current: Schedule, state: ScheduleGithubState) => { github: ScheduleGithubState; lines?: ScheduleRun[]; failure?: string; failureI18n?: WireText }): boolean {
    const current = schedules.get(held.id);
    const state = current?.github;
    // Ignore poll results for completed schedules.
    if (deps.closing() || !current || !state || current.paused || current.done || chatNone(current) || current.repeat.kind !== 'github' || state.gen !== held.gen || state.repo !== held.repo) return false;
    const built = build(current, state);
    const lines = built.lines ?? [];
    if (!lines.length && JSON.stringify(built.github) === JSON.stringify(state)) return true;
    const failSeq = built.failure !== undefined ? (current.failSeq ?? 0) + 1 : undefined;
    for (const line of lines) if (failSeq !== undefined && line.phase === 'failed') line.failSeq = failSeq;
    const next: StoredSchedule = { ...current, github: built.github, runs: trimRuns([...lines.reverse(), ...current.runs]), updatedAt: new Date().toISOString(), ...(failSeq !== undefined ? { failSeq } : {}) };
    if (state.repo !== undefined && state.repo !== built.github.repo && current.deferredRetry?.run.event && current.deferred) {
      next.runs = trimRuns([{ ...current.deferred, id: current.deferredRetry.run.id, at: next.updatedAt, phase: 'skipped', skip: 'changed' }, ...next.runs]);
      delete next.deferred;
      delete next.deferredBudget;
      delete next.deferredRetry;
    }
    saveSchedule(next);
    if (built.failure !== undefined) {
      try {
        const failureArgs = reasonArgs({ reason: built.failure, reasonEn: wireLocal(built.failureI18n, built.failure, 'en') }, 120);
        deps.attentionOut({ kind: 'attention', os: deps.osNotifications(), event: { sessionId: '', kind: 'schedule', scheduleId: next.id, title: next.name, body: `GitHub 이벤트를 볼 수 없어 · ${firstLine(built.failure, 120)}`,
          bodyI18n: wire('wireGithub.schedule.eventsUnavailableNotice', failureArgs) } });
      }
      catch (error) { deps.reportError(`확인할 일 알림을 보내지 못했어. ${message(error)}`, wire('wireWork.notice.attentionNotSent', { reason: message(error) })); }
    }
    deps.changed();
    return true;
  }

  function githubSlot(key: string): { nextAt: number; failures: number } {
    let slot = githubSlots.get(key);
    if (!slot) { slot = { nextAt: 0, failures: 0 }; githubSlots.set(key, slot); }
    return slot;
  }

  /** Record repository and schedule failures with per-repository backoff of 1, 2, 4, 8 and 10 minutes. */
  function githubSlotFail(key: string, now: number): void {
    const slot = githubSlot(key);
    slot.nextAt = now + POLL_BACKOFF_MS[Math.min(slot.failures, POLL_BACKOFF_MS.length - 1)];
    slot.failures += 1;
  }

  /** For persistent failures, record a failed row and attention item only on errorCode changes. Keep only text for repeated codes or transient errors without codes. */
  function githubFailure(held: { id: string; gen: number; repo: string | undefined }, code: ScheduleGithubError | undefined, text: string, now: number, textI18n?: WireText): void {
    const at = new Date(now).toISOString();
    githubCommit(held, (current, state) => {
      const { errorI18n: _old, ...bare } = state;
      if (code === undefined) return { github: state.errorCode ? state : { ...bare, error: text, ...(textI18n ? { errorI18n: textI18n } : {}) } };
      if (state.errorCode === code) return { github: state };
      const line: ScheduleRun = { id: randomUUID(), due: at, at, trigger: 'event', phase: 'failed', errorCode: code, error: text.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), ...(textI18n ? { errorI18n: textI18n } : {}), gen: state.gen };
      return { github: { ...bare, errorCode: code, error: text, ...(textI18n ? { errorI18n: textI18n } : {}) }, lines: [line], failure: text, ...(textI18n ? { failureI18n: textI18n } : {}) };
    });
  }

  /**
   * Poll repositories serially at 2-minute intervals outside rate-limit pauses and apply results to all schedules using each repository.
   * Resolve folders via githubStatus (5-minute cache). Rearm with gen + 1 when the resolved repository changes.
   */
  async function githubPollRound(now: number): Promise<void> {
    const signal = githubAbort.signal;
    if (githubPausedUntil() > now) return;
    // For paused schedules skip event polling, but verify the repository when pending events can be run manually.
    // Exclude completed schedules and stop monitoring unlinked ones.
    const due = [...schedules.values()].filter(item => item.repeat.kind === 'github' && item.github && !item.done && !chatNone(item) && (!item.paused || item.github.pending.length > 0)
      && (githubSlots.get(item.github.repo ?? `sched:${item.id}`)?.nextAt ?? 0) <= now);
    if (!due.length) return;
    const groups = new Map<string, Array<{ id: string; gen: number; repo: string; host: string; baseRepo: string }>>();
    for (const item of due) {
      if (signal.aborted || deps.closing()) return;
      const held = { id: item.id, gen: item.github!.gen, repo: item.github!.repo };
      const found = await githubStatus(item.projectPath).catch(error => ({ status: { kind: 'error', reason: message(error) } as GithubStatus }));
      if (signal.aborted || deps.closing()) return;
      const status = found.status;
      if (status.kind !== 'connected') {
        const code: ScheduleGithubError | undefined = status.kind === 'not-github' || status.kind === 'no-git' || status.kind === 'detached' || status.kind === 'gh-missing'
          || status.kind === 'gh-old' || status.kind === 'logged-out' || status.kind === 'no-access' ? status.kind : undefined;
        const text = status.kind === 'not-github' ? '이 폴더의 원격이 GitHub 저장소가 아니라 이벤트를 볼 수 없어.' : 'reason' in status ? status.reason : '이 폴더의 GitHub 저장소를 확인하지 못했어.';
        const textI18n = status.kind === 'not-github' ? wire('wireGithub.schedule.notGithub') : 'reason' in status ? status.reasonI18n : wire('wireGithub.schedule.repoUnchecked');
        githubRepoChecked.delete(item.id);
        // On rate limits during repository verification, pause globally and end this polling cycle.
        if (status.kind === 'error' && /호출 한도/.test(status.reason)) { pauseGithub(rateLimitPause(status.reason, Date.now())); githubFailure(held, undefined, status.reason, now, status.reasonI18n); return; }
        githubSlotFail(held.repo ?? `sched:${item.id}`, now);
        githubFailure(held, code, text, now, textI18n);
        continue;
      }
      const repo = `${status.host}/${status.baseRepo}`;
      const fork = status.baseRepo.toLowerCase() !== status.headRepo.toLowerCase();
      if (item.paused) {
        if (item.github?.repo === repo) githubRepoChecked.set(item.id, { repo, at: Date.now() });
        else githubRepoChecked.delete(item.id);
        continue;
      }
      let gen = held.gen;
      if (held.repo !== repo) {
        // Record the initial repository. On replacement, rearm and summarize pending events in one 'changed' row.
        const applied = githubCommit(held, (current, state) => {
          if (state.repo === undefined) return { github: { ...state, repo, ...(fork ? { fromFork: true as const } : {}) } };
          const { primed: _p, latest: _l, partial: _pa, errorCode: _e, error: _er, errorI18n: _ei, fromFork: _f, ...rest } = state;
          const at = new Date(now).toISOString();
          const lines: ScheduleRun[] = state.pending.length ? [{ id: randomUUID(), due: at, at, trigger: 'event', phase: 'skipped', skip: 'changed', count: state.pending.length, gen: state.gen + 1 }] : [];
          return { github: { ...rest, repo, ...(fork ? { fromFork: true as const } : {}), gen: state.gen + 1, armedAt: at, pending: [] }, lines };
        });
        if (!applied) continue;
        gen = schedules.get(item.id)?.github?.gen ?? gen;
      }
      if (schedules.get(item.id)?.github?.repo === repo) githubRepoChecked.set(item.id, { repo, at: Date.now() });
      const list = groups.get(repo) ?? [];
      list.push({ id: item.id, gen, repo, host: status.host, baseRepo: status.baseRepo });
      groups.set(repo, list);
    }
    let dirty = false;
    for (const [repo, members] of groups) {
      if (signal.aborted || deps.closing()) return;
      if ((githubSlots.get(repo)?.nextAt ?? 0) > Date.now()) continue;
      if (githubPausedUntil() > Date.now()) return;
      const live = members.map(member => schedules.get(member.id)).filter((item): item is Schedule => item?.repeat.kind === 'github' && !item.paused && !item.done && !chatNone(item));
      if (!live.length) continue;
      const repeats = live.map(item => item.repeat as Extract<Schedule['repeat'], { kind: 'github' }>);
      const polled = await pollRepo(repo, repeats, signal);
      if (signal.aborted || deps.closing()) return;
      if (!polled) continue;
      const slot = githubSlot(repo);
      const at = Date.now();
      if (!polled.ok) {
        const code: ScheduleGithubError | undefined = polled.kind === 'missing' ? 'gh-missing' : polled.kind === 'old' ? 'gh-old' : polled.kind === 'logged-out' ? 'logged-out' : polled.kind === 'no-access' ? 'no-access' : undefined;
        const text = polled.kind === 'missing' ? 'gh 를 찾을 수 없어. GitHub CLI(gh)를 설치해 줘.' : polled.reason;
        const textI18n = polled.kind === 'missing' ? wire('wireGithub.gh.notFoundInstall') : polled.reasonI18n;
        // pauseGithub already set the shared rate-limit pause. Defer the repository slot until it ends.
        if (polled.kind === 'rate-limit') slot.nextAt = Math.max(githubPausedUntil(), at + POLL_EVERY_MS);
        else githubSlotFail(repo, at);
        for (const member of members) githubFailure({ id: member.id, gen: member.gen, repo }, code, text, at, textI18n);
        continue;
      }
      slot.failures = 0;
      slot.nextAt = at + POLL_EVERY_MS;
      const since = githubLastOk.get(repo);
      githubLastOk.set(repo, at);
      const granted = new Map<string, PermissionVerdict>();
      for (const member of members) {
        const current = schedules.get(member.id);
        const state = current?.github;
        if (!current || !state || current.paused || current.done || chatNone(current) || current.repeat.kind !== 'github' || state.gen !== member.gen || state.repo !== repo) continue;
        const repeat = current.repeat;
        const out = matchEvents({ repeat, repo, state, poll: polled.poll, now: at, ...(since !== undefined ? { since } : {}), granted });
        // Check permissions once per person only for new candidates. A gen comparison discards results if the schedule changes meanwhile.
        for (const login of out.needPermission) {
          if (signal.aborted || deps.closing()) return;
          // During rate-limit pauses defer the call and reconsider the event at the next poll.
          if (githubPausedUntil() > Date.now()) { granted.set(login, 'retry'); continue; }
          granted.set(login, await permission(member, login, signal));
        }
        githubCheckedAt.set(member.id, new Date(at).toISOString());
        const stamp = new Date(at).toISOString();
        const applied = githubCommit({ id: member.id, gen: member.gen, repo }, (_current, held) => {
          // Reevaluate against the current row after awaiting permissions so changes cannot restore stale pending events.
          const out = matchEvents({ repeat, repo, state: held, poll: polled.poll, now: at, ...(since !== undefined ? { since } : {}), granted });
          const merged = mergeSeen(held.seen, out.seen, at);
          if (merged.overflow) logLine('backend', `예약 ${member.id} 의 처리 기억이 상한을 넘어 오래된 ${merged.overflow}개를 지웠어.`);
          const { latest: _l, partial: _p, errorCode: _e, error: _er, errorI18n: _ei, ...rest } = held;
          const lines: ScheduleRun[] = out.skipped.map(skip => ({ id: randomUUID(), due: skip.event?.at ?? stamp, at: stamp, trigger: 'event' as const, phase: 'skipped' as const, skip: skip.skip,
            ...(skip.count !== undefined ? { count: skip.count } : {}), ...(skip.event ? { event: skip.event } : {}), gen: held.gen }));
          return { github: { ...rest, primed: true as const, pending: out.pending, seen: merged.seen, ...(out.latest ? { latest: out.latest } : {}), ...(out.partial ? { partial: true as const } : {}) }, lines };
        });
        if (applied) dirty = true;
      }
    }
    if (dirty) deps.changed();
  }

  /**
   * schedule-save creates (no id) or edits a schedule. Return current state for a repeated requestId.
   */
  function scheduleSave(request: Extract<AppRequest, { kind: 'schedule-save' }>, remote = false, caller?: SentFrom): Snapshot {
    // Each run has a fresh budget. Omit request budget references and clear legacy references on save.
    const put = (next: StoredSchedule, settings?: TaskActionSettings): void => {
      const { budget: _kept, localDispatch, ...bare } = next;
      if (existing?.done && !next.done) assertRoom();
      if ((next.local || next.script) && existing?.deferred?.trigger === 'manual') throw new WireError(wire('wireGithub.schedule.previousRunning'));
      if (existing?.deferred && existing.deferred.trigger !== 'manual' && (existing.repeat.kind === 'github'
        ? !sameTrigger(existing.repeat, next.repeat) || existing.projectPath !== next.projectPath
        : !sameRepeat(existing.repeat, next.repeat))) {
        bare.runs = trimRuns([{ ...existing.deferred, id: existing.deferredRetry?.run.id ?? randomUUID(), at: new Date().toISOString(), phase: 'skipped', skip: 'changed' }, ...bare.runs]);
        delete bare.deferred;
        delete bare.deferredBudget;
        delete bare.deferredRetry;
      } else if (existing?.deferred && !next.script && !next.local) {
        bare.deferred = existing.deferred;
        bare.deferredBudget = existing.deferredBudget;
        bare.deferredRetry = existing.deferredRetry;
      }
      if (existing?.script && !next.script) {
        deps.store.actions.removeAction(existing.id);
        judgeWaiting.delete(existing.id);
        taskActions.runner.engine.detach(existing.id);
      }
      saveSchedule({ ...bare, ...(bare.local && localDispatch ? { localDispatch } : {}) }, settings);
    };
    const existing = request.id !== undefined ? schedules.get(request.id) : undefined;
    if (request.id !== undefined && !existing) throw new WireError(wire('wireGithub.schedule.notFound'), '예약을 찾을 수 없어.');
    if ([...schedules.values()].some(item => item.saveRequestId === request.requestId)) return deps.snapshot();
    const now = Date.now();
    // Only user-operated remote UIs such as phones treat omission as deletion. AI calls preserve omitted fields even from remote sessions.
    const oldScreen = remote && caller?.via !== 'ai';
    const input = checkScheduleSaveInput(existing && caller?.via === 'ai' ? fillEditOmitted(request.schedule, existing) : request.schedule, existing !== undefined, existing);
    const engineAny = input.engineAny ?? undefined;
    if (!input.local && !input.script && !input.model) {
      const fallback = existing?.engine === input.engine ? existing.model : deps.startOptions.defaultModel(input.engine);
      input.model = checkScheduleModel(fallback, input.engine);
    }
    const existingTask = existing && (existing.local || existing.script) ? existing : undefined;
    // Guard existing tasks within the write operation against overwrites by remote clients unaware of task fields.
    if (oldScreen && !request.taskForm && existingTask) {
      if (!input.local && !input.script) throw new WireError(wire('wireWork.schedule.editOnPc'));
      // Older remote clients always send timed tasks as 15-second intervals.
      if (existingTask.repeat.kind !== 'every' && input.repeat.kind === 'every' && input.repeat.seconds === 15) throw new WireError(wire('wireWork.schedule.clockEditOld'));
    }
    // Reject past one-shot times only on creation, recurrence changes or timer reactivation after removing a wakeup trigger. Allow unrelated edits.
    const clockBack = Boolean(existing?.script?.on) && !input.script?.on;
    if (input.repeat.kind !== 'github' && (!existing || clockBack || !sameRepeat(existing.repeat, input.repeat))) checkRepeat(input.repeat, now);
    // Require future end times only when adding or changing them. Allow unrelated edits.
    if (input.stop?.until !== undefined && input.stop.until !== existing?.stop?.until && Date.parse(input.stop.until) <= now) throw new WireError(wire('wireWork.schedule.stopUntilPast'));
    if (!existing) assertRoom();
    const path = deps.checkedProject(input.projectPath);
    if (input.projectId !== undefined && !deps.project(input.projectId)) throw new WireError(wire('wireGithub.schedule.projectMissing'), '예약의 프로젝트를 찾을 수 없어. 등록이 해제됐는지 확인해 줘.');
    if (request.command !== undefined && !input.script) throw new WireError(wire('wireWork.schedule.commandNeedsScript'));
    if (input.local || input.script) {
      // Older remote clients send '-' for unreadable commands to retain the saved command. Reject the placeholder if no saved command exists.
      // Current clients read and send the actual command.
      const keepCommand = oldScreen && input.local?.command === '-';
      if (keepCommand && !existing?.local) throw new WireError(wire('wireWork.schedule.localKeepMissing'));
      const local = keepCommand ? { ...input.local!, command: existing!.local!.command } : input.local;
      // New AI-created script tasks default judgments to the calling session. Omit the field for ineligible sessions to create a new one each time.
      const { chat: givenChat, ...bare } = input;
      let chat = givenChat;
      if (input.script && !existing && caller?.via === 'ai' && (!chat || (chat.kind === 'same' && !chat.sessionId))) {
        const from = deps.session(caller.sessionId);
        chat = chatUsable(from) ? { kind: 'same', sessionId: from.id } : undefined;
      }
      if (input.script) checkPickedChat(existing?.script ? existing.chat : undefined, givenChat);
      // The task editor cannot edit AI instructions. Keep the stored value over a stale UI copy.
      const saved = { ...bare, ...(chat ? { chat } : {}), ...(local ? { local } : {}), ...(request.taskForm && existingTask ? { prompt: existingTask.prompt } : {}), projectPath: path };
      checkTrigger(input.script?.on, existing?.id);
      const next = localSchedule(existing, saved, request.requestId, new Date(now).toISOString(), caller?.via === 'ai' ? deps.session(caller.sessionId)?.turns.find(turn => turn.id === caller.turnId)?.execution : undefined);
      // Merge only command into the latest backend settings. Skip unchanged commands and save nothing on validation failure.
      const stored = request.command !== undefined && existing ? deps.store.actions.settings(existing.id) : undefined;
      const settings = request.command === undefined || request.command.trim() === stored?.command ? undefined
        : checkSettings({ ...(stored ?? TASK_ACTION_DEFAULTS), command: request.command });
      // Newly assigned judge accounts must match the engine. Validate omitted accounts for unchanged engines at runtime.
      if (next.account !== undefined && next.account !== 'auto' && (input.account !== undefined || existing?.engine !== next.engine) && deps.accountById(next.account)?.engine !== next.engine) throw new WireError(wire('wireGithub.schedule.accountMissing'));
      if (input.account && input.account !== 'auto' && deps.accountById(input.account)?.provider?.kind === 'local') assertLocalModelsPublic();
      if (input.script && existing?.script && (existing.script.url !== input.script?.url || existing.script.profile !== input.script?.profile || existing.projectPath !== path
        || JSON.stringify(existing.script.on ?? null) !== JSON.stringify(input.script.on ?? null))) {
        // Check the limit first so a rejected save does not stop the current run.
        if (existing.done && !next.done) assertRoom();
        taskActions.runner.engine.stop(existing.id);
      }
      put(next, settings);
      if (settings) {
        const { idleSeconds, retryMax, retryDelaySeconds, aiDailyMax } = settings;
        recordEffect({ actor: actorOf(remote, caller), action: 'task-action-set', target: next.id, args: { on: true, idleSeconds, retryMax, retryDelaySeconds, aiDailyMax }, result: 'done' });
      }
      // When engine, model, effort or account changes, resubmit waiting judgments once to the new target.
      if (next.script && existing && (existing.engine !== next.engine || existing.model !== next.model || existing.effort !== next.effort || existing.account !== next.account)) resumeJudge(next.id, true);
      deps.changed();
      return deps.snapshot();
    }
    if (!engineAny && input.account && input.account !== 'auto' && deps.accountById(input.account)?.engine !== input.engine) throw new WireError(wire('wireGithub.schedule.accountMissing'), '예약에 고른 계정을 찾을 수 없어. 모델 버튼에서 계정을 다시 골라 줘.');
    if (input.account && input.account !== 'auto' && deps.accountById(input.account)?.provider?.kind === 'local') assertLocalModelsPublic();
    // Reject newly selected removed logins. Allow unrelated edits for schedules already using them and reject at runtime.
    // A linked schedule following the session account resolves it at runtime, so a removed engine login need not block saving.
    if (!engineAny && !input.account && !sameTargetId(input.chat ?? existing?.chat) && (!existing || existing.engine !== input.engine || existing.account !== undefined)) deps.assertEngineLogin(input.engine, undefined, '대상');
    // Reject newly selected disabled engines. Allow edits that retain the stored engine.
    if (!engineAny && (!existing || existing.engine !== input.engine)) assertEngineOn(input.engine, deps.engineEnabled());
    const stamp = new Date(now).toISOString();
    const sameFolder = existing !== undefined && existing.projectPath === path && (existing.projectId ?? '') === (input.projectId ?? '') && JSON.stringify(existing.isolation ?? null) === JSON.stringify(input.isolation ?? null);
    // Persist only savedNotifyParent's result, omitting notifyParent when off.
    // Use supplied precheck values or clear on precheckClear. Omission preserves values for AI and local windows but clears them for remote clients.
    // Switching to event scheduling clears prechecks, matching checkPrecheck.
    const { precheck: given, precheckClear: clearCheck, notifyParent: _notify, engineAny: _anyInput, startFallback: fallbackInput, account, ...plain } = input;
    const startFallback = fallbackInput === undefined ? existing?.startFallback : fallbackInput;
    const keepCheck = !given && !clearCheck && !oldScreen && input.repeat.kind !== 'github';
    const check = given ?? (keepCheck ? existing?.precheck : undefined);
    const checkSame = (check?.command ?? '') === (existing?.precheck?.command ?? '') && (check?.attachOutput === true) === (existing?.precheck?.attachOutput === true);
    const gen = (existing?.precheckGen ?? 0) + (existing && (!sameFolder || !checkSame) ? 1 : 0);
    const checkFields = { ...(check ? { precheck: check } : {}), ...(gen ? { precheckGen: gen } : {}) };
    const fields = { ...plain, projectPath: path, ...(engineAny ? { engineAny } : {}), ...(account ? { account } : {}),
      ...(typeof startFallback === 'boolean' ? { startFallback } : {}) };
    // Advance the stop generation only on condition text changes. Only resume clears completion, except when rescheduling an expired one-shot run.
    const stopGen = (existing?.stopGen ?? 0) + (existing && (existing.stop?.when ?? '') !== (input.stop?.when ?? '') ? 1 : 0);
    const stopGenField = stopGen ? { stopGen } : {};
    const link = relinkSchedule(existing, input.chat, input.repeat, now, stamp);
    const { unlinked, relinked } = link;
    const notify = savedNotifyParent(existing, input.chat, input.notifyParent);
    if (!existing) {
      // Event schedules have fresh monitoring state and no nextAt.
      const github = input.repeat.kind === 'github';
      const first = github || unlinked ? undefined : nextOccurrence(input.repeat, now);
      put({ ...fields, ...checkFields, ...notify, id: randomUUID(), createdAt: stamp, updatedAt: stamp, runs: [], ...(first !== undefined ? { nextAt: new Date(first).toISOString() } : {}), saveRequestId: request.requestId,
        ...(github ? { github: { gen: 1, armedAt: stamp, seen: [], pending: [] } } : {}) });
    } else if (input.repeat.kind === 'github') {
      const { engineAny: _any, startFallback: _fallback, effort: _e, account: _a, projectId: _p, isolation: _i, nextAt: _n, done: _d, github: _g, runs: _r, deferred: _run, deferredBudget: _budget, deferredRetry: _retry, precheck: _c, precheckGen: _cg, stop: _s, stopGen: _sg, notifyParent: _np, local: _lc, script: _script, ...rest } = existing;
      const before = existing.github;
      const triggerChanged = !before || !sameTrigger(existing.repeat, input.repeat) || existing.projectPath !== path;
      let github: ScheduleGithubState;
      let runs = existing.runs;
      // Choose one above the greater of the current generation and the maximum in this schedule's runs.
      // When switching back from timed to event scheduling, use current time in ms as a floor to prevent reuse even without history.
      const nextGen = Math.max(...existing.runs.map(run => run.gen ?? 0), before?.gen ?? 0, before ? 0 : Date.now()) + 1;
      if (!before) github = { gen: nextGen, armedAt: stamp, seen: [], pending: [] };
      else if (!triggerChanged) {
        github = link.github ?? before;
      } else {
        // Rearm on condition or folder changes. Summarize invalidated pending events in one history row.
        const { primed: _pr, latest: _l, partial: _pa, ...kept } = before;
        const folderChanged = existing.projectPath !== path;
        const { repo: _re, errorCode: _ec, error: _er, errorI18n: _eni, fromFork: _ff, ...stay } = kept;
        github = { ...(folderChanged ? stay : kept), gen: before.gen + 1, armedAt: stamp, pending: [] };
        if (before.pending.length) runs = trimRuns([{ id: randomUUID(), due: stamp, at: stamp, trigger: 'event', phase: 'skipped', skip: 'changed', count: before.pending.length, gen: github.gen }, ...runs]);
      }
      put({ ...rest, ...fields, ...checkFields, ...stopGenField, ...notify, runs, github, updatedAt: stamp, saveRequestId: request.requestId, ...link.timing });
    } else {
      const { engineAny: _any, startFallback: _fallback, effort: _e, account: _a, projectId: _p, isolation: _i, nextAt: _n, done: _d, github: _g, precheck: _c, precheckGen: _cg, stop: _s, stopGen: _sg, notifyParent: _np, local: _lc, script: _script, ...rest } = existing;
      put({ ...rest, ...fields, ...checkFields, ...stopGenField, ...notify, updatedAt: stamp, saveRequestId: request.requestId, ...link.timing });
    }
    deps.changed();
    return deps.snapshot();
  }

  /**
   * Before saving a trigger that awaits another task, require an existing distinct task. checkScheduleInput already validated source fields and linked command text.
   */
  function checkTrigger(on: ScriptTrigger | undefined, selfId: string | undefined): void {
    if (on?.source !== 'task') return;
    if (on.scheduleId === selfId || !schedules.has(on.scheduleId)) throw new WireError(wire('wireWork.schedule.triggerTaskMissing'));
  }

  /**
   * task-import creates a paused script task with the supplied ID. Use placeholders for empty paths and task references only in scope checks. Store empty strings until filled before execution.
   */
  function importTask(id: string, definition: ScheduleInput): void {
    if (schedules.has(id)) throw new WireError(wire('wireWork.schedule.importIdTaken'));
    assertRoom();
    const raw = definition as unknown as Record<string, unknown>;
    const script = raw.script as Record<string, unknown> | undefined;
    const on = script?.on as Record<string, unknown> | undefined;
    const holder = 'import';
    const probe = { ...raw, projectPath: raw.projectPath || holder,
      ...(script && on?.source === 'task' && !on.scheduleId ? { script: { ...script, on: { ...on, scheduleId: holder } } } : {}) };
    const input = checkScheduleInput(probe, 0);
    if (!input.script) throw new WireError(wire('wireWork.schedule.importNotScript'));
    const stamp = new Date().toISOString();
    const trigger = input.script.on?.source === 'task' && input.script.on.scheduleId === holder ? { source: 'task' as const, scheduleId: '' } : input.script.on;
    const { local: _local, ...rest } = input;
    const next = localSchedule(undefined, { ...rest, projectPath: input.projectPath === holder ? '' : input.projectPath, script: { ...input.script, ...(trigger ? { on: trigger } : {}) } }, randomUUID(), stamp);
    saveSchedule({ ...next, id, paused: true });
    deps.changed();
  }

  /**
   * Preserve pause state, history and failure sequence when saving a local task. Only scripts keep chat and notifyParent.
   * Inherit omitted chat from existing schedules including AI schedules except none. Inherit notifyParent from existing scripts.
   * Prefer supplied engine and model, then stored values. For new tasks use the AI caller's execution values (from) or new-session defaults without calling AI.
   */
  function localSchedule(existing: StoredSchedule | undefined, input: ReturnType<typeof checkScheduleInput>, requestId: string, stamp: string, from?: Pick<TurnExecution, 'engine' | 'model' | 'effort' | 'account'>): StoredSchedule {
    const given = input as Partial<Pick<Schedule, 'engine' | 'model'>>;
    const inherited = existing ? undefined : from;
    const engine = given.engine ?? existing?.engine ?? inherited?.engine ?? deps.startOptions.defaultEngine();
    const same = inherited?.engine === engine ? inherited : undefined;
    const model = given.model ?? (existing?.engine === engine ? existing.model : same?.model ?? deps.startOptions.defaultModel(engine) ?? '');
    // Reject empty models when changing only the engine leaves the model unresolved.
    if (given.engine && given.model === undefined && !model) throw new WireError(wire('wireGithub.schedule.model'), '모델을 확인해 줘.');
    // Adding or removing script.on changes the timing source.
    const sameClock = existing && (existing.local || existing.script) && sameRepeat(existing.repeat, input.repeat) && Boolean(existing.script?.on) === Boolean(input.script?.on);
    // Preserve completion on edits. Reschedule consumed one-shot tasks only when switching to seconds-based repetition or a schedule with a future occurrence.
    const revived = existing !== undefined && scheduleDoneReason(existing) === 'once' && !sameRepeat(existing.repeat, input.repeat)
      && (input.repeat.kind === 'every' || nextOccurrence(input.repeat, Date.parse(stamp)) !== undefined);
    const finished = existing?.done && !revived ? existing : undefined;
    const first = sameClock || finished || existing?.paused || input.script?.on ? undefined : nextOccurrence(input.repeat, Date.parse(stamp));
    const nextAt = sameClock ? existing.nextAt : first === undefined ? undefined : new Date(first).toISOString();
    // Explicit empty effort or account restores defaults. Omitted fields inherit saved values for the same engine.
    const effort = input.effort ?? (existing?.engine === engine ? existing.effort : same?.model === model ? same.effort ?? undefined : undefined);
    const account = input.account ?? (existing?.engine === engine ? existing.account : same?.account?.id);
    const priorScript = existing?.script ? existing : undefined;
    const startFallback = input.startFallback === undefined ? priorScript?.startFallback : input.startFallback;
    // Preserve omitted chat when converting an AI schedule to a script, except none which scripts do not support.
    const chat = input.script ? input.chat ?? (existing?.chat?.kind === 'none' ? undefined : existing?.chat) : undefined;
    return { ...(chat ? { chat } : {}), ...(input.script ? savedNotifyParent(priorScript, chat, input.notifyParent) : {}), name: input.name, prompt: input.prompt, repeat: input.repeat, ...(input.local ? { local: input.local } : {}), ...(input.script ? { script: input.script } : {}), engine, model, projectPath: input.projectPath,
      ...(input.script && effort ? { effort } : {}), ...(input.script && account ? { account } : {}),
      ...(input.script && typeof startFallback === 'boolean' ? { startFallback } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}), id: existing?.id ?? randomUUID(), createdAt: existing?.createdAt ?? stamp, updatedAt: stamp,
      runs: existing?.runs ?? [], saveRequestId: requestId, ...(existing?.paused ? { paused: true as const } : {}),
      ...(existing?.failSeq !== undefined ? { failSeq: existing.failSeq } : {}), ...(existing?.seenFailSeq !== undefined ? { seenFailSeq: existing.seenFailSeq } : {}),
      ...(existing?.lastSessionId ? { lastSessionId: existing.lastSessionId } : {}),
      // Editing a completed task leaves it complete until resumed.
      ...(finished ? { done: true, doneReason: finished.doneReason, doneAt: finished.doneAt } : {}),
      ...(nextAt ? { nextAt } : {}),
      ...(sameClock && input.local && existing.localDispatch ? { localDispatch: existing.localDispatch } : {}),
      // Advance the generation when converting AI schedules to invalidate pending prechecks.
      ...(existing && !existing.local ? { precheckGen: (existing.precheckGen ?? 0) + 1 } : existing?.precheckGen ? { precheckGen: existing.precheckGen } : {}) };
  }

  /** Target ID in same-session mode or undefined if unset or outside same mode. */
  function sameTargetId(chat: Schedule['chat']): string | undefined {
    return chat?.kind === 'same' ? chat.sessionId : undefined;
  }

  /**
   * Store notifyParent only when the final chat (input.chat ?? existing.chat) uses same mode.
   * Explicit false removes the field. Omission defaults off on creation and preserves the previous value only for an unchanged target on edit.
   */
  function savedNotifyParent(existing: Schedule | undefined, chat: Schedule['chat'], explicit: boolean | undefined): { notifyParent?: true } {
    const finalChat = chat ?? existing?.chat;
    if (finalChat?.kind !== 'same') return {};
    const keep = explicit ?? (existing !== undefined && existing.chat?.kind === 'same' && sameTargetId(finalChat) === sameTargetId(existing.chat) ? existing.notifyParent : undefined);
    return keep === true ? { notifyParent: true } : {};
  }

  /** Check continuation eligibility only for new or changed sessions. */
  function checkPickedChat(before: Schedule['chat'], chat: Schedule['chat']): void {
    const pickedId = sameTargetId(chat);
    if (pickedId === undefined || pickedId === sameTargetId(before)) return;
    const picked = deps.session(pickedId);
    if (!picked) throw new WireError(wire('wireWork.schedule.chatNotFound'));
    if (!chatUsable(picked)) throw new WireError(wire('wireGithub.schedule.chatNotPickable'));
  }

  /**
   * Shared chat link rules for schedule-save and schedule-link.
   * Validate existence and eligibility only for new or changed targets. Allow unrelated edits and record failures at runtime. Multiple schedules may continue one session.
   * Return unlinked for none without nextAt, relinked when leaving none, rearmed github state only on relink with monitoring, and timing for saved nextAt and done.
   * Preserve sessionId in committed runs. repeat reflects the saved recurrence.
   */
  function relinkSchedule(existing: Schedule | undefined, chat: Schedule['chat'], repeat: Schedule['repeat'], now: number, stamp: string): { unlinked: boolean; relinked: boolean; github?: ScheduleGithubState; timing: { nextAt?: string; done?: true } } {
    checkPickedChat(existing?.chat, chat);
    // With none, omit nextAt. On relink, schedule the next future occurrence as on resume, preserving pause and completion.
    const nextChat = chat ?? existing?.chat;
    const unlinked = nextChat?.kind === 'none';
    const relinked = existing?.chat?.kind === 'none' && !unlinked;
    if (!existing) return { unlinked, relinked, timing: {} };
    const endedReason = scheduleDoneReason(existing);
    const keepEnded = endedReason !== undefined && endedReason !== 'once';
    if (repeat.kind === 'github') {
      // Relinking discards accumulated events and rearms with armedAt set to now and primed reset. Reset even paused or completed schedules without changing flags to prevent replay on resume.
      const before = existing.github;
      if (!relinked || !before) return { unlinked, relinked, timing: keepEnded ? { done: true } : {} };
      const { primed: _pr, ...unprimed } = before;
      return { unlinked, relinked, github: { ...unprimed, gen: before.gen + 1, armedAt: stamp, pending: [] }, timing: keepEnded ? { done: true } : {} };
    }
    const changed = !sameRepeat(existing.repeat, repeat);
    const rearmed = !unlinked && !existing.paused && (changed || (relinked && !existing.done));
    const first = rearmed ? nextOccurrence(repeat, now) : undefined;
    // Reject relinking past one-shot schedules as on resume to avoid enabled schedules that can never run.
    if (rearmed && relinked && first === undefined && !existing.deferred) throw new WireError(wire('wireGithub.schedule.onceTimePassed'));
    const timing = keepEnded ? { done: true as const }
      : unlinked ? (changed || !existing.done ? {} : { done: true as const })
        : changed ? (first !== undefined ? { nextAt: new Date(first).toISOString() } : {})
          : { ...(relinked ? (first !== undefined ? { nextAt: new Date(first).toISOString() } : {}) : existing.nextAt ? { nextAt: existing.nextAt } : {}), ...(existing.done ? { done: true as const } : {}) };
    return { unlinked, relinked, timing };
  }

  /**
   * schedule-link changes only chat. Ignore identical links and preserve other fields, history and prechecks.
   * As with schedule-save, clear old budget references and store none regardless of caller.
   */
  function scheduleLink(request: Extract<AppRequest, { kind: 'schedule-link' }>): Snapshot {
    const existing = schedules.get(request.id);
    if (!existing) throw new WireError(wire('wireGithub.schedule.notFound'));
    // Tasks bypass link changes. Use schedule-save chat for script recipients. Local commands have no sessions.
    if (existing.script) throw new WireError(wire('wireWork.schedule.scriptNoLink'));
    if (existing.local) throw new WireError(wire('wireWork.schedule.localNoChat'));
    checkScheduleEngineChat(existing.engineAny, request.chat);
    const current = existing.chat ?? { kind: 'new' };
    const sameKind = current.kind === request.chat.kind;
    if (sameKind && (current.kind !== 'same' || current.sessionId === (request.chat.kind === 'same' ? request.chat.sessionId : undefined))) return deps.snapshot();
    const stamp = new Date().toISOString();
    const link = relinkSchedule(existing, request.chat, existing.repeat, Date.now(), stamp);
    // Identical links returned above. Reset notifyParent because the target changed.
    const { nextAt: _n, done: _d, github: _g, budget: _b, notifyParent: _np, ...rest } = existing;
    const github = link.github ?? existing.github;
    saveSchedule({ ...rest, chat: request.chat, updatedAt: stamp, ...link.timing, ...(github ? { github } : {}) });
    deps.changed();
    return deps.snapshot();
  }

  /** schedule-action handles pause, resume, run now, delete and failure acknowledgment. */
  /** Resolve a displayed ID prefix to one schedule. Reject ambiguous matches with a reason. */
  function byPrefix(prefix: string): StoredSchedule | undefined {
    const key = prefix.toLowerCase();
    const found = [...schedules.values()].filter(item => item.id.toLowerCase().startsWith(key));
    if (found.length > 1) throw new WireError(wire('wireGithub.schedule.idAmbiguous', { id: prefix, count: found.length }), `앞자리 ${prefix} 에 맞는 예약이 ${found.length}개야. 번호를 더 길게 줘.`);
    return found[0];
  }

  /** Expand task request ID prefixes. Leave unknown IDs unchanged for handlers to return notFound. */
  function fullTaskId(request: TaskActionRequest): TaskActionRequest {
    if (!('id' in request) || schedules.has(request.id)) return request;
    const found = byPrefix(request.id);
    return found ? { ...request, id: found.id } as TaskActionRequest : request;
  }

  async function scheduleAction(request: Extract<AppRequest, { kind: 'schedule-action' }>, caller?: SentFrom): Promise<Snapshot> {
    const item = schedules.get(request.id) ?? byPrefix(request.id);
    if (!item) {
      if (request.action === 'delete') return deps.snapshot();
      throw new WireError(wire('wireGithub.schedule.notFound'), '예약을 찾을 수 없어.');
    }
    const stamp = new Date().toISOString();
    if (request.action === 'delete') {
      if (request.chats === 'delete') {
        await deps.deleteSession.forSchedule(item.id);
        if (!schedules.has(item.id)) return deps.snapshot();
      }
      removeSchedule(item.id);
    } else if (request.action === 'seen') {
      if ((item.seenFailSeq ?? 0) < (item.failSeq ?? 0)) saveSchedule({ ...item, seenFailSeq: item.failSeq ?? 0 });
    } else if (request.action === 'pause') {
      // Pausing stops running action scripts and suppresses remaining calls.
      // Invalidate before saving the pause so neither write failure can let a stopped judgment wake the AI later.
      if (item.script) {
        taskActions.runner.engine.stop(item.id);
        dropJudges(item.id);
      }
      if (!item.paused) {
        const { nextAt: _n, ...rest } = item;
        // Advance gen to invalidate in-flight event polls while retaining pending events.
        saveSchedule({ ...rest, paused: true, precheckGen: (item.precheckGen ?? 0) + (item.deferredRetry?.precheck ? 0 : 1), updatedAt: stamp, ...(item.github ? { github: { ...item.github, gen: item.github.gen + 1 } } : {}) });
      }
    } else if (request.action === 'resume' && (item.local || item.script)) {
      // Keep only consumed one-shot tasks complete. Resume condition-based completions even for one-shot schedules.
      const consumed = item.repeat.kind === 'once' && scheduleDoneReason(item) === 'once';
      if (item.paused || (item.done && !consumed)) {
        if (item.done && !consumed) assertRoom();
        // Triggered tasks bypass the timer.
        const woken = Boolean(item.script?.on);
        const first = consumed || woken ? undefined : nextOccurrence(item.repeat, Date.parse(stamp));
        if (item.repeat.kind === 'once' && !consumed && !woken && first === undefined) throw new WireError(wire('wireGithub.schedule.onceTimePassed'));
        const { paused: _p, done: _d, doneReason: _dr, doneAt: _da, nextAt: _n, ...rest } = item;
        saveSchedule({ ...rest, updatedAt: stamp,
          ...(consumed ? { done: true, doneReason: item.doneReason, doneAt: item.doneAt } : {}),
          ...(first !== undefined ? { nextAt: new Date(first).toISOString() } : {}) });
        // Recheck the first pending event on resume.
        if (item.script) taskActions.runner.wake(item.id);
      }
    } else if (request.action === 'run' && (item.local || item.script)) {
      if (request.eventKey !== undefined) throw new WireError(wire('wireGithub.schedule.eventGone'));
      runner.runNow(item.id, request.requestId);
    } else if (request.action === 'resume') {
      // Resume completed recurring schedules (count, until, condition). Reject expired end times until edited. Otherwise clear completion fields and counts,
      // advance the stop generation and schedule the next run via the pause recovery path below. Completed one-shot schedules remain ineligible.
      const reason = scheduleDoneReason(item);
      const revive = reason !== undefined && reason !== 'once';
      if (revive && untilPassed(item, Date.now())) throw new WireError(wire('wireWork.schedule.resumeUntilPassed'));
      if (revive) assertRoom();
      const { done: _d, doneReason: _dr, doneAt: _da, doneNote: _dn, doneRun: _du, startedRuns: _sr, ...revived } = item;
      const base: StoredSchedule = revive ? { ...revived, paused: true, stopGen: (item.stopGen ?? 0) + 1 } : item;
      if (base.paused && base.github) {
        // Rearm with armedAt set to now to ignore events during the pause while retaining previously queued events.
        const { paused: _p, ...rest } = base;
        const { primed: _pr, ...github } = base.github;
        const gen = github.gen + 1;
        const retry = base.deferredRetry;
        const resumed = retry?.run.event && retry.run.gen === github.gen - 1
          ? { deferredRetry: { ...retry, run: { ...retry.run, gen } } } : {};
        saveSchedule({ ...rest, ...resumed, github: { ...github, gen, armedAt: stamp }, updatedAt: stamp });
      } else if (base.paused) {
        if (base.done) throw new WireError(wire('wireGithub.schedule.onceDone'), '한 번짜리 예약은 이미 실행돼 끝났어. 고치기에서 새 시각을 골라 줘.');
        const first = nextOccurrence(base.repeat, Date.now());
        if (first === undefined && base.deferred?.trigger !== 'time' && base.deferred?.trigger !== 'catch-up') throw new WireError(wire('wireGithub.schedule.onceTimePassed'), '한 번 실행할 시각이 지났어. 고치기에서 새 시각을 골라 줘.');
        const { paused: _p, ...rest } = base;
        // Unlinked schedules skip automatic runs. Set nextAt on relink instead of resume.
        saveSchedule({ ...rest, ...(chatNone(base) || first === undefined ? {} : { nextAt: new Date(first).toISOString() }), precheckGen: (base.precheckGen ?? 0) + (base.deferredRetry?.precheck ? 0 : 1), updatedAt: stamp });
      }
    } else {
      if (request.requestId !== undefined && (item.deferred?.requestId === request.requestId || item.runs.some(run => run.requestId === request.requestId))) return deps.snapshot();
      // Unlinked schedules also block manual runs.
      if (chatNone(item)) throw new WireError(wire('wireGithub.schedule.chatNoneRunNow'));
      if (item.deferred || scheduleRunning(item)) {
        if (item.deferred?.trigger === 'manual' || request.eventKey !== undefined || (item.repeat.kind === 'github' && !item.deferred)) throw new WireError(wire('wireGithub.schedule.previousRunning'), '이전 실행이 아직 도는 중이야.');
        deferRun(item, { due: stamp, at: stamp, trigger: 'manual', ...(request.requestId !== undefined ? { requestId: request.requestId } : {}), ...(caller?.via === 'ai' ? { manualAI: true as const } : {}), ...(sentRemotely(caller) ? { remoteRun: true as const } : {}) },
          [], item.repeat.kind === 'once' && item.deferred && !item.nextAt ? { done: true } : 'keep', deps.callerBudget(caller));
        return deps.snapshot();
      }
      // Consume a selected pending event as for automatic runs. Reuse the last event without consuming it, or run without an event if absent.
      let event: ScheduleEventInfo | undefined;
      let consumed: ScheduleGithubState | undefined;
      const state = item.github;
      if (request.eventKey !== undefined && (item.repeat.kind !== 'github' || !state)) throw new WireError(wire('wireGithub.schedule.eventGone'), '그 이벤트는 이미 처리됐거나 바뀌었어. 다시 골라 줘.');
      if (state && request.eventKey !== undefined) {
        const waiting = state.pending.find(entry => entry.key === request.eventKey);
        if (waiting) {
          if (!githubRepoFresh(item, Date.now())) throw new WireError(wire('wireGithub.schedule.repoRechecking'), '이 예약의 저장소를 다시 확인하는 중이야. 잠시 뒤 다시 눌러 줘.');
          event = waiting;
          consumed = { ...state, pending: state.pending.filter(entry => entry.key !== waiting.key), seen: mergeSeen(state.seen, [waiting.key], Date.now()).seen };
        } else if (state.latest?.key === request.eventKey) event = state.latest;
        else throw new WireError(wire('wireGithub.schedule.eventGone'), '그 이벤트는 이미 처리됐거나 바뀌었어. 다시 골라 줘.');
      }
      const run: ScheduleRun = { id: randomUUID(), due: stamp, at: stamp, trigger: 'manual', phase: 'starting', sessionId: runSessionId(item), turnId: randomUUID(),
        ...(event && state ? { event, gen: state.gen } : {}), ...(request.requestId !== undefined ? { requestId: request.requestId } : {}), ...(caller?.via === 'ai' ? { manualAI: true as const } : {}), ...(sentRemotely(caller) ? { remoteRun: true as const } : {}), ...stopFields(item) };
      // AI manual runs use the caller's request budget. User manual runs open a fresh schedule budget each time.
      commitScheduleRun(item, [], run, 'keep', consumed, deps.callerBudget(caller));
    }
    deps.changed();
    return deps.snapshot();
  }

  /** schedule-list projects ScheduleView with five recent runs, skipping full snapshots. scheduleViews exposes only precheck presence. */
  function scheduleList(request?: Extract<AppRequest, { kind: 'schedule-list' }>): ScheduleListResult {
    const views = scheduleViews();
    return { schedules: (request?.id ? views.filter(view => view.id === request.id) : views).map(view => ({ ...view, runs: view.runs.slice(0, SCHEDULE_LIST_RUNS) })) };
  }

  /**
   * schedule-finish lets AI in a scheduled session report a met stop condition. The app action bridge supplies caller from the calling session and request envelope.
   * Exclude model-supplied identity. Require the latest started session and request, matching stop generation, and a schedule still active and unpaused.
   * Repeat calls for the same run return the original result without overwriting the reason.
   */
  function scheduleFinish(request: Extract<AppRequest, { kind: 'schedule-finish' }>, caller: SentFrom | undefined): ScheduleFinishResult {
    if (caller?.via !== 'ai') throw new WireError(wire('wireWork.schedule.finishAppOnly'));
    const item = schedules.get(request.id);
    if (!item) throw new WireError(wire('wireWork.schedule.notFound'));
    const result = (done: Schedule): ScheduleFinishResult => ({ ok: true, id: done.id, doneReason: 'condition', doneAt: done.doneAt ?? done.updatedAt, ...(done.doneNote ? { doneNote: done.doneNote } : {}) });
    if (item.doneReason === 'condition' && item.doneRun?.sessionId === caller.sessionId && item.doneRun.turnId === caller.turnId) return result(item);
    const latest = item.runs.find(run => run.phase === 'started');
    const ran = deps.session(caller.sessionId);
    if (!latest || latest.sessionId !== caller.sessionId || (latest.turnId !== caller.turnId && ran?.turns[turnOfRun(ran, latest.turnId)]?.id !== caller.turnId)) throw new WireError(wire('wireWork.schedule.finishNotRun'));
    if (item.done || item.paused) throw new WireError(wire('wireWork.schedule.finishInactive'));
    if (!item.stop?.when || latest.stopGen === undefined || latest.stopGen !== (item.stopGen ?? 0)) throw new WireError(wire('wireWork.schedule.finishStale'));
    const note = firstLine(request.note, SCHEDULE_DONE_NOTE_MAX).slice(0, SCHEDULE_DONE_NOTE_MAX).replace(/[\uD800-\uDBFF]$/, '');
    const next = endedSchedule(item, 'condition', new Date().toISOString(), { ...(note ? { doneNote: note } : {}), doneRun: { sessionId: caller.sessionId, turnId: caller.turnId } });
    saveSchedule(next);
    deps.changed();
    return result(next);
  }

  /**
   * Find the scheduled run by turnId to build the stop condition prefix. Scan every schedule's run records once per engine invocation.
   * Require a matching session. scheduleStopContext validates the stop generation (stopGen).
   */
  function scheduleStopText(session: Pick<Session, 'id'>, turn: { id: string }, language: EngineLanguage): string | undefined {
    for (const item of schedules.values()) {
      const run = item.runs.find(entry => entry.turnId === turn.id);
      if (!run) continue;
      return run.sessionId === session.id ? scheduleStopContext(item, run, turn.id, language) : undefined;
    }
    return undefined;
  }

  return {
    /** Schedule name for the approval card target, or undefined if absent. */
    name: (id: string) => schedules.get(id)?.name,
    /** Load stored schedules and last check time into memory once at construction. */
    load(items: readonly Schedule[], clock: string | undefined): void {
      for (const item of items) schedules.set(item.id, item);
      scheduleBootTick = clock ? Date.parse(clock) : undefined;
    },

    /** Reconcile 'starting' records during initialization. */
    recover: recoverSchedules,
    limitSpends,
    /** Check once immediately after startup. */
    tick: scheduleTick,
    /** Start the minute boundary timer and local task runner during initialization. */
    armTimer(): void {
      armScheduleTimer();
      // Start the action runner first to receive initial observations and restore human waits. Start event intake, catch-up and linked commands too.
      taskActions.start();
      runner.start();
    },
    /** Desktop 'power' sleep and wake messages carry event time at in ms. Ignore malformed messages. */
    power(state: unknown, at?: unknown): void {
      if (state === 'suspend' || state === 'resume') runner.power(state, typeof at === 'number' && Number.isFinite(at) ? at : undefined);
      // Reset running action scripts' inactivity timers on wake.
      if (state === 'resume') rearmScriptClocks();
    },
    /** Task script request. The handler table supplies caller identity and remote status. */
    taskActions: (request: TaskActionRequest, caller: Parameters<typeof taskActions.requests>[1]) => taskActions.requests(fullTaskId(request), caller),
    /** Schedule list for snapshots. */
    views: scheduleViews,
    /** Attention items for schedules with unread failures. */
    attention: scheduleAttention,
    /** Handle schedule-save. */
    save: scheduleSave,
    recordEffect,
    savedScheduleId(requestId: string): string | undefined {
      return [...schedules.values()].find(item => item.saveRequestId === requestId)?.id;
    },
    /** Source for phone session schedule indicators. Read only in-memory schedules in views order without querying storage or the runner. */
    markSources() {
      return [...schedules.values()].filter(item => !item.local && !item.script).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(({ local: _local, script: _script, ...item }) => item);
    },
    localLog(id: string, offset: number): ScheduleLocalLog {
      // Include execution and linked command failures for triggered scripts too.
      if (!localTask(schedules.get(id))) throw new WireError(wire('wireWork.schedule.localLogOnly'));
      return deps.store.automation.localLog(id, offset, AUTOMATION_LOG_PAGE);
    },
    runnerStatus() {
      const enabledLocalTasks = [...schedules.values()].filter(item => localTask(item)?.enabled && !item.script?.on).length;
      const gap = deps.store.automation.lastGap();
      const lastGap = gap ? { scheduleId: gap.scheduleId, fromAt: gap.fromAt, toAt: gap.toAt, missed: gap.missed, cause: gap.cause } : null;
      return { enabledLocalTasks, lastGap };
    },
    /** Handle schedule-link. */
    link: scheduleLink,

    /**
     * Synchronous schedule-precheck-get hides raw text when limited. Handlers pass false because full remote access matches local access and the gateway rejects view-only clients.
     */
    precheckGet(id: string, limited: boolean, remote = false) {
      if (limited) throw new WireError(wire('wireRemote.refuse.pcOnlyPrecheck'), '사전 검사는 이 컴퓨터의 Lair 앱에서 봐 줘.');
      const found = schedules.get(id);
      if (!found) throw new WireError(wire('wireWork.schedule.notFound'), '예약을 찾을 수 없어.');
      return { ...(found.precheck ? { precheck: found.precheck } : {}), ...(found.local ? { local: found.local } : {}), ...(!remote && found.script ? { script: found.script } : {}) };
    },

    /** Handle schedule-action. */
    action: scheduleAction,
    /** Handle schedule-list. */
    list: scheduleList,
    /** Handle schedule-finish. */
    finish: scheduleFinish,
    /** Stop condition prefix for engine context, or undefined when inapplicable. */
    stopContext: scheduleStopText,

    /** Check whether this request ID matches a scheduled turnId using the scheduleStopText scan regardless of trigger or phase. */
    isRunTurn(turnId: string): boolean {
      for (const item of schedules.values()) if (item.runs.some(entry => entry.turnId === turnId)) return true;
      return false;
    },

    /**
     * If a run leaving a folder wait would spend credits at the limit, mark failed and undo the start count. True tells the caller to dequeue it.
     * Use the actual engine and account selected on wake. Include manual triggers because AI and user runs are indistinguishable here.
     * Leave records awaiting acceptance reconciliation alone until started.
     * If this run completed the schedule at the count limit, reopen it (unless SCHEDULE_MAX is reached) and recalculate timed nextAt. Decrement once for this case and unfinished schedules.
     * Other runs such as manual runs on completed schedules were never counted. Preserve GitHub gen.
     */
    stopQueuedForLimit(turnId: string, engine: EngineId, account?: string): boolean {
      for (const item of schedules.values()) {
        const run = item.runs.find(entry => entry.turnId === turnId);
        if (!run) continue;
        if (run.phase !== 'started' || limitSpends(run.start?.engine ?? engine, run.start ? run.start.account : account) !== 'spends') return false;
        stopRunForLimit(item.id, run.id, wire('wireWork.schedule.limitStopped'));
        const latest = schedules.get(item.id);
        if (latest?.done && latest.doneReason === 'count' && latest.doneAt !== undefined && Date.parse(latest.doneAt) >= Date.parse(run.at) && !isFull()) {
          const { done: _d, doneReason: _dr, doneAt: _da, nextAt: _n, ...open } = latest;
          const first = nextOccurrence(latest.repeat, Date.now());
          saveSchedule({ ...open, startedRuns: Math.max(0, (latest.startedRuns ?? 0) - 1), ...(first !== undefined ? { nextAt: new Date(first).toISOString() } : {}), updatedAt: new Date().toISOString() });
          deps.changed();
        } else if (latest && !latest.done && (latest.startedRuns ?? 0) > 0) {
          saveSchedule({ ...latest, startedRuns: latest.startedRuns! - 1 });
          deps.changed();
        }
        return true;
      }
      return false;
    },

    /** The runtime connects local history changes to scoped 'schedules' notifications once. The callback shares the runner lifetime. */
    useLocalChanged(notify: () => void): void {
      localChanged = notify;
    },

    /** At shutdown clear the schedule timer and close the local runner, canceling timers, stopping commands and flushing history. */
    clearTimerForClose(): void {
      if (scheduleTimer) { clearTimeout(scheduleTimer); scheduleTimer = undefined; }
      taskActions.close();
      runner.close();
    },

    /** Cancel all running prechecks at shutdown. */
    abortPrechecksForClose(): void {
      for (const entry of precheckRuns.values()) entry.controller.abort();
    },

    /** Check overlapping folders for running schedule prechecks, local commands and action scripts including tests that block project relocation. */
    precheckRunningWithin(path: string): boolean {
      if (runner.runningWithin(path) || taskActions.runner.runningWithin(path)) return true;
      for (const entry of precheckRuns.values()) if (withinPath(path, entry.projectPath) || withinPath(entry.projectPath, path)) return true;
      return false;
    },

    /** Read-only project folder paths by schedule. */
    projectPaths(): string[] {
      return [...schedules.values()].map(item => item.projectPath);
    },

    /**
     * Remap schedule projectPath in memory after the store commits project relocation to the database.
     * Preserve precheckGen to match the database because only the folder location changed.
     */
    relocatePaths(map: (path: string) => string): void {
      for (const [id, item] of schedules) {
        const next = map(item.projectPath);
        if (next !== item.projectPath) schedules.set(id, { ...item, projectPath: next });
      }
    },

    /** Collect current precheck completion promises at shutdown. The service handles racing and time limits. */
    pendingPrechecks(): Promise<unknown>[] {
      return [...[...precheckRuns.values()].map(entry => entry.done), ...runner.pending(), ...taskActions.runner.pending()];
    },

    /** Cancel GitHub polling at shutdown without awaiting the current cycle. */
    abortGithubForClose(): void {
      githubAbort.abort();
    },
  };
}

export type ScheduleRequests = ReturnType<typeof createScheduleRequests>;

export type ScheduleKind = 'schedule-save' | 'schedule-link' | 'schedule-precheck-get' | 'schedule-local-log' | 'schedule-action' | 'schedule-list' | 'schedule-finish' | TaskActionRequest['kind'];

/** Actor for effect logging. */
function actorOf(remote: boolean, caller?: SentFrom): import('../store-automation').EffectActor {
  return caller?.via === 'ai' ? { kind: 'ai', sessionId: caller.sessionId, turnId: caller.turnId } : { kind: 'person', via: remote ? 'remote' : 'window' };
}

/** The app action runtime records AI call effects once. */
export const scheduleHandlers = (s: ScheduleRequests, _aiCall: () => boolean): AppRequestHandlers<ScheduleKind> => {
  const record = async (request: Extract<AppRequest, { kind: 'schedule-save' | 'schedule-action' }>, remote: boolean, caller: SentFrom | undefined, work: () => Snapshot | Promise<Snapshot>): Promise<Snapshot> => {
    if (caller?.via === 'ai') return work();
    let result: 'done' | 'failed' = 'failed';
    try {
      const pending = work();
      const snapshot = pending instanceof Promise ? await pending : pending;
      result = 'done';
      return snapshot;
    } finally {
      const saving = request.kind === 'schedule-save';
      const target = request.id ?? (saving && result === 'done' ? s.savedScheduleId(request.requestId) : undefined) ?? 'schedule';
      const args = saving ? { repeatKind: request.schedule.repeat?.kind, hasPrecheck: Boolean(request.schedule.precheck),
        seconds: request.schedule.repeat?.kind === 'every' ? request.schedule.repeat.seconds : undefined,
        timeoutSeconds: request.schedule.local?.timeoutSeconds } : { action: request.action };
      s.recordEffect({ actor: { kind: 'person', via: remote ? 'remote' : 'window' }, action: request.kind, target, args, result,
        ...(result === 'done' && request.requestId ? { effectKey: JSON.stringify([request.kind, target, request.requestId]) } : {}) });
    }
  };

  const action = (request: TaskActionRequest, remote: boolean, _tempVisible: boolean, caller?: SentFrom) => s.taskActions(request, { actor: actorOf(remote, caller), remote });

  return {
    'schedule-save': (request, remote, _tempVisible, caller) => record(request, remote, caller, () => s.save(request, remote, caller)),
    'schedule-link': (request) => s.link(request),
    'schedule-precheck-get': (request, remote) => s.precheckGet(request.id, false, remote),
    'schedule-action': (request, remote, _tempVisible, caller) => record(request, remote, caller, () => s.action(request, caller)),
    'schedule-list': request => s.list(request),
    'schedule-finish': (request, _remote, _tempVisible, caller) => s.finish(request, caller),
    'schedule-local-log': request => s.localLog(request.id, request.offset ?? 0),
    'task-action-get': action,
    'task-action-set': action,
    'task-state-get': action,
    'task-state-detail-get': action,
    'task-dry-run': action,
    'task-dry-run-get': action,
    'task-run-retry': action,
    'task-resume': action,
    'task-handoff-show': action,
    'task-shot-get': action,
    'task-wait-answer': action,
    'task-export': action,
    'task-import': action,
    'task-webhook-info': action,
  };
};
