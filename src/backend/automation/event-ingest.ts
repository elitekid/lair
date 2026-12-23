// Common ingestion for pushed delegation completions, webhooks, task results and connector events.
// script.on defines triggers. Scripts select relevant events and detect absences via task-events.
// Populate causeId, rootId and depth. Check depth, per-cause and hourly limits before creating action events.
// store-automation addTaskEvent persists the event and deduplication key atomically. Filter tasks via an in-memory index to avoid database scans.
import { hash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ScriptTrigger } from '../../shared/schedules';
import { TASK_CHAIN_DEFAULTS, TASK_EVENT_LIMITS, type TaskActionSettings, type TaskChainLimits, type TaskEvent, type TaskEventData } from '../../shared/task-actions';
import { wire, type WireText } from '../../shared/i18n/wire';
import { CONNECTOR_DOWN, type AutomationTables } from '../store-automation';
import type { TaskIngest } from './action-types';
import { prepareEffect } from './effect-gate';

const EXCERPT_MAX = 8000;
const TITLE_MAX = 300;
const HOUR_MS = 3600_000;

/** Source task from in-memory schedules. changedAt records the last save for disable and resume checks. */
export interface IngestTask { id: string; name: string; on: ScriptTrigger; enabled: boolean; changedAt: string }

type Cause = { id: string; rootId?: string; depth?: number };
export type PushResult = { status: 'accepted' | 'duplicate'; id: string } | { status: 'stopped' | 'off' };
/** One delegation completion. Only startup recovery uses at (completedAt). */
type Settled = Parameters<TaskIngest['delegationSettled']>[0] & { at?: string };

export interface EventIngestDeps {
  task(id: string): IngestTask | undefined;
  tasks(): IngestTask[];
  tables: Pick<AutomationTables, 'addTaskEvent' | 'stopTaskEvent' | 'hasEventKey' | 'knownEventKeys' | 'taskEvent' | 'eventCountSince' | 'rootEventCount'
    | 'delivery' | 'webhookSecret' | 'saveWebhookSecret' | 'closedEvents' | 'saveRuns' | 'trimConnectorDown'>;
  /** Recover delegations completed after since in completion order (readSettledDelegations in store-delegations). */
  settledDelegations(since: string): Settled[];
  /** Cached runner settings. Without actions, record only closed events. */
  settings(id: string): TaskActionSettings | undefined;
  /** Wake the action runner. */
  wake(id: string): void;
  notify(id: string, notice: WireText): void;
  /** Invalidate cached runner summaries after writing connector outages directly to run history. */
  runsSaved(id: string): void;
  reportError(error: unknown): void;
}

