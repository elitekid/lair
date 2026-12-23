import { codexRulesBody } from './app-rules-delivery';
import { engineStartFailure, spawnEngine } from './engine-children';
import { stdinGone } from './engine-command';
import { t, wire, wireKo, WireError, type WireText } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import { lastCodexSandboxNote } from './codex-sandbox-probe';
import { PATH_MAX } from './input-limits';
import { repeatableCommand } from './command-allows';
import { trackWorkerRun } from './worker-run';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { readdir, stat } from 'node:fs/promises';
import { fingerprintOf } from './engine-keepalive';
import { attachmentNotice, ENGINE_IMAGE_INPUT } from './engine-images';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { startAppMcpHttp, type AppMcpHttp } from './app-mcp-http';
import { homedir } from 'node:os';
import { hostCodexHome, isHostCodexHome } from './codex-home';
import { writeCodexConfirmRules } from './confirm-commands';
import { isAbsolute, join } from 'node:path';
import { createCodexActivity, type AppFailureText } from './codex-activity';
import { codexLimitUpdate } from './limits';
import { APP_MCP_TOOL_NAMES, EngineFailure, ExecutionUnknownError, ThreadLostError, WORKER_PARTIAL_REPLY_MAX, type AppTool, type EngineApproval, type EngineConnection, type EngineInput, type EngineLaunch, type EngineResult, type McpRelay, type SteerOutcome, type SteerRequest } from './engine-contract';
import type { ApprovalQuestion, ElicitationRequest, FailureCause, FailureKind, RuleFile } from '../shared/contracts';
import { elicitationOpenUrl } from '../logic/elicitation';
import { parseElicitationSchema, validElicitation, validQuestions } from './approval-shapes';
import { appInstructions } from '../logic/app-instructions';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { turnChangesNative } from './checkpoint-native';
import { within } from './workspace';
import { systemFolderOf } from './broad-scope';
import { captureStartId, terminateProcessTree, type TerminateResult } from './process-tree';
import { attachWindowsJob } from './win-job';
import { checkWritePath } from './write-guard';
import { codexSkillsOffArgs } from './skills-off';
import type { Attachment, SessionWebPolicy, Usage } from '../shared/contracts';
import type { InstructionLanguage } from '../shared/engine-text';
import { normalizeSites } from '../shared/web-sources';
import { PendingCalls } from './rpc-pending';
import { redactProviderKeys } from './provider-accounts';

const MAX_LINE = 4 * 1024 * 1024;
/** Tool names for app actions including history.read-delegation. Assume both when no tool list is supplied. */
const APP_ACTION_TOOL_NAMES: readonly string[] = ['find_app_action', 'run_app_action'];

/**
 * Share Codex app tool routing between runCodexAppServer and the service's result truncation check in codexAppToolsReach.
 */
export function codexAppToolSplit<Tool extends { name: string }>(args: { readOnly: boolean; resumed: boolean; ephemeral?: boolean; appTools: readonly Tool[] | undefined }): { mcp: Tool[]; dynamic: Tool[] } {
  const tools = args.appTools ?? [];
  return {
    mcp: args.readOnly || args.ephemeral ? [] : tools.filter(tool => APP_MCP_TOOL_NAMES.has(tool.name)),
    dynamic: args.resumed ? [] : tools.filter(tool => !APP_MCP_TOOL_NAMES.has(tool.name)),
  };
}

/** Does Codex receive app action discovery and execution via app MCP or dynamic tools? Assume both when appTools is omitted. */
export function codexAppToolsReach(args: { resumed: boolean; appTools?: readonly { name: string }[] }): boolean {
  const split = codexAppToolSplit({ readOnly: false, resumed: args.resumed, appTools: args.appTools ?? APP_ACTION_TOOL_NAMES.map(name => ({ name })) });
  return [...split.mcp, ...split.dynamic].some(tool => APP_ACTION_TOOL_NAMES.includes(tool.name));
}

type CodexUserInput = [{ type: 'text'; text: string; text_elements: [] }, ...Array<{ type: 'localImage'; path: string }>];

/** Shared turn/start and turn/steer input includes text, attachment notes and localImage entries. Prepend prefix for handoffs. */
function codexUserInput(prompt: string, attachments: Attachment[], language: InstructionLanguage, prefix = ''): CodexUserInput {
  const fileContext = attachmentNotice(attachments, language);
  const text = `${prefix}${prompt || engineText(ENGINE_TEXT.attachments, language).emptyPrompt}${fileContext}`;
  const userInput: CodexUserInput = [{ type: 'text', text, text_elements: [] }];
  const image = ENGINE_IMAGE_INPUT.codex!;
  for (const file of attachments) {
    if (file.name.includes('.') && image.types[file.name.slice(file.name.lastIndexOf('.')).toLowerCase()] && file.size <= image.maxBytes) {
      userInput.push({ type: 'localImage', path: file.path });
    }
  }
  return userInput;
}
/**
 * Allow larger lines only for imageGeneration, mcpToolCall and dynamicToolCall results carrying base64 images or long text.
 * Discard parsed lines and bound retained activity and answers separately.
 * An aggregate output cap interrupted valid long runs with uncertain outcomes without limiting memory.
 */
const MAX_LARGE_LINE = 48 * 1024 * 1024;
/** Maximum wait in ms for close after worker exit and descendant cleanup before closing streams. */
const CLOSE_AFTER_REAP_MS = 2000;
const LARGE_MARK_WINDOW = 64 * 1024;
/** Buffer diff notifications matching this prefix as raw bytes without decoding. */
const DIFF_HEAD = '{"method":"turn/diff/updated","params":{';
const DIFF_HEAD_BYTES = Buffer.from(DIFF_HEAD);
const DIFF_SORTED_HEAD = Buffer.from(`${DIFF_HEAD}"diff":"`);
/** Mark app failures in items with a symbol key that external JSON file change entries cannot supply. */
const APP_FAILURE = Symbol('appFailure');
const LARGE_ITEM_TYPES =['imageGeneration', 'mcpToolCall', 'dynamicToolCall'];
const IMAGE_RESULT_KEYS = ['result', 'resultBase64', 'result_base64', 'base64', 'b64_json', 'imageBase64', 'image_base64'];

/** Map codexErrorInfo failure categories to next actions on the result card. */
function failureKind(info: unknown): FailureKind {
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] ?? '' : '';
  switch (key) {
    case 'usageLimitExceeded': case 'sessionBudgetExceeded': return 'usage-limit';
    case 'contextWindowExceeded': return 'context-window';
    case 'rateLimitExceeded': case 'serverOverloaded': case 'internalServerError': case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed': case 'responseStreamDisconnected': case 'responseTooManyFailedAttempts': return 'retry-later';
    case 'unauthorized': return 'auth';
    case 'cyberPolicy': case 'misalignmentPolicyViolation': return 'policy';
    case 'sandboxError': return 'sandbox';
    default: return 'other';
  }
}
/** For empty failure messages, use the supplied category and extra details. Mask keys before truncation. Return empty text if both are missing. */
function emptyFailureFacts(error: Record<string, unknown> | undefined): string {
  const info = error?.codexErrorInfo ? `codexErrorInfo=${redactProviderKeys(JSON.stringify(error.codexErrorInfo)).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}` : '';
  const more = typeof error?.additionalDetails === 'string' && error.additionalDetails.trim() ? `additionalDetails=${redactProviderKeys(error.additionalDetails.trim()).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}` : '';
  return [info, more].filter(Boolean).join(' · ');
}
/** Treat server overload in codexErrorInfo as an overload failure. */
function failureCause(info: unknown): FailureCause | undefined {
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] ?? '' : '';
  return key === 'serverOverloaded' ? 'overloaded' : undefined;
}
const MAX_REPLY = 4 * 1024 * 1024;
const RPC_TIMEOUT = 30_000;
/** Disable memory, hooks, apps and plugins in temporary conversations per Codex 0.159.3 features. */
/**
 * Set web_search to "disabled" or "live" and scope sites via tools.web_search allowed_domains.
 * Scope limits search results only. Page opens remain possible. Include only normalizeSites hosts in the inline TOML table.
 */
export function webArgs(web: SessionWebPolicy | undefined): string[] {
  if (web?.off === true) return ['-c', 'web_search="disabled"'];
  const sites = normalizeSites(web?.sites);
  return ['-c', 'web_search="live"', ...(sites?.length ? ['-c', `tools.web_search={allowed_domains=[${sites.map(site => `"${site}"`).join(',')}]}`] : [])];
}

export const EPHEMERAL_CODEX_ARGS = ['-c', 'features.memories=false', '-c', 'features.hooks=false', '-c', 'features.apps=false', '-c', 'features.plugins=false'];
/** On Windows, unsandboxed commands require approvals that research and write workers deny. Enable isolation for workers and read-only or workspace-write main turns to avoid repeated write prompts. Skip full access. Prefer MXC, falling back to unelevated without administrator setup. */
const WINDOWS_SANDBOX_ARGS = ['-c', 'windows.sandbox="unelevated"', '-c', 'features.prefer_mxc=true'];
const EPHEMERAL_REFUSED = '이 Codex 버전에서는 임시 대화를 기록 없이 실행할 수 없어.';
const STOP_TIMEOUT = 15_000;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type RecordValue = Record<string, unknown>;
type RpcId = string | number;
type Counter = { input: number; output: number; cached: number | null };

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function abortError(): Error {
  return Object.assign(new Error('Codex가 실행 중단을 확인했어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.confirmed', { engine: 'Codex' }) });
}
/** Stopped before dispatch. Codex never received the request. */
export function notSentError(): Error {
  return Object.assign(new Error('보내기 전에 중지했어. Codex에 보내지 않았어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.notSent', { engine: 'Codex' }) });
}
function errorOf(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }
/** Explicit rejection after receipt by Codex, distinct from no response on timeout or disconnect. */
class RpcResponseError extends Error {}
function key(id: RpcId): string { return `${typeof id}:${id}`; }
function rpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}
function counter(value: unknown): Counter | undefined {
  const counts = object(value);
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!counts || !valid(counts.inputTokens) || !valid(counts.outputTokens)) return;
  return { input: counts.inputTokens, output: counts.outputTokens,
    cached: valid(counts.cachedInputTokens) ? counts.cachedInputTokens : null };
}

/**
 * -c mcp_servers={} merges without disabling anything. Set mcp_servers.<name>.enabled=false per server.
 * Parse only the config/read result from the running app-server to avoid a separate lookup process.
 * Throw before sending if any server name cannot be disabled.
 */
function mcpServerNames(result: unknown): string[] {
  const names = Object.keys(object(object(object(result)?.config)?.mcp_servers) ?? {});
  // Reject names with dots or spaces because configuration keys cannot target them for disabling.
  if (names.length > 200 || names.some(name => !/^[A-Za-z0-9_-]{1,100}$/.test(name))) throw new WireError(wire('wireEngine.codex.mcpNameUnsafe'), 'Codex MCP 서버 이름을 끌 수 없는 모양이라 요청을 보내지 않았어.');
  return names;
}

/**
 * Inherit host login and user settings without changing saved configuration or approval rules.
 * Use accountArgs only for additional accounts. Pass an empty array for the default account.
 */
type CodexOptions = { worker?: true; /** Worker mode selects approvals, sandbox and disabled tools. Omit for main conversation behavior. */ workerMode?: 'research' | 'generate' | 'write' | 'check';
  /** Writable copy root for write workers, defaulting to the working directory. */ writeRoot?: string;
  /** Disable shell tools for the none capability. Capabilities determine arguments and adapters enforce them. */ shellOff?: boolean;
  /** Report PID and start time immediately after spawning a worker. */ onPid?: (pid: number, startedAt: number) => void;
  /** Read-only handoff summaries use research isolation (read-only sandbox with user MCP, plugins and apps disabled). */ readOnly?: true };

/** Build one startup-only specification before spawning. Share it between fingerprinting and connection setup. Ignore prompts and callbacks. */
interface CodexSpec {
  binary: string;
  env: NodeJS.ProcessEnv;
  accountArgs: readonly string[];
  apiKey: string | undefined;
  options: CodexOptions;
  readOnly: boolean;
  /** Does this run require user MCP names from config/read? */
  lookup: boolean;
  /** Disable all discovered user MCP servers for temporary runs or disabled user MCP. */
  mcpOffAll: boolean;
  cwd: string;
  model: string | undefined;
  approvalPolicy: string;
  sandboxMode: string;
  sandboxPolicy: Record<string, unknown>;
  engineArgs: string[];
  appRulesBody: string | undefined;
}

/** Validate prompt, attachments and model separately from startup settings. */
function checkRequest(input: EngineInput): void {
  if ((!input.prompt.trim() && !input.attachments?.length) || !input.model.trim()) throw new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.');
  if (input.threadId && !THREAD_ID.test(input.threadId)) throw new WireError(wire('wireEngine.codex.badResumeThread'), '재개할 Codex 대화 번호가 올바르지 않아.');
  if (input.ephemeral && input.threadId) throw new WireError(wire('wireEngine.run.ephemeralNoResume'), '임시 대화는 엔진 대화를 이어 쓰지 않아.');
}

/** Resolve app MCP tools and relays for each request because handlers change. */
function codexToolsOf(input: EngineInput, spec: Pick<CodexSpec, 'readOnly'>): { split: { mcp: AppTool[]; dynamic: AppTool[] }; wantAppTools: AppTool[]; wantRelays: McpRelay[] | undefined } {
  // Share a relay endpoint via -c for delegation and restart tools. Omit for temporary requests.
  // Browser dynamicTools bypass this endpoint.
  const split = codexAppToolSplit<AppTool>({ readOnly: spec.readOnly, resumed: Boolean(input.threadId), ephemeral: input.ephemeral, appTools: input.appTools });
  // Relay entries from the app MCP registry except for temporary requests.
  const wantRelays = input.mcpRelays?.length && !spec.readOnly && !input.ephemeral ? input.mcpRelays : undefined;
  return { split, wantAppTools: split.mcp, wantRelays };
}

