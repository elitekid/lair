// Assemble task script execution. requests/schedules.ts only creates and connects this module.
// Connect effect logging, task tabs, script execution and request handling through narrow dependencies.
// Also wire event-ingest, deliver, connector and the ingest-port for pushed events.
import type { RequestSource } from '../../shared/request-source';
import type { AutoRunCause, AutoRunResult, Schedule, ScheduleInput } from '../../shared/schedules';
import { TASK_EVENT_LIMITS, type TaskWebhookInfo } from '../../shared/task-actions';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import type { AutomationTables, EffectRow } from '../store-automation';
import { webhookPort } from '../app-mcp-http';
import type { ActionStore } from './action-types';
import { createEffectIntent, type EffectRecorder } from './effect-gate';
import { createActionRequests } from './action-requests';
import { precheckEnvironment } from './local-command';
import { readShot, runScript } from './script-host';
import { createTaskBrowser, taskOpsExchange } from './task-browser';
import { createActionRunner, type ActionTask } from './action-runner';
import { createEventIngest, type IngestTask } from './event-ingest';
import { createDeliver } from './deliver';
import { createConnectors, type ConnectorSpec } from './connector';
import { setTaskIngest } from './ingest-port';

const pad = (value: number): string => String(value).padStart(2, '0');
/** Today's date in the machine's time zone for the daily AI call limit. */
export const localDay = (at = new Date()): string => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;

/** Actions target script tasks. */
export function actionTask(item: Schedule | undefined): ActionTask | undefined {
  if (!item?.script || item.repeat.kind === 'github') return undefined;
  return { id: item.id, name: item.name, url: item.script.url, cwd: item.projectPath, enabled: !item.paused && (!item.done || (item.repeat.kind === 'once' && item.doneReason === 'once')) };
}

/** Script tasks with script.on triggers for pushed events. */
function ingestTask(item: Schedule | undefined): IngestTask | undefined {
  const on = item?.script?.on;
  if (!item || !on) return undefined;
  return { id: item.id, name: item.name, on, enabled: !item.paused && !item.done, changedAt: item.updatedAt };
}

/** Connector command specification. Default to the task directory when no command directory is set. */
function connectorSpec(item: Schedule | undefined): ConnectorSpec | undefined {
  const on = item?.script?.on;
  if (!item || on?.source !== 'connector') return undefined;
  return { id: item.id, command: on.command, cwd: on.cwd || item.projectPath, enabled: !item.paused && !item.done };
}

/** Event storage functions from store-automation. */
type IngestTables = Pick<AutomationTables, 'addTaskEvent' | 'stopTaskEvent' | 'hasEventKey' | 'knownEventKeys' | 'taskEvent' | 'eventCountSince' | 'rootEventCount'
  | 'delivery' | 'saveDelivery' | 'webhookSecret' | 'saveWebhookSecret' | 'closedEvents' | 'saveRuns' | 'trimConnectorDown' | 'taskEvents'>;

