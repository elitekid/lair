import type { DelegationAttempt, EngineCapabilities, EngineId, EngineLimits, EngineModel, Session } from '../shared/contracts';
import { attemptAccount } from './delegation-write';
import { delegationOf } from './live-copies';
import { redactProviderKeys } from './provider-accounts';
import { REQUEST_ONLY_WINDOW_IDS } from './limits';
import { LIMIT_REFRESH_MS, LIMIT_STALE_MS } from '../logic/limit-now';
import { ENGINE_TEXT, engineText, type EngineLanguage } from '../shared/engine-text';
import type { AppTool } from './engine-contract';

/**
 * Pure functions for the main AI's view of available execution targets, independent of the service.
 * Copy only explicitly allowed fields from plain values collected by the service.
 * Exclude secrets, paths, email, login URLs, keys, baseUrl, raw detail, projectPath, task, command, pid and home.
 */

/** Match the 30-minute staleness threshold in limits-view. */
export const LIMITS_STALE_MS = LIMIT_STALE_MS;
/** Match the UI's five-minute cooldown after an attempt. */
export const LIMITS_RETRY_MS = LIMIT_REFRESH_MS;

/** saved means the current check returned no list and the stored list is in use. */
export type AiModelsSource = 'reported' | 'saved' | 'fallback' | 'unknown';

export interface AiTargetsMatcherInput { engine: EngineId; model?: string; effort?: string; account?: string }

export interface AiTargetsAccountInput {
  id: string;
  name: string;
  kind: 'default' | 'extra' | 'provider';
  state: string;
  available: boolean;
  authBusy?: boolean;
  hasKey?: boolean;
  plan?: string;
  /** Account-reported models, falling back to the engine list. */
  models?: readonly EngineModel[];
  limits?: EngineLimits;
  /** Subscription quotas require engine support and exclude API key, Bedrock and connected accounts. */
  limitsApplicable: boolean;
  limitResetsAt?: string;
  /** Present only when the user enables credit use after reaching the limit. */
  creditUse?: true;
  /** Allowed if any model and effort pair is allowed. Readiness uses the first representative model. */
  policy: { allowed: boolean; ready: boolean; readyReason?: string };
  /** Map model IDs to permission and allowed efforts only when allowedTargets differs from 'all'. */
  modelAllow?: Readonly<Record<string, { allowed: boolean; efforts?: readonly string[] }>>;
}

export interface AiTargetsEngineInput {
  id: EngineId;
  label: string;
  state: string;
  available: boolean;
  checkedAt?: string;
  defaultModel?: string;
  capabilities?: EngineCapabilities;
  models: readonly EngineModel[];
  modelsSource: AiModelsSource;
  /** Additional account IDs using stored model lists. Mark their source as saved. */
  savedAccounts?: readonly string[];
  /** Default account first. */
  accounts: readonly AiTargetsAccountInput[];
}

export interface AiTargetsRequestInput {
  thisConversation: boolean;
  turnId?: string;
  kind: 'request' | 'compaction';
  engine: EngineId;
  model: string;
  account?: { id: string; name: string };
  effort?: string | null;
}

export interface AiTargetsDelegationInput {
  thisConversation: boolean;
  id?: string;
  engine?: EngineId;
  model?: string;
  account?: { id: string; name: string };
  mode: string;
  status: string;
  effort?: string;
  /** Requested speed tier ID. Defaults to standard speed. */
  speed?: string;
  role?: string;
  /** One row per write candidate, numbered from 1. */
  attempt?: number;
}

/** Service dependencies for collecting active delegations. */
export interface AiTargetsDelegationDeps {
  /** Active delegation IDs and their containing session IDs. */
  runs: () => Iterable<[string, { sessionId: string }]>;
  session: (id: string) => Session | undefined;
  attemptLive: (attempt: DelegationAttempt) => boolean;
}

/**
 * Collect ai_targets inputs per active run. sessionId identifies the calling conversation.
 * Emit one row per active write candidate (attempt) or one for the latest run's target after any handoff for other delegations.
 */
