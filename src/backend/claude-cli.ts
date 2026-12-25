import { spawnEngine, startEngine } from './engine-children';
import { wire, wireLocal, WireError, type WireText } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { claudeEventWindows } from './limits';
import { splitReply } from '../logic/reply-blocks';
import { COMMAND_TOOLS, FILE_TOOLS, createClaudeActivity, fileOf, proposedChange, proposedChangeParts } from './claude-activity';
import { EngineFailure, ExecutionUnknownError, ThreadLostError, type AppTool, type EngineApproval, type EngineConnection, type EngineInput, type EngineLaunch,
  type EngineResult, type McpRelay, type SteerOutcome, type SteerRequest } from './engine-contract';
import type { Attachment, ApprovalQuestion, FailureCause, FailureKind, RuleFile, SessionWebPolicy, Usage } from '../shared/contracts';
import { validQuestions } from './approval-shapes';
import { repeatableCommand } from './command-allows';
import { hostWithin, webHost } from '../shared/web-sources';
import { appInstructions } from '../logic/app-instructions';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { attachmentNotice, ENGINE_IMAGE_INPUT } from './engine-images';
import { channelSettings } from './claude-channels';
import { startAppMcpHttp, type AppMcpHttp } from './app-mcp-http';
import { within } from './workspace';
import { APP_MCP_SERVER } from './app-tool-names';
import { claudeSkillOverrides } from './skills-off';
import { ClaudeConnection, EXIT_GRACE, MAX_LINE, type ClaudeToolDefinition } from './claude-connection';
import { claudeHasSessionEndHook } from './claude-session-end-hooks';
import { fingerprintOf } from './engine-keepalive';
import { localLightRun, LIGHT_DISALLOWED_CLAUDE_TOOLS } from './local-context';

/** File tools targeting only file_path and their allowed input fields. */
const KNOWN_FILE_INPUT: Record<string, ReadonlySet<string>> = {
  Write: new Set(['file_path', 'content']),
  Edit: new Set(['file_path', 'old_string', 'new_string', 'replace_all']),
  MultiEdit: new Set(['file_path', 'edits']),
};
const MAX_REPLY = 4 * 1024 * 1024;
const STOP_TIMEOUT = 15_000;
/** Bound the wait for pending app tool responses so slow tools cannot delay stopping indefinitely. */
const TOOL_REPLY_WAIT = 2_000;
/** Results list at most 64 message IDs. Only versions that never report per-message states need this limit, including the initial request. */
const MAX_UNTRACKED_MESSAGES = 32;
/** Stable fingerprint placeholders for the per-request relay endpoint and token. */
const DOOR_PLACEHOLDER = '<relay-door>';
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MODEL = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;

/**
 * Built-in tools exposed by the app. Exclude scheduling, notifications, remote execution and worktrees because
 * their effects bypass app approvals. Claude ignores names unavailable in this version.
 */
const TOOLS = ['Task', 'Agent', 'Bash', 'PowerShell', 'Read', 'Glob', 'Grep', 'LS', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'WebFetch', 'WebSearch', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'Skill', 'ToolSearch', 'AskUserQuestion'];
/** Prefix the built-in MCP server name with the app name to avoid user server collisions. */
const APP_SERVER = APP_MCP_SERVER;
/** Per-call approval takes precedence over user allow rules. Always ask for MCP tools. */
// Keep question tools on the ask list so they reach the app even when user settings allow everything.
/** Site scope and web access settings govern these tools. */
const WEB_TOOLS: ReadonlySet<string> = new Set(['WebSearch', 'WebFetch']);
const ASK = ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'AskUserQuestion', 'mcp__*'];

/** Also disable automatic memory and file checkpoints via the environment in temporary chats. */
export const EPHEMERAL_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1' };

/**
 * Share launch arguments between regular turns and context compaction.
 * Compaction needs identical tools, approvals and appended instructions to reuse the previous cache.
 * By default use only MCP servers supplied via --mcp-config.
 * Always disable channel plugins and channel servers from ancestor .mcp.json files by name.
 */
export function claudeArgs(model: string, threadId: string | undefined, mcp: { instructionLanguage: InstructionLanguage; appActions?: boolean; appGuides?: boolean; commonMemory?: boolean; userMcp?: boolean; projectPath?: string; configDir?: string; effort?: string; speed?: string; ephemeral?: boolean; web?: SessionWebPolicy; fork?: boolean; rewindAt?: string }): string[] {
  // Remove disabled web tools or route scoped sites through approval checks. Compaction uses the same arguments.
  const webOff = mcp.web?.off === true;
  const webSites = !webOff && Boolean(mcp.web?.sites?.length);
  const tools = TOOLS.filter(tool => !(webOff && WEB_TOOLS.has(tool)));
  const ask = webSites ? [...ASK, ...WEB_TOOLS] : ASK;
  return ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual',
    '--tools', tools.join(','), '--settings', JSON.stringify({ ...(mcp.speed === 'fast' ? { fastMode: true } : {}), permissions: { ask }, ...channelSettings(mcp.projectPath, mcp.configDir), ...claudeSkillOverrides(mcp.projectPath, mcp.configDir),
      ...(mcp.ephemeral ? { disableAllHooks: true, autoMemoryEnabled: false, fileCheckpointingEnabled: false } : {}) }),
    ...(mcp.userMcp && !mcp.ephemeral ? [] : ['--strict-mcp-config']),
    // Request follow-up suggestions and report blocks on every turn including resumes.
    // Omit app action rules when app actions are disabled.
    '--append-system-prompt', appInstructions(mcp.instructionLanguage, { appActions: mcp.appActions !== false, memory: mcp.commonMemory !== false, web: !webOff, guides: mcp.appGuides }),
    // Disable reuse of the initial system prompt so each turn uses current app instructions.
    // See https://code.claude.com/docs/en/cli-reference 'System prompt flags in resumed conversations' (since 2.1.257, minimum supported 2.1.280).
    '--system-prompt-snapshot', 'off',
    ...(model === 'default' ? [] : ['--model', model]),
    // Pass the same reasoning effort on --resume.
    ...(mcp.effort ? ['--effort', mcp.effort] : []),
    ...(mcp.ephemeral ? ['--no-session-persistence'] : []),
    // When branching an external conversation, use its ID only as the source and let the engine assign a new one.
    // After a send cancellation, resume only through the specified message.
    ...(threadId ? ['--resume', threadId, ...(mcp.rewindAt ? ['--resume-session-at', mcp.rewindAt] : []), ...(mcp.fork ? ['--fork-session'] : [])] : [])];
}

/** Return the rewind point's message ID if present. */
function rewindMessageId(input: Pick<EngineInput, 'rewind'>): string | undefined {
  return input.rewind && 'messageId' in input.rewind ? input.rewind.messageId : undefined;
}

type RecordValue = Record<string, unknown>;
type PermissionResponse = { behavior: 'allow'; updatedInput: RecordValue } | { behavior: 'deny'; message: string; interrupt?: boolean };

/** Shared site checks for main turns and research workers. Replace WebSearch allowed_domains with the scope and require WebFetch hosts to be in scope. */
export function claudeWebScopeVerdict(tool: string, toolInput: RecordValue, sites: readonly string[], language: InstructionLanguage): PermissionResponse {
  if (tool === 'WebSearch') {
    const { blocked_domains: _blocked, ...rest } = toolInput;
    return { behavior: 'allow', updatedInput: { ...rest, allowed_domains: [...sites] } };
  }
  const host = webHost(typeof toolInput.url === 'string' ? toolInput.url : '');
  if (host && hostWithin(host, sites)) return { behavior: 'allow', updatedInput: toolInput };
  return { behavior: 'deny', message: engineText(ENGINE_TEXT.webPolicy, language).outsideSites(sites) };
}

/**
 * Read attached images as base64 image blocks for initial and steer messages. Mention unreadable images only in the file list.
 * Read synchronously so completion cannot let later instructions overtake a steer. Respect the Claude total in engine-images.ts.
 */
