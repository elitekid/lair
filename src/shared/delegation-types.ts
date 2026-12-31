import type { ApprovalMode, EngineId, SentFrom } from './core-types';
import type { StartChoice } from './start-choice';
import type { WireText } from './i18n/wire';
import type { PolicyLayer, RoleId } from './role-policy';
import type { DELEGATION_CHANGE_OUTCOMES, DELEGATION_HANDOFF_CAUSES, DELEGATION_MAIN_APPLY_BY, DELEGATION_MAIN_APPLY_STATES, DELEGATION_PREVIEW_ACTIONS, DELEGATION_PREVIEW_STATES, WORKER_ACTIVITY_KINDS, WORKER_ACTIVITY_STATES } from './schedule-lists';

export interface Usage {
  inputTokens: number;
  cachedInputTokens: number | null;
  outputTokens: number;
  /** Claude cache_creation_input_tokens, already included in inputTokens. */
  cacheWriteTokens?: number;
}

/**
 * Transient delegation usage total. Sum tokens only for runs reporting usage (known) and costs only for those reporting amounts (costKnown).
 * runs counts executions. Include cacheWriteTokens only if a run reported cache writes.
 */
export interface DelegationUsageTotal { runs: number; known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; cacheWriteTokens?: number; costUsd?: number; costKnown?: number }

/** Failover due to limits or overload. id is unique within the delegation and at records the switch time (ISO). Older records omit both. */
/** cause classifies the switch reason for localized rendering. */
export interface DelegationHandoffEvent { from: string; to: string; reason: string; cause?: (typeof DELEGATION_HANDOFF_CAUSES)[number]; id?: string; at?: string }

/** Worker progress includes tool call count, short title of the last tool and latest update time (ISO). */
export interface DelegationProgress { tools: number; last?: string; at: string }

/** Per-engine usage totals computed by the runtime across the entire chat. */
export interface SessionUsage {
  engines: {
    engine: EngineId;
    /** Finished requests sent to the engine and the subset reporting usage. */
    requests: number;
    known: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    /** Sum of request shares of engine-reported amounts and number of requests with amounts. Omit both if none reported. */
    costUsd?: number;
    costKnown?: number;
  }[];
  /** Context compaction count. Totals exclude compaction usage. */
  compactions: number;
  /** Optional handoff summary usage tracked separately from engine totals. */
  summaries?: { count: number; known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd?: number; costKnown?: number };
  /**
   * Delegation worker usage grouped by worker engine, separate from engine totals.
   * Omit if there were no delegations.
   */
  delegations?: { engine: EngineId; count: number; known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd?: number; costKnown?: number }[];
  /**
   * Usage by role across retained delegation records. runs counts model executions, one per write candidate.
   * known counts usage reports and costKnown counts those with costs. Legacy delegations without a role use 'none'.
   */
  delegationRoles?: { role: RoleId | 'none'; runs: number; known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd?: number; costKnown?: number }[];
  /** Usage by engine and account name. Missing name denotes the engine default. Count write candidates under the delegation's recorded account. */
  delegationAccounts?: { engine: EngineId; account?: string; name?: string; runs: number; known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd?: number; costKnown?: number }[];
}

/** Worker tool execution types and statuses reported by the engine. */
/** The phone contract defines list values re-exported by generated schedule-lists.ts. */
export { WORKER_ACTIVITY_KINDS, WORKER_ACTIVITY_STATES } from './schedule-lists';
export type WorkerActivityKind = typeof WORKER_ACTIVITY_KINDS[number];
export type WorkerActivityState = typeof WORKER_ACTIVITY_STATES[number];
/** Per-delegation activity count and character limits for target and outputTail shared by workers, aggregation and storage. */
export const DELEGATION_ACTIVITY_MAX = 300;
export const DELEGATION_ACTIVITY_TARGET_MAX = 500;
export const DELEGATION_ACTIVITY_OUTPUT_MAX = 600;
/** Shell delegation script naming rules and count limit shared by UI, input validation and storage reads. */
export const SHELL_SCRIPT_NAME = /^(?=[A-Za-z0-9._-]*[A-Za-z0-9])(?![.-])[A-Za-z0-9._-]{1,64}$/;
export const SHELL_SCRIPT_MAX = 20;
/** Limit target to 500 characters. Include exitCode only when reported numerically and outputTail only for commands (last 600 characters). */
export interface DelegationActivity { id: string; kind: WorkerActivityKind; tool: string; target?: string; state: WorkerActivityState;
  exitCode?: number; outputTail?: string; outputTruncated?: true; at: string }
