// Local command task runner without AI.
// One timer covers the next observation, write or UI notification across tasks. One in-memory lease per task prevents concurrent runs.
// Ticks skip database reads. Write on result changes, every 30 seconds, gaps, stops, sleep and shutdown.
import { createHash, randomUUID } from 'node:crypto';
import type { AutoGapCause, AutoRunCause, AutoRunResult, ScheduleLocalState, ScheduleScript } from '../../shared/schedules';
import { AUTO_GAP_LIMIT, AUTO_RUN_LIMIT, EFFECT_LIMIT, type AutoRunRow, type EffectRow, type AutomationTables } from '../store-automation';
import { prepareEffect, type EffectRecorder } from './effect-gate';
import { withinPath } from '../path-compare';

/** Disk flush interval for repeated results. */
const FLUSH_MS = 30_000;
/** Minimum UI notification interval. */
const NOTIFY_MS = 5_000;
/** Treat delays beyond this threshold or two periods as suspension. */
const STALL_MIN_MS = 10_000;
/** Assume wake after this delay if sleep was cancelled or wake never arrived. Actual sleep defers execution until wake. */
const SUSPEND_FALLBACK_MS = 60_000;

export interface LocalTask { kind: 'local' | 'script'; script?: ScheduleScript; id: string; command: string; timeoutSeconds: number; cwd: string; seconds?: number; enabled: boolean; /** One-shot occurrence consumed and complete, distinct from pause. */ consumed?: true }

export interface Observation { result: AutoRunResult; hash: string; head: string; exitCode?: number; aborted?: boolean; restoreFolder?: boolean }
export interface LocalRunnerDeps {
  /** Whether to retain the tab awaiting human input. */
  held(id: string): boolean;
  /** Completion of an action or dry run sharing the tab, or undefined. */
  acting(id: string): Promise<void> | undefined;
  observe(task: LocalTask, signal: AbortSignal, cause: AutoRunCause): Promise<Observation | undefined>;
  release(id?: string): void;
  /** Current saved local task, or undefined for missing or nonlocal tasks. */
  task(id: string): LocalTask | undefined;
  tasks(): LocalTask[];
  tables: Pick<AutomationTables, 'saveRuns' | 'addGap' | 'runnerSummary' | 'removeSchedule' | 'updateEffectResult'>;
  recordEffect: EffectRecorder;
  /** Check for management or maintenance locks blocking commands here. */
  blocked(cwd: string): boolean;
  closing(): boolean;
  changed(): void;
  /** Recreate the app's neutral directory if shell launch fails. */
  restoreFolder(cwd: string): Promise<void>;
  reportError(error: unknown): void;
}

interface TaskState {
  spec: LocalTask;
  /** Increment on edits and stops. Discard older results. */
  gen: number;
  running?: { controller: AbortController; done: Promise<void>; cwd: string };
  pending?: AutoRunCause;
  merged: number;
  /** Next scheduled grid time in ms. */
  next: number;
  /** Last time this task was handled in ms, marking the gap start. */
  seenAt: number;
  stallAt?: number;
  /** Row grouping consecutive identical results. */
  current?: AutoRunRow;
  unsaved: Map<string, AutoRunRow>;
  effects: EffectRow[];
  lastAt?: string;
  lastResult?: AutoRunResult;
  gapCount: number;
  lastGap?: { from: string; to: string; cause: AutoGapCause };
  requestId?: string;
  /** Cached persisted summary for lists. Invalidate on task row writes. */
  saved?: ReturnType<AutomationTables['runnerSummary']>;
}

const effectResult = (result: AutoRunResult): EffectRow['result'] => result === 'timeout' ? 'unknown' : result === 'fail' ? 'failed' : 'done';
const iso = (at: number): string => new Date(at).toISOString();
const periodOf = (task: TaskState): number => (task.spec.seconds ?? Infinity) * 1000;
const sameSpec = (a: LocalTask, b: LocalTask): boolean => a.kind === b.kind && a.script?.url === b.script?.url && a.script?.profile === b.script?.profile && Boolean(a.script?.on) === Boolean(b.script?.on) && a.command === b.command && a.timeoutSeconds === b.timeoutSeconds && a.cwd === b.cwd && a.seconds === b.seconds;
/** Advance next past now on the grid, skipping missed slots. */
const gridAfter = (next: number, period: number, now: number): number => next > now ? next : next + (Math.floor((now - next) / period) + 1) * period;

