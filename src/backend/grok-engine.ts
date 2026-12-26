// Launch Grok ACP per request with the app's dedicated Grok directory.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix, win32 } from 'node:path';
import { engineChoice, locateView } from './engine-choice';
import { spawnEngine } from './engine-children';
import { runCollectedCommand, stdinGone } from './engine-command';
import { choiceAttempt, LOCATE_RUN_BUDGET_MS, locateForRun, locateGrok, retryInterpreter } from './engine-locate';
import { OFFICIAL_DOWNLOAD_FILE, grokOfficialCopy, parseGrokCli, realHome } from './engine-source';
import { EngineFailure, WorkerTimeoutError, type AccountRef, type CodingEngine, type EngineInput } from './engine-contract';
import { AUTO_COMPACT_MIN_TOKENS, type EngineInfo, type EngineModel, type EngineState, type LimitWindow } from '../shared/contracts';
import { grokBillingWindows } from './limits';
import { prepareGrokHome, prepareGrokWorker } from './grok-home';
import { redactProviderKeys } from './provider-accounts';
import { notSentError as runStopped, runGrokAcp } from './grok-acp';
import { abortError as workerStopped, runGrokWorker } from './grok-worker';
import { effectiveCapabilities } from './delegation/capabilities';
import { logoutGrok, startGrokLogin } from './grok-login';
import { ENGINE_IMAGE_INPUT } from './engine-images';
import { wire, WireError } from '../shared/i18n/wire';
import { wireReason } from './wire-reason';

// Version tested for ACP, hook approval and permission prompts. Reject earlier versions because plugin hooks and permission handling differ.
export const MINIMUM_VERSION = [1, 0, 41] as const;
const VERSION_TIMEOUT = 10_000;
const MODELS_TIMEOUT = 25_000;
const NAMES_TIMEOUT = 15_000;
const MAX_OUTPUT = 256 * 1024;
/** Handoff summary timeout, matching SUMMARY_TIMEOUT in claude-summary.ts. */
const SUMMARY_TIMEOUT = 5 * 60_000;
const BILLING_TIMEOUT = 15_000;
const BILLING_MAX_OUTPUT = 1024 * 1024;

function asError(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }

/** Locate installed grok. engine-locate handles search order and diagnostics. */
export async function findGrokBinary(): Promise<string> {
  const choice = await locateGrok();
  if (!choice.binary) throw choice.detailI18n ? new WireError(choice.detailI18n, choice.detail) : new Error(choice.detail);
  return choice.binary;
}

/** Launch entry points only. Briefly retry automatic discovery misses. Use the same errors as findGrokBinary. */
export async function findGrokBinaryForRun(signal: AbortSignal | undefined, budgetMs: number = LOCATE_RUN_BUDGET_MS, stopped: () => Error = runStopped): Promise<string> {
  return locateForRun(async () => choiceAttempt(await locateGrok()), signal, budgetMs, stopped);
}

/** Run one grok command and collect stdout and stderr. Terminate on timeout or stop. */
export function runGrokCommand(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number,
  signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // Skip leading leader socket arguments to get the command name.
  const command = args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '--leader-socket') ?? args.find(arg => arg.startsWith('--') && arg !== '--leader-socket') ?? '';
  return runCollectedCommand('grok', binary, args, env, cwd, timeoutMs, MAX_OUTPUT, {
    timeout: `grok ${command}이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았어.`,
    timeoutI18n: wire('wireEngine.grok.commandTimeout', { command, seconds: Math.round(timeoutMs / 1000) }),
    aborted: 'Grok 상태 확인을 멈췄어.',
  }, signal);
}

function parseVersion(text: string): number[] | null {
  const match = /\bgrok\s+(\d+)\.(\d+)\.(\d+)/i.exec(text);
  return match ? match.slice(1, 4).map(Number) : null;
}

function older(version: number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    if ((version[index] ?? 0) !== minimum[index]) return (version[index] ?? 0) < minimum[index];
  }
  return false;
}

/** Grok compacts at this percentage of the context window unless the model catalog sets another (measured with 1.0.116). */
const GROK_DEFAULT_COMPACT_PERCENT = 85;

/** Compaction percentages the model catalog in the Grok home sets, by model ID. */
async function readCompactPercents(home: string): Promise<Map<string, number>> {
  const percents = new Map<string, number>();
  try {
    const { models } = JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8')) as { models?: Record<string, { info?: { auto_compact_threshold_percent?: unknown } } | null> };
    for (const [id, entry] of Object.entries(models ?? {})) {
      const percent = entry?.info?.auto_compact_threshold_percent;
      if (typeof percent === 'number' && percent > 0 && percent <= 100) percents.set(id, percent);
    }
  } catch { /* No catalog before the first login. */ }
  return percents;
}

