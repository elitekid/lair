// Launch one agy worker process per delegation under the account HOME.
// Serialize startup from writing research, generate, write or check permissions to settings.json until agy has read them (launchAgy).
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKER_PARTIAL_REPLY_MAX, WorkerTimeoutError, withPartial, type WorkerInput, type WorkerPartial, type WorkerResult } from './engine-contract';
import type { Usage } from '../shared/contracts';
import type { Boundary } from '../shared/delegation-types';
import type { WorkerModeId } from '../shared/role-policy';
import { workerPrompt } from './claude-worker';
import { LOCATE_RUN_BUDGET_MS } from './engine-locate';
import { agyMcpKey, agyRulePath, findAgyBinaryForRun, prepareAgyHome, removeAgyMcp, rulesFor, type AgyRules } from './agy-home';
import { agyFileTools } from './agy-file-tools';
import { startAppMcpHttp, type AppMcpHttp } from './app-mcp-http';
import { wire, WireError } from '../shared/i18n/wire';
import { AGY_STDERR_KEEP, agyActivityKind, deniedNote, launchAgy } from './agy-stream';
import type { AgyDenied, AgyResult, AgyStepUsage, AgyUsage } from './engine-rpc-native';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { stderrDiagnosticTail } from './provider-accounts';

export const AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
export const AGY_SUFFIX = new RegExp(`-(${AGY_EFFORTS.join('|')})$`);

export function agyModelArgs(model: string, effort?: string): string[] {
  if (model === 'default') return [];
  const args = ['--model', model];
  if (effort && AGY_EFFORTS.includes(effort) && !AGY_SUFFIX.test(model)) args.push('--effort', effort);
  return args;
}

const MODEL = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;
const CHECK_FULL_ONLY = 'agy 는 명령마다 묻지 못해 전체 허용 대화에서만 실제 확인을 맡을 수 있습니다.';
const NOT_SIGNED_IN = /please (log|sign) in|not signed in|not authenticated/i;

/** Usage comes from the final result when present, otherwise from summed step usage. */
const USAGE_SCOPE = 'agy-result-v1';
/** Maximum number of steps tracked for usage. */
const MAX_STEP_USAGE = 5000;

function abortError(): Error { return Object.assign(new WireError(wire('wireExtra.agy.workerStopped'), '위임 작업을 중지했습니다.'), { name: 'AbortError' }); }
const notSignedInError = (): Error => new WireError(wire('wireExtra.agy.workerNotSignedIn'), 'Lair 전용 Antigravity 계정에 로그인되어 있지 않아 위임 작업자를 띄우지 못했습니다. 설정의 엔진 칸에서 로그인해 주세요.');

/**
 * Worker boundaries by capability. rulesFor in agy-home.ts writes mode-specific allow and deny rules to settings.json.
 * Research also uses --mode plan. Research, write and check leave read_file unrestricted, so read scope is unenforced (none).
 * Generation denies even read_file. Checks require full access since commands cannot prompt individually or restrict reads, writes or networking (none).
 * Only research with chat web access enables read_url. Site scope remains unenforced (none).
 */
function workerBoundary(mode: WorkerModeId, web: boolean): Boundary {
  if (mode === 'research') return { read: { files: ['none'], shell: ['engine-rule'] }, write: { files: ['engine-rule'], shell: ['engine-rule'] }, shell: ['engine-rule'],
    network: { shell: ['engine-rule'], web: web ? ['none'] : ['engine-rule'] } };
  if (mode === 'check') return { read: { files: ['none'], shell: ['none'] }, write: { files: ['engine-rule'], shell: ['none'] }, shell: ['none'],
    network: { shell: ['none'], web: ['engine-rule'] } };
  if (mode === 'write') return { read: { files: ['none'], shell: ['engine-rule'] }, write: { files: ['engine-rule'], shell: ['engine-rule'] }, shell: ['engine-rule'],
    network: { shell: ['engine-rule'], web: ['engine-rule'] } };
  return { read: { files: ['engine-rule'], shell: ['engine-rule'] }, write: { files: ['engine-rule'], shell: ['engine-rule'] }, shell: ['engine-rule'],
    network: { shell: ['engine-rule'], web: ['engine-rule'] } };
}