export function runningDelegations(deps: AiTargetsDelegationDeps, sessionId: string): AiTargetsDelegationInput[] {
  const delegations: AiTargetsDelegationInput[] = [];
  for (const [id, run] of deps.runs()) {
    const owner = deps.session(run.sessionId);
    const item = delegationOf(owner, id);
    if (!item || (item.status !== 'running')) continue;
    const line = (target: { engine?: EngineId; model?: string; account?: { id: string; name: string }; effort?: string; speed?: string }, attempt?: number): AiTargetsDelegationInput => ({
      thisConversation: run.sessionId === sessionId, id, ...(target.engine ? { engine: target.engine } : {}), ...(target.model ? { model: target.model } : {}),
      ...(target.account ? { account: target.account } : {}), ...(attempt !== undefined ? { attempt } : {}),
      mode: item.mode, status: item.status, ...(target.effort ? { effort: target.effort } : {}), ...(target.speed ? { speed: target.speed } : {}), ...(item.role ? { role: item.role } : {}) });
    // Use the active write candidate's actual target, which can change on quota handoff.
    const live = (item.write?.attempts ?? []).filter(deps.attemptLive);
    if (live.length) {
      // Use the account that ran the candidate after any handoff. Candidates lack effort, so use the delegation's effort.
      // Use only the candidate's speed without falling back to delegation speed.
      for (const attempt of live) delegations.push(line({ engine: attempt.engine, model: attempt.model, account: attemptAccount(item, attempt), effort: attempt.effort ?? item.effort, speed: attempt.speed }, attempt.index));
      continue;
    }
    // Skip the latest write run since it represents just one candidate. Use the delegation row when there are no candidates.
    const last = item.mode === 'write' ? undefined : item.runs?.at(-1);
    delegations.push(last ? line(last) : line(item));
  }
  return delegations;
}

/** Delegation accounts by engine. representative is present only if set by policy (number, 'default', or null). omitted is the inherited account tried first when none is specified (number or 'default'). Automatic assignment may switch to another available account on the same engine when a limit is reached. */
export interface AiTargetsDelegationAccountInput { representative?: { value: string | null; source: string }; omitted: string }

export interface AiTargetsInput {
  now: number;
  engines: readonly AiTargetsEngineInput[];
  requests: readonly AiTargetsRequestInput[];
  delegations: readonly AiTargetsDelegationInput[];
  policy: { allowedTargets: 'all' | readonly AiTargetsMatcherInput[]; source: string; unreadable?: boolean; delegationAccounts?: Partial<Record<EngineId, AiTargetsDelegationAccountInput>> };
  note: string;
}

export interface AiLimitWindowView { id: string; label?: string; minutes?: number; scope?: string; usedPercent: number; resetsAt?: string; resetsText?: string; checkedAt: string; stale: boolean }
export interface AiLimitsView {
  applicable: boolean; known: boolean; windows: AiLimitWindowView[];
  checkedAt?: string; attemptedAt?: string; checking: boolean; failed: boolean; stale: boolean;
  /** Codex credits. A missing field means unknown. Use null for an unavailable balance. */
  credits?: { hasCredits: boolean; unlimited: boolean; balance: string | null };
  /** Codex limit resets. A missing field means unknown, not zero. Use null for unknown earliest expiry. */
  resetCredits?: { available: number; earliestExpiresAt: string | null };
}
export interface AiSpeedView { id: string; label: string; description?: string }
export interface AiModelView { id: string; label: string; note?: string; efforts?: string[]; speeds?: AiSpeedView[]; defaultEffort?: string; allowed?: boolean; allowedEfforts?: string[] }
export interface AiAccountView {
  id: string; name: string; kind: 'default' | 'extra' | 'provider'; state: string; available: boolean; authBusy: boolean; hasKey?: boolean; plan?: string;
  models: AiModelView[]; modelsSource: 'reported' | 'saved' | 'engine'; limits: AiLimitsView; limitResetsAt?: string;
  /** User consent to use credits after the limit. Report false explicitly for accounts with known credits. */
  creditUse?: boolean;
  policy: { allowed: boolean; ready: boolean; readyReason?: string };
}
export interface AiEngineView {
  id: EngineId; label: string; state: string; available: boolean; checkedAt?: string; defaultModel?: string;
  capabilities?: { worker: boolean; workerModes: string[]; accounts: boolean };
  modelsSource: AiModelsSource; models: AiModelView[]; accounts: AiAccountView[];
}
export interface AiTargetsView {
  checkedAt: string; note: string;
  engines: AiEngineView[];
  running: {
    requests: { thisConversation: boolean; turnId?: string; kind: 'request' | 'compaction'; engine: EngineId; model: string; account?: { id: string; name: string }; effort?: string }[];
    delegations: { thisConversation: boolean; id?: string; engine?: EngineId; model?: string; account?: { id: string; name: string }; mode: string; status: string; effort?: string; speed?: string; role?: string; attempt?: number }[];
  };
  policy: { allowedTargets: 'all' | AiTargetsMatcherInput[]; source: string; unreadable?: boolean; delegationAccounts?: Partial<Record<EngineId, AiTargetsDelegationAccountInput>> };
}

