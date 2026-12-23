// task-export and task-import transfer script task definitions (including script and on triggers) and action settings across machines.
// Omit machine-specific conversation IDs, webhook secrets, login vaults, tab partitions and local paths. Report cleared fields in needs.
// Leave browser-vault unread. Strip user:password@ from tab URLs and transfer only profile names for local lookup on import.
// Preserve user-supplied connector and action commands as documented. Clear paths to avoid platform separator assumptions.
import { randomUUID } from 'node:crypto';
import { WireError, wire, wireKo } from '../../shared/i18n/wire';
import { wireReason } from '../wire-reason';
import type { Schedule, ScheduleInput, ScheduleScript, ScriptTrigger } from '../../shared/schedules';
import type { TaskActionSettings, TaskExportBundle, TaskExportItem, TaskImportResult, TaskNeed } from '../../shared/task-actions';

/** Cleared field name and description key. */
const NEED_LABELS = {
  projectPath: 'wireRecords.task.needProjectPath',
  'on.sessionId': 'wireRecords.task.needWatchSession',
  'on.scheduleId': 'wireRecords.task.needWatchTask',
  'on.cwd': 'wireRecords.task.needConnectorCwd',
  'deliver.sessionId': 'wireRecords.task.needDeliverSession',
} as const;
type NeedName = keyof typeof NEED_LABELS;

const isNeedName = (name: string): name is NeedName => Object.prototype.hasOwnProperty.call(NEED_LABELS, name);

/** Fields requiring input, deduplicated by name. */
class Needs {
  private readonly items = new Map<string, TaskNeed>();
  add(name: NeedName): void {
    if (this.items.has(name)) return;
    const text = wire(NEED_LABELS[name]);
    this.items.set(name, { name, label: wireKo(text), labelI18n: text });
  }
  /** Localize known bundled field names and preserve unknown descriptions. */
  carry(need: TaskNeed): void {
    if (isNeedName(need.name)) this.add(need.name);
    else if (!this.items.has(need.name)) this.items.set(need.name, { name: need.name, label: need.label });
  }
  list(): TaskNeed[] { return [...this.items.values()]; }
}

/** Strip embedded credentials from URLs. Preserve inputs without credentials or unparseable as URLs. */
function withoutUserinfo(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return url; }
  if (!parsed.username && !parsed.password) return url;
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/**
 * Remove local trigger values. link maps task trigger references to bundle IDs. Clear external references returning undefined and list them in needs.
 * Preserve connector command text and clear only its working directory.
 */
function portableTrigger(on: ScriptTrigger, link: (id: string) => string | undefined, needs: Needs): ScriptTrigger {
  switch (on.source) {
    case 'delegation': {
      if (on.sessionId !== undefined) needs.add('on.sessionId');
      return { source: 'delegation' };
    }
    case 'task': {
      const scheduleId = on.scheduleId ? link(on.scheduleId) : undefined;
      if (!scheduleId) needs.add('on.scheduleId');
      return { source: 'task', scheduleId: scheduleId ?? '' };
    }
    case 'connector': {
      if (on.cwd !== undefined) needs.add('on.cwd');
      return { source: 'connector', command: on.command };
    }
    case 'webhook': return { source: 'webhook' };
  }
}

/** Strip tab URL credentials and convert script triggers for transfer. */
function portableScript(script: ScheduleScript, link: (id: string) => string | undefined, needs: Needs): ScheduleScript {
  return {
    ...(script.url ? { url: withoutUserinfo(script.url) } : {}),
    ...(script.profile ? { profile: script.profile } : {}),
    ...(script.on ? { on: portableTrigger(script.on, link, needs) } : {}),
  };
}

/** Remove local ScheduleInput values including task directory, project ID, continuation conversation ID and script-specific local fields. */
function portableDefinition(input: ScheduleInput, link: (id: string) => string | undefined, needs: Needs): ScheduleInput {
  const { projectId: _project, precheckClear: _clear, script, chat, ...rest } = input;
  if (rest.projectPath) needs.add('projectPath');
  return {
    ...rest,
    projectPath: '',
    ...(script ? { script: portableScript(script, link, needs) } : {}),
    ...(chat ? { chat: chat.kind === 'same' ? { kind: 'same' } : chat } : {}),
  };
}

