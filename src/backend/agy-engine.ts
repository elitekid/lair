// Start one agy (Antigravity CLI) process per turn with the account's HOME.
// agy-login.ts reads the agy sign-in screen in a hidden PTY.
import { dirname, relative, isAbsolute, sep } from 'node:path';
import { APP_MCP_SERVER } from './app-tool-names';
import { appToolActivityTitle } from './app-action-descriptions';
import { startAppMcpHttp } from './app-mcp-http';
import { mkdir, realpath } from 'node:fs/promises';
import { runCollectedCommand } from './engine-command';
import { ACTIVITY_LIMIT, EngineFailure, ThreadLostError, type CodingEngine, type EngineInput, type EngineResult } from './engine-contract';
import { startAgyLogin } from './agy-login';
import type { Activity, Attachment, LimitWindow, EngineInfo, EngineModel, EngineState, FailureCause, FailureKind } from '../shared/contracts';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { attachmentNotice, takesImage } from './engine-images';
import { MORE_ENGINE_TEXT } from '../shared/engine-text-more';
import { appRulesText } from './app-rules-delivery';
import { agyMcpKey, agyRulePath, agyStoreEnvironment, findAgyBinary, findAgyBinaryForRun, fixedAgyLoginStore, prepareAgyHome, readAgyLoginStore, removeAgyMcp, rulesFor, type AgyLoginStore, type AgyRuleKind } from './agy-home';
import { agyToolActivity, deniedNote, launchAgy } from './agy-stream';
import { AGY_EFFORTS, AGY_SUFFIX, agyModelArgs, agyFailed, agyStepsUsage, agyUsage, runAgyWorker } from './agy-worker';
import { wire, wireKo, wireOf, WireError } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';
import { engineChoice, locateView } from './engine-choice';
import { agyUsageWindows } from './limits';

import { writeAgyHooks } from './agy-home';
import { startAgyHooks } from './agy-hooks';
import type { AgyUsage } from './engine-rpc-native';

export const MINIMUM_VERSION = [1, 2, 16] as const;
const VERSION_TIMEOUT = 10_000;
const MODELS_TIMEOUT = 30_000;
const USAGE_TIMEOUT = 70_000;
const MAX_OUTPUT = 256 * 1024;
const MODEL = /^[a-z\d][a-z\d._:/[\]-]{0,127}$/i;
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const NOT_SIGNED_IN = /please (log|sign) in|not signed in|not authenticated/i;
const LOGIN_NOTE = 'Lair 전용 Antigravity 계정에 로그인하지 않았습니다. 설정의 엔진 칸에서 로그인하세요.';
const LOST_CONVERSATION = /conversation[^\n]{0,80}(not found|does not exist|unknown|no such|invalid)|(not found|no such|unknown|invalid)[^\n]{0,40}conversation/i;

function asError(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }
function stoppedError(): Error { return Object.assign(new Error('agy 실행을 중지했습니다.'), { name: 'AbortError', i18n: wire('wireEngine.stop.agy') }); }

function failureOf(reason: string): FailureKind {
  if (NOT_SIGNED_IN.test(reason) || /unauthori[sz]ed|\b401\b|permission denied/i.test(reason)) return 'auth';
  if (/rate.?limit|usage limit|quota|credits|\b429\b|too many requests|resource.?exhausted|limit reached/i.test(reason)) return 'usage-limit';
  if (/context (window|length)|too long|maximum context|token limit/i.test(reason)) return 'context-window';
  if (/overloaded|capacity|temporar|try again|\b5\d\d\b|timed? ?out|unavailable|network|ECONN|ENOTFOUND/i.test(reason)) return 'retry-later';
  return 'other';
}
function causeOf(reason: string): FailureCause | undefined {
  return failureOf(reason) === 'retry-later' && /overloaded|\b529\b|capacity/i.test(reason) ? 'overloaded' : undefined;
}