// Display text limits and email detection.
const NAME_MAX = 80;
const LABEL_MAX = 120;
const NOTE_MAX = 300;
const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[^\s@]+/g;

// Mask common secret and path patterns while preserving IDs like opus, claude-opus-5-5, gpt-6-astra, grok-4.7 and provider/model-name.
const REDACTED = '[가림]';
/** Match /Users/, /home/, ~/ and Windows drive paths up to whitespace or quotes. */
const PATH_PATTERN = /(?:\/Users\/|\/home\/|~\/)[^\s'"`]*|\b[A-Za-z]:\\[^\s'"`]*/g;
/** Known token prefix followed by at least 16 alphanumeric, hyphen or underscore characters. */
const TOKEN_PREFIX_PATTERN = /\b(?:sk[-_]|xai-|ghp_|gho_|github_pat_|AKIA|AIza|Bearer )[A-Za-z0-9_-]{16,}/g;
/** Key-like runs of over 32 alphanumerics, hyphens or underscores. Slashes, dots and colons split IDs such as provider/model-name into shorter runs. */
const LONG_BLOB_PATTERN = /[A-Za-z0-9_-]{33,}/g;

/** Mask keys, secrets, paths and emails in free text, then truncate to max if given. Exclude engine IDs and effort values. */
function safeText(value: string, max?: number): string {
  const cleaned = redactProviderKeys(value).replace(EMAIL_PATTERN, '[메일 가림]')
    .replace(PATH_PATTERN, REDACTED).replace(TOKEN_PREFIX_PATTERN, REDACTED).replace(LONG_BLOB_PATTERN, REDACTED);
  return max === undefined ? cleaned : cleaned.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

/** Preserve long IDs without truncation or length-based masking. Mask only known keys, emails, paths and key prefixes. */
function safeId(value: string): string {
  return redactProviderKeys(value).replace(EMAIL_PATTERN, '[메일 가림]')
    .replace(PATH_PATTERN, REDACTED).replace(TOKEN_PREFIX_PATTERN, REDACTED);
}

/** Omit speed tiers when withSpeeds is false. Speeds apply only to an account's own list and never carry over from inherited engine lists. */
function modelView(model: EngineModel, allow?: AiTargetsAccountInput['modelAllow'], withSpeeds = true): AiModelView {
  const verdict = allow?.[model.id];
  return { id: safeId(model.id), label: safeText(model.label, LABEL_MAX),
    ...(model.note ? { note: safeText(model.note, NOTE_MAX) } : {}),
    ...(model.efforts?.length ? { efforts: model.efforts.map(item => item.value) } : {}),
    ...(withSpeeds && model.speeds?.length ? { speeds: model.speeds.map((item): AiSpeedView => ({ id: safeId(item.id), label: safeText(item.label, LABEL_MAX),
      ...(item.description ? { description: safeText(item.description, NOTE_MAX) } : {}) })) } : {}),
    ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    ...(verdict ? { allowed: verdict.allowed, ...(model.efforts?.length ? { allowedEfforts: [...(verdict.efforts ?? [])] } : {}) } : {}) };
}

function windowStale(checkedAt: string, now: number): boolean {
  const checked = Date.parse(checkedAt);
  return !Number.isFinite(checked) || now - checked > LIMITS_STALE_MS;
}

/** Preserve usedPercent as usage. With no windows, return known false and windows [] without inventing zeros. */
function limitsView(limits: EngineLimits | undefined, applicable: boolean, now: number): AiLimitsView {
  const windows = (limits?.windows ?? []).map((window): AiLimitWindowView => ({ id: window.id,
    ...(window.label ? { label: window.label } : {}), ...(window.minutes !== undefined ? { minutes: window.minutes } : {}), ...(window.scope ? { scope: window.scope } : {}),
    usedPercent: window.usedPercent,
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}), ...(window.resetsText ? { resetsText: window.resetsText } : {}), checkedAt: window.checkedAt, stale: windowStale(window.checkedAt, now) }));
  const checked = limits?.checkedAt ? Date.parse(limits.checkedAt) : NaN;
  // Only subscription quotas can go stale. Check for any stale refreshable window, or use the group timestamp if none are refreshable. Never checked means stale.
  // Exclude request-only windows because polling cannot refresh them.
  const polled = windows.filter(window => !REQUEST_ONLY_WINDOW_IDS.includes(window.id));
  const stale = applicable && (polled.length ? polled.some(window => window.stale) : (!Number.isFinite(checked) || now - checked > LIMITS_STALE_MS));
  return { applicable, known: windows.length > 0, windows,
    ...(limits?.checkedAt ? { checkedAt: limits.checkedAt } : {}), ...(limits?.attemptedAt ? { attemptedAt: limits.attemptedAt } : {}),
    checking: limits?.checking === true, failed: Boolean(limits?.error), stale,
    ...(limits?.credits ? { credits: { hasCredits: limits.credits.hasCredits, unlimited: limits.credits.unlimited, balance: limits.credits.balance ?? null } } : {}),
    ...(limits?.resetCredits ? { resetCredits: { available: limits.resetCredits.available, earliestExpiresAt: limits.resetCredits.earliestExpiresAt ?? null } } : {}) };
}

