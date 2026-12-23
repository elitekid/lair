// Launch Grok ACP in the app's Grok directory for each delegation. The app checks workspace boundaries on every tool call.
// On completion try to delete only the worker session directory. Preserve shared prompt_history.jsonl.
import { spawnEngine } from './engine-children';
import { realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { EngineFailure, WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, withPartial, type WorkerInput, type WorkerResult } from './engine-contract';
import { grokLimitTextWindows } from './limits';
import type { DelegationToolFailure, Usage, WorkerActivityKind } from '../shared/contracts';
import { DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX, type Boundary } from '../shared/delegation-types';
import type { WorkerModeId } from '../shared/role-policy';
import { workerPrompt } from './claude-worker';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { within } from './workspace';
import { checkWritePath } from './write-guard';
import { trackWorkerRun } from './worker-run';
import { captureStartId, terminateProcessTree, type TerminateResult } from './process-tree';
import { attachWindowsJob } from './win-job';
import { redactProviderKeys, stderrDiagnosticTail } from './provider-accounts';
import { grepStartFailure, isGrepTool, toolOutputText } from './grok-home';
import { PendingCalls } from './rpc-pending';
import { wire, WireError } from '../shared/i18n/wire';

type RecordValue = Record<string, unknown>;

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;
const INIT_TIMEOUT = 30_000;
const SESSION_TIMEOUT = 60_000;
const DELETE_TIMEOUT = 5_000;
const CANCEL_GRACE = 5_000;
const CLOSE_WAIT = 3_000;
const MAX_LINE = 16 * 1024 * 1024;
/** Retain only this much stderr and use the same limit to drop a truncated leading fragment from failure diagnostics. */
const STDERR_KEEP = 8 * 1024;
/** Collect slightly more than the backend's 70,000-character result limit so it can flag truncation. */
const MAX_REPLY = 200_000;
const TICKS_PER_USD = 1e10;
const HOOK_ID = 'lair-worker';
/** Research tools and path fields. Without a path, grep searches the workspace. */
const READ_TOOLS: Record<string, string> = { read_file: 'target_file', list_dir: 'target_directory', grep: 'path' };
/** Research web tools allowed only when enabled by the session's web policy. */
const WEB_TOOLS = new Set(['web_search', 'web_fetch']);
/** Enable web only with policy capability and an enabled web policy supplied at delegation startup. Missing fields disable it. */
function workerWebOn(input: WorkerInput): boolean { return input.capabilities.web === 'policy' && Boolean(input.web) && input.web!.off !== true; }
/** Additional write-mode tools and ordered path fields (grok-acp.ts checks file_path before path for write). */
const WRITE_TOOLS = new Set(['write', 'search_replace']);
const WRITE_FIELDS = ['file_path', 'path'];
/** Live check tools requiring pending delegation approval, with the same length limit as grok-acp.ts in the main connection. */
const COMMAND_TOOL = 'run_terminal_command';
const MAX_COMMAND = 65536;
/** Keep up to 20 tool failures with 300 characters each. Cap partial replies at WORKER_PARTIAL_REPLY_MAX. */
const MAX_FAILURES = 20;
const MAX_FAILURE_TEXT = 300;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function count(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0; }
/** Usage attribution for this engine is one prompt's _meta.usage. */
const USAGE_SCOPE = 'grok-prompt-v1';

/**
 * Record worker boundaries by dimension. The app evaluates tools through judge,
 * and the grok-home.ts profile limits engine tools. For generation, judge rejects every tool (textOnly).
 * For verification, askCommand routes COMMAND_TOOL through per-command app approval, so shell is app.
 * Allow web only with workerWebOn (research and session policy). Site restrictions cannot be enforced, so use none when enabled.
 * Inherited strict macOS sandboxing is an engine environment condition and does not count as a worker boundary.
 */
function workerBoundary(mode: WorkerModeId, web: boolean): Boundary {
  if (mode === 'research') return { read: { files: ['app'], shell: ['engine-rule'] }, write: { files: ['engine-rule'], shell: ['engine-rule'] }, shell: ['engine-rule'],
    network: { shell: ['engine-rule'], web: web ? ['none'] : ['engine-rule'] } };
  if (mode === 'check') return { read: { files: ['app'], shell: ['none'] }, write: { files: ['engine-rule'], shell: ['app'] }, shell: ['app'],
    network: { shell: ['app'], web: ['engine-rule'] } };
  if (mode === 'write') return { read: { files: ['app'], shell: ['engine-rule'] }, write: { files: ['app'], shell: ['engine-rule'] }, shell: ['engine-rule'],
    network: { shell: ['engine-rule'], web: ['engine-rule'] } };
  return { read: { files: ['app'], shell: ['app'] }, write: { files: ['app'], shell: ['app'] }, shell: ['app'], network: { shell: ['app'], web: ['app'] } };
}

/**
 * Map ACP tool kinds to worker activities, defaulting to other.
 * Grok reports standard ACP kinds (read, search, execute, fetch, edit, delete, move) in tool call updates.
 */
const ACP_KIND: Record<string, WorkerActivityKind> = { read: 'read', search: 'search', execute: 'command', fetch: 'web', edit: 'edit', delete: 'edit', move: 'edit' };
/** Tool target up to 500 characters. Take the first available command, path, search pattern, URL or query. */
function acpTarget(rawInput: RecordValue | undefined): string | undefined {
  if (!rawInput) return undefined;
  const target = ['command', 'file_path', 'path', 'pattern', 'url', 'query'].map(name => text(rawInput[name])).find(Boolean);
  return target ? target.slice(0, DELEGATION_ACTIVITY_TARGET_MAX).replace(/[\uD800-\uDBFF]$/, '') : undefined;
}
export function abortError(): Error { return Object.assign(new Error('위임 작업을 중지했어.'), { name: 'AbortError' }); }

/** Select write tool path fields here. Shared write-guard.ts enforces the rules. */
async function judgeWrite(input: WorkerInput, root: string, args: RecordValue, truncated: boolean): Promise<string | undefined> {
  const R = engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage);
  if (truncated) return R.inputTooLong;
  const raw = WRITE_FIELDS.map(name => args[name]).find(value => value !== undefined && value !== null && value !== '');
  if (raw === undefined) return R.needPath;
  if (typeof raw !== 'string') return R.outside(String(raw).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), root);
  const checked = await checkWritePath(root, input.directory, raw);
  return checked.ok ? undefined : `Lair: ${raw.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}: ${checked.reason}`;
}

