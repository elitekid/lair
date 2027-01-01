import type { ProviderLink } from './provider-accounts';
import { wire, WireError, type WireKey, type WireText } from '../shared/i18n/wire';
import type { InstructionLanguage } from '../shared/engine-text';
import type { Boundary } from '../shared/delegation-types';
import type { WorkerCapabilities } from '../shared/worker-capabilities';
import type { EngineRewind } from '../shared/send-cancel-types';
import type { Activity, AsyncQuestion, Approval, ApprovalQuestion, Attachment, DelegationToolFailure, ElicitationRequest, ElicitationValue, WorkerMode, ApprovalMode, EngineCapabilities, EngineCredits, EngineId, EngineInfo, EngineModel, EngineResetCredits, FailureCause, FailureKind, FileChangeSummary, LimitWindow, ModelCompactRange, NativeAgent, ResetCreditOutcome, RuleFile, SessionWebPolicy, Usage, WorkerActivityKind, WorkerActivityState } from '../shared/contracts';

/** Set repeat only for approvals the adapter confirms are shell commands. Otherwise disallow standing approval for this conversation. */
export interface EngineApproval extends Pick<Approval, 'kind' | 'itemId' | 'command' | 'commandI18n' | 'cwd' | 'reason' | 'details' | 'reasonI18n' | 'detailsI18n' | 'repeat'> {
  signal: AbortSignal;
  /** Complete set of write targets verified by the adapter from the original input. Unknown if absent. */
  targets?: { tool: string; paths: string[] };
}

export type ApprovalDecision = 'accept' | 'decline' | 'cancel';

/** Question from the engine to the user. */
export interface EngineQuestion {
  itemId?: string;
  questions: ApprovalQuestion[];
  signal: AbortSignal;
}

/** All questions answered, declined, or canceled because the run ended. */
export type QuestionDecision = { answers: Record<string, string> } | 'decline' | 'cancel';

/** Tool (MCP server) request already converted to a format the app can render. */
export interface EngineElicitation {
  request: ElicitationRequest;
  signal: AbortSignal;
}

/** Distinguish refusal from cancellation. Accepted URL requests have null content. */
export type ElicitationDecision = { action: 'accept'; content: Record<string, ElicitationValue> | null } | { action: 'decline' } | { action: 'cancel' };

/** Progress entries retained per request. Count excess entries without storing them. */
export const ACTIVITY_LIMIT = 200;

export class ExecutionUnknownError extends Error {}
/**
 * The engine could not find the thread to resume. Use this error only for failures before request processing.
 * The runner retries the same request once with a new engine thread and a full handoff.
 */
export class ThreadLostError extends Error {
  /** Key and arguments for predefined app messages. Otherwise message contains the original engine text. */
  constructor(message: string, readonly i18n?: WireText) { super(message); }
}
/** Failure confirmed and classified by the engine. */
export class EngineFailure extends Error {
  /**
   * Set cause for overload-related retry-later failures. For predefined runner messages, i18n holds the key and arguments.
   * Keep message as plain text. The runner copies i18n to errorI18n on the request record.
   */
  constructor(message: string, readonly failure: FailureKind, readonly cause?: FailureCause, readonly i18n?: WireText,
    /** Limit window identified from the error (Grok free tier message). Unknown if absent. */
    readonly windows?: LimitWindow[]) { super(message); }
}