function accountView(account: AiTargetsAccountInput, now: number, engineModels: readonly EngineModel[], savedAccounts?: readonly string[]): AiAccountView {
  // For empty account lists under modelAllow, apply account policy to engine models. Return an empty array for 'all'.
  const inherited = !account.models?.length && account.modelAllow ? engineModels : [];
  return { id: account.id, name: safeText(account.name, NAME_MAX), kind: account.kind, state: account.state, available: account.available, authBusy: account.authBusy === true,
    ...(account.hasKey !== undefined ? { hasKey: account.hasKey } : {}), ...(account.plan ? { plan: safeText(account.plan, NAME_MAX) } : {}),
    models: (account.models?.length ? account.models : inherited).map(model => modelView(model, account.modelAllow, Boolean(account.models?.length) || account.kind === 'default')),
    modelsSource: !account.models?.length ? 'engine' : savedAccounts?.includes(account.id) ? 'saved' : 'reported',
    limits: limitsView(account.limits, account.limitsApplicable, now),
    ...(account.limitResetsAt ? { limitResetsAt: account.limitResetsAt } : {}),
    // Explicitly report disabled credits as false when known so the AI cannot reuse a previous answer.
    ...(account.limits?.credits || account.creditUse ? { creditUse: account.creditUse === true } : {}),
    policy: { allowed: account.policy.allowed, ready: account.policy.ready, ...(account.policy.readyReason ? { readyReason: account.policy.readyReason } : {}) } };
}

