import { spawnEngine } from './engine-children';
import { stdinGone } from './engine-command';
import { engineChoice, engineShellPrefix, locateView } from './engine-choice';
import { LOCATE_RUN_BUDGET_MS, locateCodex, locateForRun, retryInterpreter } from './engine-locate';
import { withEngineFolders } from './engine-path';
import { WorkerTimeoutError, type AccountRef, type CodingEngine, type EngineInput, type EngineResult } from './engine-contract';
import type { EngineCredits, EngineInfo, EngineModel, EngineResetCredits, EngineState, LimitWindow, Usage } from '../shared/contracts';
import { notSentError as runStopped, prepareCodexLaunch, runCodexAppServer } from './codex-app-server';
import { abortError as workerStopped, runCodexWorker } from './codex-worker';
import { CodexAuthRejected, probeCodexAccount, type AccountProbe } from './codex-account';
import { CODEX_SOURCE_LABELS, findWindowsCodex, locateWindowsCodex, type CodexInstall } from './codex-install';
import {
  CODEX_MANAGED_STORE_MESSAGE, CODEX_UNSUPPORTED_FILE_MESSAGE, CODEX_UNSUPPORTED_LOGIN_MESSAGE, codexAccountCleanupBlocked, codexAuthFileDamaged, codexAuthFileReady, codexManagedStoreBlocked,
  logCodexAccountProcess, prepareCodexAccount, recheckCodexAccountCleanup,
} from './codex-home';
import { logoutCodexAccount, startCodexAccountLogin } from './codex-login';
import { wire, wireKo, wireLocal, wireOf, WireError, type WireText } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import { probeCodexSandbox } from './codex-sandbox-probe';

const MAX_LINE = 4 * 1024 * 1024;
const MAX_REPLY = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC = 16 * 1024;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Lowest verified version on Windows is 0.153.4.
export const MINIMUM_VERSION = [0, 153, 0] as const;
const PLAN_NAMES: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team',
  business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function authFileLookupFailed(error: unknown): Error {
  const base = asError(error);
  const { reason, reasonEn } = wireReason(base);
  return new WireError(wire('wireEngine.login.codexAccountCheckFailed', { reason, ...{ reasonEn } }), `Codex 계정 확인이 실패했어. ${base.message}`);
}

function codexCleanupBlockedInfo(accountId: string, minimumVersion: string): EngineInfo {
  const blocked = codexAccountCleanupBlocked(accountId)!;
  return { available: false, state: 'unknown', detail: blocked, minimumVersion, checkedAt: new Date().toISOString() };
}

function interrupted(): Error {
  const error = new WireError(wire('wireEngine.codex.runStopped'), 'Codex 실행을 중단했어.');
  error.name = 'AbortError';
  return error;
}

/**
 * Locate Codex. On Windows return the real path with junctions resolved and the installation type.
 * On macOS check official locations, PATH and login shell PATH in order. Rediscover on every launch and check.
 */
export async function findCodex(): Promise<CodexInstall> {
  if (process.platform === 'win32') return findWindowsCodex();
  const choice = await locateCodex();
  if (!choice.binary) throw choice.detailI18n ? new WireError(choice.detailI18n, choice.detail) : new Error(choice.detail);
  return { binary: choice.binary, source: choice.source ?? 'other', env: choice.codexEnv ?? {}, shellFolders: choice.shellFolders };
}

/**
 * Launch-only Codex discovery with a brief retry after automatic lookup fails.
 * Use locateCodex explicitUnusable on macOS and Linux or locateWindowsCodex failure details on Windows to decide retries. Match findCodex errors.
 */
export async function findCodexForRun(signal: AbortSignal | undefined, budgetMs: number = LOCATE_RUN_BUDGET_MS, stopped: () => Error = runStopped): Promise<CodexInstall> {
  return locateForRun<CodexInstall>(async () => {
    if (process.platform === 'win32') {
      const found = locateWindowsCodex();
      if ('error' in found) return { ok: false, retry: !found.explicitUnusable, error: found.error };
      return { ok: true, value: found };
    }
    const choice = await locateCodex();
    if (!choice.binary) return { ok: false, retry: !choice.explicitUnusable, error: choice.detailI18n ? new WireError(choice.detailI18n, choice.detail) : new Error(choice.detail) };
    return { ok: true, value: { binary: choice.binary, source: choice.source ?? 'other', env: choice.codexEnv ?? {}, shellFolders: choice.shellFolders } };
  }, signal, budgetMs, stopped);
}

/** Installation name appended to engine settings on Windows only. */
function sourceText(codex: CodexInstall, language: 'ko' | 'en'): string {
  const label = process.platform === 'win32' ? CODEX_SOURCE_LABELS[codex.source] : undefined;
  return label ? ` · ${wireLocal(label, '', language)}` : '';
}

interface ChildOptions {
  binary: string;
  args: string[];
  cwd?: string;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onOutput(text: string): void;
  onOutputEnd?(): void;
}