export type EngineEvent =
  | { kind: 'thread'; threadId: string }
  /** Engine compaction may summarize away earlier app blocks. Resend them on the next request. Only completed automatic compactions set done (counted per request). Include preTokens only when reported. */
  | { kind: 'compacted'; running?: true; done?: { preTokens?: number } }
  | { kind: 'turn'; turnId: string }
  /** Started a new Codex thread with app tools (browser via dynamicTools). */
  | { kind: 'browser-tools' }
  /** The engine confirmed that a follow-up instruction entered the thread (Codex user message client ID). */
  /** Claude reports the last main-chain messageId before this instruction so undo can remove just the instruction. */
  | { kind: 'steered'; id: string; messageId?: string }
  /** The engine canceled a follow-up instruction on interruption. Only Claude reports this currently. */
  | { kind: 'steer-cancelled'; id: string }
  /** Claude main-chain message ID (assistant or tool result) used as an end-of-request rewind point. */
  | { kind: 'engine-mark'; id: string }
  /** The engine applied the rewind supplied with the next run. */
  | { kind: 'rewound' }
  | { kind: 'reply'; text: string }
  /** Asynchronous Codex question that does not block execution. Each ID arrives only once. */
  | { kind: 'async-question'; id: string; text: string; questions: AsyncQuestion['questions'] }
  | { kind: 'files'; paths: string[] }
  /** New state of a progress entry. Replace the previous state for the same ID. */
  | { kind: 'activity'; activity: Activity }
  /** Cumulative record for one native Codex subagent. Replace the entire record for the same ID. */
  | { kind: 'native-agent'; agent: NativeAgent }
  /** Summary of changes across the entire turn, sent once at the end of the run. */
  | { kind: 'changes'; changes: FileChangeSummary[]; dropped: number }
  /** Codex reported a saved generated image. The runner verifies and records it immediately. */
  | { kind: 'generated-image'; path: string; callId?: string; prompt?: string; /** Codex home in the engine environment, supplied by the adapter */ home?: string }
  /** One more action omitted because the progress log is full. */
  | { kind: 'activity-dropped' }
  /** Rules files the engine reported reading for this request. Context size arrives separately in the result. */
  | { kind: 'rules'; files: RuleFile[] }
  /** Auto-memory directory Claude reported at request start for this conversation. */
  | { kind: 'memory-dir'; path: string }
  /** Engine usage limit status. A rejected status means the limit was reached. */
  /** Usage limits reported during execution. Without status, update only window values. full covers all windows for this engine. */
  | { kind: 'limit'; status?: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: string; windows?: LimitWindow[]; credits?: EngineCredits; full?: boolean }
  /** i18n holds the key and arguments for predefined app progress text. Absent for engine text. */
  | { kind: 'progress'; text: string; i18n?: WireText };

/**
 * In service.ts onEngineEvent, these events modify only this request among view items (requests, delegations and compactions).
 * view-sig-cache.ts bumps only its revision. The activity branch updates the header budget via budget.noteTool, outside those items.
 * Remove an event here if its handler starts modifying another view item.
 */
export const TURN_ONLY_ENGINE_EVENTS: ReadonlySet<EngineEvent['kind']> = new Set<EngineEvent['kind']>(['reply', 'activity', 'activity-dropped', 'rules', 'memory-dir', 'engine-mark', 'progress']);

/**
 * One engine-reported web search or page open, collected per request by the runner.
 * Use EngineInput.onWeb separately because the final else in service.ts narrows to progress and onEvent forwards the entire union.
 * Adding this to EngineEvent would break compilation until the runner is updated. The events can be merged later.
 */
export type EngineWebEvent = { kind: 'web'; itemId: string; action: 'search' | 'open' | 'find'; query?: string; url?: string; finalUrl?: string;
  results?: Array<{ url: string; title?: string; snippet?: string }>; status: 'ok' | 'empty' | 'failed' | 'unknown'; code?: number; error?: string };

export interface SteerRequest { id: string; text: string; attachments?: Attachment[] }

/**
 * Execution context for an additional account. The runner computes and verifies home from the engine and account ID.
 * Omit for the default account (the engine's current login).
 */
export interface AccountRef {
  id: string; home: string;
  /** For a provider account, a per-run copy of connection settings and key. Never persist. */
  provider?: ProviderLink;
}
/** accepted means the engine received it. A rejected instruction was undelivered and can safely move to the next run.
 * Throw if no response arrives because delivery is unknown.
 * On rejection, sent=false means the adapter refused without attempting delivery, true means the engine refused after sending. Absent means unknown. */
export type SteerOutcome = { kind: 'accepted' } | { kind: 'rejected'; reason: string; sent?: boolean };