export interface DelegationActivitySummary { total: number; read: number; search: number; list: number; command: number; web: number; edit: number; other: number;
  failed: number; unconfirmed: number; capped?: true }

/**
 * interrupted means the app exited during delegation. Skip delivery and automatic reruns.
 * unknown means missing termination evidence such as a supervisor result file or confirmed cleanup.
 * Do not infer interruption. Only an explicit user retry can rerun it.
 */
export type DelegationStatus = 'running' | 'completed' | 'failed' | 'timeout' | 'stopped' | 'interrupted' | 'unknown';

/** Worker tool failure stages. app-check means app rejection, prepare app setup, execute tool launch failure and tool other tool errors. */
export interface DelegationToolFailure {
  tool: string;
  at: string;
  stage: 'app-check' | 'prepare' | 'execute' | 'tool';
  kind: string;
  message: string;
}

/** Usage for one run before failover due to limits or overload. */
export interface DelegationPriorUsage { engine: EngineId; model: string; account?: { id: string; name: string }; usage?: Usage | null; engineModels?: string[]; costUsd?: number }

/**
 * Write delegation scope and candidates. root is the source key root (Git root or resolved chat working directory).
 * scopeRel locates the chat working directory under root ('' if identical). startRel locates the worker start under scopeRel using '/' separators.
 * baseCheckpoint captures the source baseline at delegation acceptance.
 */
export interface DelegationWrite {
  root: string;
  git: boolean;
  scopeRel: string;
  startRel: string;
  attemptsRequested: number;
  baseCheckpoint?: string;
  /** Per-delegation undo expiry for finished delegations beyond the recent request retention limit. */
  undoExpiredAt?: string;
  attempts: DelegationAttempt[];
  /** Apply and undo history. The latest entry represents current state. */
  ops?: DelegationApplyOp[];
  /** applied confirms the chosen candidate was applied, discarded means all discarded and absence means undecided. */
  outcome?: { kind: 'applied'; attemptId: string; opId: string; at: string; by?: 'main' | 'user' } | { kind: 'discarded'; at: string };
}

/** Candidate file change from initial to result snapshot. unknown indicates exclusion or read failure in the result snapshot, distinct from deletion. */
export interface DelegationFileChange { path: string; kind: 'added' | 'modified' | 'deleted' | 'unknown'; added?: number; removed?: number; binary?: boolean; reason?: string; /** Message key for the snapshot exclusion reason. Absent on older records. */ reasonI18n?: WireText }

