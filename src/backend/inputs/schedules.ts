import type { TaskActionRequest } from '../../shared/requests/task-actions';
import { PRECHECK_COMMAND_MAX, type ScheduleInput } from '../../shared/schedules';
import { TASK_EVENT_LIMITS, type TaskActionSettingsPatch, type TaskExportBundle } from '../../shared/task-actions';
// Validate scheduling requests.
import * as v from 'valibot';
import { WireError, wire } from '../../shared/i18n/wire';
import { checkScheduleChat, checkScheduleInput } from '../schedules';
import type { ScheduleKind } from '../requests/schedules';
import { describeReceived, fits, idSchema, rejectInput, type InputReaders } from './common';

// Check script commands as strings only. The runner validates content and targets.
const scheduleSaveSchema = v.object({ requestId: idSchema, id: v.optional(idSchema), taskForm: v.optional(v.literal(true)), command: v.optional(v.string()) });
const scheduleIdSchema = v.object({ id: idSchema });
// Accept full schedule UUIDs or displayed prefixes of at least eight characters. The handler resolves unique matches and explains ambiguity.
const scheduleRef = v.union([idSchema, v.pipe(v.string(), v.regex(/^[a-f\d][a-f\d-]{7,35}$/i))]);
const taskRefSchema = v.object({ id: scheduleRef });
const scheduleActionSchema = v.pipe(v.object({
  id: scheduleRef,
  action: v.picklist(['pause', 'resume', 'run', 'delete', 'seen']),
  requestId: v.optional(idSchema),
  eventKey: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(300))),
  chats: v.optional(v.literal('delete')),
}), v.forward(v.check(r => r.chats === undefined || r.action === 'delete'), ['chats']));

const scheduleLocalLogSchema = v.object({ id: idSchema, offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))) });
const scheduleFinishSchema = v.object({ id: idSchema, note: v.optional(v.string()) });

