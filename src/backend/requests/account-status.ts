import { refreshDecisionAccount } from '../process-decision-state';
// Additional account status, checks, limits and generations.
// Access service state only through narrow callbacks in deps. Avoid importing the service or runtime.
import { ENGINE_LABELS, type EngineInfo, type EngineAccount, type EngineAccountView, type EngineModel, type EngineId, type EngineLoginView, type Snapshot, type Turn } from '../../shared/contracts';
import { codexAccountCleanupBlocked, codexAccountCleanupBlockedWire, codexAccountCleanupFailed, codexAccountProcessesStopping, recheckCodexAccountCleanup } from '../codex-home';
import { hasProviderKey, PROVIDER_SERVER_MESSAGE, PROVIDER_SERVER_WIRE, providerKeysReady, PROVIDER_KEY_WAIT_MESSAGE, PROVIDER_KEY_WAIT_RESTART_WIRE, onProviderKeys, providerLinkOf, PROVIDER_NEEDS_KEY_MESSAGE, PROVIDER_NEEDS_KEY_WIRE, PROVIDER_NEEDS_MODEL_MESSAGE, PROVIDER_NEEDS_MODEL_WIRE, grokModelId, providerKindText, providerKindWire, customEfforts } from '../provider-accounts';
import { engineGeneration, engineLocked, installingError } from '../engine-children';
import { ensureAccountHome } from '../accounts';
import { message } from './common';
import { readCachedContext, contextWarnOf } from '../local-context';
import { type WireText, t, wire, wireKo, wireOf } from '../../shared/i18n/wire';
import { queriedLimitsInfo, checkedLimitsInfo } from '../limits';
import { EngineFailure, type CodingEngine, type AccountRef } from '../engine-contract';
import type { AppRequestHandlers } from './types';
import type { CheckSlots } from '../check-slots';
import { modelKey, type EngineModelCache } from '../engine-model-cache';
import { createResetCredit } from './reset-credit';

/** The service supplies arrow functions at construction. Call them on demand to avoid passing the service, settings or engine table. */
export interface AccountStatusDeps {
  /** Whether settings.engineLogins[engine].removed is set. */
  engineLoginRemoved(engine: EngineId): boolean;
  /** Engine instance from the service table. Call inspect and readLimits on it to preserve this. */
  engine(engine: EngineId): Pick<CodingEngine, 'inspect' | 'readLimits' | 'readCompactRanges' | 'consumeResetCredit'>;
  /** Per-engine and per-account model cache from the engine request module. */
  models: EngineModelCache;
  /** Startup concurrency slots managed by the engine request module. */
  bootSlots: CheckSlots;
  /** Read the service-owned engineInfo[id]. */
  engineInfo(id: EngineId): EngineInfo;
  /** Replace the entire engineInfo[id] entry. */
  setEngineInfo(id: EngineId, info: EngineInfo): void;
  /** Current UI snapshot from snapshot() without arguments. */
  snapshot(): Snapshot;
  /** Look up an account by ID via accountById. */
  accountById(id: string | undefined): EngineAccount | undefined;
  /** Account directory and connection settings from accountRef. */
  accountRef(account: EngineAccount): AccountRef;
  /** Auth module's blocking reason for login, logout, deletion or uncertain cleanup. Pass the owner token through unchanged. */
  accountAuthBlocked(id: string, allowToken?: number): string | undefined;
  /** Login display from accountLoginView. */
  accountLoginView(id: string): EngineLoginView | undefined;
  /** Whether the service runs the server edition. */
  serverEdition(): boolean;
  /** Whether the app is closing. */
  closing(): boolean;
  /** Notify the service via changed() without arguments. */
  changed(): void;
  /** Data directory (store.directory) containing account directories. */
  directory: string;
  /**
   * Check readiness via engineRequests.checkEngine. Automatic quiet checks apply only the result, skipping the checking indicator and installation discovery.
   * When settled is true, just wait for the current check (engineCheckSettled), ignoring rejection.
   */
  checkEngine(id: EngineId, quiet?: boolean, settled?: boolean): Promise<void>;
}

/** Read-only view of an active account check. Expose only completion and keep generation and cancellation private. */
export type AccountCheckView = Readonly<{ done: Promise<void> }>;