export function createLocalRunner(deps: LocalRunnerDeps) {
  const states = new Map<string, TaskState>();
  /** Scan enabled periodic tasks with second intervals, excluding event-only tasks. Others only write history. */
  const timed = new Set<TaskState>();
  const track = (task: TaskState): void => { if (task.spec.enabled && !task.spec.script?.on && task.spec.seconds !== undefined) timed.add(task); else timed.delete(task); };
  const leases = new Map<string, NonNullable<TaskState['running']>>();
  let dirty = false;
  let timer: NodeJS.Timeout | undefined;
  let armedFor: number | undefined;
  let flushAt: number | undefined;
  let notifyAt: number | undefined;
  let notifiedAt = 0;
  let suspendedAt: number | undefined;
  let started = false;
  let closed = false;
  let writeFailed = false;
  let arming = false;

  function guard(work: () => void): void {
    try { work(); } catch (error) { deps.reportError(error); }
  }

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    armedFor = undefined;
  }

  /** Coalesce timer resets per batch to avoid quadratic work across tasks. */
  function arm(): void {
    if (closed || arming) return;
    arming = true;
    queueMicrotask(() => { arming = false; rearm(); });
  }

  function rearm(): void {
    if (closed || suspendedAt !== undefined) return;
    const now = Date.now();
    let target = Math.min(flushAt ?? Infinity, notifyAt ?? Infinity);
    for (const task of timed) {
      // After a backward clock shift, bring the next tick within one period.
      if (task.next - now > periodOf(task)) task.next = now + periodOf(task);
      target = Math.min(target, task.next);
    }
    if (target === armedFor) return;
    clearTimer();
    if (target === Infinity) return;
    armedFor = target;
    timer = setTimeout(onTimer, Math.max(0, target - now));
    timer.unref();
  }

  function onTimer(): void {
    timer = undefined;
    armedFor = undefined;
    if (closed || suspendedAt !== undefined) return;
    const now = Date.now();
    for (const task of timed) {
      if (task.next > now) continue;
      guard(() => {
        const period = periodOf(task);
        const stalled = now - task.next > Math.max(2 * period, STALL_MIN_MS);
        task.next = gridAfter(task.next, period, now);
        if (stalled) { task.stallAt = now; addGap(task, task.seenAt, now, 'stall'); }
        task.seenAt = now;
        request(task, stalled ? 'resume' : 'time');
      });
    }
    if (flushAt !== undefined && now >= flushAt) flushAll();
    if (notifyAt !== undefined && now >= notifyAt) notify();
    arm();
  }

  function markDirty(): void {
    dirty = true;
    notify();
    arm();
  }

  function notify(): void {
    if (!dirty) return;
    const now = Date.now();
    if (now - notifiedAt < NOTIFY_MS) { notifyAt = notifiedAt + NOTIFY_MS; return; }
    dirty = false;
    notifiedAt = now;
    notifyAt = undefined;
    guard(() => deps.changed());
  }

  function flush(task: TaskState): void {
    if (!task.unsaved.size && !task.effects.length) return;
    try {
      deps.tables.saveRuns([...task.unsaved.values()], task.effects);
      task.saved = undefined;
      task.unsaved.clear();
      task.effects = [];
      markDirty();
      writeFailed = false;
    } catch (error) {
      // Retry failed writes later, cap queued rows at the retention limit and notify only once.
      while (task.unsaved.size > AUTO_RUN_LIMIT) task.unsaved.delete(task.unsaved.keys().next().value!);
      if (task.effects.length > EFFECT_LIMIT) task.effects.splice(0, task.effects.length - EFFECT_LIMIT);
      flushAt ??= Date.now() + FLUSH_MS;
      if (!writeFailed) deps.reportError(error);
      writeFailed = true;
    }
  }

  function flushAll(): void {
    flushAt = undefined;
    for (const task of states.values()) flush(task);
  }

  /** Flush earlier history and break grouping with one gap row so the next observation starts fresh. */
  function addGap(task: TaskState, from: number, to: number, cause: AutoGapCause): void {
    flush(task);
    task.current = undefined;
    deps.tables.addGap({ id: randomUUID(), scheduleId: task.spec.id, fromAt: iso(from), toAt: iso(to), missed: Math.max(0, Math.floor((to - from) / periodOf(task))), cause, recordedAt: iso(Date.now()) });
    task.saved = undefined;
    task.gapCount = Math.min(task.gapCount + 1, AUTO_GAP_LIMIT);
    task.lastGap = { from: iso(from), to: iso(to), cause };
    markDirty();
  }

  /** Request an observation. If busy, set pending and count timer ticks as coalesced. */
  function request(task: TaskState, cause: AutoRunCause): void {
    if (leases.has(task.spec.id)) {
      if (cause === 'time') task.merged += 1;
      if (cause !== 'time' || !task.pending) task.pending = cause;
      return;
    }
    start(task, cause);
  }

  function start(task: TaskState, cause: AutoRunCause, claim?: () => string | undefined): void {
    if (closed || deps.closing()) return;
    if (leases.has(task.spec.id)) {
      task.pending = cause;
      return;
    }
    const spec = deps.task(task.spec.id);
    if (!spec || spec.script?.on || deps.blocked(spec.cwd)) return;
    const controller = new AbortController();
    const gen = task.gen;
    const startedAt = Date.now();
    const running = { controller, cwd: spec.cwd, done: Promise.resolve() };
    task.running = running;
    leases.set(spec.id, running);
    let effectId: string | undefined;
    running.done = Promise.resolve().then(() => {
      if (controller.signal.aborted || deps.closing()) return;
      effectId = claim?.();
      if (claim && !effectId) return;
      return deps.observe(spec, controller.signal, cause);
    })
      .then(outcome => {
        if (!outcome) return;
        const completedEffect = effectId;
        if (completedEffect && !outcome.aborted) guard(() => deps.tables.updateEffectResult(completedEffect, effectResult(outcome.result)));
        finish(task, gen, spec, cause, startedAt, outcome, effectId);
      })
      .catch(error => deps.reportError(error))
      .finally(() => {
        task.running = undefined;
        leases.delete(spec.id);
        const active = states.get(spec.id);
        const waiting = active?.pending;
        if (active) active.pending = undefined;
        if (active && waiting && (suspendedAt === undefined || waiting === 'manual')) guard(() => start(active, waiting));
        releaseIdle(spec.id);
        arm();
      });
  }

  /** Release a disabled task's desktop view once periodic work, scripts, dry runs and human waits finish. */
  function releaseIdle(id: string): void {
    const task = states.get(id);
    // Retain tabs awaiting human input. Recheck shared tabs once the action ends.
    if (!task || closed || task.spec.enabled || !task.spec.script?.url || leases.has(id) || deps.held(id) || deps.acting(id)) return;
    guard(() => deps.release(id));
  }

  function finish(task: TaskState, gen: number, spec: LocalTask, cause: AutoRunCause, startedAt: number, outcome: Observation, effectId?: string): void {
    if (closed || states.get(spec.id) !== task) return;
    if (gen === task.gen && !outcome.aborted) {
      guard(() => record(task, spec, cause, startedAt, outcome, effectId));
      if (outcome.restoreFolder) void deps.restoreFolder(spec.cwd).catch(() => undefined);
    }
  }

  function record(task: TaskState, spec: LocalTask, cause: AutoRunCause, startedAt: number, outcome: Observation, effectId?: string): void {
    const { result, hash, head } = outcome;
    const exitCode = outcome.exitCode ?? null;
    const endedAt = iso(Date.now());
    const changed = task.lastResult !== result;
    let row = task.current;
    if (row && row.result === result && row.outputHash === hash && row.outputHead === head && row.exitCode === exitCode) {
      row.endedAt = endedAt;
      row.count += 1;
      row.mergedTicks += task.merged;
    } else {
      row = { id: randomUUID(), scheduleId: spec.id, startedAt: iso(startedAt), endedAt, result, exitCode, outputHash: hash, outputHead: head, count: 1, mergedTicks: task.merged, cause };
      task.current = row;
      if (spec.kind === 'local' && !effectId) task.effects.push(prepareEffect({
        actor: { kind: 'task', scheduleId: spec.id, runId: row.id }, action: 'local-command', target: spec.id,
        args: { seconds: spec.seconds, timeoutSeconds: spec.timeoutSeconds, exitCode },
        result: effectResult(result), effectKey: row.id,
      }));
    }
    task.merged = 0;
    task.unsaved.set(row.id, row);
    task.lastAt = endedAt;
    task.lastResult = result;
    if (changed) flush(task);
    // Notify on grouped writes for identical results because the UI reads only saved history.
    else flushAt ??= Date.now() + FLUSH_MS;
  }

  /** Interrupt running commands and flush history. Retain leases until interrupted commands exit.
   * Pauses and edits preserve tabs awaiting input. Deletion always releases them via gone. */
  function halt(task: TaskState, gone = false): void {
    task.gen += 1;
    task.pending = undefined;
    task.merged = 0;
    task.running?.controller.abort();
    if (gone || !deps.held(task.spec.id)) deps.release(task.spec.id);
    flush(task);
    task.current = undefined;
  }

  function register(spec: LocalTask): TaskState {
    const saved = deps.tables.runnerSummary(spec.id);
    const { run, gap, gapCount } = saved;
    const now = Date.now();
    const task: TaskState = { spec, gen: 0, merged: 0, next: now + (spec.seconds ?? Infinity) * 1000, seenAt: now, unsaved: new Map(), effects: [], gapCount, saved,
      ...(run ? { lastAt: run.endedAt, lastResult: run.result } : {}), ...(gap ? { lastGap: { from: gap.fromAt, to: gap.toAt, cause: gap.cause } } : {}) };
    states.set(spec.id, task);
    track(task);
    return task;
  }

  /** Start a new grid now and observe once. */
  function begin(task: TaskState): void {
    const now = Date.now();
    task.next = now + periodOf(task);
    task.seenAt = now;
    if (task.running) task.pending = 'time';
    else start(task, 'time');
  }

  /** On wake, record one sleep gap and observe once. Merge overlapping wake and delay detection. */
  function wake(): void {
    const since = suspendedAt;
    suspendedAt = undefined;
    const now = Date.now();
    for (const task of timed) {
      guard(() => {
        const period = periodOf(task);
        const covered = task.stallAt !== undefined && task.stallAt >= (since ?? now - 60_000);
        // Without a sleep event, require the delay threshold even for repeated wake messages.
        const missed = since !== undefined || now - task.seenAt > Math.max(2 * period, STALL_MIN_MS);
        task.next = gridAfter(task.next, period, now);
        if (!covered && missed) {
          addGap(task, task.seenAt, now, 'sleep');
          request(task, 'resume');
        }
        task.seenAt = now;
      });
    }
    arm();
  }

  return {
    releaseIdle,
    /** Record the actual result at script completion independently of periodic event creation. */
    /** Preserve the interrupted run's trace JSON at the start of the record. */
    recordScript(id: string, cause: AutoRunCause, startedAt: number, result: AutoRunResult, trace?: string): void {
      const task = states.get(id);
      if (closed || task?.spec.kind !== 'script') return;
      record(task, task.spec, cause, startedAt, { result, hash: trace ? createHash('sha1').update(trace).digest('hex') : '', head: trace ?? '' });
      arm();
    },

    /** After external writes such as connector outages, invalidate summaries and notify open details to reload. */
    savedElsewhere(id: string): void {
      const task = states.get(id);
      if (closed || !task) return;
      task.saved = undefined;
      markDirty();
    },

    /** Once at startup, record one app-off gap since each enabled task's last record and observe once. */
    start(): void {
      if (started || closed) return;
      started = true;
      for (const spec of deps.tasks()) {
        guard(() => {
          const task = register(spec);
          if (!timed.has(task)) return;
          const last = Math.max(...[task.lastAt, task.lastGap?.to].map(at => at ? Date.parse(at) : 0));
          if (last > 0) addGap(task, last, Date.now(), 'app-off');
          request(task, 'boot');
        });
      }
      arm();
    },

    /** Apply creation, edits, pause or resume after saving. Remove nonlocal tasks while retaining history. */
    sync(id: string): void {
      if (!started || closed) return;
      guard(() => {
        const spec = deps.task(id);
        const task = states.get(id);
        if (!spec) {
          if (task) { halt(task, true); states.delete(id); timed.delete(task); }
        } else if (!task) {
          const added = register(spec);
          if (timed.has(added)) begin(added);
        } else if (spec.consumed && sameSpec(task.spec, spec)) {
          // Completing a consumed occurrence leaves active manual runs intact.
          task.spec = spec;
          track(task);
        } else if (!sameSpec(task.spec, spec) || task.spec.enabled !== spec.enabled || task.spec.consumed !== spec.consumed) {
          // Pausing after consumption still interrupts remaining manual runs.
          halt(task);
          task.spec = spec;
          track(task);
          if (timed.has(task)) begin(task);
        }
      });
      arm();
    },

    /** On schedule deletion, interrupt commands and delete run and gap history. */
    remove(id: string): void {
      const task = states.get(id);
      if (task) {
        task.unsaved.clear();
        halt(task, true);
        states.delete(id);
        timed.delete(task);
      }
      guard(() => deps.tables.removeSchedule(id));
      arm();
    },

    /** Keep acceptance records for local occurrences saved by minute ticks until a slot is available. */
    runScheduled(id: string, cause: AutoRunCause, claim: () => string | undefined): void {
      const task = states.get(id);
      if (task && !leases.has(id) && suspendedAt === undefined) start(task, cause, claim);
    },

    gapSaved(id: string): void {
      const task = states.get(id);
      if (!task) return;
      flush(task);
      task.current = undefined;
      task.saved = undefined;
    },

    /** Run once per requestId, even for paused tasks. */
    runNow(id: string, requestId?: string): void {
      const task = states.get(id);
      if (!task || closed || task.spec.script?.on || (requestId !== undefined && task.requestId === requestId)) return;
      task.requestId = requestId;
      guard(() => request(task, 'manual'));
      arm();
    },

    /** During desktop sleep, keep only the fallback wake timer. arm clears it when rescheduling. */
    power(state: 'suspend' | 'resume', at?: number): void {
      if (closed) return;
      if (state === 'resume') { wake(); return; }
      suspendedAt ??= at ?? Date.now();
      clearTimer();
      flushAll();
      timer = setTimeout(() => { timer = undefined; if (!closed && suspendedAt !== undefined) guard(wake); }, SUSPEND_FALLBACK_MS);
      timer.unref();
    },

    /** Lists and details read only saved rows. */
    state(id: string): ScheduleLocalState | undefined {
      const task = states.get(id);
      if (!task) return undefined;
      const { run, gap, gapCount } = task.saved ??= deps.tables.runnerSummary(id);
      return { running: leases.has(id), ...(run ? { lastAt: run.endedAt, lastResult: run.result } : {}),
        gapCount, ...(gap ? { lastGap: { from: gap.fromAt, to: gap.toAt, cause: gap.cause } } : {}) };
    },

    runningWithin(path: string): boolean {
      for (const running of leases.values()) if (withinPath(path, running.cwd) || withinPath(running.cwd, path)) return true;
      return false;
    },

    /** On shutdown, clear timers, interrupt commands and flush remaining records. */
    close(): void {
      if (closed) return;
      closed = true;
      clearTimer();
      for (const running of leases.values()) running.controller.abort();
      deps.release();
      flushAll();
      notifyAt = undefined;
      if (dirty) {
        dirty = false;
        guard(() => deps.changed());
      }
    },

    /** Active command completions to await on shutdown. */
    pending(): Promise<void>[] {
      return [...leases.values()].map(running => running.done);
    },
  };
}
