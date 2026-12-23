// Handle task script requests without a confirmation or approval step.
// The gateway checks read and mutation permissions via REQUEST_POLICY. Validate ranges here.
import { WireError, wire } from '../../shared/i18n/wire';
import { PRECHECK_COMMAND_MAX, type Schedule } from '../../shared/schedules';
import { TASK_ACTION_DEFAULTS, TASK_ACTION_RANGES, TASK_CHAIN_RANGES, TASK_EVENT_LIMITS, type TaskActionSettings, type TaskActionSettingsPatch, type TaskImportResult, type TaskWebhookInfo } from '../../shared/task-actions';
import type { TaskActionRequest, TaskActionRequestResult } from '../../shared/requests/task-actions';
import type { EffectActor } from '../store-automation';
import type { ActionEngine, ActionStore, EffectIntent } from './action-types';
import { exportTasks, importTasks, type TaskImportDeps } from './task-transfer';

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Reject out-of-range or noninteger values with the field name and bounds. */
function checkRange(field: string, value: unknown, range: { min: number; max: number }): void {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= range.min && value <= range.max) return;
  throw new WireError(wire('wireWork.schedule.actionRange', { field, min: range.min, max: range.max }));
}

/**
 * Validate action settings. As with local commands, require one line of at most PRECHECK_COMMAND_MAX characters.
 * deliver requires a conversation ID (1–200 characters) and bounded prefix. chain uses TASK_CHAIN_RANGES.
 */
export function checkSettings(raw: TaskActionSettings): TaskActionSettings {
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (command.length < 1 || command.length > PRECHECK_COMMAND_MAX) throw new WireError(wire('wireWork.schedule.localCommandLength', { max: PRECHECK_COMMAND_MAX }));
  if (CONTROL.test(command.replace(/\t/g, ' '))) throw new WireError(wire('wireWork.schedule.localCommandOneLine'));
  const r = TASK_ACTION_RANGES;
  for (const field of ['idleSeconds', 'retryMax', 'retryDelaySeconds', 'aiDailyMax'] as const) checkRange(field, raw[field], r[field]);
  const deliver = raw.deliver;
  if (deliver !== undefined) {
    const sessionId = typeof deliver?.sessionId === 'string' ? deliver.sessionId.trim() : '';
    if (!sessionId || sessionId.length > TASK_EVENT_LIMITS.deliverSessionMax || CONTROL.test(sessionId)) throw new WireError(wire('wireWork.schedule.actionDeliverSession', { max: TASK_EVENT_LIMITS.deliverSessionMax }));
    if (deliver.prefix !== undefined && (typeof deliver.prefix !== 'string' || deliver.prefix.length > TASK_EVENT_LIMITS.valueMax)) throw new WireError(wire('wireWork.schedule.actionDeliverPrefix', { max: TASK_EVENT_LIMITS.valueMax }));
  }
  const chain = raw.chain;
  const c = TASK_CHAIN_RANGES;
  if (chain !== undefined) for (const field of ['maxDepth', 'maxPerRoot', 'maxPerHour'] as const) checkRange(`chain.${field}`, chain?.[field], c[field]);
  return { command, idleSeconds: raw.idleSeconds, retryMax: raw.retryMax, retryDelaySeconds: raw.retryDelaySeconds, aiDailyMax: raw.aiDailyMax,
    ...(deliver ? { deliver: { sessionId: deliver.sessionId.trim(), ...(deliver.prefix ? { prefix: deliver.prefix } : {}) } } : {}),
    ...(chain ? { chain: { maxDepth: chain.maxDepth, maxPerRoot: chain.maxPerRoot, maxPerHour: chain.maxPerHour } } : {}) };
}

/**
 * Overlay partial settings on saved values or defaults and validate the result. Preserve omitted fields. Null clears deliver or chain.
 */
function mergeSettings(stored: TaskActionSettings | undefined, patch: TaskActionSettingsPatch): TaskActionSettings {
  const merged: Record<string, unknown> = { command: '', ...TASK_ACTION_DEFAULTS, ...stored, ...patch };
  if (merged.deliver === null) delete merged.deliver;
  if (merged.chain === null) delete merged.chain;
  return checkSettings(merged as unknown as TaskActionSettings);
}

/** Expose only storage methods needed here, excluding task deletion, AI quota charges and AI acceptance records. */
export type ActionRequestStore = Pick<ActionStore,
  'settings' | 'setSettings' | 'removeAction' | 'lastEvent' | 'openEvent' | 'aiUsed'>;