/** Collect stdout and stderr from one agy command. Stop on timeout or cancellation. */
function runAgyCommand(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number,
  signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runCollectedCommand('agy', binary, args, env, cwd, timeoutMs, MAX_OUTPUT, {
    timeout: `agy ${args[0] ?? ''} 이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았습니다.`,
    timeoutI18n: wire('wireEngine.agy.commandTimeout', { command: args[0] ?? '', seconds: Math.round(timeoutMs / 1000) }),
    aborted: 'agy 상태 확인을 멈췄습니다.',
  }, signal);
}

function parseVersion(output: string): number[] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  return match ? match.slice(1, 4).map(Number) : null;
}
function older(version: number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    if ((version[index] ?? 0) !== minimum[index]) return (version[index] ?? 0) < minimum[index];
  }
  return false;
}

/** Parse each id<TAB>name line from `agy models` once per ID. */
function parseModels(output: string): EngineModel[] {
  const models = new Map<string, EngineModel>();
  for (const line of output.split('\n')) {
    const [id, ...rest] = line.replace(/\r$/, '').split('\t');
    const name = rest.join('\t').trim();
    if (!id || !MODEL.test(id.trim())) continue;
    const base = id.trim().replace(AGY_SUFFIX, '');
    const effort = AGY_SUFFIX.exec(id.trim())?.[1];
    const label = effort ? name.replace(/\s*\((none|low|medium|high|xhigh|x-high|extra high|max)\)$/i, '') : name;
    const model: EngineModel = models.get(base) ?? { id: base, label: label || base };
    if (effort && !model.efforts?.some(item => item.value === effort)) {
      (model.efforts ??= []).push({ value: effort });
      model.efforts.sort((a, b) => AGY_EFFORTS.indexOf(a.value) - AGY_EFFORTS.indexOf(b.value));
      if (!model.defaultEffort || effort === 'medium') model.defaultEffort = effort;
    }
    models.set(base, model);
  }
  return [...models.values()];
}

/** Shared interpretation of `agy models` for inspectAgy and checkAgyModels. */
function agyModelsVerdict(listed: { code: number | null; stdout: string; stderr: string }): { state: 'login-required' | 'unknown' } | { state: 'ready'; models: EngineModel[] } {
  if (NOT_SIGNED_IN.test(`${listed.stdout}\n${listed.stderr}`)) return { state: 'login-required' };
  const models = parseModels(listed.stdout);
  return listed.code !== 0 || !models.length ? { state: 'unknown' } : { state: 'ready', models };
}

/**
 * Check sign-in with just `agy models`, using the supplied executable and environment without --version or HOME setup.
 * Throw AbortError on cancellation. Other failures yield unknown.
 */
async function checkAgyModels(binary: string, prepared: { home: string; env: NodeJS.ProcessEnv }, signal?: AbortSignal): Promise<'ready' | 'login-required' | 'unknown'> {
  try { return agyModelsVerdict(await runAgyCommand(binary, ['models'], prepared.env, prepared.home, MODELS_TIMEOUT, signal)).state; }
  catch (error) { if (signal?.aborted) throw error; return 'unknown'; }
}

/**
 * Use agy logout to clear stale logins from the unused store, ignoring failures.
 * Outside macOS, leave the single credential entry shared with the default account and terminal agy alone.
 * Skip cleanup if app keychain setup failed. agy may fall back to files, so either logout could erase the new login or trigger a prompt.
 */
async function forgetAgyOtherStore(binary: string, prepared: { home: string; env: NodeJS.ProcessEnv; keychainFailure?: string }, store: AgyLoginStore): Promise<void> {
  if (prepared.keychainFailure) return;
  const other: AgyLoginStore = store === 'file' ? 'keyring' : 'file';
  if (other === 'keyring' && process.platform !== 'darwin') return;
  await runAgyCommand(binary, ['logout'], agyStoreEnvironment({ ...prepared.env }, other), prepared.home, 30_000).catch(() => undefined);
}

