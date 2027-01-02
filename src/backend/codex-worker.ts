import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexAppServer } from './codex-app-server';
import { WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, withPartial, type WorkerInput, type WorkerPartial, type WorkerResult } from './engine-contract';
import type { SessionWebPolicy, WorkerActivityKind, WorkerMode } from '../shared/contracts';
import { DELEGATION_ACTIVITY_OUTPUT_MAX, DELEGATION_ACTIVITY_TARGET_MAX, type Boundary } from '../shared/delegation-types';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { normalizeSites } from '../shared/web-sources';
import { checkWritePath } from './write-guard';

/** Usage scope recorded by this adapter: worker thread total tokenUsage minus its starting value. */
const CODEX_USAGE_SCOPE = 'codex-thread-v1';
/** Look for Codex truncation markers (`…N tokens truncated…`, `N bytes omitted`) in the last 600 characters. App-server events lack a truncation field. */
const OUTPUT_TRUNCATED_MARK = /tokens truncated|bytes omitted/;

/** Map activity types to WorkerActivityKind. Use the command action (read, search, list) when present. */
const ACTIVITY_KIND: Record<'command' | 'file-change' | 'web-search' | 'tool', WorkerActivityKind> = {
  command: 'command', 'file-change': 'edit', 'web-search': 'web', tool: 'other',
};
/** Map activity types to tool names. For tool events the title is the name, so omit them here. */
const ACTIVITY_TOOL: Record<'command' | 'file-change' | 'web-search', string> = {
  command: 'commandExecution', 'file-change': 'fileChange', 'web-search': 'webSearch',
};

/**
 * Codex worker boundaries by mode, based on sandbox and approval settings in codex-app-server.ts.
 * Codex wraps the shell on macOS, Linux and Windows, so mark the sandbox as os (Windows verification pending).
 * - research: readOnly sandboxPolicy with networkAccess false. Decline approvals. readOnly does not limit read scope (upstream rejects restricted reads).
 *   Codex reads via the shell and has no separate file reader, so neither read.files nor read.shell can be blocked (none).
 *   web_search controls web access (disabled or allowed_domains). Domain limits apply only to search results and cannot block opening pages.
 * - generate: approvalPolicy never and shell_tool false leave no shell. The readOnly sandbox blocks file changes. Web access is off.
 * - check: run in the original folder under the session approval policy. Mark writes and shell as app because untrusted requests go to the app for command approval or file change rejection.
 *   With full approval, dangerFullAccess sends no approval requests and app decisions automatically allow access.
 * - write: workspaceWrite limits writes to the copy and the run's own temp folder and disables networking. The OS enforces this. Only file changes submitted for approval, such as patches outside the copy, reach write-guard (app).
 */
function workerBoundary(mode: WorkerMode, web: SessionWebPolicy | undefined): Boundary {
  if (mode === 'research') {
    const webMeans = web?.off === true ? ['engine-rule' as const] : normalizeSites(web?.sites)?.length ? ['engine-rule' as const] : ['none' as const];
    return { read: { files: ['none'], shell: ['none'] }, write: { files: ['os'], shell: ['os'] }, shell: ['os', 'app'], network: { shell: ['os'], web: webMeans } };
  }
  if (mode === 'generate') {
    return { read: { files: ['engine-rule'], shell: ['engine-rule'] }, write: { files: ['os'], shell: ['os'] }, shell: ['engine-rule'], network: { shell: ['os'], web: ['engine-rule'] } };
  }
  if (mode === 'check') {
    return { read: { files: ['none'], shell: ['none'] }, write: { files: ['app'], shell: ['app'] }, shell: ['app'], network: { shell: ['app'], web: ['engine-rule'] } };
  }
  return { read: { files: ['none'], shell: ['none'] }, write: { files: ['os', 'app'], shell: ['os'] }, shell: ['os'], network: { shell: ['os'], web: ['engine-rule'] } };
}

export function abortError(): Error {
  return Object.assign(new Error('위임 작업을 중지했습니다.'), { name: 'AbortError' });
}