export interface EngineInput {
  requestId: string;
  attemptId: string;
  projectPath: string;
  /** Resolved absolute paths of extra folders fixed for this run, independent of current project settings. Claude and Codex only. Defaults to the base folder alone. */
  folders?: string[];
  model: string;
  /** Approval mode fixed for this request. */
  approval: ApprovalMode;
  /** Current approval mode. Granting full access from a card mid-run can override the initial approval. Only Codex network context approvals read this. */
  approvalNow?: () => ApprovalMode;
  /** Reasoning effort to send. Omit if absent. Grok ignores it. */
  effort?: string;
  /** Engine-reported speeds ID for Codex and Claude conversation runs. Defaults to the engine setting. */
  speed?: string;
  prompt: string;
  /** Handoff text prepended to the request. Exclude it from the request record. */
  context?: string;
  /** ACP delegation rules (opencode, kiro, qwen). The adapter prepends them to context only when app tools are attached, as determined after initialize. */
  appToolsContext?: string;
  attachments?: Attachment[];
  /** Folder holding this conversation's attachments. agy opens it at launch so files sent mid-run are readable. */
  attachmentFolder?: string;
  /** Attachment ID to JPEG resized to engine limits. Never persist. */
  imageCopies?: ReadonlyMap<string, Buffer>;
  threadId?: string;
  /** Fork threadId into a new thread instead of resuming it (Claude and Codex only). Run under the new ID reported by the engine. */
  forkThread?: true;
  /** Rewind to this point before resuming threadId (Claude and Codex message undo). Emit rewound once applied. */
  rewind?: EngineRewind;
  /** Web search policy fixed for this request. Defaults to enabled with unrestricted scope. */
  web?: SessionWebPolicy;
  /** Temporary conversation. Disable engine persistence and never resume. Callers omit threadId when ephemeral. */
  ephemeral?: true;
  /** Additional environment variables for the engine child process (worktree LAIR_PORT). */
  extraEnv?: Record<string, string>;
  /**
   * Chosen auto-compaction threshold. Without one, pass nothing so the engine compacts at its own point.
   * Claude takes CLAUDE_CODE_AUTO_COMPACT_WINDOW, Codex model_auto_compact_token_limit, agy AGY_CLI_AUTO_COMPACT_OVERRIDE and Grok GROK_AUTO_COMPACT_THRESHOLD_PERCENT.
   */
  autoCompactTokens?: number;
  /** Highest threshold of this model (EngineModel.compact.max) when known. Grok converts the threshold to a percentage of it. */
  autoCompactMax?: number;
  signal: AbortSignal;
  onEvent(event: EngineEvent): void;
  /** Engine web search and page open events. Discard unless the runner supplies this collector. */
  onWeb?(event: EngineWebEvent): void;
  onApproval(request: EngineApproval): Promise<ApprovalDecision>;
  /** Engine question for the user. Only adapters that receive questions call this. */
  onQuestion?(request: EngineQuestion): Promise<QuestionDecision>;
  /** Tool request. Only supporting adapters (Codex) call this. The adapter responds with cancel if absent. */
  onElicitation?(request: EngineElicitation): Promise<ElicitationDecision>;
  /**
   * Call once immediately before writing the run request to the engine. The runner records it as sent. If this throws, abort without sending and propagate the error.
   * All adapters must call at the same point for correct restart handling.
   */
  onDispatch?(): void;
  /** Call once when the run can accept follow-up instructions. Unsupported engines skip this. */
  onSteerReady?(steer: (request: SteerRequest) => Promise<SteerOutcome>): void;
  /**
   * App tools for the main model (delegation). Only supporting engines use them. Omit to provide no tools.
   * Codex receives APP_MCP_TOOL_NAMES through a per-attempt app MCP endpoint and the rest (browser) via dynamicTools at thread creation.
   */
  appTools?: AppTool[];
  /** Claude only. Include user-configured Claude Code MCP servers. Defaults to app-provided servers only. */
  userMcp?: boolean;
  /**
   * Proxies for registered app MCP servers. For each attempt the adapter exposes them at /mcp/<slug> via app-mcp-http.ts
   * and configures HTTP MCP servers named lair_<slug> through native engine settings. Proxies enforce policy and approvals.
   * Allow this attempt's lair_<slug> tools without prompting on Claude can_use_tool or Grok permission requests. Pass approve to Codex.
   */
  mcpRelays?: McpRelay[];
  /** Codex only. Include MCP servers from ~/.codex/config.toml by default. If false, set enabled=false for each name. */
  codexUserMcp?: boolean;
  /** Send via an additional account. Defaults to the primary account. */
  account?: AccountRef;
  /** Effective reply language for this request, used by Claude's quiet-turn notice. */
  answerLanguage?: { code: 'ko' | 'en' | 'ja' | 'zh'; name: string };
  /** Conversation instruction language for app instructions, tool descriptions and refusal messages. */
  instructionLanguage: InstructionLanguage;
  /** Language of human-readable adapter output (reply additions, activity titles and stored errors). */
  textLanguage: InstructionLanguage;
  /** Whether AI can use app features. Defaults to enabled. When disabled, omit app action rules from the instructions. */
  appActions?: boolean;
  /**
   * Whether find_app_action is reachable in this run (canReadMoreOn in delivery-queue.ts). Send core instructions if true and full instructions if false.
   * Defaults to appActions (guides in app-instructions.ts).
   */
  appGuides?: boolean;
  /** Whether shared Lair memory is enabled (non-temporary conversation with memory on). Defaults to enabled. Omit memory candidate rules when disabled. */
  commonMemory?: boolean;
  /** Minimal text-only call for quick reply summaries. Codex omits app developer instructions and disables shell tools. */
  minimal?: boolean;
  /**
   * Whether prefix engines should prepend app instructions. The service checks the last request on the binding to resume
   * via appRulesPending in app-rules-delivery.ts. Adapters prepend if threadId is absent or this flag is true.
   */
  appRulesPending?: boolean;
}