/** Write candidate. place exists only while the copy remains on disk. */
export interface DelegationAttempt {
  id: string;
  /** Worker model actually invoked. Absent if copy preparation ended the attempt. Count candidates only with this flag or usage data. */
  workerStarted?: true;
  /** One-based. */
  index: number;
  engine: EngineId;
  model: string;
  /** Actual candidate effort. Defaults to the original delegation effort or the new target's effort after failover. */
  effort?: string;
  /** Requested candidate speed tier ID. Omission uses engine speed without inheriting the delegation setting. */
  speed?: string;
  /** Actual candidate account ID and name. Omit for engine default. Update to the new account on usage limit failover. */
  account?: { id: string; name: string };
  /** Runs before rate limit or overload failover retained separately to preserve usage and cost. */
  priorUsage?: DelegationPriorUsage[];
  status: DelegationStatus | 'preparing';
  place?: { kind: 'worktree' | 'copy'; dir: string };
  /** Copy removal time and reason (no-changes, applied, discarded, session-deleted or orphan). */
  placeRemoved?: { at: string; reason: string };
  /** Repository-relative '/' paths of new ignored worker files that retain an otherwise unchanged copy (up to WRITE_IGNORED_NEW_MAX). Exclude from candidate changes. */
  ignoredNew?: string[];
  startCheckpoint?: string;
  afterCheckpoint?: string;
  /** All changed files. The UI limits display. Omit if unavailable and explain in filesError. */
  files?: DelegationFileChange[];
  filesError?: string;
  /** Localization key and arguments for fixed result snapshot errors. Falls back to filesError. */
  filesErrorI18n?: WireText;
  /** Reason application is blocked, such as out-of-scope changes, unchecked paths or unknown outcomes after stopping. Absence allows application. */
  blocked?: string;
  /** Localization key and arguments for fixed snapshot failures. Falls back to blocked. */
  blockedI18n?: WireText;
  /** Worker completion after app exit is unverified. Retain copy and pid. Permit a fresh start but block application. */
  resultUnknown?: true;
  /** Surviving processes after worker termination (treeReaped === false) prevented cleanup. Show changes, block application via blocked and retain the copy. */
  reapFailed?: true;
  /** Account distribution assigned the engine default login. Distinguishes legacy missing account values that inherit the delegation account. */
  defaultAccount?: true;
  /** Store only the first 10,000 characters of the last worker reply and include at most 6,000 in delegation results. Never retain the full oversized reply. */
  reply?: string;
  /** Partial reply from a failed or stopped worker (up to 10,000 characters). For reference on incomplete candidates only. */
  partialReply?: string;
  /** Up to 20 worker tool failure diagnostics. */
  toolFailures?: DelegationToolFailure[];
  usage?: Usage | null;
  engineModels?: string[];
  costUsd?: number;
  error?: string;
  /** Localization key and arguments for app-generated errors only. Falls back to error. */
  errorI18n?: WireText;
  /** Worker pid and start time (ms) for terminating survivors on restart. Clear on completion. */
  pid?: number;
  pidStartedAt?: number;
  startedAt: string;
  completedAt?: string;
}

/** One write delegation apply or undo operation. Save before writing and record results per file. */
export interface DelegationApplyOp {
  id: string;
  kind: 'apply' | 'undo';
  attemptId: string;
  /** main indicates application scheduled by the main chat via apply_delegation. user indicates a card action and is assumed for legacy records. */
  by?: 'main' | 'user';
  /** Apply while excluding conflicting files. */
  skipConflicts?: boolean;
  stage: 'preparing' | 'writing' | 'done' | 'partial' | 'failed' | 'interrupted';
  beforeCheckpoint?: string;
  afterCheckpoint?: string;
  files: Array<{ path: string; action: 'write' | 'delete'; result: 'pending' | 'written' | 'deleted' | 'skipped' | 'failed'; reason?: string;
    /** Message key for restart recovery reason. Absent on older records. */ reasonI18n?: WireText;
    /** For result 'skipped', use this code to distinguish identical files (same) from excluded conflicts (conflict). These are the only cases. Avoid parsing reason. */ skip?: 'same' | 'conflict';
    /** File written by line-merging current source and candidate. Undo compares writtenSha with current contents. */ merged?: true;
    /** Hex sha256 of intended merged contents. Undo and restart recovery use it to identify actual writes. */ writtenSha?: string;
    /** Intended merged file type (regular or executable) checked alongside writtenSha. Older records compare contents only. */
    writtenKind?: 'file' | 'exec' }>;
  /** ID of the apply operation reversed by undo. */
  undoOf?: string;
  error?: string;
  errorI18n?: WireText;
  startedAt: string;
  completedAt?: string;
}

/** Apply preview from 'delegation-view'. Forward version, a hash of the entire decision, unchanged to 'delegation-change' apply. */
export interface DelegationApplyPreview {
  error?: string;
  version: string;
  items: Array<{ path: string; action: (typeof DELEGATION_PREVIEW_ACTIONS)[number]; state: (typeof DELEGATION_PREVIEW_STATES)[number]; reason?: string; reasonI18n?: WireText }>;
  write: number;
  remove: number;
  same: number;
  conflicts: number;
  /** Reason application is unavailable (candidate blocked, another active run, etc.). Disable execution when present. */
  blocked?: string;
  /** Localization key and arguments for fixed runtime messages. Falls back to blocked. */
  blockedI18n?: WireText;
}
/** 'delegation-change' response. op records this operation. */
export interface DelegationChangeResult {
  outcome: (typeof DELEGATION_CHANGE_OUTCOMES)[number];
  message: string;
  /** Localization key and arguments for fixed runtime messages. Falls back to message. */
  messageI18n?: WireText;
  op?: DelegationApplyOp;
}
/** 'delegation-steer-text' response. missing means no text was found. */
export interface DelegationSteerText { text: string; blocks: number; missing?: true; /** Estimated reconstruction using current settings because original assembly options were unavailable. */ estimated?: true }

