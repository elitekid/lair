// Common ingestion for pushed delegation completions, webhooks, task results and connector events.
// script.on defines triggers. Scripts select relevant events and detect absences via task-events.
// store_auto.pruv checks the key and the depth, per-cause and hourly limits and stores the event in one call.
// This module keeps the in-memory watcher index and acts on the stored outcome. Filtering through the index avoids database scans.
import { randomBytes } from 'node:crypto';
import type { ScriptTrigger } from '../../shared/schedules';
import type { TaskEvent } from '../../shared/task-actions';
import { wire, type WireText } from '../../shared/i18n/wire';
import { CONNECTOR_DOWN, type AutomationTables, type IngestOutcome } from '../store-automation';
import type { TaskIngest } from './action-types';

/** Source task from in-memory schedules. changedAt records the last save for disable and resume checks. */
export interface IngestTask { id: string; name: string; on: ScriptTrigger; enabled: boolean; changedAt: string }

/** One delegation completion. The store clips title and excerpt before this point. */
type Settled = Parameters<TaskIngest['delegationSettled']>[0];

export interface EventIngestDeps {
  task(id: string): IngestTask | undefined;
  tasks(): IngestTask[];
  tables: Pick<AutomationTables, 'ingest' | 'ingestWebhook' | 'catchUp' | 'webhookSecret' | 'saveWebhookSecret' | 'saveRuns' | 'trimConnectorDown'>;
  /** Wake the action runner. */
  wake(id: string): void;
  notify(id: string, notice: WireText): void;
  /** Invalidate cached runner summaries after writing connector outages directly to run history. */
  runsSaved(id: string): void;
  reportError(error: unknown): void;
}