/**
 * Internal adapter delivery mode, outside the UI capability contract. system sends system instructions every run. thread-start sends once per new thread.
 * prefix prepends instructions only on new threads or when the last request has no record of receiving them.
 * resume-inject starts with system/developer instructions. Since resume ignores new instructions, inject revisions as developer messages (a request prefix for Grok).
 */
export type AppRulesDelivery = 'system' | 'thread-start' | 'prefix' | 'resume-inject';

/**
 * App tool for the main model. When invoked, call returns text for the model.
 * The adapter skips approval prompts for app tools.
 */
export interface AppTool {
  name: typeof mcpToolNames[number] | Extract<NamedAppTool, 'propose_settings' | `browser_${string}`>
    | 'list_files' | 'search_files'; // Worker-only tools, excluded from APP_MCP_TOOL_NAMES.
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP tool annotations. Mark tools that leave the environment unchanged with readOnlyHint. */
  annotations?: { readOnlyHint?: boolean };
  /** May defer until engine tool discovery. Only Claude does so (anthropic/alwaysLoad false). Codex cannot detect support and would hide tools on unsupported models. Grok already uses search_tool. */
  deferLoading?: boolean;
  /** signal cancels this call when the engine cancels it or the request ends or stops. */
  /** images contains base64 images for the model, used for preview browser captures. */
  /**
   * mcpResult is the original external MCP tools/call result (text, image and resource content, structuredContent, isError). Supply only sanitized results with secrets removed.
   * When present, ignore text, isError and images (leave text empty). HTTP and Claude adapters forward the object unchanged as the JSON-RPC result.
   * Codex dynamic tools serialize the object as JSON text without extending the protocol.
   */
  call(args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean; images?: Array<{ data: string; mimeType: string }>; mcpResult?: Record<string, unknown> }>;
}

/**
 * Proxy for one app MCP server. The runner creates it and the adapter only attaches it to the HTTP endpoint.
 * listTools returns policy-filtered original tool definitions. call returns an MCP CallToolResult, including isError results for refusals and failures.
 * Connect on the first listTools or call. The runner closes the connection when the attempt ends.
 */
export interface McpRelay {
  /** Engine-visible server name is `lair_${slug}`. */
  slug: string;
  listTools(signal: AbortSignal): Promise<Record<string, unknown>[]>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
}