/**
 * Research reads working files and generation produces text without tools.
 * Command mode runs a model-written shell command in the background without a worker engine.
 */
export type DelegationMode = 'research' | 'generate' | 'command' | 'write' | 'check';
/** Worker engine modes cover research, generation, writing and verification. Writing uses an isolated copy. check returns text like research and generation. */
export type WorkerMode = Exclude<DelegationMode, 'command'> | 'check';

/** Task delegated by the main model via a tool. UI state includes only hasResult for result availability. */
/** Target for direct and tool delegations. Fix only supplied fields and resolve the rest. The runtime rejects empty objects. */
export interface DelegateTargetInput { engine?: EngineId; model?: string; effort?: string; account?: string; /** Speed tier ID. 'default' forces standard speed even for a Fast role target. */ speed?: string }

/** Command supervision metadata. startedAt uses the process-tree captureStartId format. */
export interface DelegationSupervisor { pid: number; startedAt?: string; supervisorPid?: number }

export interface Delegation {
  id: string;
  /** Request invoking the delegation tool. */
  turnId: string;
  /** Request budget ID. Its chat is the one in Turn.budget when that names this ID, else budgetOwner, else the chat containing the delegation. */
  budgetId?: string;
  /** The conversation owning budgetId, when it is not the one containing the delegation. */
  budgetOwner?: string;
  /**
   * The user ended the budget borrowed from another chat for this. That chat's next request replaces the budget, so the end is kept here.
   * Also set on a result still held when a chat comes back from the trash after that budget was replaced, unless a new message continued it.
   */
  budgetEnded?: true;
  /** Delegation target omitted for mode 'command' to avoid showing a secondary model on shell commands. */
  engine?: EngineId;
  model?: string;
  mode: DelegationMode;
  /** Worker or command shell directory within the chat working directory. */
  directory: string;
  /** Instructions. Command cards show a single line using the description or command prefix. */
  task: string;
  /** Command-only text (up to 8,000 characters), description, timeout in minutes, exit code, absolute output path and truncation flag. */
  command?: string;
  description?: string;
  timeoutMinutes?: number;
  /** Shell exit code, null on signal termination or unknown status. */
  exitCode?: number | null;
  outputFile?: string;
  /** Output exceeded 64 MB. The file retains only the first 64 MB. */
  outputTruncated?: boolean;
  /** Output file creation or write failure. Only the last 20,000 characters remain as the result. */
  outputFileError?: string;
  /** Translation key present only with outputFileError. Display original text if the key is absent or unknown. */
  outputFileErrorI18n?: WireText;
  /** Command-only shell pid, start marker and supervisor pid from the supervisor launch notice. Used only to check process survival on restart. */
  supervisor?: DelegationSupervisor;
  /** Command result file (<output file>.result.json) read or write error. Does not affect status decisions. */
  resultFileError?: string;
  /** One-line explanation of unknown status including the process liveness check. */
  unknownReason?: string;
  /** Localization key and arguments for app-generated unknownReason. Falls back to unknownReason. */
  unknownReasonI18n?: WireText;
  /** Process check for unknown outcomes used to release write reservations. alive means running, gone means absent without proving termination and unchecked means unverifiable. */
  unknownProcess?: 'alive' | 'gone' | 'unchecked';
  /** Engine worker pid and start marker (captureStartId) reported just after launch. Used only to check process survival on restart. */
  worker?: DelegationSupervisor;
  /** User confirmation time that an unknown delegation ended. Preserve unknown status but lift retry, restart and write reservation restrictions. */
  unknownReleasedAt?: string;
  /** Attempt number matched against the result file, default 1. Each retry creates a record with retryOf and the next number, preserving earlier attempts. */
  attempt?: number;
  /** Original first-attempt delegation ID for retries only. */
  retryOf?: string;
  /** Immediate predecessor delegation ID for follow-ups only. */
  followupOf?: string;
  /** Follow-up position in the lineage (1 through FOLLOWUP_LIMIT). Absent on initial delegations. */
  followupCount?: number;
  /** Finished but waiting for the same request's result bundle before enqueueing. Clear on enqueue. */
  deliveryWait?: true;
  /** Delivery attempt history only. deliveredTurnId remains authoritative for delivery status. */
  delivery?: { attempts: DeliveryAttempt[] };
  /** Command stop reason persisted before sending stop. After app exit, use it for stop results to distinguish cancellation, timeout and interruption. Defaults to cancellation. */
  stopReason?: 'user' | 'timeout' | 'delete' | 'closing';
  status: DelegationStatus;
  createdAt: string;
  completedAt?: string;
  /** Result text up to 70,000 characters. truncated indicates only a prefix remains. */
  result?: string;
  resultTruncated?: boolean;
  hasResult?: boolean;
  /** Large completed delegation fields (result, partialResult and candidate reply) moved to a separate table. at records when, and result and partialResult indicate prior presence. */
  archived?: { at: string; result?: true; partialResult?: true; activity?: true; task?: true };
  /** Partial reply up to 20,000 characters after failure, timeout or cancellation. Exclude from final results. */
  partialResult?: string;
  /** Up to 20 worker tool failure diagnostics without credentials or raw logs. */
  toolFailures?: DelegationToolFailure[];
  error?: string;
  /** Localization key and arguments for app-generated errors. Falls back to error. */
  errorI18n?: WireText;
  /** Worker-reported usage, actual model and list-price equivalent, if known. */
  usage?: Usage | null;
  engineModels?: string[];
  costUsd?: number;
  /** Request delivering the result to the engine. Absent until delivery. */
  deliveredTurnId?: string;
  /**
   * When a late result file resolves a reported unknown outcome to completion, failure, cancellation, timeout or interruption, record the time and deliver one correction to the original request. Preserve deliveredTurnId.
   * Keep existing queue and pause rules for delivery without rerunning the task.
   */
  correctedAt?: string;
  /** Request carrying the corrected result. Presence confirms correction delivery. */
  correctionDeliveredTurnId?: string;
  /** Copies, candidates and application records for mode 'write' only. */
  write?: DelegationWrite;
  /**
   * Role policy records the main model's role, policy layer providing the selected target, supplied effort
   * and one-line reason for skipping the first choice. Preserve launch values without re-evaluating current policy. Absent for legacy records and commands.
   */
  role?: RoleId;
  policySource?: PolicyLayer;
  effort?: string;
  /** Requested speed tier ID. Fast on the card does not guarantee actual engine speed. */
  speed?: string;
  fallback?: string;
  /** Localization key for fallback in the card viewer's language. Defaults to literal fallback. */
  fallbackI18n?: WireText;
  startChoice?: StartChoice;
  /** Limit or overload failover history for cards. from and to use "engine model · account name". */
  handoffs?: DelegationHandoffEvent[];
  /** Explicit tool inputs preserved on retry. Only supplied fields appear. direct serves this purpose for direct delegations. */
  requested?: { target?: DelegateTargetInput; role?: RoleId; mode?: WorkerMode; folder?: string; timeoutMinutes?: number };
  /** Worker account ID and name only. Never record secrets such as keys. Omit for engine default. */
  account?: { id: string; name: string };
  /**
   * Main chat application scheduled once via apply_delegation. attempt is one-based. Use the existing card application path after the main request ends.
   * scheduled awaits execution, done confirms application, conflict lists excluded paths in detail, stale means changed candidate or folder, partial means incomplete application and failed means failure.
   */
  /** Distinguish pending manual results predating migration from results the main chat already received. */
  applyReview?: 'main' | 'canceled';
  mainApply?: { attempt: number; at: string; state: (typeof DELEGATION_MAIN_APPLY_STATES)[number]; conflicts?: number; detail?: string; by?: (typeof DELEGATION_MAIN_APPLY_BY)[number] };
  /** Notify the main chat once after restart about a delegation interrupted without results by app exit. deliveredTurnId prevents repeat enqueueing after delivery. */
  restartNotice?: true;
  /** Undoing a sent message removed the initiating request. Preserve history but exclude from model delivery, queue entries and bundle timers. */
  deliveryCanceled?: true;
  /** Interruption caused by app exit. */
  interruption?: 'app-exit';
  /** App exit notification already queued. Avoid enqueueing again on every restart. */
  restartQueued?: true;
  /** Pending approval for verification commands after request completion or command retries. Transient snapshot display only. */
  pendingApproval?: { id: string; command: string; cwd: string; reason: string; at: string };
  /** Write result awaits application per backend writeApplyWaiting. Transient snapshot display only. */
  applyWaiting?: true;
  /** Origin defaults to tool (main delegation tool). direct denotes a user request. */
  origin?: 'tool' | 'direct';
  /** Direct request record (origin direct). The app assigns requestId and the UI supplies clientRequestId for deduplication. */
  direct?: { requestId: string; clientRequestId: string; task: string; at: string; approval: ApprovalMode; target?: DelegateTargetInput; role?: RoleId; mode?: WorkerMode;
    /** Present only when explicitly requested. Retries preserve omission. */
    folder?: string; timeoutMinutes?: number;
    /** Predecessor ID exactly as supplied for a follow-up. Used to compare requests sharing an ID. */
    continueOf?: string;
    /** Direct delegation origin inherited by result requests. Human sources use local or remote. AI app actions use ai pointing to the calling request. */
    sentFrom?: SentFrom };
  /** Single ISO deadline ending the run including all failovers. */
  deadlineAt?: string;
  /** Target resolution. by identifies explicit selection, role, default mode role or settings default. filled lists inferred fields. */
  resolved?: { by: 'target' | 'role' | 'mode-role' | 'auto' | 'setting'; filled?: string[] };
  /** Include research and generation usage before limit-triggered failovers in totals. */
  priorUsage?: DelegationPriorUsage[];
  /** Notice of retained worker chat history for engines without deletion support. Absent if nothing remains. */
  leftover?: string;
  /** Transient progress display populated only from the runtime memory map during snapshot creation. */
  progress?: DelegationProgress;
  /** Engine-reported worker tool execution totals. Details live in the result text table. */
  activitySummary?: DelegationActivitySummary;
  /** Up to 300 engine-reported tool executions. Move to the result text table after completion and omit from UI state. */
  activity?: DelegationActivity[];
  /** Persisted execution history excluded from UI and remote state. */
  runs?: DelegationRun[];
  /** App-determined result code present only for normal termination (RunEnd ok). */
  outcome?: DelegationOutcome;
  /** Transient usage total from backend delegationUsageTotal populated only for the chat view. */
  usageTotal?: DelegationUsageTotal;
  /** Backend-computed follow-up availability for chat display only. Hide the button when absent, including on older backends. */
  followupAllowed?: true;
  /** Transient follow-up dialog target supplied with followupAllowed. account matches DelegateTargetInput.account (ID or default marker). */
  followupTarget?: { engine: EngineId; model?: string; effort?: string; account?: string; speed?: string };
}

