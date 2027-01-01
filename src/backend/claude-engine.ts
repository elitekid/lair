import { homedir, tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { engineChoice, engineShellPrefix, locateView } from './engine-choice';
import { spawnEngine, startEngine } from './engine-children';
import { choiceAttempt, LOCATE_RUN_BUDGET_MS, locateClaude, locateForRun, retryInterpreter } from './engine-locate';
import { withEngineFolders } from './engine-path';
import { EngineFailure, WorkerTimeoutError, type AccountRef, type CodingEngine } from './engine-contract';
import type { EngineInfo, EngineModel, EngineState, LimitWindow, ModelCompactRange } from '../shared/contracts';
import { claudeProviderEnv } from './provider-accounts';
import { CLAUDE_COMPACT_RESERVE_TOKENS, notSentError as runStopped, prepareClaudeLaunch, runClaudeCli } from './claude-cli';
import { channelSettings } from './claude-terminal-native';
import { compactClaude } from './claude-compact';
import { summarizeClaude } from './claude-summary';
import { abortError as workerStopped, runClaudeWorker } from './claude-worker';
import { claudeAccountStatus, logoutClaudeAccount, startClaudeLogin } from './claude-login';
import { parseClaudeUsage } from './limits';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { wire, wireKo, wireOf, WireError, type WireText } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';

// Tested stream JSON controls for initialization, approval prompts, interrupts and echoes on this version.
// Earlier versions remain unverified.
export const MINIMUM_VERSION = [2, 1, 280] as const;
const INSPECT_TIMEOUT = 25_000;
const MAX_DIAGNOSTIC = 64 * 1024;

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function asError(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }
function interrupted(): Error { return Object.assign(new Error('Claude 상태 확인을 멈췄어.'), { name: 'AbortError', i18n: wire('wireEngine.detail.claudeCheckStopped') }); }

/** Locate Claude Code using engine-locate for search order and diagnostics. */
export async function findClaudeBinary(): Promise<string> {
  const choice = await locateClaude();
  if (!choice.binary) throw choice.detailI18n ? new WireError(choice.detailI18n, choice.detail) : new Error(choice.detail);
  return choice.binary;
}

/** Launch entry point only. Retry failed automatic discovery briefly and report the same error as findClaudeBinary. */
export async function findClaudeBinaryForRun(signal: AbortSignal | undefined, budgetMs: number = LOCATE_RUN_BUDGET_MS, stopped: () => Error = runStopped): Promise<string> {
  return locateForRun(async () => choiceAttempt(await locateClaude()), signal, budgetMs, stopped);
}

/** Exclude host authentication, provider variables and configuration directory for additional accounts. */
const ACCOUNT_STRIP = /^(ANTHROPIC_.*|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_BEDROCK|CLAUDE_CODE_USE_VERTEX|CLAUDE_CONFIG_DIR)$/i;

/**
 * Inherit host login and settings, stripping only markers from the launching Claude session and Lair delegation.
 * For additional accounts, select their configuration directory and drop host credentials. Preserve HOME for macOS Keychain storage.
 */
export function claudeEnvironment(account?: AccountRef, model?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key) || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_ENTRYPOINT') delete env[key];
    else if (account && ACCOUNT_STRIP.test(key)) delete env[key];
    // Local models use engine compaction defaults. Inherited percentage overrides can cause repeated compaction in small contexts.
    else if (key.toUpperCase() === 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' && account?.provider?.config.kind === 'local') delete env[key];
  }
  if (account) env.CLAUDE_CONFIG_DIR = account.home;
  // Add only key, endpoint and background model to the additional account environment for connected accounts. Share setup across turns, compaction, summaries and model discovery.
  if (account?.provider) Object.assign(env, claudeProviderEnv(model ? { ...account.provider, model } : account.provider));
  // Let npm-installed Claude Code find node when launched from Finder.
  const result = withEngineFolders(env, [join(homedir(), '.claude', 'local')], engineShellPrefix('claude'));
  // PowerShell starts powershell.exe per command, using 3–4 times the CPU per turn on low-end Windows machines. Disable only with Git Bash.
  // Setting 0 without Git Bash leaves Claude without a shell. Respect explicit user settings.
  // https://code.claude.com/docs/en/tools-reference#powershell-tool
  // Windows environment names are case-insensitive. Check variants such as claude_code_use_powershell_tool.
  const userSetPowerShell = Object.keys(result).some(name => name.toLowerCase() === 'claude_code_use_powershell_tool' && result[name]);
  if (process.platform === 'win32' && !userSetPowerShell && hasGitBash(result)) result.CLAUDE_CODE_USE_POWERSHELL_TOOL = '0';
  return result;
}

