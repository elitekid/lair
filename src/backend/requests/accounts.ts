// Account lists, names, defaults, connection settings and key storage.
// Access service state only through narrow deps callbacks. Route requests through accountHandlers.
import { randomUUID } from 'node:crypto';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import { ENGINE_LABELS, type AppRequest, type EngineAccount, type EngineLoginSetting, type EngineId, type Snapshot, type ProviderConfig, type ProviderKeyStoredMessage, type ProviderKeyStoreMessage, type ProviderAccountsMessage, type McpSecretKeysMessage, type McpSecretStoreMessage, type McpOAuthOpenMessage } from '../../shared/contracts';
import type { ProviderModelsResult } from '../../shared/requests/account-credits';
import { withJosa } from '../../shared/i18n/core';
import type { AppSettings } from '../store';
import { type ProviderLink, PROVIDER_KEY_WAIT_MESSAGE, PROVIDER_KEY_WAIT_RESTART_WIRE, PROVIDER_NEEDS_KEY_MESSAGE, PROVIDER_NEEDS_KEY_WIRE, PROVIDER_SERVER_MESSAGE, PROVIDER_SERVER_WIRE,buildProviderConfig, fetchProviderModels, normalizeProviderModels, providerKeysReady, registerRedactedValue } from '../provider-accounts';
import { DEFAULT_ACCOUNT } from '../role-policy-resolve';
import { MAX_ACCOUNTS, checkAccountName, ensureAccountHome, newAccountId } from '../accounts';
import { engineLocked, installingError } from '../engine-children';
import { recheckCodexAccountCleanup } from '../codex-home';
import { message } from './common';
import { assertLocalModelsPublic } from '../engine-switch';
import { connectLocalModel, type LocalModelMainDeps } from './local-model-connect';
import { scanLocalModels } from './local-model-scan';
import { createLocalServer, localServerHandlers, type LocalServerKind } from './local-server';
import type { AppRequestHandlers } from './types';

/** Request kinds matching the entries in accountHandlers. */
export type AccountKind = 'account-create' | 'account-provider-update' | 'account-provider-models' | 'set-default-account' | 'account-rename' | 'account-credit-use' | 'secret-store' | 'local-model-connect' | 'local-model-scan' | LocalServerKind;

/** Settings fields editable in the commitSettings draft. */
export type AccountSettingDraft = Pick<AppSettings, 'accounts' | 'engineLogins' | 'newChat'>;

/** Reject during deletion. Prompt selection callers to pick again and senders to resend. */
export const accountRemovingError = (action: 'pick' | 'send'): WireError => action === 'pick'
  ? new WireError(wire('wireWork.recovery.accountRemovingPick'), '계정을 지우는 중이야. 끝난 뒤 다시 골라 줘.')
  : new WireError(wire('wireWork.recovery.accountRemovingSend'), '계정을 지우는 중이야. 끝난 뒤 다시 보내 줘.');

/** The service supplies narrow arrow functions at construction. Call them on demand. */
export interface AccountDeps {
  /** Read-only view of relevant service settings. */
  accountSettings(): Readonly<Pick<AppSettings, 'engineLogins' | 'newChat'>>;
  /**
   * Apply edit to a fresh copy of current settings and persist it before updating memory.
   * Failure leaves memory unchanged. Replace nested objects and arrays instead of mutating them.
   */
  commitSettings(edit: (draft: AccountSettingDraft) => void): void;
  /** Additional accounts, filtered by engine when supplied (accounts). */
  accounts(engine?: EngineId): EngineAccount[];
  /** Look up an account by ID (accountById). */
  accountById(id: string | undefined): EngineAccount | undefined;
  /** Engine support for additional accounts and in-app login from capabilities.accounts and loginAccount. */
  engineAccountCaps(engine: EngineId): { accounts: boolean; login: boolean };
  /** Whether this is the server edition (serverEdition). */
  serverEdition(): boolean;
  /** Data directory containing account folders (store.directory). */
  directory: string;
  /** Refresh account status (refreshAccount). */
  refreshAccount(id: string): void;
  /** Pass accountGenerationOf to advanceAccountGeneration to increment the current generation. */
  advanceAccountGeneration(id: string): void;
  /** Notify via changed() without arguments. */
  changed(): void;
  /** Current snapshot() without arguments. */
  snapshot(): Snapshot;
  /** Auth block reason for login, logout, deletion or uncertain cleanup (blocked without an owner token). */
  accountAuthBlocked(id: string): string | undefined;
  /** Throw if auth blocks account selection (assertPickable). */
  assertAccountPickable(id: string): void;
  /** Rejection reason for removed engine logins (engineLoginBlocked with unchanged arguments). */
  engineLoginBlocked(engine: EngineId, accountRef?: string | null, subject?: '대화' | '대상'): { text: string; i18n: WireText } | undefined;
  /** Whether the account is in the deletion lock Map (removing). */
  accountRemoving(id: string): boolean;
  /** Connection settings and in-memory key (providerLinkOf). */
  providerLinkOf(account: EngineAccount): ProviderLink;
  /** Read the main process bridge (providerBridge) on demand, or undefined if unavailable. */
  bridge(): ((message: ProviderAccountsMessage | McpSecretKeysMessage | McpSecretStoreMessage | McpOAuthOpenMessage | ProviderKeyStoreMessage) => void) | undefined;
  /** Store MCP secrets securely via mcpRequests.storeSecrets. */
  storeMcpSecrets(values: Record<string, string>): Promise<void>;
}

