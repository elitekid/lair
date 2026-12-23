import type { SessionDb } from './store-native';
import { autoCall } from './store-native-auto';
import type { Schedule } from '../shared/contracts';
import type { AutoGapCause, AutoRunCause, AutoRunResult, ScheduleLocalLog } from '../shared/schedules';
import type { EffectActor, EffectRow } from '../shared/requests/history-actions';
import type { TaskActionSettings, TaskEvent, TaskEventsView } from '../shared/task-actions';

export type { EffectActor, EffectRow } from '../shared/requests/history-actions';

/** Run row marker (output_hash) for gaps where the connected command received no lines. The result is fail. */
export const CONNECTOR_DOWN = 'connector-down';

/** Run history and gap rows per job and total effect rows. */
export const AUTO_RUN_LIMIT = 500;
export const AUTO_GAP_LIMIT = 200;
// effectKey deduplication is guaranteed only for rows retained within this limit.
export const EFFECT_LIMIT = 20_000;
export const EFFECT_DETAIL_BYTES = 2048;
export const AUTO_OUTPUT_HEAD_CHARS = 2000;
/** Closed action event rows retained per job. Never delete open events. */
export const TASK_EVENT_KEEP = 20;
const UNSENT_JUDGE_KEEP = 5;


export const eventRetention = { keep: TASK_EVENT_KEEP, judgeKeep: UNSENT_JUDGE_KEEP };
const effectLimits = { detailBytes: EFFECT_DETAIL_BYTES, effectLimit: EFFECT_LIMIT };

export function trimTaskEvents(db: SessionDb, scheduleId: string): void {
  autoCall(db, 'saTrimTaskEvents', { scheduleId, ...eventRetention });
}

export function insertTaskEvent(db: SessionDb, event: TaskEvent): void {
  autoCall(db, 'saInsertTaskEvent', { event });
}

export interface AutoRunRow {
  id: string; scheduleId: string; startedAt: string; endedAt: string; result: AutoRunResult; exitCode: number | null;
  outputHash: string; outputHead: string; count: number; mergedTicks: number; cause: AutoRunCause;
}
export interface AutoGapRow { id: string; scheduleId: string; fromAt: string; toAt: string; missed: number; cause: AutoGapCause; recordedAt: string }
export interface EffectFilter { scheduleId?: string; actorKind?: EffectActor['kind']; action?: string; from?: string; to?: string }
/** One delivered turn ID. Delegation completions produced by that run in the receiving session inherit lineage from this row. */
export interface AutoDeliveryRow { requestId: string; scheduleId: string; eventId: string; rootId: string; depth: number; sessionId: string; at: string }