export function createActionRequests(deps: {
  store: ActionRequestStore; engine: ActionEngine; script(id: string): boolean; today(): string; changed(settingsOf?: string): void;
  intent?: EffectIntent;
  /** Image URL for one trace screenshot, or undefined. */
  shot(id: string, name: string): Promise<string | undefined>;
  /** Read one saved schedule for export. */
  schedule?(id: string): Schedule | undefined;
  /** Validate and import a stopped script task with the supplied ID. */
  create?: TaskImportDeps['create'];
  /** Webhook endpoint. Throw webhookOnly for other tasks or notReady before runner initialization. */
  webhookInfo?(id: string): Promise<TaskWebhookInfo>;
}): (request: TaskActionRequest, caller: { actor: EffectActor; remote: boolean }) => Promise<TaskActionRequestResult> {
  const { store, engine } = deps;
  const record = (actor: EffectActor, action: string, target: string, args: Record<string, unknown>): void => {
    deps.intent?.({ actor, action, target, args })('done');
  };
  return async (request, { actor }) => {
    // Transfer requests span multiple task IDs.
    if (request.kind === 'task-export') {
      const schedule = deps.schedule;
      if (!schedule) throw new WireError(wire('wireRecords.task.notReady'));
      for (const id of request.ids) if (!deps.script(id)) throw new WireError(wire('wireGithub.schedule.notFound'));
      const bundle = exportTasks(request.ids, { schedule, settings: id => store.settings(id) });
      for (const id of new Set(request.ids)) record(actor, 'task-export', id, { on: true });
      return bundle;
    }
    if (request.kind === 'task-import') {
      const create = deps.create;
      if (!create) throw new WireError(wire('wireRecords.task.notReady'));
      const result: TaskImportResult = importTasks(request.bundle, { create, checkSettings, setSettings: (id, settings) => store.setSettings(id, settings) });
      for (const item of result.created) record(actor, 'task-import', item.id, { on: true });
      deps.changed();
      return result;
    }
    const id = request.id;
    if (!deps.script(id)) throw new WireError(wire('wireGithub.schedule.notFound'));
    switch (request.kind) {
      case 'task-action-get': {
        const settings = store.settings(id);
        return settings ? { settings } : {};
      }
      case 'task-action-set': {
        // Fill omitted fields from storage or defaults before validating the entire configuration.
        const settings = request.settings === null ? null : mergeSettings(store.settings(id), request.settings);
        if (settings) {
          // Stop the running script on configuration changes and suppress remaining calls.
          engine.stop(id);
          store.setSettings(id, settings);
        } else {
          // Atomically remove settings and close waiting and pending events. Invalidate the generation, clear timers and in-memory waits, then return the tab.
          store.removeAction(id);
          engine.detach(id);
        }
        record(actor, 'task-action-set', id, settings
          ? { on: true, idleSeconds: settings.idleSeconds, retryMax: settings.retryMax, retryDelaySeconds: settings.retryDelaySeconds, aiDailyMax: settings.aiDailyMax }
          : { on: false });
        // Invalidate runner settings only for the affected task.
        deps.changed(id);
        return { id };
      }
      case 'task-state-get': {
        // Summary only. task-state-detail-get provides event notes, data and progress notes.
        // Show the event task-run-retry would select, first unfinished or otherwise most recent.
        const event = store.openEvent(id) ?? store.lastEvent(id);
        const { progress, ...state } = engine.state(id);
        return {
          ...(event ? { event: { id: event.id, at: event.at, state: event.state, attempts: event.attempts,
            ...(event.result ? { result: event.result } : {}), ...(event.nextAt ? { nextAt: event.nextAt } : {}),
            ...(event.data ? { kind: event.data.kind } : {}), ...(event.rootId ? { rootId: event.rootId } : {}), ...(event.depth !== undefined ? { depth: event.depth } : {}),
            ...(event.needs?.length ? { needs: event.needs } : {}) } } : {}),
          ...state,
          ...(progress ? { progress: { state: progress.state, at: progress.at, ...(progress.position !== undefined ? { position: progress.position } : {}) } } : {}),
          aiUsedToday: store.aiUsed(id, deps.today()),
          aiDailyMax: store.settings(id)?.aiDailyMax ?? TASK_ACTION_DEFAULTS.aiDailyMax,
        };
      }
      case 'task-state-detail-get': {
        const event = store.openEvent(id) ?? store.lastEvent(id);
        return {
          ...(event ? { event } : {}),
          ...engine.state(id),
          aiUsedToday: store.aiUsed(id, deps.today()),
          aiDailyMax: store.settings(id)?.aiDailyMax ?? TASK_ACTION_DEFAULTS.aiDailyMax,
        };
      }
      case 'task-dry-run': return engine.dryRun(id);
      case 'task-dry-run-get': return engine.dryRunGet(id, request.runId);
      // The request handler determines the actor.
      case 'task-run-retry': return { id, eventId: engine.retry(id, actor, request.eventId) };
      case 'task-resume': engine.resume(id, actor); return { id };
      case 'task-handoff-show': await engine.show(id, actor); return { id };
      case 'task-shot-get': {
        const dataUrl = await deps.shot(id, request.name);
        return dataUrl ? { dataUrl } : {};
      }
      case 'task-wait-answer': engine.answer(id, request.eventId, request.values, actor); return { id };
      case 'task-webhook-info': {
        if (!deps.webhookInfo) throw new WireError(wire('wireRecords.task.notReady'));
        return deps.webhookInfo(id);
      }
    }
  };
}
