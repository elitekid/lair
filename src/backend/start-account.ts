// Select new conversation accounts from cache and refresh stale preferred accounts in the background.
import { LIMIT_REFRESH_MS } from '../logic/limit-now';
import { bindStartAccountRatings, pickAvailableStartAccount, pickStartAccount,
  type StartCandidate, type StartPickInput } from '../logic/start-pick';
import { ENGINE_LABELS, type EngineId, type EngineInfo, type Session } from '../shared/contracts';
import { withBatchim } from '../shared/i18n/core';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import type { RecoveryStep } from '../shared/recovery-types';
import type { StartChoice, StartChoiceAccount } from '../shared/start-choice';
import './engine-model-cache';
import { candidateBits, decideCandidate, decideEngine, decisionRatings, sendCandidate, withDecisionSnapshot, type DecisionAccount } from './process-decision-state';
import { processes } from './process-native';
import { bindStartEngine } from '../logic/start-engine-pick';
import { withTestLimits } from './test-limits';
import type { TurnStartSpec } from './turn-start-types';

export interface StartAccountDeps {
  engineInfo(engine: EngineId): EngineInfo;
  accountIds(engine: EngineId): string[];
  accountReadiness(id: string): {
    engine: EngineId; name: string; info: EngineInfo; blocked?: string; blockedI18n?: WireText; creditUse?: boolean;
  } | undefined;
  accountMetered(id: string): boolean;
  engineLoginBlocked(engine: EngineId): boolean;
  defaultCreditUse(engine: EngineId): boolean;
  engineLoginName(engine: EngineId): string | undefined;
  refresh(engine: EngineId, account?: string): void;
}

/** Subject of the rejection, such as a conversation, delegation or schedule. */
export type LoginSubject = '대화' | '대상';

/** Existing rejection reason for creating targets with a removed engine login. */
export function engineLoginBlock(engine: EngineId, subject: LoginSubject, removed: boolean): { text: string; i18n: WireText } | undefined {
  if (!removed) return undefined;
  return { text: `이 ${withBatchim(subject, '은/는')} Lair 에서 제거한 ${ENGINE_LABELS[engine]} 엔진 로그인을 씁니다. 계정을 바꾸거나 설정에서 엔진 로그인을 다시 등록하세요.`, i18n: wire(subject === '대상' ? 'wireEngine.account.loginRemoved' : 'wireEngine.account.loginRemovedChat', { engine: ENGINE_LABELS[engine] }) };
}

export function assertEngineLoginAvailable(blocked: ReturnType<typeof engineLoginBlock>): void {
  if (blocked) throw new WireError(blocked.i18n, blocked.text);
}

bindStartEngine(decideEngine, (tier, ids) => processes().tierOrder(tier, ids, ids.map(id => id.toLowerCase())));

// Offsets follow rating.start_rules and the trailing recovery.credit_rules.
// Cache only the constant decisions, never account data or callback results.
let rules: readonly number[] | undefined;
export function startRules(): readonly number[] {
  return rules ??= processes().startRules();
}
bindStartAccountRatings(decisionRatings, withDecisionSnapshot);

/** One entry to refresh after saving commits. Never call during decision making. */
export function decisionAccountSource(engine: EngineId, account: string | undefined, deps: StartAccountDeps): DecisionAccount {
  let info: StartCandidate['info'] & Pick<EngineInfo, 'account' | 'version'>;
  let name: string | undefined;
  let creditUse: boolean;
  let metered: boolean;
  let unusable: boolean;
  if (account === undefined) {
    info = deps.engineInfo(engine);
    name = deps.engineLoginName(engine);
    creditUse = deps.defaultCreditUse(engine);
    metered = false;
    unusable = deps.engineLoginBlocked(engine);
  } else {
    const readiness = deps.accountReadiness(account);
    name = readiness?.name;
    info = readiness?.info ?? { state: 'checking' };
    creditUse = readiness?.creditUse === true;
    metered = deps.accountMetered(account);
    unusable = !readiness || !!readiness.blocked;
  }
  // Check authentication and installation before applying test limits.
  const flags = processes().startAccountFlags(engine, info.account?.kind ?? '', info.state);
  const state = startRules()[300 + flags + (metered ? 4 : 0) + (unusable ? 8 : 0)];
  return { engine, account, name, version: info.version, info: withTestLimits(engine, info), creditUse,
    metered: !!(state & 1), unusable: !!(state & 2) };
}