function readImageBlocks(attachments: Attachment[], copies?: ReadonlyMap<string, Buffer>): RecordValue[] {
  const images: RecordValue[] = [];
  const { types, maxBytes, maxTotal = Infinity } = ENGINE_IMAGE_INPUT.claude!;
  let imageBytes = 0;
  for (const file of attachments) {
    const type = types[extname(file.name).toLowerCase()];
    const copy = copies?.get(file.id);
    if (!type || (copy ? copy.length : file.size) > maxBytes || imageBytes + (copy ? copy.length : file.size) > maxTotal) continue;
    try {
      // Reuse resized bytes when available to avoid a file read.
      const data = copy ?? readFileSync(file.path);
      if (data.length > maxBytes) continue;
      imageBytes += data.length;
      images.push({ type: 'image', source: { type: 'base64', media_type: type, data: data.toString('base64') } });
    } catch { /* Mention only in the file list. */ }
  }
  return images;
}

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function count(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function errorOf(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }

/** Normalize questions for the app. Leave missing headers, descriptions and multi-select flags empty. Discard malformed input. */
function questionsOf(value: unknown): ApprovalQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const questions = value.map(item => {
    const question = object(item) ?? {};
    const options = Array.isArray(question.options) ? question.options.map(option => {
      const choice = object(option) ?? {};
      return { label: text(choice.label) ?? '', description: text(choice.description) ?? '' };
    }) : [];
    return { question: text(question.question) ?? '', header: text(question.header) ?? '', options, multiSelect: question.multiSelect === true };
  });
  return validQuestions(questions) ? questions : undefined;
}
function abortError(): Error {
  return Object.assign(new Error('Claude가 실행 중단을 확인했어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.confirmed', { engine: 'Claude' }) });
}
/** Stopped before dispatch. Claude never received this request. */
export function notSentError(): Error {
  return Object.assign(new Error('보내기 전에 중지했어. Claude에 보내지 않았어.'), { name: 'AbortError', i18n: wire('wireEngine.stop.notSent', { engine: 'Claude' }) });
}

/** Map Claude error types and messages to next actions on the result card. */
export function failureKind(kind: string | undefined, message: string, limited: boolean): FailureKind {
  if (limited || kind === 'rate_limit' || kind === 'billing_error') return 'usage-limit';
  if (kind === 'authentication_failed') return 'auth';
  if (kind === 'server_error' || kind === 'overloaded') return 'retry-later';
  if (/prompt is too long|context (window|length)|too many tokens/i.test(message)) return 'context-window';
  if (/usage limit|hit your (?:\w+ )?limit|limit reached|out of (extra usage|credits)/i.test(message)) return 'usage-limit';
  if (/not logged in|please run \/login|invalid api key|authentication|oauth token|api error: 401|401 unauthorized/i.test(message)) return 'auth';
  if (/overloaded|api error: 5\d\d|internal server error|connection error|timed? ?out/i.test(message)) return 'retry-later';
  return 'other';
}

/** Detect overload by type, overloaded text or 529. Exclude disconnects and other 5xx errors. */
export function failureCause(kind: string | undefined, message: string): FailureCause | undefined {
  return kind === 'overloaded' || /overloaded|\b529\b/i.test(message) ? 'overloaded' : undefined;
}

const RULE_KINDS: Record<string, RuleFile['kind']> = { User: 'user', Project: 'project', Local: 'local', Managed: 'managed', AutoMem: 'memory' };

/**
 * Extract rule files from the context response. Skip malformed entries and treat a missing list as unreported.
 * Ignore estimated context totals from this response.
 * Also ignore per-file counts because summary mode estimates from characters and counts Korean files at about one third.
 */