/** Cache the last check to skip disk access on launches with unchanged PATH and CLAUDE_CODE_GIT_BASH_PATH. */
let gitBashMemo: { key: string; found: boolean } | undefined;
function hasGitBash(env: NodeJS.ProcessEnv): boolean {
  const pathKey = Object.keys(env).find(name => name.toLowerCase() === 'path');
  const pathValue = pathKey ? env[pathKey] ?? '' : '';
  const configured = env.CLAUDE_CODE_GIT_BASH_PATH ?? '';
  const key = `${pathValue}\0${configured}`;
  if (gitBashMemo?.key === key) return gitBashMemo.found;
  let found = false;
  if (configured) found = existsSync(configured);
  else {
    for (const folder of pathValue.split(delimiter)) {
      if (!folder || !existsSync(join(folder, 'git.exe'))) continue;
      found = existsSync(join(folder, '..', 'bin', 'bash.exe')) || existsSync(join(folder, 'bash.exe'));
      break;
    }
  }
  gitBashMemo = { key, found };
  return found;
}

/** Longest timeout Claude may give one Bash command. Claude Code stops at 10 minutes, too short for a long build with background commands off. */
const BASH_MAX_TIMEOUT = '3600000';

/**
 * Environment of chat, compaction, summaries and workers. Set tool related variables only here: the Bash description names the maximum,
 * and differing tool definitions lose the prompt cache.
 * Background commands die with the per-request process and cannot be tracked by the app, so commands stay in the foreground.
 */
function claudeRunEnvironment(account?: AccountRef, model?: string): NodeJS.ProcessEnv {
  const env = claudeEnvironment(account, model);
  // A maximum the user set wins. One in Claude settings env already overrides the process environment. The default timeout stays.
  const userMaximum = Object.keys(env).some(name => name.toUpperCase() === 'BASH_MAX_TIMEOUT_MS' && env[name]);
  return { ...env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ...(userMaximum ? {} : { BASH_MAX_TIMEOUT_MS: BASH_MAX_TIMEOUT }) };
}

/**
 * Localize CLAUDE_CODE_SILENT_TURN_REMINDER_TEXT in the app's answer language for turns with prolonged silence.
 * Set it only for chat, compaction and summaries. Leave workers and user settings files unchanged.
 * Precedence against the same variable in ~/.claude/settings.json env needs runtime verification.
 */
export function silentTurnEnvironment(env: NodeJS.ProcessEnv, languageName: string | undefined, language: InstructionLanguage): NodeJS.ProcessEnv {
  return languageName ? { ...env, CLAUDE_CODE_SILENT_TURN_REMINDER_TEXT: engineText(ENGINE_TEXT.silentTurn, language).silentTurn(languageName) } : env;
}

function parseVersion(text: string): number[] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? match.slice(1, 4).map(Number) : null;
}
function older(version: number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    if (version[index] !== minimum[index]) return version[index] < minimum[index];
  }
  return false;
}