async function buildCodexSpec(input: EngineInput, binary: string, env: NodeJS.ProcessEnv, accountArgs: readonly string[], apiKey: string | undefined, options: CodexOptions): Promise<CodexSpec> {
  // Select isolation by approval policy.
  const readOnly = options.readOnly === true || options.workerMode === 'research' || options.workerMode === 'generate';
  // Always disable user MCP in temporary conversations.
  const { wantAppTools, wantRelays } = codexToolsOf(input, { readOnly });
  // Read required MCP names via config/read on the running app-server without launching a lookup process.
  // Pass name-dependent settings in the thread request's config field.
  const lookup = Boolean(readOnly || input.ephemeral || wantRelays || wantAppTools.length || input.codexUserMcp === false);
  const sandboxMode = readOnly ? 'read-only' : input.approval === 'full' ? 'danger-full-access' : input.approval === 'workspace' ? 'workspace-write' : 'read-only';
  // Under never, additional account app rules and default account user rules may deny commands before automatic approval.
  const defaultFullAccess = !options.worker && accountArgs.length === 0 && sandboxMode === 'danger-full-access';
  const noRules = defaultFullAccess && await readdir(join(env.CODEX_HOME?.trim() || hostCodexHome(), 'rules'))
    .then(names => !names.some(name => name.endsWith('.rules')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  const workerMode = options.worker ? options.workerMode : undefined;
  // Only verification uses untrusted. Writing uses on-request for ordinary sandboxed commands. Workers deny escalation, dangerous commands and unsandboxed Windows prompts.
  // The sandbox confines in-copy patches. Outside patches require approval through the shared write-guard path check.
  const approvalPolicy = noRules || workerMode === 'generate' ? 'never' : workerMode === 'check' ? 'untrusted' : 'on-request';
  // Version 0.160 rejects approval_policy = "untrusted" in -c at startup. Configure on-request and send untrusted only via thread/start and turn/start.
  const configApprovalPolicy = approvalPolicy === 'untrusted' ? 'on-request' : approvalPolicy;
  const sandboxPolicy: Record<string, unknown> = readOnly ? { type: 'readOnly', networkAccess: false }
    : input.approval === 'full' ? { type: 'dangerFullAccess' }
    // On Windows omit additional OS directories only from writable roots. Protected roots break sandbox setup for all commands. Use approvals for those writes.
    : input.approval === 'workspace' ? { type: 'workspaceWrite', writableRoots: options.writeRoot ? [options.writeRoot] : [input.projectPath, ...(input.folders ?? []).filter(folder => process.platform !== 'win32' || systemFolderOf(folder) === undefined)], networkAccess: false,
      excludeTmpdirEnvVar: workerMode === 'write', excludeSlashTmp: workerMode === 'write' }
    : { type: 'readOnly', networkAccess: false };
  // Enable questions in default collaboration mode only for processes accepting questions. Use -c because --enable aborts on unknown features. Preserve saved settings.
  const questionArgs = input.onQuestion && !options.worker ? ['-c', 'features.default_mode_request_user_input=true'] : [];
  const engineArgs = ['app-server', '--stdio', ...accountArgs, ...questionArgs, '-c', `approval_policy="${configApprovalPolicy}"`,
    '-c', `sandbox_mode="${sandboxMode}"`, '-c', 'approvals_reviewer="user"',
    // Version 0.163 hides MCP tools inside exec so models can miss lair_app. Always expose the bundle directly in request tools. Empty bundles have no effect.
    '-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__lair_app"]', ...webArgs(input.web), ...(readOnly ? ['--disable', 'plugins', '--disable', 'apps'] : []), ...codexSkillsOffArgs(input.projectPath),
    ...(input.ephemeral ? EPHEMERAL_CODEX_ARGS : []), ...((options.worker && options.shellOff) || input.minimal === true ? ['-c', 'features.shell_tool=false'] : []),
    // For main conversations apply only when sandboxMode differs from danger-full-access.
    ...(process.platform === 'win32' && (options.worker ? !options.shellOff && (readOnly || workerMode === 'write') : sandboxMode !== 'danger-full-access') ? WINDOWS_SANDBOX_ARGS : []),
    // Disable worker project instructions such as AGENTS.md. The loader in codex-rs/core/src/agents_md.rs still reads CODEX_HOME user instructions.
    // Keep the existing CODEX_HOME because it contains authentication files that must stay in place.
    ...(options.worker ? ['-c', 'project_doc_max_bytes=0'] : []),
    // Enable automatic in-turn compaction at this token count. Omit when disabled.
    ...(input.autoCompactTokens ? ['-c', `model_auto_compact_token_limit=${input.autoCompactTokens}`] : [])];
  // Request follow-up suggestions and work reports via developer instructions.
  // Worker default uses the configured Codex model and skips app response guidance.
  // Build app instructions once for developerInstructions and reinsertion on resume.
  const baseRules = options.worker || input.minimal === true ? undefined
    : appInstructions(input.instructionLanguage, { appActions: input.appActions !== false, memory: input.commonMemory !== false, web: input.web?.off !== true, engine: 'codex', guides: input.appGuides });
  // For default accounts restrict installation and forced termination through instructions only to preserve external CLI settings. Omit restrictions for full access.
  // Tell ask and automatic workspace modes that approval can permit sandbox-blocked writes. Low-effort models may otherwise stop at read-only.
  const appRulesBody = codexRulesBody(baseRules, input.instructionLanguage, input.approval === 'full', readOnly, accountArgs.length === 0);
  return { binary, env, accountArgs, apiKey, options, readOnly, lookup, mcpOffAll: Boolean(readOnly || input.ephemeral || input.codexUserMcp === false),
    cwd: input.projectPath, model: options.worker && input.model === 'default' ? undefined : input.model, approvalPolicy, sandboxMode, sandboxPolicy, engineArgs, appRulesBody };
}

/** Write confirmation rules only in managed additional account directories. Preserve the user's default Codex home. */
function confirmRulesArgs(spec: Pick<CodexSpec, 'env' | 'accountArgs'>): [string, boolean] {
  const home = spec.env.CODEX_HOME?.trim() || hostCodexHome();
  return [home, spec.accountArgs.length > 0 && !isHostCodexHome(home)];
}

/** Thread request settings (cwd, model, approval, sandbox and developer instructions). */
function threadSettingsOf(spec: CodexSpec): Record<string, unknown> {
  return { cwd: spec.cwd, ...(spec.model ? { model: spec.model } : {}), approvalPolicy: spec.approvalPolicy,
    approvalsReviewer: 'user', sandbox: spec.sandboxMode, ...(spec.appRulesBody !== undefined ? { developerInstructions: spec.appRulesBody } : {}) };
}

/** Replace app MCP endpoint and secret with stable fingerprint placeholders. */
type DoorAddress = Pick<AppMcpHttp, 'url' | 'authorization' | 'token' | 'relayUrl'>;
const DOOR_PLACEHOLDER: DoorAddress = { url: '<app-door-url>', authorization: 'Bearer <app-door-token>', token: '<app-door-token>', relayUrl: slug => `<relay-door-url:${slug}>` };

/** Thread config uses the same keys and values as -c. Never log or persist it because it contains tokens. */
function threadConfigOf(mcpOff: readonly string[], relays: readonly McpRelay[] | undefined, appDoor: boolean, door: DoorAddress | undefined): Record<string, unknown> {
  const threadConfig: Record<string, unknown> = {};
  for (const name of mcpOff) threadConfig[`mcp_servers.${name}.enabled`] = false;
  if (door && relays) {
    for (const relay of relays) {
      const key = `mcp_servers.lair_${relay.slug}`;
      threadConfig[`${key}.url`] = door.relayUrl(relay.slug);
      threadConfig[`${key}.http_headers`] = { Authorization: `Bearer ${door.token}` };
      threadConfig[`${key}.default_tools_approval_mode`] = 'approve';
      threadConfig[`${key}.tool_timeout_sec`] = 1800;
      threadConfig[`${key}.startup_timeout_sec`] = 30;
    }
  }
  if (door && appDoor) {
    threadConfig['mcp_servers.lair_app.url'] = door.url;
    threadConfig['mcp_servers.lair_app.http_headers'] = { Authorization: door.authorization };
    threadConfig['mcp_servers.lair_app.default_tools_approval_mode'] = 'approve';
    threadConfig['mcp_servers.lair_app.tool_timeout_sec'] = 1800;
    threadConfig['mcp_servers.lair_app.startup_timeout_sec'] = 30;
  }
  return threadConfig;
}

/** Supply browser tools only when starting a conversation. Resume has no corresponding field. */
function dynamicToolsOf(dynamic: readonly AppTool[]): Array<{ type: string; name: string; description: string; inputSchema: Record<string, unknown> }> {
  return dynamic.map(({ name, description, inputSchema }) => ({ type: 'function', name, description, inputSchema }));
}

/** Internal connection handle. Expose only EngineConnection externally. */
interface CodexLink {
  connection: EngineConnection;
  /** Send one request. Keep the connection open on success. Close before rejecting failure, stop or uncertain outcomes. */
  run(input: EngineInput, reuse: boolean): Promise<EngineResult>;
  /** Await close and return worker treeReaped status for runCodexAppServer. */
  closeMark(): Promise<{ treeReaped?: boolean | null }>;
}
/** Reuse only connections opened with a specification from prepare. */
const codexLinks = new WeakMap<EngineConnection, CodexLink>();

/**
 * Inherit host login and user settings without changing saved configuration or approval rules.
 * Use accountArgs only for additional accounts. Pass an empty array for the default account.
 * Workers and summaries start fresh, send once and wait for close and descendant cleanup before returning.
 */
export async function runCodexAppServer(input: EngineInput, binary: string, env: NodeJS.ProcessEnv, accountArgs: readonly string[] = [], apiKey?: string,
  options: CodexOptions = {}): Promise<EngineResult> {
  if (input.signal.aborted) throw notSentError();
  const spec = await buildCodexSpec(input, binary, env, accountArgs, apiKey, options);
  checkRequest(input);
  if (input.signal.aborted) throw notSentError();
  // Keep installation and forced termination rules only in managed account homes. Remove old app files from default homes and rely on instructions. Auto-approve full access.
  await writeCodexConfirmRules(...confirmRulesArgs(spec));
  const link = openCodexConnection(spec, input);
  const result = await link.run(input, false);
  const mark = await link.closeMark();
  return options.worker ? Object.assign(result, mark) : result;
}

/**
 * Prepare and fingerprint one launch specification for reuse on subsequent turns in this thread.
 * Fingerprint startup fields only. Include only the SHA-256 digest of the API key and avoid retaining plaintext.
 * Leave disabled user MCP lists to connection revalidate checks.
 */
export async function prepareCodexLaunch(input: EngineInput, binary: string, env: NodeJS.ProcessEnv, accountArgs: readonly string[] = [], apiKey?: string): Promise<EngineLaunch> {
  const spec = await buildCodexSpec(input, binary, env, accountArgs, apiKey, {});
  const { split, wantAppTools, wantRelays } = codexToolsOf(input, spec);
  const binaryStat = await stat(spec.binary).then(info => ({ mtimeMs: info.mtimeMs, size: info.size }), () => null);
  const plain = (value: object): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([, field]) => typeof field !== 'function'));
  const fingerprint = fingerprintOf({
    binary: spec.binary, binaryStat, args: spec.engineArgs, env: spec.env, cwd: spec.cwd, accountArgs: spec.accountArgs,
    apiKeySha256: spec.apiKey ? createHash('sha256').update(spec.apiKey).digest('hex') : undefined,
    // Compare the dynamic tool definitions a new thread would receive even on resume so the first and later requests share a fingerprint.
    thread: { ...threadSettingsOf(spec), config: threadConfigOf([], wantRelays, wantAppTools.length > 0, DOOR_PLACEHOLDER),
      dynamicTools: dynamicToolsOf(codexAppToolSplit<AppTool>({ readOnly: spec.readOnly, resumed: false, ephemeral: input.ephemeral, appTools: input.appTools }).dynamic) },
    sandboxPolicy: spec.sandboxPolicy,
    // Include directories separately for ask mode because its policy omits them. On changes start a new process with the same threadId.
    folders: input.folders ?? [],
    appTools: wantAppTools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    relays: wantRelays?.map(plain),
    approval: input.approval, effort: input.effort, model: input.model, web: input.web, ephemeral: input.ephemeral, userMcp: input.codexUserMcp,
  });
  return {
    fingerprint,
    parkable: !input.ephemeral && !input.forkThread,
    async run(request, reuse) {
      // Close transferred reusable connections here even on pre-send rejection. Callers leave cleanup to this path.
      const refuse = async (error: Error): Promise<never> => { if (reuse) await reuse.close(); throw error; };
      if (request.signal.aborted) return refuse(notSentError());
      try { checkRequest(request); } catch (error) { return refuse(errorOf(error)); }
      if (request.signal.aborted) return refuse(notSentError());
      // Close and reopen for rewind because thread/revert runs only during connection setup.
      if (reuse && request.rewind) { try { await reuse.close(); } catch { /* Continue opening even if close fails. */ } reuse = undefined; }
      let link = reuse ? codexLinks.get(reuse) : undefined;
      if (reuse && !link) return refuse(new WireError(wire('wireEngine.codex.reuseNotLinked'), '이 실행 명세로 켠 연결이 아니라 다시 쓸 수 없어.'));
      if (reuse && (request.forkThread || request.ephemeral || !request.threadId || request.threadId !== reuse.threadId)) return refuse(new WireError(wire('wireEngine.codex.reuseCannotAppend'), '이 요청은 열려 있는 Codex 대화에 이어 보낼 수 없어.'));
      if (!link) await writeCodexConfirmRules(...confirmRulesArgs(spec));
      link ??= openCodexConnection(spec, request, fingerprint);
      const result = await link.run(request, Boolean(reuse));
      return { result, connection: link.connection };
    },
  };
}

/**
 * The connection owns the process, RPC, endpoint, initialization, login, thread and cumulative usage. Allocate request state per run.
 * beginRequest resets all request state and increments generation.
 */