function readCandidate(engine: EngineId, account: string | undefined, preferred: string | undefined,
  deps: StartAccountDeps, usableOnly: boolean | 'ready'): StartCandidate | undefined {
  const bits = candidateBits(engine, account);
  const mode = usableOnly === 'ready' ? 2 : Number(usableOnly);
  const input = (bits & 11) | ((bits >>> 10) & 4) | (account === preferred ? 16 : 0);
  const row = startRules()[mode * 32 + input];
  if (!row) return undefined;
  const unusable = !!(row & 1), metered = !!(row & 2), creditUse = !!(row & 8), chosen = !!(row & 16);
  const current = account === undefined ? deps.engineInfo(engine) : deps.accountReadiness(account)?.info;
  const info = withTestLimits(engine, current ?? { state: 'checking' as const });
  return account === undefined
    ? { info, creditUse, preferred: chosen, metered, unusable }
    : { account, info, creditUse, metered, preferred: chosen, unusable };
}

/** Read in original order starting with the login. */
function buildStartCandidates(engine: EngineId, preferredAccount: string | undefined, deps: StartAccountDeps,
  knownIds?: readonly string[], usableOnly: boolean | 'ready' = false): StartCandidate[] {
  const login = readCandidate(engine, undefined, preferredAccount, deps, usableOnly);
  const ids = knownIds ?? deps.accountIds(engine);
  if (!ids.length) return login ? [login] : [];

  const rows = new Array<StartCandidate>(ids.length + 1);
  let count = 0;
  if (login) rows[count++] = login;
  for (let i = 0; i < ids.length; i++) {
    const row = readCandidate(engine, ids[i], preferredAccount, deps, usableOnly);
    if (row) rows[count++] = row;
  }
  if (count !== rows.length) rows.length = count;
  return rows;
}

export function startCandidates(engine: EngineId, preferredAccount: string | undefined, deps: StartAccountDeps, preferredOnly = false): StartCandidate[] {
  if (preferredOnly) return [fixedStartCandidate(engine, preferredAccount, deps)];
  return buildStartCandidates(engine, preferredAccount, deps);
}

/** Check confirmed schedule targets directly even if absent from automatic engine selection. */
export function fixedStartCandidate(engine: EngineId, account: string | undefined, deps: StartAccountDeps): StartCandidate {
  return readCandidate(engine, account, account, deps, false)!;
}

/** Use fixed recovery accounts only when registered for that engine. Handling of pending and unverified states depends on the caller. */
export function usableStartCandidates(engine: EngineId, preferred: string | undefined, deps: StartAccountDeps, fixed: boolean): StartCandidate[] {
  if (fixed) {
    if (preferred !== undefined && !deps.accountIds(engine).includes(preferred)) return [];
    const candidate = readCandidate(engine, preferred, preferred, deps, true);
    return candidate ? [candidate] : [];
  }
  return buildStartCandidates(engine, preferred, deps, undefined, true);
}

export interface StartAccountRequest extends Pick<StartPickInput, 'engine' | 'creditsAllowed' | 'now'> {
  model: string;
  effort?: string;
  speed?: string;
  preferredAccount: string | undefined;
  requireAvailable?: true;
  checkSingleLimit?(): boolean;
}

export function choiceAccount(engine: EngineId, id: string | undefined, deps: StartAccountDeps): StartChoiceAccount {
  const name = id === undefined ? deps.engineLoginName(engine) : deps.accountReadiness(id)?.name;
  if (id === undefined) return name ? { name } : {};
  return name ? { id, name } : { id };
}

function isPreferred(candidate: StartCandidate): boolean {
  return !!candidate.preferred;
}