/** Stream one child's stdout by line and await exit. Terminate only that child on timeout or cancellation. */
async function runChild(binary: string, args: string[], signal: AbortSignal | undefined,
  onLine: (line: string, end: () => void) => void, write?: (stdin: NodeJS.WritableStream) => void, env: NodeJS.ProcessEnv = claudeEnvironment(), timeout = INSPECT_TIMEOUT): Promise<string> {
  if (signal?.aborted) throw interrupted();
  const child = await startEngine('claude', () => spawnEngine('claude', binary, args, { cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), signal, interrupted);
  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = '';
    let stderr = '';
    let failure: Error | undefined;
    let settled = false;
    const kill = (reason: Error) => {
      failure ??= reason;
      if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGTERM'); } catch { /* Check on close. */ } }
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* Ignore termination errors. */ } } }, 2000).unref();
    };
    const deadline = setTimeout(() => kill(new WireError(wire('wireEngine.claude.timeout'), 'Claude Code가 제한 시간 안에 응답하지 않았어.')), timeout);
    const onAbort = () => kill(interrupted());
    signal?.addEventListener('abort', onAbort, { once: true });
    const end = () => { try { child.stdin.end(); } catch { /* Ignore input close errors. */ } };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_DIAGNOSTIC * 64) { kill(new WireError(wire('wireEngine.claude.tooLong'), 'Claude Code 응답이 너무 길어.')); return; }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) { try { onLine(line, end); } catch (error) { kill(asError(error)); } }
      }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', error => kill(error));
    child.stdin.on('error', () => { /* Ignore if the child exits first. */ });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (buffer.trim()) { try { onLine(buffer, end); } catch { /* Ignore the final fragment. */ } }
      if (failure) { rejectPromise(failure); return; }
      if (code !== 0) {
        const tail = stderr.trim() ? `\n${stderr.trim().split('\n').slice(-3).join('\n')}` : '';
        rejectPromise(new WireError(wire('wireEngine.claude.exited', { code: String(code), tail }), `Claude Code가 종료 코드 ${String(code)}로 끝났어.${tail}`));
        return;
      }
      resolvePromise(stderr);
    });
    if (write) write(child.stdin); else end();
  });
}

async function readVersion(binary: string, signal?: AbortSignal): Promise<string> {
  let text = '';
  await runChild(binary, ['--version'], signal, line => { text += `${line}\n`; });
  return text.trim();
}

interface Handshake { account?: RecordValue; models: EngineModel[] }

/**
 * Claude Code 2.1.257 on Windows labels models "Fable" or "Opus (1M context)" and puts versions in description prefixes such as "Fable 5.1".
 * Version 2.1.283 on macOS includes versions in labels. For unversioned labels, insert the version after the matching family name
 * from the description prefix. Format the default as "Default model (model name)" as for Grok.
 * Signed-out 2.1.283 uses "Use the default model (currently Opus 5.5)", so search anywhere in the prefix only for default.
 */
/** Extract the model from the default description prefix (e.g. "Opus 5.5 · …" gives "Opus 5.5") for display and launch. */
function claudeDefaultName(description: string | undefined): string | undefined {
  const first = description?.split(' · ')[0]?.trim() ?? '';
  const current = /^([A-Z][A-Za-z]+) (\d+(?:\.\d+)*)\b/.exec(first) ?? /\b([A-Z][A-Za-z]+) (\d+(?:\.\d+)*)\b/.exec(first);
  return current ? `${current[1]} ${current[2]}` : undefined;
}

export function claudeModelLabel(id: string, displayName: string | undefined, description: string | undefined): string {
  const name = displayName?.trim() || id;
  if (id === 'default') {
    const current = claudeDefaultName(description);
    return current ? `기본 모델(${current})` : name;
  }
  const first = description?.split(' · ')[0]?.trim() ?? '';
  const lead = /^([A-Z][A-Za-z]+) (\d+(?:\.\d+)*)\b/.exec(first);
  if (!lead || /[A-Za-z] \d+(?:\.\d+)*(?=$|[\s)])/.test(name)) return name;
  const at = name.toLowerCase().indexOf(lead[1].toLowerCase());
  return at < 0 ? name : `${name.slice(0, at + lead[1].length)} ${lead[2]}${name.slice(at + lead[1].length)}`;
}

/** Return the default model label key and arguments when applicable, matching claudeModelLabel. */
function claudeModelLabelI18n(id: string, description: string | undefined): WireText | undefined {
  if (id !== 'default') return undefined;
  const current = claudeDefaultName(description);
  return current ? wire('wireEngine.model.defaultNamed', { name: current }) : undefined;
}