function openCodexConnection(spec: CodexSpec, opener: EngineInput, fingerprint = ''): CodexLink {
  const { binary, env, apiKey, options, readOnly, lookup, mcpOffAll, sandboxPolicy, approvalPolicy, appRulesBody, model } = spec;
  // Replace the active input for each request on this connection.
  let input = opener;
  const wantFirst = codexToolsOf(opener, spec);
  const wantRelays = wantFirst.wantRelays;
  const wantAppTools = wantFirst.wantAppTools;
  const appToolSplit = wantFirst.split;
  // This connection owns the endpoint and closes it via stopRelayDoor. Keep its address and secret out of logs.
  // Open after resolving names via config/read and before the thread request.
  let relayDoor: AppMcpHttp | undefined;
  const stopRelayDoor = () => { try { relayDoor?.stop(); } catch { /* Already closed. */ } };
  {
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try { // Translate synchronous launch errors such as ENOEXEC and EPERM into readable messages.
      child = spawnEngine('codex', binary, spec.engineArgs, { cwd: spec.cwd, env, shell: false, windowsHide: true,
        // Launch workers in process groups to reap descendant commands on exit (taskkill /T on Windows).
        ...(options.worker && process.platform !== 'win32' ? { detached: true } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) { throw engineStartFailure('codex', error) ?? error; }
    if (options.onPid && child.pid) options.onPid(child.pid, Date.now());
    // Immediately assign Windows workers to a Job Object for descendant tracking. Log failures and fall back to taskkill. Skip on macOS and Linux.
    if (options.worker) attachWindowsJob(child);
    // Record start time immediately to guard against PID reuse during cleanup.
    const startId = options.worker ? captureStartId(child.pid) : undefined;
    // Track macOS and Linux descendants even across shell process groups. terminateProcessTree ends tracking after cleanup.
    const trackKey = options.worker ? trackWorkerRun('codex', child.pid) : undefined;
    // Run worker cleanup once. Reuse the shutdown or exit promise on close and report treeReaped on results and errors. Skip conversation runs.
    let reaping: Promise<TerminateResult> | undefined;
    const reapTree = (graceMs?: number): Promise<TerminateResult> | undefined => {
      if (!options.worker || !child.pid) return undefined;
      return reaping ??= terminateProcessTree(child.pid, { ...(graceMs !== undefined ? { graceMs } : {}), startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
    };
    const killChild = (signal: NodeJS.Signals): void => {
      if (options.worker && child.pid) {
        // First terminate the tree (group SIGTERM then SIGKILL on macOS and Linux, taskkill /T /F on Windows). Finish with group SIGKILL.
        if (signal === 'SIGKILL' && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* Group already gone. */ } } else { void reapTree(); return; }
      }
      child.kill(signal);
    };
    const requests = new PendingCalls<string>();
    const approvals = new Map<string, AbortController>();
    // Pending mcpServer/elicitation/request prompts. Reply cancel on stop or normal completion unless the server exited or resolved them first.
    const elicitations = new Map<string, AbortController>();
    // Wait for browser dynamic tools to finish before replying.
    const dynamicCalls = new Map<string, AbortController>();
    let notices = 0;
    const seenApprovals = new Set<string>();
    let elicitationCount = 0;
    const items = new Map<string, RecordValue>();
    // Store subagent file changes separately by thread ID and item ID.
    const childItems = new Map<string, RecordValue>();
    // settled marks completed commentary moved to activity. Remove it from the body unless it is the last message.
    type ReplyPart = { text: string; final: boolean; commentary?: boolean; settled?: boolean };
    const replies = new Map<string, ReplyPart>();
    let replyText = '';
    let replyTail: ReplyPart | undefined;
    /** Track parent async question IDs and already emitted IDs. Discard matching deltas. */
    const asyncIds = new Set<string>();
    const asyncEmitted = new Set<string>();
    let buffer = '';
    /** Bytes buffered before newline and large-line classification for images or tool results. */
    let bufferBytes = 0;
    let bufferLarge = false;
    let stderr = '';
    // For forks the input ID identifies only the source. Leave the run ID empty until thread/fork returns the new ID.
    let threadId = input.forkThread ? undefined : input.threadId;
    let turnId: string | undefined;
    let dispatched = false;
    let terminal = false;
    let closed = false;
    let stopping = false;
    let interruptSent = false;
    let stopReason: Error | undefined;
    let failure: Error | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    /** Allow 20 seconds to read user MCP names. Clear the deadline on lookup or run completion. */
    let lookupTimer: ReturnType<typeof setTimeout> | undefined;
    /** Original input error and timer awaiting exit diagnostics. */
    let stdinGoneError: Error | undefined;
    let stdinGoneTimer: ReturnType<typeof setTimeout> | undefined;
    // retired stops reading during shutdown. active marks an ongoing request. generation increments per request.
    // pending holds the unresolved request promise. ready allows reuse after success. noPark prevents reuse after fallback instruction prefixing.
    let retired = false;
    let active = false;
    let generation = 0;
    let pending: { resolve(result: EngineResult): void; reject(error: Error): void } | undefined;
    let ready = false;
    let noPark = false;
    /** Latest main thread cumulative usage on this connection, used as the next request's baseline. */
    let lastTotal: Counter | undefined;
    // Retain startup settings for requests reusing the connection.
    let appToolsRefused = false;
    let openRelaySlugs: string[] = [];
    let userMcpSignature = '';
    let rulesFiles: RuleFile[] | undefined;
    let closeMarkInfo: { treeReaped?: boolean | null } = {};
    let closePromise: Promise<void> | undefined;
    let resolveClosed: () => void = () => undefined;
    const closedPromise = new Promise<void>(done => { resolveClosed = done; });
    /** Use the opening request's attemptId as a stable connection RPC prefix. */
    const idPrefix = `lair:${opener.attemptId}`;
    let usageBase: Counter | undefined = input.threadId ? undefined : { input: 0, output: 0, cached: 0 };
    // Turn ID of the notification supplying usageBase. Reject baselines from the current turn.
    let usageBaseTurn: unknown;
    // Count outstanding steer responses and defer completion while pending.
    let steering = 0;
    let deferredCompletion: (() => void) | undefined;
    let deferTimer: ReturnType<typeof setTimeout> | undefined;
    let usage: Usage | null = null;
    // Use only reported context size and model window for the last call. Leave unset if either is unknown.
    let context: { tokens: number; max: number } | undefined;
    // Track per-child tokenUsage totals and baselines plus aggregate request deltas. Use zero for observed thread/started children (childUsageFresh).
    // Otherwise subtract last from the first total to include this request's first call while excluding earlier usage on resumed threads.
    // Fall back to total for missing or inconsistent last. Codex 0.163 omits child thread/started. Drop decreasing totals via childUsageDropped.
    // Cap all three collections at 200. Stop accepting new children when the dropped set fills to avoid reinstating discarded threads.
    const childUsageTotals = new Map<string, { last: Counter; base: Counter }>();
    const childUsageDropped = new Set<string>();
    const childUsageFresh = new Set<string>();
    const childUsageSum: Counter = { input: 0, output: 0, cached: 0 };
    // Record the model from the thread start or resume response as this request's actual model.
    let threadModel: string | undefined;
    // Each notification repeats the full turn diff. Keep only the latest and summarize once at completion.
    // For unexpected key orders keep decoded text and convert to bytes once at completion.
    let turnDiffLine: Buffer | string | undefined;
    // Recognize insertion and sorted key orders. Keep matching diff lines as raw bytes for a single native summary at completion.
    let diffForms: { ordered: Buffer; sortedTail: Buffer } | undefined;
    function refreshDiffPrefix(): void {
      diffForms = threadId && turnId ? {
        ordered: Buffer.from(`${DIFF_HEAD}"threadId":${JSON.stringify(threadId)},"turnId":${JSON.stringify(turnId)},"diff":"`),
        sortedTail: Buffer.from(`","threadId":${JSON.stringify(threadId)},"turnId":${JSON.stringify(turnId)}}}`),
      } : undefined;
    }
    /** Check buffered diff bytes for this turn. Escaped quotes inside strings prevent key patterns in values. Native parsing makes the final decision. */
    function mineDiffLine(line: Buffer): boolean {
      if (!diffForms) return false;
      const { ordered, sortedTail } = diffForms;
      if (line.length > ordered.length && line.compare(ordered, 0, ordered.length, 0, ordered.length) === 0) return true;
      return line.length > DIFF_SORTED_HEAD.length + sortedTail.length
        && line.compare(DIFF_SORTED_HEAD, 0, DIFF_SORTED_HEAD.length, 0, DIFF_SORTED_HEAD.length) === 0
        && line.compare(sortedTail, 0, sortedTail.length, line.length - sortedTail.length) === 0;
    }
    /** A non-retried error for this turn overrides a completed status in turn/completed. */
    let finalError: { reason: string; failure: FailureKind; cause?: FailureCause; i18n?: WireText } | undefined;
    // Activity conversion failures must never interrupt execution.
    const makeActivity = () => createCodexActivity(event => event.kind === 'web' ? input.onWeb?.(event)
      // Resolve image storage from this environment's Codex home (CODEX_HOME or ~/.codex for default, account directory otherwise).
      : input.onEvent(event.kind === 'generated-image' ? { ...event, home: env.CODEX_HOME?.trim() || join(homedir(), '.codex') } : event), () => threadId, (child, phase) => readChild(child, phase));
    let activity = makeActivity();
    function track(apply: () => void): void { try { apply(); } catch { /* Skip only the display entry. */ } }
    /** Does this notification belong to another thread? Only subagents share this dedicated connection. */
    function isChild(params: RecordValue): boolean {
      return Boolean(threadId && typeof params.threadId === 'string' && params.threadId !== threadId);
    }
    /** Accumulate child thread tokenUsage deltas. On decreasing totals discard that thread and subtract its prior contribution. */
    function addChildUsage(sub: string, total: Counter, lastCall?: Counter): void {
      if (childUsageDropped.has(sub)) return;
      const entry = childUsageTotals.get(sub);
      if (entry) {
        const { last, base } = entry;
        if (total.input < last.input || total.output < last.output || (total.cached !== null && last.cached !== null && total.cached < last.cached)) {
          if (childUsageDropped.size < 200) childUsageDropped.add(sub);
          // Clear the start marker to prevent recounting from zero.
          childUsageFresh.delete(sub);
          childUsageSum.input -= last.input - base.input;
          childUsageSum.output -= last.output - base.output;
          if (childUsageSum.cached !== null && last.cached !== null && base.cached !== null) childUsageSum.cached -= last.cached - base.cached;
          childUsageTotals.delete(sub);
          return;
        }
        childUsageSum.input += total.input - last.input;
        childUsageSum.output += total.output - last.output;
        childUsageSum.cached = childUsageSum.cached === null || total.cached === null || last.cached === null ? null : childUsageSum.cached + (total.cached - last.cached);
        entry.last = total;
        return;
      }
      if (childUsageTotals.size >= 200 || childUsageDropped.size >= 200) return;
      // On first notification use zero for observed starts or total minus last to count the first call while excluding earlier usage.
      // If last is missing or exceeds total, use total only as a baseline without adding usage.
      const lastFits = lastCall !== undefined && lastCall.input <= total.input && lastCall.output <= total.output
        && ((lastCall.cached === null && total.cached === null) || (lastCall.cached !== null && total.cached !== null && lastCall.cached <= total.cached));
      const base: Counter = childUsageFresh.has(sub) ? { input: 0, output: 0, cached: 0 }
        : lastCall && lastFits ? { input: total.input - lastCall.input, output: total.output - lastCall.output,
          cached: total.cached === null || lastCall.cached === null ? null : total.cached - lastCall.cached }
        : { input: total.input, output: total.output, cached: total.cached };
      childUsageSum.input += total.input - base.input;
      childUsageSum.output += total.output - base.output;
      childUsageSum.cached = childUsageSum.cached === null || total.cached === null || base.cached === null ? null : childUsageSum.cached + (total.cached - base.cached);
      childUsageTotals.set(sub, { last: total, base });
    }
    /** Add child deltas field by field when main usage is known. Skip workers because they lack subagent tools. */
    function withChildUsage(base: Usage | null): Usage | null {
      if (!base || options.worker || childUsageTotals.size === 0) return base;
      return { inputTokens: base.inputTokens + childUsageSum.input, outputTokens: base.outputTokens + childUsageSum.output,
        cachedInputTokens: base.cachedInputTokens === null || childUsageSum.cached === null ? null : base.cachedInputTokens + childUsageSum.cached };
    }
    /** Drop display notifications outside the current conversation and run. */
    function mine(params: RecordValue): boolean {
      return Boolean(threadId && turnId && params.threadId === threadId && params.turnId === turnId);
    }

    /**
     * On input loss wait up to CLOSE_AFTER_REAP_MS for close with exit code and stderr.
     * If the process stays alive report the original error. Clear the timer on exit, close or cleanup.
     */
    function stdinLost(error: unknown): void {
      if (retired || closed) return;
      stdinGoneError ??= errorOf(error);
      if (stdinGoneTimer || child.exitCode !== null || child.signalCode !== null) return;
      stdinGoneTimer = setTimeout(() => {
        stdinGoneTimer = undefined;
        if (!closed && !retired && stdinGoneError) streamFail(stdinGoneError);
      }, CLOSE_AFTER_REAP_MS);
      stdinGoneTimer.unref();
    }
    function clearStdinGoneTimer(): void {
      if (stdinGoneTimer) clearTimeout(stdinGoneTimer);
      stdinGoneTimer = undefined;
    }

    function write(value: unknown): void {
      // Silently discard writes while awaiting exit diagnostics so closed-input errors cannot obscure the cause.
      if (!closed && stdinGoneError) return;
      if (closed || child.stdin.destroyed || !child.stdin.writable) throw new WireError(wire('wireEngine.codex.connectionClosed'), 'Codex 연결이 닫혔어.');
      const line = JSON.stringify(value);
      if (Buffer.byteLength(line) > MAX_LINE) throw new WireError(wire('wireEngine.codex.sendOverLimit'), 'Codex에 보낼 내용이 처리 한도를 넘었어.');
      try { child.stdin.write(`${line}\n`); } catch (error) { if (stdinGone(error)) { stdinLost(error); return; } throw error; }
    }

    function expireApprovals(): void {
      for (const controller of approvals.values()) controller.abort();
      approvals.clear();
      for (const controller of elicitations.values()) controller.abort();
      elicitations.clear();
      for (const controller of dynamicCalls.values()) controller.abort();
    }

    /** Record one app action on this connection as activity. Ignore display failures. */
    function note(title: string, titleI18n?: WireText): void {
      const at = new Date().toISOString();
      track(() => input.onEvent({ kind: 'activity', activity: { id: `notice:lair-${++notices}`, kind: 'notice', status: 'completed',
        title: title.length > 300 ? `${title.slice(0, 299).replace(/[\uD800-\uDBFF]$/, '')}…` : title, ...(titleI18n ? { titleI18n } : {}), startedAt: at, completedAt: at } }));
    }

    /** Reply cancel to pending tool requests on stop or normal completion while connected. */
    function cancelElicitations(): void {
      for (const [idKey, controller] of elicitations) {
        const [type, ...rest] = idKey.split(':');
        try { write({ id: type === 'number' ? Number(rest.join(':')) : rest.join(':'), result: { action: 'cancel', content: null, _meta: null } }); }
        catch { /* Cards expire if the connection has already closed. */ }
        controller.abort();
      }
      elicitations.clear();
    }

    /** Release request listeners, activity, approvals, questions, tool calls and timers idempotently. Keep connection input, process and endpoint intact. */
    function releaseRequest(): void {
      if (!active) return;
      active = false;
      input.signal.removeEventListener('abort', onAbort);
      activity.close();
      dropAppFailures();
      expireApprovals();
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = undefined;
      if (deferTimer) clearTimeout(deferTimer);
      deferTimer = undefined;
      deferredCompletion = undefined;
    }

    /** Begin shutdown once. Release endpoint, deadline timers and request, close input and schedule TERM and KILL. */
    function cleanupChild(): void {
      if (retired) return;
      retired = true;
      clearStdinGoneTimer();
      stopRelayDoor();
      if (lookupTimer) clearTimeout(lookupTimer);
      releaseRequest();
      requests.clear(new Error('Codex 실행이 종료됐어.'));
      try { child.stdin.end(); } catch { /* Wait for this child to exit. */ }
      // Clean up only this run's PID, leaving other apps and engines untouched.
      termTimer = setTimeout(() => {
        if (!closed && child.pid && child.exitCode === null && child.signalCode === null) {
          try { killChild('SIGTERM'); } catch { /* Check on close. */ }
        }
      }, 1000);
      killTimer = setTimeout(() => {
        if (!closed && child.pid && child.exitCode === null && child.signalCode === null) {
          try { killChild('SIGKILL'); } catch { /* Check on close. */ }
        }
      }, 3000);
    }

    function finish(result?: EngineResult, error?: Error): void {
      if (terminal || closed) return;
      terminal = true;
      failure = error;
      if (result && !error) {
        // On success release only the request and resolve immediately. Keep input open for reuse.
        releaseRequest();
        requests.clear(new Error(/* i18n-keep: internal error hidden from users */ 'Codex 요청이 끝났어.'));
        try { relayDoor?.detach(); } catch { /* Already closed. */ }
        ready = true;
        const settle = pending;
        pending = undefined;
        settle?.resolve(result);
        return;
      }
      // On failure, stop or uncertain outcome, await connection close before rejecting.
      cleanupChild();
    }

    /** Stream errors fail the active request or close the connection when idle. */
    function streamFail(error: unknown): void {
      if (active) { fail(error); return; }
      cleanupChild();
    }

    function fail(error: unknown): void {
      if (terminal || closed) return;
      const reason = errorOf(error);
      const { reason: reasonKo, reasonEn } = wireReason(reason);
      finish(undefined, dispatched ? Object.assign(new ExecutionUnknownError(`Codex 실행의 종료 여부를 확인하지 못했어. ${reason.message}`), { i18n: wire('wireEngine.codex.endUnknown', { reason: reasonKo, ...{ reasonEn } }) }) : reason);
    }

    function request(method: string, params: unknown, fixedId?: string): Promise<unknown> {
      return new Promise((done, failed) => {
        const id = fixedId ?? `${idPrefix}:${requests.next()}`;
        const timer = setTimeout(() => {
          requests.forget(key(id));
          const error = new WireError(wire('wireEngine.codex.rpcTimeout', { method }), `Codex ${method} 확인 시간이 초과됐어.`);
          failed(error);
          fail(error);
        }, RPC_TIMEOUT);
        requests.add(key(id), { resolve: done, reject: failed, timer });
        try { write({ id, method, params }); }
        catch (error) { requests.take(key(id)); failed(errorOf(error)); }
      });
    }

    /**
     * Supplement child model, effort, instructions and results via thread/read on this connection.
     * Limit to 10 children per request with one read each at start and finish. Ignore errors and timeouts.
     */
    const reads = new Set<string>();
    const readChildren = new Set<string>();
    /** Track supplemental read IDs to discard only the affected response on line overflow. */
    const supplemental = new Set<string>();
    function readChild(child: string, phase: 'start' | 'end'): void {
      if (terminal || closed || !THREAD_ID.test(child) || child === threadId) return;
      if (!readChildren.has(child) && readChildren.size >= 10) return;
      const mark = `${child}:${phase}`;
      if (reads.has(mark)) return;
      readChildren.add(child);
      reads.add(mark);
      const id = `${idPrefix}:${requests.next()}`;
      const timer = setTimeout(() => { requests.forget(key(id)); supplemental.delete(id); }, 10_000);
      supplemental.add(id);
      // At start verify configured model and parent without turns. At completion fetch all items from the last turn to fill results.
      const end = phase === 'end';
      requests.add(key(id), {
        resolve: value => {
          clearTimeout(timer); supplemental.delete(id);
          track(() => { if (end) activity.childLastTurn(child, value); else activity.childRead(child, object(object(value)?.thread)); });
        },
        reject: () => { clearTimeout(timer); supplemental.delete(id); }, timer });
      try {
        write(end ? { id, method: 'thread/turns/list', params: { threadId: child, limit: 1, sortDirection: 'desc', itemsView: 'full' } }
          : { id, method: 'thread/read', params: { threadId: child, includeTurns: false } });
      } catch { requests.take(key(id)); supplemental.delete(id); }
    }

    function bindThread(value: unknown): void {
      if (typeof value !== 'string' || !THREAD_ID.test(value) || (threadId && threadId !== value)) {
        throw new WireError(wire('wireEngine.codex.threadMismatch'), '요청한 Codex 대화와 응답의 대화가 달라.');
      }
      const first = !threadId;
      threadId = value;
      if (first) refreshDiffPrefix();
      if (first) input.onEvent({ kind: 'thread', threadId });
    }

    function bindTurn(value: unknown): void {
      if (!dispatched || typeof value !== 'string' || !value || (turnId && turnId !== value)) {
        throw new WireError(wire('wireEngine.codex.turnMismatch'), '요청한 Codex 실행과 응답의 실행 번호가 달라.');
      }
      if (!turnId) {
        turnId = value;
        refreshDiffPrefix();
        input.onEvent({ kind: 'turn', turnId });
        if (stopping) sendInterrupt();
        else {
          // Reject steering after this generation ends to prevent delivery to another request.
          const gen = generation;
          input.onSteerReady?.(request_ => gen === generation && active ? steer(request_)
            : Promise.resolve<SteerOutcome>({ kind: 'rejected', reason: /* i18n-keep: same rejection text as below, UI checks sent:false */ 'Codex 실행이 이미 끝나 가고 있어.', sent: false }));
        }
      }
    }

    /** Steer a running turn. Rejection confirms non-delivery. Throw on missing response because delivery is unknown. */
    async function steer(request_: SteerRequest): Promise<SteerOutcome> {
      if (terminal || closed || stopping || deferredCompletion || !turnId || !threadId || child.stdin.destroyed || !child.stdin.writable) {
        return { kind: 'rejected', reason: 'Codex 실행이 이미 끝나 가고 있어.', sent: false };
      }
      if (!request_.text.trim() && !request_.attachments?.length) return { kind: 'rejected', reason: '추가 지시 내용을 확인해 줘.', sent: false };
      // Omit handoff text. Use the default attachment prompt when text is empty.
      const steerInput = codexUserInput(request_.text, request_.attachments ?? [], input.instructionLanguage);
      if (Buffer.byteLength(steerInput[0].text) > MAX_LINE / 2) return { kind: 'rejected', reason: '추가 지시 내용을 확인해 줘.', sent: false };
      const gen = generation;
      steering++;
      try {
        const result = object(await request('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: request_.id,
          input: steerInput }));
        if (result?.turnId !== turnId) throw new Error('Codex가 다른 실행에 추가 지시를 받았다고 답했어.');
        return { kind: 'accepted' };
      } catch (error) {
        if (error instanceof RpcResponseError) return { kind: 'rejected', reason: error.message, sent: true };
        throw error;
      } finally {
        // Stale steering must leave the new request's counters untouched.
        if (gen === generation) {
          steering--;
          // Finish deferred completion now that the response has arrived.
          if (steering === 0 && deferredCompletion) queueMicrotask(runDeferredCompletion);
        }
      }
    }

    function runDeferredCompletion(): void {
      const complete = deferredCompletion;
      deferredCompletion = undefined;
      if (deferTimer) clearTimeout(deferTimer);
      deferTimer = undefined;
      if (!complete || terminal || closed) return;
      try { complete(); } catch (error) { fail(error); }
    }

    function belongs(params: RecordValue): void {
      if (!threadId || params.threadId !== threadId || !turnId || params.turnId !== turnId) {
        throw new WireError(wire('wireEngine.codex.eventUnlinked'), 'Codex 사건을 현재 대화와 실행에 연결할 수 없어.');
      }
    }

    /** For async delivery with questions, return up to 4 questions with 1000-character titles and 8 options of 200 characters each. Otherwise return undefined. */
    function asyncQuestionsOf(item: RecordValue): { title: string; options?: string[] }[] | undefined {
      if (item.delivery !== 'async' || !Array.isArray(item.questions) || !item.questions.length) return undefined;
      const questions: { title: string; options?: string[] }[] = [];
      for (const raw of item.questions.slice(0, 4)) {
        const question = object(raw);
        if (!question || typeof question.title !== 'string') continue;
        const options = Array.isArray(question.options)
          ? question.options.filter((option): option is string => typeof option === 'string').slice(0, 8).map(option => option.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')) : [];
        questions.push({ title: question.title.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), ...(options.length ? { options } : {}) });
      }
      return questions.length ? questions : undefined;
    }

    function rebuildReply(): void {
      const values = [...replies.values()];
      // Before the final answer retain the latest nonempty completed commentary so empty new messages cannot blank the body.
      // Show commentary-phase messages only in activity. Exclude them from the answer body.
      // Messages without a phase still belong to the body.
      const bodyValues = values.filter(value => !value.commentary);
      const lastText = bodyValues.map(value => Boolean(value.text)).lastIndexOf(true);
      const selected = bodyValues.some(value => value.final) ? bodyValues.filter(value => value.final)
        : bodyValues.filter((value, index) => value.text && (!value.settled || index === lastText));
      replyTail = selected.at(-1);
      replyText = selected.map(value => value.text).join('\n\n');
    }

    function currentReply(): string {
      // UTF-8 uses at most 3 bytes per UTF-16 code unit.
      if (replyText.length > MAX_REPLY / 3 && Buffer.byteLength(replyText) > MAX_REPLY) {
        throw new WireError(wire('wireEngine.codex.replyOverLimit'), 'Codex 답변이 처리 한도를 넘었어.');
      }
      return replyText;
    }

    function sendInterrupt(): void {
      if (!turnId || !threadId || terminal || interruptSent) return;
      interruptSent = true;
      void request('turn/interrupt', { threadId, turnId }).catch(fail);
    }

    function onAbort(): void {
      if (terminal || closed || stopping) return;
      stopping = true;
      cancelElicitations();
      expireApprovals();
      if (!dispatched) { finish(undefined, notSentError()); return; }
      stopTimer = setTimeout(() => fail(new WireError(wire('wireEngine.codex.stopUnconfirmed'), '중단 요청 뒤 실제 턴 종료를 확인하지 못했어.')), STOP_TIMEOUT);
      if (turnId) sendInterrupt();
    }

    function rejectServerRequest(id: RpcId, reason: string, i18n?: WireText): void {
      write({ id, error: { code: -32601, message: reason } });
      if (!dispatched) { fail(i18n ? new WireError(i18n, reason) : new Error(reason)); return; }
      stopReason ??= i18n ? new WireError(i18n, reason) : new Error(reason);
      onAbort();
    }

    function approval(id: RpcId, method: string, params: RecordValue): void {
      // Child requests bypass belongs. Deny only the child request even when a parent request would stop the run.
      const child = isChild(params);
      if (!child) belongs(params);
      // reasonEn supplies English for app reasons. If omitted, display the external reason verbatim in both languages.
      const COMMAND_WHAT: [string, string] = ['명령', 'command'];
      const FILE_CHANGE_WHAT: [string, string] = ['파일 변경', 'file change'];
      const refuse = (reason: string, [what, whatEn]: [string, string], reasonEn = reason, i18n?: WireText): void => {
        if (!child) { rejectServerRequest(id, reason, i18n); return; }
        write({ id, result: { decision: 'decline' } });
        const args = { what, whatEn, reason, reasonEn };
        // note caps only title at 300 characters. Apply the same limit to both localized display titles.
        const cap = (text: string): string => text.length > 300 ? `${text.slice(0, 299).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
        const refused = wire('wireEngine.codex.note.childRefused', args);
        const text = cap(wireKo(refused));
        const textEn = cap((t.in as unknown as (language: 'en', key: string, params?: Record<string, string | number>) => string)('en', refused.key, refused.args));
        const titleArgs = { text, textEn };
        note(`하위 에이전트의 ${what}를 거절했어(${reason})`, wire('wireEngine.codex.note.childRefusedTitle', titleArgs));
      };
      const withReason = (reason: unknown): { reason?: string; reasonI18n?: WireText } => child
        ? { reason: /* i18n-keep: legacy text, UI uses reasonI18n */ '하위 에이전트 요청' + (typeof reason === 'string' && reason ? ` · ${reason}` : ''),
          reasonI18n: typeof reason === 'string' && reason ? wire('wireExtra.approval.childRequestWith', { reason }) : wire('wireExtra.approval.childRequest') }
        : typeof reason === 'string' ? { reason } : {};
      if (stopping) { write({ id, result: { decision: 'cancel' } }); return; }
      const idKey = key(id);
      if (seenApprovals.has(idKey)) throw new WireError(wire('wireEngine.codex.duplicateApproval'), '같은 Codex 승인 요청이 다시 도착했어.');
      seenApprovals.add(idKey);
      if (typeof params.itemId !== 'string') throw new WireError(wire('wireEngine.codex.approvalNoItem'), '승인 대상 항목 번호가 없어.');
      const controller = new AbortController();
      const gen = generation;
      let description: Omit<EngineApproval, 'signal'>;
      if (method === 'item/commandExecution/requestApproval') {
        // Full access also approves network-context commands. Stop in other modes.
        const networkContext = Boolean(params.networkApprovalContext)
          || (params.proposedNetworkPolicyAmendments != null
            && (!Array.isArray(params.proposedNetworkPolicyAmendments) || params.proposedNetworkPolicyAmendments.length > 0));
        if (networkContext && readOnly) {
          write({ id, result: { decision: 'decline' } });
          note('읽기 전용 작업자라 네트워크가 필요한 명령을 거절했어', wire('wireEngine.codex.note.networkReadOnly'));
          return;
        }
        if ((params.kind !== undefined && params.kind !== 'command') || (networkContext && (input.approvalNow?.() ?? input.approval) !== 'full')
          || (params.environmentId != null && params.environmentId !== 'local')
          || typeof params.command !== 'string' || !params.command.trim() || typeof params.cwd !== 'string') {
          refuse('이 명령 승인 범위를 정확히 표시할 수 없어 실행을 멈췄어.', COMMAND_WHAT, "Couldn't show this command's approval scope exactly, so the run was stopped.", wire('wireEngine.codex.refuse.commandScope'));
          return;
        }
        if (networkContext) {
          write({ id, result: { decision: 'accept' } });
          note('전체 허용이라 네트워크가 필요한 명령을 자동 허용했어', wire('wireEngine.codex.note.networkFullAuto'));
          return;
        }
        // Offer persistent approval only for verified shell commands, excluding child requests and long commands.
        description = { kind: 'command', itemId: params.itemId, command: params.command, cwd: params.cwd, ...withReason(params.reason),
          ...(!child && repeatableCommand(params.command, params.command) ? { repeat: { tool: 'exec' as const } } : {}) };
      } else {
        if (params.grantRoot) {
          refuse('세션 전체의 폴더 쓰기 권한 승인은 아직 지원하지 않아.', FILE_CHANGE_WHAT, "Approving folder write access for the whole session isn't supported yet.", wire('wireEngine.codex.refuse.sessionFolderWrite'));
          return;
        }
        const changes = (child ? childItems.get(`${params.threadId}:${params.itemId}`) : items.get(params.itemId))?.changes;
        if (!Array.isArray(changes) || changes.length === 0) {
          refuse('파일 변경 내용을 확인할 수 없어 실행을 멈췄어.', FILE_CHANGE_WHAT, "Couldn't verify the file change, so the run was stopped.", wire('wireEngine.codex.refuse.fileChangeUnverified'));
          return;
        }
        let details: string;
        try {
          details = changes.map(change => {
            const record = object(change);
            if (!record || typeof record.path !== 'string' || typeof record.diff !== 'string' || !record.kind) {
              throw new WireError(wire('wireEngine.codex.approval.fileChangeIncomplete'), '파일 변경 경로와 전체 변경 내용을 확인할 수 없어.');
            }
            return `${record.path}\n${JSON.stringify(record.kind)}\n${record.diff}`;
          }).join('\n\n');
          if (Buffer.byteLength(details) > MAX_LINE) throw new WireError(wire('wireEngine.codex.approval.fileDetailsTooLarge'), '파일 승인 내용이 처리 한도를 넘었어.');
        } catch (error) {
          if (!child) throw error;
          refuse(errorOf(error).message, FILE_CHANGE_WHAT, wireReason(error).reasonEn);
          return;
        }
        const paths: string[] = [];
        let known = true;
        for (const change of changes) {
          const record = object(change);
          const kind = object(record?.kind);
          const type = kind?.type;
          const move = kind ? (kind.movePath ?? kind.move_path) : undefined;
          if (!record || typeof record.path !== 'string' || !kind || (type !== 'add' && type !== 'delete' && type !== 'update')) { known = false; break; }
          paths.push(record.path);
          if (move === undefined || move === null) continue;
          if (type !== 'update' || typeof move !== 'string' || !move) { known = false; break; }
          paths.push(move);
        }
        if (!known && options.worker) {
          write({ id, result: { decision: 'decline' } });
          note('알 수 없는 파일 변경 형식이라 거절했어', wire('wireEngine.codex.note.unknownFileChange'));
          return;
        }
        const targets = options.worker && known ? { tool: 'apply_patch', paths } : undefined;
        description = { kind: 'file-change', itemId: params.itemId, cwd: input.projectPath, details, ...(targets ? { targets } : {}), ...withReason(params.reason) };
      }
      // Prefix child item IDs with thread IDs to prevent collisions with parent activity rows.
      if (child) description = { ...description, itemId: `${params.threadId}:${params.itemId}` };
      approvals.set(idKey, controller);
      // Approvals expire only at run end or server resolution. Set no arbitrary timeout.
      void Promise.resolve().then(() => controller.signal.aborted ? 'cancel' as const
        : input.onApproval({ ...description, signal: controller.signal }))
        .then(decision => {
          if (gen !== generation || controller.signal.aborted || terminal || closed || approvals.get(idKey) !== controller) return;
          if (!['accept', 'decline', 'cancel'].includes(decision)) throw new WireError(wire('wireEngine.codex.approval.unsupportedDecision'), '지원하지 않는 승인 응답이야.');
          write({ id, result: { decision } });
          approvals.delete(idKey);
          controller.abort();
        }).catch(error => {
          if (controller.signal.aborted) return;
          if (!child) { fail(error); return; }
          // If a child approval card cannot be shown (e.g. display limit), deny only that request and continue the parent.
          approvals.delete(idKey);
          controller.abort();
          if (terminal || closed) return;
          try { refuse(errorOf(error).message, description.kind === 'command' ? COMMAND_WHAT : FILE_CHANGE_WHAT, wireReason(error).reasonEn); } catch { /* Connection closed. */ }
        });
    }

    /** Full access only. Grant requested non-null additional permissions unchanged for this turn. */
    function permissionsApproval(id: RpcId, params: RecordValue): void {
      if (!isChild(params)) belongs(params);
      if (stopping) { write({ id, result: { permissions: {}, scope: 'turn' } }); return; }
      const idKey = key(id);
      if (seenApprovals.has(idKey)) throw new WireError(wire('wireEngine.codex.duplicateApproval'), '같은 Codex 승인 요청이 다시 도착했어.');
      seenApprovals.add(idKey);
      const requested = object(params.permissions) ?? {};
      const permissions = Object.fromEntries(Object.entries(requested).filter(([, value]) => value !== null && value !== undefined));
      write({ id, result: { permissions, scope: 'turn' } });
      note('전체 허용이라 추가 권한 요청을 자동 허용했어', wire('wireEngine.codex.note.permissionsFullAuto'));
    }

    /**
     * Forward only displayable item/tool/requestUserInput questions to onQuestion. Return errors for unsupported formats.
     * Keep question IDs separately only for returning answers, as in Claude question().
     */
    function userQuestion(id: RpcId, params: RecordValue): void {
      const idKey = key(id);
      if (seenApprovals.has(idKey)) return;
      seenApprovals.add(idKey);
      const unanswered = () => { try { write({ id, result: { answers: {} } }); } catch { /* Connection closed. */ } };
      if (stopping) { unanswered(); return; }
      const reject = ([reason, reasonEn]: [string, string]) => {
        write({ id, error: { code: -32601, message: engineText(MORE_ENGINE_TEXT.codexRpcRefusals, input.instructionLanguage).unsupportedRequest('item/tool/requestUserInput') } });
        const args = { reason, reasonEn };
        note(`질문을 카드로 보일 수 없는 형태라 거절했습니다(${reason})`, wire('wireEngine.codex.note.questionNotCard', args));
      };
      const raw = Array.isArray(params.questions) ? params.questions : [];
      const ids: string[] = [];
      const questions: ApprovalQuestion[] = [];
      let shape: [string, string] | undefined;
      if (raw.length < 1 || raw.length > 4) shape = ['질문 수', 'question count'];
      for (const entry of shape ? [] : raw) {
        const item = object(entry);
        const options = Array.isArray(item?.options) ? item.options : undefined;
        if (!item || typeof item.id !== 'string' || !item.id || ids.includes(item.id)) { shape = ['질문 번호', 'question id']; break; }
        if (item.isSecret === true) { shape = ['비밀 입력', 'secret input']; break; }
        if (!options || options.length < 2 || options.length > 4) { shape = ['선택지', 'options']; break; }
        const header = typeof item.header === 'string' ? item.header : '';
        const text = typeof item.question === 'string' ? item.question : '';
        ids.push(item.id);
        questions.push({ header, question: text, multiSelect: false,
          options: options.map(option => ({ label: String(object(option)?.label ?? ''), description: String(object(option)?.description ?? '') })) });
      }
      if (!shape && !validQuestions(questions)) shape = ['질문 모양', 'question shape'];
      if (shape) { reject(shape); return; }
      if (!input.onQuestion) { reject(['질문을 받을 수 없는 실행', 'a run that cannot receive questions']); return; }
      const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
      const controller = new AbortController();
      const gen = generation;
      approvals.set(idKey, controller);
      void Promise.resolve().then(() => controller.signal.aborted ? 'cancel' as const
        : input.onQuestion!({ itemId, questions, signal: controller.signal }))
        .then(result => {
          if (gen !== generation || terminal || closed || approvals.get(idKey) !== controller) return;
          if (controller.signal.aborted) result = 'cancel';
          approvals.delete(idKey);
          controller.abort();
          if (typeof result === 'object') {
            const answers = Object.fromEntries(questions.map((item, index) => [ids[index], { answers: [result.answers[item.question] ?? ''] }]));
            write({ id, result: { answers } });
          } else {
            write({ id, result: { answers: {} } });
            if (result === 'decline') note('질문에 답하지 않기로 해서 답 없이 돌려보냈어', wire('wireEngine.codex.note.questionDeclined'));
          }
        }).catch(() => {
          // If answer construction fails, close only this request unanswered and continue the turn.
          if (approvals.get(idKey) !== controller) return;
          approvals.delete(idKey);
          controller.abort();
          if (!terminal && !closed) unanswered();
        });
    }

    /** Check turn ownership. Without turnId, associate the request with the thread's sole active turn. */
    function elicitationMine(params: RecordValue): boolean {
      return Boolean(dispatched && threadId && turnId && params.threadId === threadId
        && (params.turnId === undefined || params.turnId === null || params.turnId === turnId));
    }

    function elicitationRequest(params: RecordValue, prefix = ''): ElicitationRequest | undefined {
      const serverName = params.serverName;
      if (typeof serverName !== 'string' || !serverName.trim() || serverName.length > 200) return;
      const message = typeof params.message === 'string' ? `${prefix}${params.message}`.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') : prefix.replace(/ · $/, '');
      const base = { serverName, message };
      let request: ElicitationRequest = { ...base, mode: 'unsupported' };
      if (params.mode === 'form') {
        const fields = parseElicitationSchema(params.requestedSchema);
        if (fields) request = { ...base, mode: 'form', fields };
      } else if (params.mode === 'url' && typeof params.url === 'string' && params.url.length <= 4096) {
        let parsed = true;
        try { new URL(params.url); } catch { parsed = false; }
        if (parsed) request = { ...base, mode: 'url', url: params.url,
          elicitationId: typeof params.elicitationId === 'string' ? params.elicitationId.slice(0, 500) : '' };
      }
      return validElicitation(request) ? request : { ...base, mode: 'unsupported' };
    }

    /** Await tool prompt answers without interrupting the turn. Cancel only the mismatched request. */
    function elicitation(id: RpcId, params: RecordValue): void {
      const idKey = key(id);
      const cancel = (reason: string, i18n: WireText) => { write({ id, result: { action: 'cancel', content: null, _meta: null } }); note(reason, i18n); };
      if (seenApprovals.has(idKey)) return;
      seenApprovals.add(idKey);
      if (stopping) { write({ id, result: { action: 'cancel', content: null, _meta: null } }); return; }
      // Count only tool prompts toward the limit. seenApprovals includes automatic grants and could cancel the first prompt.
      elicitationCount += 1;
      if (elicitationCount > 1000) { cancel('도구 요청 수가 처리 한도를 넘어 취소했어.', wire('wireEngine.codex.note.elicitationLimit')); return; }
      // Display child prompts as cards associated with the child thread.
      const child = dispatched && isChild(params);
      if (!child && !elicitationMine(params)) { cancel('지금 도는 턴의 것이 아닌 도구 요청을 취소했어.', wire('wireEngine.codex.note.elicitationNotMine')); return; }
      const request = elicitationRequest(params, child ? '하위 에이전트 요청 · ' : '');
      if (!request) { cancel('도구 이름을 확인할 수 없는 도구 요청을 취소했어.', wire('wireEngine.codex.note.elicitationNoName')); return; }
      if (!input.onElicitation) { cancel('이 실행은 도구 요청을 받을 수 없어 취소했어.', wire('wireEngine.codex.note.elicitationUnavailable')); return; }
      const controller = new AbortController();
      const gen = generation;
      elicitations.set(idKey, controller);
      void Promise.resolve().then(() => controller.signal.aborted ? undefined : input.onElicitation!({ request, signal: controller.signal }))
        .then(decision => {
          if (!decision || gen !== generation || controller.signal.aborted || terminal || closed || elicitations.get(idKey) !== controller) return;
          if (!['accept', 'decline', 'cancel'].includes(decision.action)) throw new Error('지원하지 않는 도구 요청 응답이야.');
          // Include content only for accepted forms. URL acceptance, denial and cancellation use null.
          write({ id, result: { action: decision.action, content: decision.action === 'accept' && request.mode === 'form' ? decision.content ?? null : null, _meta: null } });
          elicitations.delete(idKey);
          controller.abort();
        }).catch(() => {
          // Cancel only the affected request on answer construction failure and continue the turn.
          if (controller.signal.aborted || elicitations.get(idKey) !== controller) return;
          elicitations.delete(idKey);
          controller.abort();
          try { cancel('도구 요청의 답을 전하지 못해 취소했어.', wire('wireEngine.codex.note.elicitationReplyFailed')); } catch { /* Connection closed. */ }
        });
    }

    /**
     * Cache app-generated tool errors until activity completion by raw DynamicToolCallParams.callId (completed item.id).
     * Symbol-tagged bilingual values stay distinct from external fields and fileChange entries. Preserve existing keys.
     */
    function rememberAppFailure(params: RecordValue, ko: string, en: string): void {
      const callId = params.callId;
      if (typeof callId !== 'string' || !mine(params) || items.has(callId) || items.size >= 10000) return;
      items.set(callId, { [APP_FAILURE]: { ko, en } });
    }
    function takeAppFailure(itemId: string): AppFailureText | undefined {
      const meta = (items.get(itemId) as { [APP_FAILURE]?: AppFailureText } | undefined)?.[APP_FAILURE];
      if (meta) items.delete(itemId);
      return meta;
    }
    /** Remove only app errors without completion events. Preserve file change values. */
    function dropAppFailures(): void {
      for (const [itemId, value] of items) if (APP_FAILURE in value) items.delete(itemId);
    }

    /**
     * Dispatch dynamic browser calls by name among this run's app tools and return contentItems.
     * Report unknown tools or cancellation as failures without interrupting the turn.
     */
    function dynamicToolCall(id: RpcId, params: RecordValue): void {
      const idKey = key(id);
      const reply = (text: string, success: boolean, extra: unknown[] = []) => {
        try { write({ id, result: { contentItems: [{ type: 'inputText', text }, ...extra], success } }); }
        catch { /* Connection closed. */ }
      };
      if (seenApprovals.has(idKey)) return;
      seenApprovals.add(idKey);
      const tool = typeof params.tool === 'string'
        ? input.appTools?.find(item => item.name === params.tool) : undefined;
      if (!tool || !threadId || params.threadId !== threadId) {
        const ko = '이 요청에서는 이 도구를 쓸 수 없어.';
        rememberAppFailure(params, ko, 'This tool cannot be used in this request.');
        reply(ko, false);
        return;
      }
      if (stopping) { reply('요청이 끝나 도구를 쓰지 못했어.', false); return; }
      const args = object(params.arguments) ?? {};
      const controller = new AbortController();
      const gen = generation;
      dynamicCalls.set(idKey, controller);
      void Promise.resolve().then(() => controller.signal.aborted ? undefined : tool.call(args, controller.signal))
        .then(result => {
          if (gen !== generation || dynamicCalls.get(idKey) !== controller) return;
          dynamicCalls.delete(idKey);
          if (terminal || closed) return;
          if (!result || controller.signal.aborted) { reply('요청이 끝나 도구를 쓰지 못했어.', false); return; }
          // Return raw MCP results as JSON text within the existing dynamic tool protocol. Determine success from isError.
          if (result.mcpResult) { reply(JSON.stringify(result.mcpResult), result.mcpResult.isError !== true); return; }
          const images = (result.images ?? []).map(image => ({ type: 'inputImage', imageUrl: `data:${image.mimeType};base64,${image.data}` }));
          reply(result.text, result.isError !== true, images);
        }).catch(error => {
          if (gen !== generation || dynamicCalls.get(idKey) !== controller) return;
          dynamicCalls.delete(idKey);
          if (terminal || closed) return;
          const reason = wireReason(error);
          // Keep message unchanged in protocol replies. Use wireReason only for bilingual display.
          rememberAppFailure(params, `도구를 실행하지 못했어. ${reason.reason}`.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''), `Could not run the tool. ${reason.reasonEn}`.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''));
          reply(`도구를 실행하지 못했어. ${errorOf(error).message}`.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''), false);
        });
    }

    /** Store child file changes separately and report only completed paths as changed. Forward only subagent items to activity. */
    function childItem(method: string, params: RecordValue): void {
      const item = object(params.item);
      if (!item || typeof item.id !== 'string' || typeof params.threadId !== 'string') return;
      if (item.type === 'fileChange') {
        const itemKey = `${params.threadId}:${item.id}`;
        if (childItems.size < 10000 || childItems.has(itemKey)) childItems.set(itemKey, item);
        if (method === 'item/completed' && item.status === 'completed' && Array.isArray(item.changes)) {
          const paths = item.changes.map(change => object(change)?.path)
            .filter((path): path is string => typeof path === 'string' && path.length <= PATH_MAX);
          input.onEvent({ kind: 'files', paths });
        }
      }
      if (item.type === 'agentMessage' && method === 'item/completed' && typeof item.text === 'string') {
        // Store child final answers only in subagent records, separate from the parent answer.
        const sub = params.threadId;
        track(() => activity.childMessage(sub, item));
      }
      if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        track(() => activity.item(method as 'item/started' | 'item/completed', { ...params, item: { ...item, id: `${params.threadId}:${item.id}` } }));
      }
    }

    function notification(method: string, params: RecordValue, line: string): void {
      if (method === 'thread/started') {
        const started = object(params.thread)?.id;
        // Register child starts only for model display without calling bindThread.
        if (threadId && typeof started === 'string' && started !== threadId) {
          // Use zero usage baselines only for children observed starting after dispatch. Otherwise use the first total minus last.
          if (dispatched && childUsageFresh.size < 200) childUsageFresh.add(started);
          track(() => { activity.child(started); activity.childThread(object(params.thread)); });
          return;
        }
        bindThread(started);
        return;
      }
      if (method === 'account/rateLimits/updated') {
        // Merge sparse updates into the last reading. Update only supplied windows and preserve prior values for empty fields.
        // Ignore limits outside the default group.
        const snapshot = object(params.rateLimits);
        if (!snapshot || (snapshot.limitId !== undefined && snapshot.limitId !== null && snapshot.limitId !== 'codex')) return;
        const { windows, credits } = codexLimitUpdate(snapshot);
        // Preserve missing credit values and emit updates even for credits without windows.
        if (windows.length || credits) track(() => input.onEvent({ kind: 'limit', ...(windows.length ? { windows } : {}), ...(credits ? { credits } : {}) }));
        return;
      }
      if (method === 'serverRequest/resolved') {
        if (!rpcId(params.requestId)) return;
        approvals.get(key(params.requestId))?.abort();
        approvals.delete(key(params.requestId));
        // Expire cards without replying when the server resolves tool requests.
        elicitations.get(key(params.requestId))?.abort();
        elicitations.delete(key(params.requestId));
        // Stop dynamic tools without replying when the server resolves their calls.
        dynamicCalls.get(key(params.requestId))?.abort();
        dynamicCalls.delete(key(params.requestId));
        return;
      }
      if (method === 'thread/tokenUsage/updated') {
        // Collect child notifications separately via isChild. Only children share this dedicated connection. Keep main thread calculations independent.
        if (params.threadId !== threadId) {
          if (isChild(params)) { const sub = params.threadId as string; const childTotal = counter(object(params.tokenUsage)?.total); const childLast = counter(object(params.tokenUsage)?.last); if (childTotal) addChildUsage(sub, childTotal, childLast); }
          return;
        }
        // Update last-call context for this turn even without usageBase. Clear it if any component is unknown.
        if (dispatched && turnId && params.turnId === turnId) {
          const tokenUsage = object(params.tokenUsage);
          const lastTokens = object(tokenUsage?.last)?.totalTokens;
          const windowTokens = tokenUsage?.modelContextWindow;
          context = typeof lastTokens === 'number' && Number.isSafeInteger(lastTokens) && lastTokens > 0
            && typeof windowTokens === 'number' && Number.isSafeInteger(windowTokens) && windowTokens > 0
            ? { tokens: lastTokens, max: windowTokens } : undefined;
        }
        const total = counter(object(params.tokenUsage)?.total);
        if (!total) return;
        lastTotal = total;
        if (!dispatched) { usageBase = total; usageBaseTurn = params.turnId; return; }
        // Resumed threads replay prior cumulative usage only after dispatch. Use it as the baseline.
        if (input.threadId && (!turnId || params.turnId !== turnId)) { usageBase = total; usageBaseTurn = params.turnId; return; }
        // Leave usage unset if the baseline came from this turn.
        if (!turnId || params.turnId !== turnId || !usageBase || usageBaseTurn === turnId) return;
        const base = usageBase;
        if (total.input < base.input || total.output < base.output
          || (total.cached !== null && base.cached !== null && total.cached < base.cached)) { usage = null; return; }
        usage = { inputTokens: total.input - base.input, outputTokens: total.output - base.output,
          cachedInputTokens: total.cached === null || base.cached === null ? null : total.cached - base.cached };
        return;
      }
      if (method === 'turn/started') {
        if (params.threadId !== threadId) {
          if (isChild(params)) { const sub = params.threadId as string; track(() => activity.childTurn(sub, object(params.turn), false)); return; }
          throw new WireError(wire('wireEngine.codex.otherThreadStart'), '다른 대화의 실행 시작을 받았어.');
        }
        bindTurn(object(params.turn)?.id);
        return;
      }
      if (method === 'turn/completed') {
        if (params.threadId !== threadId) {
          // Child run end events establish actual completion, failure or interruption.
          if (isChild(params)) { const sub = params.threadId as string; track(() => activity.childTurn(sub, object(params.turn), true)); return; }
          throw new WireError(wire('wireEngine.codex.otherThreadDone'), '다른 대화의 완료를 받았어.');
        }
        const turn = object(params.turn);
        bindTurn(turn?.id);
        const complete = () => {
          // Preserve changed files for result cards on completion, failure and interruption.
          if (turnDiffLine && threadId && turnId) {
            const line = turnDiffLine, thread = threadId, current = turnId;
            turnDiffLine = undefined;
            // Skip only the display summary for malformed diff notifications, including lines deferred by the fast path.
            track(() => {
              const patched: string[] = [];
              for (const item of items.values()) {
                if (item.type !== 'fileChange' || !Array.isArray(item.changes)) continue;
                for (const change of item.changes) {
                  const record = object(change);
                  const kind = object(record?.kind);
                  const move = kind ? (kind.movePath ?? kind.move_path) : undefined;
                  // For moves consider only the destination because the diff uses the new path.
                  const target = typeof move === 'string' ? move : record?.path;
                  if (typeof target === 'string') patched.push(target);
                }
              }
              const { status, changes, dropped } = turnChangesNative(typeof line === 'string' ? Buffer.from(line) : line, thread, current, patched);
              if (status === 'ok') input.onEvent({ kind: 'changes', changes, dropped });
            });
          }
          if (turn?.status === 'completed') {
            if (stopReason) finish(undefined, stopReason);
            else if (finalError) finish(undefined, new EngineFailure(finalError.reason, finalError.failure, finalError.cause, finalError.i18n));
            else finish({ reply: currentReply(), threadId, usage: withChildUsage(usage), ...(context ? { context } : {}), ...(threadModel ? { models: [threadModel] } : {}) });
          } else if (turn?.status === 'interrupted') finish(undefined, stopReason ?? abortError());
          else if (turn?.status === 'failed') {
            const error = object(turn.error);
            const reason = typeof error?.message === 'string' && error.message.trim() ? error.message : undefined;
            const facts = emptyFailureFacts(error);
            finish(undefined, new EngineFailure(reason ?? `Codex가 실행 실패를 확인했어.${facts ? ` ${facts}` : ''}`,
              // Classify API key authentication denials as such even when Codex reports exhausted retries.
              reason && /\b401\b|unauthorized|invalid_api_key|incorrect api key/i.test(reason) ? 'auth' : failureKind(error?.codexErrorInfo),
              failureCause(error?.codexErrorInfo),
              reason ? undefined : facts ? wire('wireEngine.failure.codexRunFailedDetail', { detail: facts }) : wire('wireEngine.failure.codexRunFailed')));
          } else throw new WireError(wire('wireEngine.codex.unknownDoneStatus'), 'Codex가 알 수 없는 완료 상태를 보냈어.');
        };
        // Wait up to 5 seconds for steering responses. Queue rejected instructions and mark unanswered delivery unknown.
        if (steering > 0) {
          deferredCompletion = complete;
          deferTimer = setTimeout(runDeferredCompletion, 5000);
          return;
        }
        complete();
        return;
      }
      if (method === 'item/started' || method === 'item/completed') {
        if (isChild(params)) { childItem(method, params); return; }
        if (!threadId || params.threadId !== threadId) belongs(params);
        // Discard mismatched or missing run IDs in this thread because events may belong to an earlier run.
        if (!mine(params)) return;
        const item = object(params.item);
        if (!item || typeof item.id !== 'string') throw new WireError(wire('wireEngine.codex.itemNoId'), 'Codex 항목 번호가 없어.');
        if (items.size >= 10000 && !items.has(item.id)) throw new WireError(wire('wireEngine.codex.itemOverLimit'), 'Codex 항목 수가 처리 한도를 넘었어.');
        if (item.type === 'fileChange') {
          items.set(item.id, item);
          if (method === 'item/completed' && item.status === 'completed' && Array.isArray(item.changes)) {
            const paths = item.changes.map(change => object(change)?.path)
              .filter((path): path is string => typeof path === 'string' && path.length <= PATH_MAX);
            input.onEvent({ kind: 'files', paths });
          }
        }
        if (item.type === 'userMessage' && typeof item.clientId === 'string' && item.clientId !== input.requestId) {
          input.onEvent({ kind: 'steered', id: item.clientId });
        }
        if (item.type === 'contextCompaction') input.onEvent({ kind: 'compacted', ...(method === 'item/completed' ? { done: {} } : {}) });
        const asyncQuestions = item.type === 'agentMessage' ? asyncQuestionsOf(item) : undefined;
        if (asyncQuestions || (item.type === 'agentMessage' && asyncIds.has(item.id))) {
          // Exclude async questions from the body and rebuildReply final checks. If recognized only at completion, remove any buffered text.
          const known = asyncIds.has(item.id);
          asyncIds.add(item.id);
          const removed = !known && replies.delete(item.id);
          if (removed) rebuildReply();
          if (asyncQuestions && method === 'item/completed' && !asyncEmitted.has(item.id)) {
            asyncEmitted.add(item.id);
            input.onEvent({ kind: 'async-question', id: item.id, text: typeof item.text === 'string' ? item.text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') : '', questions: asyncQuestions });
          }
          if (removed || (!known && method === 'item/completed')) input.onEvent({ kind: 'reply', text: currentReply() });
        } else if (item.type === 'agentMessage' && typeof item.text === 'string') {
          // Release completed commentary text to bound memory on long runs. rebuildReply excludes it and activity stores it separately.
          const commentary = item.phase === 'commentary';
          const settledNote = method === 'item/completed' && commentary;
          const prior = replies.get(item.id);
          replies.set(item.id, { text: settledNote ? '' : item.text, final: item.phase === 'final_answer', commentary,
            settled: settledNote && Boolean(item.text.trim()) });
          if (!commentary || (prior && !prior.commentary)) rebuildReply();
          input.onEvent({ kind: 'reply', text: currentReply() });
        }
        const appFailure = method === 'item/completed' && item.type === 'dynamicToolCall' ? takeAppFailure(item.id) : undefined;
        track(() => activity.item(method, params, appFailure));
        return;
      }
      if (method === 'item/commandExecution/outputDelta') { if (mine(params)) track(() => activity.commandOutput(params)); return; }
      if (method === 'item/reasoning/summaryTextDelta') { if (mine(params)) track(() => activity.reasoningSummary(params)); return; }
      if (method === 'turn/plan/updated') { if (mine(params)) track(() => activity.plan(params)); return; }
      if (method === 'turn/diff/updated') { if (mine(params) && typeof params.diff === 'string') turnDiffLine = line; return; }
      if (method === 'error') {
        if (!mine(params)) return;
        track(() => activity.retry(params));
        // Retain only matching non-retried errors for limits, transient failures or context overflow on this turn.
        if (params.willRetry === false) {
          const error = object(params.error);
          const failure = failureKind(error?.codexErrorInfo);
          if (failure === 'usage-limit' || failure === 'retry-later' || failure === 'context-window') {
            const given = typeof error?.message === 'string' && error.message.trim() ? error.message : undefined;
            const facts = given === undefined ? emptyFailureFacts(error) : '';
            const message = given ?? `Codex가 실행 실패를 확인했어.${facts ? ` ${facts}` : ''}`;
            finalError = { reason: message, failure, ...(failureCause(error?.codexErrorInfo) ? { cause: failureCause(error?.codexErrorInfo) } : {}),
              ...(given === undefined ? { i18n: facts ? wire('wireEngine.failure.codexRunFailedDetail', { detail: facts }) : wire('wireEngine.failure.codexRunFailed') } : {}) };
          }
        }
        return;
      }
      if (method === 'model/rerouted') {
        if (isChild(params)) { const sub = params.threadId as string; track(() => activity.childRerouted(sub, params)); return; }
        if (mine(params)) track(() => activity.rerouted(params));
        return;
      }
      if (method === 'item/fileChange/patchUpdated') {
        if (isChild(params)) {
          const key_ = `${params.threadId}:${params.itemId}`;
          if (typeof params.itemId === 'string' && Array.isArray(params.changes) && (childItems.size < 10000 || childItems.has(key_))) {
            childItems.set(key_, { type: 'fileChange', changes: params.changes });
          }
          return;
        }
        if (!threadId || params.threadId !== threadId) belongs(params);
        if (!mine(params)) return;
        if (typeof params.itemId !== 'string' || !Array.isArray(params.changes)) throw new WireError(wire('wireEngine.codex.fileItemInvalid'), '파일 변경 항목이 올바르지 않아.');
        items.set(params.itemId, { type: 'fileChange', changes: params.changes });
        return;
      }
      if (method === 'item/agentMessage/delta') {
        if (isChild(params)) return;
        if (!threadId || params.threadId !== threadId) belongs(params);
        if (!mine(params)) return;
        if (typeof params.itemId !== 'string' || typeof params.delta !== 'string') throw new WireError(wire('wireEngine.codex.replyDeltaInvalid'), 'Codex 답변 조각이 올바르지 않아.');
        if (asyncIds.has(params.itemId)) return;
        const prior = replies.get(params.itemId);
        // Join only selected final items. Reuse the string for a single-item body.
        if (prior && prior === replyTail) {
          const only = replyText.length === prior.text.length;
          prior.text += params.delta;
          replyText = only ? prior.text : replyText + params.delta;
        } else {
          if (prior) prior.text += params.delta;
          else replies.set(params.itemId, { text: params.delta, final: false });
          if (!prior?.commentary) rebuildReply();
        }
        input.onEvent({ kind: 'reply', text: currentReply() });
        track(() => activity.messageDelta(params));
      }
    }

    /** Deny or cancel idle server requests from previous generations or between turns. */
    function answerIdle(id: RpcId, method: string): void {
      try {
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') write({ id, result: { decision: 'cancel' } });
        else if (method === 'item/permissions/requestApproval') write({ id, result: { permissions: {}, scope: 'turn' } });
        else if (method === 'item/tool/call') write({ id, result: { contentItems: [{ type: 'inputText', text: /* i18n-keep: tool result sent to the model */ '요청이 끝나 도구를 쓰지 못했어.' }], success: false } });
        else if (method === 'mcpServer/elicitation/request') write({ id, result: { action: 'cancel', content: null, _meta: null } });
        else if (method === 'item/tool/requestUserInput') write({ id, result: { answers: {} } });
        else write({ id, error: { code: -32601, message: engineText(MORE_ENGINE_TEXT.codexRpcRefusals, input.instructionLanguage).unsupportedRequest(method.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')) } });
      } catch { /* Connection closed. */ }
    }

    /** For idle notifications retain only cumulative usage as the next turn's baseline. */
    function idleNotification(method: string, params: RecordValue): void {
      if (method !== 'thread/tokenUsage/updated' || !threadId || params.threadId !== threadId) return;
      const total = counter(object(params.tokenUsage)?.total);
      if (total) lastTotal = total;
    }

    function readLine(line: string, large = false): void {
      if (!line.trim() || retired) return;
      if (!large && Buffer.byteLength(line) > MAX_LINE && !configWithin(line)) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
      const message = object(JSON.parse(line));
      if (!message) throw new WireError(wire('wireEngine.codex.responseFormat'), 'Codex 응답 형식이 올바르지 않아.');
      if (large) {
        // Text checks grant provisional exceptions only. Enforce normal limits for ordinary items and strip imageGeneration payloads immediately after parsing.
        const item = object(object(message.params)?.item);
        if (!item || typeof item.type !== 'string' || !LARGE_ITEM_TYPES.includes(item.type)) {
          if (Buffer.byteLength(line) > MAX_LINE && !configWithin(line)) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
        } else if (item.type === 'imageGeneration') for (const key of IMAGE_RESULT_KEYS) delete item[key];
      }
      if (typeof message.method === 'string') {
        const params = object(message.params) ?? {};
        if (rpcId(message.id)) {
          if (!active) { answerIdle(message.id, message.method); return; }
          if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
            approval(message.id, message.method, params);
          } else if (message.method === 'item/permissions/requestApproval' && readOnly) {
            // Return empty permissions for read-only worker escalation before checking full-access grants.
            write({ id: message.id, result: { permissions: {}, scope: 'turn' } });
            note('읽기 전용 작업자라 추가 권한 요청을 거절했어', wire('wireEngine.codex.note.permissionsReadOnly'));
          } else if (message.method === 'item/permissions/requestApproval' && input.approval === 'full') {
            permissionsApproval(message.id, params);
          } else if (message.method === 'item/permissions/requestApproval' && isChild(params)) {
            // Outside full access, answer child permission requests with empty grants to prevent waiting.
            write({ id: message.id, result: { permissions: {}, scope: 'turn' } });
            note('하위 에이전트의 추가 권한 요청을 거절했어(전체 허용에서만 받아)', wire('wireEngine.codex.note.childPermissions'));
          } else if (message.method === 'item/tool/call') {
            dynamicToolCall(message.id, params);
          } else if (message.method === 'mcpServer/elicitation/request') {
            elicitation(message.id, params);
          } else if (message.method === 'item/tool/requestUserInput') {
            userQuestion(message.id, params);
          } else {
            // Return errors for unknown requests without interrupting the turn.
            write({ id: message.id, error: { code: -32601, message: engineText(MORE_ENGINE_TEXT.codexRpcRefusals, input.instructionLanguage).unsupportedRequest(message.method.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')) } });
            const method = message.method.replace(/[^\x20-\x7e]/g, '').slice(0, 100);
            note(`지원하지 않는 요청을 거절했어(${method})`, wire('wireEngine.codex.note.unsupportedRequest', { method }));
          }
        } else if (active) notification(message.method, params, line);
        else idleNotification(message.method, params);
      } else if (rpcId(message.id)) {
        const pending = requests.take(key(message.id));
        if (!pending) return;
        if (message.error !== undefined) {
          const reason = object(message.error)?.message;
          pending.reject(typeof reason === 'string' ? new RpcResponseError(reason)
            : Object.assign(new RpcResponseError('Codex 요청이 거절됐어.'), { i18n: wire('wireEngine.codex.requestRejected') }));
        } else pending.resolve(message.result);
      }
    }

    let discarding = false;
    /** Recognize supplemental reads by ID format (lair:<attemptId>:<n>) even after timed-out requests leave the pending set. */
    const supplementalId = (id: string) => id.startsWith(`${idPrefix}:`) && /^\d+$/.test(id.slice(`${idPrefix}:`.length));
    /** Use a distinct nonnumeric config/read ID to avoid silent drops under supplemental read limits. */
    const configId = `${idPrefix}:config`;
    /** For rare complete lines over the byte cap, check whether a config/read response fits the legacy character limit. */
    function configWithin(line: string): boolean {
      return line.length <= MAX_LINE && /^\s*\{\s*"id"\s*:\s*"([^"]{1,200})"/.exec(line.slice(0, 512))?.[1] === configId;
    }
    /** For oversized supplemental responses, clear remaining pending state and return true. */
    function dropOversized(id: string): boolean {
      if (!supplementalId(id)) return false;
      supplemental.delete(id);
      requests.take(key(id));
      return true;
    }

    // Read stdout as bytes. Buffer DIFF_HEAD lines without decoding and decode other lines incrementally.
    const decoder = new StringDecoder('utf8');
    child.stderr.setEncoding('utf8');
    let lineStart = true;
    /** Unclassified prefix bytes shorter than DIFF_HEAD. */
    let lineHead: Buffer | undefined;
    /** Undecoded diff notification fragments. */
    let rawLine: Buffer[] | undefined;
    function feed(input: Buffer): void {
      const chunk = lineHead ? Buffer.concat([lineHead, input]) : input;
      lineHead = undefined;
      let start = 0;
      while (start < chunk.length) {
        const at = chunk.indexOf(10, start);
        const end = at === -1 ? chunk.length : at + 1;
        if (lineStart && !discarding) {
          const size = Math.min(end - start, DIFF_HEAD_BYTES.length);
          if (chunk.compare(DIFF_HEAD_BYTES, 0, size, start, start + size) === 0) {
            if (size === DIFF_HEAD_BYTES.length) rawLine = [];
            else if (at === -1) { lineHead = chunk.subarray(start); return; }
          }
        }
        lineStart = at !== -1;
        if (rawLine) rawPart(chunk.subarray(start, at === -1 ? end : at), at !== -1);
        else textPart(decoder.write(chunk.subarray(start, end)));
        start = end;
      }
    }
    // Apply the same limits to raw lines. Their prefix excludes "id", ruling out supplemental and configuration responses.
    function rawPart(part: Buffer, ended: boolean): void {
      const pieces = rawLine!;
      if (part.length) pieces.push(part);
      bufferBytes += part.length;
      // Inspect the stable prefix only once when a fragment crosses the threshold.
      if (!bufferLarge && bufferBytes > MAX_LINE / 4 && bufferBytes - part.length <= MAX_LINE / 4) {
        const head = Buffer.concat(pieces, Math.min(bufferBytes, 4 * LARGE_MARK_WINDOW)).toString('utf8').slice(0, LARGE_MARK_WINDOW);
        bufferLarge = LARGE_ITEM_TYPES.some(type => head.includes(`"${type}"`));
      }
      if (bufferBytes > (bufferLarge ? MAX_LARGE_LINE : MAX_LINE)) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
      if (ended) rawDone();
    }
    function rawDone(): void {
      const line = Buffer.concat(rawLine!, bufferBytes);
      const large = bufferLarge;
      rawLine = undefined;
      bufferBytes = 0;
      bufferLarge = false;
      if (retired) return;
      if (!large && active && mineDiffLine(line)) { turnDiffLine = line; return; }
      readLine(line.toString('utf8'), large);
    }
    function textPart(text: string): void {
      let rest = text;
      while (rest) {
        const at = rest.indexOf('\n');
        const piece = at === -1 ? rest : rest.slice(0, at);
        rest = at === -1 ? '' : rest.slice(at + 1);
        if (discarding) { if (at !== -1) discarding = false; continue; }
        buffer += piece;
        bufferBytes += Buffer.byteLength(piece);
        // At the normal limit check the leading ID for supplemental reads before classifying large items.
        let dropId: string | undefined;
        if (bufferBytes > MAX_LINE) dropId = /^\s*\{\s*"id"\s*:\s*"([^"]{1,200})"/.exec(buffer.slice(0, 512))?.[1];
        // Apply the legacy character limit to config/read responses in place of the byte cap.
        const configLine = dropId === configId;
        if (configLine && buffer.length > MAX_LINE) throw new WireError(wire('wireEngine.codex.configOverLimit'), 'Codex 설정 응답이 처리 한도를 넘었어.');
        if (!bufferLarge && bufferBytes > MAX_LINE / 4 && !(dropId && supplementalId(dropId))) {
          const head = buffer.slice(0, LARGE_MARK_WINDOW);
          bufferLarge = LARGE_ITEM_TYPES.some(type => head.includes(`"${type}"`));
        }
        // Drop supplemental responses above the ordinary limit even if earlier fragments set bufferLarge.
        const dropSupplemental = bufferBytes > MAX_LINE && !!dropId && supplementalId(dropId);
        if (!configLine && (dropSupplemental || bufferBytes > (bufferLarge ? MAX_LARGE_LINE : MAX_LINE))) {
          // Discard only the oversized optional child display response and continue the parent run.
          if (!dropId || !dropOversized(dropId)) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
          buffer = '';
          bufferBytes = 0;
          bufferLarge = false;
          discarding = at === -1;
          continue;
        }
        if (at !== -1) {
          const line = buffer;
          const large = bufferLarge;
          buffer = '';
          bufferBytes = 0;
          bufferLarge = false;
          readLine(line, large);
        }
      }
    }
    /** Process a final unterminated line once, avoiding duplicates during post-exit pipe cleanup. */
    function flushLine(): void {
      if (retired) return;
      if (lineHead) { textPart(decoder.write(lineHead)); lineHead = undefined; }
      if (rawLine) { rawDone(); return; }
      if (!buffer) return;
      const line = buffer;
      const large = bufferLarge;
      buffer = '';
      bufferBytes = 0;
      bufferLarge = false;
      readLine(line, large);
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (retired) return;
      try { feed(chunk); } catch (error) { streamFail(error); }
    });
    child.stdout.on('end', () => {
      if (retired) return;
      try {
        // Flush incomplete characters as replacement characters at end of stream, matching setEncoding.
        const tail = rawLine ? '' : decoder.end();
        if (tail) textPart(tail);
        flushLine();
      } catch (error) { streamFail(error); }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16 * 1024).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', error => streamFail((child.pid === undefined ? engineStartFailure('codex', error) : undefined) ?? error)); // Translate launch errors into readable messages.
    child.stdin.on('error', error => { if (retired) return; if (stdinGone(error)) stdinLost(error); else streamFail(error); });
    child.stdout.on('error', streamFail);
    child.stderr.on('error', streamFail);
    // Start worker descendant cleanup on exit because inherited pipes can delay close.
    // If close is missing after CLOSE_AFTER_REAP_MS, close streams to trigger the normal single result path.
    // Workers do this after descendant cleanup. Main runs disconnect only pipes to preserve user background servers and allow completion to persist.
    child.on('exit', () => {
      clearStdinGoneTimer();
      const closeAfterWait = async () => {
        if (closed) return;
        await new Promise<void>(done => {
          const handle = setTimeout(done, CLOSE_AFTER_REAP_MS);
          handle.unref();
          child.once('close', () => { clearTimeout(handle); done(); });
        });
        if (closed) return;
        // Process the final buffered output line before closing streams.
        try { flushLine(); } catch (error) { streamFail(error); }
        // Preserve deferred completion.
        if (deferredCompletion && !terminal) runDeferredCompletion();
        try { child.stdout.destroy(); } catch { /* Already closed. */ }
        try { child.stderr.destroy(); } catch { /* Already closed. */ }
        try { child.stdin.destroy(); } catch { /* Already closed. */ }
      };
      const reaped = reapTree(500);
      if (!reaped) { void closeAfterWait(); return; }
      void reaped.catch(() => undefined).then(closeAfterWait);
    });
    child.on('close', async (code, signal) => {
      closed = true;
      retired = true;
      clearStdinGoneTimer();
      // Terminate and verify tracked group members and orphaned descendants before ending tracking.
      // Reap remaining commands even after worker exit.
      const reaped = reapTree(500);
      stopRelayDoor();
      if (lookupTimer) clearTimeout(lookupTimer);
      releaseRequest();
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      requests.clear(new Error('Codex 연결이 종료됐어.'));
      // Preserve usage on worker failures only. Keep main conversation and summary errors unchanged.
      // Wait for close and cleanup. treeReaped is true for verified cleanup, false for failed checks or remaining descendants, null if unchecked and absent without cleanup.
      const cleanup = reaped ? await reaped : undefined;
      const mark = cleanup ? { treeReaped: cleanup.reaped } : {};
      closeMarkInfo = mark;
      resolveClosed();
      // Idle or already settled connections have no request to reject.
      const settle = pending;
      pending = undefined;
      if (!settle) return;
      const reject = settle.reject;
      // Include up to 20,000 characters of partialReply on worker errors. Omit unreadable oversized answers.
      const partialReply = (): string => { try { return currentReply().slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, ''); } catch { return ''; } };
      const rejectFailure = (error: Error) => {
        const text = options.worker ? partialReply() : '';
        reject(options.worker
          ? Object.assign(error, { partial: { usage, ...(threadModel ? { models: [threadModel] } : {}), ...(text ? { partialReply: text } : {}) } }, mark) : error);
      };
      if (failure) { rejectFailure(failure); return; }
      const detail = `Codex가 완료 확인 전에 종료됐어 (${signal ?? code}).${stderr ? `\n${stderr}` : ''}`;
      const exitArgs = { exit: String(signal ?? code), tail: stderr ? `\n${stderr}` : '' };
      const detailI18n = wire('wireEngine.codex.exitedUnconfirmed', exitArgs);
      // Preserve the original message to distinguish configuration rejection from other failures.
      if (input.ephemeral && !dispatched) { rejectFailure(new WireError(wire('wireEngine.codex.ephemeralRefusedExited', exitArgs), `${EPHEMERAL_REFUSED}\n${detail}`)); return; }
      rejectFailure(dispatched ? Object.assign(new ExecutionUnknownError(detail), { i18n: detailI18n }) : new WireError(detailI18n, detail));
    });
    /** Share user MCP name checks for disabled servers, forwarded relays and app tool conflicts between startup and revalidate. */
    function deriveUserMcp(userNames: string[]): { mcpOff: string[]; relays: McpRelay[] | undefined; refused: boolean; signature: string } {
      const mcpOff = mcpOffAll ? userNames : [];
      // Skip relays whose lair_<slug> names conflict with user settings.
      const relays = wantRelays?.filter(relay => !userNames.includes(`lair_${relay.slug}`));
      // If user settings define lair_app, omit app tools and record the reason in activity.
      const refused = wantAppTools.length > 0 && userNames.includes('lair_app');
      return { mcpOff, relays, refused, signature: JSON.stringify({ mcpOff, relays: relays?.map(relay => relay.slug) ?? [], refused }) };
    }

    /** Reset request state and increment generation to exclude late responses and callbacks from earlier requests. */
    function beginRequest(next: EngineInput, reuse: boolean): void {
      input = next;
      generation++;
      active = true;
      ready = false;
      approvals.clear();
      elicitations.clear();
      dynamicCalls.clear();
      notices = 0;
      seenApprovals.clear();
      elicitationCount = 0;
      items.clear();
      childItems.clear();
      replies.clear();
      replyText = '';
      replyTail = undefined;
      asyncIds.clear();
      asyncEmitted.clear();
      reads.clear();
      readChildren.clear();
      supplemental.clear();
      turnId = undefined;
      dispatched = false;
      terminal = false;
      stopping = false;
      interruptSent = false;
      stopReason = undefined;
      failure = undefined;
      stopTimer = undefined;
      deferTimer = undefined;
      steering = 0;
      deferredCompletion = undefined;
      usage = null;
      context = undefined;
      childUsageTotals.clear();
      childUsageDropped.clear();
      childUsageFresh.clear();
      childUsageSum.input = 0;
      childUsageSum.output = 0;
      childUsageSum.cached = 0;
      turnDiffLine = undefined;
      diffForms = undefined;
      finalError = undefined;
      // Usage baselines are zero for new threads, prior totals after resume for new connections and last observed totals on reuse.
      usageBase = reuse ? lastTotal : next.threadId ? undefined : { input: 0, output: 0, cached: 0 };
      usageBaseTurn = undefined;
      activity = makeActivity();
    }

    /** Replay existing thread information on reuse without initialization, login or thread requests. */
    function resumeConnection(): void {
      // Attach current tools and relays to the same endpoint with unchanged names and slugs. The endpoint cancels previous calls.
      if (relayDoor) relayDoor.attach(refusedTools(), keptRelays());
      if (appToolsRefused) note('사용자 Codex 설정에 lair_app 이 있어 앱 도구(위임·새로 시작)를 주지 못했어.',
        wire('wireEngine.codex.note.appToolsRefused'));
      if (rulesFiles) input.onEvent({ kind: 'rules', files: rulesFiles });
      input.onEvent({ kind: 'thread', threadId: threadId! });
    }
    const refusedTools = (): AppTool[] => appToolsRefused ? [] : codexToolsOf(input, spec).wantAppTools;
    const keptRelays = (): McpRelay[] => (codexToolsOf(input, spec).wantRelays ?? []).filter(relay => openRelaySlugs.includes(relay.slug));

    /** Once per connection, initialize, sign in, read user MCP names, open the endpoint and start, resume or fork a thread. */
    async function startThread(): Promise<void> {
      const initialized = request('initialize', { clientInfo: { name: 'lair', title: 'Lair', version: '0.0.1' },
        capabilities: { experimentalApi: true, requestAttestation: false } });
      await (lookup ? initialized.catch((error: unknown) => { throw error instanceof RpcResponseError ? new WireError(wire('wireEngine.codex.mcpConfigReadFailed'), 'Codex MCP 설정을 읽지 못했어.') : error; }) : initialized);
      if (terminal) return;
      write({ method: 'initialized', params: {} });
      // Confirm in-memory API key login before other requests. Never log or persist these arguments.
      if (apiKey) {
        await request('account/login/start', { type: 'apiKey', apiKey }).catch(() => { throw new WireError(wire('wireEngine.codex.apiKeyLoginFailed'), 'Codex에 API 키로 로그인하지 못했어. 키를 확인해 줘.'); });
        if (terminal) return;
      }
      // Read user MCP names via config/read in this process. Pass dependent settings in the thread request config below.
      let userNames: string[] = [];
      if (lookup) {
        const read = await request('config/read', { includeLayers: false, cwd: input.projectPath }, configId)
          .catch((error: unknown) => { throw error instanceof RpcResponseError ? new WireError(wire('wireEngine.codex.mcpConfigReadFailed'), 'Codex MCP 설정을 읽지 못했어.') : error; });
        if (terminal) return;
        userNames = mcpServerNames(read);
        clearTimeout(lookupTimer);
        lookupTimer = undefined;
      }
      const derived = deriveUserMcp(userNames);
      const { mcpOff, relays } = derived;
      appToolsRefused = derived.refused;
      userMcpSignature = derived.signature;
      openRelaySlugs = relays?.map(relay => relay.slug) ?? [];
      const appMcpTools = appToolsRefused ? [] : wantAppTools;
      // Close this connection's endpoint via stopRelayDoor on shutdown. Never record its address or secret.
      // Keep the opened endpoint local until checking for completion or cancellation during the wait. Close immediately in either case.
      if (relays?.length || appMcpTools.length) {
        const door = await startAppMcpHttp(appMcpTools, { serverName: 'lair_app', relays: relays ?? [] });
        if (terminal || closed || input.signal.aborted) {
          try { door.stop(); } catch { /* Already closed. */ }
          if (terminal || closed) return;
          throw notSentError();
        }
        relayDoor = door;
      }
      const threadConfig = threadConfigOf(mcpOff, relays, appMcpTools.length > 0, relayDoor);
      const configField = Object.keys(threadConfig).length ? { config: threadConfig } : {};
      const settings = threadSettingsOf(spec);
      const dynamicTools = dynamicToolsOf(appToolSplit.dynamic);
      const startParams = input.ephemeral ? { ...settings, ephemeral: true } : settings;
      // Obtain a new ID via thread/fork for branches. ThreadForkParams supports all settings fields.
      const result = object(await request(input.threadId ? input.forkThread ? 'thread/fork' : 'thread/resume' : 'thread/start',
        input.threadId ? { ...settings, threadId: input.threadId, excludeTurns: true, ...configField } : { ...startParams, ...(dynamicTools.length ? { dynamicTools } : {}), ...configField }).catch((error: unknown) => {
        // Stop before sending if the server rejects temporary settings. Never fall back to a regular run.
        if (input.ephemeral && error instanceof RpcResponseError) {
          const { reason, reasonEn } = wireReason(error);
          throw new WireError(wire('wireEngine.codex.ephemeralRefused', { reason, ...{ reasonEn } }), `${EPHEMERAL_REFUSED}\n${error.message}`);
        }
        // A missing saved conversation produces "no rollout found for thread id".
        // Retrying in a new conversation is safe before dispatch because the request has yet to run.
        // Fork requests fail on missing methods or rejection without fallback to new or ordinary conversations.
        if (input.threadId && !input.forkThread && error instanceof RpcResponseError && /no rollout found for thread id/i.test(error.message)) {
          throw new ThreadLostError(`이어 쓰려던 Codex 대화를 찾지 못했어. ${error.message}`, wire('wireEngine.codex.threadLost', { reason: error.message }));
        }
        throw error;
      }));
      if (terminal) return;
      // Rewind to before the cancelled request so turn/start on this connection omits it. Treat rejection as thread loss.
      if (input.threadId && !input.forkThread && input.rewind && 'beforeTurnId' in input.rewind) {
        try { await request('thread/revert', { threadId: input.threadId, beforeTurnId: input.rewind.beforeTurnId }); }
        catch (error) {
          if (error instanceof RpcResponseError) throw new ThreadLostError(/* i18n-keep: log text, UI uses a wire key */ `이어 쓰려던 Codex 대화를 찾지 못했어. ${error.message}`, wire('wireEngine.codex.threadLost', { reason: error.message }));
          throw error;
        }
        if (terminal) return;
        input.onEvent({ kind: 'rewound' });
      }
      bindThread(object(result?.thread)?.id);
      if (appToolSplit.dynamic.some(tool => tool.name.startsWith('browser_'))) input.onEvent({ kind: 'browser-tools' });
      if (appToolsRefused) note('사용자 Codex 설정에 lair_app 이 있어 앱 도구(위임·새로 시작)를 주지 못했어.',
        wire('wireEngine.codex.note.appToolsRefused'));
      if (typeof result?.model === 'string' && result.model.trim() && result.model.length <= 200) threadModel = result.model;
      // Classify loaded instructions under Codex home as user rules and all others as project rules.
      if (Array.isArray(result?.instructionSources)) {
        const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex');
        const files: RuleFile[] = result.instructionSources.filter((path): path is string => typeof path === 'string' && isAbsolute(path)
          && path.length <= 4096 && !path.includes('\0')).slice(0, 100).map(path => ({ path, kind: within(home, path) ? 'user' : 'project' }));
        rulesFiles = files;
        input.onEvent({ kind: 'rules', files });
      }
      // bindThread already reported the new fork ID. Reporting the input ID again would restore the source binding.
      if (input.threadId && !input.forkThread) input.onEvent({ kind: 'thread', threadId: input.threadId });
    }

    /** Open the thread on first use or reattach only the endpoint on reuse, then send turn/start. */
    async function drive(reuse: boolean): Promise<void> {
      if (terminal || closed) return;
      if (reuse) resumeConnection(); else await startThread();
      if (terminal || closed) return;
      if (input.signal.aborted) { onAbort(); return; }
      if (readOnly) {
        // Verify disabled servers expose no usable tools before sending. revalidate already checked disabled lists on reused connections.
        if (!reuse) {
          const status = object(await request('mcpServerStatus/list', { threadId }));
          const live = (Array.isArray(status?.data) ? status.data : []).map(object)
            .filter(item => !item || Object.keys(object(item.tools) ?? {}).length > 0);
          if (terminal) return;
          if (live.length) throw new WireError(wire('wireEngine.codex.userMcpNotOff'), '사용자 MCP 를 끄지 못해 요청을 보내지 않았어.');
        }
      }
      // Without Linux sandbox support even workspace approval mode prompts for each file operation.
      // Display a single notice and let the request proceed.
      if (!options.worker && process.platform === 'linux' && input.approval === 'workspace' && lastCodexSandboxNote()?.state === 'blocked') {
        note('이 컴퓨터는 Codex 격리를 시작하지 못해 파일 작업마다 승인을 묻습니다. 설정의 Codex 안내에서 원인과 준비 방법을 확인하세요.',
          wire('wireWork.progress.codexSandboxBlocked'));
      }
      // Initial guidance for each approval policy.
      input.onEvent({ kind: 'progress', text: input.approval === 'full' ? 'Codex에 요청을 보내고 있어.'
        : input.approval === 'workspace' ? 'Codex에 요청을 보내고 있어. 작업 폴더 안 수정과 명령은 격리 안에서 바로 하고, 폴더 밖 쓰기는 승인을 기다려.'
          : 'Codex에 요청을 보내고 있어. 필요한 쓰기 작업은 승인을 기다려.',
      i18n: wire(input.approval === 'full' ? 'wireWork.progress.sending' : input.approval === 'workspace' ? 'wireWork.progress.sending.codexWorkspace' : 'wireWork.progress.sending.codexAsk', { engine: 'Codex' }) });
      // thread/resume ignores updated developer instructions. Inject a developer message when the version changes.
      let rulesFallback = '';
      if (!options.worker && input.threadId && input.appRulesPending && appRulesBody !== undefined) {
        const framed = engineText(MORE_ENGINE_TEXT.appRulesFrame, input.instructionLanguage).wrap(appRulesBody);
        try {
          await request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: framed }] }] });
        } catch (error) {
          if (terminal) return;
          if (input.signal.aborted) { onAbort(); return; }
          // If injection fails on older Codex versions or missing methods, continue with a lower-priority prompt prefix to retain instructions.
          if (!(error instanceof RpcResponseError)) throw error;
          rulesFallback = `${framed}\n\n`;
          // This fallback cannot revoke old developer instructions. Do not retain the connection.
          noPark = true;
        }
        if (terminal) return;
        if (input.signal.aborted) { onAbort(); return; }
      }
      // If input closed, skip marking as sent and await close diagnostics bounded by the grace timer.
      if (stdinGoneError) return;
      // Persist sent status first. Throw without sending if persistence fails or the run is stale.
      input.onDispatch?.();
      // Delivery may become uncertain just before write. Never resend the same input after a lost response.
      dispatched = true;
      // Prepend the handoff to the prompt.
      const userInput = codexUserInput(input.prompt, input.attachments ?? [], input.instructionLanguage, `${rulesFallback}${input.context ? `${input.context}\n\n` : ''}`);
      const started = object(await request('turn/start', { threadId, clientUserMessageId: input.requestId,
        input: userInput, ...(model ? { model } : {}), ...(input.effort ? { effort: input.effort } : {}),
        // Apply the selected speed tier only to this turn. Omit it to inherit the configured thread value.
        ...(input.speed ? { serviceTierForTurn: input.speed } : {}),
        cwd: input.projectPath, approvalPolicy, approvalsReviewer: 'user',
        sandboxPolicy }));
      if (!terminal) bindTurn(object(started?.turn)?.id);
    }

    /** Resolve success immediately after evaluating turn/completed. For failure, stop or uncertain outcome, await connection close first. */
    function run(next: EngineInput, reuse: boolean): Promise<EngineResult> {
      return new Promise<EngineResult>((resolve, reject) => {
        pending = { resolve, reject };
        beginRequest(next, reuse);
        input.signal.addEventListener('abort', onAbort, { once: true });
        if (input.signal.aborted) onAbort();
        // Use one 20-second deadline from process launch through name lookup. Clear it on all exit paths including cleanupChild and close.
        if (lookup && !reuse) lookupTimer = setTimeout(() => fail(new WireError(wire('wireEngine.codex.mcpConfigTimeout'), 'Codex MCP 설정을 읽는 시간이 초과됐어.')), 20_000);
        void drive(reuse).catch(fail);
      });
    }

    /** Recheck user MCP exclusions and conflicts against startup values via this connection's config/read without launching another process. */
    async function revalidate(signal?: AbortSignal): Promise<boolean> {
      if (!lookup) return true;
      if (!ready || closed || retired || active) return false;
      try {
        const read = await new Promise<unknown>((done, failed) => {
          if (signal?.aborted) { failed(abortError()); return; }
          const onStop = () => failed(abortError());
          signal?.addEventListener('abort', onStop, { once: true });
          request('config/read', { includeLayers: false, cwd: spec.cwd }, configId).then(done, failed).finally(() => signal?.removeEventListener('abort', onStop));
        });
        return deriveUserMcp(mcpServerNames(read)).signature === userMcpSignature;
      } catch { return false; }
    }

    /** Close input and await exit. If needed cleanupChild signals only this PID with TERM after 1 second and KILL after 3 seconds. */
    function close(): Promise<void> {
      closePromise ??= (async () => { cleanupChild(); await closedPromise; })();
      return closePromise;
    }

    const connection: EngineConnection = {
      engine: 'codex',
      fingerprint,
      get threadId() { return threadId; },
      reusable: () => ready && !closed && !retired && !active && !noPark && !child.stdin.destroyed && child.exitCode === null && child.signalCode === null,
      revalidate,
      closed: closedPromise,
      close,
    };
    const link: CodexLink = { connection, run, closeMark: async () => { await close(); return closeMarkInfo; } };
    codexLinks.set(connection, link);
    return link;
  }
}

/** Read-only export for worker limit and overload classification. */
export { failureKind as codexFailureKind, failureCause as codexFailureCause };