/** Worker report markers. End the final reply with a `<<<LAIR_REPORT v1 runId>>>` line, JSON and closing marker. */
export const REPORT_MARKER = 'LAIR_REPORT';
export const REPORT_VERSION = 'v1';
export const REPORT_END = '<<<END_LAIR_REPORT>>>';

/** Report parsing limits on characters and counts. Mark overflow truncated. block limits the serialized report and raw limits input considered for parsing. */
export const REPORT_LIMITS = { block: 4000, raw: 16000, summary: 600, missingItems: 10, missingChars: 300, evidenceItems: 10, evidenceChars: 200 } as const;

/** Maximum follow-ups per delegation lineage, also used by the UI. */
export const FOLLOWUP_LIMIT = 2;

/** Default attempt number for unnumbered first attempts. Retries store nextAttempt in a new record. Compare against the result file number. */
export const FIRST_ATTEMPT = 1;

/** One attempt to deliver results to the main chat. at marks the start of engine writes (turn uses send time). accepted confirms receipt, refused means explicit rejection and unknown means written without confirmation. */
export interface DeliveryAttempt {
  via: 'steer' | 'turn';
  turnId: string;
  at: string;
  state: 'accepted' | 'refused' | 'unknown';
  extra?: 'correction' | 'apply';
}