/**
 * Evaluate one tool call. Return undefined to allow it or a denial reason to show the model. Resolve paths relative to the workspace.
 * Existing paths must resolve through links inside the real workspace. Check nonexistent paths lexically since they cannot be read.
 */
async function judge(input: WorkerInput, root: string, tool: string, args: RecordValue, truncated: boolean): Promise<string | undefined> {
  const R = engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage);
  if (input.mode === 'generate') return R.textOnly;
  if (input.mode === 'write' && WRITE_TOOLS.has(tool)) return judgeWrite(input, root, args, truncated);
  if (input.capabilities.shell === 'approval' && tool === COMMAND_TOOL) return R.toolUnavailable(tool);
  // Allow web searches and page opens only for research workers with session web access enabled. Neither has a path field.
  if (WEB_TOOLS.has(tool)) return workerWebOn(input) ? undefined : R.toolUnavailable(tool);
  const field = READ_TOOLS[tool];
  if (!field) return R.toolUnavailable(tool);
  if (truncated) return R.inputTooLong;
  const raw = args[field];
  if (raw === undefined || raw === null || raw === '') return tool === 'grep' ? undefined : R.needPath;
  const refuse = R.outside(String(raw).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''), input.directory);
  // Reject unverifiable paths because grok may expand ~ or environment variables.
  if (typeof raw !== 'string' || raw.startsWith('~') || /[$%]/.test(raw)) return refuse;
  const target = resolve(input.directory, raw);
  let real = target;
  try { real = await realpath(target); } catch { /* Missing path. */ }
  return within(root, real) ? undefined : refuse;
}

/**
 * Run Grok once with profile-restricted tools and app hooks checking every call. Stop if an unauthorized tool runs.
 * Collect usage, cost and actual model. Try to delete only the worker session directory afterward and preserve shared input history.
 */
