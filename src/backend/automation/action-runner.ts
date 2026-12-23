// Task script runner.
// Scheduled and manual triggers persist events. Process each task's oldest unfinished event first and handle five possible outcomes.
// Allow one concurrent run and one retry timer per task. Clear timers on stop, detach or close.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { AutoRunCause, AutoRunResult } from '../../shared/schedules';
import { TASK_ACTION_RANGES, TASK_TRACE_STEPS, type DryRunState, type TaskActionSettings, type TaskDeliver, type TaskEvent, type TaskProgress, type TaskRunTrace } from '../../shared/task-actions';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import type { EffectActor } from '../store-automation';
import type { ActionEngine, ActionStore } from './action-types';
import type { EffectRecorder } from './effect-gate';
import type { ScriptCapture, ScriptInput, ScriptOutcome } from './script-host';
import { taskOpsExchange } from './task-browser';
import { taskFramesExchange } from './frame-exchange';
import { withinPath } from '../path-compare';

/** Allow time for the desktop connection before resuming events after restart. */
const BOOT_DELAY_MS = 3000;
/** Minimum interval between run status notifications. */
const CHANGE_MS = 1000;
/** Dry run results retained per task in memory only. */
const DRY_RUN_KEEP = 5;
/** Recheck interval after save failure or a path lock such as a project move. */
const RETRY_LATER_MS = 5000;

function runTrace(outcome: ScriptOutcome, crashed = false): string | undefined {
  if (outcome.result === 'done' || outcome.result === 'unchanged') return undefined;
  const steps = outcome.recent ?? outcome.steps.map((step, index) => ({ ...step, n: index + 1 })).slice(-TASK_TRACE_STEPS);
  const last = steps.at(-1);
  const { firstShot, shot } = outcome.evidence ?? {};
  const trace: TaskRunTrace = {
    v: 1,
    steps: steps.map(({ n, op, detail, ok }) => ({ n, op, detail, ok })),
    ...(last && !last.ok ? { failed: { n: last.n, op: last.op } } : {}),
    result: outcome.result,
    ...(crashed ? { crashed: true as const } : {}),
    ...(outcome.note ? { note: outcome.note } : {}),
    ...(firstShot && firstShot !== shot ? { firstShot: basename(firstShot) } : {}),
    ...(shot ? { shot: basename(shot) } : {}),
  };
  return JSON.stringify(trace);
}

export interface ActionTask { id: string; name: string; url?: string; cwd: string; enabled: boolean }

export interface ActionRunnerDeps {
  actions: Pick<ActionStore, 'settings' | 'lastEvent' | 'openEvent' | 'updateEvent' | 'closeEvents' | 'answer'>;
  event(eventId: string): TaskEvent | undefined;
  run(input: ScriptInput): Promise<ScriptOutcome>;
  /** Optional delivery sends one message per event to the target conversation. Return true if sent or already accepted. */
  deliver?(id: string, deliver: TaskDeliver, event: TaskEvent): Promise<boolean>;
  /** Called once after persisting a closed event with a result to wake dependent tasks. Never throws. */
  closed?(event: TaskEvent): void;
  task(id: string): ActionTask | undefined;
  tasks(): ActionTask[];
  /** Submit evidence once through scheduled AI execution. Count acceptance once per eventId toward the daily limit. */
  judge(id: string, evidence: WireText[], eventId: string): void;
  /** Record subsequent unchanged results without cancelling pending judgments. */
  calm(id: string): void;
  /** Complete the script task on done. */
  finished(id: string): void;
  /** Script result notification. */
  notify(id: string, notice: WireText): void;
  showTab(id: string, title: string): Promise<boolean>;
  returnTab(id: string): void;
  record: EffectRecorder;
  /** trace contains TaskRunTrace JSON for judgments, human waits and retries. */
  recordRun(id: string, cause: AutoRunCause, startedAt: number, result: AutoRunResult, trace?: string): void;
  releaseIdle(id: string): void;
  closing(): boolean;
  changed(): void;
  reportError(error: unknown): void;
}

