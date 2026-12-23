import { refreshDecisionAccount, refreshDecisionLogin } from '../process-decision-state';
// Authentication locks, account sign-in and deletion, engine sign-in, removal and restoration extracted from service.ts.
// Access service state only through narrow deps functions without importing the service or runtime or passing entire settings, engine tables or handlers.
import { type EngineInfo, type EngineId, type EngineAccount, type EngineLoginSetting, type Snapshot, ENGINE_LABELS, type EngineLoginView } from '../../shared/contracts';
import { withJosa } from '../../shared/i18n/core';
import { codexAccountChildrenClosed, codexAccountCleanupBlocked, codexAccountCleanupBlockedWire,codexAccountProcessesStopping, codexAccountWorkReleased, isHostCodexHome, recheckCodexAccountCleanup, releaseWhenCodexCleanupClears, stopCodexAccountChildren } from '../codex-home';
import { claudeLoginChildrenClosed, stopClaudeLoginChildren } from '../claude-login';
import { agyLoginChildrenClosed, stopAgyLogins } from '../agy-login';
import { grokLoginChildrenClosed, stopGrokLoginChildren } from '../grok-login';
import { CLOSE_AUTH_WAIT_MS } from '../../shared/close-budget';
import { accountRemovingError, type AccountRequests, type AccountSettingDraft } from './accounts';
import type { AccountLoginCleanup, AccountLoginSession, EngineLoginSession, CodingEngine, AccountRef } from '../engine-contract';
import { engineLocked, installingError, engineInstallJob } from '../engine-children';
import { WireError, wire, type WireText, isWireText, wireOf } from '../../shared/i18n/wire';
import { ensureAccountHome, accountHome, removeAccountHome, checkAccountName } from '../accounts';
import { DEFAULT_ACCOUNT } from '../role-policy-resolve';
import type { AppSettings } from '../store';
import { message } from './common';
import { assertLocalModelsPublic, assertPublicEngine } from '../engine-switch';
import type { AccountStatus } from './account-status';
import type { AppRequestHandlers } from './types';

/** Login failure state includes a message and wire key. In-app agy login also includes the failure category. */
function loginFailedView(error: unknown): { state: 'failed'; error: string; errorI18n?: WireText; failure?: NonNullable<EngineLoginView['failure']> } {
  const i18n = wireOf(error);
  const failure = (error as { failure?: unknown } | null)?.failure;
  return { state: 'failed', error: message(error).slice(0, 500).replace(/[\uD800-\uDBFF]$/, ''), ...(i18n ? { errorI18n: i18n } : {}),
    ...(failure === 'no-url' || failure === 'no-pty' || failure === 'expired' || failure === 'exited' ? { failure } : {}) };
}
/** Preserve the error message when active work on the account prevents login or logout. */
const accountBusyError = (name: string, action: 'login' | 'logout'): WireError => action === 'logout'
  ? new WireError(wire('wireWork.account.busyLogout', { name }), `${name} 계정으로 도는 작업이 있어 로그아웃하지 않았어. 끝난 뒤 다시 해 줘.`)
  : new WireError(wire('wireWork.account.busyLogin', { name }), `${name} 계정으로 도는 작업이 있어 로그인하지 않았어. 끝난 뒤 다시 해 줘.`);

/** Invoke service constructor callbacks on demand. Avoid passing entire service, settings, engine table or handler objects. */
export interface AccountAuthDeps {
  /** Default new conversation accounts by engine (settings.newChat?.accounts). */
  newChatAccounts(): Partial<Record<EngineId, string | null>> | undefined;
  /** Engine login settings (settings.engineLogins). */
  engineLogins(): AppSettings['engineLogins'];
  /** Save and apply one settings group via the account module's callback. On save failure throw and leave settings unchanged. */
  commitSettings(edit: (draft: AccountSettingDraft) => void): void;
  /** Additional account login and logout functions taken directly from the engine object. */
  accountLoginFns(engine: EngineId): Pick<CodingEngine, 'loginAccount' | 'logoutAccount'>;
  /** Wrap engine methods for app-specific folder login and logout. Return undefined for engines without in-app login. */
  engineLoginFns(engine: EngineId): { login(signal: AbortSignal, remote?: boolean): ReturnType<NonNullable<CodingEngine['login']>>; logout(): ReturnType<NonNullable<CodingEngine['logout']>> } | undefined;
  /** Selected accountStatus functions for additional account state, checks, limits and generations. */
  accountStatus: Pick<AccountStatus, 'stop' | 'check' | 'refresh' | 'info' | 'setInfo' | 'markAlready' | 'state' | 'forget' | 'nextGeneration' | 'generationOf' | 'advanceGeneration' | 'forgetEngineLimits'>;
  /** Save account settings once via accountRequests.commitAccountSettings. */
  commitAccountSettings(parts: Parameters<AccountRequests['commitAccountSettings']>[0]): Snapshot;
  /** Announce linked accounts via accountRequests.announce. */
  announceProviderAccounts(): void;
  /** Is engine installation starting (engineRequests.isInstallStarting)? */
  isInstallStarting(engine: EngineId): boolean;
  /** Check engine readiness via engineRequests.checkEngine. With settled true, wait only for an existing check (engineCheckSettled). */
  checkEngine(engine: EngineId, settled?: boolean): Promise<void>;
  /** Look up an account by ID via accountById. */
  accountById(id: string | undefined): EngineAccount | undefined;
  /** Account folder and connection settings reference from accountRef. */
  accountRef(account: EngineAccount): AccountRef;
  /** Additional accounts from accounts. */
  accounts(engine?: EngineId): EngineAccount[];
  /** Count conversations selecting this account via accountUsers. */
  accountUsers(id: string): number;
  /** The same count for conversations in the trash. Taking one back needs the engine records in the account folder. */
  accountTrashed(id: string): number;
  /** Check active requests, compaction, summaries and delegation via accountBusy. */
  accountBusy(id: string): boolean;
  /** Reason for blocking a removed or changing engine login (engineLoginBlocked). */
  engineLoginBlocked(engine: EngineId, accountRef?: string | null, subject?: '대화' | '대상'): { text: string; i18n: WireText } | undefined;
  /** Check requests, tasks and terminals using this engine login via engineLoginBusy. */
  engineLoginBusy(engine: EngineId): boolean;
  /** Check active requests on this engine via engineBusy. */
  engineBusy(id: EngineId): boolean;
  /** Close held engine connections and block new holds via keepalive.hold. Undefined accountId covers all accounts and null the default. Return a release function. Exclude held connections from busy checks. */
  holdEngines(match: { engine: EngineId; accountId?: string | null }): Promise<() => void>;
  /** Is the app shutting down (closing)? */
  closing(): boolean;
  /** Notify via changed without arguments. */
  changed(): void;
  /** Current UI state from snapshot without arguments. */
  snapshot(): Snapshot;
  /** Data directory (store.directory) containing account folders. */
  directory: string;
}