export function childEnvironment(install?: CodexInstall): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key)
      || /^CODEX_(THREAD_ID|SESSION_ID)$/.test(key)) delete env[key];
  }
  // Include the npm installation manager and package location as in the official helper.
  if (install && Object.keys(install.env).length) {
    for (const key of ['CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_BY_BUN', 'CODEX_MANAGED_BY_PNPM', 'CODEX_MANAGED_BY_VITE_PLUS']) delete env[key];
    Object.assign(env, install.env);
  }
  // Let npm-installed Codex find node when launched from Finder.
  return withEngineFolders(env, [], install?.shellFolders ?? engineShellPrefix('codex'));
}

function observeChild(options: ChildOptions): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) { rejectPromise(interrupted()); return; }
    const child = spawnEngine('codex', options.binary, options.args, {
      cwd: options.cwd,
      env: options.env ?? childEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let failure: Error | undefined;
    let stdinFailure: Error | undefined;
    let stderr = '';
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let stdinTimer: ReturnType<typeof setTimeout> | undefined;
    const GRACE_MS = 2000;

    function fail(error: unknown): void {
      if (closed) return;
      failure ??= asError(error);
      // Clean up only this child. Finalize on close.
      if (child.pid && child.exitCode === null && child.signalCode === null && !killTimer) {
        try { child.kill('SIGTERM'); } catch { /* Await close or another termination request. */ }
        killTimer = setTimeout(() => {
          if (!closed && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* Finalize on close. */ }
          }
        }, GRACE_MS);
        killTimer.unref();
      }
    }
    // Keep write errors until close. If only input closes, report the saved error after GRACE_MS. Clear the timer on close.
    function keepStdinFailure(error: unknown): void {
      if (closed || stdinFailure) return;
      stdinFailure = asError(error);
      stdinTimer = setTimeout(() => {
        if (closed || !stdinFailure) return;
        fail(stdinFailure);
        // Settle here if descendants hold pipes open after process exit and prevent close.
        rejectPromise(stdinFailure);
      }, GRACE_MS);
      stdinTimer.unref();
    }
    const onAbort = () => fail(interrupted());
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    if (options.timeoutMs !== undefined) {
      deadline = setTimeout(() => fail(new WireError(wire('wireEngine.codex.versionTimeout'), 'Codex 버전 확인 시간이 초과됐어.')), options.timeoutMs);
      deadline.unref();
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      if (failure) return;
      try { options.onOutput(text); } catch (error) { fail(error); }
    });
    child.stdout.on('end', () => {
      if (failure) return;
      try { options.onOutputEnd?.(); } catch (error) { fail(error); }
    });
    child.stderr.on('data', (text: string) => { stderr = (stderr + text).slice(-MAX_DIAGNOSTIC).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    // Use exit code and stderr for exits before input completes. Retain write errors until close.
    child.stdin.on('error', error => { if (stdinGone(error)) keepStdinFailure(error); else fail(error); });
    child.on('close', (code, signal) => {
      closed = true;
      if (stdinTimer) clearTimeout(stdinTimer);
      if (killTimer) clearTimeout(killTimer);
      if (deadline) clearTimeout(deadline);
      options.signal?.removeEventListener('abort', onAbort);
      if (failure) { rejectPromise(failure); return; }
      if (code !== 0) {
        const reason = signal ? `종료 신호 ${signal}` : `종료 코드 ${String(code)}`;
        const tail = stderr.trim() ? `\n${stderr.trim()}` : '';
        rejectPromise(new WireError(signal ? wire('wireEngine.codex.exitSignal', { signal, tail }) : wire('wireEngine.codex.exitCode', { code: String(code), tail }),
          `Codex 실행이 실패했어 (${reason}).${stderr.trim() ? `\n${stderr.trim()}` : ''}`));
        return;
      }
      if (stdinFailure) { rejectPromise(stdinFailure); return; }
      resolvePromise();
    });
    try { child.stdin.end(options.input ?? ''); } catch (error) { if (stdinGone(error)) keepStdinFailure(error); else fail(error); }
  });
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function eventError(event: Record<string, unknown>): Error {
  const message = object(event.error)?.message ?? event.message;
  return typeof message === 'string' ? new Error(message.slice(0, MAX_DIAGNOSTIC).replace(/[\uD800-\uDBFF]$/, '')) : new WireError(wire('wireEngine.failure.codexRunFailed'), 'Codex가 실행 실패를 보고했어.');
}

function readUsage(value: unknown): Usage | null {
  if (value === undefined || value === null) return null;
  const usage = object(value);
  if (!usage) throw new WireError(wire('wireEngine.codex.usageFormat'), 'Codex 사용량 응답 형식이 올바르지 않아.');
  const readCount = (key: string): number | null => {
    const count = usage[key];
    if (count === undefined || count === null) return null;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new WireError(wire('wireEngine.codex.tokenCountInvalid'), 'Codex 토큰 사용량이 올바른 수치가 아니야.');
    }
    return count;
  };
  const inputTokens = readCount('input_tokens');
  const outputTokens = readCount('output_tokens');
  const cachedInputTokens = readCount('cached_input_tokens');
  return inputTokens === null || outputTokens === null
    ? null : { inputTokens, outputTokens, cachedInputTokens };
}

