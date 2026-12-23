import type { EngineAccount, EngineInfo, SentFrom } from '../../shared/contracts';
import { wire, type WireText } from '../../shared/i18n/wire';
import { PROVIDER_KEY_WAIT_MESSAGE, PROVIDER_KEY_WAIT_WIRE, PROVIDER_NEEDS_KEY_MESSAGE, PROVIDER_NEEDS_KEY_WIRE,
  PROVIDER_SERVER_MESSAGE, PROVIDER_SERVER_WIRE, providerKeyOf, providerKeysReceived } from '../provider-accounts';
import type { AccountAuth } from '../requests/account-auth';
import { LOCAL_MODELS_PUBLIC } from '../../shared/engine-release-data';
import { localHiddenRefusal } from '../engine-switch';
import type { AccountReadiness, NamedStartCandidate, PolicyReadiness } from '../role-policy-resolve';
import { createSessionCreator, type SessionCreateDeps } from '../session-create';
import { startCandidates, type StartAccountDeps } from '../start-account';

type AuthReadiness = Pick<AccountAuth, 'blocked' | 'blockedMessage' | 'blockedError'>;

/** Block additional accounts during deletion or logout, with broken connections, server builds, key setup failure or uncertain Codex cleanup. Ordinary unknown status is allowed. */
function delegationAccountBlock(account: EngineAccount, auth: AuthReadiness, serverEdition: boolean): { text: string; i18n?: WireText } | undefined {
  if (auth.blocked(account.id)) return { text: auth.blockedMessage(account.id, account), i18n: auth.blockedError(account.id, account).i18n };
  const hidden = account.provider?.kind === 'local' && !LOCAL_MODELS_PUBLIC ? localHiddenRefusal() : undefined;
  if (hidden) return { text: hidden.message, i18n: hidden.i18n };
  if (account.providerInvalid) return { text: '연결 설정을 읽지 못해 쓰지 않아.', i18n: wire('wireEngine.provider.invalidBlocked') };
  if (account.provider) {
    if (serverEdition) return { text: PROVIDER_SERVER_MESSAGE, i18n: PROVIDER_SERVER_WIRE };
    if (!providerKeysReceived()) return { text: PROVIDER_KEY_WAIT_MESSAGE, i18n: PROVIDER_KEY_WAIT_WIRE };
    if (account.provider.needsKey && !providerKeyOf(account.id)) return { text: PROVIDER_NEEDS_KEY_MESSAGE, i18n: PROVIDER_NEEDS_KEY_WIRE };
  }
  return undefined;
}

export function delegationAccountReadiness(id: string, account: EngineAccount | undefined, auth: AuthReadiness,
  serverEdition: boolean, state: (id: string) => EngineInfo): AccountReadiness | undefined {
  if (!account) return undefined;
  const blocked = delegationAccountBlock(account, auth, serverEdition);
  return { engine: account.engine, name: account.name, info: state(id), ...(blocked ? { blocked: blocked.text, ...(blocked.i18n ? { blockedI18n: blocked.i18n } : {}) } : {}),
    ...(account.creditUse ? { creditUse: true } : {}) };
}

export function policyAccounts(deps: StartAccountDeps): Pick<PolicyReadiness, 'accounts' | 'candidates'> {
  const cache = new Map<string, AccountReadiness | undefined>();
  const accounts = (id: string) => {
    if (!cache.has(id)) cache.set(id, deps.accountReadiness(id));
    return cache.get(id);
  };
  return {
    accounts,
    candidates: (engine, preferredAccount) => {
      const list: NamedStartCandidate[] = startCandidates(engine, preferredAccount, { ...deps, accountReadiness: accounts });
      list[0].name = deps.engineLoginName(engine);
      return list;
    },
  };
}

export function scheduledSessionCreator(deps: SessionCreateDeps): ReturnType<typeof createSessionCreator> {
  // Preserve pinned account credit settings and disable access only for this request.
  return createSessionCreator(deps, false);
}

export function scheduleOriginOf(fromSchedule: (sessionId: string, turnId: string) => boolean): (sentFrom?: SentFrom) => boolean {
  return sentFrom => {
    const root = sentFrom?.via === 'ai' ? sentFrom.root : sentFrom;
    return (root?.via === 'local' && root.scheduled === true) || (sentFrom?.via === 'ai' && fromSchedule(sentFrom.sessionId, sentFrom.turnId));
  };
}