export async function runGrokWorker(input: WorkerInput, binary: string, prepared: { home: string; env: NodeJS.ProcessEnv; profile: string },
  options: { rawPrompt?: boolean } = {}): Promise<WorkerResult> {
  if (input.signal.aborted) throw abortError();
  if (input.model !== 'default' && !MODEL.test(input.model)) throw new WireError(wire('wireEngine.grok.badModel'), 'Grok 모델 이름이 올바르지 않아.');
  if (input.mode === 'write' && !input.writeRoot) throw new WireError(wire('wireExtra.agy.noWriteRoot'), '쓰기 작업자에 사본 위치가 없어.');
  // Grok cannot enforce search site restrictions. Reject before launch here too, even though delegation startup already rejects them.
  if (workerWebOn(input) && input.web!.sites?.length) throw new Error(engineText(ENGINE_TEXT.webPolicy, input.textLanguage).grokSitesUnsupported);
  // Confine even reads to the copy root in write mode.
  const root = await realpath(input.mode === 'write' ? input.writeRoot! : input.directory);
  return new Promise<WorkerResult>((resolvePromise, rejectPromise) => {
    // Disable search via the same top-level argument as the main session for research without web and all other modes.
    const child = spawnEngine('grok', binary, [...(workerWebOn(input) ? [] : ['--disable-web-search']), 'agent', '--no-leader', '--agent-profile', prepared.profile, 'stdio'], {
      cwd: input.directory, env: prepared.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
    if (child.pid) input.onPid?.(child.pid, Date.now());
    // On Windows immediately assign the process to a job object covering descendants. Log failure and fall back to taskkill. No action on macOS or Linux.
    attachWindowsJob(child);
    const closed = new Promise<void>(done => child.once('close', () => done()));
    const pending = new PendingCalls<number>();
    /** App-approved tool IDs. The safety check stops execution if any other tool runs. */
    const allowed = new Set<string>();
    const models = new Set<string>();
    let sessionId: string | undefined;
    let reply = '';
    let replyBreak = false;
    let stderr = '';
    let buffer = '';
    let usage: Usage | null = null;
    let ticks: number | undefined;
    let settled = false;
    let stopping = false;
    let prompted = false;
    let rejected = false;
    let failure: Error | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;

    const alive = () => child.exitCode === null && child.signalCode === null;
    /** Terminate the worker and command tree (taskkill /T on Windows), even after worker exit to reap remaining descendants. */
    const startId = captureStartId(child.pid);
    // Track descendants on macOS and Linux even when shell tools use separate process groups. terminateProcessTree stops tracking after cleanup.
    const trackKey = trackWorkerRun('grok', child.pid);
    // Clean the tree once starting on worker exit. The finish path shares that promise and reports treeReaped. Skip cleanup if spawning failed.
    let reaping: Promise<TerminateResult> | undefined;
    const killGroup = () => { if (child.pid) reaping ??= terminateProcessTree(child.pid, { graceMs: 1_500, startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null }); return reaping; };
    /** Cancel pending delegation approvals on stop, timeout and normal exit. */
    const approvalControllers = new Set<AbortController>();
    const cancelApprovals = () => { for (const controller of approvalControllers) controller.abort(); approvalControllers.clear(); };
    /** Approved command call. Reuse the decision only for matching session, call ID and command text. */
    const approvedCommands = new Map<string, { sessionId: string | undefined; command: string }>();
    const write = (payload: RecordValue) => {
      if (!child.stdin.writable) throw new WireError(wire('wireEngine.grok.inputClosed'), 'grok 입력이 이미 닫혔어.');
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };
    const request = (method: string, params: RecordValue, timeoutMs?: number) => new Promise<unknown>((ok, bad) => {
      const id = pending.next();
      const timer = timeoutMs ? setTimeout(() => { pending.forget(id); bad(new WireError(wire('wireEngine.grok.rpcTimeout', { method, seconds: Math.round(timeoutMs / 1000) }), `grok이 ${method}에 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았어.`)); }, timeoutMs) : undefined;
      pending.add(id, { resolve: ok, reject: bad, timer });
      try { write({ jsonrpc: '2.0', id, method, params }); }
      catch (error) { pending.take(id); bad(error instanceof Error ? error : new Error(String(error))); }
    });
    const respond = (id: string | number, result: RecordValue) => { try { write({ jsonrpc: '2.0', id, result }); } catch { /* Connection closed. */ } };
    const respondError = (id: string | number, code: number, reason: string) => { try { write({ jsonrpc: '2.0', id, error: { code, message: reason } }); } catch { /* Closed. */ } };
    const partial = () => ({ usage, boundary: workerBoundary(input.mode, workerWebOn(input)), usageScope: USAGE_SCOPE, ...(models.size ? { models: [...models].slice(0, 8) } : {}),
      ...(ticks !== undefined ? { costUsd: Math.round((ticks / TICKS_PER_USD) * 1e6) / 1e6 } : {}) });
    /** Keep up to 20 tool failures. Redact keys before truncating to 300 characters. Exclude credentials and full raw logs. */
    const failures: DelegationToolFailure[] = [];
    const noteFailure = (tool: string, stage: DelegationToolFailure['stage'], kind: string, detail: string) => {
      if (failures.length >= MAX_FAILURES) return;
      failures.push({ tool: tool.slice(0, 100).replace(/[\uD800-\uDBFF]$/, ''), at: new Date().toISOString(), stage, kind, message: redactProviderKeys(detail).slice(0, MAX_FAILURE_TEXT).replace(/[\uD800-\uDBFF]$/, '') });
    };

    /** Ask live grok to delete the worker session. After exit delete only its directory. Preserve shared input history. */
    async function removeSession() {
      const id = sessionId;
      if (id && alive()) { try { await request('_x.ai/session/delete', { sessionId: id }, DELETE_TIMEOUT); } catch { /* Delete the directory below. */ } }
      try { child.stdin.end(); } catch { /* Closed. */ }
      const cleanup = killGroup();
      await Promise.race([closed, new Promise(done => setTimeout(done, CLOSE_WAIT))]);
      if (id && SESSION_ID.test(id)) {
        const folder = join(prepared.home, 'sessions', encodeURIComponent(input.directory));
        await rm(join(folder, id), { recursive: true, force: true }).catch(() => undefined);
      }
      // Combine close and cleanup promises so cleanup results remain available even if descendants hold pipes open and delay close.
      return cleanup;
    }
    const finish = (outcome: { result?: WorkerResult; error?: Error }) => {
      if (settled) return;
      settled = true;
      // Capture actual reply fragments and diagnostics before removeSession.
      const kept = {
        ...(reply.trim() ? { partialReply: redactProviderKeys(reply).slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}),
        ...(failures.length ? { toolFailures: failures.map(entry => ({ ...entry })) } : {}),
      };
      clearTimeout(deadline);
      cancelApprovals();
      if (cancelTimer) clearTimeout(cancelTimer);
      input.signal.removeEventListener('abort', onAbort);
      void removeSession().catch((): undefined => undefined).then(cleanup => {
        pending.clear(new Error('위임 작업이 끝났어.'));
        // treeReaped is true for confirmed absence of descendants, false for failed verification or visible descendants and null if unchecked. Absence means no cleanup.
        const mark = cleanup ? { treeReaped: cleanup.reaped } : {};
        // Record exit code, signal and the final 500 stderr characters for delegation records with empty error text.
        const tail = stderrDiagnosticTail(stderr, STDERR_KEEP);
        if (outcome.error) rejectPromise(withPartial(Object.assign(outcome.error, { exitCode: child.exitCode, signal: child.signalCode, ...(tail ? { stderr: tail } : {}) }), { ...partial(), ...kept }, mark));
        else resolvePromise({ ...outcome.result!, ...(kept.toolFailures ? { toolFailures: kept.toolFailures } : {}), ...mark });
      });
    };
    /** Stop, timeout or safety intervention. After dispatch send grok cancellation and terminate five seconds later. Before dispatch terminate immediately. */
    const stop = (reason: Error) => {
      if (settled || stopping) return;
      failure = reason;
      stopping = true;
      cancelApprovals();
      if (!sessionId || !prompted) { finish({ error: reason }); return; }
      try { write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch { /* Closed. */ }
      cancelTimer = setTimeout(() => finish({ error: reason }), CANCEL_GRACE);
    };
    const deadline = setTimeout(() => stop(new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000))), input.timeoutMs);
    const onAbort = () => stop(abortError());
    input.signal.addEventListener('abort', onAbort, { once: true });

    /** For live checks extract the command and request delegation approval. Allow execution only after approval. Return a reason to the model on denial. */
    async function askCommand(toolId: string | undefined, params: RecordValue): Promise<string | undefined> {
      const R = engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage);
      const args = object(params.toolInput) ?? {};
      const command = text(args.command);
      if (params.toolInputTruncated === true) return R.inputTooLong;
      if (!toolId || toolId.length > 300 || !command?.trim() || command.length > MAX_COMMAND || !input.onApproval) return R.toolUnavailable(COMMAND_TOOL);
      const controller = new AbortController();
      approvalControllers.add(controller);
      const reasonText = text(args.description);
      try {
        if (stopping) return R.stopping;
        const decision = await input.onApproval({ kind: 'command', ...(toolId.length <= 200 ? { itemId: toolId } : {}), command, cwd: input.directory,
          ...(reasonText?.trim() ? { reason: reasonText.slice(0, 20000).replace(/[\uD800-\uDBFF]$/, '') } : {}), signal: controller.signal });
        if (decision !== 'accept' || stopping || controller.signal.aborted) return R.toolUnavailable(COMMAND_TOOL);
        approvedCommands.set(toolId, { sessionId: text(params.sessionId) ?? sessionId, command });
        return undefined;
      } finally { approvalControllers.delete(controller); }
    }

    function onHook(id: string | number, params: RecordValue) {
      const tool = text(params.toolName) ?? '';
      const toolId = text(params.toolUseId);
      const known = params.hookCallbackId === HOOK_ID && params.hookEventName === 'pre_tool_use';
      void (known && !stopping
        ? (input.capabilities.shell === 'approval' && tool === COMMAND_TOOL ? askCommand(toolId, params)
          : judge(input, root, tool, object(params.toolInput) ?? {}, params.toolInputTruncated === true))
        : Promise.resolve(engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage).unexpected))
        .catch(() => engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage).unchecked)
        .then(reason => {
          if (reason === undefined && toolId && !stopping) { allowed.add(toolId); respond(id, {}); }
          else {
            // Omit denials during shutdown from diagnostics because they are cleanup actions.
            if (!stopping) {
              noteFailure(tool || '알 수 없는 도구', 'app-check', 'denied', reason ?? 'denied');
              if (toolId) failedIds.add(toolId); // Avoid counting a subsequent failure update again as a tool error.
            }
            respond(id, { decision: 'deny', reason: reason ?? engineText(ENGINE_TEXT.grokWorker, input.instructionLanguage).stopping });
          }
        });
    }

    function onPermission(id: string | number, params: RecordValue) {
      const call = object(params.toolCall) ?? {};
      const toolId = text(call.toolCallId);
      const options = (Array.isArray(params.options) ? params.options : []).map(object).filter((item): item is RecordValue => Boolean(item));
      // Grant one-time permission only for reads already approved by the app. Deny the rest. Grok ends the request on denial.
      const meta = object(object(call._meta)?.['x.ai/tool']);
      const raw = object(call.rawInput) ?? {};
      let permitted = Boolean(toolId && allowed.has(toolId));
      if (permitted && (text(meta?.name) === COMMAND_TOOL || text(call.kind) === 'execute')) {
        // Allow only the exact approved command call (session, tool call ID and command text). Never reuse approval for other commands.
        const approved = toolId ? approvedCommands.get(toolId) : undefined;
        permitted = input.capabilities.shell === 'approval' && Boolean(approved) && approved!.sessionId === text(params.sessionId) && approved!.command === text(raw.command);
      }
      const pick = permitted && !stopping ? options.find(option => option.kind === 'allow_once')
        : options.find(option => option.kind === 'reject_once') ?? options.find(option => option.kind === 'reject_always');
      if (!pick || pick.kind !== 'allow_once') {
        rejected = true;
        if (!stopping) noteFailure(text(meta?.name) ?? text(call.title) ?? '알 수 없는 도구', 'app-check', 'permission-denied', 'permission request rejected');
      }
      respond(id, { outcome: typeof pick?.optionId === 'string' ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } });
    }

    const announced = new Set<string>();
    const failedIds = new Set<string>();
    /** Announced calls awaiting completion, keyed by ID with kind and name. Remove on completion notice. */
    const activityKinds = new Map<string, { kind: WorkerActivityKind; tool: string }>();
    /** First known tool name per call ID, up to 5,000 entries. meta indicates a tool label source. */
    const toolNames = new Map<string, { name: string; meta: boolean }>();
    function onUpdate(params: RecordValue) {
      if (sessionId && text(params.sessionId) && params.sessionId !== sessionId) return;
      const update = object(params.update);
      const kind = text(update?.sessionUpdate);
      if (kind === 'agent_message_chunk') {
        const body = text(object(update!.content)?.text);
        if (!body || reply.length > MAX_REPLY) return;
        if (replyBreak && reply && !reply.endsWith('\n\n')) reply += reply.endsWith('\n') ? '\n' : '\n\n';
        replyBreak = false;
        reply += body;
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        if (reply) replyBreak = true;
        const toolId = text(update!.toolCallId);
        // Report progress once per call. Skip updates still missing a title.
        if (toolId && toolId.length <= 200 && input.onActivity && !announced.has(toolId) && announced.size < 5000) {
          const title = text(update!.title) ?? text(object(object(update!._meta)?.['x.ai/tool'])?.name);
          if (title) {
            announced.add(toolId);
            const toolKind = text(update!.kind);
            const activityKind = ACP_KIND[toolKind ?? ''] ?? 'other';
            const target = acpTarget(object(update!.rawInput));
            const first = title.split('\n')[0];
            const tool = first.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '');
            input.onActivity({ id: toolId, title: `${toolKind && toolKind !== 'other' ? `${toolKind} ` : ''}${first}`.slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
              kind: activityKind, tool, ...(target ? { target } : {}), state: 'started' });
            activityKinds.set(toolId, { kind: activityKind, tool });
          }
        }
        // Remember the first known name per call ID because failure updates may omit it. Prefer tool labels over titles.
        if (toolId && toolId.length <= 200) {
          const metaName = text(object(object(update!._meta)?.['x.ai/tool'])?.name);
          const known = toolNames.get(toolId);
          if (metaName && !known?.meta && (known || toolNames.size < 5000)) toolNames.set(toolId, { name: metaName.slice(0, 100), meta: true });
          else if (!known && toolNames.size < 5000) { const title = text(update!.title); if (title) toolNames.set(toolId, { name: title.slice(0, 100), meta: false }); }
        }
        const status = text(update!.status);
        // Record failed calls in diagnostics. Stop immediately only for grep launch failures because retries would fail identically.
        // Continue on no matches, invalid patterns, target file errors, other tool failures and unknown tool names.
        // Grok 1.0.46 reports rg startup failures as completed (exit_code -1), so check completed grep updates too, once per call ID.
        if (toolId && (status === 'failed' || status === 'completed') && !failedIds.has(toolId) && failedIds.size < 5000) {
          const known = toolNames.get(toolId)?.name;
          const name = known ?? '알 수 없는 도구';
          const issue = isGrepTool(known) ? grepStartFailure({ content: update!.content, rawOutput: update!.rawOutput }) : undefined;
          if (status === 'failed' || issue) {
            failedIds.add(toolId);
            const detail = toolOutputText(update!.content, update!.rawOutput).trim();
            if (issue?.kind === 'start') {
              noteFailure(name, 'execute', 'rg-launch', issue.text);
              stop(new Error(engineText(ENGINE_TEXT.grokSearch, input.textLanguage).workerStopped(redactProviderKeys(issue.text).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''))));
            } else noteFailure(name, 'tool', 'tool-error', issue?.text || detail || 'failed');
          }
        }
        // Announce completion once for previously announced calls only. Report error even for completed calls if search startup failed or the app denied execution.
        const begun = toolId ? activityKinds.get(toolId) : undefined;
        if (toolId && begun && input.onActivity && (status === 'failed' || status === 'completed')) {
          activityKinds.delete(toolId);
          const raw = object(update!.rawOutput);
          const code = raw && Number.isSafeInteger(raw.exit_code) ? raw.exit_code as number : raw && Number.isSafeInteger(raw.exitCode) ? raw.exitCode as number : undefined;
          const output = begun.kind === 'command' ? toolOutputText(update!.content, update!.rawOutput).trim() : '';
          input.onActivity({ id: toolId, title: begun.tool, kind: begun.kind, tool: begun.tool,
            state: status === 'failed' || failedIds.has(toolId) || (begun.kind === 'command' && code !== undefined && code !== 0) ? 'error' : 'ok', ...(code !== undefined ? { exitCode: code } : {}),
            ...(output ? { outputTail: output.slice(-DELEGATION_ACTIVITY_OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, ''), ...(output.length > DELEGATION_ACTIVITY_OUTPUT_MAX ? { outputTruncated: true as const } : {}) } : {}) });
        }
        // Stop if a tool runs without app approval because grok failed open after a decision request failed.
        if (toolId && (status === 'in_progress' || status === 'completed') && !allowed.has(toolId)) {
          const name = text(object(object(update!._meta)?.['x.ai/tool'])?.name) ?? text(update!.title) ?? '알 수 없는 도구';
          stop(new Error(engineText(ENGINE_TEXT.grokSearch, input.textLanguage).workerUnapproved(name.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ''))));
        }
      }
    }

    function onMessage(raw: RecordValue) {
      const id = raw.id;
      const method = text(raw.method);
      if ((typeof id === 'number' || typeof id === 'string') && !method) {
        const entry = typeof id === 'number' ? pending.take(id) : undefined;
        if (!entry) return;
        const error = object(raw.error);
        if (error) entry.reject(Object.assign(new Error(text(error.message) ?? 'grok 오류'), { code: error.code, data: error.data }));
        else entry.resolve(raw.result);
        return;
      }
      if ((typeof id === 'number' || typeof id === 'string') && method) {
        if (method === '_x.ai/hooks/run' || method === 'x.ai/hooks/run') onHook(id, object(raw.params) ?? {});
        else if (method === 'session/request_permission') onPermission(id, object(raw.params) ?? {});
        else respondError(id, -32601, 'Lair에서 지원하지 않는 요청이야.');
        return;
      }
      if (method === 'session/update') onUpdate(object(raw.params) ?? {});
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE && !buffer.includes('\n')) { stop(new WireError(wire('wireEngine.grok.lineTooLong'), 'grok이 너무 긴 한 줄을 보냈어.')); return; }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let parsed: RecordValue | undefined;
        try { parsed = object(JSON.parse(line)); } catch { continue; }
        if (parsed) { try { onMessage(parsed); } catch (error) { stop(error instanceof Error ? error : new Error(String(error))); } }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_KEEP); });
    child.stdin.on('error', () => { /* If the child exits first, decide on close. */ });
    child.on('error', error => finish({ error: new WireError(wire('wireEngine.grok.spawnFailed', { reason: error.message }), `grok을 실행하지 못했어. ${error.message}`) }));
    // Begin descendant cleanup on exit without waiting for close, which inherited pipes can delay.
    child.on('exit', () => { void killGroup(); });
    child.on('close', code => {
      if (settled) return;
      const tail = stderr.replace(/^[\uDC00-\uDFFF]/, '').trim().split('\n').slice(-3).join('\n').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
      finish({ error: failure ?? new WireError(wire('wireEngine.grok.worker.exited', { code: String(code), tail: tail ? `\n${tail}` : '' }), `grok이 위임 작업 도중 끝났어(종료 코드 ${String(code)}).${tail ? `\n${tail}` : ''}`) });
    });

    void (async () => {
      const init = object(await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'lair', title: 'Lair', version: '0.1.0' },
      }, INIT_TIMEOUT));
      // Refuse startup without app hooks because workspace boundaries cannot be enforced.
      const hooks = object(object(object(init?.agentCapabilities)?._meta)?.['x.ai/hooks']);
      if (!Array.isArray(hooks?.blockingEvents) || !hooks!.blockingEvents.includes('pre_tool_use')) {
        throw new WireError(wire('wireEngine.grok.worker.noToolCheck'), '이 grok은 앱이 도구 호출을 확인하는 연결을 알리지 않아서 위임 작업자로 띄우지 않았어.');
      }
      if (settled) return;
      const created = object(await request('session/new', {
        cwd: input.directory, mcpServers: [], _meta: { 'x.ai/hooks': { pre_tool_use: [{ hookCallbackIds: [HOOK_ID] }] } },
      }, SESSION_TIMEOUT));
      const id = text(created?.sessionId);
      if (!id || !SESSION_ID.test(id)) throw new WireError(wire('wireEngine.grok.noSessionId'), 'grok이 대화 번호를 알리지 않았어.');
      sessionId = id;
      if (settled || stopping) return;
      // Use the session model as in the main conversation. Fail without substitution if unavailable on this account.
      const choices = object(created?.models);
      const available = Array.isArray(choices?.availableModels) ? choices!.availableModels as unknown[] : [];
      if (input.model !== 'default' && input.model !== text(choices?.currentModelId)) {
        if (available.length && !available.some(item => object(item)?.modelId === input.model)) {
          throw new WireError(wire('wireEngine.grok.worker.modelUnavailable', { model: input.model }), `이 Grok 계정에서 ${input.model} 모델을 쓸 수 없어. 설정의 위임 대상을 다시 골라 줘.`);
        }
        await request('session/set_model', { sessionId, modelId: input.model }, SESSION_TIMEOUT);
      }
      if (settled || stopping) return;
      prompted = true;
      const result = object(await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: options.rawPrompt ? input.task : workerPrompt(input) }] }));
      if (settled) return;
      const meta = object(result?._meta);
      const record = object(meta?.usage);
      if (record) {
        // Leave missing token counts unset when usage reports only cost.
        if (typeof record.inputTokens === 'number' || typeof record.outputTokens === 'number') usage = { inputTokens: count(record.inputTokens), cachedInputTokens: typeof record.cachedReadTokens === 'number' ? count(record.cachedReadTokens) : null, outputTokens: count(record.outputTokens) };
        if (typeof record.costUsdTicks === 'number' && Number.isFinite(record.costUsdTicks) && record.costUsdTicks >= 0) ticks = record.costUsdTicks;
      }
      // Use only the model name reported by usage. Result modelId names the requested session model (grok-4.7 versus actual grok-4.7-build).
      for (const name of Object.keys(object(record?.modelUsage) ?? {}).filter(item => MODEL.test(item))) models.add(name);
      const stopReason = text(result?.stopReason);
      if (stopping) { finish({ error: failure ?? abortError() }); return; }
      if (stopReason === 'end_turn') { finish({ result: { reply, ...partial() } }); return; }
      if (stopReason === 'cancelled' && rejected) throw new WireError(wire('wireEngine.grok.worker.toolRejected'), 'Grok 작업자가 허용하지 않은 도구의 권한을 물어서 grok이 작업을 끝냈어.');
      if (stopReason === 'refusal') throw new WireError(wire('wireEngine.grok.worker.refused'), 'Grok이 이 위임을 거절했어.');
      throw new WireError(stopReason ? wire('wireEngine.grok.worker.unfinished', { reason: stopReason }) : wire('wireEngine.grok.worker.unfinishedUnknown'), `Grok 작업자가 끝까지 답하지 못했어(${stopReason ?? '이유 모름'}).`);
    })().catch(error => {
      if (stopping && failure) { finish({ error: failure }); return; }
      const reason = error instanceof Error ? error : new Error(String(error));
      // On expired login give instructions instead of raw grok text. Never switch engines.
      if (/authenticat|not signed in|not logged in|log ?in required/i.test(reason.message)) {
        finish({ error: new WireError(wire('wireEngine.grok.worker.signInNeeded'), 'Lair 전용 Grok 계정에 로그인되어 있지 않아 위임 작업자를 띄우지 못했어. 설정의 엔진 칸에서 Grok에 다시 로그인해 줘.') });
        return;
      }
      // If error data contains a free quota message, include the quota window and finish with usage-limit.
      const data = (reason as { data?: unknown }).data;
      const windows = typeof data === 'string' ? grokLimitTextWindows(data) : [];
      finish({ error: windows.length ? new EngineFailure(`${reason.message} ${(data as string).trim()}`.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), 'usage-limit', undefined, undefined, windows) : reason });
    });
  });
}