/** Extract only ScheduleInput fields from storage, excluding run history and state. */
function definitionOf(item: Schedule): ScheduleInput {
  return {
    name: item.name, prompt: item.prompt, repeat: item.repeat, engine: item.engine, model: item.model,
    ...(item.effort !== undefined ? { effort: item.effort } : {}), ...(item.account !== undefined ? { account: item.account } : {}),
    projectPath: item.projectPath, ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
    ...(item.isolation ? { isolation: item.isolation } : {}), ...(item.precheck ? { precheck: item.precheck } : {}),
    ...(item.local ? { local: item.local } : {}), ...(item.script ? { script: item.script } : {}), ...(item.stop ? { stop: item.stop } : {}),
    ...(item.chat ? { chat: item.chat } : {}), ...(item.notifyParent !== undefined ? { notifyParent: item.notifyParent } : {}),
  };
}

/** Clear the delivery conversation ID while preserving the prefix. */
function portableAction(settings: TaskActionSettings, needs: Needs): NonNullable<TaskExportItem['action']> {
  const { deliver, ...rest } = settings;
  if (!deliver) return rest;
  needs.add('deliver.sessionId');
  return { ...rest, deliver: deliver.prefix !== undefined ? { prefix: deliver.prefix } : {} };
}

/** Accept only export readers. Missing and nonscript task IDs raise a lookup error. */
export function exportTasks(ids: readonly string[], deps: {
  schedule(id: string): Schedule | undefined;
  settings(id: string): TaskActionSettings | undefined;
}): TaskExportBundle {
  const unique = [...new Set(ids)];
  const items = unique.map(id => {
    const item = deps.schedule(id);
    if (!item?.script) throw new WireError(wire('wireGithub.schedule.notFound'));
    return item;
  });
  const inBundle = new Set(unique);
  const tasks = items.map((item): TaskExportItem => {
    const needs = new Needs();
    const definition = portableDefinition(definitionOf(item), id => (inBundle.has(id) ? id : undefined), needs);
    const settings = deps.settings(item.id);
    const action = settings ? portableAction(settings, needs) : undefined;
    return { ref: item.id, name: item.name, definition, ...(action ? { action } : {}), needs: needs.list() };
  });
  return { format: 'lair-task-export', version: 1, exportedAt: new Date().toISOString(), tasks };
}

/** Placeholder for range validation only. Store an empty string afterward. */
const PLACEHOLDER = 'import';

/**
 * Accept only import functions. create validates structure and ranges and creates a disabled task with the supplied ID.
 * Allow empty paths and task references while disabled until filled. checkSettings applies the action request range checks.
 */
export interface TaskImportDeps {
  create(id: string, definition: ScheduleInput): void;
  setSettings(id: string, settings: TaskActionSettings): void;
  checkSettings(raw: TaskActionSettings): TaskActionSettings;
}

/** Attach the failed item's position and number of tasks already created. */
function atItem<T>(index: number, created: number, run: () => T): T {
  try { return run(); }
  catch (error) {
    const place = { index: index + 1, ...wireReason(error) };
    throw new WireError(created ? wire('wireWork.schedule.importItemPartial', { ...place, created }) : wire('wireWork.schedule.importItem', place));
  }
}

/**
 * Import disabled tasks, remapping internal task triggers. Clear external references, paths and conversation IDs and list them in needs.
 * Validate all action settings before creation. Store cleared destinations as empty strings to prevent delivery until configured.
 * On partial failure, keep earlier tasks disabled and propagate the original error.
 */
export function importTasks(bundle: TaskExportBundle, deps: TaskImportDeps): TaskImportResult {
  const ids = new Map(bundle.tasks.map(item => [item.ref, randomUUID()] as const));
  const plans = bundle.tasks.map((item, index) => atItem(index, 0, () => {
    const needs = new Needs();
    for (const need of item.needs) needs.carry(need);
    const raw = { ...(item.definition as unknown as Record<string, unknown>), name: item.name } as unknown as ScheduleInput;
    const definition = portableDefinition(raw, ref => ids.get(ref), needs);
    let settings: TaskActionSettings | undefined;
    if (item.action) {
      const { deliver, ...rest } = item.action;
      const checked = deps.checkSettings({ ...rest, ...(deliver ? { deliver: { sessionId: PLACEHOLDER, ...(deliver.prefix !== undefined ? { prefix: deliver.prefix } : {}) } } : {}) });
      if (checked.deliver) needs.add('deliver.sessionId');
      settings = checked.deliver ? { ...checked, deliver: { ...checked.deliver, sessionId: '' } } : checked;
    }
    return { ref: item.ref, id: ids.get(item.ref)!, definition, settings, needs: needs.list() };
  }));
  plans.forEach((plan, index) => atItem(index, index, () => deps.create(plan.id, plan.definition)));
  plans.forEach((plan, index) => atItem(index, plans.length, () => { if (plan.settings) deps.setSettings(plan.id, plan.settings); }));
  return { ok: true, created: plans.map(plan => ({ ref: plan.ref, id: plan.id, needs: plan.needs })) };
}