export async function runReadOnlyCodex(input: EngineInput): Promise<EngineResult> {
  if (input.signal.aborted) throw interrupted();
  if (!input.prompt.trim() || !input.model.trim()) throw new WireError(wire('wireEngine.run.inputMissing'), '보낼 내용과 모델이 필요해.');
  if (input.threadId !== undefined && !THREAD_ID.test(input.threadId)) {
    throw new WireError(wire('wireEngine.codex.badResumeThread'), '재개할 Codex 대화 식별자가 올바르지 않아.');
  }
  const codex = await findCodex();
  const args = [
    'exec', '--json', '--sandbox', 'read-only', '--ignore-user-config',
    '-c', 'approval_policy="never"', '--skip-git-repo-check', '-m', input.model,
  ];
  if (input.threadId) args.push('resume', input.threadId, '-');
  else args.push('-');

  let pending = '';
  let reply = '';
  let threadId: string | undefined;
  let usage: Usage | null = null;
  let completed = false;
  let replyItems = 0;
  input.onEvent({ kind: 'progress', text: input.threadId ? '이전 Codex 대화를 이어가는 중이야.' : 'Codex에 읽기 전용으로 요청을 보내고 있어.',
    i18n: wire(input.threadId ? 'wireWork.progress.codexResume' : 'wireWork.progress.codexReadOnlySend') });

  function readLine(line: string): void {
    if (!line.trim()) return;
    if (line.length > MAX_LINE) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new WireError(wire('wireEngine.codex.notJson'), 'Codex가 올바른 JSON 응답을 보내지 않았어.'); }
    const event = object(parsed);
    if (!event || typeof event.type !== 'string') throw new WireError(wire('wireEngine.codex.noEventType'), 'Codex 응답에 사건 종류가 없어.');
    switch (event.type) {
      case 'thread.started': {
        if (typeof event.thread_id !== 'string' || !THREAD_ID.test(event.thread_id)) {
          throw new WireError(wire('wireEngine.codex.badThreadIdSent'), 'Codex가 올바른 대화 식별자를 보내지 않았어.');
        }
        if ((input.threadId && input.threadId !== event.thread_id) || (threadId && threadId !== event.thread_id)) {
          throw new WireError(wire('wireEngine.codex.otherThreadStarted'), 'Codex가 요청한 대화와 다른 대화를 시작했어.');
        }
        threadId = event.thread_id;
        input.onEvent({ kind: 'thread', threadId });
        break;
      }
      case 'turn.started':
        input.onEvent({ kind: 'progress', text: 'Codex가 내용을 확인하고 있어.', i18n: wire('wireWork.progress.codexReviewing') });
        break;
      case 'item.started': {
        const item = object(event.item);
        if (item?.type === 'command_execution') {
          input.onEvent({ kind: 'progress', text: 'Codex가 읽기 전용 환경에서 자료를 확인하고 있어.', i18n: wire('wireWork.progress.codexReadOnlyReviewing') });
        }
        break;
      }
      case 'item.completed': {
        const item = object(event.item);
        if (!item || typeof item.type !== 'string') throw new WireError(wire('wireEngine.codex.doneItemInvalid'), 'Codex 완료 항목의 형식이 올바르지 않아.');
        if (item.type !== 'agent_message') break;
        if (completed || typeof item.text !== 'string') throw new WireError(wire('wireEngine.codex.replyOrderInvalid'), 'Codex 답변 순서 또는 본문 형식이 올바르지 않아.');
        const addition = `${replyItems ? '\n\n' : ''}${item.text}`;
        if (reply.length + addition.length > MAX_REPLY) throw new WireError(wire('wireEngine.codex.replyOverLimit'), 'Codex 답변이 처리 한도를 넘었어.');
        reply += addition;
        replyItems += 1;
        input.onEvent({ kind: 'reply', text: reply });
        break;
      }
      case 'turn.completed':
        if (completed) throw new WireError(wire('wireEngine.codex.doneDuplicate'), 'Codex가 완료 응답을 중복해서 보냈어.');
        usage = readUsage(event.usage);
        completed = true;
        input.onEvent({ kind: 'progress', text: '답변을 받았고 Codex 실행 종료를 확인하고 있어.', i18n: wire('wireWork.progress.codexExitCheck') });
        break;
      case 'turn.failed':
      case 'error':
        throw eventError(event);
      default:
        break;
    }
  }

  await observeChild({
    binary: codex.binary, env: input.extraEnv ? { ...childEnvironment(codex), ...input.extraEnv } : childEnvironment(codex), args, cwd: input.projectPath, input: input.prompt, signal: input.signal,
    onOutput(text) {
      pending += text;
      let newline: number;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        readLine(line);
      }
      if (pending.length > MAX_LINE) throw new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.');
    },
    onOutputEnd() {
      if (pending) readLine(pending);
      pending = '';
    },
  });
  if (!completed || !threadId || !replyItems) {
    throw new WireError(wire('wireEngine.codex.endedWithoutResult'), 'Codex가 대화 식별자, 답변 또는 완료 응답을 남기지 않고 종료됐어.');
  }
  return { reply, threadId, usage };
}

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function older(version: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < 3; index++) if (version[index] !== minimum[index]) return version[index] < minimum[index];
  return false;
}

