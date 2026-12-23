import { ENGINE_LABELS, type DelegateTargetInput, type EngineId, type EngineInfo, type Project, type Session } from '../shared/contracts';
import { SCREEN_ENGINES, ROLE_IDS, type RoleId, type RoleTarget, type ResolvedPolicy, type PolicyLayer, type TargetMatcher, type WorkerModeId } from '../shared/role-policy';
import { roleDefaultMode } from '../logic/role-policy-core';
import { isPublicEngine } from '../logic/engines';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import type { EngineEnabled } from '../shared/engine-release-data';
import { ENGINE_SWITCH_REFUSALS } from '../shared/engine-switch';
import { engineHiddenRefusal } from './engine-switch';
import type { CodingEngine } from './engine-contract';
import { wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { DELEGATION_TEXT } from './delegation/texts';
import { insideKey, withinKey } from './path-compare';
import { engineListedModel, listedModel } from '../logic/listed-model';
import { pickStartVariants, accountLimit, type StartCandidate } from '../logic/start-pick';
import { decisionAccountSwitch, decisionEngineOrder, decisionLimit, decisionRoleLimit, roleSingle } from './process-decision-state';
import { pickStartEngine } from '../logic/start-engine-pick';
import type { RecoveryStep } from '../shared/recovery-types';
import { windowAppliesToModel } from '../logic/limit-scope';
import type { StartChoice, StartChoiceAccount } from '../shared/start-choice';

export { engineListedModel, listedModel, roleDefaultMode };
import { withTestLimits } from './test-limits';
import './start-account'; // Register startup decisions even when loading only role policy.
import { localExpiryText } from './expiry';

// Cache only paths. Rebuild after project replacement or relocation and always read policy from the current object.
const projectKeys = new WeakMap<Project, { path: string; key: string | null }>();

function projectKey(project: Project): string | null {
  const cached = projectKeys.get(project);
  if (cached?.path === project.path) return cached.key;
  const key = insideKey(project.path);
  projectKeys.set(project, { path: project.path, key });
  return key;
}

/**
 * For sessions without projectId, use the deepest registered project containing the working folder, including exact matches.
 * Use this only for delegation policy. Preserve membership labels and grouping. Scan only the list without reading files.
 */
function containingProject(path: string | undefined, projects: ReadonlyMap<string, Project>): Project | undefined {
  if (!path) return undefined;
  const candidate = insideKey(path);
  if (candidate === null) return undefined;
  let best: Project | undefined;
  let depth = -1;
  for (const project of projects.values()) {
    if (!project.path) continue;
    const key = projectKey(project);
    // The longest enclosing key is deepest. Keep the first on ties.
    if (key === null || key.length <= depth || !withinKey(key, candidate, true)) continue;
    best = project;
    depth = key.length;
  }
  return best;
}

/** For assigned sessions use only their project (none if deleted), otherwise the deepest enclosing project. Policy resolution, read error checks, versioning and UI share this layer. */
export function policyProject(session: Pick<Session, 'projectId' | 'projectPath'>, projects: ReadonlyMap<string, Project>): Project | undefined {
  return session.projectId ? projects.get(session.projectId) : containingProject(session.projectPath, projects);
}

/** New sessions use app defaults. Subsessions and AI-created sessions first consult the calling session's project and session layers. */
export function startFallbackOrder(recovery: { startFallback?: boolean; order?: readonly RecoveryStep[] } | undefined,
  parent: Session | undefined, projects: ReadonlyMap<string, Project>): readonly RecoveryStep[] | undefined {
  if (!recovery?.order?.length) return undefined;
  const enabled = parent?.rolePolicy?.rules.startFallback
    ?? (parent && policyProject(parent, projects)?.rolePolicy?.rules.startFallback)
    ?? recovery.startFallback;
  return enabled ? recovery.order : undefined;
}

/** Skip only confirmed bad states. Treat checking and unknown as usable. Use formal wording on cards. */
const STATE_REASONS: Partial<Record<EngineInfo['state'], TargetReason>> = {
  missing: { code: 'missing' },
  'unsupported-version': { code: 'unsupportedVersion' },
  'login-required': { code: 'loginDefault' },
  'usage-limit': { code: 'usageDefault' },
};

/**
 * Structured reason a target is unavailable, with type and arguments (name is the account name, blocked is a prebuilt reason passed verbatim).
 * Use reasonText in the session instruction language for engines and reasonWire in the viewer's language for cards. Preserve Korean reason for compatibility with old records.
 */
export type TargetReason =
  | { code: 'noWorker' | 'accountMissing' | 'installing' | 'missing' | 'unsupportedVersion' | 'loginDefault' | 'usageDefault' | 'modelMissingDefault' | 'notAllowed' }
  | { code: 'accountBlocked'; name: string; blocked: string; blockedI18n?: WireText; wholeI18n?: WireText }
  | { code: 'loginAccount' | 'usageAccount' | 'modelMissingAccount'; name: string }
  | { code: 'speedMissing'; speed: string; name?: string };

/** Engine reason in the session instruction language. Keep formal Korean card wording for ko. */
export function reasonText(reason: TargetReason, language: InstructionLanguage): string {
  const table = engineText(SERVICE_ENGINE_TEXT.policyReasons, language);
  switch (reason.code) {
    case 'accountBlocked': return table.accountBlocked(reason.name, reason.blocked);
    case 'loginAccount': return table.loginAccount(reason.name);
    case 'usageAccount': return table.usageAccount(reason.name);
    case 'modelMissingAccount': return table.modelMissingAccount(reason.name);
    case 'speedMissing': return table.speedMissing(reason.speed);
    default: return table[reason.code];
  }
}

/** Wire message for skipped entries on the delegation card, localized for the viewer. */
export function reasonWire(reason: TargetReason): WireText {
  switch (reason.code) {
    case 'noWorker': return wire('wireWork.policy.reason.noWorker');
    case 'accountMissing': return wire('wireWork.policy.reason.accountMissing');
    case 'accountBlocked': return reason.wholeI18n ?? wire('wireWork.policy.reason.accountBlocked', { name: reason.name, blocked: reason.blocked, ...{ blockedEn: reason.blockedI18n ? wireLocal(reason.blockedI18n, reason.blocked, 'en') : reason.blocked } });
    case 'installing': return wire('wireWork.policy.reason.installing');
    case 'missing': return wire('wireWork.policy.reason.missing');
    case 'unsupportedVersion': return wire('wireWork.policy.reason.unsupportedVersion');
    case 'loginDefault': return wire('wireWork.policy.reason.loginDefault');
    case 'usageDefault': return wire('wireWork.policy.reason.usageDefault');
    case 'loginAccount': return wire('wireWork.policy.reason.loginAccount', { name: reason.name });
    case 'usageAccount': return wire('wireWork.policy.reason.usageAccount', { name: reason.name });
    case 'modelMissingDefault': return wire('wireWork.policy.reason.modelMissingDefault');
    case 'modelMissingAccount': return wire('wireWork.policy.reason.modelMissingAccount', { name: reason.name });
    case 'speedMissing': return wire('wireWork.policy.reason.speedMissing', { speed: reason.speed });
    case 'notAllowed': return wire('wireWork.policy.reason.notAllowed');
  }
}

/** Original Korean reason field. Preserve verbatim for legacy records and compatibility. */
const KO_REASONS = {
  noWorker: '이 엔진은 이 위임 작업을 하지 못합니다.', accountMissing: '그 계정이 없습니다.', installing: '엔진을 설치하거나 업데이트하는 중입니다.',
  missing: '엔진이 설치되어 있지 않습니다.', unsupportedVersion: '지원하지 않는 엔진 버전입니다.', loginDefault: '기본 계정에 로그인이 필요합니다.',
  usageDefault: '기본 계정이 사용 한도에 걸렸습니다.', modelMissingDefault: '기본 계정의 모델 목록에 없는 모델입니다.', notAllowed: '이 대화의 허용 대상에 없는 대상입니다.',
} as const;
function reasonKo(reason: TargetReason): string {
  switch (reason.code) {
    case 'accountBlocked': return `${reason.name} 계정을 지금 쓸 수 없습니다. ${reason.blocked}`;
    case 'loginAccount': return `${reason.name} 계정에 로그인이 필요합니다.`;
    case 'usageAccount': return `${reason.name} 계정이 사용 한도에 걸렸습니다.`;
    case 'modelMissingAccount': return `${reason.name} 계정의 모델 목록에 없는 모델입니다.`;
    case 'speedMissing': return /* i18n-keep: original Korean reason field (UI uses code and English table) */ `이 계정의 모델이 '${reason.speed}' 속도를 알리지 않았습니다.`;
    default: return KO_REASONS[reason.code];
  }
}

/** Zero-based role target index. Limit failover skips previously used positions. */
export interface PolicyTarget extends RoleTarget { policySource: PolicyLayer; fallback?: string; fallbackI18n?: WireText; startChoice?: StartChoice; index: number }
/** Additional account readiness inputs. blocked covers confirmed blockers (deletion, logout, damaged connection settings, key setup failure or uncertain Codex cleanup). Only info carries unknown status. */
export interface AccountReadiness { engine: EngineId; name: string; info: EngineInfo; blocked?: string; blockedI18n?: WireText;
  /** Account with credit use enabled after reaching limits. */
  creditUse?: boolean }
export interface PolicyReadiness {
  screenAccountBlocked?: (accountId: string, model: string) => boolean;
  engineEnabled?: EngineEnabled;
  engines: Record<EngineId, CodingEngine>;
  info: Record<EngineId, EngineInfo>;
  installing: (engine: EngineId) => boolean;
  /** Look up decision inputs by additional account ID. Return undefined for missing or deleted accounts. */
  accounts?: (id: string) => AccountReadiness | undefined;
  /** Main session engine and additional account. Same-engine targets without an account default to this one. */
  main?: { engine: EngineId; account?: string };
  /** Delegation accounts by engine from policy.rules.delegationAccounts frozen at turn start. Consult only this map without recomputing policy. */
  delegationAccounts?: Partial<Record<EngineId, string | null>>;
  /** Provide each active delegation's engine and account, using the default if absent. */
  forEachRunning?: (add: (engine: EngineId, accountId: string | undefined) => void) => void;
  /** Refusal message if the engine login was removed from Lair, otherwise absent. Policy 'default' still means engine login. */
  engineLoginBlocked?: (engine: EngineId) => { text: string; i18n: WireText } | undefined;
  /** Does the engine's default account (engine login) allow credits after limits? Defaults to off. */
  defaultCreditUse?: (engine: EngineId) => boolean;
  /** Automatic failover never uses credits beyond limits, even on enabled accounts. */
  noCredits?: boolean;
  startFallbackOrder?: readonly RecoveryStep[];
  candidates?: (engine: EngineId, preferredAccount: string | undefined) => StartCandidate[];
}

/** Explicit engine default account marker. Use the default even when the main session uses an additional account. */
export const DEFAULT_ACCOUNT = 'default';

/**
 * Resolve the additional account ID from the row first, then the engine's designated delegation account. A default marker selects no ID, an ID selects itself and null or absence falls through
 * to the main account for the same engine, then to no ID (engine default).
 */
export function targetAccountId(target: RoleTarget, main?: { engine: EngineId; account?: string }, delegation?: Partial<Record<EngineId, string | null>>): string | undefined {
  if (target.account === DEFAULT_ACCOUNT) return undefined;
  if (target.account !== undefined) return target.account;
  const representative = delegation?.[target.engine];
  if (representative === DEFAULT_ACCOUNT) return undefined;
  if (representative) return representative;
  return main && main.engine === target.engine ? main.account : undefined;
}

/** Use formal UI wording because reasons appear verbatim on the delegation card's skipped-priority line. Check only the account's reported list (default account if omitted), ignoring UI fallback lists. */
interface TargetReadiness {
  target?: RoleTarget;
  reason?: string;
  reasonCode?: TargetReason;
  modelsKnown: boolean;
  startChoice?: StartChoice;
  resetAt?: string;
  allAccountsLimited?: true;
}

export function targetReadiness(target: RoleTarget, mode: WorkerModeId | 'screen', context: PolicyReadiness): TargetReadiness {
  return checkTarget(target, mode, context, true);
}

function checkTarget(target: RoleTarget, mode: WorkerModeId | 'screen', context: PolicyReadiness, checkLimits: boolean): TargetReadiness {
  const engine = context.engines[target.engine];
  const accountId = targetAccountId(target, context.main, context.delegationAccounts);
  const account = accountId ? context.accounts?.(accountId) : undefined;
  const info = account?.info ?? context.info[target.engine];
  const modelsKnown = Boolean(info.models?.length);
  const refuse = (code: TargetReason) => ({ reason: reasonKo(code), reasonCode: code, modelsKnown });
  if (context.engineEnabled?.[target.engine] === false) return refuse({ code: 'noWorker' });
  if (mode === 'screen' ? !SCREEN_ENGINES.includes(target.engine)
    || (accountId && context.screenAccountBlocked?.(accountId, target.model))
    : !engine.runWorker || !engine.capabilities.workerModes?.includes(mode)) return refuse({ code: 'noWorker' });
  if (accountId) {
    // Never silently fall back to the default account. An unavailable account disqualifies the target. Follow existing second-choice and refusal rules.
    if (!account || account.engine !== target.engine) return refuse({ code: 'accountMissing' });
    if (account.blocked) return refuse({ code: 'accountBlocked', name: account.name, blocked: account.blocked, ...(account.blockedI18n ? { blockedI18n: account.blockedI18n } : {}) });
  }
  // A removed engine login makes the target unavailable. Never silently substitute another account.
  const removed = accountId ? undefined : context.engineLoginBlocked?.(target.engine);
  if (removed) return refuse({ code: 'accountBlocked', name: `${ENGINE_LABELS[target.engine]} 엔진 로그인`, blocked: removed.text, wholeI18n: removed.i18n });
  if (context.installing(target.engine)) return refuse({ code: 'installing' });
  const limited = checkLimits && decisionLimit(target.engine, accountId, info, context.noCredits ? 'blocksNoCredits' : 'blocksPicked',
    !context.noCredits && (accountId ? account!.creditUse === true : context.defaultCreditUse?.(target.engine) === true));
  const blocked = accountStateReason(info, accountId ? account!.name : undefined, limited);
  if (blocked) return refuse(blocked);
  const model = engineListedModel(target.engine, info.models, target.model);
  if (modelsKnown && !model) return refuse(accountId ? { code: 'modelMissingAccount', name: account!.name } : { code: 'modelMissingDefault' });
  // Require speed in the account's own model list. Skip the candidate even for unknown lists, preserving saved settings, since dropping speed could delegate at another speed.
  if (target.speed && !model?.speeds?.some(item => item.id === target.speed)) return refuse({ code: 'speedMissing', speed: target.speed, ...(accountId ? { name: account!.name } : {}) });
  const selected = { ...target };
  // Pass the resolved account unchanged. Mark default explicitly so targetAccountId cannot inherit the main account again just before launch.
  selected.account = accountId ?? DEFAULT_ACCOUNT;
  // Pass only effort values reported by the model. Omit effort for unknown lists.
  if (selected.effort && !model?.efforts?.some(item => item.value === selected.effort)) delete selected.effort;
  return { target: selected, modelsKnown };
}

/** Confirmed bad account state (default if unnamed). limited uses the caller's check, blocksPicked for manual choices or blocksNoCredits for automatic choices without credits. Block checking Codex accounts with credits off. Allow other checking or unknown states unless blocked by that check. */
function accountStateReason(info: EngineInfo, name: string | undefined, limited: boolean): TargetReason | undefined {
  if (limited) return name === undefined ? STATE_REASONS['usage-limit'] : { code: 'usageAccount', name };
  if (info.state === 'login-required') return name === undefined ? STATE_REASONS['login-required'] : { code: 'loginAccount', name };
  if (info.state === 'missing') return STATE_REASONS.missing;
  if (info.state === 'unsupported-version') return STATE_REASONS['unsupported-version'];
  return undefined;
}

type RunningOf = (target: RoleTarget) => number;

function assignmentContext(context: PolicyReadiness): PolicyReadiness & { running: RunningOf } {
  const accounts = new Map<string, AccountReadiness | undefined>();
  const candidates = new Map<EngineId, StartCandidate[]>();
  // Count once only when comparing equivalent accounts. Recount for reselection immediately before acceptance.
  let running: Map<EngineId, Map<string | undefined, number>> | undefined;
  return {
    ...context,
    accounts: context.accounts && (id => {
      if (!accounts.has(id)) accounts.set(id, context.accounts?.(id));
      return accounts.get(id);
    }),
    candidates: context.candidates && ((engine, preferredAccount) => {
      let list = candidates.get(engine);
      if (!list) {
        list = context.candidates!(engine, preferredAccount);
        candidates.set(engine, list);
      }
      return list;
    }),
    running: target => {
      if (!running) {
        const totals = new Map<EngineId, Map<string | undefined, number>>();
        context.forEachRunning?.((engine, account) => {
          let counts = totals.get(engine);
          if (!counts) {
            counts = new Map();
            totals.set(engine, counts);
          }
          counts.set(account, (counts.get(account) ?? 0) + 1);
        });
        running = totals;
      }
      return running.get(target.engine)?.get(target.account === DEFAULT_ACCOUNT ? undefined : target.account) ?? 0;
    },
  };
}

export type NamedStartCandidate = StartCandidate & Pick<StartChoiceAccount, 'name'>;

function autoAccountReadiness(target: RoleTarget, mode: WorkerModeId | 'screen', context: PolicyReadiness, policy: ResolvedPolicy,
  preferred: TargetReadiness, requested: Pick<RoleTarget, 'effort' | 'speed'> = target): TargetReadiness {
  const { engine } = target;
  if (!context.candidates || target.account !== undefined || context.delegationAccounts?.[engine] != null) return preferred;
  const code = preferred.reasonCode?.code;
  const noModel = code === 'modelMissingDefault' || code === 'modelMissingAccount';
  const usage = code === 'usageDefault' || code === 'usageAccount';
  if (!preferred.target && !noModel && !usage && code !== 'speedMissing') return preferred;

  const preferredAccount = targetAccountId(target, context.main);
  // Development-only simulated limits (LAIR_NEXT_TEST_LIMITS) match startup candidates. Reuse the same object when disabled.
  const info = withTestLimits(engine, (preferredAccount ? context.accounts?.(preferredAccount)?.info : undefined) ?? context.info[engine]);
  const preferredModel = engineListedModel(engine, info.models, target.model);
  const optionsMissing = code === 'speedMissing'
    || !!(requested.effort && preferred.target && preferred.target.effort !== requested.effort)
    || !!(requested.speed && !preferredModel?.speeds?.some(item => item.id === requested.speed));
  // labelI18n lets Claude's default model (Fable) match model-specific windows such as the weekly Fable limit.
  const model = { id: target.model, label: preferredModel?.label, ...(preferredModel?.labelI18n ? { labelI18n: preferredModel.labelI18n } : {}) };
  const now = Date.now();
  // Codex readiness checks with credits off can produce a limit refusal while other accounts remain usable. Check those too. Otherwise retain the original decision when currently unlimited.
  const limit = usage ? decisionRoleLimit(engine, preferredAccount, info, now) : 0;
  if (usage && !optionsMissing && !(limit & 1)) return preferred;
  // The picker decides whether the cached windows are still live and whether credits cover them.
  if (!noModel && !optionsMissing && !usage
    && !info.limits?.windows.some(window => window.usedPercent >= 100 && windowAppliesToModel(window, model))) return preferred;

  const checkSingleLimit = !!context.startFallbackOrder?.length;
  const blockSwitch = usage ? !!(limit & 4) : !decisionAccountSwitch;
  // Even ready accounts may have full model-specific windows. If switching is unavailable, evaluate the preferred account including credit eligibility.
  const preferredOnly = blockSwitch && !usage && !noModel && !optionsMissing;
  // With startup failover, other accounts are needed only to determine whether all are blocked.
  if (usage && blockSwitch && !checkSingleLimit) {
    return { ...preferred, resetAt: info.limitResetsAt };
  }
  const candidates = context.candidates(engine, preferredAccount);
  if (roleSingle(candidates.length, checkSingleLimit, preferredOnly) === -5) {
    // Include the reset time even for a single account so the limit refusal can report the earliest reset.
    const resetAt = (limit & 2) ? info.limitResetsAt : undefined;
    return resetAt ? { ...preferred, resetAt } : preferred;
  }
  const fixed = (account?: string): RoleTarget => ({
    ...target, ...requested, ...(account === preferredAccount ? { effort: target.effort } : {}), account: account ?? DEFAULT_ACCOUNT,
  });
  const eligible = (checked: TargetReadiness) => checked.target
    && (!requested.effort || checked.target.effort === requested.effort) && targetAllowed(policy, checked.target);
  const checked = candidates.map(candidate => {
    const target = fixed(candidate.account);
    const ready = targetReadiness(target, mode, context);
    const unusable = !!candidate.unusable || !eligible(ready);
    const usageRefusal = !candidate.unusable && !ready.target
      && (ready.reasonCode?.code === 'usageDefault' || ready.reasonCode?.code === 'usageAccount');
    const limitedNow = usageRefusal && decisionLimit(engine, candidate.account, candidate.info, 'limitedNow', false, now);
    const eligibleWithoutLimits = usageRefusal && (limitedNow || checkSingleLimit)
      && !!eligible(checkTarget(target, mode, context, false));
    const limitOnly = limitedNow && eligibleWithoutLimits;
    // pickStartAccount resolves model aliases per account via engineListedModel. Avoid repeating that lookup here.
    return { ready, limitOnly, eligibleWithoutLimits, rated: { ...candidate, preferred: candidate.account === preferredAccount && !unusable, unusable } };
  });
  const rated = checked.map(item => item.rated);
  const pickInput = { engine, model, candidates: rated, creditsAllowed: !context.noCredits, now, checkSingleLimit };
  const excluded = rated.find(candidate => candidate.account === preferredAccount && candidate.unusable);
  // An excluded preferred account serves only to explain the switch.
  const explain = excluded && !noModel && !optionsMissing && !usage;
  const variants: Parameters<typeof pickStartVariants>[0] = [{
    input: preferredOnly && !excluded
      ? { ...pickInput, candidates: rated.filter(candidate => candidate.preferred), checkSingleLimit: true }
      : pickInput,
  }];
  if (explain) variants.push({ input: { ...pickInput, creditsAllowed: false, candidates: rated.map(candidate => ({
    ...candidate, preferred: candidate === excluded, unusable: candidate !== excluded,
  })) } });
  const explanationIndex = explain ? 1 : -1;
  const estimateIndex = variants.length;
  // Compute the reset time for the blocking notice and evidence for overall limits in the same call.
  const estimate = checked.some(item => item.limitOnly);
  if (estimate) variants.push({ input: { ...pickInput, candidates: checked.map(item => ({
    ...item.rated, unusable: item.rated.unusable && !item.limitOnly,
  })) } });
  if (checkSingleLimit && !optionsMissing && !noModel) variants.push({ available: true,
    input: { ...pickInput, candidates: checked.flatMap(({ rated, eligibleWithoutLimits }) => {
      if (rated.unusable && !eligibleWithoutLimits) return [];
      return [{ ...rated, unusable: false, preferred: rated.account === preferredAccount }];
    }) } });
  const results = pickStartVariants(variants);
  const preferredLimit = results[explanationIndex]?.blockedBy;
  if (explain && !preferredLimit) return preferred;
  const picked = results[0]!;
  if (!picked.blocked && !excluded && picked.account === preferredAccount) return preferred;
  const selected = checked.find(item => item.rated.account === picked.account && !item.rated.unusable && !item.rated.metered)?.ready;
  const reason = picked.switched?.reason ?? preferredLimit?.reason ?? (noModel || optionsMissing ? 'no-model' : 'limit');
  if (selected && !picked.blocked && blockSwitch && (usage || reason !== 'no-model')) return preferred;
  if (picked.blocked || !selected) {
    const resetAt = (estimate ? results[estimateIndex] : picked)?.resetAt;
    const proof = results[estimateIndex + Number(estimate)];
    const limitEvidence = proof?.blocked ? { allAccountsLimited: true as const } : {};
    // If the account matching explicit effort and speed is limited, refuse on that limit. Never drop effort to route to the preferred account.
    const limitedMatch = optionsMissing && preferred.target
      ? checked.find(item => !item.rated.metered && (item.limitOnly || (picked.blocked && !item.rated.unusable)))?.rated : undefined;
    if (!limitedMatch && (!preferred.target || optionsMissing || (excluded && !targetAllowed(policy, preferred.target)))) return { ...preferred, resetAt, ...limitEvidence };
    const refusedAccount = limitedMatch ? limitedMatch.account : preferredAccount;
    const reasonCode: TargetReason = refusedAccount === undefined ? { code: 'usageDefault' }
      : { code: 'usageAccount', name: context.accounts?.(refusedAccount)?.name ?? refusedAccount };
    return { reason: reasonKo(reasonCode), reasonCode, modelsKnown: preferred.modelsKnown, resetAt, ...limitEvidence };
  }
  const accountLabel = (id: string | undefined): StartChoiceAccount => {
    const candidate: NamedStartCandidate | undefined = candidates.find(item => item.account === id);
    const name = id === undefined ? candidate?.name : context.accounts?.(id)?.name;
    return { ...(id === undefined ? {} : { id }), ...(name ? { name } : {}) };
  };
  const scope = picked.switched?.scope ?? preferredLimit?.scope;
  return { ...selected, startChoice: { engine, fromAccount: accountLabel(preferredAccount), toAccount: accountLabel(picked.account), reason, ...(scope ? { scope } : {}), ...(picked.switched?.credit || picked.credit ? { credit: true as const } : {}) } };
}

const RESET_TEXT = {
  ko: (time: string) => /* i18n-keep: AI delegation refusal result */ ` 가장 이른 한도 해제 시각은 ${time}입니다.`,
  en: (time: string) => ` The earliest usage limit reset is ${time}.`,
};

function readinessReason(checked: TargetReadiness, language: InstructionLanguage): string {
  const reason = checked.reasonCode ? reasonText(checked.reasonCode, language) : checked.reason ?? '';
  // Use local time and zone instead of raw ISO because the AI relays this text verbatim.
  return checked.resetAt ? reason + engineText(RESET_TEXT, language)(localExpiryText(checked.resetAt) ?? checked.resetAt) : reason;
}

/** Rows differing only by account must also match effort and speed. */
function roleTargetKey(target: RoleTarget): string {
  return JSON.stringify([target.engine, target.model, target.effort ?? '', target.speed ?? '']);
}

function checkRoleSlots(policy: ResolvedPolicy, role: RoleId, mode: WorkerModeId | 'screen', context: PolicyReadiness) {
  // Even for role rows skipped before launch due to limits, avoid automatic switching to later rows differing only by account.
  let limited: Map<string, { ready: TargetReadiness; account: string }> | undefined;
  return policy.roles[role].targets.map((slot, index) => {
    const preferred = targetReadiness(slot.target, mode, context);
    const ready = autoAccountReadiness(slot.target, mode, context, policy, preferred);
    if (ready.target && !targetAllowed(policy, ready.target)) return { slot, index, reason: reasonKo({ code: 'notAllowed' }), reasonCode: { code: 'notAllowed' } as TargetReason, modelsKnown: ready.modelsKnown, target: undefined, startChoice: undefined, allAccountsLimited: undefined };
    const { engine, model } = slot.target;
    if (context.candidates && !decisionAccountSwitch) {
      const key = roleTargetKey(slot.target);
      const earlier = limited?.get(key);
      if (earlier && ready.target && accountKey(ready.target) !== earlier.account) {
        return { slot, index, ...earlier.ready, allAccountsLimited: undefined };
      }
      if (ready.reasonCode?.code === 'usageDefault' || ready.reasonCode?.code === 'usageAccount') {
        const id = targetAccountId(slot.target, context.main, context.delegationAccounts);
        const info = id ? context.accounts?.(id)?.info : context.info[engine];
        if (info && accountLimit(engine, { account: id, info, preferred: true, creditUse: false, metered: false }, model, Date.now())) {
          (limited ??= new Map()).set(key, { ready, account: id ?? DEFAULT_ACCOUNT });
        }
      }
    }
    return { slot, index, ...ready };
  });
}

/**
 * Pick the first usable target. Among equivalent engine, model and effort entries differing only by account, prefer the fewest active delegations, then list order.
 * skip contains positions already tried during limit failover. fallback carries a one-line reason for skipping the earlier target.
 * assigned holds accountKeys already allocated for this delegation. Prefer unassigned accounts, then lower active counts. If all are assigned, compare active counts alone.
 */
export function selectRoleTarget(policy: ResolvedPolicy, role: RoleId, mode: WorkerModeId | 'screen', context: PolicyReadiness & { limitFrom?: RoleTarget }, language: InstructionLanguage, skip?: ReadonlySet<number>, assigned?: ReadonlySet<string>): { selected?: PolicyTarget; error?: string } {
  const assignment = assignmentContext(context);
  const checks = checkRoleSlots(policy, role, mode, assignment);
  const from = context.limitFrom;
  if (!from || decisionAccountSwitch) {
    return selectCheckedRoleTarget(checks, assignment.running, language, skip, assigned);
  }
  // Exclude rows differing only by account together for this limit failure alone. Keep unused rows for later failovers.
  const key = roleTargetKey(from);
  const eligible = checks.filter(({ slot, target }) => !target || roleTargetKey(slot.target) !== key || accountKey(target) === accountKey(from));
  return selectCheckedRoleTarget(eligible, assignment.running, language, skip, assigned);
}

function selectCheckedRoleTarget(checks: ReturnType<typeof checkRoleSlots>, runningOf: RunningOf, language: InstructionLanguage,
  skip?: ReadonlySet<number>, assigned?: ReadonlySet<string>): { selected?: PolicyTarget; error?: string } {
  if (!checks.length) return { error: engineText(SERVICE_ENGINE_TEXT.policyNoTargets, language) };
  // List order determines priority. Balance active delegations only among entries matching the first usable engine, model and effort and differing only by account.
  // This allows parallel runs of one model across accounts. Use another model only if the earlier target is unavailable.
  // Group accounts only for versioned model IDs containing numbers such as claude-sonnet-5-5, gpt-6-astra and grok-4.7. 'default' is account-specific,
  // and Claude aliases such as opus, sonnet and haiku may resolve differently by environment or provider (ACCOUNT_STRIP in claude-engine.ts), so never group them across accounts.
  const first = checks.find(check => check.target && !skip?.has(check.index))?.target;
  const pinned = (model: string) => model !== 'default' && /\d/.test(model);
  const sameModel = (target: RoleTarget) => Boolean(first) && (target === first || (pinned(target.model)
    && target.engine === first!.engine && target.model === first!.model && (target.effort ?? '') === (first!.effort ?? '') && (target.speed ?? '') === (first!.speed ?? '')));
  let best: (typeof checks)[number] | undefined;
  let bestRunning = Infinity;
  // 0 means unassigned, 1 already assigned. Count duplicate rows for the same account once.
  let bestTaken = 1;
  for (const check of checks) {
    if (!check.target || skip?.has(check.index) || !sameModel(check.target)) continue;
    const taken = assigned?.has(accountKey(check.target)) ? 1 : 0;
    if (taken > bestTaken) continue;
    if (!best?.target || taken < bestTaken) {
      best = check;
      bestTaken = taken;
      bestRunning = Infinity;
      continue;
    }
    if (best.target.account === check.target.account || bestRunning === 0) continue;
    if (bestRunning === Infinity) bestRunning = runningOf(best.target);
    const running = runningOf(check.target);
    if (running < bestRunning) { best = check; bestRunning = running; }
  }
  if (best?.target) {
    const lead = checks.find(check => !skip?.has(check.index));
    const reason = lead && lead !== best && !lead.target ? lead.reason : undefined;
    const reasonI18n = reason && lead?.reasonCode ? reasonWire(lead.reasonCode) : undefined;
    return { selected: { ...best.target, policySource: best.slot.source, index: best.index,
      ...(best.startChoice ? { startChoice: best.startChoice } : {}),
      ...(reason ? { fallback: reason.replace(/[\r\n]+/g, ' ').slice(0, 1900).replace(/[\uD800-\uDBFF]$/, ''), ...(reasonI18n ? { fallbackI18n: reasonI18n } : {}) } : {}) } };
  }
  const reasons = checks.map(check => engineText(SERVICE_ENGINE_TEXT.policyRank, language)(check.index + 1, skip?.has(check.index) ? engineText(SERVICE_ENGINE_TEXT.policyAlreadyTried, language) : readinessReason(check, language))).join(' ');
  return { error: engineText(SERVICE_ENGINE_TEXT.policyNoneUsable, language)(reasons) };
}

/** Assignment key from the resolved target's account field, defaulting to the engine's default account. */
export function accountKey(target: Pick<RoleTarget, 'account'>): string {
  return target.account ?? DEFAULT_ACCOUNT;
}

/**
 * Select one target per candidate. Start with the previously selected first and let selectRoleTarget prefer unassigned accounts for the rest.
 * Reuse first if only one account is available or selection fails. Never switch to another engine, model or effort.
 */
type SpreadTarget = RoleTarget & { index?: number };

export function spreadRoleTargets(policy: ResolvedPolicy, role: RoleId, mode: WorkerModeId | 'screen', context: PolicyReadiness, language: InstructionLanguage, first: SpreadTarget, count: number): SpreadTarget[] {
  if (count <= 1) return [first];
  const assignment = assignmentContext(context);
  return spreadCheckedRoleTargets(checkRoleSlots(policy, role, mode, assignment), assignment.running, language, first, count);
}

function spreadCheckedRoleTargets(checks: ReturnType<typeof checkRoleSlots>, runningOf: RunningOf,
  language: InstructionLanguage, first: SpreadTarget, count: number, skip?: ReadonlySet<number>): SpreadTarget[] {
  const picked: SpreadTarget[] = [first];
  const assigned = new Set<string>([accountKey(first)]);
  for (let index = 1; index < count; index += 1) {
    const next = selectCheckedRoleTarget(checks, runningOf, language, skip, assigned).selected;
    const same = next && next.engine === first.engine && next.model === first.model && (next.effort ?? '') === (first.effort ?? '') && (next.speed ?? '') === (first.speed ?? '');
    const target = same ? next : first;
    picked.push(target);
    assigned.add(accountKey(target));
  }
  return picked;
}

/** Default role for the mode. With a policy and no role or target, select from this role's list. */
export function modeDefaultRole(mode: WorkerModeId): RoleId {
  return mode === 'write' ? 'implement' : mode === 'check' ? 'verify' : mode === 'generate' ? 'chores' : 'research';
}

function startFallbackTarget(engine: EngineId, by: 'role' | 'mode-role' | 'auto', mode: WorkerModeId | 'screen',
  policy: ResolvedPolicy, context: PolicyReadiness, enabled: EngineEnabled | undefined, tried?: readonly EngineId[]): ResolvedTarget | undefined {
  if (!context.startFallbackOrder?.length || !context.candidates) return undefined;
  const now = Date.now();
  const inputs = [];
  const order = context.startFallbackOrder;
  // Prepend the attempted engine so its actual step is skipped as a duplicate.
  const prefix = tried ?? [];
  const engines = [...prefix, ...order.map(step => step.engine)];
  for (const index of decisionEngineOrder(engine, engines)) {
    if (index < prefix.length) continue;
    const step = order[index - prefix.length];
    if (enabled && !enabled[step.engine]) continue;
    const fixed = step.account ?? DEFAULT_ACCOUNT;
    const candidates = context.candidates!(step.engine, undefined).flatMap(candidate => {
      const account = candidate.account ?? DEFAULT_ACCOUNT;
      if (candidate.unusable || (step.account !== undefined && account !== fixed)) return [];
      const ready = targetReadiness({ ...step, account }, mode, context);
      if (!ready.target || !targetAllowed(policy, ready.target)) return [];
      return [{ ...candidate, preferred: account === fixed }];
    });
    inputs.push({ engine: step.engine, model: { id: step.model }, candidates, creditsAllowed: !context.noCredits, now });
  }
  const target = pickStartEngine(engine, inputs, tried);
  if (!target) return undefined;
  const login = target.account === undefined ? context.candidates(target.engine, undefined).find(candidate => candidate.account === undefined) as NamedStartCandidate | undefined : undefined;
  const name = target.account ? context.accounts?.(target.account)?.name : login?.name;
  const toAccount = { ...(target.account ? { id: target.account } : {}), ...(name ? { name } : {}) };
  return { ...target, account: target.account ?? DEFAULT_ACCOUNT, resolved: { by },
    startChoice: { engine, reason: 'limit', toEngine: target.engine, toModel: target.model, toAccount } };
}

const TARGET_KEYS = ['engine', 'model', 'effort', 'account', 'speed'] as const;
/** Validate targets for tools and direct requests. Reject empty objects, unknown fields and non-string values. Treat empty strings as omitted. errorI18n holds UI key and arguments, error holds engine text. */
export function parseDelegateTarget(value: unknown, language: InstructionLanguage, enabled?: EngineEnabled): { target?: DelegateTargetInput; error?: string; errorI18n?: WireText; errorCode?: string } {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: engineText(SERVICE_ENGINE_TEXT.targetShape, language), errorI18n: wire('wireWork.request.target.shape') };
  const out: DelegateTargetInput = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!(TARGET_KEYS as readonly string[]).includes(key)) {
      return { error: engineText(SERVICE_ENGINE_TEXT.targetUnknownKey, language)(key.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')), errorI18n: wire('wireWork.request.target.unknownKey', { key: key.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') }) };
    }
    if (item === undefined) continue;
    if (typeof item !== 'string' || item.length > 200) return { error: engineText(SERVICE_ENGINE_TEXT.targetValueText, language)(key), errorI18n: wire('wireWork.request.target.valueText', { key }) };
    const text = item.trim();
    if (!text) continue;
    if (key === 'engine') {
      // Reject engines outside PUBLIC_ENGINE_IDS like unknown engines, including targets restored for continued delegation.
      if (!isPublicEngine(text)) {
        return { error: engineText(SERVICE_ENGINE_TEXT.targetUnknownEngine, language)(text.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')), errorI18n: wire('wireWork.request.target.unknownEngine', { engine: text.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') }) };
      }
      // Reject disabled engines for new delegations (engine-off). Skip this check without an enabled map, as for restored targets.
      if (enabled && !enabled[text as EngineId]) {
        return { error: engineText(SERVICE_ENGINE_TEXT.targetEngineOff, language)(text), errorI18n: wire('wireEngine.switch.engineOff', { engine: ENGINE_LABELS[text as EngineId] }), errorCode: ENGINE_SWITCH_REFUSALS.off };
      }
      out.engine = text as EngineId;
    }
    else out[key as 'model' | 'effort' | 'account' | 'speed'] = text;
  }
  if (!Object.keys(out).length) return { error: engineText(SERVICE_ENGINE_TEXT.targetEmpty, language), errorI18n: wire('wireWork.request.target.empty') };
  return { target: out };
}

