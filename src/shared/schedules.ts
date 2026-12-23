import type { EngineId } from './core-types';
import type { WireText } from './i18n/wire';
import { MODEL_TIERS, type ModelTier } from './role-policy';
import type { StartChoice } from './start-choice';
import type { BudgetRef } from './request-budget';
import { SCHEDULE_AUTO_GAP_CAUSES, SCHEDULE_AUTO_RESULTS, SCHEDULE_DONE_REASONS, SCHEDULE_GITHUB_ERRORS, SCHEDULE_GITHUB_EVENTS, SCHEDULE_PRECHECK_FAILS, SCHEDULE_RUN_PHASES, SCHEDULE_RUN_TRIGGERS, SCHEDULE_SKIP_REASONS } from './schedule-lists';

/** Maximum scheduled request length in UTF-16 code units. */
export const SCHEDULE_PROMPT_MAX = 20_000;
/** Precheck and local command length limit (UTF-16 code units) shared by backend validation and UI input. */
export const PRECHECK_COMMAND_MAX = 2000;
/** Control characters forbidden in single-line commands except tabs. Shared by backend validation and UI input. */
export const COMMAND_CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u{2028}\u{2029}]/u;
/** Maximum local task interval (every) in seconds. Minimum 1. */
export const SCHEDULE_EVERY_MAX = 86_400;
/** Maximum and default local command timeout in seconds. Minimum 1. */
export const LOCAL_TIMEOUT_MAX = 3600;
export const LOCAL_TIMEOUT_DEFAULT = 60;

/** Model sizes for schedules with no model preference, defined by MODEL_TIERS in role-policy. */
export const SCHEDULE_MODEL_TIERS = MODEL_TIERS;
export const SCHEDULE_LIMIT_REMEDIES = ['account-credit-use', 'account-reset-credit'] as const;
export const SCHEDULE_ALL_BLOCKED = 'schedule-start-all-blocked';

export interface ScheduleStart {
  engine: EngineId;
  model: string;
  effort?: string;
  account?: string;
  choice?: StartChoice;
  remedies?: { engine: EngineId; account?: string; code: (typeof SCHEDULE_LIMIT_REMEDIES)[number] }[];
}

/** Schedule recurrence in the backend computer's local time. */
export type ScheduleRepeat =
  | { kind: 'once'; /** 'YYYY-MM-DDTHH:MM' */ at: string }
  | { kind: 'hourly'; /** 0~59 */ minute: number }
  | { kind: 'daily'; /** 'HH:MM' */ time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'weekly'; /** 0=Sunday through 6=Saturday */ day: number; time: string }
  /** Every N seconds (integer 1–86400). ScheduleInput.local commands only, outside the minute scheduler (no nextAt). */
  | { kind: 'every'; seconds: number }
  /** Triggered by GitHub events without timed runs (no nextAt). */
  | { kind: 'github'; event: ScheduleGithubEvent;
      /** Base branch for both PR events. Empty matches all. */ branch?: string;
      /** issue-labeled triggers when any listed label is added. Require at least one. */ labels?: string[];
      /** Triggering logins (PR author or person adding a label). Restrict to listed users or, if empty, repository writers. */ authors?: string[];
      /** Include draft PRs for pr-opened. */ drafts?: true;
      /** Allow anyone without checking permissions. Risky for public repositories. */ anyone?: true };

/** GitHub triggers include PR opening, failed checks on the PR head commit and issue labeling. Generated schedule-lists.ts is authoritative. */
export type ScheduleGithubEvent = (typeof SCHEDULE_GITHUB_EVENTS)[number];

/** Event used in prompt suffixes and logs. Titles, branches and labels may contain third-party text. */
export interface ScheduleEventInfo {
  kind: ScheduleGithubEvent;
  /** 'github.com/owner/repo' */
  repo: string;
  /** Deduplication key. pr:<repo>#<n>, checks:<repo>#<n>@<oid>, label:<event id> */
  key: string;
  number: number;
  title: string;
  url: string;
  /** Actor (PR author or person applying the label). */
  actor?: string;
  /** ISO event time. Use detection time for failed checks and transitions to ready. */
  at: string;
  baseBranch?: string;
  headBranch?: string;
  headOid?: string;
  label?: string;
  /** Triggered by a draft becoming ready. */
  ready?: true;
}

/** Persistent failure that stops monitoring. Raise one attention item on transition. */
export type ScheduleGithubError = (typeof SCHEDULE_GITHUB_ERRORS)[number];

