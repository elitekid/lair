import { spawnEngine } from './engine-children';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AUTO_COMPACT_MIN_TOKENS, type EngineCredits, type EngineModel, type EngineResetCredits, type LimitWindow, type ModelCompactRange } from '../shared/contracts';
import { spawnCodexOwned } from './codex-owned-runner';
import { codexAccountProcessesStopping, CODEX_CLEANUP_UNKNOWN_MESSAGE, codexCleanupResultWire, codexOwnedCloseSuccess, logCodexAccountProcess, trackCodexAccountWork } from './codex-home';
import type { CodexOwnedCloseResult } from './codex-owned-runner';
import { codexLimitUpdate } from './limits';
import { PendingCalls } from './rpc-pending';
import { EngineFailure } from './engine-contract';

const PROBE_TIMEOUT = 20_000;
const LIMITS_TIMEOUT = 8_000;
/** The settings only refine compaction ranges, so a slow answer must not use up the probe's time. */
const CONFIG_TIMEOUT = 2_000;
const MAX_LINE = 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC = 16 * 1024;
type RecordValue = Record<string, unknown>;

export interface AccountProbe {
  account: { kind: 'chatgpt' | 'api-key' | 'bedrock' | 'other'; email?: string; plan?: string } | null;
  requiresOpenaiAuth: boolean;
  /** Null if limit lookup failed. limited requires an explicit Codex block on general use. windows covers the default group. */
  limits: { limited: boolean; resetsAt?: string; windows: LimitWindow[]; credits?: EngineCredits; resetCredits?: EngineResetCredits } | null;
  /** Result of a resetCreditKey-only probe. unsupported means Codex lacks this method. */
  resetCredit?: 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed' | 'unsupported';
  /** Selectable Codex models excluding hidden entries. Leave unset on lookup failure. */
  models?: EngineModel[];
  /**
   * Effective config/read value for additional accounts only.
   * managedStore enforces managed requirements.
   */
  credentialsStore?: 'file' | 'keyring' | 'auto' | 'ephemeral' | null;
  /**
   * Storage mode from configRequirements. Absent without a requirement. Only file satisfies the file condition.
   * Null denotes an explicit value outside file, keyring, auto and ephemeral.
   */
  managedStore?: 'file' | 'keyring' | 'auto' | 'ephemeral' | null;
  /** False if managed allowedLoginMethods excludes chatgpt. Absent without a list. */
  chatgptLoginAllowed?: boolean;
}

export interface CodexProbeOptions {
  /** Read effective storage and login requirements for additional accounts. */
  readPolicy?: boolean;
  /** Account ID to log for additional accounts only. */
  accountId?: string;
  /** Log purpose (check, limits, login or logout). */
  purpose?: string;
  /** For API key accounts, sign in in memory via account/login/start immediately after initialization. Never persist its arguments. */
  apiKey?: string;
  /** Use the account directory for additional account checks to avoid reading host ~/.codex as project settings. */
  cwd?: string;
  /** When supplied, call account/rateLimitResetCredit/consume once with this key. Skip account, model and limit reads. Never retry automatically. */
  resetCreditKey?: string;
  /** Overall timeout in milliseconds, defaulting to PROBE_TIMEOUT. */
  timeoutMs?: number;
}

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function errorOf(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }

/** Explicit app server authentication denial (structured unauthorized or 401), distinct from other denials, timeouts and model lookup failures. */
export class CodexAuthRejected extends EngineFailure {
  constructor(message: string, i18n?: WireText) { super(message, 'auth', undefined, i18n); }
}

/** Detect explicit authentication denial from RPC codes and structured types only. Ignore message text. */
/** Distinguish unknown method errors (-32600 or -32601) from authentication denial. */
class CodexRequestRefused extends Error {}

function authRejection(error: RecordValue | undefined): boolean {
  const data = object(error?.data);
  return [error?.code, data?.codexErrorInfo, data?.errorCode, data?.type, data?.status, data?.httpStatusCode]
    .some(value => value === 401 || (typeof value === 'string' && /^(unauthorized|401)$/i.test(value)));
}
function abortError(): Error { return Object.assign(new Error('Codex 계정 확인을 멈췄어.'), { name: 'AbortError', i18n: wire('wireEngine.codex.accountCheckStopped') }); }