/** Delegation tool input limits for done and returns. */
export const CONTRACT_LIMITS = { doneItems: 5, doneChars: 200, returnsChars: 300 } as const;

/** Run termination based on engine facts. reap-failed means cleanup could not be confirmed. */
export type RunEnd = 'ok' | 'failed' | 'timeout' | 'stopped' | 'interrupted' | 'unknown' | 'reap-failed';
/** Report status. structured is valid, unstructured lacks a valid block, empty lacks both body and summary and legacy predates reporting. */
export type ReportState = 'structured' | 'unstructured' | 'empty' | 'legacy';
export type ReportOutcome = 'done' | 'partial' | 'blocked';
/** App outcome code extends report outcome with empty and unstructured results. */
export type DelegationOutcome = ReportOutcome | 'empty' | 'unstructured';

/** Worker report values after applying limits. */
export interface WorkerReport {
  outcome: ReportOutcome;
  summary: string;
  /** Unmet completion criteria and reasons. */
  missing: { item: string; reason: string }[];
  /** Evidence such as file and line, URL or executed command. */
  evidence: string[];
  /** At least one limit caused truncation. */
  truncated?: true;
  /** Format issue such as 'missing-string' despite successful parsing. */
  formatIssues?: string[];
}

/** Contract supplied to the worker for one run. */
export interface DelegationRunContract {
  /** Set only when different from the delegation task to avoid duplicate storage. */
  task?: string;
  /** Completion criteria. */
  done: string[];
  /** Whether criteria came from tool input or defaulted to the task itself. */
  doneSource: 'input' | 'task';
  /** Expected return format. */
  returns?: string;
}