export function createAccountStatus(deps: AccountStatusDeps) {
  /** Cap concurrent limit reads across accounts to control engine process costs. Queue excess reads. */
  let limitSlots = 0;
  const limitQueue: Array<() => void> = [];
  const limitChecks = new Map<EngineId, { done: Promise<void>; controller: AbortController }>();
  /** Status, checks, limit reads and login for additional accounts, keyed by account ID. */
  const accountInfo = new Map<string, EngineInfo>();
  function setAccountInfo(id: string, info: EngineInfo): void {
    accountInfo.set(id, info);
    refreshDecisionAccount(id);
  }
  function clearAccountInfo(id: string): void {
    accountInfo.delete(id);
    refreshDecisionAccount(id);
  }
  /** Remember each detail with the already-signed-in notice so markAlready never appends it twice. */
  const alreadyNoted = new Map<string, string>();
  const accountChecks = new Map<string, { done: Promise<void>; controller: AbortController; generation: number; engineGeneration: number }>();
  const accountLimitChecks = new Map<string, { done: Promise<void>; controller: AbortController }>();
  /** Generation used to discard late results from checks started before logout. */
  const accountGeneration = new Map<string, number>();

  /** Call the status check on the engine instance to preserve this. */
  function inspectWith(engine: EngineId, signal: AbortSignal, ref: AccountRef): Promise<EngineInfo> {
    return deps.engine(engine).inspect(signal, ref);
  }

  /** Compaction range reads, one at a time across accounts. Failed or unanswered models wait for the next app start, interrupted reads for the next check. */
  const rangeReads = new Map<string, { done: Promise<void>; controller: AbortController }>();
  const rangesTried = new Set<string>();
  let rangeTail: Promise<void> = Promise.resolve();

  /**
   * After a check, fill compaction ranges missing from the reported models in the background. The model cache keeps them until the CLI version changes.
   * Omit accountId for the default login. Connected accounts are skipped because their endpoint decides the window.
   */
  function fillCompactRanges(engine: EngineId, accountId?: string): void {
    const key = modelKey(engine, accountId);
    const infoOf = () => accountId ? accountInfo.get(accountId) : deps.engineInfo(engine);
    const target = deps.engine(engine);
    const info = infoOf();
    const missing = info?.models?.filter(model => !model.compact);
    const attempt = `${key} ${info?.version}`;
    if (!target.readCompactRanges || !missing?.length || (info?.state !== 'ready' && info?.state !== 'usage-limit') || !info.version
      || deps.closing() || engineLocked(engine) || rangeReads.has(key) || rangesTried.has(attempt)) return;
    const account = accountId ? deps.accountById(accountId) : undefined;
    if (accountId ? !account || account.provider || account.providerInvalid : deps.engineLoginRemoved(engine)) return;
    rangesTried.add(attempt);
    const seen = engineGeneration(engine);
    const generation = accountId ? accountGenerationOf(accountId) : 0;
    const controller = new AbortController();
    const { signal } = controller;
    const stale = () => signal.aborted || deps.closing() || engineGeneration(engine) !== seen || (accountId !== undefined && accountGenerationOf(accountId) !== generation);
    // Cancelling ends the wait for earlier reads at once, so logout and deletion never wait for another account.
    const previous = rangeTail;
    const turn = new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); void previous.then(resolve); });
    const done = turn.then(async () => {
      if (stale()) return;
      if (engineLocked(engine)) { rangesTried.delete(attempt); return; }
      const ranges = await target.readCompactRanges!(missing, signal, account && deps.accountRef(account));
      const current = infoOf();
      if (stale() || !current?.models?.length || !ranges.size) return;
      const models = current.models.map(model => !model.compact && ranges.has(model.id) ? { ...model, compact: ranges.get(model.id)! } : model);
      deps.models.remember(key, models, current.version);
      if (accountId) setAccountInfo(accountId, { ...current, models }); else deps.setEngineInfo(engine, { ...current, models });
      deps.changed();
    }).catch(error => { if (!signal.aborted) console.error(`[lair-engine] 모델별 압축 범위를 읽지 못했어(${key}). ${message(error)}`); })
      .finally(() => { if (stale()) rangesTried.delete(attempt); rangeReads.delete(key); });
    rangeTail = Promise.all([previous, done]).then(() => undefined);
    rangeReads.set(key, { done, controller });
  }

  /** Read limits on the engine instance, or return undefined if unsupported. */
  function limitReader(engine: EngineId): ((signal: AbortSignal, ref?: AccountRef) => ReturnType<NonNullable<CodingEngine['readLimits']>>) | undefined {
    const target = deps.engine(engine);
    return target.readLimits ? (signal, ref) => target.readLimits!(signal, ref) : undefined;
  }

  /** Use the code home module's wire message unchanged for uncertain cleanup details. */
  function cleanupDetailI18n(id: string): { detailI18n?: WireText } {
    const detailI18n = codexAccountCleanupBlockedWire(id);
    return detailI18n ? { detailI18n } : {};
  }

  /** Uncertain cleanup takes precedence over the additional account's probe result. */
  function accountState(id: string): EngineInfo {
    const blocked = codexAccountCleanupBlocked(id);
    if (blocked) {
      const previous = accountInfo.get(id);
      return { available: false, state: 'unknown', detail: blocked, ...cleanupDetailI18n(id), minimumVersion: previous?.minimumVersion ?? '', checkedAt: new Date().toISOString() };
    }
    return accountInfo.get(id) ?? checkingInfo();
  }

  /** Shared checking state for unchecked accounts and new checks. The row shows the name separately. */
  function checkingInfo(minimumVersion = ''): EngineInfo {
    return { available: false, state: 'checking', detail: '계정 상태를 확인하고 있어.', detailI18n: wire('wireEngine.detail.accountCheckingNoName'), minimumVersion };
  }

  /** Compare visible checking fields including available, state, detail, minimumVersion and detailI18n key and args. */
  function sameCheckingView(a: EngineInfo, b: EngineInfo): boolean {
    if (a.available !== b.available || a.state !== b.state || a.detail !== b.detail || a.minimumVersion !== b.minimumVersion) return false;
    if (a.detailI18n?.key !== b.detailI18n?.key) return false;
    const left = Object.entries(a.detailI18n?.args ?? {});
    const right = b.detailI18n?.args ?? {};
    return left.length === Object.keys(right).length && left.every(([name, value]) => right[name] === value);
  }

  /** Stop active checks and limit reads for the additional account and await completion. */
  async function stopAccountChecks(id: string): Promise<void> {
    const check = accountChecks.get(id);
    const limit = accountLimitChecks.get(id);
    const ranges = [...rangeReads].find(([key]) => key.endsWith(`:${id}`))?.[1];
    if (check) check.controller.abort();
    if (limit) limit.controller.abort();
    if (ranges) ranges.controller.abort();
    await Promise.all([check?.done, limit?.done, ranges?.done].filter(Boolean) as Promise<void>[]);
  }

  /** Additional account view. Include only email and limits verified using that account's directory. */
  function accountView(account: EngineAccount, usedBy: number): EngineAccountView {
    const info = accountState(account.id);
    const login = deps.accountLoginView(account.id);
    // Keep row actions enabled when only uncertain cleanup blocks Codex. No auth operation is running, and checking, signing in or deleting can resolve it.
    // The status explains the block. Auth checks cleanup first, so reuse the recorded cleanup failure without rebuilding its message.
    const authBusy = !codexAccountCleanupFailed(account.id) && deps.accountAuthBlocked(account.id) !== undefined;
    return { ...account, ...(account.provider ? { hasKey: hasProviderKey(account.id) } : {}), available: info.available, ...(authBusy ? { authBusy: true } : {}),
      state: info.state, detail: info.detail,
      // Use the same user-facing fields as the default account.
      ...(info.detailI18n ? { detailI18n: info.detailI18n } : {}), ...(info.logoutNote ? { logoutNote: info.logoutNote } : {}), ...(info.logoutNoteI18n ? { logoutNoteI18n: info.logoutNoteI18n } : {}),
      ...(info.account?.email ? { email: info.account.email } : {}), ...(info.account?.plan ? { plan: info.account.plan } : {}),
      ...(info.models?.length ? { models: info.models } : {}), ...(info.limits ? { limits: info.limits } : {}),
      ...(info.limitResetsAt ? { limitResetsAt: info.limitResetsAt } : {}), ...(info.checkedAt ? { checkedAt: info.checkedAt } : {}),
      ...(login ? { login: { ...login } } : {}), usedBy };
  }

  function accountGenerationOf(id: string): number { return accountGeneration.get(id) ?? 0; }

  /** Advance the generation on successful login so checks started during login cannot set the final state. */
  function advanceAccountGeneration(id: string, generation: number): void {
    if (accountGenerationOf(id) !== generation) return;
    accountGeneration.set(id, generation + 1);
    const running = accountChecks.get(id);
    if (running && running.generation !== accountGenerationOf(id)) running.controller.abort();
  }

  /** Refresh in the background and ignore rejection during installation. Request handlers await checkAccount directly. */
  function refreshAccount(id: string): void {
    void checkAccount(id).catch(() => undefined);
  }

  /**
   * Share active readiness checks without calling a model. Automatic quiet checks apply results without showing a checking state.
   * Register boot checks before waiting for a startup slot. Skip the wait if a non-boot caller joins.
   */
  function checkAccount(id: string, allowToken?: number, quiet = false, notify: () => void = () => deps.changed(), boot = false): Promise<void> {
    const slotKey = `account:${id}`;
    if (!boot) deps.bootSlots.promote(slotKey);
    const running = accountChecks.get(id);
    if (running) {
      const account = deps.accountById(id);
      const engineGen = account ? engineGeneration(account.engine) : running.engineGeneration;
      // If login, logout or installation changed either generation, discard the result and recheck the current generation after completion.
      if (running.generation === accountGenerationOf(id) && running.engineGeneration === engineGen) return running.done;
      return running.done.then(() => {
        if (deps.closing() || !deps.accountById(id)) return undefined;
        return checkAccount(id);
      });
    }
    const account = deps.accountById(id);
    if (!account) return Promise.resolve();
    const blocked = deps.accountAuthBlocked(id, allowToken);
    // Recheck lingering Codex processes after uncertain cleanup. Continue if clear, otherwise report the status with guidance.
    if (blocked && account.engine === 'codex' && codexAccountCleanupFailed(id)) {
      return recheckCodexAccountCleanup(id).then(() => {
        if (deps.closing() || !deps.accountById(id)) return undefined;
        if (deps.accountAuthBlocked(id, allowToken)) { notify(); return undefined; }
        return checkAccount(id, allowToken, quiet, notify, boot);
      });
    }
    if (blocked) return Promise.resolve();
    if (engineLocked(account.engine)) return Promise.reject(installingError(account.engine));
    if (account.engine === 'codex' && codexAccountProcessesStopping()) return Promise.resolve();
    const generation = accountGenerationOf(id);
    const seen = engineGeneration(account.engine);
    const controller = new AbortController();
    const previous = accountInfo.get(id);
    const stopped = `${account.name} 계정 상태 확인을 멈췄어. 다시 확인해 줘.`;
    const stoppedI18n = wire('wireEngine.detail.accountCheckStopped', { name: account.name });
    const unknown = (detail: string, detailI18n?: WireText): EngineInfo => ({ available: true, state: 'unknown', detail, ...(detailI18n ? { detailI18n } : {}),
      minimumVersion: previous?.minimumVersion ?? '', checkedAt: new Date().toISOString() });
    // Keep previous limits if readiness omits them, as for the default account.
    const keep = (info: EngineInfo): EngineInfo => {
      const limits = accountInfo.get(id)?.limits;
      // Active limit evidence keeps usage-limit even when readiness reports ready.
      return checkedLimitsInfo(info, limits, false);
    };
    if (!quiet) {
      const shown = previous ?? checkingInfo();
      const checking = { ...previous, ...checkingInfo(previous?.minimumVersion ?? '') };
      setAccountInfo(id, checking);
      if (!sameCheckingView(shown, checking)) notify();
    }
    const apply = (info: EngineInfo) => {
      if (accountGenerationOf(id) !== generation || engineGeneration(account.engine) !== seen || !deps.accountById(id)) return;
      const blocked = codexAccountCleanupBlocked(id);
      if (blocked) {
        setAccountInfo(id, { available: false, state: 'unknown', detail: blocked, ...cleanupDetailI18n(id),
          minimumVersion: previous?.minimumVersion ?? '', checkedAt: new Date().toISOString() });
        return;
      }
      // Cache lists only after generation and account checks pass. Use cached lists when absent. Connected accounts already store lists in settings.
      setAccountInfo(id, account.provider || account.providerInvalid ? info : deps.models.applied(modelKey(account.engine, id), info));
      fillCompactRanges(account.engine, id);
    };
    const inspect = () => account.provider || account.providerInvalid ? inspectLinked(account, controller.signal)
      : ensureAccountHome(deps.directory, account.engine, id).then(home => inspectWith(account.engine, controller.signal, { id, home }));
    const done = (boot ? deps.bootSlots.run(slotKey, controller.signal, inspect) : inspect())
      .then(info => { if (!quiet || !controller.signal.aborted) apply(keep(controller.signal.aborted ? unknown(stopped, stoppedI18n) : info)); })
      .catch(error => { if (!quiet) apply(keep(controller.signal.aborted ? unknown(stopped, stoppedI18n)
        : unknown(`${account.name} 계정 상태를 확인하지 못했어. ${message(error)}`, wireOf(error) ?? wire('wireEngine.detail.accountUnknown', { head: account.name, reason: message(error) })))); })
      .finally(() => {
        const current = accountChecks.get(id);
        if (current?.generation === generation && current?.engineGeneration === seen) accountChecks.delete(id);
        if (current?.controller === controller && accountGenerationOf(id) === generation && deps.accountById(id)
          && engineGeneration(account.engine) !== seen && accountInfo.get(id)?.state === 'checking') {
          if (previous) setAccountInfo(id, previous);
          else clearAccountInfo(id);
        }
        const accountGenChanged = accountGenerationOf(id) !== generation;
        const engineGenChanged = engineGeneration(account.engine) !== seen;
        if (!deps.closing() && deps.accountById(id) && (accountGenChanged || engineGenChanged)) refreshAccount(id);
        if (!deps.closing()) notify();
      });
    accountChecks.set(id, { done, controller, generation, engineGeneration: seen });
    return done;
  }

  /**
   * Connected accounts skip claude auth status, ChatGPT sign-in, grok login and subscription checks.
   * Return missing without an engine, unknown for server edition or invalid settings, login-required for missing required keys or absent custom endpoint/local models, otherwise ready.
   */
  async function inspectLinked(account: EngineAccount, signal: AbortSignal): Promise<EngineInfo> {
    const base = { minimumVersion: '', checkedAt: new Date().toISOString() };
    const block = (state: EngineInfo['state'], detail: string, detailI18n?: WireText): EngineInfo => ({ ...base, available: false, state, detail, ...(detailI18n ? { detailI18n } : {}) });
    if (account.providerInvalid) return block('unknown', '연결 설정을 읽지 못해 쓰지 않아. 이 계정을 지우고 다시 연결해 줘.', wire('wireEngine.detail.providerInvalid'));
    if (deps.serverEdition()) return block('unknown', PROVIDER_SERVER_MESSAGE, PROVIDER_SERVER_WIRE);
    const config = account.provider!;
    // Wait for the key bundle before declaring keys missing. Report unknown after 15 seconds.
    if (!await providerKeysReady()) return block('unknown', `${PROVIDER_KEY_WAIT_MESSAGE} 앱을 다시 시작해 줘.`, PROVIDER_KEY_WAIT_RESTART_WIRE);
    if (signal.aborted) throw Object.assign(new Error('상태 확인을 멈췄어.'), { name: 'AbortError' });
    const home = await ensureAccountHome(deps.directory, account.engine, account.id);
    const link = providerLinkOf(account);
    const key = link.key;
    // Without a key or model, check only installation and version. Skip launching the engine for model discovery.
    if (config.needsKey && !key) link.versionOnly = true;
    const found = await inspectWith(account.engine, signal, { id: account.id, home, provider: link });
    if (found.state !== 'ready') return found;
    if (config.needsKey && !key) return { ...found, available: false, state: 'login-required', detail: PROVIDER_NEEDS_KEY_MESSAGE, detailI18n: PROVIDER_NEEDS_KEY_WIRE };
    if (config.kind !== 'api-key') {
      if (!config.models.length) return { ...found, available: false, state: 'login-required', detail: PROVIDER_NEEDS_MODEL_MESSAGE, detailI18n: PROVIDER_NEEDS_MODEL_WIRE, models: [] };
      // Populate pre-send warnings per local model for small or unknown context windows.
      const contexts = config.kind === 'local' && config.baseUrl ? await Promise.all(config.models.map(name => readCachedContext(config.baseUrl!, name, signal))) : undefined;
      const efforts = customEfforts(account.engine, config);
      const models: EngineModel[] = config.models.map((name, at) => ({ id: account.engine === 'grok' ? grokModelId(name) : name, label: name, ...(efforts ? { efforts } : {}),
        ...(contexts ? { local: { providerId: account.id, ...(contexts[at] !== undefined ? { context: contexts[at] } : {}), warn: contextWarnOf(contexts[at], account.engine) } } : {}) }));
      return { ...found, available: true, state: 'ready', detail: providerKindText(config), detailI18n: providerKindWire(config), models };
    }
    return { ...found, available: true, state: 'ready', detail: providerKindText(config), detailI18n: providerKindWire(config) };
  }

  async function withLimitSlot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const abortError = () => Object.assign(new Error('한도 확인을 멈췄어.'), { name: 'AbortError', i18n: wire('wireEngine.detail.limitCheckStopped') });
    if (limitSlots >= 2) {
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal.removeEventListener('abort', onAbort); resolve(); };
        const onAbort = () => { const at = limitQueue.indexOf(start); if (at >= 0) limitQueue.splice(at, 1); reject(abortError()); };
        signal.addEventListener('abort', onAbort, { once: true });
        limitQueue.push(start);
      });
    } else limitSlots += 1;
    // A slot handed off by the queue already counts toward the limit.
    try {
      if (signal.aborted) throw abortError();
      return await run();
    } finally {
      const next = limitQueue.shift();
      if (next) next(); else limitSlots -= 1;
    }
  }

  /** Refresh additional account subscription limits without a model call, following the default account's checkLimits rules. */
  function checkAccountLimits(id: string, allowToken?: number, onAuth?: () => void): Promise<void> {
    const running = accountLimitChecks.get(id);
    if (running) return running.done;
    const account = deps.accountById(id);
    const info = account ? accountInfo.get(id) : undefined;
    const readLimits = account ? limitReader(account.engine) : undefined;
    if (!account || account.provider || account.providerInvalid || engineLocked(account.engine) || !readLimits || !info?.available || info.state === 'checking' || deps.closing()) return Promise.resolve();
    if (deps.accountAuthBlocked(id, allowToken)) return Promise.resolve();
    const generation = accountGenerationOf(id);
    const seen = engineGeneration(account.engine);
    const controller = new AbortController();
    const attemptedAt = new Date().toISOString();
    setAccountInfo(id, { ...info, limits: { windows: [], ...info.limits, checking: true, attemptedAt } });
    deps.changed();
    let authRejected = false;
    const done = withLimitSlot(controller.signal, () => readLimits(controller.signal, deps.accountRef(account)))
      .then(result => {
        if (accountGenerationOf(id) !== generation || engineGeneration(account.engine) !== seen) return;
        if (account.engine === 'codex' && codexAccountCleanupBlocked(id)) return;
        const current = accountInfo.get(id);
        if (!current || !deps.accountById(id)) return;
        // Replace and cache only a returned list, excluding removed models. Keep the old list if none arrives.
        if (result.models?.length) deps.models.remember(modelKey(account.engine, id), result.models, current.version);
        setAccountInfo(id, { ...current, ...queriedLimitsInfo(current, result.windows, result.credits, result.resetCredits), ...(result.models?.length ? { models: result.models } : {}) });
        if (result.limited !== undefined && result.limited !== (current.state === 'usage-limit') && !deps.closing()) refreshAccount(id);
      })
      .catch(error => {
        if (accountGenerationOf(id) !== generation || engineGeneration(account.engine) !== seen) return;
        if (account.engine === 'codex' && codexAccountCleanupBlocked(id)) return;
        authRejected = error instanceof EngineFailure && error.failure === 'auth';
        const current = accountInfo.get(id);
        if (current) {
          const { errorI18n: _errorI18n, ...previous } = current.limits ?? { windows: [] };
          const i18n = wireOf(error);
          setAccountInfo(id, { ...current, limits: { ...previous, error: message(error).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), ...(i18n ? { errorI18n: i18n } : {}) } });
        }
      })
      .finally(() => {
        accountLimitChecks.delete(id);
        if (accountGenerationOf(id) === generation) {
          const current = accountInfo.get(id);
          if (current?.limits?.checking && current.limits.attemptedAt === attemptedAt) {
            const { checking: _checking, ...rest } = current.limits;
            setAccountInfo(id, { ...current, limits: rest });
          }
        }
        if (!deps.closing()) deps.changed();
        // Recheck auth after cleanup. Confirmation reads (onAuth) only report results to avoid scheduling another check.
        if (authRejected) (onAuth ?? (() => startAuthRecheck(account.engine, id)))();
      });
    accountLimitChecks.set(id, { done, controller });
    return done;
  }

  /**
   * Refresh engine subscription limits without calling a model. Update only limits and preserve readiness.
   * Share active reads. If Codex changes general usage access, rerun readiness to align status and description.
   */
  function checkLimits(id: EngineId, onAuth?: () => void): Promise<void> {
    const running = limitChecks.get(id);
    if (running) return running.done;
    const readLimits = limitReader(id);
    const info = deps.engineInfo(id);
    if (engineLocked(id)) return Promise.resolve();
    // Skip removed engine logins to avoid reading their credentials.
    if (deps.engineLoginRemoved(id)) return Promise.resolve();
    // API key and Bedrock accounts have no subscription limits.
    const metered = info.account?.kind === 'api-key' || info.account?.kind === 'bedrock';
    if (!readLimits || !info.available || info.state === 'checking' || metered || deps.closing()) return Promise.resolve();
    const seen = engineGeneration(id);
    const controller = new AbortController();
    const attemptedAt = new Date().toISOString();
    deps.setEngineInfo(id, { ...info, limits: { windows: [], ...info.limits, checking: true, attemptedAt } });
    deps.changed();
    let authRejected = false;
    const done = withLimitSlot(controller.signal, () => readLimits(controller.signal))
      .then(result => {
        // Discard late results from reads canceled at logout or shutdown because they belong to the departed account.
        if (engineGeneration(id) !== seen || controller.signal.aborted) return;
        const current = deps.engineInfo(id);
        // Replace and cache only a returned list, excluding removed models. Keep the old list if none arrives.
        if (result.models?.length) deps.models.remember(id, result.models, current.version);
        deps.setEngineInfo(id, { ...current, ...queriedLimitsInfo(current, result.windows, result.credits, result.resetCredits), ...(result.models?.length ? { models: result.models } : {}) });
        if (result.limited !== undefined && result.limited !== (current.state === 'usage-limit') && !deps.closing()) void deps.checkEngine(id);
      })
      .catch(error => {
        if (engineGeneration(id) !== seen || controller.signal.aborted) return;
        authRejected = error instanceof EngineFailure && error.failure === 'auth';
        const current = deps.engineInfo(id);
        const { errorI18n: _errorI18n, ...previous } = current.limits ?? { windows: [] };
        const i18n = wireOf(error);
        deps.setEngineInfo(id, { ...current, limits: { ...previous, error: message(error).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), ...(i18n ? { errorI18n: i18n } : {}) } });
      })
      .finally(() => {
        const current = deps.engineInfo(id);
        if (current.limits?.checking && current.limits.attemptedAt === attemptedAt) {
          const { checking: _checking, ...rest } = current.limits;
          deps.setEngineInfo(id, { ...current, limits: rest });
        }
        limitChecks.delete(id);
        if (!deps.closing()) deps.changed();
        // Recheck auth after cleanup. Confirmation reads (onAuth) only report results to avoid scheduling another check.
        if (authRejected) (onAuth ?? (() => startAuthRecheck(id)))();
      });
    limitChecks.set(id, { done, controller });
    return done;
  }

  /** Share one auth recheck per engine and account (including default) across request and usage failures. Remove it on completion. */
  const authRechecks = new Map<string, Promise<void>>();

  /** Apply login-required only for confirmed logout. Leave active checks and other states alone. */
  function markLoginRequired(engine: EngineId, accountId?: string): void {
    const current = accountId ? accountInfo.get(accountId) : deps.engineInfo(engine);
    if (!current || (current.state !== 'ready' && current.state !== 'usage-limit')) return;
    const head = `${ENGINE_LABELS[engine]}${current.version ? ` ${current.version}` : ''}`;
    const signedOut = wire('wireEngine.detail.loginSignedOut', { head });
    const next: EngineInfo = { ...current, available: false, state: 'login-required', account: { kind: 'none' },
      detail: wireKo(signedOut), detailI18n: signedOut, checkedAt: new Date().toISOString() };
    if (accountId) setAccountInfo(accountId, next); else deps.setEngineInfo(engine, next);
    deps.changed();
  }

  /**
   * Verify login via readiness after auth errors. One failed request alone cannot establish login-required.
   * Skip login-required, deleted accounts, active auth, installation and shutdown. Preserve unknown for network, keychain and model list failures.
   * Claude readiness checks only account metadata. Confirm via usage once, without rescheduling on failure.
   */
  function startAuthRecheck(engine: EngineId, accountId?: string): void {
    const key = `${engine}:${accountId ?? 'default'}`;
    if (authRechecks.has(key) || deps.closing() || engineLocked(engine)) return;
    const account = accountId ? deps.accountById(accountId) : undefined;
    // Never substitute another or default login for a deleted account. Skip connected accounts that check only keys and settings.
    if (accountId && (!account || account.engine !== engine || account.provider || account.providerInvalid)) return;
    if (accountId ? deps.accountAuthBlocked(accountId) : deps.engineLoginRemoved(engine)) return;
    if ((accountId ? accountInfo.get(accountId) : deps.engineInfo(engine))?.state === 'login-required') return;
    const generation = accountId ? accountGenerationOf(accountId) : 0;
    const seen = engineGeneration(engine);
    const stale = () => deps.closing() || engineGeneration(engine) !== seen || (accountId !== undefined && (accountGenerationOf(accountId) !== generation || !deps.accountById(accountId)));
    const run: Promise<void> = (async () => {
      if (accountId) await checkAccount(accountId, undefined, true); else await deps.checkEngine(engine, true);
      if (stale()) return;
      const confirmable = () => {
        const info = accountId ? accountInfo.get(accountId) : deps.engineInfo(engine);
        return engine === 'claude' && (info?.state === 'ready' || info?.state === 'usage-limit') && info?.account?.kind === 'claude';
      };
      if (!confirmable()) return;
      // An active read cannot accept confirmed. Wait for it, ignoring errors, then start one fresh read.
      const inflight = accountId ? accountLimitChecks.get(accountId) : limitChecks.get(engine);
      if (inflight) {
        await inflight.done.catch(() => undefined);
        if (stale() || !confirmable()) return;
      }
      const confirmed = () => { if (!stale()) markLoginRequired(engine, accountId); };
      await (accountId ? checkAccountLimits(accountId, undefined, confirmed) : checkLimits(engine, confirmed));
    })().catch(() => undefined).finally(() => { if (authRechecks.get(key) === run) authRechecks.delete(key); });
    authRechecks.set(key, run);
  }

  /** Known reset credit count for this account, or undefined. */
  function resetCreditCount(engine: EngineId, account: 'default' | string): number | undefined {
    return (account === 'default' ? deps.engineInfo(engine) : accountInfo.get(account))?.limits?.resetCredits?.available;
  }

  /** Clear only the reset credit count and notify via setEngineInfo for default or accountInfo for additional accounts. */
  function forgetResetCredits(engine: EngineId, account: 'default' | string): void {
    const info = account === 'default' ? deps.engineInfo(engine) : accountInfo.get(account);
    if (!info?.limits?.resetCredits) return;
    const { resetCredits: _resetCredits, ...limits } = info.limits;
    if (account === 'default') deps.setEngineInfo(engine, { ...info, limits }); else setAccountInfo(account, { ...info, limits });
    deps.changed();
  }

  /**
   * After spending a reset credit, wait for limit reads and readiness checks started before use.
   * Clear the count and start a fresh read synchronously so no check can intervene.
   * Success restores the count. Failure leaves it unknown so open approval cards fail the count comparison.
   * Use the Codex readiness response to clear usage-limit. The scheduled reset time alone is insufficient.
   */
  async function rereadAfterReset(engine: EngineId, account: 'default' | string): Promise<void> {
    if (account !== 'default') {
      await Promise.allSettled([accountChecks.get(account)?.done, accountLimitChecks.get(account)?.done]);
      forgetResetCredits(engine, account);
      await checkAccount(account, undefined, true);
      return;
    }
    await Promise.allSettled([limitChecks.get(engine)?.done, deps.checkEngine(engine, true, true)]);
    forgetResetCredits(engine, account);
    await deps.checkEngine(engine, true);
  }

  const resetCredit = createResetCredit({
    consumer: engine => {
      const target = deps.engine(engine);
      return target.consumeResetCredit ? (key, signal, ref) => target.consumeResetCredit!(key, signal, ref) : undefined;
    },
    defaultKind: engine => deps.engineInfo(engine).account?.kind,
    engineLoginRemoved: deps.engineLoginRemoved,
    engineLocked,
    accountById: deps.accountById,
    accountRef: deps.accountRef,
    accountAuthBlocked: id => deps.accountAuthBlocked(id),
    closing: deps.closing,
    reread: rereadAfterReset,
    resetCreditCount,
  });

  return {
    /** Spend one reset credit. Called only by the account-reset-credit handler. */
    resetCredit: resetCredit.consume,
    /**
     * Data for deciding whether to show the Codex reset credit card. The caller applies the default account alias and reads creditUse from settings.engineLogins.
     * Return undefined if the target is missing.
     */
    creditFacts(engine: EngineId, account: 'default' | string): { name: string; limits: EngineInfo['limits']; limitResetsAt: string | undefined; creditUse: boolean } | undefined {
      if (engine !== 'codex') return undefined;
      if (account === 'default') {
        const info = deps.engineInfo(engine);
        return { name: ENGINE_LABELS[engine], limits: info.limits, limitResetsAt: info.limitResetsAt, creditUse: false };
      }
      const found = deps.accountById(account);
      if (!found || found.engine !== engine) return undefined;
      const info = accountInfo.get(account);
      return { name: found.name, limits: info?.limits, limitResetsAt: info?.limitResetsAt, creditUse: found.creditUse === true };
    },
    /** Recheck login for the engine and account pinned to a request that ended in an auth error. */
    recheckAuthFailure(execution: Turn['execution']): void {
      if (execution) startAuthRecheck(execution.engine, execution.account?.id);
    },
    /**
     * Terminal exit may follow login or logout. Recheck even a ready engine, limiting the check to the specific additional account when applicable.
     * Preserve status during the read so other conversations on this engine can proceed. Join any active check.
     */
    recheckAfterTerminal(engine: EngineId, accountId?: string): void {
      if (deps.closing()) return;
      if (accountId && deps.accountById(accountId)) void checkAccount(accountId, undefined, true).catch(() => undefined);
      else void deps.checkEngine(engine, true).catch(() => undefined);
    },
    /** Additional account status (accountState). Uncertain cleanup overrides the check result. */
    state: accountState,
    /** Additional account view for the UI (accountView). */
    view: accountView,
    /** Raw account status entry, or undefined. */
    info(id: string): EngineInfo | undefined { return accountInfo.get(id); },
    /** Detect key wait timeouts. Exclude checking because starting a check changes only detail and retains the previous wire message. */
    keyWaitTimedOut(id: string): boolean {
      const info = accountInfo.get(id);
      return info !== undefined && info.state !== 'checking' && info.detailI18n?.key === PROVIDER_KEY_WAIT_RESTART_WIRE.key;
    },
    /** Replace the entire account status entry. */
    setInfo(id: string, info: EngineInfo): void { setAccountInfo(id, info); },
    /** Append the already-signed-in notice once. Skip it if detail still matches the text produced here. */
    markAlready(id: string): void {
      const info = accountInfo.get(id);
      if (!info || info.detail === alreadyNoted.get(id)) return;
      const detail = `${info.detail} 이미 로그인됨.`;
      // Preserve the usage limit key and until value used to render the subtitle and release time.
      if (info.state === 'usage-limit' && (info.detailI18n?.key === 'wireEngine.detail.usageLimit' || info.detailI18n?.key === 'wireEngine.detail.usageLimitUntil')) {
        setAccountInfo(id, { ...info, detail });
        alreadyNoted.set(id, detail);
        return;
      }
      // Append to both renderings of the previous wire message or to raw detail so a retained wire message cannot hide the notice.
      const prior = info.detailI18n;
      const baseEn = prior ? (t.in as unknown as (language: 'en', key: string, params?: Record<string, string | number>) => string)('en', prior.key, prior.args) : info.detail;
      // The English dictionary uses the Korean {base} type, which omits baseEn. Use a variable to reconcile the argument types once.
      const appendedArgs: Record<string, string> = { base: prior ? wireKo(prior) : info.detail, baseEn };
      const detailI18n = wire('wireEngine.detail.alreadyAppended', appendedArgs as { base: string });
      setAccountInfo(id, { ...info, detail, detailI18n });
      alreadyNoted.set(id, detail);
    },
    /** On deletion, clear status, generation and cached models. The auth module clears login indicators after deletion. */
    forget(id: string): void {
      clearAccountInfo(id);
      alreadyNoted.delete(id);
      accountGeneration.delete(id);
      deps.models.forgetAccount(id);
    },
    /** At startup, attach cached lists to unchecked additional accounts without changing checking status. Skip connected accounts. */
    prefillModels(ids: readonly string[]): void {
      for (const id of ids) {
        const account = deps.accountById(id);
        if (!account || account.provider || account.providerInvalid || accountInfo.has(account.id)) continue;
        const before = checkingInfo();
        const filled = deps.models.withSaved(modelKey(account.engine, account.id), before);
        if (filled !== before) setAccountInfo(account.id, filled);
      }
    },
    /** Check additional account readiness (checkAccount). */
    check: checkAccount,
    /** Refresh an additional account in the background (refreshAccount). */
    refresh: refreshAccount,
    /** Stop active account checks and limit reads and await completion (stopAccountChecks). */
    stop: stopAccountChecks,
    /** Read-only active check for this account, or undefined. */
    accountCheck(id: string): AccountCheckView | undefined { return accountChecks.get(id); },
    /** First active account check, or undefined. */
    firstAccountCheck(): AccountCheckView | undefined {
      for (const check of accountChecks.values()) return check;
      return undefined;
    },
    /** Number of active account checks. */
    accountCheckCount(): number { return accountChecks.size; },
    /** Current check generation (accountGenerationOf). */
    generationOf: accountGenerationOf,
    /** Advance the check generation on successful login (advanceAccountGeneration). */
    advanceGeneration: advanceAccountGeneration,
    /** Always increment and return the generation without interrupting checks when login, logout or deletion starts. */
    nextGeneration(id: string): number {
      const generation = accountGenerationOf(id) + 1;
      accountGeneration.set(id, generation);
      return generation;
    },
    /** Refresh additional account subscription limits (checkAccountLimits). */
    accountLimits: checkAccountLimits,
    /** Fill missing compaction ranges after a check (fillCompactRanges). */
    compactRanges: fillCompactRanges,
    /** Refresh engine subscription limits (checkLimits). */
    engineLimits: checkLimits,
    /** After default logout, cancel and await limit reads, discard late results and clear the former account's limits. */
    async forgetEngineLimits(id: EngineId): Promise<void> {
      const running = limitChecks.get(id);
      const ranges = rangeReads.get(id);
      running?.controller.abort();
      ranges?.controller.abort();
      await running?.done.catch(() => undefined);
      await ranges?.done;
      const info = deps.engineInfo(id);
      if (!info.limits) return;
      const { limits: _limits, ...rest } = info;
      deps.setEngineInfo(id, rest);
      if (!deps.closing()) deps.changed();
    },
    /**
     * Run check-limits in the background and notify the UI on completion. Use each additional account's own directory.
     * Reject during engine installation. Otherwise schedule the read and return the current snapshot.
     */
    checkLimitsRequest(engine: EngineId, account?: string): Snapshot {
      const target = account ? deps.accountById(account)?.engine : engine;
      if (target && engineLocked(target)) throw installingError(target);
      void (account ? checkAccountLimits(account) : checkLimits(engine));
      return deps.snapshot();
    },
    /** Total active engine limit reads, account checks and account limit reads for the status view. */
    checkCount(): number { return limitChecks.size + accountChecks.size + accountLimitChecks.size; },
    /** Cancel active engine limit and compaction range reads during service shutdown. */
    abortEngineLimitsForClose(): void {
      for (const read of rangeReads.values()) read.controller.abort();
      for (const check of limitChecks.values()) check.controller.abort();
    },
    /** Cancel account checks, limit reads and reset credit calls at shutdown. */
    abortAccountChecksForClose(): void {
      resetCredit.abortForClose();
      for (const check of [...accountChecks.values(), ...accountLimitChecks.values()]) check.controller.abort();
    },
    /** Collect promises for engine limit and compaction range reads from the current Maps at shutdown. */
    pendingEngineLimits(): Promise<void>[] {
      return [...limitChecks.values(), ...rangeReads.values()].map(check => check.done);
    },
    /** Collect promises for account checks and limit reads from the current Maps at shutdown. */
    pendingAccountChecks(): Promise<void>[] {
      return [...accountChecks.values(), ...accountLimitChecks.values()].map(check => check.done);
    },
  };
}