export function createTaskActions(deps: {
  actions: ActionStore;
  appendEffect(row: EffectRow): boolean;
  /** Update the outcome of one effect record. */
  setEffectResult(id: string, result: EffectRow['result'], label?: string): void;
  /** Event persistence functions. */
  tables: IngestTables;
  /** Catch up on delegations settled after since at startup (store.settledDelegations). */
  settledDelegations: Parameters<typeof createEventIngest>[0]['settledDelegations'];
  /** Local backend send request. Accept an existing submission with identical request ID and text. */
  sendText(sessionId: string, requestId: string, text: string, source: RequestSource): Promise<void>;
  /** Validate and import a stopped script task with the specified ID. */
  createImported(id: string, definition: ScheduleInput): void;
  /** Backend startup time in ms for task-events reads. */
  bootAt: number;
  directory: string;
  schedule(id: string): Schedule | undefined;
  schedules(): Schedule[];
  judge(id: string, evidence: WireText[], eventId: string): void;
  calm(id: string): void;
  finished(id: string): void;
  notify(id: string, notice: WireText): void;
  record: EffectRecorder;
  recordRun(id: string, cause: AutoRunCause, startedAt: number, result: AutoRunResult, trace?: string): void;
  runsSaved(id: string): void;
  releaseIdle(id: string): void;
  closing(): boolean;
  changed(): void;
  reportError(error: unknown): void;
}) {
  const intent = createEffectIntent(deps.appendEffect, deps.setEffectResult);
  let env: { value: NodeJS.ProcessEnv; at: number } | undefined;
  const environment = (): NodeJS.ProcessEnv => {
    const now = Date.now();
    if (!env || now - env.at >= 60_000 || now < env.at) env = { value: precheckEnvironment(), at: now };
    return env.value;
  };
  // Create the runner below. Tab operations check its in-memory human wait state lazily.
  let held: (id: string) => boolean = () => false;
  const target = (id: string) => {
    const item = deps.schedule(id);
    if (!item?.script?.url) return undefined;
    return { url: item.script.url, profile: item.script.profile, folder: item.projectPath };
  };
  const browser = createTaskBrowser({ target, held: id => held(id) });
  const deliver = createDeliver({ claims: deps.actions, intent, send: deps.sendText, saveDelivery: row => deps.tables.saveDelivery(row) });
  // Resolve both references lazily. Ingestion wakes the runner and the runner returns closed events to ingestion.
  let wake: (id: string) => void = () => undefined;
  const ingest = createEventIngest({
    task: id => ingestTask(deps.schedule(id)),
    tasks: () => deps.schedules().flatMap(item => ingestTask(item) ?? []),
    tables: deps.tables,
    settledDelegations: deps.settledDelegations,
    settings: id => deps.actions.settings(id),
    wake: id => wake(id),
    notify: deps.notify,
    runsSaved: deps.runsSaved,
    reportError: deps.reportError,
  });
  const taskEvents = (scheduleId: string, since: string) => deps.schedule(scheduleId)
    ? { ...deps.tables.taskEvents(scheduleId, since, TASK_EVENT_LIMITS.eventsMax), bootAt: new Date(deps.bootAt).toISOString() } : undefined;
  const runner = createActionRunner({
    actions: deps.actions,
    event: id => deps.tables.taskEvent(id),
    run: input => runScript({ browser, intent, directory: deps.directory, env: environment, taskEvents }, input),
    deliver: (id, settings, event) => deliver(id, settings, event),
    closed: event => ingest.actionClosed(event),
    task: id => actionTask(deps.schedule(id)),
    tasks: () => deps.schedules().flatMap(item => actionTask(item) ?? []),
    judge: deps.judge,
    calm: deps.calm,
    finished: deps.finished,
    notify: deps.notify,
    showTab: async (id, title) => {
      const tab = target(id);
      return tab ? (await taskOpsExchange.call({ ...tab, scheduleId: id, op: { op: 'handoff-show', title } })).ok : false;
    },
    returnTab: id => taskOpsExchange.handoff({ kind: 'task-handoff', scheduleId: id, action: 'return' }),
    record: deps.record,
    recordRun: deps.recordRun,
    releaseIdle: deps.releaseIdle,
    closing: deps.closing,
    changed: deps.changed,
    reportError: deps.reportError,
  });
  held = id => runner.held(id);
  wake = id => runner.wake(id);
  const connectors = createConnectors({
    spec: id => connectorSpec(deps.schedule(id)),
    specs: () => deps.schedules().flatMap(item => connectorSpec(item) ?? []),
    env: environment,
    line: (id, item) => ingest.connectorLine(id, item),
    down: (id, run) => ingest.connectorDown(id, run),
    started: (id, at) => ingest.connectorStarted(id, at),
    reportError: deps.reportError,
  });
  /** Webhook endpoint. Generate the secret on first read. */
  const webhookInfo = async (id: string): Promise<TaskWebhookInfo> => {
    const secret = ingest.port.webhookSecret(id);
    if (!secret) throw new WireError(wire('wireRecords.task.webhookOnly'));
    const port = await webhookPort();
    return { url: `http://127.0.0.1:${port}/hooks/${encodeURIComponent(id)}/${secret}`, method: 'POST', header: 'X-Lair-Event-Id', bodyMax: TASK_EVENT_LIMITS.webhookBodyMax };
  };
  /** In-memory action settings revision per task. Include it in list summaries so open views detect changes. */
  const actionRevs = new Map<string, number>();
  const requests = createActionRequests({
    store: deps.actions, engine: runner.engine,
    script: id => !!deps.schedule(id)?.script,
    intent,
    today: () => localDay(),
    shot: (id, name) => readShot(deps.directory, id, name),
    // The runner caches only action settings. Invalidate only affected tasks.
    changed: settingsOf => {
      if (settingsOf) { runner.invalidate(settingsOf); actionRevs.set(settingsOf, (actionRevs.get(settingsOf) ?? 0) + 1); }
      deps.changed();
    },
    schedule: deps.schedule,
    create: deps.createImported,
    webhookInfo,
  });
  const unsubscribe = taskOpsExchange.onHandoffClosed(id => runner.handoffClosed(id));
  let started = false;
  let closed = false;
  return {
    runner,
    requests,
    actionRev: (id: string): number | undefined => actionRevs.get(id),
    /** Once at startup, initialize the runner, attach the push port, catch up on missed events and launch connectors. */
    start(): void {
      if (started || closed) return;
      started = true;
      runner.start();
      setTaskIngest(ingest.port);
      ingest.start();
      connectors.start();
    },
    /** Sync the source index and connectors after saving, pausing, resuming or deleting a task. */
    sync(id: string): void {
      if (!started || closed) return;
      ingest.sync(id);
      connectors.sync(id);
    },
    /** On shutdown, detach the port, stop connectors and children, clear timers and unsubscribe. */
    close(): void {
      if (closed) return;
      closed = true;
      setTaskIngest(undefined);
      connectors.close();
      unsubscribe();
      runner.close();
    },
  };
}

export type TaskActions = ReturnType<typeof createTaskActions>;