/** App tools Codex receives via the app MCP endpoint (-c mcp_servers.lair_app) on both new and resumed threads. */
// work_card writes a request budget task card and uses this endpoint for both new and resumed threads.
// Register only tools with progress labels. run_app_action uses a separate key for action-specific titles.
type NamedAppTool = Extract<WireKey, `wireWork.activity.appTool.${string}`> extends `wireWork.activity.appTool.${infer Name}` ? Name : never;
const mcpToolNames = [
  'delegate', 'apply_delegation', 'restart_and_continue', 'ai_targets', 'find_app_action', 'run_app_action', 'work_card', 'mcp_find', 'mcp_call', 'computer',
] as const satisfies readonly (NamedAppTool | 'run_app_action')[];
export const APP_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(mcpToolNames);

/**
 * Delegated worker run with no retained conversation. Research and generation are read-only. Write mode edits files only in an isolated copy.
 * Shell access is for checks only. No mode has MCP. Only research can inherit web access via web. Stop raises AbortError and timeout raises WorkerTimeoutError.
 */
export interface WorkerInput {
  directory: string;
  model: string;
  /** Only model-reported reasoning efforts are allowed. Engines without support (Grok) ignore this. Defaults to the engine setting. */
  effort?: string;
  /** Account model speeds ID validated during resolution. Defaults to engine standard speed. Only Codex and Claude workers read it. */
  speed?: string;
  mode: WorkerMode;
  /** Computed by the runner via effectiveCapabilities. Adapter arguments, boundary and method instructions all derive from this value. */
  capabilities: WorkerCapabilities;
  task: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Workers lack app instructions, so embed the reply language line from the request prefix in the text when available. */
  answerLanguageLine?: string;
  /** Instruction language of the delegating conversation, used for worker prefixes and refusals. */
  instructionLanguage: InstructionLanguage;
  /** Language of human-readable adapter output, as in EngineInput.textLanguage. */
  textLanguage: InstructionLanguage;
  /** Write mode only. Resolved copy root. Restrict writes to this tree even if directory is a subfolder. */
  writeRoot?: string;
  /** Write mode only. Report PID and start time (ms) immediately after spawning so the app can terminate leftover workers on restart. */
  onPid?: (pid: number, startedAt: number) => void;
  /** The engine gave its final successful answer. Process cleanup may still take a while. */
  onAnswer?: (answer: Pick<WorkerResult, 'reply' | 'usage' | 'models' | 'costUsd'>) => void;
  /** Additional account for this worker. Defaults to the engine's primary account. */
  account?: AccountRef;
  /** Report one tool call. The receiver merges started and final (ok, error, unknown) events with the same ID. title is a short progress label. */
  onActivity?: (item: { id: string; title: string; kind?: WorkerActivityKind; tool?: string; target?: string; state?: WorkerActivityState; exitCode?: number; outputTail?: string; outputTruncated?: true }) => void;
  /** The engine dropped tool events past the display limit (activity-dropped). Mark the activity summary as truncated. */
  onActivityDropped?: () => void;
  /** Check mode only. Request approval for worker commands. Deny all commands if absent. */
  onApproval?: (request: EngineApproval) => Promise<ApprovalDecision>;
  /** Check mode only. Use the main request's approval mode (ask, workspace or full). Defaults to ask. */
  approval?: ApprovalMode;
  /**
   * Research only. Inherit the delegating conversation's web policy unchanged. Absence disables web access. Delegation sets this only for research,
   * using an empty object (enabled) if the conversation has no policy. Other worker modes ignore this field.
   */
  web?: SessionWebPolicy;
}

export interface WorkerResult {
  reply: string;
  usage: Usage | null;
  models?: string[];
  /** List-price equivalent for one worker run. The entire cumulative amount belongs to this new thread. Omit if unknown. */
  costUsd?: number;
  /** Notice that the engine retains worker history because it cannot delete conversations. */
  leftover?: string;
  /** Process tree cleanup (terminateProcessTree reaped). True confirms no survivors, false means survivors or failed verification, null or absent means unchecked. Errors may carry this too. */
  treeReaped?: boolean | null;
  /** Text received before failure or interruption, capped by the adapter at 20,000 characters. Stored in error.partial and excluded from results. */
  partialReply?: string;
  /** Up to 20 worker tool failure diagnostics, even on success. */
  toolFailures?: DelegationToolFailure[];
  /** Boundary enforced by the adapter, with blocking mechanisms per dimension. */
  boundary: Boundary;
  /** Identifies the scope of usage (e.g. 'claude-result-v1'). */
  usageScope: string;
  /** Subagent usage. Usually absent because workers do not spawn subagents. */
  subUsage?: Usage;
  /** Instruction files read by the worker. Absent means unknown, an empty array means zero observed. */
  rulesLoaded?: string[];
  /** Model response rounds, only when reported by the engine. */
  modelCalls?: number;
  /** ISO time the app received the first tool event. Added by the runner. */
  firstToolAt?: string;
}