/**
 * Claude Code 2.x -p with --model omitted or default can run Sonnet 5.5 even when initialization reports Opus 5.5.
 * Observed on Ultra, whose documented default is Opus 5.5. Match the default description's model name against initialization labels.
 * Cache the matching value (e.g. opus) per account and pass it for default runs. Fall back to CLI defaults if unmatched.
 * Compare labels derived from initialization display names. Refresh the bounded backend memory cache on each account check.
 */
const DEFAULT_MODEL_LIMIT = 16;
const defaultModelValue = new Map<string, string>();
const accountKey = (account?: AccountRef): string => `${account?.id ?? ''}\0${account?.home ?? ''}`;

function rememberDefaultModel(account: AccountRef | undefined, models: readonly EngineModel[]): void {
  const name = claudeDefaultName(models.find(model => model.id === 'default')?.note)?.toLowerCase();
  const value = name ? models.find(model => model.id !== 'default' && model.label.trim().toLowerCase() === name)?.id : undefined;
  const key = accountKey(account);
  defaultModelValue.delete(key);
  if (!value) return;
  // Evict least recently checked accounts above DEFAULT_MODEL_LIMIT to age out deleted accounts. Refill on the next check.
  if (defaultModelValue.size >= DEFAULT_MODEL_LIMIT) defaultModelValue.delete(defaultModelValue.keys().next().value as string);
  defaultModelValue.set(key, value);
}

/** Resolve default to the account's initialized model value when available, otherwise pass through. */
function claudeRunModel(model: string, account?: AccountRef): string {
  return model === 'default' ? defaultModelValue.get(accountKey(account)) ?? model : model;
}

/**
 * Initialize without calling a model to retrieve account and model information.
 * Disable user MCP and channel plugins regardless of settings because initialization needs neither.
 */