function toUsage(usage: AgyUsage | undefined): Usage | null {
  // agy's output_tokens already includes thinking_tokens (total_tokens is input plus output).
  // agy's input_tokens leaves cache reads out, while the app's input includes them.
  return usage ? { inputTokens: usage.inputTokens + usage.cacheReadTokens, cachedInputTokens: usage.cacheReadTokens, outputTokens: usage.outputTokens } : null;
}

export function agyUsage(result: AgyResult | undefined): Usage | null {
  return toUsage(result?.usage);
}

/** Total of the latest usage per step ID, or null without any. */
export function agyStepsUsage(steps: ReadonlyMap<string, AgyUsage>): Usage | null {
  if (!steps.size) return null;
  const sum: AgyUsage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0 };
  for (const step of steps.values()) {
    sum.inputTokens += step.inputTokens; sum.outputTokens += step.outputTokens; sum.thinkingTokens += step.thinkingTokens; sum.cacheReadTokens += step.cacheReadTokens;
  }
  return toUsage(sum);
}

/** Success values are unspecified. Detect failure only from error or failure-like status text. */
export function agyFailed(result: AgyResult): boolean {
  return Boolean(result.error) || /^(error|fail|cancel|abort|timeout)/i.test(result.status);
}

/**
 * Run one agy worker. Research uses --mode plan and denies writes and commands. Generation denies reads, writes and commands in an empty disposable directory.
 * Write mode permits writes only inside the copy except .git. Checks allow commands, deny write tools and require full access.
 */