/** Shared partialReply limit for failures and interruptions across adapter collection, error conversion and delegation row storage. */
export const WORKER_PARTIAL_REPLY_MAX = 20_000;

/** Shape of partial on failure, interruption and timeout errors. */
export type WorkerPartial = Partial<WorkerResult>;

/** Attach partial results and process tree cleanup status to the error and return the same error. */
export function withPartial<E extends Error>(error: E, partial: WorkerPartial, extra?: { treeReaped?: boolean | null }): E {
  return Object.assign(error, { partial }, extra);
}

export class WorkerTimeoutError extends WireError {
  constructor(minutes: number) { super(wire('wireEngine.worker.timeout', { minutes }), `위임 작업이 ${minutes}분 안에 끝나지 않아 멈췄어.`); this.name = 'WorkerTimeoutError'; }
}

export interface EngineResult {
  reply: string;
  threadId?: string;
  usage: Usage | null;
  /** Actual model reported by the engine. Leave empty if unknown. */
  models?: string[];
  /**
   * Cumulative engine-reported list-price equivalent in USD for this thread. The runner subtracts the previous total
   * to attribute cost to the request. This figure does not represent the billed amount.
   */
  costTotalUsd?: number;
  /**
   * Engine-reported cumulative thread usage including subagents. For Claude, sum modelUsage across models in the final result.
   * The runner subtracts the previous total to obtain request usage.
   */
  usageTotal?: Usage;
  /** Context size received by the last model call and the model's context window. Leave empty if unknown. */
  context?: { tokens: number; max: number };
}

/** Engine connection that may survive request completion. */
export interface EngineConnection {
  readonly engine: EngineId;
  /** Command fingerprint computed when opening this connection. */
  readonly fingerprint: string;
  /** Engine thread ID of the last completed request. */
  readonly threadId: string | undefined;
  /** Ready if the process is alive, neither closing nor busy, and reuse is allowed (e.g. no Codex prefix fallback). */
  reusable(): boolean;
  /** Recheck potentially changed engine settings on this connection without spawning. Codex compares disabled user MCP servers from config/read with startup values. Return true on a match. */
  revalidate?(signal?: AbortSignal): Promise<boolean>;
  /** Resolves when the process exits (close or PID termination after waiting). Never rejects. */
  readonly closed: Promise<void>;
  /** Close input and wait for exit. After the normal main-path timeout, terminate only this PID and spare descendants. Repeated calls return the same Promise. */
  close(): Promise<void>;
}

/** Run specification built once per request by prepare. */
export interface EngineLaunch {
  readonly fingerprint: string;
  /** Can connections opened with this spec be retained? Exclude temporary and forked threads and Claude sessions with user SessionEnd hooks. */
  readonly parkable: boolean;
  /**
   * Send the request over reuse if supplied, otherwise open a connection with this spec.
   * Resolve on engine completion (Claude result, Codex turn/completed) without waiting for process close. connection is the still-live connection that handled the request.
   * On failure, interruption or unknown outcome, close the connection and reject after close. The caller need not close it separately.
   */
  run(input: EngineInput, reuse?: EngineConnection): Promise<{ result: EngineResult; connection: EngineConnection }>;
}