function accountLabel(account: AccountProbe['account']): string {
  if (!account) return '별도 로그인이 필요 없는 설정';
  if (account.kind === 'chatgpt') {
    const plan = account.plan ? ` ${PLAN_NAMES[account.plan] ?? account.plan}` : '';
    return `ChatGPT${plan}${account.email ? ` · ${account.email}` : ''}`;
  }
  return account.kind === 'api-key' ? 'API 키' : account.kind === 'bedrock' ? 'Amazon Bedrock' : '다른 계정 방식';
}

/** Language-independent "MM-DD HH:mm" timestamp for wire arguments. */
function neutralTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Key and arguments for one accountLabel line. */
function readyWire(heads: { head: string; headEn: string }, account: AccountProbe['account']): WireText {
  if (!account) return wire('wireEngine.detail.readyNoLogin', heads);
  if (account.kind === 'chatgpt') return wire('wireEngine.detail.readyWho', { ...heads, who: accountLabel(account) });
  if (account.kind === 'api-key') return wire('wireEngine.detail.readyApiKey', heads);
  if (account.kind === 'bedrock') return wire('wireEngine.detail.readyWho', { ...heads, who: 'Amazon Bedrock' });
  return wire('wireEngine.detail.readyOther', heads);
}

function localTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}월 ${date.getDate()}일 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Check installation, version, login and limits without invoking a model or running login or install commands. Use the accountRef directory when supplied. */
async function inspectCodex(dataDir: string, signal?: AbortSignal, accountRef?: AccountRef): Promise<EngineInfo> {
  const minimumVersion = MINIMUM_VERSION.join('.');
  // Preserve the raw version including suffix and channel in all results once known.
  const raw: Partial<EngineInfo> = {};
  const info = (state: EngineState, detail: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({
    available: state === 'ready' || state === 'usage-limit' || state === 'unknown',
    state, detail, minimumVersion, checkedAt: new Date().toISOString(), ...raw, ...extra,
  });
  let codex: CodexInstall;
  try { codex = await findCodex(); }
  catch (error) {
    const choice = engineChoice('codex');
    const locate = locateView(choice);
    const detailI18n = choice?.detailI18n;
    if (choice?.explicitUnusable || choice?.hideInstall) return { ...info('unknown', choice.detail, { locate, detailI18n }), available: false };
    return info('missing', choice?.detail ?? asError(error).message, { locate, detailI18n });
  }
  const versionOf = async (): Promise<string> => {
    let output = '';
    await observeChild({
      binary: codex.binary, env: childEnvironment(codex), args: ['--version'], timeoutMs: 15000, signal,
      onOutput(text) {
        output += text;
        if (output.length > MAX_DIAGNOSTIC) throw new WireError(wire('wireEngine.codex.versionTooLong'), 'Codex 버전 응답이 너무 길어.');
      },
    });
    return output;
  };
  const from = sourceText(codex, 'ko');
  const fromEn = sourceText(codex, 'en');
  let output = '';
  try { output = await versionOf(); }
  catch (error) {
    if (signal?.aborted) throw error;
    try {
      const retried = await retryInterpreter('codex', error, versionOf);
      if (retried === undefined) {
        const detail = `Codex 버전을 확인하지 못했어. ${asError(error).message} 고른 경로: ${codex.binary}`;
        const { reason, reasonEn } = wireReason(error);
        const detailI18n = wire('wireEngine.detail.versionFailed', { name: 'Codex', reason, ...{ reasonEn }, path: codex.binary });
        return accountRef ? { ...info('unknown', detail, { detailI18n }), available: false } : info('unknown', detail, { detailI18n });
      }
      output = retried;
    } catch (again) {
      if (signal?.aborted) throw again;
      const detail = `Codex 버전을 확인하지 못했어. ${asError(again).message} 고른 경로: ${codex.binary}`;
      const { reason, reasonEn } = wireReason(again);
      const detailI18n = wire('wireEngine.detail.versionFailed', { name: 'Codex', reason, ...{ reasonEn }, path: codex.binary });
      return accountRef ? { ...info('unknown', detail, { detailI18n }), available: false } : info('unknown', detail, { detailI18n });
    }
  }
  const parsed = parseVersion(output);
  if (!parsed) {
    const detail = `Codex 버전 형식을 알 수 없어. ${output.trim().split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') || '빈 응답'}`;
    const first = output.trim().split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    const detailI18n = first ? wire('wireEngine.detail.versionFormat', { name: 'Codex', output: first }) : wire('wireEngine.detail.versionFormatEmpty', { name: 'Codex' });
    return accountRef ? { ...info('unknown', detail, { detailI18n }), available: false } : info('unknown', detail, { detailI18n });
  }
  const version = parsed.join('.');
  const head = `Codex ${version}${from}`;
  const heads = { head, headEn: `Codex ${version}${fromEn}` };
  const full = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(output)?.[0];
  if (full) raw.versionFull = full;
  if (older(parsed, MINIMUM_VERSION)) {
    return info('unsupported-version', `지원하지 않는 Codex 버전이야(${version}). ${minimumVersion} 이상으로 업데이트해 줘.`, { version, detailI18n: wire('wireEngine.detail.unsupported', { name: 'Codex', version, minimum: minimumVersion }) });
  }
  // Test Linux sandbox initialization before login checks for the default account only. Attach sandbox to subsequent results without changing status.
  if (!accountRef && process.platform === 'linux') {
    try {
      const sandbox = await probeCodexSandbox({ binary: codex.binary, env: childEnvironment(codex), version }, signal);
      if (sandbox) raw.sandbox = sandbox;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  let probeEnv = childEnvironment(codex);
  let probeArgs: string[] = [];
  let home: string | undefined;
  let providerApiKey: string | undefined;
  if (accountRef) {
    await recheckCodexAccountCleanup(accountRef.id);
    const blocked = codexAccountCleanupBlocked(accountRef.id);
    if (blocked) return codexCleanupBlockedInfo(accountRef.id, minimumVersion);
    try {
      const prepared = await prepareCodexAccount(dataDir, accountRef, probeEnv);
      probeEnv = prepared.env;
      probeArgs = prepared.args;
      home = prepared.home;
      providerApiKey = prepared.apiKey;
    } catch (error) {
      if (signal?.aborted) throw error;
      const detailI18n = wireOf(error);
      return { ...info('unknown', asError(error).message, detailI18n ? { detailI18n } : {}), available: false };
    }
  }
  // Connected accounts skip ChatGPT login and limit checks. Check only installation and version for custom endpoints and local models.
  // For API key accounts start the app server with the same setup and read only engine models. Only these accounts report API authentication denial.
  if (accountRef?.provider) {
    if (accountRef.provider.config.kind !== 'api-key' || accountRef.provider.versionOnly) return info('ready', `Codex ${version}${from}`, { version, detailI18n: wire('wireEngine.detail.headOnly', heads) });
    let listed: AccountProbe;
    try {
      listed = await probeCodexAccount(codex.binary, probeEnv, signal, probeArgs, { accountId: accountRef.id, purpose: '확인', cwd: home,
        ...(providerApiKey ? { apiKey: providerApiKey } : {}) });
    } catch (error) {
      if (signal?.aborted) throw error;
      const blocked = codexAccountCleanupBlocked(accountRef.id);
      if (blocked) return codexCleanupBlockedInfo(accountRef.id, minimumVersion);
      // Use an argument variable to retain reasonEn for English without object literal checks.
      const reasons = { ...heads, ...wireReason(error) };
      return { ...info('unknown', `Codex ${version}${from} · 모델 목록을 확인하지 못했어. ${asError(error).message}`, { version, detailI18n: wire('wireEngine.detail.modelsUnknownReason', reasons) }), available: false };
    }
    return info('ready', `Codex ${version}${from}`, { version, account: { kind: 'api-key' }, detailI18n: wire('wireEngine.detail.headOnly', heads), ...(listed.models ? { models: listed.models } : {}) });
  }
  let probe: AccountProbe;
  try {
    probe = await probeCodexAccount(codex.binary, probeEnv, signal, probeArgs, accountRef && home
      ? { readPolicy: true, accountId: accountRef.id, purpose: '확인', cwd: home } : undefined);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (accountRef) {
      const blocked = codexAccountCleanupBlocked(accountRef.id);
      if (blocked) return codexCleanupBlockedInfo(accountRef.id, minimumVersion);
    }
    // Require login only on explicit app server authentication denial. Keychain errors, file access failures and timeouts remain unknown.
    if (error instanceof CodexAuthRejected) {
      const signedOut = wire('wireEngine.detail.loginSignedOut', heads);
      return info('login-required', wireKo(signedOut), { version, account: { kind: 'none' }, detailI18n: signedOut });
    }
    const text = asError(error).message;
    const reasons = { ...heads, ...wireReason(error) };
    if (accountRef && home) {
      if (await codexAuthFileDamaged(home)) {
        return info('login-required', `Codex ${version}${from} · 자격 파일이 깨졌어. 다시 로그인해 줘`, { version, account: { kind: 'none' }, detailI18n: wire('wireEngine.detail.codexDamaged', heads) });
      }
      const detailFixed = /allowed[_ ]login|forced_login_method|login method/i.test(text);
      const detail = detailFixed
        ? CODEX_UNSUPPORTED_LOGIN_MESSAGE
        : `Codex ${version}${from} · 계정 상태를 확인하지 못했어. ${text}`;
      return { ...info('unknown', detail, { version, detailI18n: detailFixed ? wire('wireEngine.detail.codexUnsupportedLogin') : wire('wireEngine.detail.accountUnknownReason', reasons) }), available: false };
    }
    return info('unknown', `Codex ${version}${from} · 계정 상태를 확인하지 못했어. ${text}`, { version, detailI18n: wire('wireEngine.detail.accountUnknownReason', reasons) });
  }
  if (accountRef && home) {
    if (codexManagedStoreBlocked(probe.managedStore)) return { ...info('unknown', CODEX_MANAGED_STORE_MESSAGE, { version, detailI18n: wire('wireEngine.detail.codexManagedStore') }), available: false };
    if (probe.chatgptLoginAllowed === false) return { ...info('unknown', CODEX_UNSUPPORTED_LOGIN_MESSAGE, { version, detailI18n: wire('wireEngine.detail.codexUnsupportedLogin') }), available: false };
    if (probe.account?.kind === 'chatgpt') {
      try {
        if (!await codexAuthFileReady(home)) {
          return { ...info('unknown', `Codex ${version}${from} · ${CODEX_UNSUPPORTED_FILE_MESSAGE}`, { version, account: probe.account, detailI18n: wire('wireEngine.detail.codexUnsupportedFile', heads) }), available: false };
        }
      } catch (error) {
        const text = asError(error).message;
        const reasons = { ...heads, ...wireReason(error) };
        return { ...info('unknown', `Codex ${version}${from} · Codex 계정 확인이 실패했어. ${text}`, { version, account: probe.account, detailI18n: wire('wireEngine.detail.codexAccountCheckFailedReason', reasons) }), available: false };
      }
    } else if (probe.account) {
      return { ...info('unknown', `Codex ${version}${from} · ${CODEX_UNSUPPORTED_LOGIN_MESSAGE}`, { version, detailI18n: wire('wireEngine.detail.codexUnsupportedLogin') }), available: false };
    } else {
      return info('login-required', `Codex ${version}${from} · 로그인돼 있지 않아.`, { version, account: { kind: 'none' }, detailI18n: wire('wireEngine.detail.loginSignedOut', heads) });
    }
  }
  const account = probe.account ?? { kind: 'none' as const };
  if (!probe.account && probe.requiresOpenaiAuth) return info('login-required', `Codex ${version}${from} · 로그인돼 있지 않아.`, { version, account, detailI18n: wire('wireEngine.detail.loginSignedOut', heads) });
  // Include per-window limits already fetched by readiness checks.
  const limits = probe.limits ? { limits: { windows: probe.limits.windows, ...(probe.limits.credits ? { credits: probe.limits.credits } : {}),
    ...(probe.limits.resetCredits ? { resetCredits: probe.limits.resetCredits } : {}), checkedAt: new Date().toISOString() } } : {};
  if (probe.limits?.limited) {
    const resetsAt = probe.limits.resetsAt;
    const who = accountLabel(probe.account);
    return info('usage-limit', `Codex ${version}${from} · ${accountLabel(probe.account)} · 사용 한도에 걸려 있어${resetsAt ? `(해제 예정 ${localTime(resetsAt)})` : ''}.`,
      { version, account, detailI18n: resetsAt ? wire('wireEngine.detail.usageLimitUntil', { ...heads, who, until: neutralTime(resetsAt) }) : wire('wireEngine.detail.usageLimit', { ...heads, who }), ...(resetsAt ? { limitResetsAt: resetsAt } : {}), ...(probe.models ? { models: probe.models } : {}), ...limits });
  }
  return info('ready', `Codex ${version}${from} · ${accountLabel(probe.account)}`, { version, account, detailI18n: readyWire(heads, probe.account), ...(probe.models ? { models: probe.models } : {}), ...limits });
}

/** Refresh Codex limits via the account check read without invoking a model or consuming reset credits. */
async function readCodexLimits(dataDir: string, signal?: AbortSignal, accountRef?: AccountRef): Promise<{ windows: LimitWindow[]; credits?: EngineCredits; resetCredits?: EngineResetCredits; limited?: boolean; models?: EngineModel[] }> {
  const codex = await findCodex();
  const env = childEnvironment(codex);
  if (!accountRef) {
    const probe = await probeCodexAccount(codex.binary, env, signal);
    if (!probe.limits) throw new WireError(wire('wireEngine.codex.noLimits'), 'Codex가 한도를 알려 주지 않았어');
    return { windows: probe.limits.windows, ...(probe.limits.credits ? { credits: probe.limits.credits } : {}),
      ...(probe.limits.resetCredits ? { resetCredits: probe.limits.resetCredits } : {}), limited: probe.limits.limited, ...(probe.models ? { models: probe.models } : {}) };
  }
  const blocked = codexAccountCleanupBlocked(accountRef.id);
  if (blocked) throw new Error(blocked);
  const prepared = await prepareCodexAccount(dataDir, accountRef, env);
  const probe = await probeCodexAccount(codex.binary, prepared.env, signal, prepared.args, {
    readPolicy: true, accountId: accountRef.id, purpose: '한도', cwd: prepared.home,
  });
  if (codexManagedStoreBlocked(probe.managedStore)) throw new WireError(wire('wireEngine.detail.codexManagedStore'), CODEX_MANAGED_STORE_MESSAGE);
  if (probe.chatgptLoginAllowed === false) throw new WireError(wire('wireEngine.detail.codexUnsupportedLogin'), CODEX_UNSUPPORTED_LOGIN_MESSAGE);
  if (probe.account?.kind === 'chatgpt') {
    try {
      if (!await codexAuthFileReady(prepared.home)) throw new WireError(wire('wireEngine.detail.codexUnsupportedFile', { head: 'Codex', ...{ headEn: 'Codex' } }), CODEX_UNSUPPORTED_FILE_MESSAGE);
    } catch (error) {
      const base = asError(error);
      if (base.message === CODEX_UNSUPPORTED_FILE_MESSAGE) throw error;
      throw authFileLookupFailed(error);
    }
  }
  if (!probe.limits) throw new WireError(wire('wireEngine.codex.noLimits'), 'Codex가 한도를 알려 주지 않았어');
  return { windows: probe.limits.windows, ...(probe.limits.credits ? { credits: probe.limits.credits } : {}),
    ...(probe.limits.resetCredits ? { resetCredits: probe.limits.resetCredits } : {}), limited: probe.limits.limited, ...(probe.models ? { models: probe.models } : {}) };
}

/**
 * Consume one Codex reset credit via account/rateLimitResetCredit/consume only after user confirmation in a dialog or card.
 * The caller generates a fresh key per attempt. Throw on missing or malformed responses without assuming consumption.
 */
async function consumeCodexResetCredit(dataDir: string, idempotencyKey: string, signal?: AbortSignal, accountRef?: AccountRef): Promise<NonNullable<AccountProbe['resetCredit']>> {
  const codex = await findCodex();
  const env = childEnvironment(codex);
  let probe: AccountProbe;
  if (!accountRef) probe = await probeCodexAccount(codex.binary, env, signal, [], { resetCreditKey: idempotencyKey, timeoutMs: 60_000 });
  else {
    const blocked = codexAccountCleanupBlocked(accountRef.id);
    if (blocked) throw new Error(blocked);
    const prepared = await prepareCodexAccount(dataDir, accountRef, env);
    if (!await codexAuthFileReady(prepared.home)) throw new WireError(wire('wireEngine.detail.codexUnsupportedFile', { head: 'Codex', ...{ headEn: 'Codex' } }), CODEX_UNSUPPORTED_FILE_MESSAGE);
    probe = await probeCodexAccount(codex.binary, prepared.env, signal, prepared.args, {
      accountId: accountRef.id, purpose: /* i18n-keep: log purpose label */ '초기화권', cwd: prepared.home, resetCreditKey: idempotencyKey, timeoutMs: 60_000,
    });
  }
  if (!probe.resetCredit) throw new WireError(wire('wireEngine.codex.accountResponseFormat'));
  return probe.resetCredit;
}

export function createCodexEngine(dataDir: string): CodingEngine {
  /** Share one executable, environment and account setup between runInput and prepare. */
  async function launchSetup(input: EngineInput): Promise<{ binary: string; env: NodeJS.ProcessEnv; args: string[]; apiKey?: string }> {
    const codex = await findCodexForRun(input.signal);
    const env = childEnvironment(codex);
    if (!input.account) return { binary: codex.binary, env: input.extraEnv ? { ...env, ...input.extraEnv } : env, args: [] };
    const prepared = await prepareAccountRun(input.account, env, '요청');
    return { binary: codex.binary, env: input.extraEnv ? { ...prepared.env, ...input.extraEnv } : prepared.env, args: prepared.args, apiKey: prepared.apiKey };
  }
  async function runInput(input: EngineInput, readOnly?: true): Promise<EngineResult> {
    const setup = await launchSetup(input);
    return runCodexAppServer(input, setup.binary, setup.env, setup.args, setup.apiKey, readOnly ? { readOnly } : {});
  }
  /** Use the same additional account environment, arguments and login key for requests and delegated workers. */
  async function prepareAccountRun(account: AccountRef, env: NodeJS.ProcessEnv, label: string): Promise<{ env: NodeJS.ProcessEnv; args: string[]; apiKey?: string }> {
    const prepared = await prepareCodexAccount(dataDir, account, env);
    // Connected accounts have no credential file. Keys travel only through environment variables or in-memory app server login.
    if (!account.provider) {
      try {
        if (!await codexAuthFileReady(prepared.home)) throw new WireError(wire('wireEngine.detail.codexUnsupportedFile', { head: 'Codex', ...{ headEn: 'Codex' } }), CODEX_UNSUPPORTED_FILE_MESSAGE);
      } catch (error) {
        const base = asError(error);
        if (base.message === CODEX_UNSUPPORTED_FILE_MESSAGE) throw error;
        throw authFileLookupFailed(error);
      }
    }
    logCodexAccountProcess(label, account.id);
    return prepared;
  }
  return {
    id: 'codex',
    defaultModel: 'gpt-6-astra',
    fallbackModels: ['gpt-6-astra'],
    // Verified localImage, per-call approvals, turn/steer, turn/interrupt, thread/resume and read-only isolation.
    // Run handoff summaries once in a temporary conversation using app history without forking. Only Claude sets summarizesThread.
    // Additional accounts use ChatGPT login from their account directory. Research workers use temporary read-only default account conversations.
    capabilities: { images: true, approvals: true, steer: true, steerAttachments: true, stop: true, resume: true, sandbox: 'read-only', compaction: false, summary: true, questions: true, worker: true, workerModes: ['research', 'generate', 'write', 'check'], accounts: true,
      web: { off: true, sites: 'search-only' },
      rewind: 'turn' },
    appRules: 'resume-inject',
    inspect: (signal, account) => inspectCodex(dataDir, signal, account),
    readLimits: (signal, account) => readCodexLimits(dataDir, signal, account),
    consumeResetCredit: (idempotencyKey, signal, account) => consumeCodexResetCredit(dataDir, idempotencyKey, signal, account),
    run: input => runInput(input),
    // Prepare and fingerprint the launch specification once for connection reuse on the next turn in this thread.
    async prepare(input) {
      const setup = await launchSetup(input);
      return prepareCodexLaunch(input, setup.binary, setup.env, setup.args, setup.apiKey);
    },
    async runWorker(input) {
      const startedAt = Date.now();
      // Limit rediscovery to 5 seconds or the remaining worker budget, whichever is smaller. Time out if exhausted.
      const budget = Math.min(LOCATE_RUN_BUDGET_MS, input.timeoutMs - (Date.now() - startedAt));
      if (budget <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      const codex = await findCodexForRun(input.signal, budget, workerStopped);
      const env = childEnvironment(codex);
      // Skip write and verification workers on Linux without sandbox support. Allow read-only research and generation.
      if (process.platform === 'linux' && (input.mode === 'write' || input.mode === 'check')) {
        const sandbox = await probeCodexSandbox({ binary: codex.binary, env }, input.signal);
        if (sandbox?.state === 'blocked') throw new WireError(wire('wireEngine.sandbox.workerRefused'));
      }
      const prepared = input.account ? await prepareAccountRun(input.account, env, '위임') : { env, args: [] as string[], apiKey: undefined };
      // Count preparation against the timeout.
      const left = input.timeoutMs - (Date.now() - startedAt);
      if (left <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      return runCodexWorker({ ...input, timeoutMs: left }, codex.binary, prepared.env, prepared.args, prepared.apiKey);
    },
    // Run one handoff summary in a temporary read-only thread with research isolation. Disable user MCP, plugins and apps and omit app tools and relays.
    // Deny all tool and approval requests. Omit the temporary thread ID from the result.
    async summarize(input) {
      const started = Date.now();
      const result = await runInput({
        requestId: `summary-${started}`, attemptId: `summary-${started}`, projectPath: input.projectPath, model: input.model,
        approval: 'ask', ephemeral: true, appGuides: false, prompt: input.prompt, signal: input.signal, instructionLanguage: input.instructionLanguage, textLanguage: input.textLanguage,
        ...(input.account ? { account: input.account } : {}), ...(input.web ? { web: input.web } : {}),
        // For minimal answer summaries, buildCodexSpec in codex-app-server omits app developer instructions and disables shell tools.
        ...(input.minimal === true ? { minimal: true, appActions: false, commonMemory: false } : { ...(input.appActions !== undefined ? { appActions: input.appActions } : {}), ...(input.commonMemory !== undefined ? { commonMemory: input.commonMemory } : {}) }),
        onEvent: () => { /* Summaries leave no activity records. */ },
        onApproval: async () => 'decline',
      }, true);
      if (!result.reply.trim()) throw Object.assign(new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: 'Codex' }), 'Codex 가 요약 글 없이 끝났습니다.'), { partial: { usage: result.usage } });
      return { text: result.reply, usage: result.usage, durationMs: Date.now() - started };
    },
    loginAccount: async (account, signal) => {
      const codex = await findCodex();
      return startCodexAccountLogin(dataDir, codex.binary, childEnvironment(codex), account, signal);
    },
    logoutAccount: async account => {
      const codex = await findCodex();
      return logoutCodexAccount(dataDir, codex.binary, childEnvironment(codex), account);
    },
  };
}