/** Validate folder as canonical and accept directory for compatibility. Reject conflicting values. */
export function parseDelegateFolder(folder: unknown, directory: unknown, language: InstructionLanguage): { folder?: string; error?: string } {
  for (const item of [folder, directory]) if (item !== undefined && typeof item !== 'string') return { error: engineText(SERVICE_ENGINE_TEXT.folderUnreadable, language) };
  const a = typeof folder === 'string' ? folder.trim() : '';
  const b = typeof directory === 'string' ? directory.trim() : '';
  if (a && b && a !== b) return { error: engineText(SERVICE_ENGINE_TEXT.folderMismatch, language) };
  const value = a || b;
  return value ? { folder: value } : {};
}

/** Match an allowed row against a resolved target using only specified fields. DEFAULT_ACCOUNT matches the default account. */
export function matchesTarget(matcher: TargetMatcher, target: RoleTarget): boolean {
  if (matcher.engine !== target.engine) return false;
  if (matcher.model !== undefined && matcher.model !== target.model) return false;
  if (matcher.effort !== undefined && matcher.effort !== target.effort) return false;
  if (matcher.account !== undefined && matcher.account !== (target.account ?? DEFAULT_ACCOUNT)) return false;
  return true;
}
export function targetAllowed(policy: ResolvedPolicy, target: RoleTarget): boolean {
  const allowed = policy.rules.allowedTargets;
  return allowed === 'all' || allowed.some(matcher => matchesTarget(matcher, target));
}
/** Preflight refusal for targets outside the allowed set. accountName is the displayed account name, default account if absent. */
export function allowedTargetsError(policy: ResolvedPolicy, target: RoleTarget, language: InstructionLanguage, accountName?: string): string | undefined {
  if (targetAllowed(policy, target)) return undefined;
  return engineText(ENGINE_TEXT.delegateResults, language).targetNotAllowed(`${ENGINE_LABELS[target.engine]} ${target.model} · ${accountName ?? engineText(SERVICE_ENGINE_TEXT.defaultAccount, language)}`, engineText(SERVICE_ENGINE_TEXT.policyLayerLabels, language)[policy.ruleSources.allowedTargets]);
}