const isSecret = (value: string | undefined): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function createEventIngest(deps: EventIngestDeps) {
  /** Delegation watcher task IDs. */
  const delegationWatchers = new Set<string>();
  /** Map target task IDs to IDs of tasks watching their results. */
  const taskWatchers = new Map<string, Set<string>>();
  /** Track each indexed target to remove old entries on reindexing. */
  const indexedTarget = new Map<string, string>();

  const guard = <T>(work: () => T, fallback: T): T => { try { return work(); } catch (error) { deps.reportError(error); return fallback; } };
  /** Contain errors so push handlers never throw. */
  const quietly = (work: () => void): void => { try { work(); } catch (error) { deps.reportError(error); } };

  /** Refresh one task's index on save or deletion. */
  function index(id: string): void {
    delegationWatchers.delete(id);
    const before = indexedTarget.get(id);
    if (before !== undefined) { taskWatchers.get(before)?.delete(id); if (!taskWatchers.get(before)?.size) taskWatchers.delete(before); indexedTarget.delete(id); }
    const on = deps.task(id)?.on;
    if (on?.source === 'delegation') delegationWatchers.add(id);
    if (on?.source === 'task') {
      const set = taskWatchers.get(on.scheduleId) ?? new Set<string>();
      set.add(id);
      taskWatchers.set(on.scheduleId, set);
      indexedTarget.set(id, on.scheduleId);
    }
  }

  const enabledTasks = (ids: Iterable<string>): IngestTask[] => [...ids].flatMap(id => deps.task(id) ?? []).filter(task => task.enabled);

  /** Wake the runner for stored events and announce newly reached limits, in storage order. One task's failure leaves the others. */
  function follow(outcomes: readonly IngestOutcome[]): void {
    for (const outcome of outcomes) quietly(() => {
      if (outcome.status === 'pending') deps.wake(outcome.task);
      else if (outcome.status === 'error') deps.reportError(outcome.error);
      else if (outcome.status === 'stopped' && outcome.limit) deps.notify(outcome.task, wire('wireWork.taskRun.chainStopped', { limit: outcome.limit }));
    });
  }

  /** Send one delegation completion to every delegation watcher. */
  function settle({ sessionId, delegationId, state, title, excerpt, requestId }: Settled): void {
    if (!delegationWatchers.size) return;
    const tasks = enabledTasks(delegationWatchers).filter(({ on }) => on.source === 'delegation' && (!on.sessionId || on.sessionId === sessionId)).map(task => task.id);
    if (!tasks.length) return;
    follow(deps.tables.ingest({ tasks, key: `deleg:${delegationId}`, data: { kind: 'delegation', sessionId, delegationId, state, ...(title ? { title } : {}), excerpt }, requestId }));
  }

  /** At startup, recover completions missed between status persistence and ingestion, while offline or before runner attachment. */
  function catchUp(): void {
    const watchers = enabledTasks(delegationWatchers).map(({ id, on, changedAt }) => ({ id, after: changedAt, ...(on.source === 'delegation' && on.sessionId ? { sessionId: on.sessionId } : {}) }));
    const sources = [...taskWatchers].flatMap(([source, ids]) => enabledTasks(ids).map(({ id, changedAt }) => ({ id, after: changedAt, source })));
    if (watchers.length || sources.length) follow(deps.tables.catchUp(watchers, sources));
  }

  const port: TaskIngest = {
    watchingDelegations: () => delegationWatchers.size > 0,
    delegationSettled(info) {
      quietly(() => settle(info));
    },
    webhook(scheduleId, secret, eventKey, body, contentType) {
      return guard((): 'accepted' | 'duplicate' | 'not-found' => {
        const task = deps.task(scheduleId);
        if (task?.on.source !== 'webhook') return 'not-found';
        const outcome = deps.tables.ingestWebhook(task, secret, eventKey, body, contentType);
        if (!outcome) return 'not-found';
        follow([outcome]);
        return outcome.status === 'error' ? 'not-found' : outcome.status === 'duplicate' ? 'duplicate' : 'accepted';
      }, 'not-found');
    },
    webhookSecret(scheduleId) {
      return guard(() => {
        if (deps.task(scheduleId)?.on.source !== 'webhook') return undefined;
        const stored = deps.tables.webhookSecret(scheduleId);
        if (isSecret(stored)) return stored;
        const fresh = randomBytes(32).toString('hex');
        deps.tables.saveWebhookSecret(scheduleId, fresh);
        return fresh;
      }, undefined);
    },
  };

  return {
    port,
    /** After starting the runner, build the index once and recover missed delegation completions and task results. */
    start(): void {
      for (const task of deps.tasks()) index(task.id);
      quietly(catchUp);
    },
    /** One task was saved or deleted. */
    sync(id: string): void { index(id); },

    /** After persisting a closed result, send task:<original event> with inherited lineage to each watcher. */
    actionClosed(event: TaskEvent): void {
      if (event.state !== 'closed' || !event.result) return;
      const watchers = taskWatchers.get(event.scheduleId);
      if (!watchers?.size) return;
      const { id, scheduleId, result } = event;
      const tasks = enabledTasks(watchers).map(task => task.id);
      if (tasks.length) quietly(() => follow(deps.tables.ingest({ tasks, key: `task:${id}`, data: { kind: 'task', scheduleId, eventId: id, result },
        cause: { id, rootId: event.rootId ?? id, depth: event.depth ?? 0 } })));
    },

    /** One connector JSON line. */
    connectorLine(id: string, item: { id: string; data: unknown }): void {
      const task = deps.task(id);
      if (task?.on.source !== 'connector' || !task.enabled) return;
      quietly(() => follow(deps.tables.ingest({ tasks: [id], key: `conn:${item.id}`, data: { kind: 'connector', id: item.id, data: item.data } })));
    },

    /**
     * On launch, trim previously scheduled downtime to now so healthy periods remain observable.
     */
    connectorStarted(id: string, at: number): void {
      quietly(() => deps.tables.trimConnectorDown(id, new Date(at).toISOString()));
    },

    /**
     * Record connector downtime through restart as an observation gap. Reusing run.id extends only the end time.
     * The phone contract lacks a gap outcome. Use fail with CONNECTOR_DOWN so task-events reports the unobserved interval.
     */
    connectorDown(id: string, run: { id: string; from: number; to: number }): void {
      quietly(() => {
        if (deps.task(id)?.on.source !== 'connector') return;
        deps.tables.saveRuns([{ id: run.id, scheduleId: id, startedAt: new Date(run.from).toISOString(), endedAt: new Date(Math.max(run.from, run.to)).toISOString(),
          result: 'fail', exitCode: null, outputHash: CONNECTOR_DOWN, outputHead: '', count: 1, mergedTicks: 0, cause: 'time' }]);
        deps.runsSaved(id);
      });
    },
  };
}

export type EventIngest = ReturnType<typeof createEventIngest>;