async function logoutAgy(dataDir: string, account?: Parameters<typeof prepareAgyHome>[1]): Promise<void> {
  const binary = await findAgyBinary();
  const prepared = await prepareAgyHome(dataDir, account);
  const done = await runAgyCommand(binary, ['logout'], prepared.env, prepared.home, 30_000);
  if (done.code !== 0) throw new WireError(wire('wireEngine.login.agyLogoutFailed'), 'Antigravity 로그아웃에 실패했습니다.');
  const store = fixedAgyLoginStore(account) ?? await readAgyLoginStore(prepared.home);
  // On logout there is no new login to preserve. Clear the file store even if keychain setup failed since it needs no prompt.
  if (store) await forgetAgyOtherStore(binary, { home: prepared.home, env: prepared.env, keychainFailure: store === 'file' ? prepared.keychainFailure : undefined }, store);
}

async function inspectAgy(dataDir: string, signal?: AbortSignal, account?: Parameters<typeof prepareAgyHome>[1]): Promise<EngineInfo> {
  const minimumVersion = MINIMUM_VERSION.join('.');
  const info = (state: EngineState, detail: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({
    available: state === 'ready' || state === 'usage-limit' || state === 'unknown',
    state, detail, minimumVersion, checkedAt: new Date().toISOString(), ...extra,
  });
  let binary: string;
  try { binary = await findAgyBinary(); }
  catch (error) {
    // Keep the findAgyBinary result so detail includes the message key and searched locations.
    const choice = engineChoice('agy');
    return info('missing', asError(error).message, { locate: locateView(choice), detailI18n: choice?.detailI18n });
  }
  let prepared: { home: string; env: NodeJS.ProcessEnv };
  try { prepared = await prepareAgyHome(dataDir, account); }
  catch (error) {
    // Include both languages for directory errors. Older records use a separate key with {reason} in English.
    // Pass a variable to retain reasonEn without triggering excess property checks on a fresh literal.
    const reasons = wireReason(error);
    return info('unknown', `${account ? 'agy 계정 폴더' : '앱 agy 폴더'}를 준비하지 못했습니다. ${asError(error).message}`, { detailI18n: wire(account ? 'wireEngine.detail.agyPrepareAccountReason' : 'wireEngine.detail.agyPrepareAppReason', reasons) });
  }
  let versionText: string;
  try { versionText = (await runAgyCommand(binary, ['--version'], prepared.env, prepared.home, VERSION_TIMEOUT, signal)).stdout; }
  catch (error) {
    if (signal?.aborted) throw error;
    return info('unknown', `agy 버전을 확인하지 못했습니다. ${asError(error).message} 고른 경로: ${binary}`, { detailI18n: wire('wireEngine.detail.versionFailed', { name: 'agy', ...wireReason(error), path: binary }) });
  }
  const parsed = parseVersion(versionText);
  if (!parsed) {
    const first = versionText.split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    return info('unknown', `agy 버전 형식을 알 수 없습니다. ${first || '빈 응답'}`, { detailI18n: first ? wire('wireEngine.detail.versionFormat', { name: 'agy', output: first }) : wire('wireEngine.detail.versionFormatEmpty', { name: 'agy' }) });
  }
  const version = parsed.join('.');
  if (older(parsed, MINIMUM_VERSION)) return info('unsupported-version', `지원하지 않는 agy 버전입니다(${version}). ${minimumVersion} 이상으로 업데이트해 주세요.`, { version, detailI18n: wire('wireEngine.detail.unsupported', { name: 'agy', version, minimum: minimumVersion }) });
  // Listing models makes no model call. Signed-out users get "Please sign in".
  let listed: { code: number | null; stdout: string; stderr: string };
  try { listed = await runAgyCommand(binary, ['models'], prepared.env, prepared.home, MODELS_TIMEOUT, signal); }
  catch (error) {
    if (signal?.aborted) throw error;
    return info('unknown', `agy ${version} · 로그인 상태를 확인하지 못했습니다. ${asError(error).message}`, { version, detailI18n: wire('wireEngine.detail.agyLoginUnknown', { head: `agy ${version}`, ...wireReason(error) }) });
  }
  const output = `${listed.stdout}\n${listed.stderr}`;
  const verdict = agyModelsVerdict(listed);
  if (verdict.state === 'login-required') return info('login-required', `agy ${version} · ${LOGIN_NOTE}`, { version, account: { kind: 'none' }, detailI18n: wire('wireEngine.detail.agyNotSignedIn', { head: `agy ${version}` }) });
  if (verdict.state !== 'ready') {
    const firstLine = output.trim().split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    const first = firstLine || '빈 응답';
    const network = /network|ECONN|ENOTFOUND|timed? ?out|dial tcp|no such host|unreachable|offline/i.test(output);
    return info('unknown', `agy ${version} · ${network ? '네트워크 문제로 ' : ''}모델 목록을 읽지 못했습니다. ${first}`, { version, detailI18n: firstLine
      ? wire(network ? 'wireEngine.detail.agyModelsFailedNetwork' : 'wireEngine.detail.agyModelsFailed', { head: `agy ${version}`, first: firstLine })
      : wire(network ? 'wireEngine.detail.agyModelsFailedNetworkEmpty' : 'wireEngine.detail.agyModelsFailedEmpty', { head: `agy ${version}` }) });
  }
  return info('ready', `agy ${version} · ${account ? '추가 agy 계정' : 'Lair 전용 agy 계정'}`, { version, account: { kind: 'other' }, detailI18n: wire(account ? 'wireEngine.detail.agyReady' : 'wireEngine.detail.agyReadyOwn', { head: `agy ${version}` }), models: withDefaultModel(verdict.models) });
}

/** Put the agy default first so status and quota checks return the same list format. */
function withDefaultModel(models: EngineModel[]): EngineModel[] {
  return [{ id: 'default', label: '기본 모델', note: 'agy 가 정한 기본 모델을 씁니다.', labelI18n: wire('wireEngine.model.default'), noteI18n: wire('wireEngine.model.defaultNoteAgy') }, ...models];
}

/**
 * Read each group's five-hour and weekly windows via agy usage --json in the isolated HOME. Throw on failure to preserve previous windows.
 * Also run `agy models` without invoking a model so a partial list after login can refresh before restart.
 * Leave models empty on failure to keep the existing list.
 */
async function readAgyLimits(dataDir: string, signal?: AbortSignal, account?: Parameters<typeof prepareAgyHome>[1]): Promise<{ windows: LimitWindow[]; models?: EngineModel[] }> {
  const binary = await findAgyBinary();
  const prepared = await prepareAgyHome(dataDir, account);
  const [done, listed] = await Promise.all([
    runAgyCommand(binary, ['usage', '--json'], prepared.env, prepared.home, USAGE_TIMEOUT, signal),
    runAgyCommand(binary, ['models'], prepared.env, prepared.home, MODELS_TIMEOUT, signal).catch(error => { if (signal?.aborted) throw error; return undefined; }),
  ]);
  let parsed: unknown;
  try { parsed = done.code === 0 ? JSON.parse(done.stdout) : undefined; } catch { parsed = undefined; }
  const verdict = listed ? agyModelsVerdict(listed) : undefined;
  return { windows: agyUsageWindows(parsed), ...(verdict?.state === 'ready' ? { models: withDefaultModel(verdict.models) } : {}) };
}

export function createAgyEngine(options: { dataDir: string }): CodingEngine {
  const { dataDir } = options;
  return {
    id: 'agy',
    defaultModel: 'default',
    fallbackModels: ['default'],
    // Main runs receive approvals and follow-up instructions through user hooks.
    capabilities: { images: true, approvals: true, steer: true, steerAttachments: true, stop: true, resume: true, sandbox: 'none', compaction: true, summary: true, questions: false,
      worker: true, workerModes: ['research', 'generate', 'write', 'check'], accounts: true,
    },
    // Prepend app instructions to the prompt.
    appRules: 'prefix',
    inspect: (signal, account) => inspectAgy(dataDir, signal, account),
    readLimits: (signal, account) => readAgyLimits(dataDir, signal, account),
    // For remote in-app sign-in, show the URL and accept a pasted code without opening a browser.
    login: (signal, options) => startAgyLogin({ dataDir, remote: options?.remote === true, signal, check: checkAgyModels, forgetOther: forgetAgyOtherStore }),
    logout: () => logoutAgy(dataDir),
    loginAccount: (account, signal, options) => startAgyLogin({ dataDir, account, remote: options?.remote === true, signal, check: checkAgyModels, forgetOther: forgetAgyOtherStore }),
    logoutAccount: account => logoutAgy(dataDir, account),
    run: input => runInput(input),
    async compact(input) {
      const started = Date.now();
      const { compactUsage } = await runInput({ ...input, requestId: 'compact', attemptId: 'compact', approval: 'ask', prompt: '/compact',
        textLanguage: input.instructionLanguage, onEvent: () => {}, onApproval: async () => 'decline' }, 'compact');
      return { durationMs: Date.now() - started, ...(compactUsage ? {
        preTokens: compactUsage.inputTokens + compactUsage.cacheReadTokens, postTokens: compactUsage.outputTokens,
      } : {}) };
    },
    async summarize(input) {
      const started = Date.now();
      const result = await runInput({ ...input, threadId: undefined, requestId: 'summary', attemptId: 'summary', approval: 'ask',
        ephemeral: true, onEvent: () => {}, onApproval: async () => 'decline' }, 'summary');
      if (!result.reply.trim()) throw Object.assign(new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: 'agy' }), 'agy가 요약 글 없이 끝났습니다.'), { partial: { usage: result.usage } });
      return { text: result.reply, usage: result.usage, durationMs: Date.now() - started };
    },
    runWorker: input => runAgyWorker(input, dataDir),
  };

  async function runInput(input: EngineInput, auxiliary?: 'compact' | 'summary'): Promise<EngineResult & { compactUsage?: AgyUsage }> {
    if (input.signal.aborted) throw stoppedError();
    if (input.model !== 'default' && !MODEL.test(input.model)) throw new EngineFailure('agy 모델 이름이 올바르지 않습니다. 모델을 다시 골라 주세요.', 'other', undefined, wire('wireEngine.failure.agyBadModel'));
    if ((auxiliary === 'compact' || input.threadId) && !CONVERSATION.test(input.threadId ?? '')) throw new EngineFailure('이어 가려던 agy 대화 번호가 올바르지 않습니다. 새 대화로 시작해 주세요.', 'other', undefined, wire('wireEngine.failure.agyBadThread'));
    const binary = await findAgyBinaryForRun(input.signal, stoppedError);
    if (input.signal.aborted) throw stoppedError();
    const prepared = await prepareAgyHome(dataDir, input.account);
    if (input.signal.aborted) throw stoppedError();
    const full = input.approval === 'full';
    const kind: AgyRuleKind = full ? 'main-full' : input.approval === 'workspace' ? 'main-workspace' : 'main-ask';
    const folders = input.folders ?? [];
    const tools = auxiliary || input.ephemeral || !input.appTools?.length ? undefined : input.appTools;
    // Relay user MCP servers. As with Claude, skip temporary and auxiliary runs.
    const relays = auxiliary || input.ephemeral || !input.mcpRelays?.length ? undefined : input.mcpRelays;
    // Scope entries and permissions to this chat's names because runs sharing HOME share mcp_config.json and its schema folders.
    const mcpKey = agyMcpKey(input.attachmentFolder);
    const appServer = `${APP_MCP_SERVER}_${mcpKey}`;
    const mcpNames = [...(tools ? [appServer] : []), ...(relays ?? []).map(relay => `lair_${relay.slug}_${mcpKey}`)];
    const web = !auxiliary && input.web?.off !== true;
    const paths = kind === 'main-workspace'
      ? { root: await agyRulePath(await realpath(input.projectPath)), extra: await Promise.all(folders.map(folder => agyRulePath(folder))) } : {};
    const rules = rulesFor(kind, { mcp: mcpNames, web, ...paths });
    let checkpoint: AgyUsage | undefined;
    /** Latest usage per step ID of this run. */
    const stepUsages = new Map<string, AgyUsage>();
    let hooks: Awaited<ReturnType<typeof startAgyHooks>>;
    // Without hooks, use the old deny rules and report blocked commands and writes in progress updates.
    const hooksMissing = () => {
      if (input.signal.aborted || (kind !== 'main-ask' && kind !== 'main-workspace')) return;
      const notice = wire(kind === 'main-workspace' ? 'wireWork.progress.sending.agyWorkspace' : 'wireWork.progress.sending.agyAsk', { engine: 'agy' });
      input.onEvent({ kind: 'progress', text: wireKo(notice), i18n: notice });
    };
    async function prepareHooks() {
      if (!await writeAgyHooks(prepared.home) || input.signal.aborted) { hooksMissing(); return; }
      const ask = kind === 'main-ask' || kind === 'main-workspace' ? input.onApproval : undefined;
      // Close the tool as declined here because agy 1.6.1 skips the end event on hook denial.
      const onApproval = ask && (async (request: Parameters<typeof ask>[0]) => {
        const decision = await ask(request);
        if (decision !== 'accept' && !closeDeclined()) declinePending = true;
        return decision;
      });
      hooks = await startAgyHooks(prepared.home, {
        signal: input.signal, projectPath: input.projectPath, textLanguage: input.textLanguage, onEvent: input.onEvent, onApproval,
        steerText: request => (request.attachments ?? []).every(opened) ? withFiles(request.text, request.attachments ?? []) : undefined,
      }).catch(() => undefined);
      if (!hooks) { hooksMissing(); return; }
      return { env: hooks.env, rules: onApproval ? rulesFor(kind, { mcp: mcpNames, web, ...paths, approvalHook: true }) : rules };
    }
    if (input.signal.aborted) throw stoppedError();
    const attachments = input.attachments ?? [];
    /** agy takes text only, so attachments go in as a list of paths. */
    function withFiles(text: string, files: Attachment[]): string {
      if (!files.length) return text;
      const imageHint = files.some(file => takesImage('agy', file.name)) ? engineText({
        ko: /* i18n-keep: Image instructions for the agy model only, paired with the English version below. */ '\n\n첨부 그림은 목록의 경로로 read_file을 호출해 확인합니다.',
        en: '\n\nInspect the attached images with read_file using the paths in the list.',
      }, input.instructionLanguage) : '';
      return `${text || engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt}${attachmentNotice(files, input.instructionLanguage)}${imageHint}`;
    }
    // Add image directories only to read paths and explicitly deny workspace writes there.
    const dirs = new Set(folders);
    const images = attachments.filter(file => takesImage('agy', file.name));
    // Files attached while the run works land in this conversation's folder, which must be open from the start.
    const sent = auxiliary ? undefined : input.attachmentFolder;
    if (sent && await mkdir(sent, { recursive: true, mode: 0o700 }).then(() => true, () => false)) dirs.add(sent);
    /** Whether agy was started with access to the file. A file elsewhere waits for the next request, which opens its folder. */
    function opened(file: Attachment): boolean {
      return [input.projectPath, ...dirs].some(folder => { const rest = relative(folder, file.path); return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep); });
    }
    // agy lists the folders in its system prompt, so add one only for an image outside the folders already open.
    for (const file of images) if (!opened(file)) dirs.add(dirname(file.path));
    if (kind === 'main-workspace') {
      // Deny takes precedence, so exclude image directories inside or containing a writable directory.
      const roots = await Promise.all([input.projectPath, ...folders].map(folder => agyRulePath(folder)));
      const within = (base: string, path: string) => { const rest = relative(base, path); return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep); };
      // Skip unusable paths so a missing image directory cannot abort the run.
      for (const folder of await Promise.all([...dirs].map(dir => agyRulePath(dir).catch(() => undefined)))) {
        if (folder && !roots.some(root => within(root, folder) || within(folder, root))) rules.deny?.push(`write_file(${folder})`);
      }
    }
    // Prepend app instructions for a new engine conversation or when the last request has no record of receiving them.
    const rulesHead = !auxiliary && (!input.threadId || input.appRulesPending)
      ? `${engineText(MORE_ENGINE_TEXT.appRulesFrame, input.instructionLanguage).wrap(appRulesText(input.instructionLanguage, input.appActions !== false, { engine: 'agy', guides: input.appGuides, memory: input.commonMemory !== false, web: input.web?.off !== true }))}\n\n` : '';
    const prompt = `${rulesHead}${input.context ? `${input.context}\n\n` : ''}${withFiles(input.prompt, attachments) || engineText(ENGINE_TEXT.attachments, input.instructionLanguage).emptyPrompt}`;
    const args = [`-p=${prompt}`, '--output-format', 'stream-json', ...agyModelArgs(input.model, input.effort),
      ...(input.threadId ? ['--conversation', input.threadId] : []), ...[...dirs].flatMap(folder => ['--add-dir', folder])];
    let reply = '';
    let conversationId = input.threadId;
    let model: string | undefined;
    let activityCount = 0;
    const seen = new Map<string, Activity>();
    const emit = (activity: Activity) => {
      const isNew = !seen.has(activity.id);
      if (isNew && ++activityCount > ACTIVITY_LIMIT) { input.onEvent({ kind: 'activity-dropped' }); return; }
      if (!isNew && activityCount > ACTIVITY_LIMIT && !seen.has(activity.id)) return;
      seen.set(activity.id, activity);
      input.onEvent({ kind: 'activity', activity });
    };
    // If denial arrives before the tool step, close the next tool that starts.
    let declinePending = false;
    const closeDeclined = () => {
      const tool = [...seen.values()].reverse().find(activity => activity.status === 'running');
      if (tool) emit({ ...tool, status: 'declined', completedAt: new Date().toISOString() });
      return Boolean(tool);
    };
    if (input.signal.aborted) throw stoppedError();
    input.onEvent({ kind: 'progress', text: 'agy 에 요청을 보내고 있습니다.', i18n: wire('wireWork.progress.sending', { engine: 'agy' }) });
    // Persist dispatch first. A storage error prevents sending (see onDispatch in engine-contract.ts).
    input.onDispatch?.();
    if (input.signal.aborted) throw stoppedError();
    const door = mcpNames.length ? await startAppMcpHttp(tools ?? [], { serverName: appServer, ...(relays ? { relays } : {}) }) : undefined;
    const mcp = door ? [...(tools ? [{ name: appServer, url: door.url, authorization: door.authorization }] : []),
      ...(relays ?? []).map(relay => ({ name: `lair_${relay.slug}_${mcpKey}`, url: door.relayUrl(relay.slug), authorization: door.authorization }))] : undefined;
    const outcome = await launchAgy({
      mcp, prepareHooks: auxiliary ? undefined : prepareHooks,
      binary, args, cwd: input.projectPath, env: { ...prepared.env, ...(input.extraEnv ?? {}), ...(input.autoCompactTokens ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(input.autoCompactTokens) } : {}) }, home: prepared.home, rules, signal: input.signal,
      onEvent: event => {
        try {
          if ('stepUsage' in event && event.stepUsage) stepUsages.set(event.stepUsage.id, event.stepUsage.usage);
          if (event.kind === 'usage' && event.checkpoint) checkpoint = event.checkpoint;
          else if (event.kind === 'init') {
            model = event.model ?? model;
            if (event.conversationId) { conversationId = event.conversationId; input.onEvent({ kind: 'thread', threadId: event.conversationId }); }
            if (hooks) input.onSteerReady?.(hooks.steer);
          } else if (event.kind === 'text') {
            reply += event.delta;
            input.onEvent({ kind: 'reply', text: reply });
          } else if (event.kind === 'tool') {
            // agy reaches every MCP tool through call_mcp_tool. Record the called server.tool and label app tools as other engines do.
            const called = event.name === 'call_mcp_tool' ? event.target : undefined;
            const shown = called ? { kind: 'tool' as const, title: called, ...appToolActivityTitle(called) } : agyToolActivity(event.name, event.target, event.steps);
            const title = shown.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
            // One plan row that each step update replaces, as for Codex and Grok.
            const id = shown.kind === 'plan' ? 'plan' : event.id;
            const previous = seen.get(id);
            // Keep declined tools marked as such even if agy 1.6.1 later reports ERROR.
            if (previous?.status === 'declined') return;
            const status = shown.kind === 'plan' || event.state === 'done' ? 'completed' : event.state === 'error' ? 'failed' : 'running';
            emit({ ...shown, id, status, title, startedAt: previous?.startedAt ?? new Date().toISOString(),
              ...(status !== 'running' ? { completedAt: new Date().toISOString() } : {}) });
            if (declinePending && !previous && status === 'running') { declinePending = false; closeDeclined(); }
          }
        } catch { /* Ignore listener failures so the run can continue. */ }
      },
    }).then(run => run.done).finally(async () => {
      hooks?.stop();
      door?.stop();
      if (mcp) await removeAgyMcp(prepared.home, mcpNames).catch(() => undefined);
    }).catch(error => { if (input.signal.aborted) throw stoppedError(); throw error; });
    if (input.signal.aborted) throw stoppedError();
    const result = outcome.result;
    const tail = outcome.stderr.replace(/^[\uDC00-\uDFFF]/, '').trim().split('\n').slice(-3).join('\n').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
    if (outcome.failure) throw new EngineFailure(outcome.failure.message, failureOf(outcome.failure.message), undefined, wireOf(outcome.failure));
    if (!result) {
      // Report a missing conversation ID on resume instead of silently starting over.
      // Before any text or tool event, raise ThreadLostError to recover via handoff after a workspace move. Otherwise keep the original failure.
      if (input.threadId && LOST_CONVERSATION.test(outcome.stderr)) {
        const lostWire = wire('wireEngine.failure.agyConversationLost', { detail: tail });
        if (!reply && !seen.size) throw new ThreadLostError(`이어 가려던 agy 대화를 찾지 못했습니다. ${tail}`.trim(), lostWire);
        throw new EngineFailure(`이어 가려던 agy 대화를 찾지 못했습니다. ${tail}`.trim(), 'other', undefined, lostWire);
      }
      const reason = `agy 가 결과를 알리지 않고 끝났습니다(종료 코드 ${String(outcome.signal ?? outcome.exitCode)}).${tail ? `\n${tail}` : ''}`;
      throw new EngineFailure(NOT_SIGNED_IN.test(outcome.stderr) ? LOGIN_NOTE : reason, NOT_SIGNED_IN.test(outcome.stderr) ? 'auth' : failureOf(outcome.stderr), causeOf(outcome.stderr),
        NOT_SIGNED_IN.test(outcome.stderr) ? wire('wireEngine.failure.agyNotSignedIn') : wire('wireEngine.failure.agyNoResult', { code: String(outcome.signal ?? outcome.exitCode), tail: tail ? `\n${tail}` : '' }));
    }
    if (agyFailed(result) || (auxiliary === 'compact' && result.status !== 'SUCCESS')) {
      const reason = (result.error || result.response || result.status).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '');
      if (input.threadId && LOST_CONVERSATION.test(reason)) {
        const lostWire = wire('wireEngine.failure.agyConversationLost', { detail: reason });
        if (!reply && !seen.size) throw new ThreadLostError(`이어 가려던 agy 대화를 찾지 못했습니다. ${reason}`, lostWire);
        throw new EngineFailure(`이어 가려던 agy 대화를 찾지 못했습니다. ${reason}`, 'other', undefined, lostWire);
      }
      throw new EngineFailure(NOT_SIGNED_IN.test(reason) ? LOGIN_NOTE : `agy 가 요청을 끝내지 못했습니다. ${reason}`, failureOf(reason), causeOf(reason),
        NOT_SIGNED_IN.test(reason) ? wire('wireEngine.failure.agyNotSignedIn') : wire('wireEngine.failure.agyNotFinished', { reason }));
    }
    const note = auxiliary ? undefined : deniedNote(result.denied, input.textLanguage);
    const body = (result.response || reply).trim();
    const final = note ? `${body}${body ? '\n\n' : ''}${note}` : body;
    if (final !== reply) input.onEvent({ kind: 'reply', text: final });
    // The result of a resumed conversation also counts its earlier requests, so a resumed run adds up its own steps.
    const usage = input.threadId ? agyStepsUsage(stepUsages) : agyUsage(result);
    return { reply: final, ...(auxiliary === 'compact' ? { compactUsage: checkpoint } : {}), ...(conversationId ? { threadId: conversationId } : {}), usage, ...(model ? { models: [model] } : {}) };
  }
}