export type AccountStatus = ReturnType<typeof createAccountStatus>;

export function watchProviderKeys(accounts: () => EngineAccount[],
  status: Pick<AccountStatus, 'keyWaitTimedOut' | 'advanceGeneration' | 'generationOf' | 'refresh'>,
  closing: () => boolean, notify: () => void): () => void {
  for (const account of accounts()) if (account.provider) refreshDecisionAccount(account.id);
  return onProviderKeys(({ first, changed }) => {
    if (closing()) return;
    for (const account of accounts()) {
      if (!account.provider) continue;
      if (first || changed.includes(account.id)) refreshDecisionAccount(account.id);
      // On first receipt, recheck only accounts that timed out. Later recheck only accounts with changed keys.
      const timedOut = status.keyWaitTimedOut(account.id);
      if (first ? !timedOut : !changed.includes(account.id)) continue;
      status.advanceGeneration(account.id, status.generationOf(account.id));
      status.refresh(account.id);
    }
    if (first || changed.length) notify();
  });
}

export type AccountStatusKind = 'check-limits' | 'account-reset-credit';

/** Each entry calls one method. account-auth.ts handles login, deletion and engine login. */
export function accountStatusHandlers(x: AccountStatus): AppRequestHandlers<AccountStatusKind> {
  return {
    'check-limits': request => x.checkLimitsRequest(request.engine, request.account),
    'account-reset-credit': request => x.resetCredit(request.engine, request.account),
  };
}