export const SCHEDULES_INPUTS = {
  // Share storage checks for engineAny, accounts, reassignment and conversation links. The runner checks for past times.
  'schedule-save': r => {
    const parsed = v.safeParse(scheduleSaveSchema, r);
    if (!parsed.success) rejectField(r, parsed.issues[0]);
    // For edits, check only shape until the handler fills AI omissions from storage and repeats full validation.
    const editing = r.id !== undefined;
    if (editing && (!r.schedule || typeof r.schedule !== 'object' || Array.isArray(r.schedule))) checkScheduleInput(r.schedule, 0, true, true);
    const schedule = editing ? r.schedule as ScheduleInput : checkScheduleInput(r.schedule, 0, true, false);
    return { kind: 'schedule-save', requestId: r.requestId as string, ...(r.id !== undefined ? { id: r.id as string } : {}), schedule, ...(r.command !== undefined ? { command: r.command as string } : {}),
      ...(r.taskForm === true ? { taskForm: true as const } : {}) };
  },
  // For link-only updates, reject omissions here and let checkScheduleChat report invalid shapes.
  'schedule-link': r => {
    if (!fits(scheduleIdSchema, r)) return undefined;
    const chat = checkScheduleChat(r.chat);
    if (!chat) return undefined;
    return { kind: 'schedule-link', id: r.id as string, chat };
  },
  'schedule-precheck-get': r => {
    if (!fits(scheduleIdSchema, r)) return undefined;
    return { kind: 'schedule-precheck-get', id: r.id as string };
  },
  // Read local run and gap history using the previous nextOffset as a nonnegative integer offset.
  'schedule-local-log': r => {
    if (!fits(scheduleLocalLogSchema, r)) return undefined;
    return { kind: 'schedule-local-log', id: r.id as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'schedule-action': r => {
    // Include the invalid field and reason in errors.
    const parsed = v.safeParse(scheduleActionSchema, r);
    if (!parsed.success) rejectInput(r, parsed.issues[0]);
    return { kind: 'schedule-action', id: r.id as string, action: r.action as 'pause' | 'resume' | 'run' | 'delete' | 'seen', ...(r.requestId !== undefined ? { requestId: r.requestId as string } : {}),
      ...(r.eventKey !== undefined ? { eventKey: r.eventKey as string } : {}),
      ...(parsed.output.chats ? { chats: parsed.output.chats } : {}) };
  },
  'schedule-list': r => ({ kind: 'schedule-list', ...(typeof r.id === 'string' && r.id ? { id: r.id } : {}) }),
  // The handler limits model-written notes to 200 characters from the first line.
  'schedule-finish': r => {
    if (!fits(scheduleFinishSchema, r)) return undefined;
    return { kind: 'schedule-finish', id: r.id as string, ...(r.note !== undefined ? { note: r.note as string } : {}) };
  },
  'task-action-get': actionReader('task-action-get'),
  'task-action-set': actionReader('task-action-set'),
  'task-state-get': actionReader('task-state-get'),
  'task-state-detail-get': actionReader('task-state-detail-get'),
  'task-dry-run': actionReader('task-dry-run'),
  'task-dry-run-get': actionReader('task-dry-run-get'),
  'task-run-retry': actionReader('task-run-retry'),
  'task-resume': actionReader('task-resume'),
  'task-handoff-show': actionReader('task-handoff-show'),
  'task-shot-get': actionReader('task-shot-get'),
  'task-wait-answer': actionReader('task-wait-answer'),
  'task-export': actionReader('task-export'),
  'task-import': actionReader('task-import'),
  'task-webhook-info': actionReader('task-webhook-info'),
} satisfies InputReaders<ScheduleKind | TaskActionRequest['kind']>;

function actionReader<K extends TaskActionRequest['kind']>(kind: K) {
  return (raw: Readonly<Record<string, unknown>>): Extract<TaskActionRequest, { kind: K }> | undefined => {
    const request = readTaskActionRequest(raw);
    if (request?.kind === kind) return request as Extract<TaskActionRequest, { kind: K }>;
    return undefined;
  };
}

// The handler validates script task setting ranges.
const shortText = (max: number) => v.pipe(v.string(), v.maxLength(max));
// The handler checks delivery conversation, prefix and chain limits.
const deliverSchema = v.object({ sessionId: shortText(TASK_EVENT_LIMITS.deliverSessionMax), prefix: v.optional(shortText(TASK_EVENT_LIMITS.valueMax + 200)) });
const chainSchema = v.object({ maxDepth: v.number(), maxPerRoot: v.number(), maxPerHour: v.number() });
// Use saved settings or defaults for omitted fields.
const actionSettingsSchema = v.object({
  command: v.optional(shortText(PRECHECK_COMMAND_MAX + 200)), idleSeconds: v.optional(v.number()), retryMax: v.optional(v.number()),
  retryDelaySeconds: v.optional(v.number()), aiDailyMax: v.optional(v.number()),
  // Null clears the setting.
  deliver: v.optional(v.nullable(deliverSchema)), chain: v.optional(v.nullable(chainSchema)),
});
const dryRunGetSchema = v.object({ id: scheduleRef, runId: idSchema });
const shotGetSchema = v.object({ id: scheduleRef, name: shortText(100) });
const retrySchema = v.object({ id: scheduleRef, eventId: v.optional(idSchema) });
const waitAnswerSchema = v.object({
  id: scheduleRef, eventId: idSchema,
  values: v.pipe(v.record(shortText(TASK_EVENT_LIMITS.needNameMax), shortText(TASK_EVENT_LIMITS.valueMax)), v.check(value => Object.keys(value).length <= TASK_EVENT_LIMITS.needsMax)),
});
/** Task transfer batch limit, matching the schedule limit. */
const TRANSFER_MAX = 100;
const exportSchema = v.object({ ids: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(TRANSFER_MAX)) });
const needSchema = v.object({ name: shortText(TASK_EVENT_LIMITS.needNameMax), label: shortText(TASK_EVENT_LIMITS.needLabelMax) });
const exportItemSchema = v.object({
  ref: v.pipe(v.string(), v.minLength(1), v.maxLength(200)), name: shortText(200),
  definition: v.record(v.string(), v.unknown()),
  action: v.optional(v.object({
    command: shortText(PRECHECK_COMMAND_MAX + 200), idleSeconds: v.number(), retryMax: v.number(), retryDelaySeconds: v.number(), aiDailyMax: v.number(),
    deliver: v.optional(v.object({ prefix: v.optional(shortText(TASK_EVENT_LIMITS.valueMax + 200)) })), chain: v.optional(chainSchema),
  })),
  needs: v.pipe(v.array(needSchema), v.maxLength(TASK_EVENT_LIMITS.needsMax)),
});
const importSchema = v.object({
  bundle: v.object({ format: v.literal('lair-task-export'), version: v.literal(1), exportedAt: shortText(64), tasks: v.pipe(v.array(exportItemSchema), v.minLength(1), v.maxLength(TRANSFER_MAX)) }),
});
// Wrap errors to prefix invalid field names with settings.
const actionSetSchema = v.object({ settings: v.nullable(actionSettingsSchema) });

/** Report only type and length for invalid fields because inputs may contain raw commands or URLs. */
function rejectField(request: unknown, issue: v.BaseIssue<unknown>): never {
  rejectInput(request, { ...issue, received: describeReceived(issue.input) });
}

/** Identify the item for invalid nested import fields. Validation precedes task creation. */
function rejectImport(request: unknown, issue: v.BaseIssue<unknown>): never {
  const keys = issue.path?.map(item => item.key as string | number) ?? [];
  const index = keys[2];
  if (keys[1] !== 'tasks' || typeof index !== 'number') rejectField(request, issue);
  throw new WireError(wire('wireWork.schedule.importItemField', { index: index + 1, field: keys.slice(3).join('.') || '-', expected: issue.expected ?? '-', received: describeReceived(issue.input) }));
}

/** Copy only known action settings into a new object, preserving null to clear deliver or chain. */
function settingsOf(s: TaskActionSettingsPatch): TaskActionSettingsPatch {
  const keep = <K extends 'command' | 'idleSeconds' | 'retryMax' | 'retryDelaySeconds' | 'aiDailyMax'>(k: K) => (s[k] !== undefined ? { [k]: s[k] } : {});
  return { ...keep('command'), ...keep('idleSeconds'), ...keep('retryMax'), ...keep('retryDelaySeconds'), ...keep('aiDailyMax'),
    ...(s.deliver ? { deliver: { sessionId: s.deliver.sessionId, ...(s.deliver.prefix !== undefined ? { prefix: s.deliver.prefix } : {}) } } : s.deliver === null ? { deliver: null } : {}),
    ...(s.chain ? { chain: { maxDepth: s.chain.maxDepth, maxPerRoot: s.chain.maxPerRoot, maxPerHour: s.chain.maxPerHour } } : s.chain === null ? { chain: null } : {}) };
}

/** Copy only known bundle fields into a new object. checkScheduleInput validates task definitions during import. */
function bundleOf(raw: TaskExportBundle): TaskExportBundle {
  return { format: raw.format, version: raw.version, exportedAt: raw.exportedAt, tasks: raw.tasks.map(item => {
    const action = item.action;
    return { ref: item.ref, name: item.name, definition: item.definition, needs: item.needs.map(need => ({ name: need.name, label: need.label })),
      ...(action ? { action: { command: action.command, idleSeconds: action.idleSeconds, retryMax: action.retryMax, retryDelaySeconds: action.retryDelaySeconds, aiDailyMax: action.aiDailyMax,
        ...(action.deliver ? { deliver: action.deliver.prefix !== undefined ? { prefix: action.deliver.prefix } : {} } : {}),
        ...(action.chain ? { chain: { maxDepth: action.chain.maxDepth, maxPerRoot: action.chain.maxPerRoot, maxPerHour: action.chain.maxPerHour } } : {}) } } : {}) };
  }) };
}

/** Read only recognized script task request fields. */
function readTaskActionRequest(r: Readonly<Record<string, unknown>>): TaskActionRequest | undefined {
  // Reject unknown kinds in the default branch.
  const kind = r.kind as TaskActionRequest['kind'];
  // Both transfer requests span multiple task IDs.
  if (kind === 'task-export') return fits(exportSchema, r) ? { kind, ids: [...(r.ids as string[])] } : undefined;
  if (kind === 'task-import') {
    const parsed = v.safeParse(importSchema, r);
    if (!parsed.success) rejectImport(r, parsed.issues[0]);
    return { kind, bundle: bundleOf(r.bundle as TaskExportBundle) };
  }
  // Accept task ID prefixes as for schedules and explain invalid IDs.
  const ref = v.safeParse(taskRefSchema, r);
  if (!ref.success) rejectInput(r, ref.issues[0]);
  const id = r.id as string;
  switch (kind) {
    case 'task-action-get': case 'task-state-get': case 'task-state-detail-get': case 'task-dry-run': case 'task-resume': case 'task-handoff-show': case 'task-webhook-info':
      return { kind, id };
    case 'task-shot-get': {
      if (!fits(shotGetSchema, r)) return undefined;
      return { kind, id, name: r.name as string };
    }
    case 'task-run-retry': {
      if (!fits(retrySchema, r)) return undefined;
      return { kind, id, ...(typeof r.eventId === 'string' ? { eventId: r.eventId } : {}) };
    }
    case 'task-dry-run-get': {
      if (!fits(dryRunGetSchema, r)) return undefined;
      return { kind, id, runId: r.runId as string };
    }
    case 'task-action-set': {
      const parsed = v.safeParse(actionSetSchema, r);
      if (!parsed.success) rejectField(r, parsed.issues[0]);
      const s = r.settings as TaskActionSettingsPatch | null;
      return { kind, id, settings: s === null ? null : settingsOf(s) };
    }
    case 'task-wait-answer': {
      if (!fits(waitAnswerSchema, r)) return undefined;
      return { kind, id, eventId: r.eventId as string, values: { ...(r.values as Record<string, string>) } };
    }
    default: return undefined;
  }
}