/** For new conversations and schedules, refresh stale preferred account limits once in the background without blocking startup. */
export function refreshStoredPreferred(engine: EngineId, preferredAccount: string | undefined, now: number, deps: StartAccountDeps,
  bits = candidateBits(engine, preferredAccount)): void {
  const info = preferredAccount === undefined ? deps.engineInfo(engine) : deps.accountReadiness(preferredAccount)?.info;
  refreshPreferred(engine, preferredAccount, !!(bits & 1), !!(bits & 2), withTestLimits(engine, info ?? { state: 'checking' as const }), now, deps);
}

let lastChecked: string | undefined;
let checked = NaN;
let lastAttempted: string | undefined;
let attempted = NaN;

function refreshPreferred(engine: EngineId, preferredAccount: string | undefined, unusable: boolean, metered: boolean,
  info: StartCandidate['info'], now: number, deps: Pick<StartAccountDeps, 'refresh'>): void {
  const limits = info.limits;
  if (limits?.checkedAt !== lastChecked) {
    lastChecked = limits?.checkedAt;
    checked = lastChecked ? Date.parse(lastChecked) : NaN;
  }
  if (limits?.attemptedAt !== lastAttempted) {
    lastAttempted = limits?.attemptedAt;
    attempted = lastAttempted ? Date.parse(lastAttempted) : NaN;
  }
  if (!processes().refreshDue(unusable, metered, !!limits?.checking, checked, attempted, now, LIMIT_REFRESH_MS)) return;
  enqueueRefresh(engine, preferredAccount, deps);
}

function enqueueRefresh(engine: EngineId, preferredAccount: string | undefined, deps: Pick<StartAccountDeps, 'refresh'>): void {
  queueMicrotask(() => deps.refresh(engine, preferredAccount));
}

export function pickForStart(input: StartAccountRequest, deps: StartAccountDeps): { account?: string; choice?: StartChoice; unavailable?: true } {
  const { engine, preferredAccount, now } = input;
  const ids = deps.accountIds(engine);
  const candidates = buildStartCandidates(engine, preferredAccount, deps, ids, input.requireAvailable ? 'ready' : false);
  const preferred = candidates.find(isPreferred);
  const pick = input.requireAvailable ? pickAvailableStartAccount : pickStartAccount;
  // rating.pruv evaluates single candidates. Pass only account count and login status as bits.
  const count = Math.min(2, ids.length);
  const request = {
    engine, model: { id: input.model }, effort: input.effort, speed: input.speed,
    creditsAllowed: input.creditsAllowed, now, candidates, switchContext: 32 as const,
    single: startRules()[128 + count * 2 + Number(deps.engineLoginBlocked(engine))],
  };
  let result = pick(request);
  if (result?.single) {
    const next = startRules()[297 + (input.checkSingleLimit?.() ? 2 : 0)];
    if (next === 1) return { account: preferredAccount };
    result = pick({ ...request, checkSingleLimit: true });
  }
  if (!result) return { unavailable: true };
  if (preferred) {
    refreshPreferred(engine, preferredAccount, !!preferred.unusable, preferred.metered, preferred.info, now, deps);
  } else if (input.requireAvailable && (candidateBits(engine, preferredAccount) & 4096)) {
    refreshStoredPreferred(engine, preferredAccount, now, deps);
  }
  const choice = startChoice(engine, preferredAccount, result, deps);
  return choice ? { account: result.account, choice } : { account: result.account };
}

function startChoice(engine: EngineId, preferredAccount: string | undefined, result: ReturnType<typeof pickStartAccount>,
  deps: StartAccountDeps): StartChoice | undefined {
  const { account, switched, blocked, blockedBy, resetAt } = result;
  if (switched) {
    const choice: StartChoice = {
      engine, fromAccount: choiceAccount(engine, switched.fromAccount, deps),
      toAccount: choiceAccount(engine, account, deps), reason: switched.reason,
    };
    if (switched.scope) choice.scope = switched.scope;
    if (switched.credit) choice.credit = true;
    return choice;
  }
  if (blocked) {
    const choice: StartChoice = {
      engine, fromAccount: choiceAccount(engine, preferredAccount, deps), reason: blockedBy?.reason ?? 'limit',
    };
    if (blockedBy?.scope) choice.scope = blockedBy.scope;
    choice.allBlocked = true;
    if (resetAt) choice.resetAt = resetAt;
    return choice;
  }
  return undefined;
}