const sha256 = (text: string): string => hash('sha256', text, 'hex');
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

  /**
   * At a chain limit, atomically consume the event key and record one effect per task and root cause. Notify only for new effects.
   * Consuming the key prevents startup recovery from replaying this event.
   */
  function stopped(task: IngestTask, key: string, rootId: string, depth: number, limit: 'depth' | 'root' | 'hour', chain: TaskChainLimits): void {
    const root = deps.tables.taskEvent(rootId);
    const effect = prepareEffect({
      actor: { kind: 'task', scheduleId: task.id }, action: 'chain-stopped', target: rootId, result: 'done', effectKey: `chain-stopped:${task.id}:${rootId}`,
      args: { limit, depth, maxDepth: chain.maxDepth, maxPerRoot: chain.maxPerRoot, maxPerHour: chain.maxPerHour,
        ...(root ? { rootKind: root.data?.kind, rootAt: root.at, rootDepth: root.depth ?? 0 } : {}) },
    });
    const added = deps.tables.stopTaskEvent(task.id, key, effect);
    const value = limit === 'depth' ? chain.maxDepth : limit === 'root' ? chain.maxPerRoot : chain.maxPerHour;
    if (added) deps.notify(task.id, wire('wireWork.taskRun.chainStopped', { limit: `${limit} ${value}` }));
  }

  /**
   * Insert an event inheriting the cause's rootId or its ID as fallback, with depth incremented by one.
   * For actions, check limits, insert as pending and wake the runner. Otherwise record a closed event.
   */
  function push(task: IngestTask, data: TaskEventData, key: string, cause?: Cause): PushResult {
    if (!task.enabled) return { status: 'off' };
    if (deps.tables.hasEventKey(task.id, key)) return { status: 'duplicate', id: '' };
    const id = randomUUID();
    const depth = cause ? (cause.depth ?? 0) + 1 : 0;
    const rootId = cause ? cause.rootId ?? cause.id : id;
    const settings = deps.settings(task.id);
    const now = Date.now();
    if (settings) {
      const chain = settings.chain ?? TASK_CHAIN_DEFAULTS;
      const limit = depth > chain.maxDepth ? 'depth' as const
        : cause && deps.tables.rootEventCount(rootId) + 1 > chain.maxPerRoot ? 'root' as const
          : deps.tables.eventCountSince(task.id, new Date(now - HOUR_MS).toISOString()) + 1 > chain.maxPerHour ? 'hour' as const : undefined;
      if (limit) { stopped(task, key, rootId, depth, limit, chain); return { status: 'stopped' }; }
    }
    const stamp = new Date(now).toISOString();
    const event: TaskEvent = { id, scheduleId: task.id, at: stamp, data, key, rootId, depth, ...(cause ? { causeId: cause.id } : {}),
      attempts: 0, ...(settings ? { state: 'pending' as const } : { state: 'closed' as const, note: 'no-action', closedAt: stamp }) };
    const saved = deps.tables.addTaskEvent(event);
    if (!saved.fresh) return { status: 'duplicate', id: saved.id };
    if (settings) deps.wake(task.id);
    return { status: 'accepted', id };
  }

  /** Send one delegation completion to one watcher. */
  function settleTo(task: IngestTask, info: Settled, cause: Cause | undefined): void {
    if (task.on.source !== 'delegation') return;
    if (task.on.sessionId && task.on.sessionId !== info.sessionId) return;
    quietly(() => { push(task, { kind: 'delegation', sessionId: info.sessionId, delegationId: info.delegationId, state: info.state,
      ...(info.title ? { title: info.title.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}), excerpt: String(info.excerpt ?? '').slice(0, EXCERPT_MAX).replace(/[\uD800-\uDBFF]$/, '') }, `deleg:${info.delegationId}`, cause); });
  }

  /** Inherit lineage when watcher delivery triggered the delegating run so limits also cover cycles with new IDs. */
  function causeOf(info: Settled): Cause | undefined {
    const delivered = info.requestId ? deps.tables.delivery(info.requestId) : undefined;
    return delivered ? { id: delivered.eventId, rootId: delivered.rootId, depth: delivered.depth } : undefined;
  }

  /** Send one delegation completion to every delegation watcher. */
  function settle(info: Settled): void {
    if (!delegationWatchers.size) return;
    const cause = causeOf(info);
    for (const watcherId of delegationWatchers) {
      const task = deps.task(watcherId);
      if (task) settleTo(task, info, cause);
    }
  }

  /** Forward a closed action to one watcher as task:<original event> with inherited lineage. */
  function resultTo(task: IngestTask, event: TaskEvent): void {
    if (event.state !== 'closed' || !event.result) return;
    if (task.on.source !== 'task' || task.on.scheduleId !== event.scheduleId) return;
    const result = event.result;
    quietly(() => { push(task, { kind: 'task', scheduleId: event.scheduleId, eventId: event.id, result }, `task:${event.id}`,
      { id: event.id, rootId: event.rootId ?? event.id, depth: event.depth ?? 0 }); });
  }

  /**
   * At startup, recover completions missed between status persistence and ingestion, while offline or before runner attachment.
   * Include delegations completed and retained source events closed after the watcher was saved. Use event closure time.
   * Skip manual or stopped closures with cleared results. Fetch existing keys once per task to keep calls proportional to task count.
   */
  function catchUp(): void {
    const watchers = [...delegationWatchers].flatMap(id => deps.task(id) ?? []).filter(task => task.enabled);
    if (watchers.length) {
      const since = watchers.map(task => task.changedAt).reduce((a, b) => (a < b ? a : b));
      const settled = guard(() => deps.settledDelegations(since), []);
      if (settled.length) {
        const causes = new Map<string, Cause | undefined>();
        for (const task of watchers) {
          const after = Date.parse(task.changedAt);
          const fresh = settled.filter(info => info.at && Date.parse(info.at) > after);
          if (!fresh.length) continue;
          const known = guard(() => deps.tables.knownEventKeys(task.id, fresh.map(info => `deleg:${info.delegationId}`)), new Set<string>());
          for (const info of fresh) {
            if (known.has(`deleg:${info.delegationId}`)) continue;
            if (!causes.has(info.delegationId)) causes.set(info.delegationId, guard(() => causeOf(info), undefined));
            settleTo(task, info, causes.get(info.delegationId));
          }
        }
      }
    }
    for (const [source, ids] of taskWatchers) {
      const events = guard(() => deps.tables.closedEvents(source), []).filter(event => event.state === 'closed' && event.result);
      if (!events.length) continue;
      for (const id of ids) {
        const task = deps.task(id);
        if (!task?.enabled) continue;
        const after = Date.parse(task.changedAt);
        const fresh = events.filter(event => Date.parse(event.closedAt ?? event.at) > after);
        if (!fresh.length) continue;
        const known = guard(() => deps.tables.knownEventKeys(task.id, fresh.map(event => `task:${event.id}`)), new Set<string>());
        for (const event of fresh) if (!known.has(`task:${event.id}`)) resultTo(task, event);
      }
    }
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
        const stored = deps.tables.webhookSecret(scheduleId);
        const given = Buffer.from(typeof secret === 'string' ? secret : '');
        if (!isSecret(stored) || given.length !== stored.length || !timingSafeEqual(given, Buffer.from(stored))) return 'not-found';
        let text = body;
        // One UTF-16 code unit needs at most three UTF-8 bytes.
        if (body.length * 3 > TASK_EVENT_LIMITS.webhookBodyMax) {
          const raw = Buffer.from(body);
          if (raw.length > TASK_EVENT_LIMITS.webhookBodyMax) text = raw.subarray(0, TASK_EVENT_LIMITS.webhookBodyMax).toString('utf8');
        }
        const name = eventKey?.trim() ? eventKey.trim().slice(0, TASK_EVENT_LIMITS.eventKeyMax) : sha256(body);
        const result = push(task, { kind: 'webhook', body: text, ...(contentType ? { contentType: contentType.slice(0, 200) } : {}) }, `hook:${name}`);
        return result.status === 'duplicate' ? 'duplicate' : 'accepted';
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
    push,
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
      for (const watcherId of watchers) {
        const task = deps.task(watcherId);
        if (task) resultTo(task, event);
      }
    },

    /** One connector JSON line. */
    connectorLine(id: string, item: { id: string; data: unknown }): void {
      const task = deps.task(id);
      if (task?.on.source !== 'connector') return;
      quietly(() => { push(task, { kind: 'connector', id: item.id, data: item.data }, `conn:${item.id}`); });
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