export async function runAgyWorker(input: WorkerInput, dataDir: string): Promise<WorkerResult> {
  const startedAt = Date.now();
  if (input.signal.aborted) throw abortError();
  if (input.model !== 'default' && !MODEL.test(input.model)) throw new WireError(wire('wireExtra.agy.badModel'), 'agy 모델 이름이 올바르지 않습니다.');
  if (input.mode === 'write' && !input.writeRoot) throw new WireError(wire('wireExtra.agy.noWriteRoot'), '쓰기 작업자에 사본 위치가 없습니다.');
  if (input.mode === 'check' && input.approval !== 'full') throw new WireError(wire('wireExtra.agy.checkFullOnly'), CHECK_FULL_ONLY);

  // Retry discovery for the shorter of five seconds or the remaining worker time. Time out if none remains.
  const budget = Math.min(LOCATE_RUN_BUDGET_MS, input.timeoutMs - (Date.now() - startedAt));
  if (budget <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
  const binary = await findAgyBinaryForRun(input.signal, abortError, budget);
  if (input.signal.aborted) throw abortError();
  const prepared = await prepareAgyHome(dataDir, input.account);
  if (input.signal.aborted) throw abortError();
  let cwd = input.directory;
  let temporary: string | undefined;
  let rules: AgyRules;
  const modeArgs: string[] = [];
  const serverName = input.mode === 'research' || input.mode === 'write' ? `lair_files_${agyMcpKey()}` : undefined;
  const mcpNames = serverName ? [serverName] : [];
  let filesRoot: string | undefined;
  let door: AppMcpHttp | undefined;
  try {
    if (input.mode === 'research') {
      // Inherit chat web policy. Block reads if off or missing. Recheck the delegation's rejection of unenforceable site restrictions.
      if (input.web?.off !== true && input.web?.sites?.length) throw new WireError(wire('wireExtra.agy.webSitesUnsupported'), '이 엔진은 웹 검색의 사이트 범위를 지원하지 않습니다. 사이트 범위를 비우거나 다른 엔진을 고르세요.');
      // If a path contains unsupported rule characters such as *, continue research without an explicit read grant.
      const root = await agyRulePath(cwd).catch(() => undefined);
      filesRoot = root ?? await realpath(cwd);
      rules = rulesFor('research', { root, mcp: mcpNames, web: Boolean(input.web) && input.web!.off !== true, caps: input.capabilities });
      modeArgs.push('--mode', 'plan');
    } else if (input.mode === 'generate') {
      temporary = await mkdtemp(join(tmpdir(), 'lair-agy-gen-'));
      cwd = await realpath(temporary);
      rules = rulesFor('generate');
    } else if (input.mode === 'write') {
      filesRoot = await agyRulePath(input.writeRoot!);
      rules = rulesFor('write', { root: filesRoot, mcp: mcpNames, caps: input.capabilities });
    } else {
      // Checks allow commands and deny write tools without --dangerously-skip-permissions.
      rules = rulesFor('check', { caps: input.capabilities });
    }
    if (serverName && filesRoot) door = await startAppMcpHttp(agyFileTools(filesRoot, await realpath(cwd), input.instructionLanguage), { serverName });
    const mcp = door && serverName ? [{ name: serverName, url: door.url, authorization: door.authorization }] : undefined;
    const fileHint = serverName ? `\n\n${engineText(ENGINE_TEXT.agyFiles, input.instructionLanguage).instruction(serverName)}` : '';
    const argsFor = (prompt: string) => [`-p=${prompt}${fileHint}`, '--output-format', 'stream-json', ...agyModelArgs(input.model, input.effort),
      ...modeArgs];
    let args = argsFor(workerPrompt(input));

    let reply = '';
    let conversationModel: string | undefined;
    let conversationId: string | undefined;
    // In print mode agy ends the turn when it auto-denies a tool it would have to ask about (in research, a read outside the folder),
    // so no text follows that tool. The same conversation is then continued, once.
    let textSinceTool = false;
    let resumed = false;
    let earlierDenied: AgyDenied[] = [];
    /** Text of the cut run, kept for partial results in case the continuation stops before writing any. */
    let earlierReply = '';
    let unreaped = false;
    const cutByDenial = (result: AgyResult) => !resumed && !textSinceTool && result.denied.length > 0 && conversationId !== undefined;
    const answerOf = (result: AgyResult) => {
      const note = deniedNote([...earlierDenied, ...result.denied], input.textLanguage);
      const body = (result.response || reply).trim();
      return { reply: note ? `${body}${body ? '\n\n' : ''}${note}` : body, usage: agyUsage(result), ...(conversationModel ? { models: [conversationModel] } : {}) };
    };
    const announced = new Set<string>();
    /** Latest usage per step ID, summed only if the final result is missing. */
    const stepUsages = new Map<string, AgyUsage>();
    let timedOut = false;
    const boundary = workerBoundary(input.mode, input.capabilities.web === 'policy' && Boolean(input.web) && input.web!.off !== true);
    const noteStepUsage = (step: AgyStepUsage | undefined) => { if (step && (stepUsages.has(step.id) || stepUsages.size < MAX_STEP_USAGE)) stepUsages.set(step.id, step.usage); };
    /** Prefer final result usage, then step totals, then null if neither arrived. */
    const usageSoFar = (result?: AgyResult): Usage | null => result?.usage ? agyUsage(result) : agyStepsUsage(stepUsages);
    /** On failure, cancellation or timeout, include usage, boundaries and up to WORKER_PARTIAL_REPLY_MAX characters of partial text. Prefer final response over accumulated text_delta. This text is incomplete. */
    const partialOf = (result?: AgyResult): WorkerPartial => {
      const received = result?.response?.trim() ? result.response : reply.trim() ? reply : earlierReply;
      return { ...(received.trim() ? { partialReply: received.slice(0, WORKER_PARTIAL_REPLY_MAX).replace(/[\uD800-\uDBFF]$/, '') } : {}), usage: usageSoFar(result), boundary, usageScope: USAGE_SCOPE };
    };
    // Check for cancellation during executable, HOME and path setup before creating the internal controller and forward it again just after creation.
    if (input.signal.aborted) throw abortError();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    input.signal.addEventListener('abort', onAbort, { once: true });
    if (input.signal.aborted) controller.abort();
    // Include setup in the timeout.
    const left = input.timeoutMs - (Date.now() - startedAt);
    if (left <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
    const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, left);
    try {
      for (;;) {
        let run;
        try {
          run = await launchAgy({
            binary, args, cwd, env: prepared.env, home: prepared.home, rules, mcp, signal: controller.signal,
            onSpawn: (pid, at) => input.onPid?.(pid, at),
            onEvent: event => {
              if (event.kind === 'init') { conversationModel = event.model ?? conversationModel; conversationId = event.conversationId ?? conversationId; }
              else if (event.kind === 'text') { reply += event.delta; textSinceTool ||= event.delta.trim().length > 0; noteStepUsage(event.stepUsage); }
              else if (event.kind === 'usage') noteStepUsage(event.stepUsage);
              else if (event.kind === 'result' && !timedOut && !input.signal.aborted && !agyFailed(event.result) && !cutByDenial(event.result)) input.onAnswer?.(answerOf(event.result));
              else if (event.kind === 'tool') {
                textSinceTool = false;
                noteStepUsage(event.stepUsage);
                if (input.onActivity && !announced.has(event.id) && announced.size < 5000) {
                  announced.add(event.id);
                  // The agy event parser strips the per-run suffix from server.tool.
                  if (mcp && event.name === 'call_mcp_tool' && (event.target === 'lair_files.list_files' || event.target === 'lair_files.search_files')) {
                    const tool = event.target.slice('lair_files.'.length);
                    input.onActivity({ id: event.id, title: tool, kind: tool === 'list_files' ? 'list' : 'search', tool });
                    return;
                  }
                  input.onActivity({ id: event.id, title: `${event.name}${event.target ? ` ${event.target}` : ''}`.slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''), kind: agyActivityKind(event.name), tool: event.name.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '') });
                }
              }
            },
          });
        } catch (error) {
          if (timedOut) throw withPartial(new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000)), partialOf());
          if (input.signal.aborted) throw withPartial(abortError(), partialOf());
          throw error instanceof Error ? withPartial(error, partialOf()) : error;
        }
        const outcome = await run.done;
        // Forward the tree cleanup result unchanged even on cancellation or timeout. Omission means no cleanup ran.
        const mark = unreaped ? { treeReaped: false } : outcome.treeReaped !== undefined ? { treeReaped: outcome.treeReaped } : {};
        if (timedOut) throw withPartial(new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000)), partialOf(outcome.result), mark);
        if (input.signal.aborted) throw withPartial(abortError(), partialOf(outcome.result), mark);
        const result = outcome.result;
        // Keep the exit code and last 500 stderr characters for delegation records when the error message is empty.
        const stderrTail = stderrDiagnosticTail(outcome.stderr, AGY_STDERR_KEEP);
        if (outcome.failure) throw withPartial(Object.assign(outcome.failure, { exitCode: outcome.exitCode, signal: outcome.signal, ...(stderrTail ? { stderr: stderrTail } : {}) }), partialOf(result), mark);
        if (!result) {
          const tail = outcome.stderr.replace(/^[\uDC00-\uDFFF]/, '').trim().split('\n').slice(-3).join('\n').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
          throw withPartial(NOT_SIGNED_IN.test(outcome.stderr) ? notSignedInError()
            : new WireError(wire('wireEngine.failure.agyNoResult', { code: String(outcome.signal ?? outcome.exitCode), tail: tail ? `\n${tail}` : '' }),
              `agy 가 결과를 알리지 않고 끝났습니다(종료 코드 ${String(outcome.signal ?? outcome.exitCode)}).${tail ? `\n${tail}` : ''}`), partialOf(), mark);
        }
        if (agyFailed(result)) {
          const reason = (result.error || result.response || result.status).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
          throw withPartial(NOT_SIGNED_IN.test(reason) ? notSignedInError()
            : new WireError(wire('wireExtra.agy.workerFailed', { reason }), `agy 작업자가 실패했습니다. ${reason}`), partialOf(result), mark);
        }
        if (cutByDenial(result)) {
          resumed = true;
          earlierDenied = result.denied;
          earlierReply = result.response.trim() ? result.response : reply;
          unreaped = outcome.treeReaped === false;
          reply = '';
          // A resumed run reports usage for the whole conversation, so its final result replaces this one.
          args = [...argsFor(engineText(ENGINE_TEXT.worker, input.instructionLanguage).afterDenial), '--conversation', conversationId!];
          continue;
        }
        return { ...answerOf(result), boundary, usageScope: USAGE_SCOPE, ...mark };
      }
    } finally {
      clearTimeout(deadline);
      input.signal.removeEventListener('abort', onAbort);
    }
  } finally {
    door?.stop();
    if (door) await removeAgyMcp(prepared.home, mcpNames).catch(() => undefined);
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}