async function handshake(binary: string, signal?: AbortSignal, account?: AccountRef): Promise<Handshake> {
  let found: Handshake | undefined;
  let refused: string | undefined;
  await runChild(binary, ['-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config', '--settings', JSON.stringify(channelSettings(undefined, account?.home))], signal,
    (line, end) => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; }
      if (message?.type !== 'control_response') return;
      const response = object(message.response);
      if (response?.request_id !== 'lair-inspect') return;
      if (response.subtype === 'error') refused = typeof response.error === 'string' ? response.error : '초기화를 거절했어.';
      else {
        const body = object(response.response) ?? {};
        const rawModels = Array.isArray(body.models) ? body.models : [];
        const models = rawModels.map(item => {
          const model = object(item);
          const id = typeof model?.value === 'string' ? model.value : typeof item === 'string' ? item : '';
          const note = typeof model?.description === 'string' && model.description.trim() ? model.description.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : undefined;
          const label = claudeModelLabel(id, typeof model?.displayName === 'string' ? model.displayName : undefined, note).slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
          // Include effort only with supportsEffort and a list of levels.
          const levels = model?.supportsEffort === true && Array.isArray(model.supportedEffortLevels)
            ? model.supportedEffortLevels.filter((level): level is string => typeof level === 'string' && level.length >= 1 && level.length <= 40).slice(0, 12) : [];
          const labelI18n = claudeModelLabelI18n(id, note);
          const resolvedModel = model?.resolvedModel;
          // Offer the 'fast' speed tier only with supportsFastMode.
          const fast = model?.supportsFastMode === true ? [{ id: 'fast', label: 'Fast', descriptionI18n: wire('wireEngine.speed.claudeFast') }] : [];
          return { id, label, ...(labelI18n ? { labelI18n } : {}), ...(note ? { note } : {}),
            ...(id !== 'default' && typeof resolvedModel === 'string' && resolvedModel && resolvedModel !== id && resolvedModel.length <= 200 ? { resolvedModel } : {}),
            ...(levels.length ? { efforts: levels.map(value => ({ value })) } : {}), ...(fast.length ? { speeds: fast } : {}) };
        }).filter(model => model.id && model.id.length <= 120).slice(0, 40);
        found = { account: object(body.account), models };
      }
      end();
    },
    stdin => { stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'lair-inspect', request: { subtype: 'initialize' } })}\n`); },
    claudeEnvironment(account));
  if (refused) throw new WireError(wire('wireEngine.claude.initRefused', { reason: refused }), `Claude Code가 초기화를 거절했어. ${refused}`);
  if (!found) throw new WireError(wire('wireEngine.claude.initNoReply'), 'Claude Code가 초기화에 응답하지 않았어.');
  return found;
}

/**
 * Check expired logins via claude auth status --json. Metadata-only handshakes and /usage without auth diagnostics can leave expired sessions ready.
 * Never reject. Return false for timeout, cancellation, excessive output, launch errors or unreadable responses.
 */
async function claudeSignedOut(binary: string, signal?: AbortSignal, account?: AccountRef): Promise<boolean> {
  let text = '';
  try { await runChild(binary, ['auth', 'status', '--json'], signal, line => { text += `${line}\n`; }, undefined, claudeEnvironment(account)); }
  catch (error) {
    // Trust output only after a normal exit (rc 1 when signed out). Return false on timeout, cancellation, overflow or launch failure.
    if (wireOf(error)?.key !== 'wireEngine.claude.exited') return false;
  }
  try {
    const status = object(JSON.parse(text));
    return status?.loggedIn === false && status.apiProvider === 'firstParty';
  } catch { return false; }
}

/** Check the specified account's directory when supplied. Installation and version are shared with the default account. */
async function inspectClaude(signal?: AbortSignal, account?: AccountRef): Promise<EngineInfo> {
  const minimumVersion = MINIMUM_VERSION.join('.');
  // Preserve the raw version including suffix and channel in all results once known.
  const raw: Partial<EngineInfo> = {};
  const info = (state: EngineState, detail: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({
    available: state === 'ready' || state === 'usage-limit' || state === 'unknown',
    state, detail, minimumVersion, checkedAt: new Date().toISOString(), ...raw, ...extra,
  });
  let binary: string;
  try { binary = await findClaudeBinary(); }
  catch (error) {
    const choice = engineChoice('claude');
    const locate = locateView(choice);
    const detailI18n = choice?.detailI18n;
    if (choice?.explicitUnusable || choice?.hideInstall) return { ...info('unknown', choice.detail, { locate, detailI18n }), available: false };
    return info('missing', choice?.detail ?? asError(error).message, { locate, detailI18n });
  }
  let output: string;
  try { output = await readVersion(binary, signal); }
  catch (error) {
    if (signal?.aborted) throw error;
    try {
      const retried = await retryInterpreter('claude', error, () => readVersion(binary, signal));
      if (retried === undefined) return info('unknown', `Claude Code 버전을 확인하지 못했어. ${asError(error).message} 고른 경로: ${binary}`, { detailI18n: wire('wireEngine.detail.versionFailed', { name: 'Claude Code', ...wireReason(error), path: binary }) });
      output = retried;
    } catch (again) {
      if (signal?.aborted) throw again;
      return info('unknown', `Claude Code 버전을 확인하지 못했어. ${asError(again).message} 고른 경로: ${binary}`, { detailI18n: wire('wireEngine.detail.versionFailed', { name: 'Claude Code', ...wireReason(again), path: binary }) });
    }
  }
  const parsed = parseVersion(output);
  if (!parsed) {
    const first = output.split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    return info('unknown', `Claude Code 버전 형식을 알 수 없어. ${first || '빈 응답'}`, { detailI18n: first ? wire('wireEngine.detail.versionFormat', { name: 'Claude Code', output: first }) : wire('wireEngine.detail.versionFormatEmpty', { name: 'Claude Code' }) });
  }
  const version = parsed.join('.');
  const full = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(output)?.[0];
  if (full) raw.versionFull = full;
  if (older(parsed, MINIMUM_VERSION)) {
    return info('unsupported-version', `지원하지 않는 Claude Code 버전이야(${version}). ${minimumVersion} 이상으로 업데이트해 줘.`, { version, detailI18n: wire('wireEngine.detail.unsupported', { name: 'Claude Code', version, minimum: minimumVersion }) });
  }
  // For connected accounts check installation and version only. The runner supplies status without login or subscription checks. Fetch engine models only for API key accounts.
  if (account?.provider && (account.provider.config.kind !== 'api-key' || account.provider.versionOnly)) return info('ready', `Claude Code ${version}`, { version });
  let found: Handshake;
  try { found = await handshake(binary, signal, account); }
  catch (error) {
    if (signal?.aborted) throw error;
    return info('unknown', `Claude Code ${version} · 계정 상태를 확인하지 못했어. ${asError(error).message}`, { version, detailI18n: wire('wireEngine.detail.accountUnknown', { head: `Claude Code ${version}`, ...wireReason(error) }) });
  }
  rememberDefaultModel(account, found.models);
  const profile = found.account;
  const email = typeof profile?.email === 'string' ? profile.email : undefined;
  const plan = typeof profile?.subscriptionType === 'string' ? profile.subscriptionType : undefined;
  const provider = typeof profile?.apiProvider === 'string' ? profile.apiProvider : 'firstParty';
  const models = found.models.length ? { models: found.models } : {};
  if (account?.provider) return info('ready', `Claude Code ${version}`, { version, account: { kind: 'api-key' }, ...models });
  if (email || plan) {
    if (await claudeSignedOut(binary, signal, account)) {
      const signedOutText = wire('wireEngine.detail.loginSignedOut', { head: `Claude Code ${version}` });
      return info('login-required', wireKo(signedOutText), { version, account: { kind: 'none' }, detailI18n: signedOutText, ...models });
    }
    return info('ready', `Claude Code ${version} · ${plan ?? 'Claude'}${email ? ` · ${email}` : ''}`, { version, account: { kind: 'claude', email, plan }, detailI18n: wire('wireEngine.detail.readyWho', { head: `Claude Code ${version}`, who: `${plan ?? 'Claude'}${email ? ` · ${email}` : ''}` }), ...models });
  }
  if (provider !== 'firstParty') {
    return info('ready', `Claude Code ${version} · ${provider}`, { version, account: { kind: provider === 'bedrock' ? 'bedrock' : 'other' }, detailI18n: wire('wireEngine.detail.readyWho', { head: `Claude Code ${version}`, who: provider }), ...models });
  }
  // Additional accounts omit the host API key. Sign in from the account row in settings.
  if (account) return info('login-required', `Claude Code ${version} · 이 계정은 로그인이 필요해. 설정의 계정 줄에서 로그인해 줘.`, { version, account: { kind: 'none' }, detailI18n: wire('wireEngine.detail.loginNeededRow', { head: `Claude Code ${version}` }), ...models });
  if (process.env.ANTHROPIC_API_KEY?.trim()) {
    return info('ready', `Claude Code ${version} · API 키`, { version, account: { kind: 'api-key' }, detailI18n: wire('wireEngine.detail.readyApiKey', { head: `Claude Code ${version}` }), ...models });
  }
  return info('login-required', `Claude Code ${version} · 로그인돼 있지 않아. 터미널에서 claude를 실행해 로그인한 뒤 다시 확인해 줘.`,
    { version, account: { kind: 'none' }, detailI18n: wire('wireEngine.detail.loginNeededClaudeTerminal', { head: `Claude Code ${version}` }), ...models });
}

/**
 * Read subscription limits via Claude Code "/usage" without a turn. Disable user settings and tools
 * and skip session history. Claude Code handles authentication without invoking a model.
 */
async function readClaudeLimits(signal?: AbortSignal, account?: AccountRef): Promise<{ windows: LimitWindow[] }> {
  const binary = await findClaudeBinary();
  let text: string | undefined;
  let failure: unknown;
  try {
    await runChild(binary, ['--safe-mode', '-p', '/usage', '--output-format', 'stream-json', '--verbose', '--tools', '',
      '--no-session-persistence', '--permission-mode', 'dontAsk'], signal, line => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; }
      if (message?.type === 'result' && typeof message.result === 'string') text = message.result.slice(0, 20_000).replace(/[\uD800-\uDBFF]$/, '');
    }, undefined, claudeEnvironment(account));
  } catch (error) { failure = error; }
  const windows = text ? parseClaudeUsage(text) : [];
  if (windows.length) return { windows };
  if (text && /not logged in|run \/login/i.test(text)) throw new EngineFailure('로그인 필요', 'auth', undefined, wire('wireEngine.claude.usageLoginNeeded'));
  if (failure) throw asError(failure);
  throw new WireError(wire(text === undefined ? 'wireEngine.claude.usageNoReply' : 'wireEngine.claude.usageFormat'), text === undefined ? 'Claude Code가 사용량 조회에 답하지 않았어' : '사용량 글의 형식을 알 수 없어');
}

/** Each model takes one to two seconds. */
const RANGES_TIMEOUT = 90_000;
/** Claude Code raises CLAUDE_CODE_AUTO_COMPACT_WINDOW to at least this (measured with 2.1.357). */
const CLAUDE_MIN_COMPACT_WINDOW = 100_000;

/**
 * Ask one control session for the context window of each model (get_context_usage after set_model) without calling a model.
 * Leave out user settings, tools and inherited compaction overrides, which would change the reported window.
 */
async function readClaudeCompactRanges(models: readonly EngineModel[], signal?: AbortSignal, account?: AccountRef): Promise<Map<string, ModelCompactRange>> {
  const ranges = new Map<string, ModelCompactRange>();
  // Aliases of one model share an answer.
  const groups = new Map<string, string[]>();
  for (const { id, resolvedModel } of models) {
    const run = resolvedModel ?? claudeRunModel(id, account);
    groups.set(run, [...(groups.get(run) ?? []), id]);
  }
  const queue = [...groups];
  if (!queue.length) return ranges;
  const env = claudeEnvironment(account);
  for (const key of Object.keys(env)) if (/^(CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)$/i.test(key)) delete env[key];
  let input: NodeJS.WritableStream | undefined;
  const send = (id: string, request: RecordValue) => { input?.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`); };
  let at = -1;
  const next = (end: () => void) => {
    at += 1;
    if (at < queue.length) send(`set-${at}`, { subtype: 'set_model', model: queue[at][0] });
    else end();
  };
  try {
    await runChild(await findClaudeBinary(), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio',
      '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--system-prompt', 'x', '--disable-slash-commands', '--no-session-persistence'], signal, (line, end) => {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { return; }
      const response = message?.type === 'control_response' ? object(message.response) : undefined;
      if (!response) return;
      const failed = response.subtype === 'error';
      if (response.request_id === 'init') { if (failed) end(); else next(end); return; }
      // The model change applies only once answered, so ask for usage afterwards.
      if (response.request_id === `set-${at}`) { if (failed) next(end); else send(`usage-${at}`, { subtype: 'get_context_usage' }); return; }
      if (response.request_id !== `usage-${at}`) return;
      const usage = object(response.response);
      const { rawMaxTokens, autoCompactThreshold, autoWindowAhead } = usage ?? {};
      if (typeof rawMaxTokens === 'number' && rawMaxTokens >= CLAUDE_MIN_COMPACT_WINDOW) {
        const point = typeof autoWindowAhead === 'number' && autoWindowAhead > CLAUDE_COMPACT_RESERVE_TOKENS ? autoWindowAhead - CLAUDE_COMPACT_RESERVE_TOKENS
          : typeof autoCompactThreshold === 'number' && autoCompactThreshold > 0 ? autoCompactThreshold : undefined;
        const range = { min: CLAUDE_MIN_COMPACT_WINDOW - CLAUDE_COMPACT_RESERVE_TOKENS, max: rawMaxTokens - CLAUDE_COMPACT_RESERVE_TOKENS, ...(point ? { default: point } : {}) };
        for (const id of queue[at][1]) ranges.set(id, range);
        // The CLI learns autoWindowAhead shortly after it starts, so ask once more at the end about models answered without it.
        if (autoWindowAhead === undefined && at < groups.size) queue.push(queue[at]);
      }
      next(end);
    }, stdin => { input = stdin; send('init', { subtype: 'initialize' }); }, env, RANGES_TIMEOUT);
  } catch (error) {
    // Keep the answers received before a timeout.
    if (signal?.aborted || !ranges.size) throw error;
  }
  return ranges;
}

