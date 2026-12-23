// Task script settings, events, dry runs, event ancestry, delivery and transfer.
// Types and shared constants only.
import type { WireText } from './i18n/wire';
import type { AutoRunCause, ScheduleInput } from './schedules';

/** Task setting defaults and ranges. */
export const TASK_ACTION_DEFAULTS = { idleSeconds: 120, retryMax: 3, retryDelaySeconds: 5, aiDailyMax: 10 } as const;
export const TASK_ACTION_RANGES = {
  idleSeconds: { min: 10, max: 3600 },
  retryMax: { min: 0, max: 10 },
  /** Triple the previous retry interval up to max. */
  retryDelaySeconds: { min: 1, max: 3600 },
  aiDailyMax: { min: 0, max: 1000 },
} as const;

/** Default integration limits for depth, action events per root cause and hourly events per task. */
export const TASK_CHAIN_DEFAULTS = { maxDepth: 4, maxPerRoot: 10, maxPerHour: 30 } as const;
export const TASK_CHAIN_RANGES = {
  maxDepth: { min: 0, max: 20 },
  maxPerRoot: { min: 1, max: 1000 },
  maxPerHour: { min: 1, max: 10_000 },
} as const;

/**
 * Shared source and missing value limits. webhookBodyMax counts webhook body bytes and eventKeyMax limits X-Lair-Event-Id length.
 * needs and values bound requested field counts and name, description and value lengths. eventsMax caps rows per task-events read.
 */
export const TASK_EVENT_LIMITS = {
  webhookBodyMax: 256 * 1024,
  eventKeyMax: 200,
  deliverSessionMax: 200,
  needsMax: 20,
  needNameMax: 64,
  needLabelMax: 200,
  valueMax: 4000,
  eventsMax: 50,
} as const;

// Integration limits configurable per task.
export interface TaskChainLimits { maxDepth: number; maxPerRoot: number; maxPerHour: number }
// Send one message per event to this session with prefix before the event text.
export interface TaskDeliver { sessionId: string; prefix?: string }

/** Periodic script command settings. Only local and AI channels can read or write command. deliver and chain configure integrations. */
export interface TaskActionSettings {
  command: string; idleSeconds: number; retryMax: number; retryDelaySeconds: number; aiDailyMax: number;
  deliver?: TaskDeliver;
  chain?: TaskChainLimits;
}
/** Partial update. Preserve omitted fields and clear deliver or chain on explicit null. */
export type TaskActionSettingsPatch = Partial<Omit<TaskActionSettings, 'deliver' | 'chain'>> & { deliver?: TaskDeliver | null; chain?: TaskChainLimits | null };

export type ScriptResult = 'unchanged' | 'done' | 'judge' | 'human' | 'retry';

// User input requested by a script. name keys values and label describes the field.
/** Input field with Korean label and labelI18n key for rendering in the app language. */
export interface TaskNeed { name: string; label: string; labelI18n?: WireText }

/** Pushed event payload with the same source kinds as ScriptTrigger. */
export type TaskEventData =
  | { kind: 'delegation'; sessionId: string; delegationId: string; state: 'completed' | 'failed'; title?: string; excerpt: string }
  | { kind: 'task'; scheduleId: string; eventId: string; result: ScriptResult }
  | { kind: 'webhook'; body: string; contentType?: string }
  | { kind: 'connector'; id: string; data: unknown };

/** One scheduled, immediate or pushed script invocation. Retries, handoff returns and restarts reuse the event. */
export interface TaskEvent {
  id: string; scheduleId: string; at: string;
  /** Time the user returned a pending event. Timed retries leave it unchanged. */
  resumed?: { by: 'person'; at: string };
  cause?: AutoRunCause;
  /** Minute tick acceptance and marker preventing automatic resubmission of interrupted runs. */
  scheduled?: true;
  claimed?: true;
  /** Judgment invalidated by pause. Startup recovery must leave it inactive. */
  judgeVoid?: true;
  /** pending includes queued and running, waiting requires user input and closed is complete. */
  state: 'pending' | 'waiting' | 'closed';
  attempts: number;
  /** Next retry time. */
  nextAt?: string;
  result?: ScriptResult;
  note?: string;
  /** Closure time, absent in legacy events. */
  closedAt?: string;
  /** Pushed event payload, absent for periodic events. */
  data?: TaskEventData;
  /** Parent event, root cause and depth from that root. */
  causeId?: string;
  rootId?: string;
  depth?: number;
  /** Persistent key accepted once per task. */
  key?: string;
  /** Fields requested while waiting and values supplied by the user. */
  needs?: TaskNeed[];
  values?: Record<string, string>;
}