/** Compact one engine thread without changing app conversation history. */
export interface CompactInput {
  projectPath: string;
  model: string;
  threadId: string;
  signal: AbortSignal;
  /** Same MCP settings as a normal request. */
  userMcp?: boolean;
  /** Additional account that opened this thread. Defaults to the primary account. */
  account?: AccountRef;
  /** Reply language name for the quiet-turn notice. Omit the notice if absent. */
  answerLanguageName?: string;
  /** Conversation instruction language. */
  instructionLanguage: InstructionLanguage;
  /** Conversation web search settings to match the normal request tool list. */
  web?: SessionWebPolicy;
  /** Match the main run's app instructions (EngineInput.appActions). Defaults to enabled. */
  appActions?: boolean;
  /** Same as EngineInput.appGuides. Defaults to appActions. */
  appGuides?: boolean;
  /** Match the main run's app instructions (EngineInput.commonMemory). Defaults to enabled. */
  commonMemory?: boolean;
}

export interface CompactResult {
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  summary?: string;
  /** Only when summary is truncated at 60,000 characters. chars is the appended suffix length and i18n is the key for the entire suffix. */
  summaryTail?: { chars: number; i18n: WireText };
  /** Cumulative thread cost after compaction. Move only the baseline to exclude compaction cost from the next request. */
  costTotalUsd?: number;
}

/**
 * One handoff summary for an engine switch. With threadId, summarize a fork without modifying the original engine thread.
 * Otherwise summarize only the app history in prompt. Neither path retains a new thread.
 */
export interface SummarizeInput {
  projectPath: string;
  model: string;
  threadId?: string;
  prompt: string;
  signal: AbortSignal;
  /** Same MCP settings as normal requests so the fork can reuse the previous request's cache. */
  userMcp?: boolean;
  /** Additional account for summarization. For forks use the account that opened the original thread. Defaults to the primary account. */
  account?: AccountRef;
  /** Reply language name for the quiet-turn notice. Omit the notice if absent. */
  answerLanguageName?: string;
  /** Conversation instruction language. */
  instructionLanguage: InstructionLanguage;
  /** Language of human-readable adapter output, as in EngineInput.textLanguage. */
  textLanguage: InstructionLanguage;
  /** Conversation web search settings to match the normal request tool list. */
  web?: SessionWebPolicy;
  /** Match the main run's app instructions (EngineInput.appActions). Defaults to enabled. */
  appActions?: boolean;
  /** Same as EngineInput.appGuides. Defaults to appActions. */
  appGuides?: boolean;
  /** Match the main run's app instructions (EngineInput.commonMemory). Defaults to enabled. */
  commonMemory?: boolean;
  /**
   * Minimal call to summarize just this text (quick reply summary). Claude disables tools, omits MCP and slash commands and uses only a short system instruction.
   * Codex and Grok already use one-shot calls. Minimize app instructions and tools where possible.
   */
  minimal?: boolean;
}

export interface SummarizeResult {
  /** Model reply. The runner strips follow-up suggestions and result report blocks. */
  text: string;
  usage: Usage | null;
  durationMs?: number;
  /** Engine-reported cumulative cost. Forks inherit the original thread's total. */
  costTotalUsd?: number;
}

/**
 * One device-code login in an app-specific engine directory.
 * done resolves on login, rejects with a reason on failure or expiry and rejects with AbortError on cancellation.
 */
export interface EngineLoginSession {
  /** Browser URL for the user. The main process opens it only if it matches the engine's allowed pattern. */
  url: string;
  /** Device code to verify in the browser. Absent for pasted-code login (remote agy) and existing sessions. */
  code?: string;
  expiresAt: string;
  /** Login completed without a URL because the account was already signed in. */
  already?: boolean;
  /** Submit a browser code to the engine (remote agy only). Reject with a reason if invalid. */
  submit?(code: string): Promise<void>;
  done: Promise<void>;
  cancel(): void;
  /** Settles after all login children (hidden PTY and verification processes) close. */
  exited?: Promise<void>;
}

/** Login options. The gateway sets remote for the domain handler on remote device clicks. In that case agy asks for a pasted code without opening a browser. */
export interface LoginOptions { remote?: boolean }

/**
 * Additional account login. The engine opens the default browser and reports the URL. Two flows are supported.
 * For pasted codes (Claude), submit sends the browser code to the engine and rejects with a reason if invalid.
 * Device-code engines (Grok and Codex) report code without submit and finish automatically after browser approval.
 * done resolves on confirmed login and rejects on failure, expiry or cancellation.
 * already indicates an existing login that completed without a code card.
 */