export function createClaudeEngine(): CodingEngine {
  return {
    id: 'claude',
    // New conversations use Claude Code defaults from user model settings or the account. Record the actual model from results.
    // Resolve the initialization description to a launch value via claudeRunModel.
    defaultModel: 'default',
    fallbackModels: ['default', 'opus', 'sonnet', 'haiku'],
    // Verified base64 images, per-call command, file and MCP approvals, priority now steering, interrupt, --resume and "/compact". No isolation.
    // Verified branching via --fork-session and summary handoff without persistence.
    // Verified pipe login and per-directory login via CLAUDE_CONFIG_DIR with separate Keychain entries.
    capabilities: { images: true, approvals: true, steer: true, steerAttachments: true, stop: true, resume: true, sandbox: 'none', compaction: true, summary: true, questions: true, worker: true, workerModes: ['research', 'generate', 'write', 'check'], accounts: true,
      web: { off: true, sites: 'enforced' },
      rewind: 'message' },
    appRules: 'system',
    inspect: inspectClaude,
    readLimits: readClaudeLimits,
    readCompactRanges: readClaudeCompactRanges,
    async run(input) {
      const binary = await findClaudeBinaryForRun(input.signal);
      // Rediscovery can clear shellFolders. Reading the resolver PATH afterwards retains supplemental entries.
      return runClaudeCli({ ...input, model: claudeRunModel(input.model, input.account) }, binary, silentTurnEnvironment(claudeRunEnvironment(input.account, input.model), input.answerLanguage?.name, input.instructionLanguage));
    },
    async prepare(input) {
      // Prepare once as in run and return the launch specification and fingerprint.
      const binary = await findClaudeBinaryForRun(input.signal);
      return prepareClaudeLaunch({ ...input, model: claudeRunModel(input.model, input.account) }, binary, silentTurnEnvironment(claudeRunEnvironment(input.account, input.model), input.answerLanguage?.name, input.instructionLanguage));
    },
    async compact(input) {
      // Use the regular request environment and account.
      const binary = await findClaudeBinaryForRun(input.signal);
      return compactClaude({ ...input, model: claudeRunModel(input.model, input.account) }, binary, silentTurnEnvironment(claudeRunEnvironment(input.account, input.model), input.answerLanguageName, input.instructionLanguage));
    },
    async summarize(input) {
      // Use the regular request environment and account.
      const binary = await findClaudeBinaryForRun(input.signal);
      return summarizeClaude({ ...input, model: claudeRunModel(input.model, input.account) }, binary, silentTurnEnvironment(claudeRunEnvironment(input.account, input.model), input.answerLanguageName, input.instructionLanguage));
    },
    async runWorker(input) {
      // Run delegated workers with the specified account directory and connection settings or the default account.
      // Include executable discovery and model checks in the timeout.
      const startedAt = Date.now();
      // Limit rediscovery to 5 seconds or the remaining worker budget, whichever is smaller. Time out if exhausted.
      const budget = Math.min(LOCATE_RUN_BUDGET_MS, input.timeoutMs - (Date.now() - startedAt));
      if (budget <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      const binary = await findClaudeBinaryForRun(input.signal, budget, workerStopped);
      const left = input.timeoutMs - (Date.now() - startedAt);
      if (left <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      return runClaudeWorker({ ...input, model: claudeRunModel(input.model, input.account), timeoutMs: left }, binary, claudeRunEnvironment(input.account, input.model));
    },
    async loginAccount(account, signal) {
      return startClaudeLogin(await findClaudeBinary(), claudeEnvironment(account), account, signal);
    },
    async logoutAccount(account) {
      const binary = await findClaudeBinary();
      const env = claudeEnvironment(account);
      // Skip logout when already signed out.
      if (!(await claudeAccountStatus(binary, env, account)).loggedIn) return;
      await logoutClaudeAccount(binary, env, account);
    },
  };
}