/**
 * Enforcement mechanisms. os uses the operating system, engine-rule engine tool lists and decisions, app the approval channel and none no enforcement.
 */
export type Means = 'os' | 'engine-rule' | 'app' | 'none';

/** Each worker boundary dimension lists mechanisms blocking the corresponding action. */
export interface Boundary {
  read: { files: Means[]; shell: Means[] };
  write: { files: Means[]; shell: Means[] };
  shell: Means[];
  network: { shell: Means[]; web: Means[] };
}

/** One initial, follow-up, candidate or failover run of a delegation. */
export interface DelegationRun {
  /** Report marker ID consisting of `r` and 8 hexadecimal digits. */
  id: string;
  kind: 'initial' | 'followup' | 'attempt' | 'reassign';
  /** Write candidate ID for candidate runs and their failovers only. */
  attemptId?: string;
  /** Request starting this run. */
  turnId: string;
  contract: DelegationRunContract;
  /** Target fixed at launch. */
  engine: EngineId;
  model: string;
  effort?: string;
  speed?: string;
  account?: { id: string; name: string };
  /** Termination based on engine facts. */
  end?: RunEnd;
  reportState?: ReportState;
  report?: WorkerReport;
  /** Valid report with outcome done and nothing missing. */
  contractMet?: boolean;
  /**
   * assignedAt marks receipt before checks. launchedAt marks worker launch via adapter onPid or immediately after calling the run function if unreported.
   * firstToolAt marks the first tool event received by the app, endedAt receipt of a worker result or error and queuedAt delivery enqueueing.
   */
  times: { assignedAt: string; launchedAt?: string; firstToolAt?: string; endedAt?: string; queuedAt?: string };
  /** Launch attempts increment on reinvocation after rejection. at records the run function call and pid identifies that attempt's worker. */
  launches: { at: string; reason: 'start' | 'retry-after-refusal'; pid?: number }[];
  /** Usage for this run, if known. Each worker run starts a fresh engine chat, so count the full report. */
  usage?: Usage | null;
  /** Subagent share. Absent if none or unknown. */
  subUsage?: Usage;
  /** Usage semantics marker such as 'claude-result-v1'. */
  usageScope?: string;
  costUsd?: number;
  /** Adapter-enforced boundaries by dimension. */
  boundary?: Boundary;
  /** Instruction file paths read by the worker. Absence means unknown and an empty array confirms none observed. */
  rulesLoaded?: string[];
  /** Model response round count only when reported by the engine. */
  modelCalls?: number;
}