interface Slot {
  running?: { controller: AbortController; done: Promise<void>; eventId: string; cwd: string };
  /** ID of the event awaiting human input. */
  waiting?: string;
  progress?: TaskProgress;
  timer?: NodeJS.Timeout;
  /** Increment on stop or detach. Discard older results without waking the next event. */
  gen: number;
  /** Retry only the remaining persistence steps. Block later events until saved and avoid rerunning the script. */
  unsaved?: { event?: TaskEvent; finish: boolean; judge?: { eventId: string; lines: WireText[] }; reported?: boolean };
  /** Generation of a deferred wakeup. Resume when the slot clears if still current, including events received while older runs finish. */
  woken?: number;
}


export function createActionRunner(deps: ActionRunnerDeps) {
  const slots = new Map<string, Slot>();
  const cache = new Map<string, TaskActionSettings | null>();
  /** Recent dry runs per task, oldest first. */
  const dryRuns = new Map<string, DryRunState[]>();
  /** Action generation per task. Increment on stop or detach and compare before accepting AI runs. */
  const epochs = new Map<string, number>();
  /** Scheduling shares the observer's path lock check for maintenance, project moves and similar operations. */
  let blocked: (cwd: string) => boolean = () => false;
  let started = false;
  let closed = false;
  let changeTimer: NodeJS.Timeout | undefined;
  let changedAt = 0;

  const guard = (work: () => void): void => { try { work(); } catch (error) { deps.reportError(error); } };
  /** Coalesce overlapping change notifications into one at the end of the interval. */
  function changed(): void {
    if (closed || changeTimer) return;
    const send = (): void => { changeTimer = undefined; changedAt = Date.now(); guard(() => deps.changed()); };
    const wait = changedAt + CHANGE_MS - Date.now();
    if (wait <= 0 || wait > CHANGE_MS) { send(); return; }
    changeTimer = setTimeout(send, wait);
    changeTimer.unref();
  }
  const slotOf = (id: string): Slot => {
    let slot = slots.get(id);
    if (!slot) { slot = { gen: 0 }; slots.set(id, slot); }
    return slot;
  };
  const clearTimer = (slot: Slot): void => { if (slot.timer) clearTimeout(slot.timer); slot.timer = undefined; };

  function settingsOf(id: string): TaskActionSettings | undefined {
    if (!cache.has(id)) {
      try { cache.set(id, deps.actions.settings(id) ?? null); }
      catch (error) { deps.reportError(error); return undefined; }
    }
    return cache.get(id) ?? undefined;
  }

  function taskInfo(task: ActionTask): ScriptInput['first']['task'] {
    return { id: task.id, name: task.name, ...(task.url ? { url: task.url } : {}) };
  }

  /**
   * Save the event before marking completion so downstream tasks wake even if the app exits immediately after completion.
   * On failure, retain only unfinished steps and retry shortly. The pump waits for persistence to prevent duplicate script runs.
   * Forward events closed with a result downstream only after saving succeeds.
   */
  function commit(id: string, slot: Slot): boolean {
    const work = slot.unsaved;
    if (!work) return true;
    try {
      if (work.event) {
        const saved = work.event;
        deps.actions.updateEvent(saved);
        work.event = undefined;
        if (saved.state === 'closed' && saved.result === 'unchanged' && !closed) guard(() => deps.calm(id));
        if (saved.state === 'closed' && saved.result && deps.closed) { const closed = deps.closed; guard(() => closed(saved)); }
      }
      if (work.judge && !closed) {
        deps.judge(id, work.judge.lines, work.judge.eventId);
        work.judge = undefined;
      }
      if (work.finish) { deps.finished(id); work.finish = false; }
    } catch (error) {
      if (!work.reported) deps.reportError(error);
      work.reported = true;
      arm(id, Date.now() + RETRY_LATER_MS);
      return false;
    }
    slot.unsaved = undefined;
    return true;
  }

  /** Try saving matching unsaved results as closed so stop or detach cannot inadvertently reopen events. */
  function closeUnsaved(id: string, slot: Slot, states: readonly TaskEvent['state'][], note: string): void {
    const work = slot.unsaved;
    if (!work) return;
    // Clear results when stopping or removing actions, consistent with closeEvents.
    if (work.event && states.includes(work.event.state)) { const { nextAt: _n, result: _r, ...rest } = work.event; work.event = { ...rest, state: 'closed', note, closedAt: new Date().toISOString() }; }
    if (!closed) commit(id, slot);
  }

  /**
   * Inspect the task's oldest unfinished event. Skip running tasks and those awaiting human input.
   * Keep a waiting head event in place or schedule its future retry. Preserve later events in both cases.
   */
  function pump(id: string, manual = false): void {
    const slot = slotOf(id);
    if (closed || deps.closing()) return;
    // If busy, retain a wakeup for the current generation until the slot clears, even across older runs.
    if (slot.running) { slot.woken = slot.gen; return; }
    if (!commit(id, slot) || slot.waiting) return;
    if (!settingsOf(id)) return;
    const task = deps.task(id);
    if (!task) return;
    let head: TaskEvent | undefined;
    try { head = deps.actions.openEvent(id); } catch (error) { deps.reportError(error); return; }
    if (!head) { clearTimer(slot); return; }
    if (head.claimed) {
      const { nextAt: _n, claimed: _c, ...interrupted } = head;
      deps.actions.updateEvent({ ...interrupted, state: 'closed', note: 'interrupted' });
      deps.recordRun(id, head.cause ?? 'time', Date.parse(head.at), 'fail');
      changed();
      return;
    }
    if (head.state === 'waiting') {
      clearTimer(slot);
      slot.waiting = head.id;
      changed();
      return;
    }
    if (manual && head.nextAt) {
      delete head.nextAt;
      head.cause = 'manual';
      deps.actions.updateEvent(head);
    }
    const due = head.nextAt ? Date.parse(head.nextAt) : 0;
    if (due > Date.now()) { arm(id, due); return; }
    // Use the observer's path check. If a project move acquired the lock first, resume after release.
    if (blocked(task.cwd)) { arm(id, Date.now() + RETRY_LATER_MS); return; }
    launch(id, head);
  }

  /** Schedule a single check, including for manual runs started while paused. stop clears the timer and closes events. */
  function arm(id: string, at: number): void {
    const slot = slotOf(id);
    clearTimer(slot);
    if (closed) return;
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      if (closed) return;
      guard(() => pump(id));
    }, Math.max(0, at - Date.now()));
    slot.timer.unref();
  }

  /** Run one event from scratch. Advance only within the same generation. */
  function launch(id: string, event: TaskEvent): void {
    const slot = slotOf(id);
    clearTimer(slot);
    const settings = settingsOf(id);
    const task = deps.task(id);
    if (!settings || !task) return;
    const controller = new AbortController();
    const gen = slot.gen;
    const running = { controller, eventId: event.id, cwd: task.cwd, done: Promise.resolve() };
    slot.running = running;
    slot.progress = undefined;
    const startedAt = Date.now();
    const recordRun = (result: AutoRunResult, trace?: string): void => guard(() => deps.recordRun(id, event.cause ?? 'time', startedAt, result, trace));
    // Pass pushed event data, lineage and human responses to the script.
    const first = { task: taskInfo(task), event: { id: event.id, at: event.at, attempts: event.attempts,
      ...(event.resumed ? { resumed: event.resumed } : {}),
      ...(event.data ? { data: event.data } : {}), ...(event.values ? { values: event.values } : {}),
      ...(event.rootId ? { rootId: event.rootId } : {}), ...(event.depth !== undefined ? { depth: event.depth } : {}) } };
    const deliver = settings.deliver?.sessionId ? settings.deliver : undefined;
    const capture: ScriptCapture = { recent: [], evidence: {} };
    let completed: ScriptOutcome | undefined;
    running.done = Promise.resolve().then(async (): Promise<ScriptOutcome> => {
      if (controller.signal.aborted || deps.closing()) return { result: 'retry', steps: [], aborted: true };
      // Deliver first if configured. Retry failed delivery before running commands. The delivery key prevents duplicate sends.
      if (deliver && deps.deliver && !(await deps.deliver(id, deliver, event))) return { result: 'retry', note: 'deliver-failed', steps: [], aborted: controller.signal.aborted };
      // Skip commands after stop or shutdown during delivery. Saving claimed must never reopen a stopped event.
      if (controller.signal.aborted || deps.closing()) return { result: 'retry', steps: [], aborted: true };
      // For timed events, persist claimed just before starting a nonrepeatable command. Earlier exits resume delivery with the same request ID on restart.
      if (event.scheduled) deps.actions.updateEvent({ ...event, claimed: true });
      return deps.run({ scheduleId: id, eventId: event.id, command: settings.command, cwd: task.cwd, idleSeconds: settings.idleSeconds, dryRun: false,
        first, capture, signal: controller.signal, progress: progress => { if (slot.running === running) slot.progress = progress; } });
    })
      .then(outcome => {
        if (!outcome || closed || slot.gen !== gen || outcome.aborted) return;
        completed = outcome;
        settle(id, event, settings, task, outcome);
        // Map unchanged to empty so the list shows the no-news indicator.
        recordRun(outcome.timedOut ? 'timeout' : outcome.result === 'retry' ? 'fail' : outcome.result === 'unchanged' ? 'empty' : 'ok', runTrace(outcome));
      })
      .catch(error => {
        deps.reportError(error);
        // Close on runner exceptions to prevent immediate reruns. Retry only persistence on save failure.
        if (!closed && slot.gen === gen) {
          const { nextAt: _n, ...rest } = event;
          slot.unsaved = { event: { ...rest, state: 'closed', result: 'retry', attempts: event.attempts + 1, note: 'failed', closedAt: new Date().toISOString() }, finish: false };
          commit(id, slot);
          recordRun('fail', runTrace({ ...capture, ...completed, result: 'retry', steps: completed?.steps ?? [], aborted: false }, true));
        }
      })
      .finally(() => {
        if (slot.running === running) { slot.running = undefined; slot.progress = undefined; }
        const missed = slot.woken === slot.gen;
        slot.woken = undefined;
        if (slot.gen === gen && !deps.task(id)?.enabled) taskOpsExchange.releaseNative(id);
        if (slot.gen === gen || missed) guard(() => pump(id));
        deps.releaseIdle(id);
        changed();
      });
    changed();
  }

  function settle(id: string, event: TaskEvent, settings: TaskActionSettings, task: ActionTask, outcome: ScriptOutcome): void {
    const slot = slotOf(id);
    const note = outcome.note;
    const { nextAt: _n, needs: _needs, closedAt: _closedAt, resumed: _resumed, ...base } = event;
    const next: TaskEvent = { ...base, attempts: event.attempts + 1, result: outcome.result, ...(note ? { note } : {}), state: 'closed', closedAt: new Date().toISOString() };
    if (!note) delete next.note;
    let done = false;
    let judge: NonNullable<Slot['unsaved']>['judge'];
    // After retry exhaustion, notify and request AI repair as for judge.
    // resumeJudge enforces aiDailyMax.
    // For deliver-failed the script never started, so only notify and skip AI.
    const exhausted = outcome.result === 'retry' && next.attempts > settings.retryMax && outcome.note !== 'deliver-failed';
    if (outcome.result === 'done') {
      done = true;
      guard(() => deps.record({ actor: { kind: 'task', scheduleId: id, runId: event.id }, action: 'task-done', target: id, result: 'done', effectKey: `${id}:task-done:${event.id}` }));
    } else if (outcome.result === 'judge' || exhausted) {
      if (exhausted) {
        // Close with result retry and pass the closed event to resumeJudge.
        // recoverSchedules skips retry events. Exhaustion missed during restart triggers AI when retries run out again in a later cycle.
        // Allow task-run-retry. Keep notes such as stderr tails in details only.
        guard(() => deps.notify(id, wire('wireWork.taskRun.retryExhausted', { count: settings.retryMax, note: '' })));
      }
      const { read, firstShot, shot } = outcome.evidence ?? {};
      const recent = outcome.recent?.at(-1);
      const last = recent ?? outcome.steps.at(-1);
      const lines = [wire('wireWork.taskRun.judgeTask', { name: task.name })];
      if (exhausted) lines.push(wire('wireWork.taskRun.judgeRetryExhausted', { count: settings.retryMax }));
      if (task.url) lines.push(wire('wireWork.taskRun.judgeStartUrl', { url: task.url }));
      if (read) lines.push(wire('wireWork.taskRun.judgeReadUrl', { url: read.url }));
      if (read?.text) lines.push(wire('wireWork.taskRun.judgeReadText', { text: read.text }));
      if (firstShot && firstShot !== shot) lines.push(wire('wireWork.taskRun.judgeFirstShot', { path: firstShot }));
      if (shot) lines.push(wire('wireWork.taskRun.judgeShot', { path: shot }));
      if (last && !last.ok) lines.push(wire('wireWork.taskRun.judgeFailedStep', { n: recent?.n ?? outcome.steps.length, op: last.op, detail: last.detail }));
      if (note) lines.push(wire('wireWork.taskRun.judgeNote', { note }));
      judge = { eventId: event.id, lines };
    } else if (outcome.result === 'human') {
      // Persist the human wait on the event and retain the task tab.
      // General notifications reach view-only remote windows. Send status only and expose script notes via permission-checked task-state-detail-get.
      next.state = 'waiting';
      delete next.closedAt;
      // Fields requested by the script. Once task-wait-answer supplies values, rerun this event once.
      if (outcome.needs?.length) next.needs = outcome.needs;
      slot.waiting = event.id;
      guard(() => deps.notify(id, wire('wireWork.taskRun.human', { note: '' })));
    } else if (outcome.result === 'retry') {
      // The judge branch above handles exhaustion except for deliver-failed, which closes here with notification only.
      if (next.attempts > settings.retryMax) {
        guard(() => deps.notify(id, wire('wireWork.taskRun.retryExhausted', { count: settings.retryMax, note: '' })));
      } else {
        // The pump sets the next timer after execution ends.
        const seconds = Math.min(settings.retryDelaySeconds * 3 ** (next.attempts - 1), TASK_ACTION_RANGES.retryDelaySeconds.max);
        next.state = 'pending';
        delete next.closedAt;
        next.nextAt = new Date(Date.now() + seconds * 1000).toISOString();
      }
    }
    // Commit the event before schedule completion.
    slot.unsaved = { event: next, finish: done, judge };
    commit(id, slot);
  }

  function stop(id: string): void {
    const slot = slots.get(id);
    cache.delete(id);
    // Also invalidate pending judge runs before acceptance.
    epochs.set(id, (epochs.get(id) ?? 0) + 1);
    if (slot) {
      slot.gen += 1;
      slot.running?.controller.abort();
      clearTimer(slot);
    }
    taskOpsExchange.releaseNative(id);
    if (!closed) guard(() => { deps.actions.closeEvents(id, ['pending'], 'stopped'); });
    if (slot) closeUnsaved(id, slot, ['pending'], 'stopped');
  }

  /** Save this event for a fresh run and check the queue. */
  function rerun(id: string, event: TaskEvent): void {
    const { nextAt: _n, claimed: _c, judgeVoid: _v, ...rest } = event;
    deps.actions.updateEvent({ ...rest, state: 'pending', attempts: 0, cause: 'manual' });
    pump(id);
  }

  /** Resume or retry after human input. Clear in-memory waits first to prevent tab closure from triggering another run. */
  function comeBack(id: string, slot: Slot, actor: EffectActor): void {
    const waitingId = slot.waiting;
    slot.waiting = undefined;
    deps.returnTab(id);
    guard(() => deps.record({ actor, action: 'task-resume', target: id, result: 'done' }));
    let head: TaskEvent | undefined;
    try { head = deps.actions.openEvent(id); } catch (error) { deps.reportError(error); }
    if (head && head.id === waitingId) rerun(id, { ...head, ...(actor.kind === 'person' ? { resumed: { by: 'person' as const, at: new Date().toISOString() } } : {}) });
    else pump(id);
    deps.releaseIdle(id);
    changed();
  }

  function remember(id: string, state: DryRunState): void {
    const list = (dryRuns.get(id) ?? []).filter(item => item.runId !== state.runId);
    list.push(state);
    dryRuns.set(id, list.slice(-DRY_RUN_KEEP));
  }

  const engine: ActionEngine = {
    state(id: string) {
      const slot = slots.get(id);
      return { running: Boolean(slot?.running), waiting: Boolean(slot?.waiting), ...(slot?.progress ? { progress: slot.progress } : {}) };
    },
    stop,
    detach(id: string): void {
      cache.set(id, null);
      epochs.set(id, (epochs.get(id) ?? 0) + 1);
      const slot = slots.get(id);
      if (!slot) { taskFramesExchange.release(id); return; }
      slot.gen += 1;
      slot.running?.controller.abort();
      clearTimer(slot);
      if (slot.waiting) deps.returnTab(id);
      slot.waiting = undefined;
      closeUnsaved(id, slot, ['pending', 'waiting'], 'action-removed');
      taskFramesExchange.release(id);
      changed();
    },
    /** Reserve the slot and acknowledge immediately. Run once in the background and expose results via dryRunGet. */
    dryRun(id: string): DryRunState {
      const settings = settingsOf(id);
      const task = deps.task(id);
      if (!settings || !task) throw new WireError(wire('wireWork.taskRun.noAction'));
      const slot = slotOf(id);
      // Block dry runs on unsaved results or locked paths such as project moves.
      if (closed || deps.closing() || slot.running || slot.waiting || slot.unsaved || blocked(task.cwd)) throw new WireError(wire('wireWork.taskRun.busy'));
      const runId = randomUUID();
      const nativeScope = `dry-run:${runId}:${id}`;
      const event = { id: runId, at: new Date().toISOString(), attempts: 0 };
      const controller = new AbortController();
      const gen = slot.gen;
      let end: () => void = () => undefined;
      // done resolves after slot.running clears.
      const running = { controller, eventId: event.id, cwd: task.cwd, done: new Promise<void>(resolve => { end = resolve; }) };
      slot.running = running;
      remember(id, { runId, status: 'running' });
      changed();
      // Keep late results only while the task owns this slot to avoid restoring deleted dryRuns. Generation changes indicate interruption.
      const keep = (state: DryRunState): void => {
        if (dryRuns.has(id) && slots.get(id) === slot) remember(id, slot.gen === gen ? state : { runId, status: 'failed', error: 'aborted' });
      };
      void Promise.resolve().then(() => deps.run({ scheduleId: id, eventId: event.id, command: settings.command, cwd: task.cwd, idleSeconds: settings.idleSeconds, dryRun: true, nativeScope,
        first: { task: taskInfo(task), event }, signal: controller.signal, progress: progress => { if (slot.running === running) slot.progress = progress; } }))
        .then(outcome => keep(outcome.aborted ? { runId, status: 'failed', error: 'aborted' }
          : { runId, status: 'done', report: { result: outcome.result, ...(outcome.note ? { note: outcome.note } : {}), steps: outcome.steps } }),
        error => keep({ runId, status: 'failed', error: error instanceof Error ? error.message : String(error) }))
        .finally(() => {
          if (slot.running === running) { slot.running = undefined; slot.progress = undefined; }
          taskOpsExchange.releaseNative(nativeScope);
          end();
          // Resume retries due during the dry run and new events, including current-generation wakeups.
          const missed = slot.woken === slot.gen;
          slot.woken = undefined;
          if (slot.gen === gen || missed) guard(() => pump(id));
          deps.releaseIdle(id);
          changed();
        });
      return { runId, status: 'accepted' };
    },
    dryRunGet(id: string, runId: string): DryRunState {
      return dryRuns.get(id)?.find(item => item.runId === runId) ?? { runId, status: 'unknown' };
    },
    /** Rerun the specified event or default to the first unfinished event, then the latest. */
    retry(id: string, actor: EffectActor, expected?: string): string {
      if (!settingsOf(id)) throw new WireError(wire('wireWork.taskRun.noAction'));
      const slot = slotOf(id);
      if (slot.running || slot.unsaved) throw new WireError(wire('wireWork.taskRun.busy'));
      const head = deps.actions.openEvent(id);
      const current = head ?? deps.actions.lastEvent(id);
      if (expected && head && head.id !== expected) throw new WireError(wire('wireWork.taskRun.busy'));
      const target = expected && expected !== current?.id ? deps.event(expected) : current;
      if (expected && (target?.scheduleId !== id || (slot.waiting && slot.waiting !== expected))) throw new WireError(wire('wireWork.taskRun.eventChanged'));
      const targetId = slot.waiting ?? target?.id;
      if (!targetId) throw new WireError(wire('wireWork.taskRun.noEvent'));
      if (slot.waiting) comeBack(id, slot, actor);
      else rerun(id, target!);
      return targetId;
    },
    /** End the human wait and restart the same event. */
    resume(id: string, actor: EffectActor): void {
      const slot = slots.get(id);
      if (!slot?.waiting) return;
      comeBack(id, slot, actor);
    },
    /** Show the waiting task's existing tab without changing its lease. */
    async show(id: string, actor: EffectActor): Promise<void> {
      const slot = slots.get(id);
      const task = deps.task(id);
      if (!slot?.waiting || !task) {
        if (task) guard(() => deps.record({ actor, action: 'task-handoff', target: id, result: 'failed' }));
        throw new WireError(wire('wireWork.taskRun.notWaiting'));
      }
      let shown = false;
      try { if (task.url) shown = await deps.showTab(id, task.name); }
      catch (error) { deps.reportError(error); }
      guard(() => deps.record({ actor, action: 'task-handoff', target: id, result: shown ? 'done' : 'failed' }));
      if (!shown) throw new WireError(wire(task.url ? 'wireWork.taskRun.showFailed' : 'wireWork.taskRun.noTab'));
    },
    /**
     * Save human responses and transition the same event to restart in a single write.
     * Reject a second submission because the event has left the waiting state, ensuring a single rerun.
     */
    answer(id: string, eventId: string, values: Record<string, string>, actor: EffectActor): void {
      if (!settingsOf(id)) throw new WireError(wire('wireWork.taskRun.noAction'));
      const slot = slotOf(id);
      if (slot.running || slot.unsaved) throw new WireError(wire('wireWork.taskRun.busy'));
      if (slot.waiting !== eventId) throw new WireError(wire('wireWork.taskRun.notWaiting'));
      // Rerunning after an answer also counts as resuming after human intervention.
      const resumed = actor.kind === 'person' ? { by: 'person' as const, at: new Date().toISOString() } : undefined;
      if (!deps.actions.answer(id, eventId, values, resumed)) throw new WireError(wire('wireWork.taskRun.notWaiting'));
      slot.waiting = undefined;
      deps.returnTab(id);
      guard(() => deps.record({ actor, action: 'task-wait-answer', target: id, result: 'done' }));
      pump(id);
      deps.releaseIdle(id);
      changed();
    },
  };

  return {
    engine,
    /** Check cached action settings for scheduled runs. */
    has(id: string): boolean { return Boolean(settingsOf(id)); },
    /** Check memory for a human wait that suspends observation. */
    held(id: string): boolean { return Boolean(slots.get(id)?.waiting); },
    /** Check memory for an active run or an earlier event still waiting or saving. */
    busy(id: string): boolean {
      const slot = slots.get(id);
      return Boolean(slot?.running || slot?.waiting || slot?.timer || slot?.unsaved);
    },
    /** Completion of an active action or dry run, or undefined. */
    acting(id: string): Promise<void> | undefined { return slots.get(id)?.running?.done; },
    /** Check for action or dry run children in this path, its ancestors or descendants. */
    runningWithin(path: string): boolean {
      return [...slots.values()].some(slot => slot.running !== undefined && (withinPath(path, slot.running.cwd) || withinPath(slot.running.cwd, path)));
    },
    /** Action settings may have changed. Reload on next access. */
    invalidate(id?: string): void { if (id) cache.delete(id); else cache.clear(); },

    /** Resume from the oldest unfinished event after a scheduled or manual trigger. */
    wake(id: string, manual = false): void {
      if (closed) return;
      guard(() => pump(id, manual));
    },

    /** On startup, preserve human waits and resume pending events and retries. Open fresh tabs. */
    start(): void {
      if (started || closed) return;
      started = true;
      for (const task of deps.tasks()) {
        guard(() => {
          if (!settingsOf(task.id)) return;
          const head = deps.actions.openEvent(task.id);
          if (!head) return;
          if (head.state === 'waiting') { slotOf(task.id).waiting = head.id; return; }
          // Close pending events left on completed or stopped tasks, e.g. after exiting immediately after saving completion.
          if (!task.enabled) { deps.actions.closeEvents(task.id, ['pending'], 'stopped'); return; }
          arm(task.id, Math.max(head.nextAt ? Date.parse(head.nextAt) : 0, Date.now() + BOOT_DELAY_MS));
        });
      }
    },

    /** On deletion, stop children and discard memory. The caller handles storage via store.actions.removeSchedule. */
    remove(id: string): void {
      stop(id);
      // Cancel save retries to prevent restoring deleted slots. The caller removes event rows.
      const slot = slots.get(id);
      if (slot) { clearTimer(slot); slot.unsaved = undefined; }
      // Track terminating children until exit for folder move checks and shutdown waits.
      const running = slot?.running;
      if (running) void running.done.finally(() => slots.delete(id));
      else slots.delete(id);
      dryRuns.delete(id);
    },

    /** The user closed the desktop view and returned control. */
    handoffClosed(id: string): void { guard(() => engine.resume(id, { kind: 'person', via: 'window' })); },

    /** On shutdown, stop children and clear timers. Preserve event state for restart. */
    close(): void {
      if (closed) return;
      closed = true;
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = undefined;
      for (const [id, slot] of slots) {
        slot.gen += 1;
        slot.running?.controller.abort();
        clearTimer(slot);
        // Try one final save of pending results. On failure the event reruns at startup.
        commit(id, slot);
      }
    },

    /** Task generation checked before accepting AI runs. */
    epoch(id: string): number { return epochs.get(id) ?? 0; },
    /** Share the observer's blocked path check for the runner's lifetime. No cleanup required. */
    useBlocked(check: (cwd: string) => boolean): void { blocked = check; },

    /** Active script completions to await on shutdown. */
    pending(): Promise<void>[] {
      return [...slots.values()].flatMap(slot => slot.running ? [slot.running.done] : []);
    },
  };
}

export type ActionRunner = ReturnType<typeof createActionRunner>;