export function createAccountAuth(deps: AccountAuthDeps) {
  /** Keep one login per engine in the app's own directory. */
  const logins = new Map<EngineId, { view: EngineLoginView; controller: AbortController; session?: EngineLoginSession }>();
  const accountLogins = new Map<string, { view: EngineLoginView; controller: AbortController; session?: AccountLoginSession }>();
  /** Store the auth operation token to block login, requests, deletion, status and limit checks on this account until logout completes. */
  const accountLogoutHolds = new Map<string, number>();
  /** Store the auth operation token to block further login and deletion through login, follow-up checks and cleanup. */
  const accountExitHolds = new Map<string, number>();
  /** Store the auth operation token to block login, logout and repeated deletion until account deletion finishes. */
  const accountDeleteHolds = new Map<string, number>();
  /** Engine-wide lock for login removal and logout using the same token mechanism as account locks. */
  const engineLoginHolds = new Map<EngineId, number>();
  /** Login work including the wait for a code. Shutdown waits for this promise before stopping the backend. */
  const accountLoginJobs = new Set<Promise<void>>();
  /** Shutdown waits for login preparation, logout, deletion and checks during authentication to settle. */
  const accountAuthOperations = new Set<Promise<void>>();
  let nextAccountAuthToken = 1;

  /** Remove the list entry and folder only for login-required, missing or unsupported-version. */
  function accountDeletableState(state: EngineInfo['state']): boolean {
    return state === 'login-required' || state === 'missing' || state === 'unsupported-version';
  }

  /** Display reason for denied deletion, or undefined when allowed. */
  function accountDeleteStateError(state: EngineInfo['state']): WireError | undefined {
    if (accountDeletableState(state)) return undefined;
    if (state === 'ready') return new WireError(wire('wireEngine.account.deleteSignedIn'), '로그인된 계정은 지우지 않아. 먼저 로그아웃해 줘.');
    if (state === 'usage-limit') return new WireError(wire('wireEngine.account.deleteUsageLimit'), '사용 한도에 걸린 계정은 지울 수 없어. 로그아웃한 뒤 다시 해 줘.');
    if (state === 'checking') return new WireError(wire('wireEngine.account.deleteChecking'), '계정 상태를 확인하는 중이야. 확인이 끝난 뒤 다시 해 줘.');
    return new WireError(wire('wireEngine.account.deleteUnknown'), '계정 상태를 알 수 없어 지우지 않았어. 다시 확인한 뒤 시도해 줘.');
  }

  /** Block installation from recreating an additional account folder while this engine deletes it. */
  function engineDeletingAccount(engine: EngineId): boolean {
    for (const held of accountDeleteHolds.keys()) {
      const item = deps.accountById(held);
      if (item?.engine === engine) return true;
    }
    return false;
  }

  /** Allow internal checks and limit queries only with the owning auth operation token. */
  function accountAuthTokenAllowed(id: string, allowToken?: number): boolean {
    if (allowToken === undefined) return false;
    return accountExitHolds.get(id) === allowToken
      || accountLogoutHolds.get(id) === allowToken
      || accountDeleteHolds.get(id) === allowToken;
  }

  /** Block category for login, logout, deletion or uncertain cleanup. A matching allowToken permits only internal checks. */
  function accountAuthBlock(id: string, allowToken?: number): { kind: 'deleting' } | { kind: 'exit' } | { kind: 'logout' } | { kind: 'cleanup'; text: string } | undefined {
    // Check uncertain cleanup first so remaining PID and restart guidance appear even with a retained auth lock. Order leaves blocking unchanged.
    const cleanup = codexAccountCleanupBlocked(id);
    if (cleanup) return { kind: 'cleanup', text: cleanup };
    if (accountDeleteHolds.has(id) && !accountAuthTokenAllowed(id, allowToken)) return { kind: 'deleting' };
    const exit = accountExitHolds.get(id);
    if (exit !== undefined && exit !== allowToken) return { kind: 'exit' };
    const logout = accountLogoutHolds.get(id);
    if (logout !== undefined && logout !== allowToken) return { kind: 'logout' };
    return undefined;
  }

  /** Block reason for login, logout, deletion or uncertain cleanup. A matching allowToken permits only internal checks. */
  function accountAuthBlocked(id: string, allowToken?: number): string | undefined {
    const block = accountAuthBlock(id, allowToken);
    if (!block) return undefined;
    if (block.kind === 'deleting') return '계정을 지우는 중이야';
    if (block.kind === 'exit') return '이 계정의 로그인이나 로그아웃이 아직 끝나지 않았어.';
    if (block.kind === 'logout') return '이 계정의 로그아웃이 아직 끝나지 않았어.';
    return block.text;
  }

  /** Deletion lock status, equivalent to accountAuthBlocked returning the deletion message without an owner token. */
  function accountRemoving(id: string): boolean { return accountDeleteHolds.has(id); }

  /** Check account selection. Use accountRemovingError('pick') during deletion and the reason message for other blocks. */
  function assertAccountPickable(id: string): void {
    if (accountRemoving(id)) throw accountRemovingError('pick');
    if (accountAuthBlocked(id)) throw accountAuthBlockedError(id);
    if (deps.accountById(id)?.provider?.kind === 'local') assertLocalModelsPublic();
  }

  /** Return the block message and wire text. For unknown account names use a key without a name argument to avoid passing Korean text. Use the code home module's wire text for uncertain cleanup. */
  function accountAuthBlockedParts(id: string, account?: EngineAccount, allowToken?: number): { text: string; i18n: WireText } {
    const found = account?.name ?? deps.accountById(id)?.name;
    const name = found ?? '이 계정';
    // Check uncertain cleanup first as in accountAuthBlock.
    const cleanup = codexAccountCleanupBlocked(id);
    if (cleanup) return { text: `${name} · ${cleanup}`, i18n: codexAccountCleanupBlockedWire(id, found)! };
    if (accountDeleteHolds.has(id) && !accountAuthTokenAllowed(id, allowToken)) return { text: '계정을 지우는 중이야', i18n: wire('wireEngine.account.authDeleting') };
    if (accountExitHolds.has(id) && !accountAuthTokenAllowed(id, allowToken)) {
      return { text: `${name} 계정의 로그인이나 로그아웃이 아직 끝나지 않았어.`, i18n: found === undefined ? wire('wireEngine.account.authExitUnnamed') : wire('wireEngine.account.authExit', { name: found }) };
    }
    if (accountLogoutHolds.has(id) && !accountAuthTokenAllowed(id, allowToken)) {
      return { text: `${name} 계정의 로그아웃이 아직 끝나지 않았어.`, i18n: found === undefined ? wire('wireEngine.account.authLogoutUnnamed') : wire('wireEngine.account.authLogout', { name: found }) };
    }
    return { text: `${name} 계정 작업이 막혀 있어.`, i18n: found === undefined ? wire('wireEngine.account.authBlockedUnnamed') : wire('wireEngine.account.authBlocked', { name: found }) };
  }

  function accountAuthBlockedMessage(id: string, account?: EngineAccount, allowToken?: number): string {
    return accountAuthBlockedParts(id, account, allowToken).text;
  }

  /** Convert the block reason to a throwable error with the original message and wire text. */
  function accountAuthBlockedError(id: string, account?: EngineAccount, allowToken?: number): WireError {
    const { text, i18n } = accountAuthBlockedParts(id, account, allowToken);
    return new WireError(i18n, text);
  }

  /** Preserve the rejection message during engine login changes. */
  function engineLoginChangingError(engine: EngineId): WireError {
    const label = ENGINE_LABELS[engine];
    return new WireError(wire('wireEngine.account.engineLoginChanging', { engine: label }), `${label} 엔진 로그인을 바꾸는 중입니다. 끝난 뒤 다시 하세요.`);
  }

  /** Block removed engine logins. engineLoginBlocked returns a message only for this reason, identifying the wire text. */
  function loginRemovedError(engine: EngineId, sentence: string): WireError {
    return new WireError(wire('wireEngine.account.loginRemoved', { engine: ENGINE_LABELS[engine] }), sentence);
  }

  /** Track authentication operations such as login, logout and deletion for shutdown. */
  function trackAccountAuthOperation(work: Promise<unknown>): void {
    const op = work.then(() => undefined, () => undefined);
    accountAuthOperations.add(op);
    void op.finally(() => accountAuthOperations.delete(op));
  }

  /** Acquire the auth token, generation and lock before the first await. */
  function beginAccountLoginAuth(id: string): { token: number; generation: number } {
    const token = nextAccountAuthToken++;
    const generation = deps.accountStatus.nextGeneration(id);
    accountExitHolds.set(id, token);
    refreshDecisionAccount(id);
    return { token, generation };
  }

  function beginAccountLogoutAuth(id: string): { token: number; generation: number } {
    const token = nextAccountAuthToken++;
    const generation = deps.accountStatus.nextGeneration(id);
    accountLogoutHolds.set(id, token);
    refreshDecisionAccount(id);
    return { token, generation };
  }

  /** After stopping checks and limit queries, recheck whether authentication can proceed. */
  function assertAccountAuthContinues(id: string, token: number, kind: 'login' | 'logout', account: EngineAccount): void {
    if (deps.closing()) throw new WireError(wire('wireEngine.account.appClosing'), '앱을 닫는 중이야.');
    if (kind === 'login' && accountExitHolds.get(id) !== token) throw new WireError(wire('wireEngine.account.loginCancelled'), '로그인이 취소됐어.');
    if (kind === 'logout' && accountLogoutHolds.get(id) !== token) throw new WireError(wire('wireEngine.account.logoutCancelled'), '로그아웃이 취소됐어.');
    const blocked = accountAuthBlocked(id, token);
    if (blocked) throw accountAuthBlockedError(id, account, token);
    if (account.engine === 'codex') assertCodexAccountUnlocked(id, account);
    if (account.engine === 'codex' && codexAccountProcessesStopping()) throw new WireError(wire('wireEngine.account.codexStopped'), 'Codex 계정 작업을 멈췄어.');
  }

  /** Block account operations when Codex process tree cleanup is uncertain. */
  function assertCodexAccountUnlocked(id: string, account?: EngineAccount): void {
    const blocked = codexAccountCleanupBlocked(id);
    if (!blocked) return;
    const name = account?.name ?? '이 계정';
    throw new WireError(codexAccountCleanupBlockedWire(id, account?.name)!, `${name} · ${blocked}`);
  }

  /** Retain the auth hold for unknown or blocked cleanup. */
  function retainAuthHoldOnCleanupBlocked(id: string): boolean {
    return Boolean(codexAccountCleanupBlocked(id));
  }

  /** Recheck closing, stopping and other auth operations under the deletion lock. */
  function assertAccountDeleteContinues(id: string, deleteToken: number): void {
    if (deps.closing()) throw new WireError(wire('wireEngine.account.appClosing'), '앱을 닫는 중이야.');
    if (accountDeleteHolds.get(id) !== deleteToken) throw new WireError(wire('wireEngine.account.deleteCancelled'), '계정 삭제가 취소됐어.');
    if (codexAccountProcessesStopping()) throw new WireError(wire('wireEngine.account.codexStopped'), 'Codex 계정 작업을 멈췄어.');
    const block = accountAuthBlock(id, deleteToken);
    const account = deps.accountById(id);
    if (block && block.kind !== 'deleting') {
      // Show cleanup guidance for cleanup blocks instead of login or logout wait messages.
      if (block.kind === 'cleanup') assertCodexAccountUnlocked(id, account);
      const sentence = `${account?.name ?? '이 계정'} 계정의 로그인이나 로그아웃이 끝나지 않아 지우지 않았어.`;
      throw new WireError(account ? wire('wireEngine.account.deleteAuthPending', { name: account.name }) : wire('wireEngine.account.deleteAuthPendingUnnamed'), sentence);
    }
    if (account?.engine === 'codex') assertCodexAccountUnlocked(id, account);
    const login = accountLogins.get(id);
    if (login && login.view.state !== 'failed') throw new WireError(wire('wireEngine.account.deleteLoginRunning'), '로그인이 진행 중이야. 취소한 뒤 지워 줘.');
  }

  function releaseAccountDeleteHold(id: string, deleteToken: number): void {
    if (retainAuthHoldOnCleanupBlocked(id)) {
      // Release locks retained for cleanup failures when the block clears.
      releaseWhenCodexCleanupClears(id, () => {
        if (accountDeleteHolds.get(id) === deleteToken) {
          accountDeleteHolds.delete(id);
          refreshDecisionAccount(id);
        }
        if (!deps.closing()) deps.changed();
      });
      return;
    }
    if (accountDeleteHolds.get(id) === deleteToken) {
      accountDeleteHolds.delete(id);
      refreshDecisionAccount(id);
    }
  }

  async function releaseAccountAuthHold<K extends string>(id: K, token: number, holds: Map<K, number>,
    cleanup?: Promise<AccountLoginCleanup>, engine?: EngineId): Promise<void> {
    if (holds.get(id) !== token) return;
    if (engine === 'codex') {
      const released = cleanup
        ? await codexAccountWorkReleased(id, cleanup)
        : !codexAccountCleanupBlocked(id);
      if (!released) {
        // Release only locks retained for cleanup failure when the block clears. Preserve holds retained for other reasons.
        if (codexAccountCleanupBlocked(id)) {
          releaseWhenCodexCleanupClears(id, () => {
            if (holds.get(id) === token) {
              holds.delete(id);
              refreshDecisionAccount(id);
            }
            if (!deps.closing()) deps.changed();
          });
        }
        return;
      }
    }
    if (holds.get(id) !== token) return;
    holds.delete(id);
    refreshDecisionAccount(id);
    if (!deps.closing()) deps.changed();
  }

  function releaseAccountExitHold(id: string, token: number, cleanup?: Promise<AccountLoginCleanup>, engine?: EngineId): Promise<void> {
    return releaseAccountAuthHold(id, token, accountExitHolds, cleanup, engine);
  }

  function releaseAccountLogoutHold(id: string, token: number, cleanup?: Promise<AccountLoginCleanup>, engine?: EngineId): Promise<void> {
    return releaseAccountAuthHold(id, token, accountLogoutHolds, cleanup, engine);
  }

  /** Register login for shutdown waits even before a code arrives. Rejection also counts as completion. */
  function trackAccountLoginJob(work: Promise<unknown>): void {
    const job = work.then(() => undefined, () => undefined);
    accountLoginJobs.add(job);
    void job.finally(() => accountLoginJobs.delete(job));
  }

  /** If a code is rejected while login remains in submission, return to waiting for another code and record the reason. */
  function keepWaiting(entry: { view: EngineLoginView } | undefined, waiting: EngineLoginView, error: unknown): void {
    if (!entry || entry.view.state !== 'submitting') return;
    const failed = loginFailedView(error);
    entry.view = { ...waiting, state: 'waiting', error: failed.error, ...(failed.errorI18n ? { errorI18n: failed.errorI18n } : {}) };
    deps.changed();
  }

  /**
   * Additional account login and logout. start waits for the engine to provide the login URL and returns it. The engine opens the browser. submit passes
   * the browser code and waits for completion. Keep invalid-code reasons in login state. Exclude the default account (host login).
   */
  async function accountLogin(id: string, action: 'start' | 'open' | 'submit' | 'cancel' | 'dismiss' | 'logout', code?: string, remote = false): Promise<Snapshot> {
    const account = deps.accountById(id);
    if (!account) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
    if (account.provider || account.providerInvalid) throw new WireError(wire('wireEngine.account.linkedNoLogin'), '연결 계정은 로그인하지 않아. 키는 이 컴퓨터의 Lair 앱 설정에서 넣어 줘.');
    const { loginAccount, logoutAccount } = deps.accountLoginFns(account.engine);
    if (!loginAccount || !logoutAccount) throw new WireError(wire('wireEngine.account.extraUnsupported', { engine: ENGINE_LABELS[account.engine] }), `${withJosa(ENGINE_LABELS[account.engine], '은/는')} 아직 추가 계정을 지원하지 않아.`);
    const runLogoutAccount = logoutAccount;
    if ((action === 'start' || action === 'submit' || action === 'logout') && engineLocked(account.engine)) throw installingError(account.engine);
    // At login or logout recheck remaining Codex processes only after a recorded cleanup failure for this account. Otherwise just consult the map.
    if (account.engine === 'codex' && (action === 'start' || action === 'logout')) await recheckCodexAccountCleanup(id);
    const current = accountLogins.get(id);
    if (action === 'open') {
      if (current?.view.state !== 'waiting') throw new WireError(wire('wireEngine.account.noLoginRunning'), '진행 중인 로그인이 없어.');
      return deps.snapshot();
    }
    if (action === 'cancel' || action === 'dismiss') {
      if (current) {
        current.controller.abort();
        current.session?.cancel();
        accountLogins.delete(id);
        deps.changed();
      }
      return deps.snapshot();
    }
    if (action === 'submit') {
      if (!current?.session || current.view.state !== 'waiting') throw new WireError(wire('wireEngine.login.noCodeLogin', { engine: ENGINE_LABELS[account.engine] }), '코드를 받을 로그인이 없어. 다시 로그인해 줘.');
      // Grok device login takes no submitted code. The engine completes automatically after browser approval.
      const submit = current.session.submit?.bind(current.session);
      if (!submit) throw new WireError(wire('wireEngine.login.codeNotUsed'), '이 로그인은 코드를 넣지 않아. 브라우저에서 승인해 줘.');
      if (typeof code !== 'string' || !code.trim()) throw new WireError(wire('wireEngine.login.pasteCode'), '브라우저에 나온 코드를 붙여 넣어 줘.');
      const waiting = current.view;
      current.view = { ...waiting, state: 'submitting' };
      deps.changed();
      // Keep invalid codes and failures in login state via done rejection handling. Recheck status on completion.
      // If login remains active after code rejection (agy verification failure), return to waiting for another code and retain the reason.
      await submit(code).catch(error => keepWaiting(accountLogins.get(id) === current ? current : undefined, waiting, error));
      return deps.snapshot();
    }
    if (action === 'logout') {
      const blocked = accountAuthBlocked(id);
      if (blocked) throw accountAuthBlockedError(id, account);
      if (current && current.view.state !== 'failed') throw new WireError(wire('wireWork.account.loginInProgress'), '로그인이 진행 중이야. 끝나거나 취소한 뒤 로그아웃해 줘.');
      if (deps.accountBusy(id)) throw accountBusyError(account.name, 'logout');
      const { token: authToken } = beginAccountLogoutAuth(id);
      accountLogins.delete(id);
      deps.changed();
      const logoutWork = (async () => {
        let note: string | undefined;
        let noteI18n: WireText | undefined;
        let logoutCleanup: Promise<AccountLoginCleanup> | undefined;
        let logoutStarted = false;
        let logoutError: unknown;
        let releaseKept: (() => void) | undefined;
        try {
          await deps.accountStatus.stop(id);
          assertAccountAuthContinues(id, authToken, 'logout', account);
          // Before logout close held connections for this account and block new holds. Recheck only afterward.
          releaseKept = await deps.holdEngines({ engine: account.engine, accountId: id });
          assertAccountAuthContinues(id, authToken, 'logout', account);
          if (deps.accountBusy(id)) throw accountBusyError(account.name, 'logout');
          logoutStarted = true;
          const outcome = await runLogoutAccount(deps.accountRef(account));
          // Clear creditUse to avoid passing spending permission to a different account on next login. Save only if enabled.
          if (deps.accountById(id)?.creditUse) {
            const accounts = deps.accounts().map(item => { const { creditUse: _creditUse, ...rest } = item; return item.id === id ? rest : item; });
            deps.commitSettings(draft => { draft.accounts = accounts; });
            deps.changed();
          }
          note = outcome && typeof outcome === 'object' && typeof outcome.note === 'string' ? outcome.note : undefined;
          // Validate the shape of optional noteI18n because the engine contract type lacks it.
          const wired = outcome && typeof outcome === 'object' ? (outcome as { noteI18n?: unknown }).noteI18n : undefined;
          noteI18n = isWireText(wired) ? wired : undefined;
          logoutCleanup = outcome && typeof outcome === 'object' ? outcome.cleanup : undefined;
          const info = deps.accountStatus.info(id);
          if (info?.limits) { const { limits: _limits, ...rest } = info; deps.accountStatus.setInfo(id, rest); }
        } catch (error) {
          logoutError = error;
        } finally {
          if (logoutCleanup) await logoutCleanup.catch(() => undefined);
          releaseKept?.();
          await releaseAccountLogoutHold(id, authToken, logoutCleanup, account.engine);
          const holdReleased = accountLogoutHolds.get(id) !== authToken;
          if (logoutStarted && holdReleased && !deps.closing()) {
            await deps.accountStatus.check(id).catch(() => undefined);
            if (note && logoutError === undefined) {
              const currentInfo = deps.accountStatus.info(id);
              if (currentInfo) deps.accountStatus.setInfo(id, { ...currentInfo, detail: `${currentInfo.detail} ${note}`.trim(), logoutNote: note, ...(noteI18n ? { logoutNoteI18n: noteI18n } : {}) });
            }
          }
        }
        if (logoutError !== undefined) throw logoutError;
      })();
      trackAccountAuthOperation(logoutWork);
      await logoutWork;
      return deps.snapshot();
    }
    const blocked = accountAuthBlocked(id);
    if (blocked) throw accountAuthBlockedError(id, account);
    if (deps.accountBusy(id)) throw accountBusyError(account.name, 'login');
    if (codexAccountProcessesStopping()) throw new WireError(wire('wireEngine.account.codexStopped'), 'Codex 계정 작업을 멈췄어.');
    if (current && current.view.state !== 'failed') return deps.snapshot();
    const { token: authToken, generation } = beginAccountLoginAuth(id);
    const controller = new AbortController();
    const entry: { view: EngineLoginView; controller: AbortController; session?: AccountLoginSession } = { view: { state: 'starting' }, controller };
    accountLogins.set(id, entry);
    deps.changed();
    let resolveReady: (session: AccountLoginSession) => void = () => undefined;
    let rejectReady: (error: unknown) => void = () => undefined;
    const ready = new Promise<AccountLoginSession>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const loginPrep = (async () => {
      let session: AccountLoginSession | undefined;
      let cleanup: Promise<AccountLoginCleanup> | undefined;
      let loginSucceeded = false;
      let loginFailed = false;
      try {
        await deps.accountStatus.stop(id);
        assertAccountAuthContinues(id, authToken, 'login', account);
        if (deps.accountBusy(id)) throw accountBusyError(account.name, 'login');
        await ensureAccountHome(deps.directory, account.engine, id);
        assertAccountAuthContinues(id, authToken, 'login', account);
        session = await loginAccount(deps.accountRef(account), controller.signal, { remote });
        cleanup = session.cleanup;
        resolveReady(session);
        if (session.already) {
          loginSucceeded = true;
          return;
        }
        if (controller.signal.aborted || deps.closing() || accountLogins.get(id) !== entry) session.cancel();
        await session.done;
        loginSucceeded = true;
      } catch (error) {
        loginFailed = true;
        if (!session) rejectReady(error);
      } finally {
        await releaseAccountExitHold(id, authToken, cleanup, account.engine);
        if (deps.accountStatus.generationOf(id) !== generation) return;
        if (loginSucceeded && !deps.closing()) {
          deps.accountStatus.advanceGeneration(id, generation);
          // Keep login visible until revalidation finishes to avoid briefly showing a login prompt suggesting user cancellation.
          try {
            await deps.accountStatus.check(id);
            if (session?.already) deps.accountStatus.markAlready(id);
          } finally {
            if (accountLogins.get(id) === entry) accountLogins.delete(id);
            if (!deps.closing()) deps.changed();
          }
        } else if (loginFailed && !deps.closing()) {
          deps.accountStatus.refresh(id);
        }
      }
    })();
    trackAccountLoginJob(loginPrep);
    trackAccountAuthOperation(loginPrep);
    try {
      const session = await ready;
      if (deps.accountStatus.generationOf(id) !== generation) return deps.snapshot();
      if (session.already) {
        await loginPrep.catch(() => undefined);
        return deps.snapshot();
      }
      // loginPrep clears successful attempts after revalidation. Retain only failures here.
      session.done.then(undefined, error => {
        if (deps.accountStatus.generationOf(id) !== generation) return;
        if (accountLogins.get(id) !== entry) return;
        if (error instanceof Error && error.name === 'AbortError') accountLogins.delete(id);
        else entry.view = loginFailedView(error);
        if (!deps.closing()) deps.changed();
      });
      if (accountLogins.get(id) !== entry || controller.signal.aborted || deps.closing()) {
        if (accountLogins.get(id) === entry) accountLogins.delete(id);
        deps.changed();
        return deps.snapshot();
      }
      entry.session = session;
      entry.view = { state: 'waiting', url: session.url, expiresAt: session.expiresAt,
        ...(session.submit ? { input: 'code' as const } : session.code ? { code: session.code } : {}) };
    } catch (error) {
      if (deps.accountStatus.generationOf(id) === generation && accountLogins.get(id) === entry) {
        if (controller.signal.aborted || deps.closing()) accountLogins.delete(id);
        else entry.view = loginFailedView(error);
      }
      // Recheck if this login generation remains valid. Let any older check finish before the current generation proceeds.
      if (!deps.closing() && deps.accountStatus.generationOf(id) === generation && accountExitHolds.get(id) !== authToken) deps.accountStatus.refresh(id);
    }
    deps.changed();
    return deps.snapshot();
  }

  /**
   * Delete additional accounts only for login-required, missing or unsupported-version with no selecting conversations or active work. Delete only that account's folder,
   * remove its listing and new conversation default, and stop checks and revalidate account and engine state under the deletion lock.
   */
  async function deleteAccount(id: string, replacement?: string | null): Promise<Snapshot> {
    const first = deps.accountById(id);
    if (!first) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
    // At deletion start recheck remaining Codex processes only after a recorded cleanup failure.
    if (first.engine === 'codex') await recheckCodexAccountCleanup(id);
    // If uncertain cleanup retained the deletion lock, show cleanup guidance instead of deletion progress.
    if (first.engine === 'codex') assertCodexAccountUnlocked(id, first);
    if (accountDeleteHolds.has(id)) throw new WireError(wire('wireEngine.account.authDeleting'), '계정을 지우는 중이야');
    // Require a replacement before deleting a new conversation default. Reject older clients that omit it.
    deleteReplacement(first, replacement);
    const deleteToken = nextAccountAuthToken++;
    accountDeleteHolds.set(id, deleteToken);
    refreshDecisionAccount(id);
    deps.changed();
    const deleteWork = deleteAccountWork(id, deleteToken, replacement);
    trackAccountAuthOperation(deleteWork);
    return deleteWork;
  }

  /**
   * For a current engine default return the replacement to save (string account ID, null for no default, undefined for implicit engine login). Otherwise return 'keep'.
   * Throw for missing or invalid replacements of a default. Allow 'default' only when the engine login remains registered.
   */
  function deleteReplacement(account: EngineAccount, replacement: 'default' | string | null | undefined): string | null | undefined | 'keep' {
    if (deps.newChatAccounts()?.[account.engine] !== account.id) return 'keep';
    if (replacement === undefined) throw new WireError(wire('wireWork.account.deleteDefault'), '이 계정은 새 대화 기본입니다. 지우기 전에 대신 쓸 계정을 고르거나 기본 없음을 고르세요.');
    if (replacement === null) return null;
    if (replacement === DEFAULT_ACCOUNT) {
      const blocked = deps.engineLoginBlocked(account.engine, DEFAULT_ACCOUNT, '대상');
      if (blocked) throw loginRemovedError(account.engine, blocked.text);
      return undefined;
    }
    const other = deps.accountById(replacement);
    if (!other || other.engine !== account.engine || other.id === account.id) throw new WireError(wire('wireEngine.account.replaceNotFound'), '대신 쓸 계정을 찾을 수 없습니다. 목록을 다시 확인하세요.');
    if (accountAuthBlocked(replacement)) throw accountAuthBlockedError(replacement, other);
    return replacement;
  }

  async function deleteAccountWork(id: string, deleteToken: number, replacement?: string | null): Promise<Snapshot> {
    let releaseKept: (() => void) | undefined;
    try {
      assertAccountDeleteContinues(id, deleteToken);
      let account = deps.accountById(id);
      if (!account) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
      if (engineInstallJob(account.engine) || deps.isInstallStarting(account.engine)) throw installingError(account.engine);
      await deps.accountStatus.stop(id);
      assertAccountDeleteContinues(id, deleteToken);
      deps.accountStatus.nextGeneration(id);
      // Skip login status for linked accounts. The parent removes keys using the account ID list.
      const linked = Boolean(account.provider || account.providerInvalid);
      if (!deps.closing() && !linked) await deps.accountStatus.check(id, deleteToken);
      assertAccountDeleteContinues(id, deleteToken);
      account = deps.accountById(id);
      if (!account) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
      if (engineInstallJob(account.engine) || deps.isInstallStarting(account.engine)) throw installingError(account.engine);
      const stateError = linked ? undefined : accountDeleteStateError(deps.accountStatus.state(id).state);
      if (stateError) throw stateError;
      // Close held connections and prevent new holds before busy checks and folder deletion. Exclude held connections from busy checks.
      releaseKept = await deps.holdEngines({ engine: account.engine, accountId: id });
      assertAccountDeleteContinues(id, deleteToken);
      const users = deps.accountUsers(id);
      if (users) throw new WireError(wire('wireEngine.account.deleteInUse', { count: users }), `이 계정을 고른 대화가 ${users}개 있어. 그 대화의 계정을 먼저 바꿔 줘.`);
      const trashed = deps.accountTrashed(id);
      if (trashed) throw new WireError(wire('wireEngine.account.deleteInTrash', { count: trashed }));
      if (deps.accountBusy(id)) throw new WireError(wire('wireWork.account.busyThis'), '이 계정으로 도는 작업이 있어. 끝난 뒤 다시 해 줘.');
      if (account.engine === 'codex' && isHostCodexHome(accountHome(deps.directory, account.engine, id))) {
        throw new WireError(wire('wireEngine.account.deleteHostCodex'), '기본 Codex 계정 폴더는 지우지 않아.');
      }
      // Revalidate the replacement before deleting the folder because the default may have changed while waiting.
      deleteReplacement(account, replacement);
      assertAccountDeleteContinues(id, deleteToken);
      await removeAccountHome(deps.directory, account.engine, id, () => {
        assertAccountDeleteContinues(id, deleteToken);
      });
      const accounts = deps.accounts().filter(item => item.id !== id);
      // Save deletion and default changes together. If the replacement disappeared after folder deletion, leave the default unset without selecting another account.
      const chosen = Object.fromEntries(Object.entries(deps.newChatAccounts() ?? {}).filter(([, value]) => value !== id)) as Partial<Record<EngineId, string | null>>;
      if (deps.newChatAccounts()?.[account.engine] === id) {
        if (replacement === DEFAULT_ACCOUNT && !deps.engineLoginBlocked(account.engine, DEFAULT_ACCOUNT)) delete chosen[account.engine];
        else chosen[account.engine] = typeof replacement === 'string' && replacement !== DEFAULT_ACCOUNT && accounts.some(item => item.id === replacement && item.engine === account!.engine) ? replacement : null;
      }
      try {
        deps.commitSettings(draft => {
          draft.accounts = accounts;
          if (draft.newChat) draft.newChat = (({ accounts: _old, ...rest }) => ({ ...rest, ...(Object.keys(chosen).length ? { accounts: chosen } : {}) }))(draft.newChat);
          if (!accounts.length) delete draft.accounts;
        });
      } catch (error) { throw new WireError(wire('wireEngine.account.deleteListSaveFailed', { reason: message(error) }), `계정 폴더는 지웠지만 목록을 저장하지 못했어. ${message(error)} 다시 삭제를 시도해 줘.`); }
      deps.announceProviderAccounts();
      deps.accountStatus.forget(id);
      accountLogins.delete(id);
      deps.changed();
      return deps.snapshot();
    } finally {
      releaseKept?.();
      releaseAccountDeleteHold(id, deleteToken);
      if (!deps.closing()) deps.changed();
    }
  }

  /**
   * Remove an engine login from Lair by saving only the removed marker. Preserve auth files, user HOME and keychain. Require replacement for the implicit new conversation default.
   * Save the marker and default change together. Reject while runs or terminals use this login.
   */
  async function engineLoginRemove(engine: EngineId, replacement?: string | null): Promise<Snapshot> {
    const label = ENGINE_LABELS[engine];
    if (engineLoginHolds.has(engine)) throw engineLoginChangingError(engine);
    const token = nextAccountAuthToken++;
    engineLoginHolds.set(engine, token);
    refreshDecisionLogin(engine);
    let releaseKept: (() => void) | undefined;
    try {
      if (deps.engineLogins()?.[engine]?.removed) return deps.snapshot();
      // Close held default login connections and block new holds before running the checks below.
      releaseKept = await deps.holdEngines({ engine, accountId: null });
      const login = logins.get(engine);
      if (login && login.view.state !== 'failed') throw new WireError(wire('wireEngine.account.engineLoginRunningRemove', { engine: label }), `${label} 로그인이 진행 중입니다. 끝나거나 취소한 뒤 제거하세요.`);
      if (engineDeletingAccount(engine)) throw new WireError(wire('wireEngine.account.engineDeletingAccount', { engine: label }), `${label} 추가 계정을 지우는 중입니다. 끝난 뒤 다시 하세요.`);
      if (deps.engineLoginBusy(engine)) throw new WireError(wire('wireEngine.account.engineLoginBusy', { engine: label }), `${label} 엔진 로그인을 쓰는 요청·작업·터미널이 있어 제거하지 않았습니다. 끝난 뒤 다시 하세요.`);
      const accounts = { ...(deps.newChatAccounts() ?? {}) };
      let changeDefault = false;
      if (accounts[engine] === undefined) {
        if (replacement === undefined) throw new WireError(wire('wireWork.account.removeLoginDefault'), '엔진 로그인이 새 대화 기본입니다. 제거하기 전에 대신 쓸 계정을 고르거나 기본 없음을 고르세요.');
        if (replacement !== null) {
          const other = deps.accountById(replacement);
          if (!other || other.engine !== engine) throw new WireError(wire('wireEngine.account.replaceNotFound'), '대신 쓸 계정을 찾을 수 없습니다. 목록을 다시 확인하세요.');
          if (accountAuthBlocked(replacement)) throw accountAuthBlockedError(replacement, other);
        }
        accounts[engine] = replacement;
        changeDefault = true;
      }
      // Clear creditUse on removal. Spending permission stays disabled after restoring the login.
      const loginSetting: EngineLoginSetting = deps.engineLogins()?.[engine] ?? {};
      const { creditUse: _creditUse, ...kept } = loginSetting;
      const engineLogins = { ...deps.engineLogins(), [engine]: { ...kept, removed: true as const } };
      return deps.commitAccountSettings({ ...(changeDefault ? { accounts } : {}), engineLogins });
    } finally {
      releaseKept?.();
      if (engineLoginHolds.get(engine) === token) {
        engineLoginHolds.delete(engine);
        refreshDecisionLogin(engine);
      }
    }
  }

  /** Restore a removed engine login. Clear only removed, leaving the new chat default unchanged. Reject aliases that match an extra account name. */
  function engineLoginRestore(engine: EngineId): Snapshot {
    const current = deps.engineLogins()?.[engine];
    if (!current?.removed) return deps.snapshot();
    if (engineLoginHolds.has(engine)) throw engineLoginChangingError(engine);
    if (current.name) {
      const checked = checkAccountName(engine, current.name, deps.accounts(), deps.engineLogins(), { engineLogin: true });
      if ('error' in checked) throw new WireError(wire('wireEngine.account.restoreNameConflict', { name: current.name }), `${current.name} 이름을 쓰는 다른 계정이 있어 다시 등록하지 않았습니다. 계정 이름을 바꾼 뒤 다시 하세요.`);
    }
    const { removed: _removed, ...rest } = current;
    const engineLogins = { ...deps.engineLogins() };
    if (Object.keys(rest).length) engineLogins[engine] = rest; else delete engineLogins[engine];
    return deps.commitAccountSettings({ engineLogins });
  }

  /**
   * Sign in using the app's own directory. start waits for the URL and code and returns both. Grok opens the browser itself.
   * Recheck status after login completes or on logout. Leave the host's engine login untouched.
   */
  async function engineLogin(id: EngineId, action: 'start' | 'open' | 'submit' | 'cancel' | 'dismiss' | 'logout', code?: string, remote = false): Promise<Snapshot> {
    const engine = deps.engineLoginFns(id);
    const label = ENGINE_LABELS[id];
    if (!engine) throw new WireError(wire('wireEngine.account.engineNoAppLogin', { engine: label }), `${label}는 이 컴퓨터의 엔진 로그인을 그대로 써. 앱에서 로그인하지 않아.`);
    if ((action === 'start' || action === 'logout') && engineLocked(id)) throw installingError(id);
    // Return the current snapshot below for a repeated start in progress. Block only when a lock remains without a card just after cancellation.
    const running = logins.get(id);
    if ((action === 'logout' || (action === 'start' && (!running || running.view.state === 'failed'))) && engineLoginHolds.has(id)) throw engineLoginChangingError(id);
    // Starting login cannot restore a removed engine login. Only engine-login-restore can restore it.
    if (action === 'start') {
      const removed = deps.engineLoginBlocked(id, undefined, '대상');
      if (removed) throw loginRemovedError(id, removed.text);
    }
    const current = logins.get(id);
    if (action === 'open') {
      if (current?.view.state !== 'waiting') throw new WireError(wire('wireEngine.account.engineNoLoginRunning', { engine: label }), `진행 중인 ${label} 로그인이 없어.`);
      return deps.snapshot();
    }
    if (action === 'cancel' || action === 'dismiss') {
      if (current) {
        current.controller.abort();
        current.session?.cancel();
        logins.delete(id);
        deps.changed();
      }
      return deps.snapshot();
    }
    if (action === 'submit') {
      // Accept only pasted-code login (agy remote mode). Normal and device code flows finish in the browser.
      if (!current?.session || current.view.state !== 'waiting') throw new WireError(wire('wireEngine.login.noCodeLogin', { engine: label }));
      const submit = current.session.submit?.bind(current.session);
      if (!submit) throw new WireError(wire('wireEngine.login.codeNotUsed'));
      if (typeof code !== 'string' || !code.trim()) throw new WireError(wire('wireEngine.login.pasteCode'));
      const waiting = current.view;
      current.view = { ...waiting, state: 'submitting' };
      deps.changed();
      await submit(code).catch(error => keepWaiting(logins.get(id) === current ? current : undefined, waiting, error));
      return deps.snapshot();
    }
    if (action === 'logout') {
      if (current && current.view.state !== 'failed') throw new WireError(wire('wireEngine.account.engineLoginRunningLogout', { engine: label }), `${label} 로그인이 진행 중이야. 끝나거나 취소한 뒤 로그아웃해 줘.`);
      if (deps.engineBusy(id)) throw new WireError(wire('wireEngine.account.engineBusyLogout', { engine: label }), `${label} 요청이 실행 중이라 로그아웃하지 않았어. 끝난 뒤 다시 해 줘.`);
      logins.delete(id);
      const holdToken = nextAccountAuthToken++;
      engineLoginHolds.set(id, holdToken);
      refreshDecisionLogin(id);
      let releaseKept: (() => void) | undefined;
      let loggedOut = false;
      try {
        // Before logout close held default login connections and prevent new holds.
        releaseKept = await deps.holdEngines({ engine: id, accountId: null });
        await engine.logout();
        loggedOut = true;
        // Clear creditUse to avoid passing spending permission to a different account on next login. Save only if enabled.
        const loginSetting: EngineLoginSetting = deps.engineLogins()?.[id] ?? {};
        const { creditUse, ...kept } = loginSetting;
        if (creditUse) {
          const engineLogins = { ...deps.engineLogins() };
          if (Object.keys(kept).length) engineLogins[id] = kept; else delete engineLogins[id];
          deps.commitAccountSettings({ engineLogins });
        }
      }
      finally {
        releaseKept?.();
        if (engineLoginHolds.get(id) === holdToken) {
          engineLoginHolds.delete(id);
          refreshDecisionLogin(id);
        }
        // Pre-logout readiness and quota results belong to the departed account. Wait for readiness, discard quota queries, clear limits and recheck to avoid inheriting stale results.
        if (loggedOut && !deps.closing()) {
          await deps.checkEngine(id, true).catch(() => undefined);
          await deps.accountStatus.forgetEngineLimits(id);
        }
        if (!deps.closing()) await deps.checkEngine(id);
      }
      return deps.snapshot();
    }
    if (current && current.view.state !== 'failed') return deps.snapshot();
    const controller = new AbortController();
    const entry: { view: EngineLoginView; controller: AbortController; session?: EngineLoginSession } = { view: { state: 'starting' }, controller };
    logins.set(id, entry);
    // Even if cancellation removes the card, block new starts for this engine until the login child exits. Lock before the first await and release after waiting for exit.
    const holdToken = nextAccountAuthToken++;
    engineLoginHolds.set(id, holdToken);
    refreshDecisionLogin(id);
    const prepare = (async () => engine.login(controller.signal, remote))();
    trackAccountLoginJob(prepare.then(async session => { await session.done.catch(() => undefined); await session.exited; }, () => undefined)
      .then(() => {
        if (engineLoginHolds.get(id) !== holdToken) return;
        engineLoginHolds.delete(id);
        refreshDecisionLogin(id);
        if (!deps.closing()) deps.changed();
      }));
    deps.changed();
    try {
      const session = await prepare;
      if (logins.get(id) !== entry || controller.signal.aborted || deps.closing()) {
        session.cancel();
        return deps.snapshot();
      }
      // agy finished without a URL because login already existed. Close login state and recheck status.
      if (session.already) {
        logins.delete(id);
        void deps.checkEngine(id);
        deps.changed();
        return deps.snapshot();
      }
      entry.session = session;
      // For pasted-code login with submit, show input: 'code'. For device login show the verification code. Otherwise include only the URL.
      entry.view = { state: 'waiting', url: session.url, expiresAt: session.expiresAt, ...(session.submit ? { input: 'code' as const } : session.code ? { code: session.code } : {}) };
      // Keep successful login visible through revalidation as for account login.
      session.done.then(async () => {
        await session.exited;
        if (!deps.closing()) await deps.checkEngine(id).catch(() => undefined);
        if (logins.get(id) !== entry) return;
        logins.delete(id);
        if (!deps.closing()) deps.changed();
      }, error => {
        if (logins.get(id) !== entry) return;
        if (error instanceof Error && error.name === 'AbortError') logins.delete(id);
        else entry.view = loginFailedView(error);
        if (!deps.closing()) deps.changed();
      });
    } catch (error) {
      if (logins.get(id) === entry) {
        if (controller.signal.aborted) logins.delete(id);
        else entry.view = loginFailedView(error);
      }
      // Recheck status because grok can finish without a URL when already logged in.
      if (!deps.closing()) void deps.checkEngine(id);
    }
    deps.changed();
    return deps.snapshot();
  }

  return {
    engineLoginHeld: (engine: EngineId) => engineLoginHolds.has(engine),
    /** Block reason for login, logout, deletion or uncertain cleanup via accountAuthBlocked. Pass the owner token unchanged. */
    blocked: accountAuthBlocked,
    /** Format the block reason for display via accountAuthBlockedMessage. */
    blockedMessage: accountAuthBlockedMessage,
    /** Convert the block reason to a keyed error for the service to throw. */
    blockedError: accountAuthBlockedError,
    /** Account deletion lock status from accountRemoving. */
    removing: accountRemoving,
    /** Validate account selection via assertAccountPickable. */
    assertPickable: assertAccountPickable,
    /** Logout remains pending for this account (logout lock). */
    logoutHeld(id: string): boolean { return accountLogoutHolds.has(id); },
    /** Login or logout remains pending for this account (shutdown wait lock). */
    exitHeld(id: string): boolean { return accountExitHolds.has(id); },
    /** Check additional account folder deletion for this engine via engineDeletingAccount. */
    engineDeletingAccount,
    /** Engine login display state or undefined if absent. */
    engineLoginView(id: EngineId): EngineLoginView | undefined { return logins.get(id)?.view; },
    /** Account login display state or undefined if absent. */
    accountLoginView(id: string): EngineLoginView | undefined { return accountLogins.get(id)?.view; },
    /** Total active engine and account logins for the status task count. */
    loginCount(): number { return logins.size + accountLogins.size; },
    /** Cancel active engine logins during service shutdown. */
    abortEngineLoginsForClose(): void {
      for (const login of logins.values()) { login.controller.abort(); login.session?.cancel(); }
    },
    /** Cancel active account logins during shutdown. */
    abortAccountLoginsForClose(): void {
      for (const login of accountLogins.values()) { login.controller.abort(); login.session?.cancel(); }
    },
    /** During service shutdown wait up to CLOSE_AUTH_WAIT_MS for auth operations, login tasks and three engine login children. On timeout terminate children and wait again. */
    async settleForClose(): Promise<void> {
      // Collect fresh arrays of pending authentication and login promises on each call.
      const authOps = () => Promise.all([...accountAuthOperations, ...accountLoginJobs]);
      const childrenClosed = () => Promise.all([
        codexAccountChildrenClosed(), claudeLoginChildrenClosed(), grokLoginChildrenClosed(), agyLoginChildrenClosed(),
      ]);
      let loginWait: NodeJS.Timeout | undefined;
      let loginWaitDropped = false;
      const loginSettled = await Promise.race([
        (async () => {
          await authOps();
          if (loginWaitDropped) return false;
          await childrenClosed();
          return true;
        })(),
        new Promise<boolean>(resolve => { loginWait = setTimeout(() => resolve(false), CLOSE_AUTH_WAIT_MS); }),
      ]);
      if (loginWait) clearTimeout(loginWait);
      if (!loginSettled) {
        loginWaitDropped = true;
        await Promise.all([stopCodexAccountChildren(), stopGrokLoginChildren(), stopClaudeLoginChildren(), stopAgyLogins()]);
        await childrenClosed();
        await authOps();
      }
    },
    /** Additional account login and logout via accountLogin. */
    accountLogin,
    /** Delete an additional account via deleteAccount. */
    deleteAccount,
    /** Remove an engine login via engineLoginRemove. */
    engineLoginRemove,
    /** Restore a removed engine login via engineLoginRestore. */
    engineLoginRestore,
    /** Engine login in the app-specific folder via engineLogin. */
    engineLogin,
  };
}

export type AccountAuth = ReturnType<typeof createAccountAuth>;

export type AccountAuthKind = 'engine-login' | 'account-login' | 'account-delete' | 'engine-login-remove' | 'engine-login-restore';

/**
 * Each entry calls one method. Dispatch account login before execution checks so it remains available during storage errors or pending workspace restarts.
 */
export function accountAuthHandlers(x: AccountAuth): AppRequestHandlers<AccountAuthKind> {
  return {
    // Reject new logins for engines hidden in this version with engine-hidden. Continue accepting cancellation and logout.
    'engine-login': (request, remote) => { if (request.action === 'start') assertPublicEngine(request.engine); return x.engineLogin(request.engine, request.action, request.code, remote); },
    'account-login': (request, remote) => x.accountLogin(request.accountId, request.action, request.code, remote),
    'account-delete': request => x.deleteAccount(request.accountId, request.replacement),
    'engine-login-remove': request => x.engineLoginRemove(request.engine, request.replacement),
    'engine-login-restore': request => x.engineLoginRestore(request.engine),
  };
}