/** Backend event state, read-only in the UI. Each poll update or event consumption writes the schedule row once. */
export interface ScheduleGithubState {
  /** Increment when conditions, folder or repository change and on pause or resume. */
  gen: number;
  /** Only timestamped events after this cutoff can trigger runs. */
  armedAt: string;
  /** Whether the first successful poll marked untimed events (failed checks and ready transitions) as seen. */
  primed?: true;
  /** Resolved base repository 'github.com/owner/repo' (upstream for forks). */
  repo?: string;
  /** Whether the resolved repository is upstream of the folder remote's fork, for display. */
  fromFork?: true;
  errorCode?: ScheduleGithubError;
  /** User-facing error including transient failures. Clear on successful polling. */
  error?: string;
  /** Localized error payload selected by UI language. Fall back to error. */
  errorI18n?: WireText;
  /** Processed keys and ISO timestamps. Prune only after 90 days, cap at 2000 and omit from UI. */
  seen: Array<[string, string]>;
  /** Pending events, oldest first, up to 20. */
  pending: ScheduleEventInfo[];
  /** Latest match from the last poll for immediate execution. */
  latest?: ScheduleEventInfo;
  /** The last poll filled the entire window and may have missed events. */
  partial?: true;
}

/**
 * Skip reasons include app-off when the app was closed and not-checked when sleep or an unresponsive app prevented checking.
 * too-old exceeds the 7-day catch-up window, previous-running indicates an active prior run and other-schedules means 3 other schedules are running.
 * For events, too-many indicates overflow beyond 20 pending events. changed discards pending events after condition, folder or repository changes.
 * no-permission indicates missing or unverified repository write access for the actor. partial indicates possible gaps beyond the polling window.
 * precheck-empty indicates exit code 1 with no work (count groups consecutive skips).
 * changed also covers precheck, folder, isolation or pause changes during a check, or a deadline or schedule ending just before submission.
 * Generated schedule-lists.ts from the phone contract is authoritative.
 */
export type ScheduleSkipReason = (typeof SCHEDULE_SKIP_REASONS)[number];
/** Precheck failures include exit (code other than 0 or 1), signal, timeout (over 60 seconds), spawn (shell launch failure) and no-folder (missing directory). */
export type SchedulePrecheckFail = (typeof SCHEDULE_PRECHECK_FAILS)[number];
/**
 * Timed schedules only. Run one command line in the user's shell in the scheduled directory.
 * Exit 0 runs, 1 skips as empty and other codes fail. attachOutput appends the first 4,000 characters of masked stdout as a prompt block.
 * Only the local Lair app can create or edit this. Snapshots omit command (ScheduleView.precheck).
 */
export interface SchedulePrecheck { command: string; attachOutput?: true }

/** Run log entry. starting means session creation is underway. Reconciliation sets started or failed. */
export interface ScheduleRun {
  start?: ScheduleStart;
  manualAI?: true;
  id: string;
  /** Original scheduled time (ISO), or click time for an immediate run. */
  due: string;
  /** Processing time (ISO). */
  at: string;
  trigger: (typeof SCHEDULE_RUN_TRIGGERS)[number];
  /** Defined by generated schedule-lists.ts from the phone contract. */
  phase: (typeof SCHEDULE_RUN_PHASES)[number];
  /** Trigger event including immediate selections, or the event denied permission or skipped as too-old. */
  event?: ScheduleEventInfo;
  /** Monitoring generation at commit. Abort if it differs just before starting. */
  gen?: number;
  /** Stop condition generation at startup, included only for schedules with stop.when. */
  stopGen?: number;
  /** Event ID assigned to a task script judge run. Count daily AI usage once per event on submission confirmation. */
  taskEventId?: string;
  /** Error code for persistent monitoring failures. */
  errorCode?: ScheduleGithubError;
  skip?: ScheduleSkipReason;
  /** Number of skips grouped by reason, omitted for too-old. */
  count?: number;
  /** User-facing failure message. */
  error?: string;
  /** Failure sequence number for read status comparisons. */
  failSeq?: number;
  sessionId?: string;
  turnId?: string;
  /** Immediate run request ID. */
  requestId?: string;
  /** Immediate run from a connection window, web or phone. Included as remoteRun in the run request origin. */
  remoteRun?: true;
  /** Entry committed during precheck. Selects the message if startup reconciliation marks it failed. */
  checking?: true;
  /** Precheck failure type and exit code with phase 'failed'. */
  precheckFail?: SchedulePrecheckFail;
  exitCode?: number;
  /** Localized error payload. Precheck failures also include the untranslated, masked stderr tail (errorTail). */
  errorI18n?: WireText;
  errorTail?: string;
}

