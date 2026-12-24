import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { ENGINE_LABELS, type AcpEngineId, type Activity, type EngineInfo, type EngineModel, type FileChangeSummary, type Usage, type WorkerMode } from '../../shared/contracts';
import { ACTIVITY_LIMIT, EngineFailure, ExecutionUnknownError, ThreadLostError, WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, withPartial, type CodingEngine, type EngineInput, type EngineResult } from '../engine-contract';
import type { Boundary } from '../../shared/delegation-types';
import type { WorkerCapabilities } from '../../shared/worker-capabilities';
import { LOCATE_RUN_BUDGET_MS, locateAcp, locateForRun } from '../engine-locate';
import { engineShellPrefix, locateView, type EngineChoice } from '../engine-choice';
import { compareVersions } from '../engine-latest';
import { startAppMcpHttp, type AppMcpHttp } from '../app-mcp-http';
import { localModelInfo } from '../local-providers';
import { wire, wireKo, WireError } from '../../shared/i18n/wire';
import { getLocalProviderViews } from './local-state';
import { runCommand, type AcpAgentSpec, type AcpMode } from './agents';
import { engineText, ENGINE_TEXT } from '../../shared/engine-text';
import { acpImageBlocks, attachmentNotice, ENGINE_IMAGE_INPUT } from '../engine-images';
import { MORE_ENGINE_TEXT } from '../../shared/engine-text-more';
import { appRulesText, ensureRulesFile } from '../app-rules-delivery';
import { AcpRpc, RpcConnectionError, RpcError, abortError, object, type RpcObject } from './rpc';
import { runWorker } from './worker';
import { checkWritePath } from '../write-guard';
import { withinPath } from '../path-compare';
import { shellGuardFolder } from '../shell-delegation-guard';
import { shellDelegationMark } from '../shell-delegation-check';
import { appActionInputForDisplay, appToolActivityTitle } from '../app-action-descriptions';

export interface AcpSessionOptions { dataDir?: string; worker?: boolean; workerMode?: WorkerMode; /** Effective worker capabilities. Missing values grant neither shell nor web access. */ capabilities?: WorkerCapabilities; writeRoot?: string; onPid?(pid: number, startedAt: number): void; onSession?(id: string): void; rememberModels?(models: EngineModel[]): void; defaultModelSeen?: string; rememberDefaultModel?(model: string): void }
const text = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined;
/** Prepend the optional shell delegation help directory to the ACP child PATH so deleg-do stays in the app. Preserve prefix and PATH order afterward. */
function withShellGuardPath(env: NodeJS.ProcessEnv, prefix: string[]): void {
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const guard = shellGuardFolder();
  const rest = [...prefix, env[pathKey] ?? ''].join(delimiter).split(delimiter).filter(folder => folder !== guard);
  env[pathKey] = [...(guard ? [guard] : []), ...rest].join(delimiter);
}
/** Locate ACP at launch, retry briefly and throw the error from miss if still missing. */
function locateAcpForRun(id: AcpEngineId, signal: AbortSignal | undefined, budgetMs: number, miss: (choice: EngineChoice) => Error): Promise<string> {
  return locateForRun<string>(async () => {
    const choice = await locateAcp(id);
    if (choice.binary) return { ok: true, value: choice.binary };
    return { ok: false, retry: !choice.explicitUnusable, error: miss(choice) };
  }, signal, budgetMs, abortError);
}
const FILE_KINDS = ['edit', 'delete', 'move'];
const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'file', 'source', 'destination', 'from', 'to', 'old_path', 'new_path', 'oldPath', 'newPath'];
/** Collect all target paths from engine-specific locations, diff content and rawInput. An empty list means denial. */
export function requestPaths(call: RpcObject, earlier?: RpcObject): string[] {
  const found: string[] = [];
  const add = (v: unknown) => { if (typeof v === 'string' && v && !found.includes(v)) found.push(v); };
  for (const l of entries(call.locations)) add(l.path);
  for (const c of entries(call.content)) if (c.type === 'diff') add(c.path);
  const raw = object(call.rawInput);
  for (const key of PATH_KEYS) add(raw[key]);
  // For engines like Kiro that put metadata only in notifications, check the earlier notification with the same call ID. Deny if still empty.
  if (!found.length && earlier) return requestPaths({ locations: earlier.locations, content: earlier.content, rawInput: earlier.rawInput });
  return found;
}
/** Resolve relative paths and links against the working directory. Return undefined for missing paths or targets outside it. */
async function readableInside(root: string, cwd: string, target: string): Promise<string | undefined> {
  if (typeof target !== 'string' || !target || target.includes('\0')) return undefined;
  try {
    const realRoot = await realpath(root);
    const real = await realpath(resolve(await realpath(cwd), target));
    return withinPath(realRoot, real) ? real : undefined;
  } catch { return undefined; }
}
const SHELL_LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'pwsh', 'powershell', 'cmd']);
const SHELL_COMMAND_FLAGS = new Set(['-c', '-lc', '-ic', '-ilc', '-command', '/c', '/k']);
/** Flatten argv by extracting the script from shell -c variants or shell-quoting each argument to preserve boundaries. */
function commandOfArray(argv: string[]): string {
  const launcher = (argv[0] ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (SHELL_LAUNCHERS.has(launcher)) {
    const flag = argv.findIndex((arg, index) => index > 0 && SHELL_COMMAND_FLAGS.has(arg.toLowerCase()));
    if (flag > 0 && argv[flag + 1] !== undefined) return argv[flag + 1]!;
  }
  return argv.map(arg => /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`).join(' ');
}
/** Extract the shell command for approval. An undefined result means denial. */
function requestCommand(call: RpcObject): string | undefined {
  const raw = object(call.rawInput);
  for (const v of [raw.command, raw.cmd]) {
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.length && v.every(x => typeof x === 'string')) return commandOfArray(v);
  }
  return undefined;
}
/** Use the engine description or a title distinct from the command for display. Otherwise return undefined. */
function approvalIntent(raw: RpcObject, call: RpcObject, command: string): string | undefined {
  const description = text(raw.description);
  if (description) return description.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '');
  const title = text(call.title);
  return title && title !== command ? title.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') : undefined;
}
const entries = (v: unknown): RpcObject[] => Array.isArray(v) ? v.map(object) : [];
function modelOptions(session: RpcObject): { list?: EngineModel[]; current?: string; configId?: string } {
  const models = object(session.models);
  const config = entries(session.configOptions).find(c => c.category === 'model');
  const available = entries(models.availableModels);
  const flatten = (options: unknown): RpcObject[] => entries(options).flatMap(option => Array.isArray(option.options) ? flatten(option.options) : [option]);
  const list = available.length ? available.map(m => ({ id: String(m.modelId), label: text(m.name) ?? String(m.modelId), note: text(m.description) }))
    : config ? flatten(config.options).filter(m => typeof m.value === 'string').map(m => ({ id: m.value as string, label: text(m.name) ?? m.value as string, note: text(m.description) })) : undefined;
  return { list, current: text(models.currentModelId) ?? text(config?.currentValue), configId: available.length ? undefined : text(config?.id) };
}
/**
 * Worker boundaries by capability. The workerMode branch of runAcpSession's rpc.onRequest evaluates permissions in the app.
 * Initialization advertises terminal: false to disable app terminals. Only verification mode accepts execution requests for review.
 * The app restricts file reads to the working directory and writes to the copy. All modes deny web fetches.
 * Agents can run built-in shell or file tools without asking permission, so read and write modes report no shell enforcement (none).
 * Verification requests delegated approval per command. Shell enforcement for writes and networking remains none for the same reason.
 */
export function workerBoundary(mode: WorkerMode): Boundary {
  if (mode === 'generate') return { read: { files: ['app'], shell: ['app'] }, write: { files: ['app'], shell: ['app'] }, shell: ['app'], network: { shell: ['app'], web: ['app'] } };
  // Research, writing and verification share this structure. Writing allows only file requests inside the copy and denies execution. Verification routes execution to approval.
  return { read: { files: ['app'], shell: ['none'] }, write: { files: ['app'], shell: ['none'] }, shell: ['app'], network: { shell: ['none'], web: ['app'] } };
}
function usageOf(result: RpcObject): Usage | null {
  const u = object(result.usage); const quota = object(object(object(result._meta).quota).token_count);
  const input = u.inputTokens ?? quota.input_tokens; const output = u.outputTokens ?? quota.output_tokens;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || typeof output !== 'number' || !Number.isFinite(output) || output < 0) return null;
  const cached = u.cachedReadTokens;
  return { inputTokens: input, outputTokens: output, cachedInputTokens: typeof cached === 'number' && Number.isFinite(cached) && cached >= 0 ? cached : null };
}
function authFailure(error: unknown, spec: AcpAgentSpec): never {
  if (error instanceof RpcError && (/auth|api[ _-]?key|log[ -]?in/i.test(error.message) || object(error.data).authMethods)) {
    throw new EngineFailure(`로그인이 필요합니다. 터미널에서 \`${spec.loginCommand}\` 명령을 실행한 뒤 다시 확인을 누르세요.`, 'auth', undefined, wire('wireEngine.failure.acpLoginRequired', { command: spec.loginCommand }));
  }
  throw error;
}
// Report the provider limit without bypassing it.
function opencodeFreeTierRefusal(error: unknown, spec: AcpAgentSpec, mode: AcpMode): { message: string; i18n: ReturnType<typeof wire> } | undefined {
  if (spec.id !== 'opencode' || mode === 'run' || !(error instanceof RpcError)) return undefined;
  let data = '';
  try { data = JSON.stringify(error.data) ?? ''; } catch { data = ''; }
  if (!/free tier can only be used from within OpenCode/i.test(`${error.message}\n${data}`)) return undefined;
  const original = error.message.match(/OpenCode's free tier can only be used from within OpenCode/i)?.[0] ?? error.message.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  return {
    message: `OpenCode 무료 모델은 명령 도구를 끈 조사·생성 작업자를 OpenCode 공급자가 OpenCode 밖의 사용으로 보고 거절합니다. 무료가 아닌 모델을 고르세요. 공급자 응답: ${original}`,
    i18n: wire('wireEngine.failure.opencodeFreeTier', { detail: original }),
  };
}