export function readContextUsage(body: RecordValue): { files: RuleFile[] } | undefined {
  if (!Array.isArray(body.memoryFiles)) return undefined;
  const files: RuleFile[] = [];
  for (const item of body.memoryFiles.slice(0, 100)) {
    const entry = object(item);
    const path = text(entry?.path);
    if (!path || !isAbsolute(path) || path.length > 4096 || path.includes('\0')) continue;
    const type = text(entry!.type) ?? '';
    const kind = RULE_KINDS[type] ?? 'other';
    files.push({ path, kind, ...(kind === 'other' && type ? { label: type.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') } : {}) });
  }
  return { files };
}

/** Connection startup specification with stable values only. Ignore request text, attachments and callbacks. */
interface ClaudeLaunchSpec {
  binary: string;
  cwd: string;
  /** Final merged environment. */
  env: NodeJS.ProcessEnv;
  /** Actual arguments excluding MCP configuration. --resume uses the source input ID. */
  args: string[];
  tools: AppTool[] | undefined;
  relays: McpRelay[] | undefined;
  language: InstructionLanguage;
}

/** --mcp-config for the app MCP server (SDK) and relay. Without door, use fingerprint placeholders for endpoint and token. */
function mcpConfigArgs(spec: ClaudeLaunchSpec, door?: Pick<AppMcpHttp, 'relayUrl' | 'token'>): string[] {
  const servers: Record<string, unknown> = { ...(spec.tools ? { [APP_SERVER]: { type: 'sdk', name: APP_SERVER } } : {}) };
  for (const relay of spec.relays ?? []) servers[`lair_${relay.slug}`] = { type: 'http', url: door ? door.relayUrl(relay.slug) : `${DOOR_PLACEHOLDER}/mcp/${relay.slug}`,
    headers: { Authorization: `Bearer ${door ? door.token : DOOR_PLACEHOLDER}` }, timeout: 1_800_000 };
  return Object.keys(servers).length ? ['--mcp-config', JSON.stringify({ mcpServers: servers })] : [];
}

/** Resolve app tools and relays per request to use current handlers. */
function toolsOf(input: EngineInput): AppTool[] | undefined {
  return input.appTools?.length ? input.appTools : undefined;
}
function relaysOf(input: EngineInput): McpRelay[] | undefined {
  // Relay servers from the app MCP registry except for temporary requests.
  return input.mcpRelays?.length && !input.ephemeral ? input.mcpRelays : undefined;
}

/** Claude Code subtracts 20k response tokens and 13k headroom from AUTO_COMPACT_WINDOW. Add both back so a 150k threshold triggers at 150k instead of about 117k. */
export const CLAUDE_COMPACT_RESERVE_TOKENS = 33000;

/** Build the specification and run synchronous checks such as channel discovery once. */
function buildSpec(input: EngineInput, binary: string, env: NodeJS.ProcessEnv): ClaudeLaunchSpec {
  if (!MODEL.test(input.model)) throw new WireError(wire('wireEngine.compaction.badModel'), 'Claude 모델 이름이 올바르지 않아.');
  if (input.threadId && !SESSION_ID.test(input.threadId)) throw new WireError(wire('wireEngine.claude.badResumeThread'), '재개할 Claude 대화 번호가 올바르지 않아.');
  if (input.ephemeral && input.threadId) throw new WireError(wire('wireEngine.run.ephemeralNoResume'), '임시 대화는 엔진 대화를 이어 쓰지 않아.');
  // Expose app tools such as delegation via the built-in MCP server on the stdio control channel.
  const args = [...claudeArgs(input.model, input.threadId, { userMcp: input.userMcp === true, projectPath: input.projectPath, configDir: input.account?.home, effort: input.effort, speed: input.speed, ephemeral: input.ephemeral === true, web: input.web, instructionLanguage: input.instructionLanguage, appActions: input.appActions !== false, appGuides: input.appGuides, commonMemory: input.commonMemory, fork: input.forkThread === true, rewindAt: rewindMessageId(input) }), '--include-partial-messages', '--replay-user-messages'];
  // Freeze additional directories at turn start. Changes affect the fingerprint through launch arguments.
  for (const folder of input.folders ?? []) args.push('--add-dir', folder);
  // Lightweight runs for small local contexts omit heavy built-ins and skill lists. Different arguments keep reusable connections distinct.
  if (localLightRun(input.account?.provider)) args.push('--disallowedTools', LIGHT_DISALLOWED_CLAUDE_TOOLS.join(','), '--disable-slash-commands');
  const spec: ClaudeLaunchSpec = { binary, cwd: input.projectPath, args, tools: toolsOf(input), relays: relaysOf(input), language: input.instructionLanguage,
    env: input.extraEnv || input.ephemeral || input.autoCompactTokens ? { ...env, ...input.extraEnv, ...(input.ephemeral ? EPHEMERAL_ENV : {}),
      // Let the engine compact at this token count even during tool calls. Omit when disabled.
      ...(input.autoCompactTokens ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(input.autoCompactTokens + CLAUDE_COMPACT_RESERVE_TOKENS) } : {}) } : env };
  // An inherited percentage override could trigger early compaction. Preserve the user's override when the app threshold is disabled.
  if (input.autoCompactTokens) for (const key of Object.keys(spec.env)) if (key.toUpperCase() === 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE') delete spec.env[key];
  return spec;
}

/** Exclude the --resume value, --resume-session-at and its value, and --fork-session. Compare the conversation ID separately via threadId. */
function fingerprintArgs(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--resume' || args[index] === '--resume-session-at') { index++; continue; }
    if (args[index] === '--fork-session') continue;
    kept.push(args[index]);
  }
  return kept;
}

/** Copy data fields only for fingerprinting. */
function plain(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Start the optional relay endpoint, process and initialization request. The connection owns and closes the endpoint.
 * Keep its address and secret out of logs.
 */
async function openConnection(spec: ClaudeLaunchSpec, input: EngineInput, fingerprint: string, relays: McpRelay[] | undefined): Promise<ClaudeConnection> {
  let door: AppMcpHttp | undefined;
  if (relays) {
    door = await startAppMcpHttp([], { serverName: APP_SERVER, relays });
    if (input.signal.aborted) { try { door.stop(); } catch { /* Already closed. */ } throw notSentError(); }
  }
  const args = [...spec.args, ...mcpConfigArgs(spec, door)];
  let child: ChildProcessByStdio<Writable, Readable, Readable>;
  try {
    child = await startEngine('claude', () => spawnEngine('claude', spec.binary, args, { cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), input.signal, notSentError);
  } catch (error) { try { door?.stop(); } catch { /* Already closed. */ } throw error; }
  const spawned = child;
  const kill = (signal: NodeJS.Signals): void => {
    spawned.kill(signal);
  };
  const sdkTools: ClaudeToolDefinition[] | undefined = spec.tools?.map(({ name, description, inputSchema, deferLoading }) => ({ name, description, inputSchema, deferLoading }));
  return new ClaudeConnection({ fingerprint, child: spawned, kill, door, sdkTools, language: spec.language, idPrefix: `lair:${input.attemptId}`,
    threadId: spec.args.includes('--fork-session') ? undefined : input.threadId });
}

/** Send a single request. A compatible reusable connection needs only the user message without startup or initialization. */
async function runOnSpec(spec: ClaudeLaunchSpec, fingerprint: string, input: EngineInput, reuse?: EngineConnection): Promise<{ result: EngineResult; connection: EngineConnection }> {
  // Ownership transfers here. Await close on every pre-send rejection before throwing.
  const refuse = async (error: unknown): Promise<never> => {
    if (reuse) { try { await reuse.close(); } catch { /* Preserve the original rejection if close fails. */ } }
    throw error;
  };
  if (input.signal.aborted) return refuse(notSentError());
  if (!input.prompt.trim() && !input.attachments?.length) return refuse(new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.'));
  // Read images before sending. Mention unreadable ones only in the file list.
  let images: RecordValue[];
  try { images = readImageBlocks(input.attachments ?? [], input.imageCopies); }
  catch (error) { return refuse(error); }
  if (input.signal.aborted) return refuse(notSentError());
  const relays = relaysOf(input);
  let connection: ClaudeConnection;
  let reused = false;
  // Rewind arguments apply only at startup. Close idle connections that already loaded the conversation and start fresh.
  if (reuse instanceof ClaudeConnection && !input.rewind && reuse.reusable() && Boolean(reuse.door) === Boolean(relays)) {
    connection = reuse;
    reused = true;
    try { connection.attachDoor(relays); }
    catch (error) { return refuse(error); }
  } else {
    // Close an unusable transferred connection before starting another.
    if (reuse) await reuse.close();
    connection = await openConnection(spec, input, fingerprint, relays);
  }
  const result = await startRequest(connection, input, { tools: toolsOf(input), relaySlugs: new Set(relays?.map(relay => relay.slug)), images,
    reused });
  return { result, connection };
}

/**
 * Inherit host login and user settings (CLAUDE.md, skills and hooks). Respect the MCP switch and disable channel plugins.
 * Prioritize app approvals. The pre-compaction path starts fresh and waits for process exit even on success.
 */
export async function runClaudeCli(input: EngineInput, binary: string, env: NodeJS.ProcessEnv): Promise<EngineResult> {
  if (input.signal.aborted) throw notSentError();
  if ((!input.prompt.trim() && !input.attachments?.length) || !input.model.trim()) throw new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.');
  const { result, connection } = await runOnSpec(buildSpec(input, binary, env), '', input);
  await connection.close();
  return result;
}

/**
 * Prepare and fingerprint the launch specification once. Ignore prompt, handoff, attachments, request ID and callbacks.
 * Include executable path, mtime and size, launch arguments (placeholder endpoint and token, excluding --resume value and --fork-session), merged environment and working directory.
 * Also include approval policy, mode, effort, model, actual app tool definitions and relay data fields. Use startup values only.
 */
export async function prepareClaudeLaunch(input: EngineInput, binary: string, env: NodeJS.ProcessEnv): Promise<EngineLaunch> {
  if (!input.model.trim()) throw new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.');
  const spec = buildSpec(input, binary, env);
  let file: { mtimeMs: number; size: number } | undefined;
  try { const info = await stat(binary); file = { mtimeMs: info.mtimeMs, size: info.size }; } catch { /* Leave unavailable file metadata unset. */ }
  const fingerprint = fingerprintOf({
    engine: 'claude', binary, file, cwd: spec.cwd, env: spec.env,
    args: [...fingerprintArgs(spec.args), ...mcpConfigArgs(spec)],
    approval: input.approval, effort: input.effort, model: input.model,
    tools: spec.tools?.map(tool => ({ name: tool.name, description: tool.description, inputSchema: plain(tool.inputSchema), annotations: plain(tool.annotations), deferLoading: tool.deferLoading })),
    relays: spec.relays?.map(relay => Object.fromEntries(Object.entries(relay).filter(([, value]) => typeof value !== 'function'))),
  });
  // Check hooks only for reusable runs. Read the account configuration directory from the merged environment.
  const parkable = !input.ephemeral && input.forkThread !== true
    && !(await claudeHasSessionEndHook(spec.env.CLAUDE_CONFIG_DIR?.trim() || undefined, input.projectPath));
  return { fingerprint, parkable, run: (requestInput, reuse) => runOnSpec(spec, fingerprint, requestInput, reuse) };
}

/** Rebuild these values for each request regardless of connection reuse. */
interface ClaudeRequestSetup {
  tools: AppTool[] | undefined;
  relaySlugs: ReadonlySet<string>;
  images: RecordValue[];
  /** Request on an already initialized connection. */
  reused: boolean;
}

/**
 * Send one request and await its result. Resolve on success without waiting for process close or closing input.
 * On failure, stop or uncertain outcome, close first and reject after exit using the usual exit code and stderr checks.
 */
function startRequest(connection: ClaudeConnection, input: EngineInput, setup: ClaudeRequestSetup): Promise<EngineResult> {
  const { tools, relaySlugs, images } = setup;
  return new Promise<EngineResult>((resolve, reject) => {
    const approvals = new Map<string, AbortController>();
    const seenApprovals = new Set<string>();
    // Show calls the user declined or stopped as declined in activity.
    const declined = new Set<string>();
    // Sent user messages (initial and injected) and those the result reports as processed.
    const sent = new Set<string>([input.requestId]);
    const covered = new Set<string>();
    /** Messages Claude started reading. The next result answers all of them, even those beyond its 64 listed IDs. */
    const taken = new Set<string>();
    /** This version reports queued, started, completed and cancelled for each message. */
    let tracked = false;
    const steeredNotified = new Set<string>();
    const messages = new Map<string, { blocks: string[]; kinds: string[]; streamed: boolean }>();
    const order: string[] = [];
    // Prepend answers from earlier results caused by steering so later results cannot overwrite them. sinceAnswer counts messages since the last result.
    // answered joins prior answers. Compute answeredBytes once when finalizing each answer to avoid repeated joins and measurements per fragment.
    let answered = '';
    let answeredBytes = 0;
    let sinceAnswer = 0;
    // With prior answers, treat text in tool messages as narration. Exclude it from the answer tail because the UI compares narration against the entire answer.
    const toolMessages = new Set<string>();
    const models = new Set<string>();
    const totals = { input: 0, cached: 0, cacheWrite: 0, output: 0, seen: false };
    let current: string | undefined;
    // Use the last main-flow model call's usage and model to determine context size after completion.
    let lastCall: { model?: string; usage?: RecordValue } = {};
    const contextWindows = new Map<string, number>();
    // For forks the input ID identifies the source. Start without a run ID and accept the first reported ID, which may match the source if no fork occurred.
    // Reused connections inherit the ID established by the previous turn.
    let sessionId = connection.threadId;
    let dispatched = false;
    let started = false;
    // Track the last main-chain assistant or tool result ID (no parent_tool_use_id) and whether rewind was acknowledged after send cancellation.
    let lastChainId: string | undefined;
    let rewoundNotified = false;
    let rulesAsked = false;
    let memoryAnnounced = false;
    let announced = false;
    let terminal = false;
    let released = false;
    let stopping = false;
    let interruptSent = false;
    let limited = false;
    let lastErrorKind: string | undefined;
    let results = 0;
    let identified = false;
    /** Ends the request with the last result once nothing sent is outstanding. Set while later messages still wait for theirs. */
    let settle: (() => void) | undefined;
    let finalReply = '';
    let cost: number | undefined;
    let usageTotal: Usage | undefined;
    let outcome: EngineResult | undefined;
    let failure: Error | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    const toolChains = new Set<Promise<void>>();
    const appToolUses = new Set<string>();
    let toolResultSeen: (() => void) | undefined;
    // Clean up only this request's pending controls, leaving connection initialization intact.
    const controlIds = new Set<string>();
    // Activity conversion is display-only and must never interrupt execution.
    const activity = createClaudeActivity(event => event.kind === 'web' ? input.onWeb?.(event) : input.onEvent(event),
      path => track(() => input.onEvent({ kind: 'files', paths: [path] })));
    function track(apply: () => void): void { try { apply(); } catch { /* Skip only the display entry. */ } }

    // The connection discards late tool replies and writes by request generation.
    const generation = connection.begin({ line: handleLine, fatal: fail, closed: onProcessClosed });

    function write(value: unknown): void { connection.send(generation, value); }

    function expireApprovals(): void {
      for (const controller of approvals.values()) controller.abort();
      approvals.clear();
    }

    /** Release only this request's resources and keep connection input open. */
    function releaseRequest(): void {
      if (released) return;
      released = true;
      input.signal.removeEventListener('abort', onAbort);
      activity.close();
      expireApprovals();
      if (stopTimer) clearTimeout(stopTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      toolResultSeen = undefined;
      connection.cancelControls(controlIds, new Error(/* i18n-keep: internal error hidden from users */ 'Claude 실행이 종료됐어.'));
      connection.detachDoor();
      connection.end(generation);
    }

    function finish(result?: EngineResult, error?: Error): void {
      if (terminal || connection.isClosed()) return;
      terminal = true;
      outcome = result;
      failure = error;
      // Preserve files modified by tools on completion, failure and cancellation.
      if (dispatched) track(() => { const summary = activity.changes(); if (summary.changes.length) input.onEvent({ kind: 'changes', ...summary }); });
      releaseRequest();
      if (result) {
        // Resolve success immediately and retain the connection for reuse unless a stop was sent.
        connection.threadId = result.threadId ?? connection.threadId;
        if (stopping) void connection.shutdown(EXIT_GRACE);
        resolve(result);
        return;
      }
      // On failure, stop or uncertain outcome, await connection close before rejecting.
      const reason = error ?? new Error(/* i18n-keep: internal error hidden from users */ 'Claude 실행이 실패했어.');
      failure = reason;
      void connection.shutdown(1000).then(() => reject(reason));
    }

    function fail(error: unknown): void {
      if (terminal || connection.isClosed()) return;
      const reason = errorOf(error);
      const { reason: reasonKo, reasonEn } = wireReason(reason);
      finish(undefined, dispatched ? Object.assign(new ExecutionUnknownError(`Claude 실행의 종료 여부를 확인하지 못했어. ${reason.message}`), { i18n: wire('wireEngine.claude.endUnknown', { reason: reasonKo, ...{ reasonEn } }) }) : reason);
    }

    /** If the process exits before an outcome is known, inspect its exit code and stderr. */
    function onProcessClosed(code: number | null, signal: NodeJS.Signals | null, stderr: string): void {
      if (terminal) return;
      terminal = true;
      releaseRequest();
      const tail = stderr.trim().split('\n').slice(-5).join('\n');
      const detail = `Claude가 완료 확인 전에 종료됐어 (${signal ?? code}).${tail ? `\n${tail}` : ''}`;
      // Claude exits with this message before initialization when a saved conversation is missing.
      // The request has yet to be sent, so retrying in a new conversation is safe.
      if (!dispatched && input.threadId && /No conversation found with session ID/.test(stderr)) {
        reject(new ThreadLostError(/* i18n-keep: log text, UI uses a wire key */ `이어 쓰려던 Claude 대화를 찾지 못했어. ${tail}`, wire('wireEngine.claude.threadLost', { tail })));
        return;
      }
      // A missing rewind message (e.g. an ID from another conversation) also requires full handoff recovery even after sending to avoid continuing with mismatched context.
      if (input.rewind && /No message found with message\.uuid/.test(stderr)) {
        reject(new ThreadLostError(/* i18n-keep: log text, UI uses a wire key */ `이어 쓰려던 Claude 대화를 찾지 못했어. ${tail}`, wire('wireEngine.claude.threadLost', { tail })));
        return;
      }
      const detailI18n = wire('wireEngine.claude.exitedUnconfirmed', { exit: String(signal ?? code), tail: tail ? `\n${tail}` : '' });
      reject(dispatched ? Object.assign(new ExecutionUnknownError(detail), { i18n: detailI18n }) : new WireError(detailI18n, detail));
    }

    /** Return the control response body on success and throw on denial. */
    function control(request: RecordValue): Promise<RecordValue> {
      return connection.control(request, undefined, controlIds);
    }

    function answer(requestId: string, response: PermissionResponse): void {
      write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    }

    function sendInterrupt(): void {
      if (interruptSent || terminal || connection.isClosed()) return;
      interruptSent = true;
      // cancel_queued also cancels instructions queued in Claude. Older versions ignore this field.
      void control({ subtype: 'interrupt', cancel_queued: true }).then(response => {
        const left = Array.isArray(response.still_queued) ? response.still_queued.length : 0;
        if (left > 0) track(() => activity.notice(`멈춘 뒤에도 Claude가 대기에 남긴 추가 지시 ${left}개가 있어.`, wire('wireWork.activity.queuedLeft', { count: left })));
      }).catch(() => { /* Let the result or timeout determine the outcome. */ });
    }

    function onAbort(): void {
      if (terminal || connection.isClosed() || stopping) return;
      stopping = true;
      expireApprovals();
      if (!dispatched) { finish(undefined, notSentError()); return; }
      stopTimer = setTimeout(() => fail(new WireError(wire('wireEngine.claude.stopUnconfirmed'), '중단 요청 뒤 실제 종료를 확인하지 못했어.')), STOP_TIMEOUT);
      // Interrupt only after writing replies and receiving every app tool result so specific messages such as budget denials survive. Ignore unrelated results.
      if (!toolChains.size) { sendInterrupt(); return; }
      interruptTimer = setTimeout(() => { toolResultSeen = undefined; sendInterrupt(); }, TOOL_REPLY_WAIT);
      // Keep pending app tool IDs. The 2-second cap handles missing results.
      // Send immediately if all results are recorded. Otherwise results arrive in a later macrotask after the chain settles, so registering here is safe.
      void Promise.allSettled([...toolChains])
        .then(() => {
          if (interruptSent || terminal || connection.isClosed()) return;
          if (!appToolUses.size) { clearTimeout(interruptTimer); sendInterrupt(); return; }
          return new Promise<void>(seen => { toolResultSeen = seen; })
            .then(() => { clearTimeout(interruptTimer); sendInterrupt(); });
        });
    }

    /** For changes the app cannot show on a card. Full access needs no card. Otherwise deny only this call and continue the run. */
    function refuse(requestId: string, toolInput: RecordValue, itemId: string | undefined, reason: string, i18n: WireText): void {
      if ((input.approvalNow?.() ?? input.approval) === 'full') { answer(requestId, { behavior: 'allow', updatedInput: toolInput }); return; }
      answer(requestId, { behavior: 'deny', message: wireLocal(i18n, reason, input.instructionLanguage === 'ko' ? 'ko' : 'en') });
      if (itemId) declined.add(itemId);
    }

    /**
     * The connection handles initialization, tool lists and notifications for the built-in MCP server.
     * Only tools/call during active requests reaches this handler. Pass app tool text unchanged to the model.
     * Dispatch by name in this request's appTools. Generation checks discard replies arriving after completion.
     */
    function mcp(requestId: string, message: RecordValue | undefined): void {
      const reply = (response: RecordValue) => {
        if (!terminal && !connection.isClosed()) write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { mcp_response: response } } });
      };
      const rpcId = message?.id;
      if (!message || rpcId === undefined || rpcId === null) return;
      const params = object(message.params);
      const tool = tools?.find(item => item.name === text(params?.name));
      const content = (value: string, isError?: boolean, images?: Array<{ data: string; mimeType: string }>) => ({
        content: [{ type: 'text', text: value }, ...(images ?? []).map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType }))], ...(isError ? { isError: true } : {}) });
      if (!tool) { reply({ jsonrpc: '2.0', id: rpcId, result: content(engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).unknownTool, true) }); return; }
      // Skip calls arriving during shutdown while earlier tool replies are pending.
      if (stopping) { reply({ jsonrpc: '2.0', id: rpcId, result: content(engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).stopped, true) }); return; }
      // Cancel individual calls by ID on control_cancel_request and cancel all when the request ends or stops.
      // Control and approval IDs are disjoint so they can share a table.
      const controller = new AbortController();
      approvals.set(requestId, controller);
      const release = () => { if (approvals.get(requestId) === controller) approvals.delete(requestId); };
      const chain: Promise<void> = Promise.resolve().then(() => tool.call(object(params?.arguments) ?? {}, controller.signal))
        .then(result => { release(); track(() => reply({ jsonrpc: '2.0', id: rpcId, result: result.mcpResult ?? content(result.text, result.isError, result.images) })); },
          error => { release(); track(() => reply({ jsonrpc: '2.0', id: rpcId, result: content(errorOf(error).message, true) })); })
        .finally(() => { toolChains.delete(chain); });
      toolChains.add(chain);
    }

    /** Restrict WebSearch allowed_domains to the site scope and allow WebFetch only for in-scope hosts. */
    function webScope(requestId: string, tool: string, toolInput: RecordValue, itemId: string | undefined, sites: readonly string[]): void {
      const verdict = claudeWebScopeVerdict(tool, toolInput, sites, input.instructionLanguage);
      answer(requestId, verdict);
      if (verdict.behavior === 'deny' && itemId) declined.add(itemId);
    }

    function approval(requestId: string, request: RecordValue): void {
      if (seenApprovals.has(requestId)) throw new WireError(wire('wireEngine.claude.duplicateApproval'), '같은 Claude 승인 요청이 다시 도착했어.');
      seenApprovals.add(requestId);
      const tool = text(request.tool_name) ?? '';
      const toolInput = object(request.input) ?? {};
      const useId = text(request.tool_use_id);
      const itemId = useId && useId.length <= 200 ? useId : undefined;
      if (stopping || !dispatched) { answer(requestId, { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).stopped, interrupt: true }); return; }
      // Built-in app tools have consent from enablement and workers are read-only. Skip further prompts.
      // Registry relays enforce policy and approval themselves. Allow this attempt's relay tools directly.
      const relayMatch = /^mcp__lair_([a-z0-9_]+?)__/.exec(tool);
      if (relayMatch && relaySlugs.has(relayMatch[1])) { answer(requestId, { behavior: 'allow', updatedInput: toolInput }); return; }
      if (tools && tool.startsWith(`mcp__${APP_SERVER}__`)) {
        answer(requestId, { behavior: 'allow', updatedInput: toolInput }); return; }
      if (tool === 'AskUserQuestion') { question(requestId, toolInput, itemId); return; }
      // The app checks scoped web access without prompting. Unscoped web tools bypass the ask list.
      const sites = !input.web?.off ? input.web?.sites : undefined;
      if (sites?.length && WEB_TOOLS.has(tool)) { webScope(requestId, tool, toolInput, itemId, sites); return; }
      let description: Omit<EngineApproval, 'signal'>;
      if (COMMAND_TOOLS.has(tool)) {
        const command = text(toolInput.command);
        if (!command?.trim() || command.length > 65536) { refuse(requestId, toolInput, itemId, '명령 내용을 확인할 수 없어 거절했어.', wire('wireEngine.claude.refuse.commandUnverified')); return; }
        const reason = text(toolInput.description) ?? text(request.description);
        // Offer persistent approval only for complete, short shell commands.
        // Exclude subagent commands identified by agent_id. Only main conversation commands qualify.
        const subAgent = typeof request.agent_id === 'string' && request.agent_id.length > 0;
        const repeat = !subAgent && typeof toolInput.command === 'string' && repeatableCommand(command, toolInput.command);
        description = { kind: 'command', itemId, command, cwd: input.projectPath, ...(reason ? { reason: reason.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') } : {}),
          ...(repeat ? { repeat: { tool: tool === 'PowerShell' ? 'powershell' as const : 'bash' as const } } : {}) };
      } else if (FILE_TOOLS.has(tool)) {
        const path = fileOf(toolInput);
        const details = proposedChange(tool, toolInput);
        if (!path) { refuse(requestId, toolInput, itemId, '바꿀 파일 경로를 확인할 수 없어 거절했어.', wire('wireEngine.claude.refuse.pathUnverified')); return; }
        if (details.length > 500 * 1024) { refuse(requestId, toolInput, itemId, '파일 변경 내용이 너무 커서 승인 창에 다 보일 수 없어 거절했어.', wire('wireEngine.claude.refuse.changeTooLarge')); return; }
        const outside = isAbsolute(path) && !within(input.projectPath, path);
        // Read write targets only from designated original input fields. Missing fields mean unknown targets.
        // Accept a single file_path for Write, Edit and MultiEdit only with known fields. Extra fields may specify other targets.
        const known = KNOWN_FILE_INPUT[tool];
        const unknownField = known ? Object.keys(toolInput).some(key => !known.has(key)) : false;
        const written = unknownField ? undefined : text(tool === 'NotebookEdit' ? toolInput.notebook_path : toolInput.file_path);
        const detailsI18n = proposedChangeParts(tool, toolInput);
        description = { kind: 'file-change', itemId, cwd: input.projectPath, details, ...(detailsI18n.length ? { detailsI18n } : {}), ...(outside ? { reason: /* i18n-keep: legacy text, UI uses reasonI18n */ '작업 폴더 밖의 파일이야.', reasonI18n: wire('wireExtra.approval.outsideFile') } : {}),
          ...(written ? { targets: { tool, paths: [written] } } : {}) };
      } else {
        // For other tools requiring approval via user settings, including MCP, display the tool name and raw input as the command.
        let shown = `${text(request.display_name) ?? tool} ${JSON.stringify(toolInput)}`;
        if (shown.length > 60_000) shown = `${shown.slice(0, 60_000).replace(/[\uD800-\uDBFF]$/, '')}…`;
        description = { kind: 'command', itemId, command: shown, cwd: input.projectPath, reason: /* i18n-keep: legacy text, UI uses reasonI18n */ `명령이 아닌 Claude 도구 호출이야(${tool}).`, reasonI18n: wire('wireExtra.approval.claudeTool', { name: tool }) };
      }
      const controller = new AbortController();
      approvals.set(requestId, controller);
      // Approvals expire only on run completion or Claude cancellation. Set no arbitrary timeout.
      void Promise.resolve().then(() => controller.signal.aborted ? 'cancel' as const
        : input.onApproval({ ...description, signal: controller.signal }))
        .then(decision => {
          if (terminal || connection.isClosed() || approvals.get(requestId) !== controller) return;
          if (controller.signal.aborted) decision = 'cancel';
          if (decision === 'accept') answer(requestId, { behavior: 'allow', updatedInput: toolInput });
          else if (decision === 'decline') answer(requestId, { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).userDeclined });
          else answer(requestId, { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).stopped, interrupt: true });
          if (decision !== 'accept' && itemId) declined.add(itemId);
          approvals.delete(requestId);
          controller.abort();
        }).catch(error => { if (!terminal) fail(error); });
    }

    /**
     * Return original questions and answers keyed by full question text in the allow response per protocol.
     * Ask Claude to retry malformed questions without showing them to the user.
     */
    function question(requestId: string, toolInput: RecordValue, itemId: string | undefined): void {
      const questions = questionsOf(toolInput.questions);
      if (!questions || !input.onQuestion) {
        answer(requestId, { behavior: 'deny', message: questions ? engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).questionUnavailable
          : engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).questionShape });
        return;
      }
      const controller = new AbortController();
      approvals.set(requestId, controller);
      void Promise.resolve().then(() => controller.signal.aborted ? 'cancel' as const
        : input.onQuestion!({ itemId, questions, signal: controller.signal }))
        .then(result => {
          if (terminal || connection.isClosed() || approvals.get(requestId) !== controller) return;
          if (controller.signal.aborted) result = 'cancel';
          if (typeof result === 'object') answer(requestId, { behavior: 'allow', updatedInput: { ...toolInput, answers: result.answers } });
          else if (result === 'decline') answer(requestId, { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).questionDeclined });
          else answer(requestId, { behavior: 'deny', message: engineText(ENGINE_TEXT.claudeDenials, input.instructionLanguage).stopped, interrupt: true });
          if (typeof result !== 'object' && itemId) declined.add(itemId);
          approvals.delete(requestId);
          controller.abort();
        }).catch(error => { if (!terminal) fail(error); });
    }

    /** Inject instructions into an active run. A successful write means acceptance and an echo confirms delivery. */
    async function steer(request: SteerRequest): Promise<SteerOutcome> {
      // Reject stale generations before sending because the next request may reuse the connection.
      const ended = () => terminal || !connection.isCurrent(generation) || stopping || !started || !connection.isWritable();
      if (ended()) return { kind: 'rejected', reason: 'Claude 실행이 이미 끝나 가고 있어.', sent: false };
      const attachments = request.attachments ?? [];
      if ((!request.text.trim() && !attachments.length) || Buffer.byteLength(request.text) > MAX_LINE / 2 || !SESSION_ID.test(request.id)) {
        return { kind: 'rejected', reason: '추가 지시 내용을 확인해 줘.', sent: false };
      }
      // Read images synchronously and write immediately so completion cannot intervene.
      const images = attachments.length ? readImageBlocks(attachments) : [];
      if (!tracked && sent.size >= MAX_UNTRACKED_MESSAGES) return { kind: 'rejected', reason: '이 답변에는 더 끼워 넣을 수 없어. 다음 차례로 보낼게.', sent: false };
      const text = attachments.length
        ? `${request.text.trim() ? request.text : engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt}${attachmentNotice(attachments, input.instructionLanguage)}`
        : request.text;
      const message = { type: 'user', message: { role: 'user', content: [{ type: 'text', text }, ...images] }, parent_tool_use_id: null,
        // now interrupts the active request. next injects into the same turn after the tool batch.
        session_id: sessionId ?? '', priority: 'next', uuid: request.id };
      if (Buffer.byteLength(JSON.stringify(message)) > MAX_LINE) return { kind: 'rejected', reason: '첨부가 너무 커서 끼워 넣을 수 없어.', sent: false };
      write(message);
      sent.add(request.id);
      return { kind: 'accepted' };
    }

    function markStarted(): void {
      if (started || !dispatched) return;
      started = true;
      if (stopping) sendInterrupt();
      else input.onSteerReady?.(steer);
    }

    function bindSession(value: unknown): void {
      if (typeof value !== 'string' || !SESSION_ID.test(value) || (sessionId && sessionId !== value)) {
        throw new WireError(wire('wireEngine.claude.threadMismatch'), '요청한 Claude 대화와 응답의 대화가 달라.');
      }
      sessionId = value;
      if (!announced) { announced = true; input.onEvent({ kind: 'thread', threadId: value }); }
    }

    function messageText(id: string): string {
      const entry = messages.get(id);
      return entry ? entry.blocks.filter(Boolean).join('\n\n') : '';
    }

    /** Append the current answer to earlier results. Measure only the current answer when there are no earlier results. */
    function withAnswered(last: string): string {
      // Check finalized bytes even for prior answers alone. This runs immediately after finalization and raises the same limit error as complete().
      const bytes = !answered ? Buffer.byteLength(last) : last ? answeredBytes + 2 + Buffer.byteLength(last) : answeredBytes;
      if (bytes > MAX_REPLY) throw new WireError(wire('wireEngine.claude.replyOverLimit'), 'Claude 답변이 처리 한도를 넘었어.');
      return !answered ? last : last ? `${answered}\n\n${last}` : answered;
    }

    /** Until the final answer arrives, append the latest text since the last result to earlier answers. Preserve pre-tool narration in activity too. */
    function currentReply(): string {
      const latest = latestMessage();
      return withAnswered(!latest || (answered && toolMessages.has(latest.id)) ? '' : latest.text);
    }

    /** Most recent message containing text since the last result. */
    function latestMessage(): { id: string; text: string } | undefined {
      for (let index = order.length - 1; index >= Math.max(0, order.length - sinceAnswer); index--) {
        const text = messageText(order[index]);
        if (text) return { id: order[index], text };
      }
      return undefined;
    }

    function latestText(): string {
      return latestMessage()?.text ?? '';
    }

    /** With prior answers, remove narration as soon as a tool starts so it cannot linger in the answer tail until more text arrives. */
    function markTool(id: string): void {
      toolMessages.add(id);
      if (answered) input.onEvent({ kind: 'reply', text: currentReply() });
    }

    function remember(id: string, streamed: boolean): { blocks: string[]; kinds: string[]; streamed: boolean } {
      let entry = messages.get(id);
      if (!entry) {
        entry = { blocks: [], kinds: [], streamed };
        messages.set(id, entry);
        order.push(id);
        sinceAnswer++;
        // Ignore stale message text when displaying answers.
        if (order.length > 200) { const old = order.shift()!; messages.delete(old); toolMessages.delete(old); }
      }
      return entry;
    }

    function streamEvent(event: RecordValue): void {
      // Messages preceding processing belong to other turns such as queued notifications.
      if (!started) return;
      const type = text(event.type);
      if (type === 'message_start') {
        const id = text(object(event.message)?.id);
        if (id && id.length <= 200) { current = id; remember(id, true); }
        lastCall = { model: text(object(event.message)?.model), usage: object(object(event.message)?.usage) };
        // Collect models actually invoked by this request. Per-model result usage spans the resumed conversation.
        if (lastCall.model && lastCall.model.length <= 200 && models.size < 20) models.add(lastCall.model);
        return;
      }
      // End-of-message usage gives final input and output for this call.
      if (type === 'message_delta') { const usage = object(event.usage); if (usage) lastCall = { ...lastCall, usage }; return; }
      if (!current) return;
      const entry = messages.get(current);
      const index = typeof event.index === 'number' && Number.isSafeInteger(event.index) && event.index >= 0 && event.index < 1000 ? event.index : -1;
      if (!entry) return;
      if (type === 'content_block_start' && index >= 0) {
        const kind = text(object(event.content_block)?.type) ?? '';
        entry.kinds[index] = kind;
        if (kind === 'text') entry.blocks[index] = '';
        // Record narration and create the activity entry at tool start so preceding text collapses immediately.
        if (kind === 'tool_use') {
          const block = object(event.content_block);
          const messageId = current;
          markTool(messageId);
          const lead = messageText(messageId);
          if (block) {
            if (lead) track(() => activity.note(`note:${messageId}`, lead));
            track(() => activity.toolStart(block, `note:${messageId}`));
          }
        }
        if (kind === 'thinking' || kind === 'redacted_thinking') track(() => activity.thinking(`think:${current}:${index}`, false));
        return;
      }
      if (type === 'content_block_delta' && index >= 0) {
        const delta = object(event.delta);
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          entry.blocks[index] = (entry.blocks[index] ?? '') + delta.text;
          input.onEvent({ kind: 'reply', text: currentReply() });
        }
        return;
      }
      if (type === 'content_block_stop' && index >= 0) {
        if (entry.kinds[index] === 'thinking' || entry.kinds[index] === 'redacted_thinking') track(() => activity.thinking(`think:${current}:${index}`, true));
      }
    }

    /** Record and report the outer ID of each main-chain message as the latest turn rewind point. */
    function markChain(message: RecordValue): void {
      const uuid = text(message.uuid);
      if (!uuid) return;
      lastChainId = uuid;
      input.onEvent({ kind: 'engine-mark', id: uuid });
    }

    function assistant(message: RecordValue): void {
      const body = object(message.message);
      const id = text(body?.id);
      if (!body || !id || id.length > 200 || !started) return;
      if (typeof message.error === 'string') lastErrorKind = message.error;
      markChain(message);
      const entry = remember(id, false);
      for (const block of Array.isArray(body.content) ? body.content : []) {
        const value = object(block);
        if (!value) continue;
        // Use full message text only if partial messages have not already supplied it.
        // Skip synthetic error and limit messages carrying error because result reports the failure later.
        if (value.type === 'text' && typeof value.text === 'string' && !entry.streamed && typeof message.error !== 'string') {
          entry.blocks.push(value.text);
          input.onEvent({ kind: 'reply', text: currentReply() });
        }
        if (value.type === 'tool_use') {
          markTool(id);
          if (typeof value.id === 'string' && typeof value.name === 'string' && value.name.startsWith(`mcp__${APP_SERVER}__`)) appToolUses.add(value.id);
          // Also record pre-tool narration as an activity row.
          const note = messageText(id);
          if (note) track(() => activity.note(`note:${id}`, note));
          // Group tools in the same message under a shared narration ID.
          track(() => activity.toolUse(value, `note:${id}`));
        }
      }
    }

    /** Claude read an injected message. Echoes and started states both report it, in either order. */
    function take(id: string): void {
      taken.add(id);
      if (id === input.requestId || steeredNotified.has(id)) return;
      steeredNotified.add(id);
      input.onEvent({ kind: 'steered', id, ...(lastChainId ? { messageId: lastChainId } : {}) });
    }

    function user(message: RecordValue): void {
      const uuid = text(message.uuid);
      if (message.isReplay === true) {
        if (uuid === input.requestId) {
          markStarted();
          // An echo of our prompt confirms startup with --resume-session-at applied.
          if (input.rewind && !rewoundNotified) { rewoundNotified = true; input.onEvent({ kind: 'rewound' }); }
        } else if (uuid && sent.has(uuid)) take(uuid);
        return;
      }
      const content = Array.isArray(object(message.message)?.content) ? object(message.message)!.content as unknown[] : [];
      if (!started) return;
      const blocks = content.map(object).filter((block): block is RecordValue => block?.type === 'tool_result');
      if (blocks.length && message.parent_tool_use_id == null) markChain(message);
      const detail = blocks.length === 1 ? object(message.tool_use_result) : undefined;
      for (const block of blocks) {
        const id = text(block.tool_use_id);
        if (id) appToolUses.delete(id);
        track(() => activity.toolResult(block, detail, Boolean(id && declined.has(id))));
      }
      if (toolResultSeen && !appToolUses.size) { const release = toolResultSeen; toolResultSeen = undefined; release(); }
    }

    /**
     * Query loaded rules once after the initialization event confirms processing has started. Earlier queries delay prompt handling.
     * Full mode makes about 30 token-count API calls and can stall multiple sessions for tens of seconds.
     * Use summary mode without API or model calls. If the request finishes first, discard the response and leave rules unknown.
     */
    function askRules(): void {
      if (rulesAsked || terminal) return;
      rulesAsked = true;
      void control({ subtype: 'get_context_usage', detail: 'summary' }).then(body => {
        const rules = readContextUsage(body);
        if (rules && !terminal) track(() => input.onEvent({ kind: 'rules', ...rules }));
      }).catch(() => { /* Treat as unreported. */ });
    }

    /** Announce compaction once until compact_boundary even if the CLI repeats compacting. */
    let compactingShown = false;
    function system(message: RecordValue): void {
      const subtype = text(message.subtype);
      if (subtype === 'init') {
        bindSession(message.session_id);
        // Use the automatic memory directory reported at startup without guessing naming conventions.
        const memory = object(message.memory_paths)?.auto;
        if (!memoryAnnounced && typeof memory === 'string' && isAbsolute(memory) && memory.length <= 4096) { memoryAnnounced = true; track(() => input.onEvent({ kind: 'memory-dir', path: memory })); }
        askRules();
        return;
      }
      if (subtype === 'status' && message.status === 'compacting') { if (compactingShown) return; compactingShown = true; track(() => activity.notice('대화 context를 압축하고 있어.', wire('wireWork.activity.compacting'))); track(() => input.onEvent({ kind: 'compacted' })); return; }
      if (subtype === 'compact_boundary') { compactingShown = false; track(() => activity.notice('대화 context를 압축했어.', wire('wireWork.activity.compacted'))); const meta = object(message.compact_metadata); const done = meta?.trigger === 'manual' ? undefined : typeof meta?.pre_tokens === 'number' ? { preTokens: meta.pre_tokens } : {}; track(() => input.onEvent({ kind: 'compacted', ...(done ? { done } : {}) })); return; }
      if (subtype === 'api_retry') {
        const reason = text(message.error) ?? (message.error_status ? String(message.error_status) : '');
        const shown = reason.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') ?? '';
        track(() => activity.notice(`Claude가 다시 시도하고 있어.${reason ? ` ${reason}` : ''}`, shown ? wire('wireWork.activity.retryingReason', { engine: 'Claude', reason: shown }) : wire('wireWork.activity.retrying', { engine: 'Claude' })));
      }
    }

    /** Track queued, started, completed and cancelled messages. After a stop, treat missing results as interruptions. Emit steer cancellations before finishing or events are lost. Queued steer cancellation ends only that steer. Await the original result or lifecycle if still outstanding to preserve other cancellations, otherwise finish. onAbort bounds the wait with STOP_TIMEOUT. */
    function lifecycle(message: RecordValue): void {
      const id = text(message.command_uuid);
      const state = text(message.state);
      if (!id || !state || !sent.has(id)) return;
      tracked = true;
      if (id === input.requestId && state === 'started') markStarted();
      if (state === 'started') take(id);
      const steerCancelled = state === 'cancelled' && id !== input.requestId && !steeredNotified.has(id);
      if (steerCancelled) input.onEvent({ kind: 'steer-cancelled', id });
      if (stopping && state !== 'queued' && state !== 'started' && !covered.has(id) && !(steerCancelled && !covered.has(input.requestId))) finish(undefined, abortError());
      // No result will answer a cancelled message, so stop waiting for one.
      if (!steerCancelled) return;
      covered.add(id);
      if (!stopping && allCovered()) settle?.();
    }

    function rateLimit(message: RecordValue): void {
      const info = object(message.rate_limit_info);
      const status = text(info?.status);
      if (status !== 'allowed' && status !== 'allowed_warning' && status !== 'rejected') return;
      if (status === 'rejected') limited = true;
      const seconds = typeof info?.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0 && info.resetsAt < 1e11 ? info.resetsAt : undefined;
      // Update only reported window utilization values (0–1). Model-specific weekly windows may be absent.
      const windows = claudeEventWindows(info?.unifiedWindows);
      track(() => input.onEvent({ kind: 'limit', status, ...(seconds ? { resetsAt: new Date(seconds * 1000).toISOString() } : {}),
        ...(windows.length ? { windows } : {}) }));
    }

    function result(message: RecordValue): void {
      // Include all tokens used by this process, including turns handling notifications left by prior requests.
      const usage = object(message.usage);
      if (usage) {
        totals.seen = true;
        totals.input += count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens);
        totals.cached += count(usage.cache_read_input_tokens);
        totals.cacheWrite += count(usage.cache_creation_input_tokens);
        totals.output += count(usage.output_tokens);
      }
      // Read context windows from per-model usage. Identify actual models at call start for this request.
      // Token counts cover the entire --resume conversation including subagents. Sum across models for usageTotal.
      const modelUsage = object(message.modelUsage);
      const sum = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
      for (const [name, entry] of Object.entries(modelUsage ?? {})) {
        const fields = object(entry);
        const window = fields?.contextWindow;
        if (typeof window === 'number' && Number.isSafeInteger(window) && window > 0) contextWindows.set(name, window);
        sum.input += count(fields?.inputTokens);
        sum.output += count(fields?.outputTokens);
        sum.cacheRead += count(fields?.cacheReadInputTokens);
        sum.cacheCreation += count(fields?.cacheCreationInputTokens);
      }
      // Keep the largest (latest) cumulative value across results as for cost.
      if (modelUsage && Object.keys(modelUsage).length) {
        const total = sum.input + sum.cacheRead + sum.cacheCreation;
        if (!usageTotal || total >= usageTotal.inputTokens) usageTotal = { inputTokens: total, cachedInputTokens: sum.cacheRead, outputTokens: sum.output, cacheWriteTokens: sum.cacheCreation };
      }
      // Total cost covers the resumed conversation. Keep the largest (latest) cumulative value across results.
      if (typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) {
        cost = Math.max(cost ?? 0, message.total_cost_usd);
      }
      if (typeof message.session_id === 'string' && SESSION_ID.test(message.session_id)) bindSession(message.session_id);
      // Match results by user message ID to exclude turns Claude queued itself, such as background completion notices from earlier requests.
      // Without IDs count only results after processing starts.
      const ids = [...(Array.isArray(message.user_message_uuids) ? message.user_message_uuids : []), message.user_message_uuid]
        .filter((id): id is string => typeof id === 'string');
      const ours = ids.filter(id => sent.has(id));
      if (ids.length ? !ours.length : !started) return;
      if (ours.length) { identified = true; for (const id of [...ours, ...taken]) covered.add(id); }
      // Versions that neither echo nor report states confirm delivery only here.
      for (const id of ours) {
        if (id === input.requestId || steeredNotified.has(id)) continue;
        steeredNotified.add(id);
        input.onEvent({ kind: 'steered', id });
      }
      results += 1;
      finalReply = text(message.result) ?? '';
      const succeeded = message.subtype === 'success' && message.is_error !== true;
      if (stopping) {
        // After an interrupt, mark only fully finished results complete.
        if (succeeded && message.terminal_reason === 'completed') complete();
        else finish(undefined, abortError());
        return;
      }
      // Each injected instruction adds a result. Wait for acknowledgment of all sent messages.
      const failed = (): void => {
        const given = finalReply.trim() || (Array.isArray(message.errors) ? message.errors.filter(item => typeof item === 'string').join('\n') : '');
        const reason = given || 'Claude가 실행 실패를 확인했어.';
        finish(undefined, new EngineFailure(reason.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), failureKind(lastErrorKind, reason, limited), failureKind(lastErrorKind, reason, limited) === 'retry-later' ? failureCause(lastErrorKind, reason) : undefined,
          given ? undefined : wire('wireEngine.failure.claudeRunFailed')));
      };
      if (!allCovered()) {
        // Finalize the earlier answer so later results and messages cannot overwrite it.
        // Strip trailing suggestion and report blocks because the live UI hides everything after the first delimiter.
        const whole = (finalReply || latestText()).trim();
        const settled = splitReply(whole).body.trim();
        // If every message still outstanding is cancelled, no further result comes and this one ends the request.
        settle = succeeded ? () => { if (settled) finalReply = whole.startsWith(settled) ? whole.slice(settled.length).trim() : ''; complete(); } : failed;
        if (succeeded && settled) { answered = answered ? `${answered}\n\n${settled}` : settled; answeredBytes = Buffer.byteLength(answered); sinceAnswer = 0; input.onEvent({ kind: 'reply', text: currentReply() }); }
        return;
      }
      if (succeeded) { complete(); return; }
      failed();
    }

    /** Whether every message sent to Claude has its result. Versions that name no messages answer each with one result. */
    function allCovered(): boolean {
      return identified ? [...sent].every(id => covered.has(id)) : results >= sent.size;
    }

    /** Last call's context (input, cache writes, cache reads and output) and model window. Leave unset if any value is unknown. */
    function lastContext(): { tokens: number; max: number } | undefined {
      const usage = lastCall.usage;
      const window = lastCall.model ? contextWindows.get(lastCall.model) : contextWindows.size === 1 ? [...contextWindows.values()][0] : undefined;
      if (!usage || !window) return undefined;
      const tokens = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens) + count(usage.output_tokens);
      return tokens > 0 ? { tokens, max: window } : undefined;
    }

    function complete(): void {
      const reply = withAnswered(finalReply || latestText());
      const usage: Usage | null = totals.seen ? { inputTokens: totals.input, cachedInputTokens: totals.cached, outputTokens: totals.output, cacheWriteTokens: totals.cacheWrite } : null;
      const context = lastContext();
      finish({ reply, threadId: sessionId, usage, ...(models.size ? { models: [...models] } : {}),
        ...(cost !== undefined ? { costTotalUsd: Math.round(cost * 1e6) / 1e6 } : {}), ...(usageTotal ? { usageTotal } : {}), ...(context ? { context } : {}) });
    }

    /** One JSON line forwarded by the connection. It handles responses and some controls itself and drops lines after this request ends. */
    function handleLine(message: RecordValue): void {
      if (terminal) return;
      switch (message.type) {
        case 'control_request': {
          const id = text(message.request_id);
          const request = object(message.request);
          if (!id || !request) return;
          // Only approvals and app tool calls reach here. The connection handles other controls.
          if (request.subtype === 'can_use_tool') approval(id, request);
          else if (request.subtype === 'mcp_message') mcp(id, object(request.message));
          return;
        }
        case 'control_cancel_request': {
          const id = text(message.request_id);
          if (!id) return;
          approvals.get(id)?.abort();
          approvals.delete(id);
          return;
        }
        case 'system': system(message); return;
        case 'stream_event':
          if (message.parent_tool_use_id == null) { const event = object(message.event); if (event) streamEvent(event); }
          return;
        case 'assistant': if (message.parent_tool_use_id == null) assistant(message); return;
        case 'user': user(message); return;
        case 'rate_limit_event': rateLimit(message); return;
        case 'command_lifecycle': lifecycle(message); return;
        case 'result': result(message); return;
        default:
      }
    }

    input.signal.addEventListener('abort', onAbort, { once: true });
    if (input.signal.aborted) onAbort();

    void (async () => {
      if (terminal) return;
      // Initialization confirms Claude loaded settings, hooks and MCP and is ready for input. Reused connections already completed this.
      await connection.ready;
      if (terminal) return;
      if (input.signal.aborted) { onAbort(); return; }
      // Initial guidance for each approval policy.
      input.onEvent({ kind: 'progress', text: input.approval === 'full' ? 'Claude에 요청을 보내고 있어.'
        : input.approval === 'workspace' ? 'Claude에 요청을 보내고 있어. 작업 폴더 안 파일 수정은 바로 하고, 명령은 승인을 기다려.'
          : 'Claude에 요청을 보내고 있어. 파일 변경과 명령은 승인을 기다려.',
      i18n: wire(input.approval === 'full' ? 'wireWork.progress.sending' : input.approval === 'workspace' ? 'wireWork.progress.sending.claudeWorkspace' : 'wireWork.progress.sending.claudeAsk', { engine: 'Claude' }) });
      // If input closed, skip marking as sent and await exit diagnostics bounded by the grace timer.
      if (connection.inputLost) return;
      // Persist sent status first. Throw without sending if persistence fails or the run is stale.
      input.onDispatch?.();
      // Delivery may become uncertain just before write. Never resend the same input after a lost response.
      dispatched = true;
      const fileContext = attachmentNotice(input.attachments ?? [], input.instructionLanguage);
      try {
        // Prepend the handoff to the prompt.
        const text = `${input.context ? `${input.context}\n\n` : ''}${input.prompt || engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt}${fileContext}`;
        write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }, ...images] },
          parent_tool_use_id: null, session_id: sessionId ?? '', uuid: input.requestId });
        // A write discarded because input closed counts as unsent.
        if (connection.inputLost) dispatched = false;
      } catch (error) {
        // Rejection before writing (closed connection or exceeded limit) counts as unsent.
        dispatched = false;
        throw error;
      }
      // Reused connections may have emitted system init already. Replay the latest init for conversation ID, automatic memory directory and rule files.
      if (setup.reused && connection.initMessage) system(connection.initMessage);
    })().catch(fail);
  });
}
