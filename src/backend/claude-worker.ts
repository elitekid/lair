import { spawnEngine, startEngine } from './engine-children';
import { WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, withPartial, type WorkerInput, type WorkerResult } from './engine-contract';
import { accessSync, constants, lstatSync } from 'node:fs';
import { lstat, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import type { Usage, WorkerActivityKind } from '../shared/contracts';
import { DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX, type Boundary, type WorkerMode } from '../shared/delegation-types';
import { MODEL, claudeWebScopeVerdict } from './claude-cli';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { engineEvents, engineLineReader } from './engine-events-native';
import { trackWorkerRun } from './worker-run';
import { localLightRun } from './local-context';
import { captureStartId, terminateProcessTree, type TerminateResult } from './process-tree';
import { attachWindowsJob } from './win-job';
import { checkWritePath } from './write-guard';
import { stderrDiagnosticTail } from './provider-accounts';
import { wire, WireError } from '../shared/i18n/wire';

type RecordValue = Record<string, unknown>;

const MAX_LINE = 8 * 1024 * 1024;
/** Retain this stderr tail and use its size to discard truncated leading diagnostic fragments. */
const STDERR_KEEP = 8 * 1024;
/** Extra wait before closing streams if close is missing after descendant cleanup. */
const CLOSE_AFTER_REAP_MS = 2_000;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function count(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
/** Last two path components. */
function tail(path: string): string { return path.split(/[\\/]/).filter(Boolean).slice(-2).join('/'); }
/** Activity title combining tool name and short target. */
function activityTitle(tool: string, input: RecordValue): string {
  let target = '';
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write') target = tail(text(input.file_path) ?? '');
  else if (tool === 'Grep' || tool === 'Glob') target = (text(input.pattern) ?? '').slice(0, 60).replace(/[\uD800-\uDBFF]$/, '');
  else if (tool === 'Bash' || tool === 'PowerShell') target = (text(input.command) ?? '').split('\n')[0].slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
  return target ? `${tool} ${target}` : tool;
}
/** Map tool names to activity kinds, defaulting to 'other'. */
const ACTIVITY_KIND: Record<string, WorkerActivityKind> = { Read: 'read', Grep: 'search', Glob: 'list', Bash: 'command', PowerShell: 'command', WebSearch: 'web', WebFetch: 'web',
  Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit' };
/** Use relative paths inside the working directory and preserve external paths. */
function relativeTo(directory: string, path: string): string {
  const rel = relative(directory, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
}
/** Tool target up to 500 characters (file, pattern and optional path, command, URL or query). */
function activityTarget(directory: string, input: RecordValue): string | undefined {
  const file = text(input.file_path) ?? text(input.notebook_path);
  const pattern = text(input.pattern);
  const where = text(input.path);
  const target = file ? relativeTo(directory, file) : pattern ? `${pattern}${where ? ` ${relativeTo(directory, where)}` : ''}` : text(input.command) ?? text(input.url) ?? text(input.query);
  return target ? target.slice(0, DELEGATION_ACTIVITY_TARGET_MAX).replace(/[\uD800-\uDBFF]$/, '') : undefined;
}
/** Extract tool_result content from strings or text arrays. Return undefined for non-text content. */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.map(object).filter((part): part is RecordValue => part?.type === 'text' && typeof part.text === 'string');
  return parts.length ? parts.map(part => part.text as string).join('\n') : undefined;
}
/** Allowed write-worker editing tools and verified path and content fields. Reject unknown fields. */
const EDIT_TOOLS: Record<string, { paths: string[]; other: string[] }> = {
  Edit: { paths: ['file_path'], other: ['old_string', 'new_string', 'replace_all'] },
  Write: { paths: ['file_path'], other: ['content'] },
  MultiEdit: { paths: ['file_path'], other: ['edits'] },
  NotebookEdit: { paths: ['notebook_path'], other: ['new_source', 'cell_id', 'cell_type', 'edit_mode', 'cell_number'] },
};
/** Extract all edit targets. Return undefined for unknown fields or missing paths. */
function editPaths(tool: string, input: RecordValue): string[] | undefined {
  const spec = EDIT_TOOLS[tool];
  if (!spec) return undefined;
  if (Object.keys(input).some(key => !spec.paths.includes(key) && !spec.other.includes(key))) return undefined;
  const paths = spec.paths.map(key => input[key]);
  return paths.every((path): path is string => typeof path === 'string' && path.length > 0) ? paths : undefined;
}
export function abortError(): Error { return Object.assign(new Error('위임 작업을 중지했어.'), { name: 'AbortError' }); }

/** Small Linux sandbox availability cache keyed by PATH. */
const SANDBOX_CACHE_MAX = 8;
const sandboxSupport = new Map<string, boolean>();
/** Check that the file exists and is executable. */
function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}
/**
 * Claude sandbox support is always available via Seatbelt on macOS.
 * Linux requires executable bubblewrap (bwrap) and socat on PATH. Other platforms including Windows lack support.
 * Use the caller's worker environment PATH and cache by that exact string.
 */
function sandboxAvailable(pathEnv: string | undefined): boolean {
  if (process.platform === 'darwin') return true;
  if (process.platform !== 'linux') return false;
  const key = pathEnv ?? '';
  const known = sandboxSupport.get(key);
  if (known !== undefined) return known;
  const folders = key.split(delimiter).filter(Boolean);
  const found = (name: string) => folders.some(folder => executable(join(folder, name)));
  const verdict = found('bwrap') && found('socat');
  if (sandboxSupport.size >= SANDBOX_CACHE_MAX) sandboxSupport.clear();
  sandboxSupport.set(key, verdict);
  return verdict;
}

/**
 * Sandboxed Bash creates an empty .claude/.cc-writes in the working directory. Unsandboxed or tool-free runs leave none.
 * Use rmdir only on empty directories when .claude was initially absent. Ignore cleanup failures.
 */
async function removeStrayClaudeFolder(directory: string): Promise<void> {
  const claude = join(directory, '.claude');
  const writes = join(claude, '.cc-writes');
  // Require two real directories. Skip cleanup on symlinks or failed checks.
  try {
    for (const path of [claude, writes]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
    }
  } catch { return; }
  try { await rmdir(writes); } catch { /* Directory may be nonempty. */ }
  try { await rmdir(claude); } catch { /* Directory may be nonempty. */ }
}
/** True only on lstat ENOENT. Broken symlinks count as present. */
function absentNoFollow(path: string): boolean {
  try { lstatSync(path); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}
/** Use path.relative to test whether tmp equals or contains root without string prefix matching. */
function sameOrAncestor(tmp: string, root: string): boolean {
  const rel = relative(tmp, root);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Report enforcement separately for each worker capability.
 * - Research uses --restricted to confine file tools to the working directory (engine-rule). The sandbox blocks shell writes and network access (os).
 *   Without a sandbox only engine read-command checks apply (engine-rule). Shell reads remain unrestricted (read.shell is none).
 *   Add app for shell requests reaching the approval channel because research always denies them. Disabled web tools are omitted (engine-rule).
 *   The app checks allowed sites (app) or leaves access unrestricted (none). Use engine-rule for research without shell capability.
 * - Generation has no tools. All fields use engine-rule.
 * - Verification allows read-only file tools (engine-rule) and prompts users for shell commands (app).
 * - Writing checks edits against copy boundaries via approval (app) and omits shell tools (engine-rule).
 */
function workerBoundary(mode: WorkerMode, options: { shell: boolean; sandboxed: boolean; channel: boolean; web: boolean; scoped: boolean }): Boundary {
  if (mode === 'check') return { read: { files: ['engine-rule'], shell: ['none'] }, write: { files: ['engine-rule'], shell: ['app'] }, shell: ['app'], network: { shell: ['app'], web: ['engine-rule'] } };
  if (mode === 'write') return { read: { files: ['engine-rule'], shell: ['engine-rule'] }, write: { files: ['app'], shell: ['engine-rule'] }, shell: ['engine-rule'], network: { shell: ['engine-rule'], web: ['engine-rule'] } };
  if (mode === 'generate') return { read: { files: ['engine-rule'], shell: ['engine-rule'] }, write: { files: ['engine-rule'], shell: ['engine-rule'] }, shell: ['engine-rule'], network: { shell: ['engine-rule'], web: ['engine-rule'] } };
  const shellMeans = options.shell && options.sandboxed ? 'os' as const : 'engine-rule' as const;
  return {
    read: { files: ['engine-rule'], shell: [options.shell ? 'none' : 'engine-rule'] },
    write: { files: ['engine-rule'], shell: [shellMeans] },
    shell: options.shell && options.channel ? [shellMeans, 'app'] : [shellMeans],
    network: { shell: [shellMeans], web: [!options.web ? 'engine-rule' : options.scoped ? 'app' : 'none'] },
  };
}

/**
 * Prefix the worker prompt with read-only and result-only instructions.
 * Grok workers use the same prompt.
 */
export function workerPrompt(input: WorkerInput): string {
  const T = engineText(ENGINE_TEXT.worker, input.instructionLanguage);
  if (input.mode === 'check') return T.prompt(T.checkHow, input.task, input.answerLanguageLine ? `${input.answerLanguageLine}\n\n` : '');
  if (input.mode === 'write') {
    const W = engineText(MORE_ENGINE_TEXT.claudeWriteWorker, input.instructionLanguage);
    return W.prompt(W.how, input.answerLanguageLine ? `${input.answerLanguageLine}\n\n` : '', input.task);
  }
  const how = input.mode !== 'research' ? T.generateHow : input.capabilities.search === false ? T.researchReadHow : T.researchHow;
  return T.prompt(how, input.task, input.answerLanguageLine ? `${input.answerLanguageLine}\n\n` : '');
}

/**
 * Run one read-only Claude worker without user settings, plugins or MCP.
 * Confine file tools to the working directory, omit session history and collect actual models from this request's calls.
 */
export async function runClaudeWorker(input: WorkerInput, binary: string, env: NodeJS.ProcessEnv): Promise<WorkerResult> {
  if (input.signal.aborted) return Promise.reject(abortError());
  if (!MODEL.test(input.model)) return Promise.reject(new WireError(wire('wireEngine.compaction.badModel'), 'Claude 모델 이름이 올바르지 않아.'));
  const write = input.mode === 'write';
  if (write && !input.writeRoot) return Promise.reject(new Error('쓰기 작업자에 사본 위치가 없어.'));
  const caps = input.capabilities;
  // Research inherits the conversation web policy, defaulting to enabled. Omit web tools when disabled.
  // Check site scope via approvals as in main turns (WebSearch allowed_domains and WebFetch host checks). No web capability means no access.
  const web = caps.web === 'policy' && input.web?.off !== true;
  const webSites = web ? input.web?.sites : undefined;
  const channel = caps.shell === 'approval' || caps.write === 'copy' || web;
  // Research must explicitly include Bash in --tools because --restricted removes command tools. Use OS sandboxing to block writes and networking when available.
  // Otherwise rely on engine read-command checks. boundary distinguishes enforcement for the same capability.
  const researchShell = caps.shell === 'read-only';
  const sandboxed = researchShell && sandboxAvailable(env.PATH);
  const boundary = workerBoundary(input.mode, { shell: researchShell, sandboxed, channel, web, scoped: Boolean(webSites?.length) });
  // Pass --settings once with web approval lists and sandbox settings merged into one JSON object.
  // Check once per worker whether .claude was absent so only new empty CLI directories are removed. Broken links count as present.
  const strayClaude = sandboxed && absentNoFollow(join(input.directory, '.claude'));
  // Bash tracks the working directory under Claude's temporary root (env.CLAUDE_CODE_TMPDIR or /tmp, e.g. /tmp/claude-<uid>).
  // Parent denials override child allowances (https://github.com/anthropics/sandbox-runtime/blob/main/src/sandbox/linux-sandbox-utils.ts).
  // Omit Node's temporary directory from denyWrite when it equals or contains that root, otherwise every command reports exit code 1.
  // Always include the working directory even in the rare case where it contains Claude's temporary root and causes the same issue.
  const nodeTmp = env.TMPDIR?.trim() || tmpdir();
  const claudeTmpRoot = env.CLAUDE_CODE_TMPDIR?.trim() || '/tmp';
  const denyWrite = sameOrAncestor(nodeTmp, claudeTmpRoot) ? [input.directory] : [input.directory, nodeTmp];
  const settings = {
    ...(input.speed === 'fast' ? { fastMode: true } : {}),
    ...(webSites?.length ? { permissions: { ask: ['WebSearch', 'WebFetch'] } } : {}),
    // failIfUnavailable requires sandbox startup per strict mode at https://code.claude.com/docs/en/sandboxing.
    ...(sandboxed ? { sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { denyWrite },
      network: { allowedDomains: [], deniedDomains: ['*'] } } } : {}),
  };
  // Derive tools from capabilities in order (Read, Glob, Grep, then Edit and Write or Bash, then web).
  const tools = [
    ...(caps.files !== 'none' ? ['Read', 'Glob', 'Grep'] : []),
    ...(caps.write === 'copy' ? ['Edit', 'Write'] : []),
    ...(caps.shell !== 'none' ? ['Bash'] : []),
    ...(web ? ['WebSearch', 'WebFetch'] : []),
  ].join(',');
  // The app approves edits in write mode. Add the copy root for workers in its subdirectories.
  const args = ['-p', '--safe-mode', '--restricted', '--strict-mcp-config',
    '--tools', tools,
    // Lightweight runs for small local contexts omit skill lists. --tools already specifies built-ins.
    ...(localLightRun(input.account?.provider) ? ['--disable-slash-commands'] : []),
    // Verification uses the main stream-json input and approval channel (--permission-prompt-tool stdio) to prompt for commands.
    // Writing routes every edit through that channel for copy boundary and .git checks without relying on acceptEdits.
    ...(channel ? ['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual'] : []),
    // Research without a channel denies calls requiring prompts. Sandbox auto-approval and read-command checks still apply.
    ...(!channel && researchShell ? ['--permission-mode', 'dontAsk'] : []),
    // Add both scoped web tools to the ask list as in main turns so every call reaches approval. Unscoped calls run directly.
    ...(Object.keys(settings).length ? ['--settings', JSON.stringify(settings)] : []),
    ...(write && input.writeRoot !== input.directory ? ['--add-dir', input.writeRoot!] : []),
    '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    ...(input.effort ? ['--effort', input.effort] : []),
    ...(input.model === 'default' ? [] : ['--model', input.model])];
  // A missing native module fails here, before a process starts.
  engineEvents();
  const child = await startEngine('claude', () => spawnEngine('claude', binary, args, { cwd: input.directory, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    // Launch every worker in a process group to clean up test servers and browsers on exit (taskkill /T on Windows).
    ...(process.platform !== 'win32' ? { detached: true } : {}) }), input.signal, abortError);
  return new Promise<WorkerResult>((resolve, reject) => {
    if (child.pid) input.onPid?.(child.pid, Date.now());
    // Immediately assign Windows workers to a Job Object for descendants. Log failures and fall back to taskkill. Skip on macOS and Linux.
    attachWindowsJob(child);
    // Record start time immediately to verify process identity during cleanup.
    const startId = captureStartId(child.pid);
    // Track descendants on macOS and Linux even when shell tools create separate process groups. terminateProcessTree ends tracking after cleanup.
    const trackKey = trackWorkerRun('claude', child.pid);
    const models = new Set<string>();
    let stderr = '';
    let reply: string | undefined;
    let failed: string | undefined;
    let usage: Usage | null = null;
    let cost: number | undefined;
    let modelCalls: number | undefined;
    const answerUsage = () => ({ usage, ...(models.size ? { models: [...models].slice(0, 8) } : {}), ...(cost !== undefined ? { costUsd: Math.round(cost * 1e6) / 1e6 } : {}) });
    // Keep the latest top-level assistant text per message ID and content index. Bound total size, avoid duplicates and join in arrival order.
    const topTexts = new Map<string, string>();
    let topLength = 0;
    let failure: Error | undefined;
    let settled = false;
    const tree = Boolean(child.pid);
    // Reuse the stop path's cleanup promise or start cleanup once on normal close. Report treeReaped in the result.
    let reaping: Promise<TerminateResult> | undefined;
    // Abort all approval controllers on timeout, exit or stop to dismiss pending cards.
    const approvals = new Set<AbortController>();
    const cancelApprovals = () => { for (const pending of [...approvals]) pending.abort(); approvals.clear(); };
    const kill = (reason: Error) => {
      failure ??= reason;
      cancelApprovals();
      // Always clean up the tree because descendants can outlive the worker.
      if (tree) { reaping ??= terminateProcessTree(child.pid, { startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null }); return; }
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* Check on close. */ }
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) try { child.kill('SIGKILL'); } catch { /* Check on close. */ } }, 3000).unref();
    };
    const seen = new Set<string>();
    // Track pending tools by ID with kind and name. Remove when completion is reported.
    const open = new Map<string, { kind: WorkerActivityKind; tool: string }>();
    const activity = (message: RecordValue) => {
      if (!input.onActivity) return;
      const content = object(message.message)?.content;
      if (!Array.isArray(content)) return;
      for (const part of content) {
        const block = object(part);
        const id = text(block?.id);
        if (block?.type !== 'tool_use' || !id || id.length > 200 || seen.has(id) || seen.size >= 5000) continue;
        seen.add(id);
        const tool = text(block.name) ?? '도구';
        const toolInput = object(block.input) ?? {};
        const kind = ACTIVITY_KIND[tool] ?? 'other';
        const target = activityTarget(input.directory, toolInput);
        open.set(id, { kind, tool });
        input.onActivity({ id, title: activityTitle(tool, toolInput), kind, tool, ...(target ? { target } : {}), state: 'started' });
      }
    };
    // Read tool_result from user messages. Omit exitCode because Claude supplies no numeric code.
    const activityEnd = (message: RecordValue) => {
      if (!input.onActivity) return;
      const content = object(message.message)?.content;
      if (!Array.isArray(content)) return;
      for (const part of content) {
        const block = object(part);
        const id = text(block?.tool_use_id);
        const started = id ? open.get(id) : undefined;
        if (block?.type !== 'tool_result' || !id || !started) continue;
        open.delete(id);
        const output = started.kind === 'command' ? resultText(block.content) : undefined;
        input.onActivity({ id, title: started.tool, kind: started.kind, tool: started.tool, state: block.is_error === true ? 'error' : 'ok',
          ...(output ? { outputTail: output.slice(-DELEGATION_ACTIVITY_OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, ''), ...(output.length > DELEGATION_ACTIVITY_OUTPUT_MAX ? { outputTruncated: true as const } : {}) } : {}) });
      }
    };
    // Verification prompts for commands, allows reads and denies other tools. Writing checks every edit path with the shared write validator.
    const respond = (value: unknown) => {
      if (child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(value)}\n`);
    };
    const answer = (requestId: string, response: unknown) => respond({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    const control = (id: string, request: RecordValue) => {
      if (request.subtype !== 'can_use_tool') {
        respond({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'unsupported' } });
        return;
      }
      const tool = text(request.tool_name) ?? '';
      const toolInput = object(request.input) ?? {};
      if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') { answer(id, { behavior: 'allow', updatedInput: toolInput }); return; }
      if (web && (tool === 'WebSearch' || tool === 'WebFetch')) {
        answer(id, webSites?.length ? claudeWebScopeVerdict(tool, toolInput, webSites, input.instructionLanguage) : { behavior: 'allow', updatedInput: toolInput });
        return;
      }
      // Deny research shell calls lacking sandbox auto-approval before command dispatch regardless of onApproval.
      if (caps.shell === 'read-only' && (tool === 'Bash' || tool === 'PowerShell')) {
        answer(id, { behavior: 'deny', message: 'Lair: commands that change files or reach the network are not allowed for this research worker.' });
        return;
      }
      if (caps.write === 'copy') {
        const paths = editPaths(tool, toolInput);
        if (!paths || !input.writeRoot) { answer(id, { behavior: 'deny', message: 'Lair: this tool or its input is not allowed for this worker.' }); return; }
        const root = input.writeRoot;
        void (async () => {
          for (const path of paths) {
            const verdict = await checkWritePath(root, input.directory, path);
            if (!verdict.ok) { answer(id, { behavior: 'deny', message: `Lair: ${path}: ${verdict.reason}` }); return; }
          }
          answer(id, { behavior: 'allow', updatedInput: toolInput });
        })().catch(() => answer(id, { behavior: 'deny', message: 'Lair: could not verify the write path.' }));
        return;
      }
      const command = text(toolInput.command);
      if (caps.shell !== 'approval' || (tool !== 'Bash' && tool !== 'PowerShell') || !command?.trim() || command.length > 65536 || !input.onApproval) {
        answer(id, { behavior: 'deny', message: 'Lair: this tool is not available to this worker.' });
        return;
      }
      const useId = text(request.tool_use_id);
      const reason = text(toolInput.description)?.slice(0, 20000).replace(/[\uD800-\uDBFF]$/, '');
      const controller = new AbortController();
      approvals.add(controller);
      const abort = () => controller.abort();
      input.signal.addEventListener('abort', abort, { once: true });
      Promise.resolve().then(() => input.onApproval!({ kind: 'command', ...(useId && useId.length <= 200 ? { itemId: useId } : {}), command, cwd: input.directory, ...(reason ? { reason } : {}), signal: controller.signal }))
        .catch((): 'decline' => 'decline')
        .then(decision => {
          input.signal.removeEventListener('abort', abort);
          approvals.delete(controller);
          answer(id, decision === 'accept' ? { behavior: 'allow', updatedInput: toolInput } : { behavior: 'deny', message: 'Lair: the user declined this command.' });
        });
    };
    const deadline = setTimeout(() => kill(new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000))), input.timeoutMs);
    const onAbort = () => kill(abortError());
    input.signal.addEventListener('abort', onAbort, { once: true });
    const line = (raw: string) => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(raw)); } catch { return; }
      if (!message) return;
      if (message.type === 'control_request') {
        const id = typeof message.request_id === 'string' ? message.request_id : undefined;
        const request = object(message.request);
        if (channel && id && id.length <= 200 && request) control(id, request);
        return;
      }
      if (message.type === 'assistant') {
        activity(message);
        // Collect partial text only from top-level messages, excluding nested calls with parent_tool_use_id.
        if (message.parent_tool_use_id === undefined || message.parent_tool_use_id === null) {
          const body = object(message.message);
          const key = text(body?.id) ?? `n${topTexts.size}`;
          const parts: unknown[] = Array.isArray(body?.content) ? body?.content as unknown[] : [];
          // Growing blocks repeat. Overwrite by message ID and content index to avoid scanning arrays with includes.
          parts.forEach((part, index) => {
            const piece = object(part);
            const value = piece?.type === 'text' ? text(piece.text) : undefined;
            const slot = `${key}:${index}`;
            if (!value) return;
            // Truncate to remaining capacity (limit minus total plus previous length for this key). At capacity only bounded replacements are allowed.
            const existing = topTexts.get(slot)?.length ?? 0;
            const clipped = value.slice(0, Math.max(0, WORKER_PARTIAL_REPLY_MAX - topLength + existing)).replace(/[\uD800-\uDBFF]$/, '');
            if (!clipped) return;
            topLength += clipped.length - existing;
            topTexts.set(slot, clipped);
          });
        }
        const model = object(message.message)?.model;
        // Exclude '<synthetic>' messages generated by Claude Code for limits and API errors from actual models.
        if (typeof model === 'string' && model && model !== '<synthetic>' && model.length <= 200 && models.size < 20) models.add(model);
      } else if (message.type === 'user') {
        activityEnd(message);
      } else if (message.type === 'result') {
        const raw = object(message.usage);
        if (raw && (typeof raw.input_tokens === 'number' || typeof raw.output_tokens === 'number')) {
          usage = { inputTokens: count(raw.input_tokens) + count(raw.cache_creation_input_tokens) + count(raw.cache_read_input_tokens),
            cachedInputTokens: typeof raw.cache_read_input_tokens === 'number' ? count(raw.cache_read_input_tokens) : null, outputTokens: count(raw.output_tokens),
            ...(typeof raw.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: count(raw.cache_creation_input_tokens) } : {}) };
        }
        if (typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) cost = message.total_cost_usd;
        if (typeof message.num_turns === 'number' && Number.isSafeInteger(message.num_turns) && message.num_turns >= 0) modelCalls = message.num_turns;
        if (message.is_error === true || message.subtype !== 'success') failed = typeof message.result === 'string' && message.result ? message.result : String(message.subtype ?? '');
        else if (typeof message.result === 'string') {
          reply = message.result;
          // A stop, timeout or earlier failure already decided this run, so a late result is not an answer.
          if (!failure && failed === undefined) input.onAnswer?.({ reply, ...answerUsage() });
        }
        // For verification, writing and web research, close input on result to let the worker exit.
        if (channel) { try { child.stdin.end(); } catch { /* Check on close. */ } }
      }
    };
    // Keep only result lines and enforce a separate timeout without an aggregate output cap.
    const lines = engineLineReader({ limit: MAX_LINE, unfinishedOnly: true, line,
      over: () => kill(new WireError(wire('wireEngine.worker.lineOverLimit'), '위임 작업 응답 한 줄이 처리 한도를 넘었어.')) });
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: Buffer) => lines.feed(chunk));
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_KEEP); });
    child.stdin.on('error', () => { /* If the child exits first, check on close. */ });
    child.on('error', error => kill(error));
    // Start descendant cleanup on exit because inherited stdout or stderr can delay close. Report after close or a short timeout.
    let closed = false;
    let onClosed = () => {};
    child.on('exit', code => {
      if (settled) return;
      if (tree) reaping ??= terminateProcessTree(child.pid, { startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
      void (reaping ?? Promise.resolve(undefined)).then(async () => {
        if (!closed) {
          const timer = new Promise<void>(resolve => { const handle = setTimeout(resolve, CLOSE_AFTER_REAP_MS); handle.unref(); });
          await Promise.race([new Promise<void>(resolve => { onClosed = resolve; }), timer]);
        }
        if (settled) return;
        // If close is still missing after cleanup, close streams and report. Late output may be lost.
        if (!closed) { try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* Already closed. */ } }
        finish(code);
      });
    });
    child.on('close', code => { closed = true; onClosed(); finish(code); });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cancelApprovals();
      clearTimeout(deadline);
      input.signal.removeEventListener('abort', onAbort);
      lines.flush();
      const done = { ...answerUsage(),
        boundary, usageScope: 'claude-result-v1', ...(modelCalls !== undefined ? { modelCalls } : {}) };
      const partialReply = [...topTexts.values()].join('\n\n').slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '');
      const partial = { ...done, ...(partialReply ? { partialReply } : {}) };
      // Reap descendants such as test servers even on success via process groups on macOS and Linux or Windows Job Objects. Reuse pending cleanup. terminateProcessTree verifies start time.
      if (tree) reaping ??= terminateProcessTree(child.pid, { startId, trackKey, owned: () => child.exitCode === null && child.signalCode === null });
      void (reaping ?? Promise.resolve(undefined)).then(async cleanup => {
        if (strayClaude) await removeStrayClaudeFolder(input.directory);
        // treeReaped is true for verified cleanup, false for remaining descendants or failed checks, null for unchecked signals (always on macOS and Linux). Omitted means no cleanup.
        const mark = cleanup ? { treeReaped: cleanup.reaped } : {};
        // Record exit code, signal and last 500 stderr characters for delegation history when error text is empty.
        const stderrTail = stderrDiagnosticTail(stderr, STDERR_KEEP);
        if (failure) { reject(withPartial(Object.assign(failure, { exitCode: code, signal: child.signalCode, ...(stderrTail ? { stderr: stderrTail } : {}) }), partial, mark)); return; }
        if (failed !== undefined) { reject(withPartial(new WireError(failed ? wire('wireEngine.worker.failed', { reason: failed.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') }) : wire('wireEngine.worker.failedNoReason'), `위임 작업이 실패했어. ${failed.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') || '실패'}`), partial, mark)); return; }
        if (reply === undefined) {
          const tail = stderrTail.split('\n').slice(-3).join('\n');
          reject(withPartial(new WireError(wire('wireEngine.worker.noResult', { code: String(child.signalCode ?? code), tail: tail ? `\n${tail}` : '' }), `위임 작업이 결과 없이 끝났어(종료 코드 ${String(child.signalCode ?? code)}).${tail ? `\n${tail}` : ''}`), partial, mark));
          return;
        }
        const result: WorkerResult & { treeReaped?: boolean | null } = { reply, ...done, ...mark };
        resolve(result);
      });
    };
    if (channel) {
      // Send one stream-json user message and keep input open until the result.
      respond({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: workerPrompt(input) }] }, parent_tool_use_id: null, session_id: '' });
    } else child.stdin.end(workerPrompt(input));
  });
}