/** Workers share initialization and notification parsing with separate MCP and approval restrictions. */
export async function runAcpSession(spec: AcpAgentSpec, bin: string, input: EngineInput, options: AcpSessionOptions = {}): Promise<EngineResult> {
  if (input.ephemeral) throw new EngineFailure('이 엔진은 임시 대화를 지원하지 않습니다.', 'policy', undefined, wire('wireEngine.failure.acpNoEphemeral'));
  if (input.web?.sites?.length) throw new EngineFailure('이 엔진은 웹 사이트 범위를 강제하지 못합니다.', 'policy', undefined, wire('wireEngine.failure.acpNoWebSites'));
  if (input.account) throw new EngineFailure('이 엔진은 추가 계정을 지원하지 않습니다.', 'policy', undefined, wire('wireEngine.failure.acpNoExtraAccount'));
  if (input.signal.aborted) throw abortError();
  // Research and generation use read-only settings. Writing and verification force prompts as in main runs, with app review per request.
  const workerMode = options.worker ? options.workerMode ?? 'research' : undefined;
  // Generation requires a dedicated configuration disabling even reads. Research settings auto-allow reads. Skip engines lacking this configuration.
  if (workerMode === 'generate' && !spec.generateNoTools) throw new EngineFailure('지원 안 함 · 이 엔진은 도구를 모두 끄는 공식 설정을 세션별로 걸 수 없어 생성 작업자를 열지 않습니다.', 'policy', undefined, wire('wireEngine.failure.acpGenerateUnsupported'));
  const configMode: AcpMode = options.worker ? (workerMode === 'write' || workerMode === 'check' ? 'run' : workerMode === 'generate' ? 'generate' : 'worker') : 'run';
  const workerFs = !!workerMode && workerMode !== 'generate';
  const folderRoot = workerMode === 'write' ? options.writeRoot ?? input.projectPath : input.projectPath;
  // Only main runs receive app instructions. For system delivery, Qwen uses arguments and OpenCode uses a managed app data file prepared asynchronously before launch.
  const rulesFor = (guides: boolean | undefined) => appRulesText(input.instructionLanguage, input.appActions !== false, { memory: input.commonMemory !== false, web: input.web?.off !== true, guides });
  const rulesBody = options.worker ? undefined : rulesFor(input.appGuides);
  const rulesFile = rulesBody && spec.appRulesFile && options.dataDir ? await ensureRulesFile(options.dataDir, spec.id, input.instructionLanguage, rulesBody) : undefined;
  // If file preparation fails, including when the data directory is missing, prepend instructions via rulesHead for this run.
  const rulesFileMissing = Boolean(rulesBody && spec.appRulesFile && !rulesFile);
  if (input.signal.aborted) throw abortError();
  // Only main runs receive extra project folders.
  const extraFolders = options.worker ? undefined : input.folders;
  const env = { ...process.env, ...input.extraEnv, ...spec.envFor(configMode, getLocalProviderViews(), { ...process.env, ...input.extraEnv }, Boolean(options.worker), rulesFile, extraFolders) };
  withShellGuardPath(env, [...engineShellPrefix(spec.id), dirname(bin)]);
  const rpc = new AcpRpc(spec.id, bin, spec.argsFor?.(configMode, spec.appRules === 'system' ? rulesBody : undefined, extraFolders) ?? spec.args, input.projectPath, env, Boolean(options.worker));
  if (rpc.child.pid) options.onPid?.(rpc.child.pid, Date.now());
  let sessionId: string | undefined; let loading = false; let stopped = false; let dispatched = false;
  let reply = ''; let replyBreak = false; let context: EngineResult['context']; let currentModel: string | undefined;
  /** Usage from the prompt result. Worker failures include it in partial, or null before the result arrives. */
  let receivedUsage: Usage | null = null;
  let door: AppMcpHttp | undefined; let stopTimer: NodeJS.Timeout | undefined;
  const lifetime = new AbortController();
  const changes = new Map<string, FileChangeSummary>(); const completedChanges = new Set<string>();
  const activities = new Set<string>(); const tools = new Map<string, RpcObject>();
  const emit = (activity: Activity) => {
    if (stopped || lifetime.signal.aborted) return;
    if (!activities.has(activity.id)) {
      if (activities.size >= ACTIVITY_LIMIT) { input.onEvent({ kind: 'activity-dropped' }); return; }
      activities.add(activity.id);
    }
    // Exceeding the validActivity detail limit (10_000 in store.ts) breaks final result comparison and persistence.
    const ACTIVITY_DETAIL_MAX = 10_000;
    const title = activity.title.slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''); const detail = activity.detail?.slice(0, ACTIVITY_DETAIL_MAX).replace(/[\uD800-\uDBFF]$/, '');
    input.onEvent({ kind: 'activity', activity: { ...activity, title, detail, ...(title !== activity.title || detail !== activity.detail ? { truncated: true } : {}) } });
  };
  let thought: Activity | undefined; let thoughtNumber = 0;
  const closeThought = () => { if (thought) { emit({ ...thought, status: 'completed', completedAt: new Date().toISOString() }); thought = undefined; } };
  const onUpdate = (params: RpcObject) => {
    if (loading || stopped || lifetime.signal.aborted || (sessionId && params.sessionId && params.sessionId !== sessionId)) return;
    const u = object(params.update); const kind = u.sessionUpdate;
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (thought) rpc.resetThought();
      closeThought(); if (reply) replyBreak = true;
      const id = text(u.toolCallId); if (!id || id.length > 300) return;
      if (!tools.has(id) && tools.size >= ACTIVITY_LIMIT) { input.onEvent({ kind: 'activity-dropped' }); return; }
      const old = tools.get(id); const state: RpcObject = { startedAt: new Date().toISOString(), ...old, ...u, ...(old?._meta || u._meta ? { _meta: { ...object(old?._meta), ...object(u._meta) } } : {}) }; tools.set(id, state);
      const file = ['edit', 'delete', 'move'].includes(state.kind);
      const acpKind = state.kind;
      const activityKind: Activity['kind'] = file ? 'file-change' : acpKind === 'execute' ? 'command' : acpKind === 'fetch' ? 'web-search' : acpKind === 'think' ? 'reasoning' : 'tool';
      const status: Activity['status'] = state.status === 'completed' ? 'completed' : state.status === 'failed' ? 'failed' : 'running';
      const paths = entries(state.locations).map(l => text(l.path)).filter((p): p is string => !!p);
      const diff = entries(state.content).filter(c => c.type === 'diff');
      for (const d of diff) if (typeof d.path === 'string' && !paths.includes(d.path)) paths.push(d.path);
      const detail = [paths.join('\n'), ...entries(state.content).map(c => c.type === 'diff' ? `${c.oldText ?? ''}\n${c.newText ?? ''}` : text(object(c.content).text) ?? ''),
        // ACP tool names vary. For app action inputs, save a copy masking only secret-store values with '***'. Leave other inputs intact.
        state.rawInput ? JSON.stringify((state.rawInput !== null && typeof state.rawInput === 'object' && !Array.isArray(state.rawInput) ? appActionInputForDisplay('run_app_action', object(state.rawInput)) : undefined) ?? state.rawInput, null, 2) : ''].filter(Boolean).join('\n');
      // Detect shell delegation only from the original command string on command activities. Merged updates retain the status.
      const rawShell = object(state.rawInput);
      const rawCommand = activityKind === 'command' ? [rawShell.command, rawShell.cmd].find((v): v is string => typeof v === 'string' && v.trim() !== '') : undefined;
      const shellDelegation = rawCommand ? shellDelegationMark(rawCommand) : undefined;
      // When server identity is available, match only its tool name. Otherwise use the engine prefix.
      const given = text(state.title);
      const meta = object(state._meta);
      const kiro = object(meta.kiro);
      const identity = object(meta.mcpToolIdentity);
      const server = text(kiro.mcpServerName ?? identity.serverName);
      const tool = text(kiro.toolName ?? identity.toolName ?? meta.toolName ?? meta.tool_name ?? meta.name);
      const toolTitle = appToolActivityTitle(tool, rawShell, server)
        ?? appToolActivityTitle(given, rawShell, server);
      const fallback = wire(`wireWork.activity.acp.${file ? 'fileChange' : acpKind === 'read' ? 'read' : acpKind === 'search' ? 'search' : acpKind === 'execute' ? 'command' : 'tool'}` as const);
      emit({ id, kind: activityKind, ...(acpKind === 'read' || acpKind === 'search' ? { action: acpKind } : {}),
        ...(shellDelegation ? { shellDelegation } : {}), status,
        title: given ?? wireKo(fallback), ...(given === undefined ? { titleI18n: fallback } : {}), ...toolTitle, detail,
        startedAt: state.startedAt, ...(status !== 'running' ? { completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(state.startedAt) } : {}) });
      if (file && status === 'completed' && !completedChanges.has(id)) {
        completedChanges.add(id);
        const absolute = paths.map(p => resolve(input.projectPath, p));
        if (absolute.length) input.onEvent({ kind: 'files', paths: absolute });
        for (const path of absolute) {
          const d = diff.find(d => resolve(input.projectPath, String(d.path)) === path);
          const lines = (v: unknown): string[] => typeof v === 'string' && v ? v.replace(/\n$/, '').split('\n') : [];
          const oldLines = lines(d?.oldText); const newLines = lines(d?.newText);
          let head = 0; let tail = 0;
          while (head < Math.min(oldLines.length, newLines.length) && oldLines[head] === newLines[head]) head++;
          while (tail < Math.min(oldLines.length, newLines.length) - head && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail++;
          const before = changes.get(path);
          changes.set(path, { path, kind: state.kind === 'delete' ? 'deleted' : state.kind === 'move' ? 'renamed' : d?.oldText === '' ? 'added' : 'modified',
            added: (before?.added ?? 0) + (newLines.length - head - tail), removed: (before?.removed ?? 0) + (oldLines.length - head - tail) });
        }
      }
    } else if (kind === 'plan') {
      const body = entries(u.entries).map(e => `${e.status === 'completed' ? '[x]' : '[ ]'} ${text(e.content) ?? ''}`).join('\n');
      emit({ id: 'plan', kind: 'plan', status: 'running', title: wireKo(wire('wireWork.activity.acp.plan')), titleI18n: wire('wireWork.activity.acp.plan'), detail: body, startedAt: new Date().toISOString() });
    } else if (kind === 'usage_update') {
      if (typeof u.used === 'number' && Number.isFinite(u.used) && u.used >= 0 && typeof u.size === 'number' && Number.isFinite(u.size) && u.size > 0) context = { tokens: u.used, max: u.size };
    }
  };
  rpc.chunks = {
    session: () => sessionId,
    ignore: () => loading || stopped || lifetime.signal.aborted,
    message(body) {
      closeThought(); if (replyBreak && reply && !reply.endsWith('\n\n')) reply += reply.endsWith('\n') ? '\n' : '\n\n'; replyBreak = false;
      reply += body; input.onEvent({ kind: 'reply', text: reply });
    },
    thought(body, title, _trimmed, needsClip) {
      if (reply) replyBreak = true;
      thought ??= { id: `thought-${++thoughtNumber}`, kind: 'reasoning', status: 'running', title: '생각', titleI18n: wire('wireWork.activity.thinking'), detail: '', startedAt: new Date().toISOString() };
      thought.detail = (thought.detail ?? '') + body;
      if (title) {
        thought.title = thought.titleI18n ? title : thought.title + title;
        delete thought.titleI18n;
      }
      // Native fragments end on scalar boundaries. Only registration and overflow need the full check.
      if (!needsClip && activities.has(thought.id)) {
        input.onEvent({ kind: 'activity', activity: { ...thought } });
      } else emit(thought);
    },
  };
  rpc.onNotification = (method, params) => { if (method === 'session/update') onUpdate(params); };
  /** Worker client fs methods restrict reads to the working directory and writes to validated paths in write mode. */
  const clientFs = async (method: string, params: RpcObject): Promise<unknown> => {
    if (!workerFs || !dispatched || stopped || lifetime.signal.aborted || params.sessionId !== sessionId) throw new RpcError(-32601, '지원하지 않는 엔진 요청입니다.');
    const target = text(params.path);
    if (!target) throw new RpcError(-32602, '경로가 없습니다.');
    if (method === 'fs/read_text_file') {
      const real = await readableInside(folderRoot, input.projectPath, target);
      if (!real) throw new RpcError(-32602, '작업 폴더 안에서 읽을 수 있는 파일이 아닙니다.');
      const body = await readFile(real, 'utf8').catch(() => { throw new RpcError(-32602, '파일을 읽지 못했습니다.'); });
      const line = typeof params.line === 'number' && params.line > 1 ? Math.floor(params.line) : 1;
      const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : undefined;
      if (line === 1 && limit === undefined) return { content: body };
      return { content: body.split('\n').slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('\n') };
    }
    if (workerMode !== 'write' || !options.writeRoot) throw new RpcError(-32602, '이 위임 모드에서는 파일을 쓸 수 없습니다.');
    const checked = await checkWritePath(options.writeRoot, input.projectPath, target);
    if (!checked.ok) throw new RpcError(-32602, checked.reason);
    if (typeof params.content !== 'string') throw new RpcError(-32602, '쓸 내용이 없습니다.');
    await mkdir(dirname(checked.real), { recursive: true });
    await writeFile(checked.real, params.content, 'utf8');
    return null;
  };
  rpc.onRequest = async (method, params) => {
    if (method === 'fs/read_text_file' || method === 'fs/write_text_file') return clientFs(method, params);
    if (method !== 'session/request_permission') throw new RpcError(-32601, '지원하지 않는 엔진 요청입니다.');
    const call = object(params.toolCall); const choices = entries(params.options);
    const response = (decision: 'accept' | 'decline' | 'cancel') => {
      const option = decision === 'accept' ? choices.find(c => c.kind === 'allow_once') : decision === 'decline' ? choices.find(c => c.kind === 'reject_once') ?? choices.find(c => c.kind === 'reject_always') : undefined;
      return { outcome: option && typeof option.optionId === 'string' ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    };
    if (!dispatched || stopped || lifetime.signal.aborted || params.sessionId !== sessionId) return response('cancel');
    const raw = object(call.rawInput);
    const candidates = [call.title, object(call._meta).toolName, object(call._meta).tool_name, object(call._meta).name].filter((v): v is string => typeof v === 'string');
    // Kiro 2.28.0 sends identity in params._meta.mcpToolIdentity and tool_call _meta.kiro. Require server lair_app and an exact app tool name.
    const identity = object(object(params._meta).mcpToolIdentity);
    const kiro = object(object(object(typeof call.toolCallId === 'string' ? tools.get(call.toolCallId) : undefined)._meta).kiro);
    const identified = [[identity.serverName, identity.toolName], [kiro.mcpServerName, kiro.toolName]]
      .some(([server, name]) => server === 'lair_app' && typeof name === 'string' && !!input.appTools?.some(tool => tool.name === name));
    const appMatch = door && (identified || candidates.some(name => input.appTools?.some(tool => new RegExp(`^(?:mcp__)?lair_app(?:__|_|/|\\.)${tool.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(name))));
    if (!options.worker && appMatch) return response('accept');
    // Kiro supplies kind only in the earlier tool_call notification. Look it up by ID when handling permission requests.
    const callKind = call.kind ?? (typeof call.toolCallId === 'string' ? tools.get(call.toolCallId)?.kind : undefined);
    const read = callKind === 'read' || callKind === 'search';
    if (workerMode) {
      // Workers grant only allow_once. Deny unknown kinds and paths.
      const paths = requestPaths(call, typeof call.toolCallId === 'string' ? tools.get(call.toolCallId) : undefined);
      if (workerMode === 'generate') return response('decline');
      if (read) {
        // Deny unresolved paths and allow only real paths inside the working directory after resolving links.
        if (!paths.length) return response('decline');
        for (const p of paths) if (!(await readableInside(folderRoot, input.projectPath, p))) return response('decline');
        return response('accept');
      }
      if (workerMode === 'write' && FILE_KINDS.includes(callKind)) {
        if (!paths.length || !options.writeRoot) return response('decline');
        for (const p of paths) if (!(await checkWritePath(options.writeRoot, input.projectPath, p)).ok) return response('decline');
        return response('accept');
      }
      // Request approval per command only for the approval shell capability. Deny other shell values below.
      if (options.capabilities?.shell === 'approval' && callKind === 'execute') {
        const command = requestCommand(call);
        if (!command) return response('decline');
        const intent = approvalIntent(raw, call, command);
        const asked = await input.onApproval({ kind: 'command', itemId: text(call.toolCallId), cwd: input.projectPath, command, ...(intent ? { reason: intent } : {}),
          details: [text(call.title), JSON.stringify(raw, null, 2)].filter(Boolean).join('\n').slice(0, 60000).replace(/[\uD800-\uDBFF]$/, ''), signal: lifetime.signal });
        return response(stopped || lifetime.signal.aborted ? 'cancel' : asked);
      }
      // Deny fetch even under web policy because ACP workers cannot enforce web scope.
      return response('decline');
    }
    if (read) return response('accept');
    const file = FILE_KINDS.includes(callKind);
    const targets = spec.targetsOf(call);
    const details = [text(call.title), ...entries(call.locations).map(l => text(l.path)), JSON.stringify(raw, null, 2)].filter(Boolean).join('\n').slice(0, 60000).replace(/[\uD800-\uDBFF]$/, '');
    // The app supplies a fallback label only when both tool name and command are missing. Include wire text for rendering in the current language.
    const given = requestCommand(call) ?? text(call.title);
    const intent = !file && given !== undefined ? approvalIntent(raw, call, given) : undefined;
    const decision = await input.onApproval({ kind: file ? 'file-change' : 'command', itemId: text(call.toolCallId), cwd: input.projectPath,
      ...(file ? { details, ...(targets ? { targets } : {}) } : { command: given ?? wireKo(wire('wireExtra.approval.tool')), ...(given === undefined ? { commandI18n: wire('wireExtra.approval.tool') } : {}), ...(intent ? { reason: intent } : {}), details }), signal: lifetime.signal });
    return response(stopped || lifetime.signal.aborted ? 'cancel' : decision);
  };
  let rejectStop!: (error: Error) => void;
  const stopPromise = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const onAbort = () => {
    if (stopped) return; stopped = true; lifetime.abort(); door?.stop();
    if (sessionId && dispatched) {
      try { rpc.notify('session/cancel', { sessionId }); } catch { /* Already exited */ }
      stopTimer = setTimeout(() => rejectStop(abortError()), 5000);
    } else rejectStop(abortError());
  };
  input.signal.addEventListener('abort', onAbort, { once: true }); if (input.signal.aborted) onAbort();
  const execute = async (): Promise<EngineResult> => {
    const init = object(await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: workerFs, writeTextFile: workerFs }, terminal: false }, clientInfo: { name: 'lair', version: '0.1.0' } }));
    if (stopped) throw abortError();
    // Cursor requires authentication selection before opening a session. Signed-out requests may hang or fail, so wait briefly and report login required.
    if (spec.authMethod && entries(init.authMethods).some(m => m.id === spec.authMethod)) {
      try { await rpc.request('authenticate', { methodId: spec.authMethod }, 15_000); } catch { authFailure(new RpcError(-32000, 'authentication required'), spec); }
      if (stopped) throw abortError();
    }
    const caps = object(init.agentCapabilities);
    const httpMcp = object(caps.mcpCapabilities).http === true;
    const imageInput = object(caps.promptCapabilities).image === true;
    if (!options.worker && input.appTools?.length && httpMcp) {
      const opened = await startAppMcpHttp(input.appTools, { serverName: 'lair_app' });
      if (stopped || lifetime.signal.aborted) { opened.stop(); throw abortError(); } door = opened;
    }
    const mcpServers = door ? [{ type: 'http', name: 'lair_app', url: door.url, headers: [{ name: 'Authorization', value: door.authorization }] }] : [];
    const threadMissing = (): ThreadLostError => new ThreadLostError('엔진 대화를 찾지 못했습니다.');
    const newSessionId = (opened: RpcObject): string => {
      const id = text(opened.sessionId);
      if (!id) throw new EngineFailure('엔진이 대화 번호를 알리지 않았습니다.', 'other', undefined, wire('wireEngine.failure.acpNoSessionId'));
      return id;
    };
    let session: RpcObject;
    if (input.threadId && input.forkThread) {
      // Use the fork ID for imported conversations. Stop on unsupported versions to avoid silently resuming the original.
      const forkCapability = object(caps.sessionCapabilities).fork;
      const forkUnsupported = (): EngineFailure => new EngineFailure(wireKo(wire('wireEngine.failure.acpForkUnsupported')), 'policy', undefined, wire('wireEngine.failure.acpForkUnsupported'));
      if (typeof forkCapability === 'object' && forkCapability !== null) {
        loading = true;
        try { session = object(await rpc.request('session/fork', { sessionId: input.threadId, cwd: input.projectPath, mcpServers })); }
        catch (e) { if (e instanceof RpcError && spec.isSessionMissing(e)) throw threadMissing(); authFailure(e, spec); }
        finally { loading = false; }
        sessionId = newSessionId(session);
        // Bind the copy immediately so later failures still allow resumption and the next scan skips it as a new conversation.
        input.onEvent({ kind: 'thread', threadId: sessionId });
      } else if (spec.forkExtension && caps.loadSession === true) {
        // For Qwen without advertised fork, load the original, call the extension and load the new ID. Stop if the extension is unavailable.
        loading = true;
        try {
          await rpc.request('session/load', { sessionId: input.threadId, cwd: input.projectPath, mcpServers });
          let branched: RpcObject;
          try { branched = object(await rpc.request(spec.forkExtension, { sessionId: input.threadId })); }
          catch (e) { if (e instanceof RpcError && e.code === -32601) throw forkUnsupported(); throw e; }
          const forkedId = newSessionId({ sessionId: branched.newSessionId });
          input.onEvent({ kind: 'thread', threadId: forkedId });
          session = object(await rpc.request('session/load', { sessionId: forkedId, cwd: input.projectPath, mcpServers }));
          sessionId = forkedId;
        } catch (e) {
          if (e instanceof EngineFailure) throw e;
          if (e instanceof RpcError && spec.isSessionMissing(e)) throw threadMissing();
          authFailure(e, spec);
        } finally { loading = false; }
      } else throw forkUnsupported();
    } else if (input.threadId) {
      if (caps.loadSession !== true) throw new ThreadLostError('이 엔진은 대화 이어 가기를 지원하지 않습니다.');
      loading = true;
      try { session = object(await rpc.request('session/load', { sessionId: input.threadId, cwd: input.projectPath, mcpServers })); }
      catch (e) { if (e instanceof RpcError && spec.isSessionMissing(e)) throw threadMissing(); authFailure(e, spec); }
      finally { loading = false; }
      sessionId = input.threadId;
    } else {
      try { session = object(await rpc.request('session/new', { cwd: input.projectPath, mcpServers })); } catch (e) { authFailure(e, spec); }
      sessionId = newSessionId(session);
    }
    options.onSession?.(sessionId);
    if (stopped || lifetime.signal.aborted) throw abortError();
    const models = modelOptions(session); if (models.list?.length) options.rememberModels?.([{ id: 'default', label: '기본 모델', labelI18n: wire('wireEngine.model.default') }, ...models.list.filter(m => m.id !== 'default')]);
    currentModel = models.current;
    if (!input.threadId && currentModel) options.rememberDefaultModel?.(currentModel);
    // Loaded sessions retain modes such as plan or ask from earlier research or planning. Restore run mode each time.
    // Skip IDs absent from advertised modes. Without a list, use the configured method. Research and generation rely on app checks and dedicated settings.
    if (configMode === 'run') {
      const modeConfig = entries(session.configOptions).find(c => c.category === 'mode');
      const modes = object(session.modes);
      if (modes.availableModes) {
        if (modes.currentModeId !== spec.runMode && entries(modes.availableModes).some(m => m.id === spec.runMode)) await rpc.request('session/set_mode', { sessionId, modeId: spec.runMode });
      } else if (modeConfig) {
        if (modeConfig.currentValue !== spec.runMode && entries(modeConfig.options).some(m => m.value === spec.runMode)) await rpc.request('session/set_config_option', { sessionId, configId: text(modeConfig.id) ?? 'mode', value: spec.runMode });
      } else {
        await rpc.request(spec.modeMethod === 'config-option' ? 'session/set_config_option' : 'session/set_mode', spec.modeMethod === 'config-option' ? { sessionId, configId: 'mode', value: spec.runMode } : { sessionId, modeId: spec.runMode });
      }
    }
    const useDefault = !input.model || input.model === 'default';
    const requestedModel = useDefault ? input.threadId ? options.defaultModelSeen : models.current : input.model;
    let noted = false;
    if (useDefault && input.threadId && !requestedModel) {
      noted = true;
      input.onEvent({ kind: 'progress', text: '이 엔진의 기본 모델을 확인하지 못해 이 대화의 지금 모델을 그대로 씁니다.', i18n: wire('wireWork.progress.acpModelKept') });
    }
    if (requestedModel && requestedModel !== currentModel) {
      if (!useDefault && !models.list?.some(m => m.id === requestedModel)) throw new EngineFailure('요청한 모델이 이 엔진의 모델 목록에 없습니다.', 'other', undefined, wire('wireEngine.failure.acpModelNotListed'));
      await rpc.request(models.configId ? 'session/set_config_option' : 'session/set_model', models.configId ? { sessionId, configId: models.configId, value: requestedModel } : { sessionId, modelId: requestedModel });
      currentModel = requestedModel;
    }
    if (stopped || lifetime.signal.aborted) throw abortError();
    input.onEvent({ kind: 'thread', threadId: sessionId });
    if (input.web?.off) {
      noted = true;
      input.onEvent({ kind: 'progress', text: '이 엔진은 웹 끄기를 강제하지 못합니다.', i18n: wire('wireWork.progress.acpWebOffUnsupported') });
    }
    // Preserve any notice above since the sending message shares its progress field.
    if (!noted) {
      const sending = wire('wireWork.progress.sending', { engine: ENGINE_LABELS[spec.id] });
      input.onEvent({ kind: 'progress', text: wireKo(sending), i18n: sending });
    }
    // Finish reading images before recording dispatch to avoid delays afterward. Read only if the engine advertises image input.
    const attachments = input.attachments ?? [];
    const imageBlocks = imageInput ? await acpImageBlocks(spec.id, attachments, lifetime.signal, input.imageCopies) : [];
    if (stopped || lifetime.signal.aborted) throw abortError();
    // If stdin has closed, finish with exit diagnostics without recording dispatch.
    await rpc.settleLost();
    input.onDispatch?.();
    let result: RpcObject;
    // For prefix delivery (Kiro), prepend instructions on new sessions or when the last request lacks a delivery record (appRulesPending in app-rules-delivery.ts).
    // When OpenCode file preparation fails, prepend the same wrapped instructions every time.
    // If the app tool door failed to open, find_app_action is unreachable. Send full instructions, prefixing even system engines that received core instructions via arguments or file.
    const headBody = rulesBody && !door ? rulesFor(false) : rulesBody;
    const coreWithoutDoor = spec.appRules === 'system' && input.appGuides === true && !door;
    const rulesHead = headBody && ((spec.appRules === 'prefix' && (!input.threadId || input.appRulesPending)) || rulesFileMissing || coreWithoutDoor)
      ? `${engineText(MORE_ENGINE_TEXT.appRulesFrame, input.instructionLanguage).wrap(headBody)}\n\n` : '';
    // Prepend delegation rules (appToolsContext) to shared context only when this request actually opened the app tool door.
    const toolsContext = door && input.appToolsContext ? `${input.appToolsContext}\n\n` : '';
    const promptText = input.prompt || (attachments.length ? engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt : '');
    const promptBlocks = [{ type: 'text', text: rulesHead + toolsContext + (input.context ? `${input.context}\n\n` : '') + promptText + attachmentNotice(attachments, input.instructionLanguage) }, ...imageBlocks];
    try { result = object(await rpc.request('session/prompt', { sessionId, prompt: promptBlocks }, 0, () => { dispatched = true; })); }
    catch (e) {
      if (dispatched && e instanceof RpcConnectionError) throw Object.assign(new ExecutionUnknownError('엔진 연결이 끊겨 실행 결과를 확인하지 못했습니다.'), { i18n: wire('wireEngine.acp.unknownResult') });
      const refusal = opencodeFreeTierRefusal(e, spec, configMode);
      if (refusal) throw new EngineFailure(refusal.message, 'other', undefined, refusal.i18n);
      authFailure(e, spec);
    }
    receivedUsage = usageOf(result);
    if (stopped) throw abortError();
    if (result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests') throw new EngineFailure('응답 길이 한도에 걸려 멈췄습니다.', 'context-window', undefined, wire('wireEngine.failure.acpLengthLimit'));
    if (result.stopReason === 'refusal') throw new EngineFailure('엔진이 요청을 거절했습니다.', 'policy', undefined, wire('wireEngine.failure.acpRefused'));
    if (result.stopReason === 'cancelled') throw new EngineFailure('엔진이 요청을 취소했습니다.', 'other', undefined, wire('wireEngine.failure.acpCancelled'));
    closeThought();
    // Omit empty change lists because storage strips them, breaking the final result equality check.
    if (changes.size) input.onEvent({ kind: 'changes', changes: Array.from(changes.values()), dropped: 0 });
    return { reply, threadId: sessionId, usage: usageOf(result), ...(currentModel && currentModel !== 'default' ? { models: [currentModel] } : {}), ...(context ? { context } : {}) };
  };
  let failure: unknown;
  let outcome: EngineResult | undefined;
  try { outcome = await Promise.race([execute(), stopPromise]); return outcome; }
  catch (e) { failure = e instanceof ExecutionUnknownError ? e : stopped || input.signal.aborted ? abortError() : e; throw failure; }
  finally {
    input.signal.removeEventListener('abort', onAbort); clearTimeout(stopTimer); lifetime.abort(); door?.stop();
    // Only worker results and errors include treeReaped (true verified, false remaining or failed, null unchecked, absent if no cleanup).
    let treeReaped: boolean | null | undefined;
    try { treeReaped = (await rpc.close())?.reaped; }
    catch (cleanup) {
      treeReaped = (cleanup as { treeReaped?: boolean | null } | undefined)?.treeReaped;
      if (failure instanceof Error) Object.assign(failure, { cleanupError: cleanup instanceof Error ? cleanup.message : String(cleanup) }); else input.onEvent({ kind: 'progress', text: '엔진 프로세스 정리를 확인하지 못했습니다.', i18n: wire('wireWork.progress.acpCleanupUnconfirmed') });
    }
    // On worker failure or cancellation, include text and usage so far in partial. worker.ts adds boundary and usageScope. Main conversations are unaffected.
    if (options.worker && failure instanceof Error) withPartial(failure, { ...(reply.trim() ? { partialReply: reply.slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}), usage: receivedUsage });
    if (options.worker && treeReaped !== undefined) {
      if (failure instanceof Error) Object.assign(failure, { treeReaped });
      else if (outcome) Object.assign(outcome, { treeReaped });
    }
  }
}

/** Per-engine setter installed at construction to redirect live model lists for spec.liveModels engines. */
const runModelSinks = new WeakMap<CodingEngine, (onModels: ((models: EngineModel[]) => void) | undefined) => void>();

/**
 * Set the engine callback for model lists from live ACP responses. Pass undefined to clear it.
 * Only spec.liveModels engines (Qwen) respond. Other engines, including non-ACP engines, ignore it.
 */
export function bindAcpRunModels(engine: CodingEngine, onModels: ((models: EngineModel[]) => void) | undefined): void {
  runModelSinks.get(engine)?.(onModels);
}

/** options.dataDir holds OpenCode's managed app instructions file. Without it, run without the file. */
export function createAcpEngine(spec: AcpAgentSpec, options: { dataDir?: string } = {}): CodingEngine {
  let lastModels: EngineModel[] | undefined;
  let onRunModels: ((models: EngineModel[]) => void) | undefined;
  // For OpenCode and Kiro, update only lastModels. Live lists vary by session and replacing global status would lose local badges and warnings.
  const rememberModels = (models: EngineModel[]) => { lastModels = models; if (spec.liveModels) onRunModels?.(models); };
  let defaultModelSeen: string | undefined;
  // Research and generation require readOnly. Writing and verification require approvalsEnforced. Session deletion support is independent.
  const workerModes: WorkerMode[] = [...(spec.readOnly ? ['research', 'generate'] as const : []), ...(spec.approvalsEnforced ? ['write', 'check'] as const : [])];
  const worker = workerModes.length > 0;
  const capabilities: CodingEngine['capabilities'] = { images: Boolean(ENGINE_IMAGE_INPUT[spec.id]), approvals: spec.approvalsEnforced, steer: false, stop: true, resume: true, sandbox: 'none', compaction: false, summary: false, questions: false, accounts: false,
    worker, ...(worker ? { workerModes } : {}) };
  // Without a login check command, installation and model lists alone cannot establish authentication.
  let confirmed = false;
  let needsEvidence = true;
  async function recordLogin<T>(run: Promise<T>): Promise<T> {
    try {
      const result = await run;
      confirmed = true;
      return result;
    } catch (error) {
      if (error instanceof EngineFailure && error.failure === 'auth') confirmed = false;
      throw error;
    }
  }
  const engine: CodingEngine = {
    get loginConfirmed() { return needsEvidence ? confirmed : undefined; },
    id: spec.id, defaultModel: spec.defaultModel, fallbackModels: spec.fallbackModels.map(m => m.id), capabilities, appRules: spec.appRules,
    async inspect(signal) {
      const info = (state: EngineInfo['state'], detail: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({ state, available: state === 'ready', detail, minimumVersion: spec.minimumVersion, loginCommand: spec.loginCommand, capabilities, ...extra });
      const choice = await locateAcp(spec.id); const bin = choice.binary;
      // If a configured path (environment or saved value) fails, preserve the path and reset instructions instead of suggesting installation.
      if (!bin && choice.explicitUnusable) return info('missing', choice.detail, { locate: locateView(choice), ...(choice.detailI18n ? { detailI18n: choice.detailI18n } : {}) });
      if (!bin) return info('missing', `실행 가능한 ${spec.command} 명령을 찾지 못했습니다. ${spec.install[process.platform === 'win32' ? 'windows' : 'unix']} 명령으로 설치하세요.`,
        { locate: locateView(choice), detailI18n: wire('wireEngine.detail.acpMissing', { command: spec.command, install: spec.install[process.platform === 'win32' ? 'windows' : 'unix'] }) });
      try {
        const env = { ...process.env, ...spec.envFor('run', getLocalProviderViews()) };
        withShellGuardPath(env, [...engineShellPrefix(spec.id), dirname(bin)]);
        const v = await runCommand(spec.id, bin, ['--version'], env, undefined, signal);
        const version = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(v.stdout + v.stderr)?.[0];
        if (v.code !== 0 || !version) return info('unknown', '엔진 버전을 확인하지 못했습니다.', { detailI18n: wire('wireEngine.detail.acpVersionUnknown') });
        if ((compareVersions(version, spec.minimumVersion) ?? -1) < 0) return info('unsupported-version', `${spec.minimumVersion} 이상으로 업데이트하세요.`, { version, detailI18n: wire('wireEngine.detail.acpUpdate', { minimum: spec.minimumVersion }) });
        const status = await spec.status(env, homedir(), bin, signal);
        needsEvidence = status === 'unverified';
        if (status === 'login-required') confirmed = false;
        if (status === 'login-required') return info('login-required', `로그인이 필요합니다. 터미널에서 \`${spec.loginCommand}\` 명령을 실행한 뒤 다시 확인을 누르세요.`, { version, detailI18n: wire('wireEngine.detail.acpLoginNeeded', { command: spec.loginCommand }) });
        // Refresh OpenCode and Kiro lists using current provider settings. Only engines without a list command reuse the last run's list.
        // Leave the list empty if neither is available. The status consumer selects persisted or UI fallback models.
        const models = await spec.listModels(bin, env, signal) ?? lastModels;
        return info('ready', `${spec.command} ${version}`, { version, ...(models?.length ? { models: models.map(m => spec.id === 'opencode' ? { ...m, local: localModelInfo(getLocalProviderViews(), m.id) } : m) } : {}) });
      } catch (e) { if (signal?.aborted) throw abortError(); return info('unknown', '엔진 상태를 확인하지 못했습니다.', { detailI18n: wire('wireEngine.detail.acpStatusUnknown') }); }
    },
    async run(input) { const binary = await locateAcpForRun(spec.id, input.signal, LOCATE_RUN_BUDGET_MS, choice => new EngineFailure(choice.explicitUnusable ? choice.detail : '엔진 실행 파일을 찾지 못했습니다.', 'other', undefined, choice.explicitUnusable && choice.detailI18n ? choice.detailI18n : wire('wireEngine.failure.acpBinaryMissing'))); return recordLogin(runAcpSession(spec, binary, input, { dataDir: options.dataDir, rememberModels, defaultModelSeen, rememberDefaultModel: model => { defaultModelSeen = model; } })); },
    ...(worker ? { runWorker: async (input: import('../engine-contract').WorkerInput) => {
      // Start the timeout before lookup. Pass only the remaining time and time out if none remains.
      const startedAt = Date.now();
      const budget = Math.min(LOCATE_RUN_BUDGET_MS, input.timeoutMs - (Date.now() - startedAt));
      if (budget <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      const binary = await locateAcpForRun(spec.id, input.signal, budget, choice => new WireError(choice.explicitUnusable && choice.detailI18n ? choice.detailI18n : wire('wireEngine.failure.acpBinaryMissing'), choice.explicitUnusable ? choice.detail : '엔진 실행 파일을 찾지 못했습니다.'));
      const left = input.timeoutMs - (Date.now() - startedAt);
      if (left <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      return recordLogin(runWorker(spec, binary, { ...input, timeoutMs: left }, { rememberModels, rememberDefaultModel: model => { defaultModelSeen = model; } }));
    } } : {}),
  };
  if (spec.liveModels) runModelSinks.set(engine, next => { onRunModels = next; });
  return engine;
}