/** Temporary sessions use read-only access for research and generation, writes to the copy and a temp folder for write, and session approvals in the original folder for checks. args and apiKey come from the selected account or the default account. Both external stops and overall deadlines use the shared runner's interrupt and exit wait. */
export async function runCodexWorker(input: WorkerInput, binary: string, env: NodeJS.ProcessEnv, args: string[] = [], apiKey?: string): Promise<WorkerResult> {
  const { mode } = input;
  if (mode === 'write' && !input.writeRoot) throw new Error('쓰기 작업자에 사본 위치가 없습니다.');
  if (input.signal.aborted) throw Object.assign(abortError(), { partial: { usage: null } });
  const controller = new AbortController();
  const announced = new Set<string>();
  const finished = new Set<string>();
  let stopReason: Error | undefined;
  // instructionSources paths from thread/start. Leave unset if no event arrived (unknown), or use [] for an observed empty list.
  let rulesLoaded: string[] | undefined;
  // Only workers with web capability policy inherit session web settings (off if absent). The same webArgs as the main session limit searches.
  const web: SessionWebPolicy = input.capabilities.web === 'policy' && input.web ? input.web : { off: true };
  const boundary = workerBoundary(mode, web);
  const stop = (reason: Error) => {
    stopReason ??= reason;
    controller.abort();
  };
  const onAbort = () => stop(abortError());
  input.signal.addEventListener('abort', onAbort, { once: true });
  if (input.signal.aborted) onAbort();
  // Set a deadline for the entire run, including MCP configuration reads, independently of RPC response timeouts.
  const deadline = setTimeout(() => stop(new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000))), input.timeoutMs);
  let scratch: string | undefined;
  try {
    // A write worker gets its own empty temp folder. Without one it points TMPDIR at the copy, and what its tools leave there becomes part of the change.
    // Node's compile cache stays off in case it does so anyway.
    if (mode === 'write') {
      scratch = await mkdtemp(join(tmpdir(), 'lair-write-'));
      // Windows reads TEMP and TMP, and names in any letter case. Replace all three, or the sandbox opens the user's temp folder.
      env = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(TMPDIR|TEMP|TMP)$/i.test(key))),
        TMPDIR: scratch, TEMP: scratch, TMP: scratch, NODE_DISABLE_COMPILE_CACHE: '1' };
    }
    const id = `worker-${randomUUID()}`;
    const T = engineText(ENGINE_TEXT.worker, input.instructionLanguage);
    const M = engineText(MORE_ENGINE_TEXT.codexWorker, input.instructionLanguage);
    const languageLine = input.answerLanguageLine ? `${input.answerLanguageLine}\n\n` : '';
    const prompt = mode === 'write' ? M.writePrompt(M.writeHow, languageLine, input.task)
      // For web research, put web guidance after the task. With guidance only in the preamble, low-effort models sometimes claimed web access was unavailable without calling a tool.
      : T.prompt(mode === 'check' ? T.checkHow : mode === 'generate' ? M.generateHow : M.readHow,
        web.off !== true ? `${input.task}\n\n${T.webHow}` : input.task, languageLine);
    const writeRoot = input.writeRoot;
    // For writes, approve file changes only if every path, including move destinations, passes shared checks for copy boundaries, links and .git.
    // With on-request, commands run without approval inside workspaceWrite (writes only to the copy and its own temp folder, read-only .git, no network).
    // Only requests to leave the sandbox (require_escalated), commands flagged as dangerous and Windows runs without isolation require command approval.
    // Reject them because approval could allow unsandboxed execution.
    // Limitation: execpolicy allow rules in ~/.codex may run commands outside the sandbox without approval. No official setting to disable this was found.
    // The shell capability controls command approval. For approval, use the pending delegation approval response verbatim. Otherwise always decline.
    // Only write mode allows file changes after path checks. Always decline them for checks, research and generation.
    const shell = input.capabilities.shell;
    const onApproval = async (request: Parameters<NonNullable<WorkerInput['onApproval']>>[0]): Promise<'accept' | 'decline' | 'cancel'> => {
      if (request.kind === 'command') {
        if (shell === 'approval') return input.onApproval ? input.onApproval(request) : 'decline';
        return 'decline';
      }
      if (mode === 'write' && writeRoot && request.kind === 'file-change') {
        const paths = request.targets?.paths;
        if (!paths?.length) return 'decline';
        for (const path of paths) {
          if (typeof path !== 'string' || !(await checkWritePath(writeRoot, input.directory, path)).ok) return 'decline';
        }
        return 'accept';
      }
      return 'decline';
    };
    const result = await runCodexAppServer({
      requestId: id, attemptId: id, projectPath: input.directory, model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.speed ? { speed: input.speed } : {}),
      approval: mode === 'write' ? 'workspace' : mode === 'check' ? input.approval ?? 'ask' : 'ask',
      ephemeral: true, codexUserMcp: false,
      web,
      instructionLanguage: input.instructionLanguage,
      textLanguage: input.textLanguage,
      prompt, signal: controller.signal,
      onEvent: event => {
        // Store instruction files in rulesLoaded. An empty list also produces an event, so preserve it as [].
        if (event.kind === 'rules') { rulesLoaded = event.files.map(file => file.path); return; }
        // Workers receive no app progress history. Report only command and file items, once per ID at start and once at completion (any state other than in progress).
        if (event.kind === 'activity-dropped') { input.onActivityDropped?.(); return; }
        if (event.kind !== 'activity' || !input.onActivity) return;
        const { id, kind, title, action, status, exitCode, detail, truncated } = event.activity;
        if (kind !== 'command' && kind !== 'file-change' && kind !== 'tool' && kind !== 'web-search') return;
        const shown = title.split('\n')[0].slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
        const activityKind: WorkerActivityKind = kind === 'command' && action ? action : ACTIVITY_KIND[kind];
        const tool = kind === 'tool' ? title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : ACTIVITY_TOOL[kind];
        const target = kind === 'tool' ? undefined : title.slice(0, DELEGATION_ACTIVITY_TARGET_MAX).replace(/[\uD800-\uDBFF]$/, '');
        if (!announced.has(id)) {
          if (announced.size >= 5000) return;
          announced.add(id);
          input.onActivity({ id, title: shown, kind: activityKind, tool, ...(target ? { target } : {}), state: 'started' });
        }
        if (status === 'running' || finished.has(id)) return;
        finished.add(id);
        const output = kind === 'command' && detail ? detail.slice(-DELEGATION_ACTIVITY_OUTPUT_MAX).replace(/^[\uDC00-\uDFFF]/, '') : undefined;
        input.onActivity({ id, title: shown, kind: activityKind, tool, state: status === 'completed' ? 'ok' : status === 'failed' ? 'error' : 'unknown',
          ...(typeof exitCode === 'number' && kind === 'command' ? { exitCode } : {}),
          ...(output ? { outputTail: output, ...(truncated || (detail?.length ?? 0) > DELEGATION_ACTIVITY_OUTPUT_MAX || OUTPUT_TRUNCATED_MARK.test(output.slice(-600).replace(/^[\uDC00-\uDFFF]/, '')) ? { outputTruncated: true as const } : {}) } : {}) });
      },
      onApproval,
    }, binary, env, args, apiKey, { worker: true, workerMode: mode, ...(shell === 'none' ? { shellOff: true } : {}), ...(mode === 'write' ? { writeRoot } : {}), ...(input.onPid ? { onPid: input.onPid } : {}),
      onAnswer: answer => { if (!stopReason) input.onAnswer?.(answer); } });
    const partial = { usage: result.usage, ...(result.models?.length ? { models: result.models } : {}) };
    // Pass through tree cleanup fields only when present. Absence means no cleanup ran.
    const reaped = (result as { treeReaped?: boolean | null }).treeReaped;
    const mark = reaped !== undefined ? { treeReaped: reaped } : {};
    // If a stop or timeout preceded completion, include the accumulated reply as received text. The catch below adds boundary and scope markers.
    if (stopReason) throw withPartial(stopReason, { ...partial, ...(result.reply ? { partialReply: result.reply.slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}) }, mark);
    return { reply: result.reply, ...partial, ...mark, boundary, usageScope: CODEX_USAGE_SCOPE, ...(rulesLoaded ? { rulesLoaded } : {}) };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    // Preserve partial data from the shared runner (usage, models, partialReply) and add boundaries, scope and instruction files.
    const partial: WorkerPartial = (failure as Error & { partial?: WorkerPartial }).partial ?? { usage: null };
    // Never mask unknown termination or engine failure with a stop or timeout, and do not retry.
    // When converting an error to a stop or timeout, copy any tree cleanup fields from the original error.
    const original = (failure as Error & { treeReaped?: boolean | null }).treeReaped;
    const mark = original !== undefined ? { treeReaped: original } : {};
    const target = failure.name === 'AbortError' && stopReason ? stopReason : failure;
    // Preserve any partial text already attached to stopReason when converting to a stop or timeout.
    const carried = target === failure ? {} : (target as Error & { partial?: WorkerPartial }).partial ?? {};
    throw withPartial(target, { ...carried, ...partial, boundary, usageScope: CODEX_USAGE_SCOPE, ...(rulesLoaded ? { rulesLoaded } : {}) }, mark);
  } finally {
    clearTimeout(deadline);
    input.signal.removeEventListener('abort', onAbort);
    // A leftover folder is harmless, so a failed removal does not fail the run.
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