/**
 * Stop conditions may coexist. Meeting any one ends the schedule.
 * maxRuns limits starts (integer 1–999). until bars new starts after an ISO timestamp with timezone. AI evaluates when (1–500 characters).
 */
export interface ScheduleStop { maxRuns?: number; until?: string; when?: string }

/** Generated schedule-lists.ts defines completion reasons once (one-off processed), count (limit), until (deadline) and condition (AI confirmed). */
export type ScheduleDoneReason = (typeof SCHEDULE_DONE_REASONS)[number];

/**
 * Command-only local task without AI. timeoutSeconds ranges from 1 to 3600 and defaults to 60.
 * Remote connections see only presence (ScheduleView.local). Remote schedule-save preserves stored values.
 */
export interface ScheduleLocal { command: string; timeoutSeconds?: number }
/**
 * With url, the script controls a dedicated hidden tab at that URL using profile for login scope.
 * Without url it runs on the computer without a tab. Only local windows and the local AI channel can read the source.
 */
export interface ScheduleScript { url?: string; profile?: string; on?: ScriptTrigger }
/**
 * With a script trigger, only matching occurrences generate events. Periodic ticks do not.
 * delegation fires on completion (optionally scoped by sessionId), task when another task event closes with a result, webhook on a POST to 127.0.0.1.
 * connector reads {id,data} JSON lines from a long-running command's stdout (cwd defaults to the working directory). The script decides what to detect, including absence.
 */
export type ScriptTrigger =
  | { source: 'delegation'; sessionId?: string }
  | { source: 'task'; scheduleId: string }
  | { source: 'webhook' }
  | { source: 'connector'; command: string; cwd?: string };
/** Observation results by exit code. 0 means ok, 1 empty, others fail. Time limits yield timeout. */
export type AutoRunResult = typeof SCHEDULE_AUTO_RESULTS[number];
export type AutoRunCause = 'time' | 'resume' | 'boot' | 'manual';
export type AutoGapCause = typeof SCHEDULE_AUTO_GAP_CAUSES[number];
/** Local task summary computed when listing. */
export interface ScheduleLocalState {
  running: boolean;
  lastAt?: string;
  lastResult?: AutoRunResult;
  gapCount: number;
  lastGap?: { from: string; to: string; cause: AutoGapCause };
}

/** Group runs with identical result, output and exit code using count. mergedTicks counts ticks coalesced during execution. */
export interface AutoRunView { kind: 'run'; startedAt: string; endedAt: string; result: AutoRunResult; exitCode: number | null; outputHead: string; count: number; mergedTicks: number; cause: AutoRunCause }
/** Local task log gap. missed counts skipped ticks during the gap. */
export interface AutoGapView { kind: 'gap'; fromAt: string; toAt: string; missed: number; cause: AutoGapCause }
/** 'schedule-local-log' interleaves runs and gaps newest first. nextOffset indicates more results. */
export interface ScheduleLocalLog { items: (AutoRunView | AutoGapView)[]; nextOffset?: number }

/** Fields sent by the UI to create or edit a schedule. */
export interface ScheduleInput {
  /** Select a target by model size. On edit, omit to preserve or pass null to pin the engine. */
  engineAny?: { tier: ModelTier } | null;
  /** Startup fallback for automatic account selection. On edit, omit to preserve or pass null to follow app settings. */
  startFallback?: boolean | null;
  name: string;
  prompt: string;
  repeat: ScheduleRepeat;
  engine: EngineId;
  model: string;
  effort?: string;
  /** auto selects automatically. On edit, omit to preserve or use an empty string to pin the engine login. */
  account?: string;
  projectPath: string;
  projectId?: string;
  /** Create a new worktree (Git) or isolated copy (non-Git) per run. */
  isolation?: { kind: 'worktree' } | { kind: 'copy' };
  /**
   * On edit, retain omitted prechecks unless precheckClear is set. Switching to event recurrence clears the precheck.
   * Remote edits (including phones) retain legacy behavior where omission clears the precheck. checkScheduleInput converts a null precheck to precheckClear.
   */
  precheck?: SchedulePrecheck;
  /** Clear the saved precheck on edit, equivalent to a null precheck input. Never persisted in Schedule. */
  precheckClear?: true;
  /** When present, run a local command without AI. repeat accepts every, once, hourly, daily, weekdays and weekly, excluding github. prompt may be empty. Fill missing engine and model on save from the calling request for AI creation or new chat defaults otherwise. */
  local?: ScheduleLocal;
  /** When present, run a task script without AI each interval. Set the command via task-action-set or save it with schedule-save using command. Follow local rules for repeat, prompt, engine and model. */
  script?: ScheduleScript;
  /** End condition. Omitting it on edit clears it. */
  stop?: ScheduleStop;
  /**
   * Choose new for a fresh chat per run, same to resume sessionId (new chat next time if omitted) or none for no link. Omit on edit to preserve.
   * 'none' disables automatic runs, manual runs and event monitoring. With 'same' and no sessionId, the next run creates a chat and the app records its ID for subsequent runs.
   * Omission defaults to 'new' on creation and preserves the saved value on edit.
   * Linked runs use the chat's engine, model, effort, account and folder. Script judgments use task settings.
   * Use projectPath for prechecks, GitHub monitoring and new chat creation. Use isolation only when creating chats.
   * For script tasks, this chat receives judge requests. Reject none. On AI creation, omission or same without an ID selects the calling chat (leave unset if it cannot resume).
   * Local command tasks cannot target a chat. Reject same and none.
   */
  chat?: { kind: 'new' } | { kind: 'same'; sessionId?: string } | { kind: 'none' };
  /** Only relevant when chat is 'same'. If enabled, send run results to that chat's parent as child chat results. Default off. Omit on edit to preserve the existing value. */
  notifyParent?: boolean;
}