export function createAutomationTables(db: SessionDb) {
  return {
    acceptSchedule(schedule: Schedule, { event, gaps, effect, settings }: { event?: TaskEvent; gaps?: readonly AutoGapRow[]; effect?: EffectRow; settings?: TaskActionSettings }): void {
      autoCall(db, 'saAcceptSchedule', { schedule, event, gaps, settings, effects: [effect], gapLimit: AUTO_GAP_LIMIT, ...effectLimits });
    },
    saveRuns(rows: readonly AutoRunRow[], effects: readonly EffectRow[] = []): void {
      autoCall(db, 'saSaveRuns', { rows, effects, runLimit: AUTO_RUN_LIMIT, ...effectLimits });
    },
    addGap(row: AutoGapRow): void {
      autoCall(db, 'saAddGap', { gaps: [row], gapLimit: AUTO_GAP_LIMIT });
    },
    summary(scheduleId: string): { run?: AutoRunRow; gap?: AutoGapRow; gapCount: number } {
      return autoCall<{ run?: AutoRunRow; gap?: AutoGapRow; gapCount: number }>(db, 'saSummary', { scheduleId });
    },
    runs(scheduleId: string, offset: number, limit: number): AutoRunRow[] {
      return autoCall<AutoRunRow[]>(db, 'saRuns', { scheduleId, offset, limit });
    },
    gaps(scheduleId: string, offset: number, limit: number): AutoGapRow[] {
      return autoCall<AutoGapRow[]>(db, 'saGaps', { scheduleId, offset, limit });
    },
    localLog(scheduleId: string, offset: number, limit: number): ScheduleLocalLog {
      return autoCall<ScheduleLocalLog>(db, 'saLocalLog', { scheduleId, offset, limit });
    },
    lastGap(): AutoGapRow | undefined {
      return autoCall<AutoGapRow | undefined>(db, 'saLastGap', {});
    },
    removeSchedule(scheduleId: string): void {
      autoCall(db, 'saRemoveSchedule', { scheduleId });
    },
    addTaskEvent(event: TaskEvent): { fresh: boolean; id: string } {
      return autoCall<{ fresh: boolean; id: string }>(db, 'saAddTaskEvent', { event, scheduleId: event.scheduleId, ...eventRetention });
    },
    stopTaskEvent(scheduleId: string, key: string, effect: EffectRow): boolean {
      return autoCall<boolean>(db, 'saStopTaskEvent', { scheduleId, key, effects: [effect], ...effectLimits });
    },
    hasEventKey(scheduleId: string, key: string): boolean {
      return autoCall<boolean>(db, 'saHasEventKey', { scheduleId, key });
    },
    knownEventKeys(scheduleId: string, keys: readonly string[]): Set<string> {
      return new Set(autoCall<string[]>(db, 'saKnownEventKeys', { scheduleId, keys }));
    },
    taskEvent(id: string): TaskEvent | undefined {
      return autoCall<TaskEvent | undefined>(db, 'saTaskEvent', { id });
    },
    eventCountSince(scheduleId: string, since: string): number {
      return autoCall<number>(db, 'saEventCountSince', { scheduleId, since });
    },
    rootEventCount(rootId: string): number {
      return autoCall<number>(db, 'saRootEventCount', { rootId });
    },
    delivery(requestId: string): AutoDeliveryRow | undefined {
      return autoCall<AutoDeliveryRow | undefined>(db, 'saDelivery', { requestId });
    },
    saveDelivery(row: AutoDeliveryRow): void {
      autoCall(db, 'saSaveDelivery', row);
    },
    webhookSecret(scheduleId: string): string | undefined {
      return autoCall<string | undefined>(db, 'saWebhookSecret', { scheduleId });
    },
    saveWebhookSecret(scheduleId: string, secret: string): void {
      autoCall(db, 'saSaveWebhookSecret', { scheduleId, secret });
    },
    closedEvents(scheduleId: string): TaskEvent[] {
      return autoCall<TaskEvent[]>(db, 'saClosedEvents', { scheduleId });
    },
    taskEvents(scheduleId: string, since: string, limit: number): Omit<TaskEventsView, 'bootAt'> {
      return autoCall<Omit<TaskEventsView, 'bootAt'>>(db, 'saTaskEvents', { scheduleId, since, limit, down: CONNECTOR_DOWN });
    },
    trimConnectorDown(scheduleId: string, now: string): void {
      autoCall(db, 'saTrimConnectorDown', { scheduleId, now, down: CONNECTOR_DOWN });
    },
    appendEffect(row: EffectRow): boolean {
      return autoCall<boolean>(db, 'saAppendEffect', { effects: [row], ...effectLimits });
    },
    updateEffectResult(id: string, result: EffectRow['result'], label?: string): void {
      autoCall(db, 'saUpdateEffectResult', { id, result, label });
    },
    effects(offset: number, limit: number, filter: EffectFilter = {}): EffectRow[] {
      return autoCall<EffectRow[]>(db, 'saEffects', { offset, limit, filter });
    },
  };
}

export type AutomationTables = ReturnType<typeof createAutomationTables>;