export interface ResolvedTarget extends RoleTarget {
  /** Layer that selected the target. Absent for explicit targets. */
  policySource?: PolicyLayer;
  fallback?: string;
  fallbackI18n?: WireText;
  startChoice?: StartChoice;
  /** Preserve request origin from assignment through distribution of write candidates. */
  fromSchedule?: true;
  /** Write candidates distributed during the same synchronous assignment. Omit from delegation records. */
  writeTargets?: SpreadTarget[];
  /** Role list position, present only for list selections. Failover continues through this list. */
  index?: number;
  resolved: { by: 'target' | 'role' | 'mode-role' | 'auto'; filled?: string[] };
  /** Role for the failover list (role or mode-role). */
  listRole?: RoleId;
}

/**
 * Resolve delegation targets centrally. Prefer explicit target, then supplied role or the mode's default role. Reject disabled roles and roles reserved for the main session.
 * For delegated roles choose from the target list. An empty list means auto (main engine, model and effort, then designated delegation account, main account or default in order).
 * Pin explicit target fields and refuse unavailable targets with a reason, without falling back to role lists. Finally check the resolved target against allowedTargets.
 */
export function resolveDelegationTarget(input: { target?: DelegateTargetInput; role?: RoleId; mode: WorkerModeId | 'screen'; policy: ResolvedPolicy; main: { engine: EngineId; model: string; effort?: string; speed?: string; account?: string }; context: PolicyReadiness; language: InstructionLanguage; engineEnabled?: EngineEnabled; writeAttempts?: number; startFallbackOrder?: readonly RecoveryStep[] },
  skip?: ReadonlySet<number>): { selected?: ResolvedTarget; error?: string; errorI18n?: WireText; errorCode?: string } {
  const { policy, mode, main } = input;
  const context = assignmentContext({ ...input.context, engineEnabled: input.engineEnabled ?? input.context.engineEnabled,
    ...(input.startFallbackOrder?.length ? { startFallbackOrder: input.startFallbackOrder } : {}) });
  const refuse = engineText(DELEGATION_TEXT.refuse, input.language);
  const roleNames = engineText(DELEGATION_TEXT.rules, input.language).names;
  const accountName = (target: RoleTarget): string | undefined => target.account && target.account !== DEFAULT_ACCOUNT ? context.accounts?.(target.account)?.name : undefined;
  const done = (selected: ResolvedTarget): { selected?: ResolvedTarget; error?: string } => {
    const blocked = allowedTargetsError(policy, selected, input.language, accountName(selected));
    return blocked ? { error: blocked } : { selected };
  };
  const role = input.role && ROLE_IDS.includes(input.role) ? input.role : mode === 'screen' ? 'screen' : modeDefaultRole(mode);
  const listBy = input.role ? 'role' as const : 'mode-role' as const;
  // Role for list selection, also used to fill a missing engine on explicit targets.
  const listRole = input.role && ROLE_IDS.includes(input.role) ? input.role
    : policy.roles[role].use === 'delegate' && policy.roles[role].targets.length ? role : undefined;
  if (!input.target) {
    if (policy.roles[role].use === 'off') return { error: refuse.roleOff(roleNames[role]) };
    if (policy.roles[role].use === 'main') return { error: refuse.roleMain(roleNames[role]) };
    if (policy.roles[role].targets.length) {
      const checks = checkRoleSlots(policy, role, mode, context);
      const picked = selectCheckedRoleTarget(checks, context.running, input.language, skip);
      if (!picked.selected) {
        if (!skip?.size && context.startFallbackOrder?.length && checks.every(check => check.allAccountsLimited
          && (check.reasonCode?.code === 'usageDefault' || check.reasonCode?.code === 'usageAccount'))) {
          const [first, ...rest] = checks;
          const fallback = startFallbackTarget(first.slot.target.engine, listBy, mode, policy, context, input.engineEnabled,
            rest.map(check => check.slot.target.engine));
          if (fallback) return done({ ...fallback, listRole: role,
            ...(mode === 'write' && input.writeAttempts && input.writeAttempts > 1 ? { writeTargets: [fallback] } : {}) });
        }
        return { error: picked.error };
      }
      const selected: ResolvedTarget = { ...picked.selected, resolved: { by: listBy }, listRole: role };
      if (mode === 'write' && input.writeAttempts && input.writeAttempts > 1) {
        selected.writeTargets = spreadCheckedRoleTargets(checks, context.running, input.language, picked.selected, input.writeAttempts, skip);
      }
      return done(selected);
    }
    // auto uses the main engine, model and effort. Prefer the engine's designated delegation account, then main account, then default.
    const autoContext = { ...context, main };
    const target = { engine: main.engine, model: main.model, ...(main.effort ? { effort: main.effort } : {}) };
    const preferred = targetReadiness(target, mode, autoContext);
    const checked = autoAccountReadiness(target, mode, autoContext, policy, preferred, {});
    if (!checked.target) {
      if (checked.allAccountsLimited) {
        const fallback = startFallbackTarget(main.engine, 'auto', mode, policy, context, input.engineEnabled);
        if (fallback) return done(fallback);
      }
      return { error: refuse.noTarget(engineText(SERVICE_ENGINE_TEXT.targetUnusable, input.language)(ENGINE_LABELS[main.engine], main.model, readinessReason(checked, input.language))) };
    }
    // Inherit main turn speed only if listed for the resolved account's model. Silently omit it when unavailable on a different designated account.
    const autoInfo = (checked.target.account !== DEFAULT_ACCOUNT ? context.accounts?.(checked.target.account!)?.info : undefined) ?? context.info[main.engine];
    const inherited = main.speed && autoInfo.models?.find(item => item.id === main.model)?.speeds?.some(item => item.id === main.speed) ? main.speed : undefined;
    return done({ ...checked.target, ...(inherited ? { speed: inherited } : {}), ...(checked.startChoice ? { startChoice: checked.startChoice } : {}), resolved: { by: 'auto' } });
  }
  const given = input.target;
  const filled: string[] = [];
  // Infer the engine from registration when only an account is supplied. Reject conflicts with an explicit engine.
  let engine = given.engine;
  let accountId: string | undefined;
  if (given.account && given.account !== DEFAULT_ACCOUNT) {
    const found = context.accounts?.(given.account);
    if (!found) return { error: engineText(SERVICE_ENGINE_TEXT.accountMissing, input.language) };
    if (engine && engine !== found.engine) return { error: engineText(SERVICE_ENGINE_TEXT.accountEngineMismatch, input.language)(found.name, ENGINE_LABELS[found.engine], ENGINE_LABELS[engine]) };
    // Check enabled status here for new account-inferred engines since they bypassed parseDelegateTarget's engine check. Exclude explicit engines, including restored targets.
    if (!engine && !isPublicEngine(found.engine)) {
      const hidden = engineHiddenRefusal(found.engine);
      return { error: hidden.message, errorI18n: hidden.i18n, errorCode: ENGINE_SWITCH_REFUSALS.hidden };
    }
    if (!engine && input.engineEnabled && !input.engineEnabled[found.engine]) {
      return { error: engineText(SERVICE_ENGINE_TEXT.targetEngineOff, input.language)(found.engine), errorI18n: wire('wireEngine.switch.engineOff', { engine: ENGINE_LABELS[found.engine] }), errorCode: ENGINE_SWITCH_REFUSALS.off };
    }
    engine = found.engine;
    accountId = given.account;
  }
  if (!engine) {
    // Fill a missing engine from the selected role target, then the first role entry, then the main session.
    const lowerContext = given.account === undefined ? context : { ...context, candidates: undefined };
    const lower = listRole ? selectCheckedRoleTarget(checkRoleSlots(policy, listRole, mode, lowerContext), context.running, input.language, skip).selected ?? policy.roles[listRole].targets[0]?.target : undefined;
    engine = (lower ?? main).engine;
    filled.push('engine');
  }
  if (!accountId && given.account !== DEFAULT_ACCOUNT) {
    accountId = targetAccountId({ engine, model: '' }, context.main, context.delegationAccounts);
    if (given.account === undefined) filled.push('account');
  } else if (given.account === DEFAULT_ACCOUNT) accountId = undefined;
  const label = ENGINE_LABELS[engine];
  const info = (accountId ? context.accounts?.(accountId)?.info : undefined) ?? context.info[engine];
  const models = info.models ?? [];
  let model = given.model;
  if (!model) {
    const base = context.engines[engine].defaultModel;
    model = !models.length || engineListedModel(engine, models, base) ? base : models[0].id;
    filled.push('model');
  }
  let effort = given.effort;
  if (!effort) {
    const defaultEffort = engineListedModel(engine, models, model)?.defaultEffort;
    if (defaultEffort) { effort = defaultEffort; filled.push('effort'); }
  }
  const candidate: RoleTarget = { engine, model, ...(effort ? { effort } : {}), account: accountId ?? DEFAULT_ACCOUNT };
  const preferred = targetReadiness(candidate, mode, context);
  const speedRequest = given.speed && given.speed !== 'default' ? given.speed : undefined;
  const checked = filled.includes('account')
    ? autoAccountReadiness({ ...candidate, account: undefined }, mode, context, policy, preferred, { effort: given.effort, speed: speedRequest })
    : preferred;
  if (!checked.target) return { error: engineText(SERVICE_ENGINE_TEXT.targetUnusable, input.language)(label, model, readinessReason(checked, input.language)) };
  const selectedModels = checked.startChoice
    ? (checked.target.account === DEFAULT_ACCOUNT ? context.info[engine] : context.accounts?.(checked.target.account!)?.info)?.models
    : models;
  // Never silently drop explicit effort. Reject as unsupported if absent from a reported effort list, or unverified if the model reports no list.
  if (given.effort && checked.target.effort !== given.effort) {
    const listed = Boolean(engineListedModel(engine, selectedModels, model)?.efforts?.length);
    return { error: engineText(listed ? SERVICE_ENGINE_TEXT.effortUnsupported : SERVICE_ENGINE_TEXT.effortUnknown, input.language)(label, model, given.effort) };
  }
  // Validate speed against the model list after resolving engine, account and model. 'default' means standard speed. Reject other explicit values absent from the list.
  let speed: string | undefined;
  if (given.speed && given.speed !== 'default') {
    if (!engineListedModel(engine, selectedModels, model)?.speeds?.some(item => item.id === given.speed)) return { error: engineText(SERVICE_ENGINE_TEXT.speedUnsupported, input.language)(label, model, given.speed), errorI18n: wire('wireWork.deleg.direct.speedUnsupported', { speed: given.speed }) };
    speed = given.speed;
  }
  return done({ ...checked.target, ...(speed ? { speed } : {}), ...(checked.startChoice ? { startChoice: checked.startChoice } : {}), resolved: { by: 'target', ...(filled.length ? { filled } : {}) } });
}