function sendChoice(engine: EngineId, preferred: string | undefined, decision: NonNullable<ReturnType<typeof decideCandidate>>,
  deps: StartAccountDeps) {
  if (decision.refresh) enqueueRefresh(engine, preferred, deps);
  if (!decision.to) return undefined;
  const choice: StartChoice = {
    engine, fromAccount: { ...decision.from }, toAccount: { ...decision.to }, reason: decision.reason,
  };
  if (decision.scope) choice.scope = decision.scope;
  choice.chatSwitched = true;
  return { account: decision.account, choice };
}

/** Only conversation fields required for initial account selection. */
export type SendPickSession = Pick<Session, 'engine' | 'model' | 'effort' | 'speed' | 'account'>;

/**
 * At new request startup, if the conversation account is blocked and another account on the same engine is available,
 * return a replacement and switch record. All new starts pass through startTurn, which changes the conversation account permanently even after limits clear.
 * Apply regardless of origin, including human, web, mobile and AI sends, result delivery, queues and automatic continuation.
 * Exclude mid-response recovery (spec.recovery) and silent fallback to metered accounts or credits (account exclusions and creditsAllowed false).
 * Also skip when disabled. Fixed targets (spec.execution) bypass the conversation account entirely.
 */
export function pickSendStart(session: SendPickSession, spec: TurnStartSpec, deps: StartAccountDeps, now?: number): { account: string | undefined; choice: StartChoice } | undefined {
  // Skip account lookup for fixed targets and resumptions because neither changes the conversation account.
  const mode = spec.execution ? 1 : spec.recovery ? 2 : 0;
  if (!startRules()[316 + mode]) return undefined;
  const engine = session.engine ?? 'codex';
  const account = session.account;
  // Skip model and effort reads for accounts ineligible for switching.
  if (!sendCandidate(engine, account)) return undefined;
  const decision = decideCandidate(session.model, session.effort ?? undefined, session.speed, now, false, false);
  return decision && sendChoice(engine, account, decision, deps);
}

/**
 * Check the account fixed by prepare-send against the current conversation account. For switches before waiting on a folder,
 * accept the same receipt when chatSwitched matches the old and current accounts. An absent account ID means engine login.
 */
export function receiptAccountKept(stored: string | undefined, current: string | undefined, choice: StartChoice | undefined): boolean {
  let bits = Number(stored === current);
  if (!bits && choice?.chatSwitched) {
    bits = 2;
    if (choice.fromAccount?.id === stored) bits |= 4 | (choice.toAccount?.id === current ? 8 : 0);
  }
  return !!startRules()[96 + bits];
}

/** Recompute receipt verification using the pre-switch conversation account for these switches. Otherwise use current conversation fields. */
export function receiptHashSession<T extends { account?: string }>(live: T, stored: string | undefined, choice: StartChoice | undefined): T {
  return stored !== live.account && receiptAccountKept(stored, live.account, choice) ? { ...live, account: stored } : live;
}

/** Chain queued switch records from A→B and B→C into A→C because the prepared receipt names A. */
export function chainedChoice(previous: StartChoice | undefined, next: StartChoice): StartChoice {
  let bits = Number(!!previous?.chatSwitched);
  if (bits && next.chatSwitched) bits |= 2 | (previous!.toAccount?.id === next.fromAccount?.id ? 4 : 0);
  const chained = startRules()[112 + bits];
  return chained ? { ...structuredClone(next), fromAccount: structuredClone(previous!.fromAccount) } : structuredClone(next);
}

/** Use the fixed account in a stored sequence row. If blank, select automatically starting with the engine login. */
export function recoveryStartInput(step: RecoveryStep, creditsAllowed: boolean, now: number, deps: StartAccountDeps) {
  const preferred = step.account === 'default' ? undefined : step.account;
  const candidates = usableStartCandidates(step.engine, preferred, deps, step.account !== undefined);
  return { engine: step.engine, model: { id: step.model }, candidates, creditsAllowed, now };
}