function engineView(engine: AiTargetsEngineInput, now: number): AiEngineView {
  const caps = engine.capabilities;
  return { id: engine.id, label: engine.label, state: engine.state, available: engine.available,
    ...(engine.checkedAt ? { checkedAt: engine.checkedAt } : {}), ...(engine.defaultModel ? { defaultModel: engine.defaultModel } : {}),
    ...(caps ? { capabilities: { worker: caps.worker, workerModes: [...(caps.workerModes ?? [])], accounts: caps.accounts } } : {}),
    modelsSource: engine.modelsSource, models: engine.models.map(model => modelView(model, engine.accounts[0]?.modelAllow)), accounts: engine.accounts.map(account => accountView(account, now, engine.models, engine.savedAccounts)) };
}

function matcherView(matcher: AiTargetsMatcherInput): AiTargetsMatcherInput {
  return { engine: matcher.engine, ...(matcher.model !== undefined ? { model: safeId(matcher.model) } : {}), ...(matcher.effort !== undefined ? { effort: matcher.effort } : {}),
    ...(matcher.account !== undefined ? { account: safeId(matcher.account) } : {}) };
}

/** Expose only engine, model, account, effort, mode and status for other conversations. Include session, request and delegation IDs only for this conversation. */
export function buildAiTargets(input: AiTargetsInput): AiTargetsView {
  const account = (value: { id: string; name: string } | undefined) => value ? { account: { id: value.id, name: safeText(value.name, NAME_MAX) } } : {};
  return { checkedAt: new Date(input.now).toISOString(), note: input.note,
    engines: input.engines.map(engine => engineView(engine, input.now)),
    running: {
      requests: input.requests.map(item => ({ thisConversation: item.thisConversation, ...(item.thisConversation && item.turnId ? { turnId: item.turnId } : {}),
        kind: item.kind, engine: item.engine, model: safeId(item.model), ...account(item.account), ...(item.effort ? { effort: item.effort } : {}) })),
      delegations: input.delegations.map(item => ({ thisConversation: item.thisConversation, ...(item.thisConversation && item.id ? { id: item.id } : {}),
        ...(item.engine ? { engine: item.engine } : {}), ...(item.model ? { model: safeId(item.model) } : {}), ...account(item.account), mode: item.mode, status: item.status,
        ...(item.effort ? { effort: item.effort } : {}), ...(item.speed ? { speed: safeId(item.speed) } : {}), ...(item.role ? { role: item.role } : {}), ...(item.attempt !== undefined ? { attempt: item.attempt } : {}) })) },
    policy: { allowedTargets: input.policy.allowedTargets === 'all' ? 'all' : input.policy.allowedTargets.map(matcherView), source: input.policy.source,
      ...(input.policy.unreadable ? { unreadable: true } : {}),
      ...(input.policy.delegationAccounts ? { delegationAccounts: delegationAccountsView(input.policy.delegationAccounts) } : {}) } };
}

/** Copy selected fields, preserving engine ID keys and masking only account IDs under identifier rules. */
function delegationAccountsView(value: Partial<Record<EngineId, AiTargetsDelegationAccountInput>>): Partial<Record<EngineId, AiTargetsDelegationAccountInput>> {
  const out: Partial<Record<EngineId, AiTargetsDelegationAccountInput>> = {};
  for (const [engine, item] of Object.entries(value) as [EngineId, AiTargetsDelegationAccountInput][]) {
    out[engine] = { ...(item.representative ? { representative: { value: item.representative.value === null ? null : safeId(item.representative.value), source: item.representative.source } } : {}),
      omitted: safeId(item.omitted) };
  }
  return out;
}

/** Refresh stale subscription quotas in the background only if idle and the last attempt was over five minutes ago or never. */
export function shouldRefreshLimits(limits: AiLimitsView, now: number): boolean {
  if (!limits.applicable || !limits.stale || limits.checking) return false;
  const attempted = limits.attemptedAt ? Date.parse(limits.attemptedAt) : NaN;
  return !Number.isFinite(attempted) || now - attempted > LIMITS_RETRY_MS;
}

export function aiTargetsTool(language: EngineLanguage, call: AppTool['call']): AppTool {
  const text = engineText(ENGINE_TEXT.aiTargetsTool, language);
  return { name: 'ai_targets', description: text.description,
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: text.refresh } }, additionalProperties: false },
    annotations: { readOnlyHint: true }, call };
}