interface GrokModelInfo { name: string; description?: string; window?: number }

/**
 * Read display names, descriptions and context windows from the model list in the Grok ACP initialization response.
 * `grok models` prints only IDs. Initialization calls no model. Return an empty map on failure so the UI uses IDs.
 */
function readModelNames(binary: string, env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal): Promise<Map<string, GrokModelInfo>> {
  return new Promise(resolvePromise => {
    const names = new Map<string, GrokModelInfo>();
    if (signal?.aborted) { resolvePromise(names); return; }
    const child = spawnEngine('grok', binary, ['agent', '--no-leader', 'stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buffer = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      try { child.stdin.end(); } catch { /* Already closed. */ }
      try { child.kill(); } catch { /* Already exited. */ }
      resolvePromise(names);
    };
    const timer = setTimeout(done, NAMES_TIMEOUT);
    signal?.addEventListener('abort', done, { once: true });
    child.on('error', done);
    child.on('close', done);
    child.stdin.on('error', () => { /* Finish on close. */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_OUTPUT * 4 && !buffer.includes('\n')) { done(); return; }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        let message: { id?: unknown; result?: { _meta?: { modelState?: { availableModels?: unknown } } } } | undefined;
        try { message = line ? JSON.parse(line) : undefined; } catch { continue; }
        if (message?.id !== 1) continue;
        const models = message.result?._meta?.modelState?.availableModels;
        for (const item of Array.isArray(models) ? models : []) {
          const { modelId, name, description, _meta } = (item ?? {}) as { modelId?: unknown; name?: unknown; description?: unknown; _meta?: { totalContextTokens?: unknown } | null };
          const window = _meta?.totalContextTokens;
          if (typeof modelId !== 'string' || typeof name !== 'string' || !name.trim() || name.length > 80) continue;
          names.set(modelId, { name: name.trim(), ...(typeof description === 'string' && description.trim() ? { description: description.trim().slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}),
            ...(typeof window === 'number' && window > AUTO_COMPACT_MIN_TOKENS ? { window } : {}) });
        }
        done();
        return;
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'lair', title: 'Lair', version: '0.1.0' } } })}\n`);
  });
}

/** Parse `grok models` rows (* default, - others) with the default first. */
function parseModels(text: string): { models: EngineModel[]; defaultId?: string } {
  const models: EngineModel[] = [];
  let defaultId: string | undefined;
  for (const line of text.split('\n')) {
    const match = /^\s*([*-])\s+([a-z\d][a-z\d._:-]{0,127})(\s+\(default\))?\s*$/i.exec(line);
    if (!match) continue;
    if (models.some(model => model.id === match[2])) continue;
    if (match[1] === '*' || match[3]) defaultId = match[2];
    models.push({ id: match[2], label: match[2] });
  }
  return { models, defaultId };
}

// Keep official download filename rules centralized in OFFICIAL_DOWNLOAD_FILE in engine-source.
const CONFIRMED_CHANNEL_VERSION = 1;
const SMALL_JSON_LIMIT = 64 * 1024;

type GrokChannel = 'stable' | 'alpha';

/**
 * Installation home for version output lacking a channel. Require the resolved path to match the official installer layout `<home>/downloads/grok-<version>-<platform>[.exe]`
 * or `<home>/downloads/grok-<os>-<arch>[.exe]`.
 * On Windows the installer copies the download to `<home>\.grok\bin\grok.exe`. Return `<home>\.grok` if engine-source detects that layout.
 * Ignore user GROK_HOME and GROK_BIN_DIR overrides since the app skips updates when either is set (engine-source).
 */
async function officialInstallHome(binary: string): Promise<string | undefined> {
  if (process.env.GROK_HOME?.trim() || process.env.GROK_BIN_DIR?.trim()) return undefined;
  let real: string;
  try { real = await realpath(binary); } catch { return undefined; }
  const win = process.platform === 'win32';
  const pathApi = win ? win32 : posix;
  const folder = pathApi.dirname(real);
  if (pathApi.basename(folder).toLowerCase() === 'downloads' && OFFICIAL_DOWNLOAD_FILE.test(pathApi.basename(real))) {
    const home = pathApi.dirname(folder);
    return home && home !== folder ? home : undefined;
  }
  if (win) {
    const home = realHome();
    if (grokOfficialCopy(real, home, process.env, true)) return win32.join(home, '.grok');
  }
  return undefined;
}

/**
 * Read the official installer channel in config.toml [cli]. Recognize a record only when installer is exactly "internal".
 * Ambiguous declarations (quoted dotted keys, inline tables, etc.) yield 'unknown'. Otherwise a missing channel means stable, "alpha" means alpha and other values such as enterprise yield 'unknown'. Return undefined without a record.
 * Read only small text files and never authentication files.
 */
async function installerChannel(installHome: string): Promise<GrokChannel | 'unknown' | undefined> {
  let text: string;
  try {
    const path = join(installHome, 'config.toml');
    const info = await stat(path);
    if (!info.isFile() || info.size > SMALL_JSON_LIMIT) return undefined;
    text = await readFile(path, 'utf8');
  } catch { return undefined; }
  const record = parseGrokCli(text);
  if (record.installer !== 'internal') return undefined;
  if (record.ambiguous) return 'unknown';
  if (record.channel === undefined) return 'stable';
  return record.channel === 'alpha' ? 'alpha' : 'unknown';
}

/** Read one small JSON version or channel metadata file, never credentials. Return undefined for oversized, unreadable or invalid files. */
async function readSmallJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > SMALL_JSON_LIMIT) return undefined;
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/**
 * Compare version.json with the running version. Both full strings must be valid versions allowing only surrounding whitespace.
 * All three numeric components and prerelease suffixes (such as -alpha.1) must match exactly. A suffix on only one side is a mismatch.
 */
function sameRelease(recorded: string, running: string): boolean {
  const read = (text: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(text.trim());
  const a = read(recorded);
  const b = read(running);
  if (!a || !b) return false;
  return a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4];
}

/** Trust a label only if its home's version.json version matches the running version. Stale labels cannot establish the channel. */
async function tagTrusted(home: string, running: string): Promise<boolean> {
  const version = (await readSmallJson(join(home, 'version.json')))?.version;
  return typeof version === 'string' && sameRelease(version, running);
}

/** App-confirmed channel record stored separately from account folders (engine-homes/grok/<id>). */
function confirmedChannelFile(dataDir: string): string { return join(dataDir, 'engine-homes', 'grok', 'confirmed-channel.json'); }

async function executableIdentity(binary: string): Promise<{ path: string; size: number; mtimeMs: number } | undefined> {
  try {
    const path = await realpath(binary);
    const info = await stat(path);
    return info.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : undefined;
  } catch { return undefined; }
}

function userOverridesGrokHome(): boolean { return Boolean(process.env.GROK_HOME?.trim() || process.env.GROK_BIN_DIR?.trim()); }

/** Return the recorded channel only for an exact executable match (real path, size, modification time) and version match. Skip reading with overrides. */
async function confirmedChannel(dataDir: string, binary: string, running: string): Promise<GrokChannel | undefined> {
  if (userOverridesGrokHome()) return undefined;
  const record = await readSmallJson(confirmedChannelFile(dataDir));
  if (!record || record.schema !== CONFIRMED_CHANNEL_VERSION) return undefined;
  if (record.channel !== 'stable' && record.channel !== 'alpha') return undefined;
  const current = await executableIdentity(binary);
  if (!current || record.path !== current.path || record.size !== current.size || record.mtimeMs !== current.mtimeMs || record.version !== running) return undefined;
  return record.channel;
}

/**
 * After a successful app-managed update, record the channel passed via GROK_CHANNEL and the current executable.
 * Write only for an official layout without overrides when verifiedPath from revalidation resolves to the same file as fresh discovery.
 * Write a temporary file with mode 0600 and rename it. Return false if skipped and throw on write failure.
 */
export async function recordGrokConfirmedChannel(dataDir: string, channel: GrokChannel, version: string, verifiedPath: string): Promise<boolean> {
  if (userOverridesGrokHome()) return false;
  const binary = await findGrokBinary();
  if (!await officialInstallHome(binary)) return false;
  const identity = await executableIdentity(binary);
  if (!identity) return false;
  const verified = await realpath(verifiedPath).catch(() => undefined);
  if (!verified || verified !== identity.path) return false;
  const file = confirmedChannelFile(dataDir);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const content = `${JSON.stringify({ schema: CONFIRMED_CHANNEL_VERSION, channel, path: identity.path, size: identity.size, mtimeMs: identity.mtimeMs, version, confirmedAt: new Date().toISOString() }, null, 2)}\n`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}

const NOT_SIGNED_IN = /not authenticated|not signed in|please (log|sign) in/i;

/** Check status using the additional account directory when supplied. Do not read identity. */
async function inspectGrok(dataDir: string, signal?: AbortSignal, account?: AccountRef): Promise<EngineInfo> {
  const minimumVersion = MINIMUM_VERSION.join('.');
  // Once read, retain the full version including suffix and channel from raw version output in every result.
  const raw: Partial<EngineInfo> = {};
  const info = (state: EngineState, detail: string, extra: Partial<EngineInfo> = {}): EngineInfo => ({
    available: state === 'ready' || state === 'usage-limit' || state === 'unknown',
    state, detail, minimumVersion, checkedAt: new Date().toISOString(), ...raw, ...extra,
  });
  let binary: string;
  try { binary = await findGrokBinary(); }
  catch (error) {
    const choice = engineChoice('grok');
    const locate = locateView(choice);
    const detailI18n = choice?.detailI18n;
    if (choice?.explicitUnusable || choice?.hideInstall) return { ...info('unknown', choice.detail, { locate, detailI18n }), available: false };
    return info('missing', choice?.detail ?? asError(error).message, { locate, detailI18n });
  }
  let prepared: { home: string; env: NodeJS.ProcessEnv; leader: string[] };
  try { prepared = await prepareGrokHome(dataDir, account); }
  catch (error) {
    const { reason, reasonEn } = wireReason(error);
    return info('unknown', `${account ? 'Grok 계정 폴더' : '앱 Grok 폴더'}를 준비하지 못했어. ${asError(error).message}`, { detailI18n: wire(account ? 'wireEngine.detail.grokPrepareAccount' : 'wireEngine.detail.grokPrepareApp', { reason, ...{ reasonEn } }) });
  }
  let versionText: string;
  try { versionText = (await runGrokCommand(binary, ['--version'], prepared.env, prepared.home, VERSION_TIMEOUT, signal)).stdout; }
  catch (error) {
    if (signal?.aborted) throw error;
    try {
      const retried = await retryInterpreter('grok', error, async () => {
        prepared = await prepareGrokHome(dataDir, account);
        return (await runGrokCommand(binary, ['--version'], prepared.env, prepared.home, VERSION_TIMEOUT, signal)).stdout;
      });
      if (retried === undefined) {
        const { reason, reasonEn } = wireReason(error);
        return info('unknown', `grok 버전을 확인하지 못했어. ${asError(error).message} 고른 경로: ${binary}`, { detailI18n: wire('wireEngine.detail.versionFailed', { name: 'grok', reason, ...{ reasonEn }, path: binary }) });
      }
      versionText = retried;
    } catch (again) {
      if (signal?.aborted) throw again;
      const { reason, reasonEn } = wireReason(again);
      return info('unknown', `grok 버전을 확인하지 못했어. ${asError(again).message} 고른 경로: ${binary}`, { detailI18n: wire('wireEngine.detail.versionFailed', { name: 'grok', reason, ...{ reasonEn }, path: binary }) });
    }
  }
  const parsed = parseVersion(versionText);
  if (!parsed) {
    const first = versionText.split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    return info('unknown', `grok 버전 형식을 알 수 없어. ${first || '빈 응답'}`, { detailI18n: first ? wire('wireEngine.detail.versionFormat', { name: 'grok', output: first }) : wire('wireEngine.detail.versionFormatEmpty', { name: 'grok' }) });
  }
  const version = parsed.join('.');
  const full = /\bgrok\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i.exec(versionText)?.[1];
  if (full) raw.versionFull = full;
  // The label compares the running version with stable_version in that home's version.json. It does not identify the install channel. Trust it only when version.json matches the running version.
  // Combine it with app-confirmed records for the same executable only. Never default a missing channel.
  const running = full ?? version;
  let trusted: GrokChannel | undefined;
  const channel = /\[(stable|alpha)\]/i.exec(versionText)?.[1]?.toLowerCase();
  if ((channel === 'stable' || channel === 'alpha') && await tagTrusted(prepared.home, running)) trusted = channel;
  else {
    // Retry once with the official installation home if the isolated home's label is missing or unreliable.
    const installHome = await officialInstallHome(binary);
    if (installHome) {
      try {
        const again = (await runGrokCommand(binary, ['--version'], { ...prepared.env, GROK_HOME: installHome }, prepared.home, VERSION_TIMEOUT, signal)).stdout;
        const read = /\[(stable|alpha)\]/i.exec(again)?.[1]?.toLowerCase();
        if ((read === 'stable' || read === 'alpha') && await tagTrusted(installHome, running)) trusted = read;
      } catch (error) { if (signal?.aborted) throw error; /* Leave the channel unset. */ }
    }
  }
  const confirmed = await confirmedChannel(dataDir, binary, running);
  // Set a channel only if all available evidence (label, app confirmation, installer record) agrees. Leave unset on conflict or indeterminate installer record.
  const installHome = await officialInstallHome(binary);
  const installer = installHome ? await installerChannel(installHome) : undefined;
  const evidence = [trusted, confirmed, installer].filter((value): value is GrokChannel | 'unknown' => value !== undefined);
  const first = evidence[0];
  if ((first === 'stable' || first === 'alpha') && evidence.every(value => value === first)) raw.channel = first;
  if (older(parsed, MINIMUM_VERSION)) {
    return info('unsupported-version', `지원하지 않는 grok 버전이야(${version}). ${minimumVersion} 이상으로 업데이트해 줘.`, { version, detailI18n: wire('wireEngine.detail.unsupported', { name: 'grok', version, minimum: minimumVersion }) });
  }
  // Skip Grok login checks for connected accounts. Check only installation and version for custom endpoints and local models.
  if (account?.provider && (account.provider.config.kind !== 'api-key' || account.provider.versionOnly)) return info('ready', `grok ${version}`, { version });
  // No model call. Before login grok first prints "You are not authenticated."
  let listed: { code: number | null; stdout: string; stderr: string };
  const listModels = () => runGrokCommand(binary, [...prepared.leader, 'models'], prepared.env, prepared.home, MODELS_TIMEOUT, signal);
  try {
    listed = await listModels();
    // With an expired token, the run that renews it still prints "not authenticated". Only a second such answer means signed out.
    if (NOT_SIGNED_IN.test(`${listed.stdout}\n${listed.stderr}`)) listed = await listModels();
  } catch (error) {
    if (signal?.aborted) throw error;
    const { reason, reasonEn } = wireReason(error);
    return info('unknown', `Grok ${version} · 로그인 상태를 확인하지 못했어. ${asError(error).message}`, { version, detailI18n: wire('wireEngine.detail.grokLoginUnknown', { head: `Grok ${version}`, reason, ...{ reasonEn } }) });
  }
  const output = `${listed.stdout}\n${listed.stderr}`;
  if (NOT_SIGNED_IN.test(output)) {
    if (account?.provider) return info('unknown', `grok ${version} · API 키로 인증되지 않았어. 키를 확인해 줘.`, { version, detailI18n: wire('wireEngine.detail.grokAuthKeyRejected', { head: `grok ${version}` }) });
    return info('login-required', account ? `grok ${version} · 이 계정은 로그인이 필요해. 설정의 계정 줄에서 로그인해 줘.`
      : `grok ${version} · Lair 전용 Grok 계정에 로그인하지 않았어. 설정의 엔진 칸에서 로그인해 줘.`,
    { version, account: { kind: 'none' }, detailI18n: account ? wire('wireEngine.detail.loginNeededRow', { head: `grok ${version}` }) : wire('wireEngine.detail.grokNotSignedIn', { head: `grok ${version}` }) });
  }
  const { models, defaultId } = parseModels(listed.stdout);
  if (listed.code !== 0 || !models.length) {
    const first = output.trim().split('\n')[0]?.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
    return info('unknown', `Grok ${version} · 모델 목록을 읽지 못했어. ${first || '빈 응답'}`, { version, detailI18n: first ? wire('wireEngine.detail.grokModelsFailed', { head: `Grok ${version}`, first }) : wire('wireEngine.detail.grokModelsFailedEmpty', { head: `Grok ${version}` }) });
  }
  // Read display names and descriptions from ACP initialization. Fall back to IDs on failure.
  const names = await readModelNames(binary, prepared.env, prepared.home, signal);
  if (signal?.aborted) throw Object.assign(new Error('Grok 상태 확인을 멈췄어.'), { name: 'AbortError' });
  const percents = await readCompactPercents(prepared.home);
  // Grok accepts up to 100% of the window.
  const rangeOf = (id: string | undefined): Pick<EngineModel, 'compact'> => {
    const window = id ? names.get(id)?.window : undefined;
    return window ? { compact: { min: AUTO_COMPACT_MIN_TOKENS, max: window, default: Math.floor(window * (percents.get(id!) ?? GROK_DEFAULT_COMPACT_PERCENT) / 100) } } : {};
  };
  const named = models.map(model => {
    const found = names.get(model.id);
    return found ? { id: model.id, label: found.name, ...(found.description ? { note: found.description } : {}), ...rangeOf(model.id) } : model;
  });
  // New sessions follow Grok's default model. Put default first as in Claude's initialization response.
  const defaultLabel = defaultId ? names.get(defaultId)?.name ?? defaultId : undefined;
  const fallback: EngineModel = { id: 'default', label: defaultLabel ? `기본 모델(${defaultLabel})` : '기본 모델', note: 'grok이 정한 기본 모델을 써.',
    labelI18n: defaultLabel ? wire('wireEngine.model.defaultNamed', { name: defaultLabel }) : wire('wireEngine.model.default'), noteI18n: wire('wireEngine.model.defaultNoteGrok'), ...rangeOf(defaultId) };
  return info('ready', `grok ${version} · ${account ? '추가 Grok 계정' : 'Lair 전용 Grok 계정'}`, { version, account: { kind: 'grok' }, detailI18n: wire(account ? 'wireEngine.detail.grokReady' : 'wireEngine.detail.grokReadyOwn', { head: `grok ${version}` }), models: [fallback, ...named] });
}

/**
 * For additional account logout, run `grok logout` in that account's directory, then require `grok models` in the same directory
 * to report an unauthenticated state before considering the account disconnected.
 */
async function logoutGrokAccount(dataDir: string, account: AccountRef): Promise<void> {
  const binary = await findGrokBinary();
  await logoutGrok(dataDir, binary, account);
  const prepared = await prepareGrokHome(dataDir, account);
  const listed = await runGrokCommand(binary, [...prepared.leader, 'models'], prepared.env, prepared.home, MODELS_TIMEOUT);
  if (!NOT_SIGNED_IN.test(`${listed.stdout}\n${listed.stderr}`)) throw new WireError(wire('wireEngine.login.logoutStillSignedIn', { tail: '' }), '로그아웃한 뒤에도 이 계정이 로그인돼 있어 해제하지 않았어.');
}

/**
 * Query Grok usage (`_x.ai/billing`) once. Launch `agent --no-leader stdio`,
 * send only this request after initialize and open no session. Allow 15 seconds total, accept only matching response IDs, skip non-JSON lines and fail above 1 MiB of output.
 * Clean up the process on completion, failure or stop. Return the response result.
 */
export function queryGrokBilling(binary: string, env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(Object.assign(new WireError(wire('wireEngine.grok.billing.stopped'), 'Grok 사용량 확인을 멈췄어.'), { name: 'AbortError' })); return; }
    const child = spawnEngine('grok', binary, ['agent', '--no-leader', 'stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let settled = false;
    let buffer = '';
    let size = 0;
    let stderr = '';
    let stdinError: Error | undefined;
    const write = (id: number, method: string, params: unknown) => {
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); } catch (error) {
        // Handle process termination on close. Save write errors as the reason for exit code 0.
        if (stdinGone(error)) stdinError ??= error instanceof Error ? error : new Error(String(error));
      }
    };
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.stdin.end(); } catch { /* Already closed. */ }
      child.kill('SIGKILL');
      fn();
    };
    const timer = setTimeout(() => done(() => reject(stdinError ?? new WireError(wire('wireEngine.grok.billing.timeout', { seconds: BILLING_TIMEOUT / 1000 }), `Grok이 ${BILLING_TIMEOUT / 1000}초 안에 사용량을 알리지 않았어(시간 초과)`))), BILLING_TIMEOUT);
    const onAbort = () => done(() => reject(Object.assign(new WireError(wire('wireEngine.grok.billing.stopped'), 'Grok 사용량 확인을 멈췄어.'), { name: 'AbortError' })));
    signal?.addEventListener('abort', onAbort, { once: true });
    const handle = (line: string) => {
      let message: Record<string, unknown>;
      try { const parsed = JSON.parse(line); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return; message = parsed; } catch { return; }
      if (message.id === 1 && !('method' in message)) {
        if (message.error) { done(() => reject(new WireError(wire('wireEngine.grok.billing.initFailed'), 'Grok 초기화에 실패했어'))); return; }
        write(2, '_x.ai/billing', {});
        return;
      }
      if (message.id !== 2 || 'method' in message) return;
      const error = message.error as { code?: unknown; message?: unknown } | undefined;
      if (error) {
        const text = typeof error.message === 'string' ? error.message : '';
        done(() => reject(error.code !== -32601 && NOT_SIGNED_IN.test(text) ? new EngineFailure('Grok 로그인이 필요해', 'auth', undefined, wire('wireEngine.grok.billing.signInNeeded'))
          : error.code === -32601 ? new WireError(wire('wireEngine.grok.billing.unsupported'), 'Grok이 사용량 조회를 지원하지 않아(-32601)')
            : new WireError(typeof error.code === 'number' ? wire('wireEngine.grok.billing.failedCode', { code: error.code, reason: text.trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') }) : wire('wireEngine.grok.billing.failed', { reason: text.trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') }),
              `Grok 사용량 조회 실패(${typeof error.code === 'number' ? error.code : '오류'}) ${text}`.trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, ''))));
        return;
      }
      done(() => resolvePromise(message.result));
    };
    const fail = (error: Error) => done(() => reject(error));
    // Handle asynchronous pipe errors such as EPIPE to avoid uncaught exceptions, fail the request and clean up.
    // For broken input pipes, save the error and let close report the exit code and stderr. The overall deadline handles processes that never exit.
    child.stdin.on('error', error => { if (stdinGone(error)) stdinError ??= error; else fail(error); });
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > BILLING_MAX_OUTPUT) { done(() => reject(new WireError(wire('wireEngine.grok.billing.tooLarge'), 'Grok 응답이 너무 커서 버렸어'))); return; }
      buffer += String(chunk);
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1); if (line) handle(line); }
    });
    child.stderr.on('data', chunk => {
      size += chunk.length;
      if (size > BILLING_MAX_OUTPUT) { done(() => reject(new WireError(wire('wireEngine.grok.billing.tooLarge'), 'Grok 응답이 너무 커서 버렸어'))); return; }
      if (stderr.length < MAX_OUTPUT) stderr += String(chunk);
    });
    child.on('error', error => done(() => reject(error)));
    child.on('close', (code, signal) => done(() => {
      if (NOT_SIGNED_IN.test(stderr)) { reject(new EngineFailure('Grok 로그인이 필요해', 'auth', undefined, wire('wireEngine.grok.billing.signInNeeded'))); return; }
      // After broken input use exit code and stderr for the reason. If exit was successful (code 0) but input failed, use the original saved error.
      if (stdinError && code !== 0) {
        // The collector keeps only the first MAX_OUTPUT. When full, drop the truncated final line before redaction.
        const kept = stderr.length >= MAX_OUTPUT ? stderr.slice(0, stderr.lastIndexOf('\n') + 1) : stderr;
        const tail = redactProviderKeys(kept.trim()).split('\n').slice(-3).join(' ').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
        reject(new WireError(wire('wireEngine.grok.exitedMidRequest', { exit: String(signal ?? code), tail: tail ? ` ${tail}` : '' }), `grok이 요청 도중 끝났어(${signal ?? code}). ${tail}`.trim()));
        return;
      }
      reject(stdinError ?? new WireError(wire('wireEngine.grok.billing.endedEarly'), 'Grok이 사용량을 알리기 전에 끝났어'));
    }));
    write(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'lair', title: 'Lair', version: '0.1.0' },
    });
  });
}

/** Read the limit window using the account's isolated directory and authentication environment. Throw if usage ratio is missing, preserving the previous window. */
async function readGrokLimits(dataDir: string, signal?: AbortSignal, account?: AccountRef): Promise<{ windows: LimitWindow[] }> {
  const binary = await findGrokBinary();
  const prepared = await prepareGrokHome(dataDir, account);
  return { windows: grokBillingWindows(await queryGrokBilling(binary, prepared.env, prepared.home, signal)) };
}

/** Grok takes the threshold as a whole percentage of the window. Pass nothing without a known window. Local models keep the percentage in their own settings. */
function grokCompactEnv(input: Pick<EngineInput, 'autoCompactTokens' | 'autoCompactMax'>): Record<string, string> {
  if (!input.autoCompactTokens || !input.autoCompactMax) return {};
  return { GROK_AUTO_COMPACT_THRESHOLD_PERCENT: String(Math.min(100, Math.max(1, Math.floor(input.autoCompactTokens / input.autoCompactMax * 100)))) };
}

export function createGrokEngine(dataDir: string): CodingEngine {
  return {
    id: 'grok',
    // Let Grok choose the default for new sessions. Record the actual model separately in the result.
    defaultModel: 'default',
    // Avoid hardcoded model names. Use the saved list if the check returns no list.
    fallbackModels: ['default'],
    // Send images only when initialize reports promptCapabilities.image (engine-images.ts). Approve per request via hooks. Stop and resume are supported, steering is unavailable.
    capabilities: { images: Boolean(ENGINE_IMAGE_INPUT.grok), approvals: true, steer: false, stop: true, resume: true, sandbox: 'none', compaction: false, summary: true, questions: false, worker: true, workerModes: ['research', 'generate', 'write', 'check'], accounts: true,
      web: { off: true, sites: 'none' } },
    appRules: 'resume-inject',
    inspect: (signal, account) => inspectGrok(dataDir, signal, account),
    // Use only limits reported by Grok (_x.ai/billing). Never read login files.
    readLimits: (signal, account) => readGrokLimits(dataDir, signal, account),
    // Requests sent through an additional account run in its directory, which also retains Grok session history.
    async run(input) {
      const binary = await findGrokBinaryForRun(input.signal);
      const prepared = await prepareGrokHome(dataDir, input.account);
      return runGrokAcp(input, binary, { ...prepared.env, ...grokCompactEnv(input) }, prepared.searchIssue ? { searchIssue: prepared.searchIssue.message } : {});
    },
    // Read-only delegated workers use the main app Grok directory and login unless an account supplies its own directory.
    async runWorker(input) {
      const startedAt = Date.now();
      // Retry discovery for the lesser of five seconds and remaining worker time. Time out immediately if none remains.
      const budget = Math.min(LOCATE_RUN_BUDGET_MS, input.timeoutMs - (Date.now() - startedAt));
      if (budget <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      const binary = await findGrokBinaryForRun(input.signal, budget, workerStopped);
      // Web access requires research mode and an enabled session policy (off if absent). Site restrictions cannot be enforced, so reject at delegation start and again in the runner.
      const prepared = await prepareGrokWorker(dataDir, input.mode, input.account, input.mode === 'research' && Boolean(input.web) && input.web!.off !== true);
      // Count timeout from the start of preparation.
      const left = input.timeoutMs - (Date.now() - startedAt);
      if (left <= 0) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
      return runGrokWorker({ ...input, timeoutMs: left }, binary, prepared);
    },
    // For handoff summaries, run the delegated worker in generation mode (reject all tool calls) in the session account directory.
    // Send the summary prompt directly via rawPrompt without worker wrapping. Do not summarize via engine session branching.
    // Even minimal summaries already use one-shot generation without tools or wrapping, so no further reduction applies. App instructions inside the worker runner remain unverified.
    async summarize(input) {
      if (input.threadId) throw new WireError(wire('wireEngine.grok.noBranchSummary'), 'Grok 은 엔진 대화를 분기해 요약하지 않아.');
      // Summaries use the worker runner and its stop error.
      const binary = await findGrokBinaryForRun(input.signal, LOCATE_RUN_BUDGET_MS, workerStopped);
      const prepared = await prepareGrokWorker(dataDir, 'generate', input.account);
      const started = Date.now();
      let result;
      try {
        result = await runGrokWorker({ directory: input.projectPath, model: input.model, mode: 'generate', capabilities: effectiveCapabilities('grok', 'generate'), task: input.prompt, signal: input.signal, instructionLanguage: input.instructionLanguage, textLanguage: input.textLanguage,
          timeoutMs: SUMMARY_TIMEOUT }, binary, prepared, { rawPrompt: true });
      } catch (error) {
        if (error instanceof WorkerTimeoutError) throw Object.assign(new WireError(wire('wireEngine.grok.summaryTimeout'), 'Grok 이 5분 안에 요약을 끝내지 못했어.'), { partial: (error as { partial?: unknown }).partial });
        throw error;
      }
      if (!result.reply.trim()) throw Object.assign(new WireError(wire('wireEngine.compaction.summaryEmpty', { engine: 'Grok' }), 'Grok 이 요약 글 없이 끝났습니다.'), { partial: { usage: result.usage, costUsd: result.costUsd } });
      return { text: result.reply, usage: result.usage, durationMs: Date.now() - started, ...(result.costUsd !== undefined ? { costTotalUsd: result.costUsd } : {}) };
    },
    // The default account also logs in from the app directory.
    login: async signal => startGrokLogin(dataDir, await findGrokBinary(), signal),
    logout: async () => logoutGrok(dataDir, await findGrokBinary()),
    // Launch the same device code login in the additional account directory without pasting the code.
    loginAccount: async (account, signal) => startGrokLogin(dataDir, await findGrokBinary(), signal, account),
    logoutAccount: account => logoutGrokAccount(dataDir, account),
  };
}