export function createAccountRequests(deps: AccountDeps) {
  /** Pending acknowledgments for remote provider key writes, keyed by request ID. */
  const keyWaits = new Map<string, (ok: boolean, error?: string, fixed?: WireText) => void>();

  /** Send stored account IDs to the main process so it can delete keys for absent IDs. */
  function announceProviderAccounts(): void {
    deps.bridge()?.({ kind: 'provider-accounts', ids: deps.accounts().map(item => item.id) });
  }

  /** Find a connected account. Reject other accounts, server edition and invalid settings. */
  function providerAccount(id: string): EngineAccount & { provider: ProviderConfig } {
    const account = deps.accountById(id);
    if (!account) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없어. 목록을 다시 확인해 줘.');
    if (account.providerInvalid) throw new WireError(wire('wireEngine.account.providerInvalid'), '연결 설정을 읽지 못한 계정이야. 지우고 다시 연결해 줘.');
    if (!account.provider) throw new WireError(wire('wireEngine.account.notProvider'), '연결 계정이 아니야.');
    if (deps.serverEdition()) throw new WireError(PROVIDER_SERVER_WIRE, PROVIDER_SERVER_MESSAGE);
    return account as EngineAccount & { provider: ProviderConfig };
  }

  /** Save once and notify the UI. Change only new chat accounts, preserving engine, model, effort and approval. */
  function commitAccountSettings(parts: { accounts?: Partial<Record<EngineId, string | null>>; loginPicked?: EngineId[]; engineLogins?: Partial<Record<EngineId, EngineLoginSetting>> }): Snapshot {
    deps.commitSettings(draft => {
      if (parts.accounts) {
        // Omit engine even when creating newChat so saving an account cannot set newChatDefault.saved.
        const base: NonNullable<AppSettings['newChat']> = draft.newChat ?? { models: {} };
        const { accounts: _old, loginPicked: picked, ...rest } = base;
        const loginPicked = parts.loginPicked ?? picked;
        draft.newChat = { ...rest, ...(Object.keys(parts.accounts).length ? { accounts: parts.accounts } : {}), ...(loginPicked?.length ? { loginPicked } : {}) };
      }
      if (parts.engineLogins) {
        if (Object.keys(parts.engineLogins).length) draft.engineLogins = parts.engineLogins; else delete draft.engineLogins;
      }
    });
    deps.changed();
    return deps.snapshot();
  }

  /** Reject installation in progress or unsupported additional accounts for both account creation and local model connections. */
  function assertAccountEngine(engineId: EngineId): void {
    const caps = deps.engineAccountCaps(engineId);
    const label = ENGINE_LABELS[engineId];
    if (engineLocked(engineId)) throw installingError(engineId);
    // agy lacks loginAccount. Create only the directory and use the engine terminal for login.
    if (!caps.accounts || (!caps.login && engineId !== 'agy')) throw new WireError(wire('wireEngine.account.extraUnsupported', { engine: label }), `${withJosa(label, '은/는')} 아직 추가 계정을 지원하지 않아.`);
  }

  /** Server edition uses engine configuration or environment variables for direct connections. */
  function assertNotServerEdition(): void {
    if (deps.serverEdition()) throw new WireError(wire('wireEngine.account.serverDirect'), '서버 버전은 엔진 설정 파일이나 환경 변수로 직접 연결해 줘.');
  }

  function saveProvider(id: string, config: ProviderConfig): Snapshot {
    const accounts = deps.accounts().map(item => item.id === id ? { ...item, provider: config } : item);
    deps.commitSettings(draft => { draft.accounts = accounts; });
    deps.advanceAccountGeneration(id);
    deps.refreshAccount(id);
    deps.changed();
    return deps.snapshot();
  }

  /** The app's own local model server (local-server.ts). Its account is a Codex local account like any other. */
  const localServer = createLocalServer({
    directory: deps.directory,
    assertCodex: () => { assertAccountEngine('codex'); assertNotServerEdition(); },
    accounts: () => deps.accounts('codex'),
    createAccount: (name, provider) => requests.create('codex', name, provider),
    moveAccount: (id, baseUrl, models) => { saveProvider(id, { ...providerAccount(id).provider, baseUrl, models }); },
    changed: () => deps.changed(),
  });

  const requests = {
    localServer,
    /** Create the additional account directory, register the account and check status. Login is separate. */
    async create(engineId: EngineId, rawName: string, rawProvider?: unknown): Promise<Snapshot> {
      const label = ENGINE_LABELS[engineId];
      assertAccountEngine(engineId);
      // Additional accounts and engine login aliases share naming rules.
      const checked = checkAccountName(engineId, rawName, deps.accounts(), deps.accountSettings().engineLogins);
      if ('error' in checked) throw new WireError(checked.errorI18n, checked.error);
      const name = checked.name;
      const same = deps.accounts(engineId);
      if (same.length >= MAX_ACCOUNTS) throw new WireError(wire('wireEngine.account.maxExtra', { engine: label, max: MAX_ACCOUNTS }), `${label} 추가 계정은 ${MAX_ACCOUNTS}개까지야.`);
      // Connected accounts are unavailable on server edition.
      let provider: ProviderConfig | undefined;
      if (rawProvider !== undefined) {
        assertNotServerEdition();
        const built = buildProviderConfig(engineId, rawProvider);
        if ('error' in built) throw new WireError(built.errorI18n, built.error);
        provider = built.provider;
      }
      const account: EngineAccount = { id: newAccountId(), engine: engineId, name, createdAt: new Date().toISOString(), ...(provider ? { provider } : {}) };
      await ensureAccountHome(deps.directory, engineId, account.id);
      // Directory creation awaited I/O, so read the latest list inside edit.
      deps.commitSettings(draft => { draft.accounts = [...deps.accounts(), account]; });
      if (provider) announceProviderAccounts();
      deps.refreshAccount(account.id);
      deps.changed();
      return deps.snapshot();
    },
    /** Update models and key requirements for future requests. Preserve provider type, endpoint, auth and protocol. */
    updateProvider(id: string, models?: string[], needsKey?: boolean): Snapshot {
      const account = providerAccount(id);
      // Reuse the accountAuthBlocked rejection with its auth message and localization key.
      if (deps.accountAuthBlocked(id)) deps.assertAccountPickable(id);
      const config: ProviderConfig = { ...account.provider, models: [...account.provider.models] };
      if (models !== undefined) {
        if (config.kind === 'api-key') throw new WireError(wire('wireEngine.account.apiKeyNoModels'), 'API 키 계정은 모델 목록을 정하지 않아.');
        const listed = normalizeProviderModels(models);
        if ('error' in listed) throw new WireError(listed.errorI18n, listed.error);
        config.models = listed.models;
      }
      if (needsKey !== undefined) {
        if (config.kind !== 'custom' && needsKey !== config.needsKey) throw config.kind === 'api-key'
          ? new WireError(wire('wireEngine.account.apiKeyNeedsKey'), 'API 키 계정은 늘 키가 필요해.')
          : new WireError(wire('wireEngine.account.localNoKey'), '이 컴퓨터 모델은 키를 쓰지 않아.');
        config.needsKey = needsKey;
      }
      return saveProvider(id, config);
    },
    /** GET the model list once with account settings and the in-memory key. The UI edits and saves via account-provider-update. */
    async providerModels(id: string): Promise<ProviderModelsResult> {
      const account = providerAccount(id);
      if (!await providerKeysReady()) throw new WireError(PROVIDER_KEY_WAIT_RESTART_WIRE, `${PROVIDER_KEY_WAIT_MESSAGE} 앱을 다시 시작해 줘.`);
      const link = deps.providerLinkOf(account);
      if (link.config.needsKey && !link.key) throw new WireError(PROVIDER_NEEDS_KEY_WIRE, PROVIDER_NEEDS_KEY_MESSAGE);
      return { models: await fetchProviderModels(account.engine, link) };
    },
    /** Accept only existing accounts for this engine as the new chat default. */
    setDefault(engine: EngineId, account: 'default' | string | null): Snapshot {
      if (account === DEFAULT_ACCOUNT) {
        const blocked = deps.engineLoginBlocked(engine, DEFAULT_ACCOUNT, '대상');
        // engineLoginBlocked returns a message only for removed engine logins.
        if (blocked) throw new WireError(blocked.i18n, blocked.text);
      } else if (account !== null) {
        deps.assertAccountPickable(account);
        if (deps.accountById(account)?.engine !== engine) throw new WireError(wire('wireEngine.account.defaultPickNotFound'), '새 대화 기본으로 고른 계정을 찾을 수 없습니다.');
      }
      const accounts = { ...(deps.accountSettings().newChat?.accounts ?? {}) };
      if (account === DEFAULT_ACCOUNT) delete accounts[engine]; else accounts[engine] = account;
      const others = (deps.accountSettings().newChat?.loginPicked ?? []).filter(id => id !== engine);
      return commitAccountSettings({ accounts, loginPicked: account === DEFAULT_ACCOUNT ? [...others, engine] : others });
    },
    /** Rename only the additional account record or default login alias. Preserve auth, ID, directory and historical run names. */
    rename(engine: EngineId, account: 'default' | string, rawName: string): Snapshot {
      if (account === DEFAULT_ACCOUNT) {
        const checked = checkAccountName(engine, rawName, deps.accounts(), deps.accountSettings().engineLogins, { engineLogin: true });
        if ('error' in checked) throw new WireError(checked.errorI18n, checked.error);
        const previous = deps.accountSettings().engineLogins?.[engine];
        return commitAccountSettings({ engineLogins: { ...deps.accountSettings().engineLogins, [engine]: { ...previous, name: checked.name } } });
      }
      const found = deps.accountById(account);
      if (!found || found.engine !== engine) throw new WireError(wire('wireEngine.account.notFound'), '계정을 찾을 수 없습니다. 목록을 다시 확인하세요.');
      if (deps.accountRemoving(account)) throw accountRemovingError('pick');
      const checked = checkAccountName(engine, rawName, deps.accounts(), deps.accountSettings().engineLogins, { accountId: account });
      if ('error' in checked) throw new WireError(checked.errorI18n, checked.error);
      const accounts = deps.accounts().map(item => item.id === account ? { ...item, name: checked.name } : item);
      deps.commitSettings(draft => { draft.accounts = accounts; });
      if (found.provider) announceProviderAccounts();
      deps.changed();
      return deps.snapshot();
    },
    /**
     * Toggle Codex credit use after limits in engine login settings for default or the additional account record.
     * Remove the engine login entry if disabling leaves it empty.
     */
    setCreditUse(engine: EngineId, account: 'default' | string, on: boolean): Snapshot {
      const unsupported = () => new WireError(wire('wireEngine.account.creditUseUnsupported'));
      if (engine !== 'codex') throw unsupported();
      if (account === DEFAULT_ACCOUNT) {
        const blocked = deps.engineLoginBlocked(engine, DEFAULT_ACCOUNT, /* i18n-keep: Code selecting the message */ '대상');
        if (blocked) throw new WireError(blocked.i18n, blocked.text);
        const logins = { ...deps.accountSettings().engineLogins };
        const setting: EngineLoginSetting = logins[engine] ?? {};
        const { creditUse: _previous, ...rest } = setting;
        const next: EngineLoginSetting = on ? { ...rest, creditUse: true } : rest;
        if (Object.keys(next).length) logins[engine] = next; else delete logins[engine];
        return commitAccountSettings({ engineLogins: logins });
      }
      const found = deps.accountById(account);
      if (!found || found.engine !== engine) throw new WireError(wire('wireEngine.account.notFound'));
      if (deps.accountRemoving(account)) throw accountRemovingError('pick');
      if (found.provider || found.providerInvalid) throw unsupported();
      const accounts = deps.accounts().map(item => {
        if (item.id !== account) return item;
        const { creditUse: _previous, ...rest } = item;
        return on ? { ...rest, creditUse: true as const } : rest;
      });
      deps.commitSettings(draft => { draft.accounts = accounts; });
      deps.changed();
      return deps.snapshot();
    },
    /** Save once and notify the UI. The service also wires this dependency into account-auth.ts for login removal and restoration. */
    commitAccountSettings,
    /**
     * Store remote secrets securely on this computer. Exclude values from errors, logs and responses. Snapshots expose only hasKey and hasSecret.
     */
    async secretStore(request: Extract<AppRequest, { kind: 'secret-store' }>): Promise<Snapshot> {
      if (request.target === 'mcp') {
        await deps.storeMcpSecrets({ [request.key]: request.value });
        return deps.snapshot();
      }
      const bridge = deps.bridge();
      if (!bridge || deps.serverEdition()) throw new WireError(wire('wireWork.secret.localOnly'), '이 컴퓨터의 Lair 앱에서만 키를 저장할 수 있어.');
      const account = deps.accountById(request.accountId);
      if (!account?.provider) throw new WireError(wire('wireWork.secret.notProviderAccount'), '키를 넣을 수 있는 연결 계정이 아니야.');
      if (request.value) registerRedactedValue(request.value);
      const id = randomUUID();
      await new Promise<void>((resolve, reject) => {
        // Preserve external main process and bridge errors. Use fixed wire messages for app timeouts and shutdown to keep English views localized.
        const finish = (ok: boolean, error?: string, fixed?: WireText) => {
          if (!keyWaits.delete(id)) return;
          clearTimeout(timer);
          if (ok) resolve(); else reject(fixed
            ? new WireError(fixed, `키를 저장하지 못했어: ${error ?? ''}`.trim())
            : error
              ? new WireError(wire('wireEngine.account.keySaveFailedReason', { reason: error.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') }), `키를 저장하지 못했어: ${error.slice(0, 160).replace(/[\uD800-\uDBFF]$/, '')}`)
              : new WireError(wire('wireEngine.account.keySaveFailed'), '키를 저장하지 못했어.'));
        };
        const timer = setTimeout(() => finish(false, '저장 확인이 20초 안에 오지 않았어.', wire('wireEngine.account.keySaveTimeout')), 20_000);
        timer.unref();
        keyWaits.set(id, finish);
        try { bridge({ kind: 'provider-key-store', id, accountId: request.accountId, value: request.value }); } catch (error) { finish(false, message(error)); }
      });
      deps.changed();
      return deps.snapshot();
    },
    /** Send current account IDs to the main process during initialization and deletion cleanup. */
    announce: announceProviderAccounts,
    /** Provider key storage result from the main process (provider-key-stored). */
    acceptKeyStored(result: Partial<ProviderKeyStoredMessage> | null): void {
      if (result && typeof result.id === 'string') keyWaits.get(result.id)?.(result.ok === true, typeof result.error === 'string' ? result.error : undefined);
    },
    /** Fail pending key writes at shutdown. closeMcp calls this after canceling MCP tests. */
    abortKeyWaitsForClose(): void {
      localServer.close();
      for (const finish of [...keyWaits.values()]) finish(false, '앱을 끝내는 중이야.', wire('wireEngine.account.keySaveClosing'));
    },
    /** Register or reuse a local model account and make it primary via local-model-connect.ts. The service supplies main from conversation handling. */
    connectLocalModel(main: LocalModelMainDeps, request: Extract<AppRequest, { kind: 'local-model-connect' }>): Promise<Snapshot> {
      return connectLocalModel({ ...main, assertEngine: engine => { assertAccountEngine(engine); assertNotServerEdition(); }, accounts: engine => deps.accounts(engine),
        create: (engine, name, provider) => requests.create(engine, name, provider), setModels: (accountId, models) => requests.updateProvider(accountId, models), snapshot: () => deps.snapshot() }, request);
    },
  };
  return requests;
}

export type AccountRequests = ReturnType<typeof createAccountRequests>;

/** Entries delegate to individual methods. account-auth.ts handles login, logout, deletion and login removal or restoration. Local connections use main. */
export function accountHandlers(x: AccountRequests, main: LocalModelMainDeps): AppRequestHandlers<AccountKind> {
  return {
    // Reject hidden local model connections with engine-hidden according to LOCAL_MODELS_PUBLIC.
    'local-model-connect': request => { assertLocalModelsPublic(); return x.connectLocalModel(main, request); },
    // Read-only server discovery needs no service or settings dependencies.
    'local-model-scan': request => { assertLocalModelsPublic(); return scanLocalModels(request); },
    ...localServerHandlers(x.localServer, assertLocalModelsPublic),
    'account-create': request => { if (request.provider?.kind === 'local') assertLocalModelsPublic(); return x.create(request.engine, request.name, request.provider); },
    'account-provider-update': request => x.updateProvider(request.accountId, request.models, request.needsKey),
    'account-provider-models': request => x.providerModels(request.accountId),
    // Before selection, recheck lingering Codex processes only for recorded cleanup failures. Otherwise just look up the Map.
    'set-default-account': async request => {
      if (typeof request.account === 'string' && request.account !== DEFAULT_ACCOUNT) await recheckCodexAccountCleanup(request.account);
      return x.setDefault(request.engine, request.account);
    },
    'account-rename': request => x.rename(request.engine, request.account, request.name),
    'account-credit-use': request => x.setCreditUse(request.engine, request.account, request.on),
    'secret-store': request => x.secretStore(request),
  };
}