export interface Schedule extends Omit<ScheduleInput, 'precheckClear' | 'engineAny' | 'startFallback'> {
  engineAny?: NonNullable<ScheduleInput['engineAny']>;
  startFallback?: boolean;
  id: string;
  paused?: true;
  deferred?: { due: string; trigger: 'time' | 'catch-up' | 'manual' | 'event'; at: string; requestId?: string; remoteRun?: true; manualAI?: true };
  /** Completed one-off or stop condition met. For legacy entries without doneReason, infer 'once' only when repeat is once. */
  done?: true;
  doneReason?: ScheduleDoneReason;
  /** ISO completion time, absent on old completed one-offs. */
  doneAt?: string;
  /** One-line AI explanation for condition completion (200 characters). */
  doneNote?: string;
  /** Session and request reporting condition fulfillment, retained for navigation after log rotation. */
  doneRun?: { sessionId: string; turnId: string };
  /** Confirmed starts, defaulting to 0 and reset to 0 on resume. */
  startedRuns?: number;
  /** Stop generation increments on stop.when edits or resuming a completed schedule. Defaults to 0. */
  stopGen?: number;
  /** Next scheduled check (ISO). Never moves backward and is absent when paused or finished. */
  nextAt?: string;
  createdAt: string;
  updatedAt: string;
  /** Latest 30 entries, newest first. */
  runs: ScheduleRun[];
  /** Last session created by this schedule for detecting a still-active prior run even after log rotation. */
  lastSessionId?: string;
  /** Latest failure sequence number and last one seen by the user. */
  failSeq?: number;
  seenFailSeq?: number;
  /** Last schedule-save request ID. */
  saveRequestId?: string;
  /** Monitoring state for event schedules (repeat.kind 'github'). */
  github?: ScheduleGithubState;
  /** Precheck generation starts at 0 and increments on precheck, projectPath, projectId or isolation changes, pause and resume. */
  precheckGen?: number;
  /** Obsolete AI-saved request budget reference. Ignored on execution and removed on next save. */
  budget?: BudgetRef;
}

/** UI schedule. running indicates an active previous run. Event schedules omit seen and include the last check time. */
export interface ScheduleView extends Omit<Schedule, 'github' | 'precheck' | 'local' | 'script'> {
  running: boolean;
  /** Script presence, trigger type, pending user input and action revision (recounted per backend startup). Source requires local 'schedule-precheck-get'. */
  script?: { set: true; on?: ScriptTrigger['source']; waiting?: true; judgeWait?: 'chat' | 'limit'; actionRev?: number };
  /** Local task presence only. Retrieve command text via 'schedule-precheck-get', unavailable remotely. */
  local?: { set: true; timeoutSeconds: number };
  localState?: ScheduleLocalState;
  /** Precheck presence only. Only local Lair windows can obtain command text via 'schedule-precheck-get'. */
  precheck?: { set: true; attachOutput?: true };
  github?: Omit<ScheduleGithubState, 'seen'> & { checkedAt?: string };
}

/** 'schedule-list' returns ScheduleView with up to 5 recent runs and precheck presence only. */
export interface ScheduleListResult { schedules: ScheduleView[] }

/** Repeated 'schedule-finish' calls for the same run return the original result and preserve the reason. */
export interface ScheduleFinishResult { ok: true; id: string; doneReason: 'condition'; doneAt: string; doneNote?: string }