function notFinishedError(): WireError { return new WireError(wire('wireEngine.codex.accountCheckNotFinished'), 'Codex 계정 확인이 끝나지 않았어.'); }

function accountFormatError(): WireError { return new WireError(wire('wireEngine.codex.accountResponseFormat'), 'Codex 계정 응답 형식을 확인할 수 없어.'); }

function readAccount(value: unknown): Pick<AccountProbe, 'account' | 'requiresOpenaiAuth'> {
  const result = object(value);
  if (!result || typeof result.requiresOpenaiAuth !== 'boolean') throw accountFormatError();
  if (result.account === null || result.account === undefined) return { account: null, requiresOpenaiAuth: result.requiresOpenaiAuth };
  const raw = object(result.account);
  if (!raw) throw accountFormatError();
  if (raw.type !== 'chatgpt') {
    return { account: { kind: raw.type === 'apiKey' ? 'api-key' : raw.type === 'amazonBedrock' ? 'bedrock' : 'other' },
      requiresOpenaiAuth: result.requiresOpenaiAuth };
  }
  const text = (key: string) => typeof raw[key] === 'string' && raw[key] ? { [key === 'planType' ? 'plan' : key]: (raw[key] as string).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {};
  return { account: { kind: 'chatgpt', ...text('email'), ...text('planType') }, requiresOpenaiAuth: result.requiresOpenaiAuth };
}

/** Avoid inferring blocks from percentages. For legacy responses without general availability, require a limit-reached type. */
function readLimits(value: unknown): NonNullable<AccountProbe['limits']> {
  const result = object(value);
  const snapshot = object(result?.rateLimits);
  if (!result || !snapshot) throw new WireError(wire('wireEngine.codex.limitsResponseFormat'), 'Codex 사용 한도 응답 형식을 확인할 수 없어.');
  const allowed = typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null;
  const limited = allowed === false || (allowed === null && typeof snapshot.rateLimitReachedType === 'string');
  const ends = [snapshot.primary, snapshot.secondary].map(object).flatMap(window =>
    window && typeof window.usedPercent === 'number' && window.usedPercent >= 100
      && typeof window.resetsAt === 'number' && Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 ? [window.resetsAt] : []);
  // Read usage credits and reset credits only. Ignore rateLimitUpsell.
  const { windows, credits, resetCredits } = codexLimitUpdate(snapshot, result.rateLimitResetCredits);
  return { limited, ...(limited && ends.length ? { resetsAt: new Date(Math.max(...ends) * 1000).toISOString() } : {}), windows,
    ...(credits ? { credits } : {}), ...(resetCredits ? { resetCredits } : {}) };
}

/**
 * Compaction ranges by model slug from the catalog Codex caches in its home, because model/list omits context windows.
 * Codex caps model_auto_compact_token_limit at 90% of the window and compacts there by default (codex-rs/protocol/src/openai_models.rs, auto_compact_token_limit).
 * A context window or limit in the user's Codex settings applies here too.
 */
async function catalogRanges(home: string, config: RecordValue | undefined): Promise<Map<string, ModelCompactRange>> {
  const ranges = new Map<string, ModelCompactRange>();
  const count = (value: unknown): number | undefined => typeof value === 'number' && value > 0 ? value : undefined;
  let catalog: RecordValue | undefined;
  try { catalog = object(JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8'))); } catch { return ranges; }
  for (const entry of Array.isArray(catalog?.models) ? catalog.models : []) {
    const item = object(entry);
    const largest = count(item?.max_context_window);
    const configured = count(config?.model_context_window);
    const window = configured ? Math.min(configured, largest ?? configured) : count(item?.context_window) ?? largest;
    if (typeof item?.slug !== 'string' || !window) continue;
    const max = Math.floor(window * 0.9);
    const limit = count(config?.model_auto_compact_token_limit) ?? count(item.auto_compact_token_limit) ?? max;
    if (max > AUTO_COMPACT_MIN_TOKENS) ranges.set(item.slug, { min: AUTO_COMPACT_MIN_TOKENS, max, default: Math.min(limit, max) });
  }
  return ranges;
}

/**
 * Query the Codex app server for account and usage limits without invoking a model, changing credentials or requesting token refresh.
 * Wait for this probe's child to exit before returning.
 */
export function probeCodexAccount(binary: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, extraArgs: readonly string[] = [], options?: CodexProbeOptions): Promise<AccountProbe> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || codexAccountProcessesStopping()) { reject(abortError()); return; }
    const useOwned = Boolean(options?.accountId && extraArgs.length);
    let ownedRun: ReturnType<typeof spawnCodexOwned> | undefined;
    let ownedBridge: { write(value: unknown): void; close(): Promise<void> } | undefined;
    let trackedCleanup: Promise<CodexOwnedCloseResult> | undefined;
    const child = useOwned ? undefined : spawnEngine('codex', binary, ['app-server', '--stdio', ...extraArgs], {
      cwd: options?.cwd ?? homedir(), env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (!useOwned && options?.accountId && extraArgs.length) logCodexAccountProcess(options.purpose ?? '확인', options.accountId);
    const waiting = new PendingCalls<string>();
    let buffer = '';
    let received = 0;
    let stderr = '';
    let closed = false;
    let settled = false;
    let finalized = false;
    let outcome: AccountProbe | undefined;
    let failure: Error | undefined;
    let ownedCloseFailure: Error | undefined;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    function clearTimers(): void {
      for (const timer of timers) clearTimeout(timer);
    }

    /** Settle default account (non-owned) probes once after child close and stream settlement. */
    function finalizeBasic(): void {
      if (finalized) return;
      finalized = true;
      clearTimers();
      if (outcome) resolve(outcome);
      else reject(failure ?? notFinishedError());
    }

    /** Settle additional account (owned) probes once after bridge close and tracked cleanup. Cleanup failures take precedence over RPC and abort errors. */
    function finalizeOwned(): void {
      if (finalized || !trackedCleanup) return;
      void trackedCleanup.then(result => {
        if (finalized) return;
        finalized = true;
        clearTimers();
        if (ownedCloseFailure) {
          reject(ownedCloseFailure);
          return;
        }
        if (!codexOwnedCloseSuccess(result)) {
          reject(new WireError(codexCleanupResultWire(result), result.cleanupError ?? CODEX_CLEANUP_UNKNOWN_MESSAGE));
          return;
        }
        if (outcome) resolve(outcome);
        else reject(failure ?? notFinishedError());
      }).catch(error => {
        if (finalized) return;
        finalized = true;
        clearTimers();
        reject(ownedCloseFailure ?? errorOf(error));
      });
    }

    function finalize(): void {
      if (trackedCleanup) finalizeOwned();
      else finalizeBasic();
    }

    const endProcess = (): void => {
      if (closed) return;
      if (ownedBridge) {
        void ownedBridge.close().then(() => {
          closed = true;
          finalizeOwned();
        }).catch(error => {
          ownedCloseFailure = errorOf(error);
          closed = true;
          finalizeOwned();
        });
        return;
      }
      if (!child) { closed = true; finalize(); return; }
      if (child.pid === undefined) { closed = true; finalize(); return; }
      try { child.stdin?.end(); } catch { /* Check on close. */ }
      try { child.kill('SIGTERM'); } catch { /* Check on close. */ }
      timers.push(setTimeout(() => {
        if (!closed && child && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* Check on close. */ }
        }
      }, 5_000));
    };

    function stop(error?: Error, result?: AccountProbe): void {
      if (settled) return;
      settled = true;
      failure = error;
      outcome = error ? undefined : result;
      waiting.clear(error ?? new Error('Codex 계정 확인을 마쳤어.'));
      signal?.removeEventListener('abort', onAbort);
      // Request errors and timeouts are separate from process exit. Settle owned probes only after cleanup.
      if (closed || (!ownedBridge && child?.pid === undefined)) {
        closed = true;
        finalize();
        return;
      }
      endProcess();
    }

    function writeRpc(value: unknown): void {
      if (closed || settled) throw new WireError(wire('wireEngine.codex.connectionClosed'), 'Codex 연결이 닫혔어.');
      if (ownedBridge) { ownedBridge.write(value); return; }
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) throw new WireError(wire('wireEngine.codex.connectionClosed'), 'Codex 연결이 닫혔어.');
      child.stdin.write(`${JSON.stringify(value)}\n`);
    }

    function request(method: string, params: unknown): Promise<unknown> {
      return new Promise((done, failed) => {
        const id = `lair-probe:${waiting.next()}`;
        waiting.add(id, { resolve: done, reject: failed });
        try { writeRpc({ id, method, params }); } catch (error) { waiting.take(id); failed(errorOf(error)); }
      });
    }

    function handle(line: string): void {
      let message: RecordValue | undefined;
      try { message = object(JSON.parse(line)); } catch { stop(new WireError(wire('wireEngine.codex.responseUnparsable'), 'Codex 응답을 해석할 수 없어.')); return; }
      if (!message) return;
      if (typeof message.method === 'string') {
        // Ignore notifications. Reply unsupported to server requests to prevent waiting.
        if (message.id !== undefined) {
          try { writeRpc({ id: message.id, error: { code: -32601, message: 'Lair 계정 확인에서는 처리하지 않는 요청이야.' } }); }
          catch { /* Shutting down shortly. */ }
        }
        return;
      }
      const id = typeof message.id === 'string' ? message.id : undefined;
      const entry = id ? waiting.take(id) : undefined;
      if (!id || !entry) return;
      if (message.error !== undefined) {
        const detail = object(message.error)?.message;
        const external = typeof detail === 'string' && detail ? detail.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') : undefined;
        const text = external ?? 'Codex가 요청을 거절했어.';
        const i18n = external ? undefined : wire('wireEngine.codex.requestRejected');
        const code = object(message.error)?.code;
        if (code === -32600 || code === -32601) { entry.reject(new CodexRequestRefused(text)); return; }
        entry.reject(authRejection(object(message.error)) ? new CodexAuthRejected(text, i18n) : i18n ? new WireError(i18n, text) : new Error(text));
      } else entry.resolve(message.result);
    }

    const onAbort = () => stop(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    timers.push(setTimeout(() => stop(new WireError(wire('wireEngine.codex.accountCheckTimeout'), 'Codex 계정 확인 시간이 초과됐어.')), options?.timeoutMs ?? PROBE_TIMEOUT));

    const onStdout = (text: string) => {
      if (settled) return;
      received += Buffer.byteLength(text);
      if (received > MAX_OUTPUT) { stop(new WireError(wire('wireEngine.codex.outputOverLimit'), 'Codex 응답이 처리 한도를 넘었어.')); return; }
      buffer += text;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) handle(line);
        if (settled) return;
      }
      if (buffer.length > MAX_LINE) stop(new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.'));
    };
    const onChildClose = (code: number | null) => {
      closed = true;
      if (settled) {
        if (!trackedCleanup) finalizeBasic();
        return;
      }
      const tail = stderr.trim().split('\n').slice(-3).join('\n');
      stop(new WireError(wire('wireEngine.codex.exitedBeforeReplyCode', { code: String(code), tail: tail ? `\n${tail}` : '' }), `Codex 앱 서버가 응답 전에 끝났어 (종료 코드 ${String(code)}).${tail ? `\n${tail}` : ''}`));
    };
    if (useOwned && options?.accountId) {
      try {
        ownedRun = spawnCodexOwned({
          command: binary,
          args: ['app-server', '--stdio', ...extraArgs],
          cwd: options.cwd ?? homedir(),
          env,
        });
      } catch (error) {
        reject(errorOf(error));
        return;
      }
      logCodexAccountProcess(options.purpose ?? '확인', options.accountId);
      trackedCleanup = trackCodexAccountWork(options.accountId, options.purpose ?? '확인', ownedRun).cleanup;
      ownedRun.onStdout(onStdout);
      ownedRun.onStderr(text => { stderr = (stderr + text).slice(-MAX_DIAGNOSTIC).replace(/^[\uDC00-\uDFFF]/, ''); });
      ownedRun.onChildClose(onChildClose);
      ownedBridge = {
        write(value) { ownedRun!.write(`${JSON.stringify(value)}\n`); },
        close: async () => { await ownedRun!.close(); },
      };
    } else if (child) {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', (text: string) => { stderr = (stderr + text).slice(-MAX_DIAGNOSTIC).replace(/^[\uDC00-\uDFFF]/, ''); });
      child.stdin?.on('error', () => { /* If the app server exits first, check on close. */ });
      child.stdout?.on('error', error => stop(errorOf(error)));
      child.on('error', error => {
        stop(errorOf(error));
        if (child.pid === undefined) { closed = true; finalizeBasic(); }
      });
      child.on('close', code => onChildClose(code));
    }

    void (async () => {
      await request('initialize', { clientInfo: { name: 'lair', title: 'Lair', version: '0.0.1' },
        capabilities: { experimentalApi: false, requestAttestation: false } });
      writeRpc({ method: 'initialized', params: {} });
      // Consume once without automatic retries. Omit creditId for server selection.
      if (options?.resetCreditKey) {
        let resetCredit: NonNullable<AccountProbe['resetCredit']>;
        try {
          const outcome = object(await request('account/rateLimitResetCredit/consume', { idempotencyKey: options.resetCreditKey }))?.outcome;
          if (outcome !== 'reset' && outcome !== 'nothingToReset' && outcome !== 'noCredit' && outcome !== 'alreadyRedeemed') throw accountFormatError();
          resetCredit = outcome;
        } catch (error) {
          if (!(error instanceof CodexRequestRefused)) throw error;
          resetCredit = 'unsupported';
        }
        stop(undefined, { account: null, requiresOpenaiAuth: false, limits: null, resetCredit });
        return;
      }
      // Confirm in-memory API key login before other requests.
      if (options?.apiKey) {
        try { await request('account/login/start', { type: 'apiKey', apiKey: options.apiKey }); }
        catch (error) {
          const text = 'Codex에 API 키로 로그인하지 못했어. 키를 확인해 줘.';
          const i18n = wire('wireEngine.codex.apiKeyLoginFailed');
          throw error instanceof CodexAuthRejected ? new CodexAuthRejected(text, i18n) : new WireError(i18n, text);
        }
      }
      // A probe started during login may read pre-login state. Read again just before finalizing.
      let account = readAccount(await request('account/read', {}));
      let limits: AccountProbe['limits'] = null;
      let limitTimer: ReturnType<typeof setTimeout> | undefined;
      // Skip subscription limit RPCs for API key accounts.
      if (!options?.apiKey) try {
        limits = readLimits(await Promise.race([
          // Version 0.153.x rejects arguments here. Both 0.153.4 and 0.156.0 accept empty arguments.
          request('account/rateLimits/read', null),
          new Promise((_, failed) => { limitTimer = setTimeout(() => failed(new Error('한도 확인 시간 초과')), LIMITS_TIMEOUT); }),
        ]));
      } catch (error) {
        if (error instanceof CodexAuthRejected) throw error;
        limits = null;
      } finally { if (limitTimer) clearTimeout(limitTimer); }
      let models: EngineModel[] | undefined;
      let modelTimer: ReturnType<typeof setTimeout> | undefined;
      let configTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const listed = object(await Promise.race([request('model/list', {}),
          new Promise((_, failed) => { modelTimer = setTimeout(() => failed(new Error('모델 목록 확인 시간 초과')), LIMITS_TIMEOUT); })]));
        const data = Array.isArray(listed?.data) ? listed.data : [];
        const read = await Promise.race([request('config/read', {}).catch(() => ({})),
          new Promise(resolve => { configTimer = setTimeout(resolve, CONFIG_TIMEOUT); })]);
        // On timeout leave the ranges out so the saved ones, which include the user's settings, are kept.
        const ranges = read ? await catalogRanges(env.CODEX_HOME?.trim() || join(homedir(), '.codex'), object(object(read)?.config)) : new Map<string, ModelCompactRange>();
        models = data.map(object).filter((item): item is RecordValue => Boolean(item) && item!.hidden !== true)
          .map(item => {
            const id = typeof item.model === 'string' ? item.model : typeof item.id === 'string' ? item.id : '';
            const label = typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : id;
            const note = typeof item.description === 'string' && item.description.trim() ? item.description.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : undefined;
            const efforts = (Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []).flatMap(entry => {
              const level = object(entry);
              const value = typeof level?.reasoningEffort === 'string' ? level.reasoningEffort : '';
              if (!value || value.length > 40) return [];
              const description = typeof level?.description === 'string' && level.description.trim() ? level.description.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : undefined;
              return [{ value, ...(description ? { description } : {}) }];
            }).slice(0, 12);
            const defaultEffort = typeof item.defaultReasoningEffort === 'string' && item.defaultReasoningEffort && item.defaultReasoningEffort.length <= 40
              ? item.defaultReasoningEffort : undefined;
            // Preserve engine names and descriptions for serviceTiers. Omit empty fields.
            const speeds = (Array.isArray(item.serviceTiers) ? item.serviceTiers : []).flatMap(entry => {
              const tier = object(entry);
              const speedId = typeof tier?.id === 'string' ? tier.id : '';
              if (!speedId || speedId.length > 40) return [];
              const speedLabel = typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') : speedId;
              const description = typeof tier?.description === 'string' && tier.description.trim() ? tier.description.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : undefined;
              return [{ id: speedId, label: speedLabel, ...(description ? { description } : {}) }];
            }).slice(0, 12);
            return { id, label, ...(note ? { note } : {}), ...(efforts.length ? { efforts } : {}), ...(efforts.length && defaultEffort ? { defaultEffort } : {}),
              ...(speeds.length ? { speeds } : {}), ...(ranges.has(id) ? { compact: ranges.get(id)! } : {}) };
          })
          .filter(model => model.id && model.id.length <= 120).slice(0, 40);
      } catch { models = undefined; } finally { if (modelTimer) clearTimeout(modelTimer); if (configTimer) clearTimeout(configTimer); }
      let credentialsStore: AccountProbe['credentialsStore'];
      let managedStore: AccountProbe['managedStore'];
      let chatgptLoginAllowed: boolean | undefined;
      if (options?.readPolicy) {
        const mode = (value: unknown): AccountProbe['credentialsStore'] =>
          value === 'file' || value === 'keyring' || value === 'auto' || value === 'ephemeral' ? value : null;
        try {
          const read = object(await request('config/read', {}));
          const config = object(read?.config);
          credentialsStore = mode(config?.cli_auth_credentials_store ?? config?.cliAuthCredentialsStore);
        } catch { credentialsStore = undefined; }
        try {
          // Managed storage and login requirements override -c. Assume file storage when requirements are absent.
          const read = object(await request('configRequirements/read', null));
          const requirements = object(read?.requirements);
          const forced = requirements?.cliAuthCredentialsStore ?? requirements?.cli_auth_credentials_store;
          if (forced !== undefined && forced !== null) {
            managedStore = forced === 'file' || forced === 'keyring' || forced === 'auto' || forced === 'ephemeral' ? forced : null;
          }
          const allowed = requirements?.allowedLoginMethods ?? requirements?.allowed_login_methods;
          if (Array.isArray(allowed)) chatgptLoginAllowed = allowed.includes('chatgpt');
        } catch { /* Fall back to effective settings and credential files if requirements are unreadable. */ }
      }
      try { account = readAccount(await request('account/read', {})); } catch { /* Keep the initial account. The caller discards stale generations. */ }
      stop(undefined, { ...account, limits, ...(models?.length ? { models } : {}),
        ...(credentialsStore !== undefined ? { credentialsStore } : {}), ...(managedStore !== undefined ? { managedStore } : {}),
        ...(chatgptLoginAllowed !== undefined ? { chatgptLoginAllowed } : {}) });
    })().catch(error => stop(errorOf(error)));
  });
}
