import { ENGINE_IDS, ENGINE_LABELS, type EngineAccount, type EngineId, type EngineInfo, type EngineLoginSetting, type EngineModel } from '../shared/contracts';
import { isRetiredEngine } from '../logic/engines';
import { LOCAL_MODELS_PUBLIC, type EngineEnabled } from '../shared/engine-release-data';
import type { AiModelsSource, AiTargetsAccountInput, AiTargetsEngineInput } from './ai-targets';
import { DEFAULT_ACCOUNT, type PolicyReadiness } from './role-policy-resolve';

/** Only service dependencies needed to build ai_targets engine candidates. */
export interface AiTargetEnginesDeps {
  /** Fresh engine status for each collection. */
  views: Record<EngineId, EngineInfo>;
  /** Engine enablement map computed once by the caller. */
  enabled: EngineEnabled;
  context: PolicyReadiness;
  defaultName: string;
  limitedTargets: boolean;
  engineLogins: Partial<Record<EngineId, EngineLoginSetting>> | undefined;
  readsLimits: (engine: EngineId) => boolean;
  loginName: (engine: EngineId) => string | undefined;
  /** Actual additional account authentication type for API key and Bedrock detection. */
  authKind: (accountId: string) => string | undefined;
  policyOf: (context: PolicyReadiness, engine: EngineId, accountId: string | undefined, models: readonly EngineModel[], fallbackModel: string | undefined) => { allowed: boolean; ready: boolean; readyReason?: string };
  modelAllowOf: (engine: EngineId, accountId: string | undefined, models: readonly EngineModel[]) => AiTargetsAccountInput['modelAllow'];
  modelsSourceOf: (engine: EngineId) => { modelsSource: AiModelsSource; savedAccounts?: string[] };
}

/** Enabled, non-retired ai_targets engines in ENGINE_IDS order. */
export function targetEngineIds(enabled: EngineEnabled): EngineId[] {
  return ENGINE_IDS.filter(id => !isRetiredEngine(id) && enabled[id]);
}

/** Mention automatic account selection in delegation tools only if an enabled, non-retired engine has additional accounts. */
export function hasDelegableExtraAccount(enabled: EngineEnabled, accounts: readonly Pick<EngineAccount, 'engine'>[]): boolean {
  const engines = new Set(targetEngineIds(enabled));
  return accounts.some(account => engines.has(account.engine));
}

/** Target engines listing this model ID on the engine or an account, in ENGINE_IDS order. Read the same fields as aiTargetEngines. */
export function enginesWithModel(views: Record<EngineId, EngineInfo>, enabled: EngineEnabled, model: string): EngineId[] {
  return targetEngineIds(enabled).filter(id => (views[id].models ?? []).some(item => item.id === model)
    || (views[id].accounts ?? []).some(account => (account.models ?? []).some(item => item.id === model)));
}

/** Build one ai_targets input per enabled engine. */
export function aiTargetEngines(deps: AiTargetEnginesDeps): AiTargetsEngineInput[] {
  const { views, context, defaultName, limitedTargets } = deps;
  return targetEngineIds(deps.enabled).map((id): AiTargetsEngineInput => {
    const view = views[id];
    const metered = view.account?.kind === 'api-key' || view.account?.kind === 'bedrock';
    const limitsOn = deps.readsLimits(id);
    const models = view.models ?? [];
    // Mark removed engine logins as removed and unavailable. Skip quota refresh.
    const removed = deps.engineLogins?.[id]?.removed === true;
    const defaultPolicy = deps.policyOf(context, id, undefined, models, view.defaultModel);
    const defaultAccount: AiTargetsAccountInput = { id: DEFAULT_ACCOUNT, name: deps.loginName(id) ?? defaultName, kind: 'default', state: removed ? 'removed' : view.state, available: removed ? false : view.available,
      ...(view.account?.plan ? { plan: view.account.plan } : {}), limits: view.limits, limitsApplicable: limitsOn && !metered && !removed,
      ...(view.limitResetsAt ? { limitResetsAt: view.limitResetsAt } : {}),
      ...(deps.engineLogins?.[id]?.creditUse ? { creditUse: true } : {}),
      policy: removed ? { ...defaultPolicy, ready: false, readyReason: 'engine-login-removed' } : defaultPolicy,
      ...(limitedTargets ? { modelAllow: deps.modelAllowOf(id, undefined, models) } : {}) };
    const extra = (view.accounts ?? []).filter(account => LOCAL_MODELS_PUBLIC || account.provider?.kind !== 'local').map((account): AiTargetsAccountInput => ({ id: account.id, name: account.name, kind: account.provider ? 'provider' : 'extra',
      state: account.state, available: account.available, ...(account.authBusy ? { authBusy: true } : {}), ...(account.hasKey !== undefined ? { hasKey: account.hasKey } : {}),
      ...(account.plan ? { plan: account.plan } : {}), ...(account.models?.length ? { models: account.models } : {}), limits: account.limits,
      // Check actual authentication (API key or Bedrock) as for the default account.
      limitsApplicable: limitsOn && !account.provider && !account.providerInvalid
        && deps.authKind(account.id) !== 'api-key' && deps.authKind(account.id) !== 'bedrock',
      ...(account.limitResetsAt ? { limitResetsAt: account.limitResetsAt } : {}),
      ...(account.creditUse ? { creditUse: true } : {}),
      policy: deps.policyOf(context, id, account.id, account.models?.length ? account.models : models, view.defaultModel),
      ...(limitedTargets ? { modelAllow: deps.modelAllowOf(id, account.id, account.models?.length ? account.models : models) } : {}) }));
    return { id, label: ENGINE_LABELS[id], state: view.state, available: view.available, ...(view.checkedAt ? { checkedAt: view.checkedAt } : {}),
      ...(view.defaultModel ? { defaultModel: view.defaultModel } : {}), ...(view.capabilities ? { capabilities: view.capabilities } : {}),
      models, accounts: [defaultAccount, ...extra],
      // Match engineViews by using fallbackModels only without reported or saved models. Mark saved lists as saved.
      ...deps.modelsSourceOf(id) };
  });
}