/** Child process cleanup result used only by cleanup in Codex loginAccount and logoutAccount for additional accounts. */
export interface AccountLoginCleanup {
  childDone: boolean;
  treeGone: true | 'unknown';
  cleanupError?: string;
}

export interface AccountLoginSession {
  url: string;
  expiresAt: string;
  /** Device code for the user to verify in the browser. */
  code?: string;
  /** Already signed in. Skip the code card. */
  already?: boolean;
  submit?(code: string): Promise<void>;
  done: Promise<void>;
  cancel(): void;
  /** Settles after login child communication ends regardless of success. */
  exited?: Promise<void>;
  /** Settles after process tree cleanup for additional Codex accounts only. Settlement does not imply cleanup succeeded. */
  cleanup?: Promise<AccountLoginCleanup>;
}

export interface CodingEngine extends Pick<EngineInfo, 'loginConfirmed'> {
  id: EngineId;
  /** Default model for new conversations and fallback when the engine provides no list. */
  defaultModel: string;
  fallbackModels: string[];
  /** Measured capabilities shared by the runner and UI. */
  capabilities: EngineCapabilities;
  /** App instruction delivery mode used by app-rules-delivery.ts for collapsed progress indicators and pending delivery checks. */
  appRules: AppRulesDelivery;
  /** Engines without app tools omit the app actions section. Follow settings if absent. */
  appRulesNoActions?: true;
  /** When account is supplied, check using that additional account's directory. */
  inspect(signal?: AbortSignal, account?: AccountRef): Promise<EngineInfo>;
  /**
   * Query subscription limits by window without invoking the model. Set limited only if the engine explicitly reports
   * whether ordinary use is blocked. Omit if unknown.
   */
  readLimits?(signal?: AbortSignal, account?: AccountRef): Promise<{ windows: LimitWindow[]; credits?: EngineCredits; resetCredits?: EngineResetCredits; limited?: boolean; models?: EngineModel[] }>;
  /** Claude only. Read threshold ranges for these models without calling one. Slow, so callers run it in the background. Omit models without an answer. */
  readCompactRanges?(models: readonly EngineModel[], signal?: AbortSignal, account?: AccountRef): Promise<Map<string, ModelCompactRange>>;
  /**
   * Codex only. Spend one limit reset credit exclusively on a manual confirmation dialog or card action. Never automate.
   * An exception means the outcome is unknown. Do not assume the credit was spent.
   */
  consumeResetCredit?(idempotencyKey: string, signal?: AbortSignal, account?: AccountRef): Promise<Exclude<ResetCreditOutcome, 'unknown' | 'busy' | 'unavailable'>>;
  run(input: EngineInput): Promise<EngineResult>;
  /** Claude and Codex only. Build a single spec from startup fields. run still opens and closes a fresh connection. */
  prepare?(input: EngineInput): Promise<EngineLaunch>;
  /** Only for engines with capabilities.compaction. Throw AbortError on interruption and an exception with the reason on failure. */
  compact?(input: CompactInput): Promise<CompactResult>;
  /** Only for engines with capabilities.summary. Throw ThreadLostError for a missing fork source and AbortError on interruption. */
  summarize?(input: SummarizeInput): Promise<SummarizeResult>;
  /** Only for engines that support delegated worker runs. */
  runWorker?(input: WorkerInput): Promise<WorkerResult>;
  /** Only for engines signing in under an app-specific directory. Return once URL and code are available. Leave host login untouched. */
  login?(signal?: AbortSignal, options?: LoginOptions): Promise<EngineLoginSession>;
  logout?(): Promise<void>;
  /** Only for engines with capabilities.accounts. Sign in or out only in additional account directories. Never use the primary account. */
  loginAccount?(account: AccountRef, signal?: AbortSignal, options?: LoginOptions): Promise<AccountLoginSession>;
  /** Append note to the status line after logout if present (Codex server logout result). */
  logoutAccount?(account: AccountRef): Promise<void | { note?: string; cleanup?: Promise<AccountLoginCleanup> }>;
}