export interface TaskProgress { state: 'queue' | 'session-expired' | 'hold-expired' | 'working'; position?: number; note?: string; at: string }

/** Event summary without free-form note or payload. kind identifies payload type only. */
export interface TaskEventSummary {
  id: string; at: string; state: TaskEvent['state']; attempts: number;
  result?: ScriptResult; nextAt?: string;
  kind?: TaskEventData['kind'];
  rootId?: string;
  depth?: number;
  needs?: TaskNeed[];
}

/** task-state-get returns a summary. Use task-state-detail-get (TaskStateDetail) for full text. */
export interface TaskStateView {
  /** Last event. */
  event?: TaskEventSummary;
  running: boolean;
  waiting: boolean;
  aiUsedToday: number;
  aiDailyMax: number;
  progress?: Omit<TaskProgress, 'note'>;
}

/** task-state-detail-get returns the last raw event and progress notes. */
export interface TaskStateDetail {
  event?: TaskEvent;
  running: boolean;
  waiting: boolean;
  aiUsedToday: number;
  aiDailyMax: number;
  progress?: TaskProgress;
}

/**
 * task-events returns retained closed events newest first and unobserved intervals since the cutoff for detecting absence.
 * In unobserved, gap marks local runner gaps and connector marks intervals without command output lines. Coverage before this startup (bootAt) is uncertain.
 */
export interface TaskEventsView {
  events: Array<{ id: string; at: string; closedAt?: string; result?: ScriptResult; kind?: TaskEventData['kind'] }>;
  unobserved: Array<{ from: string; to: string; cause: 'gap' | 'connector' }>;
  bootAt: string;
}

/**
 * JSON trace in AutoRunView.outputHead only for failed steps or runs ending in judgment, user intervention or retry.
 * steps retains the last TASK_TRACE_STEPS entries. n starts at 1, failed identifies the last failed step and photos use filenames in the task photo folder.
 */
export interface TaskRunTrace {
  v: 1;
  steps: { n: number; op: string; detail: string; ok: boolean }[];
  failed?: { n: number; op: string };
  result: ScriptResult;
  /** The runner threw before the script returned a result. */
  crashed?: true;
  /** Completion reason matching the event note, or a selected stderr line if no result line appeared. */
  note?: string;
  firstShot?: string;
  shot?: string;
}
export const TASK_TRACE_STEPS = 30;

/** sent=false marks a step skipped for delivery during a dry run. */
export interface DryRunStep { op: string; detail: string; sent: boolean; ok: boolean }
export interface DryRunReport { result: ScriptResult; note?: string; steps: DryRunStep[] }

/** task-dry-run returns accepted only. task-dry-run-get supplies progress and results. unknown means expired or missing runId. */
export type DryRunState =
  | { runId: string; status: 'accepted' | 'running' | 'unknown' }
  | { runId: string; status: 'done'; report: DryRunReport }
  | { runId: string; status: 'failed'; error: string };

// Exported task with package-local ref, definition stripped of machine-specific values and needs to fill after import.
export interface TaskExportItem {
  ref: string;
  name: string;
  definition: ScheduleInput;
  action?: Omit<TaskActionSettings, 'deliver'> & { deliver?: { prefix?: string } };
  needs: TaskNeed[];
}
// task-export output and task-import input.
export interface TaskExportBundle { format: 'lair-task-export'; version: 1; exportedAt: string; tasks: TaskExportItem[] }
// task-import maps each package reference to a newly created paused task ID and required fields.
export interface TaskImportResult { ok: true; created: Array<{ ref: string; id: string; needs: TaskNeed[] }> }
// task-webhook-info returns a 127.0.0.1 address (port may change on restart), deduplication header name and body limit.
export interface TaskWebhookInfo { url: string; method: 'POST'; header: 'X-Lair-Event-Id'; bodyMax: number }
