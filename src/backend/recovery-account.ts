// Preflight continuation with another account from the quota card.
// Check turn eligibility, same-account selection, destination quota and effort. Collect chain deliveries to resend on the new turn.
import type { EngineId, EngineInfo, RecoverySettings, RecoveryTarget, Session, Turn, TurnRecovery } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import { listedModel } from '../logic/listed-model';
import { RATING_HEADER, RATING_ROW } from '../logic/start-pick';
import { startRules, type StartAccountDeps } from './start-account';
import { decisionLimit, decisionResetTime, overloadPlan, recoveryPlan } from './process-decision-state';
import { processes } from './process-native';
import { copiedTurn, threadSlot } from '../logic/records';

// store.ts defines read limits of 50 IDs and 90,000 body characters. Combined redeliveries must fit to survive persistence.
import { DELIVERY_IDS_MAX, DELIVERY_TEXT_MAX } from './store';

type Delivery = NonNullable<Turn['delivery']>;

/** Maximum wait for refreshed limits during continuation. */
export const RECOVERY_LIMIT_READ_MS = 30_000;

export interface RecoveryLimitDeps {
  /** Refresh account limits via accountStatus.accountLimits. */
  accountLimits(accountId: string): Promise<unknown>;
  /** Refresh the engine's default account limits via accountStatus.engineLimits. */
  engineLimits(engine: EngineId): Promise<unknown>;
  /** Selected or default account status, undefined if unknown. */
  info(engine: EngineId, accountId: string | undefined): EngineInfo | undefined;
}

/** Refresh engine and account limits within RECOVERY_LIMIT_READ_MS. Ignore read errors. */
export async function readLimitsCapped(deps: RecoveryLimitDeps, engine: EngineId, accountId: string | undefined): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = accountId ? deps.accountLimits(accountId) : deps.engineLimits(engine);
    await Promise.race([read, new Promise<void>(resolve => { timer = setTimeout(resolve, RECOVERY_LIMIT_READ_MS); })]);
  } catch { /* Decide using available values if refresh fails. */ }
  finally { if (timer) clearTimeout(timer); }
}

/**
 * Refresh limits for up to 30 seconds. Use only future reset times, preferring the latest resetsAt among windows at or above 100% usage,
 * then limitResetsAt. Exclude model-specific scope windows. Return undefined if unknown.
 */
export async function recoveryResetAt(deps: RecoveryLimitDeps, engine: EngineId, accountId: string | undefined): Promise<number | undefined> {
  await readLimitsCapped(deps, engine, accountId);
  const at = decisionResetTime(engine, accountId, Date.now());
  return Number.isNaN(at) ? undefined : at;
}

export interface AccountContinueDeps {
  /** Throw recoveryBusyChat if the session is busy elsewhere. */
  assertIdle(): void;
  /** Check accountAuth.assertPickable for selected nondefault accounts only. */
  assertPickable(account: string): void;
  /** Verify the destination can send or throw the reason via recoveryTargetOf, targetReady and targetBlockedError. */
  assertTargetReady(engine: EngineId, account: string | undefined): void;
  /** Selected or default account status, undefined if unknown. */
  infoOf(engine: EngineId, account: string | undefined): EngineInfo | undefined;
  /** Has the selected or default account enabled credits after quota exhaustion? */
  creditUseOf(engine: EngineId, account: string | undefined): boolean;
  /** Copies of skeletal turns populated from turn_details via store.filledCopies. */
  fill(turns: readonly Turn[]): Turn[];
  /** Chain inherited from the stopped turn (recoveryChainOf). */
  chainOf(turn: Turn): TurnRecovery;
}

export interface AccountContinuePlan {
  /** Stopped turn, the session's last turn. */
  turn: Turn;
  /** Inherited chain. On redelivery update deliverySlot to the destination so the old slot cannot block later automatic continuation. */
  chain: TurnRecovery;
  /** Execution target for the new turn. */
  to: RecoveryTarget;
  /** Original reasoning effort retained on the new account. */
  effort?: string;
  /** Verbatim delegation results to resend, absent if the chain had no deliveries. */
  redeliver?: Delivery;
}

/**
 * Collect delivered text from chain.origin through the last turn in reverse order. Skip turns containing only previously seen delegation IDs
 * already resent on account continuation. Throw on unreadable bodies or combined storage read limit overflow. Return undefined if none.
 */
export function chainDelivery(session: Session, turn: Turn, chain: TurnRecovery, fill: AccountContinueDeps['fill']): Delivery | undefined {
  const api = processes();
  const slots = api.recoveryCarried(session.turns.map(item =>
    Number(item.id === chain.origin) | (item.id === turn.id ? 2 : 0) | (item.delivery ? 4 : 0)));
  if (!slots.length) return undefined;
  const filled = fill(slots.map(i => session.turns[i])).reverse();
  const rows: number[] = [], tokens: number[] = [], names: string[] = [];
  const dictionary = new Map<string, number>();
  function add(id: string) {
    let token = dictionary.get(id);
    if (token === undefined) dictionary.set(id, token = dictionary.size);
    tokens.push(token);
    names.push(id);
  }
  for (const item of filled) {
    const delivery = item.delivery!;
    rows.push(tokens.length);
    delivery.delegationIds.forEach(add);
    rows.push(tokens.length);
    delivery.childIds?.forEach(add);
    rows.push(tokens.length, typeof delivery.text === 'string' ? delivery.text.length : 0);
  }
  const result = api.recoveryDelivery(rows, tokens, DELIVERY_IDS_MAX, DELIVERY_TEXT_MAX);
  if (result[0] === 1) throw new WireError(wire('wireWork.recovery.deliveryTextMissing'), '이 요청이 실은 위임 결과 글을 읽지 못해 다른 계정으로 넘기지 않았어.');
  if (result[0] !== 0) throw new WireError(wire('wireWork.recovery.deliveryTooLarge'), '다시 실을 위임 결과가 너무 커서 다른 계정으로 넘기지 않았어.');
  const ids: string[] = [], childIds: string[] = [], parts: string[] = [];
  for (let i = filled.length - 1; i >= 0; i--) {
    if (!result[2 + i]) continue;
    parts.push(filled[i].delivery!.text!);
    for (let j = rows[i * 4]; j < rows[i * 4 + 2]; j++) {
      const kind = result[2 + filled.length + j];
      if (kind === 1) ids.push(names[j]);
      if (kind === 2) childIds.push(names[j]);
    }
  }
  return { delegationIds: ids, chars: result[1], text: parts.join('\n\n'), ...(childIds.length ? { childIds } : {}) };
}

/** Run all continuation checks. Return effort and deliveries to resend or throw the reason. */
export function planAccountContinue(deps: AccountContinueDeps, session: Session, turn: Turn | undefined, account: string | null): AccountContinuePlan {
  if (!turn?.execution || !processes().recoveryEligible(session.turns.at(-1)?.id === turn.id, turn.status, turn.failure ?? '',
    !!session.temporary, !!turn.persistenceError, copiedTurn(turn))) throw new WireError(wire('wireWork.recovery.notLimitRequest'), '다른 계정으로 이어 갈 수 있는 사용 한도 요청이 아니야.');
  deps.assertIdle();
  const engine = turn.execution.engine;
  if ((turn.execution.account?.id ?? null) === account) throw new WireError(wire('wireWork.recovery.sameAccount'), '지금 쓰던 계정이야. 다른 계정을 골라 줘.');
  if (account) deps.assertPickable(account);
  deps.assertTargetReady(engine, account ?? undefined);
  const info = deps.infoOf(engine, account ?? undefined);
  // Report current quota exhaustion before starting. Allow accounts past reset time even if still marked usage-limit.
  if (info && decisionLimit(engine, account ?? undefined, info, 'blocksPicked', deps.creditUseOf(engine, account ?? undefined))) throw new WireError(wire('wireWork.recovery.accountLimited'), '고른 계정이 지금 사용 한도에 걸려 있어 이어 가지 않았어. 한도가 풀린 뒤 다시 눌러 줘.');
  // Preserve effort on the same engine and model. Report confirmed lack of support before starting without silently changing effort. Send unchanged if the model list is unknown.
  const effort = typeof turn.execution.effort === 'string' && turn.execution.effort ? turn.execution.effort : undefined;
  if (effort) {
    const efforts = listedModel(info?.models, turn.execution.model)?.efforts;
    if (!processes().recoveryEffort(effort, efforts?.map(item => item.value) ?? [])) {
      throw new WireError(wire('wireWork.recovery.effortUnsupported', { effort }), `새 계정에서는 원래 요청의 생각 강도 ${effort}을(를) 지원하지 않아. 강도를 바꾼 뒤 다시 보내 줘.`);
    }
  }
  const chain = deps.chainOf(turn);
  const redeliver = chainDelivery(session, turn, chain, deps.fill);
  const to: RecoveryTarget = { engine, model: turn.execution.model, ...(account ? { account } : {}) };
  return { turn, to, chain: redeliver ? { ...chain, deliverySlot: threadSlot(engine, account ?? undefined) } : chain,
    ...(effort ? { effort } : {}), ...(redeliver ? { redeliver } : {}) };
}

/** Cancel credit switching if settings or balance changed between scheduling and acceptance. */
export function recoveryCreditReady({ engine, account }: RecoveryTarget, deps: Pick<StartAccountDeps, 'accountReadiness' | 'defaultCreditUse' | 'engineInfo'>): boolean {
  if (!account) return decisionLimit(engine, undefined, deps.engineInfo(engine), 'canUseCredits', deps.defaultCreditUse(engine));
  const current = deps.accountReadiness(account);
  const input = Number(!!current) | (current?.blocked ? 2 : 0) | (current?.creditUse === true ? 4 : 0);
  const action = startRules()[320 + input];
  return !!action && decisionLimit(engine, account, current!.info, 'canUseCredits', action === 2);
}

/** During quota failover check remaining quota per engine before considering authorized credits. */
export function recoveryStep(settings: Pick<RecoverySettings, 'order'>, chain: TurnRecovery, turn: Turn, accounts: StartAccountDeps,
  canContinue: (target: RecoveryTarget) => boolean, available: (engine: EngineId, account: string | undefined, model: string) => boolean
): { target: RecoveryTarget } | { end: 'order-empty' | 'order-end' } {
  const exec = turn.execution!;
  const now = Date.now();
  if (turn.failure === 'usage-limit') {
    const plan = recoveryPlan(exec, settings.order, chain, now);
    const { data, rows } = plan;
    try {
      const targets = processes().recoveryTargets(data, rows.length, true, RATING_HEADER, RATING_ROW);
      for (let j = 0; j < targets.length; j += 3) {
        const i = targets[j], action = targets[j + 2];
        const { engine, model } = i ? settings.order[i - 1] : exec;
        const account = rows[i][targets[j + 1]].account;
        if (!available(engine, account, model) || !action) continue;
        const target: RecoveryTarget = action === 2 ? { engine, model, account, credit: true } : { engine, model, account };
        if (canContinue(target)) return { target };
      }
    } finally {
      rows.length = 0;
      plan.busy = false;
    }
    return { end: settings.order.length ? 'order-end' : 'order-empty' };
  }
  const plan = overloadPlan(settings.order, chain, now);
  try {
    const targets = processes().recoveryTargets(plan.data, settings.order.length, false, RATING_HEADER, RATING_ROW);
    for (let j = 0; j < targets.length; j += 2) {
      const i = targets[j];
      const { engine, model, account: requested } = settings.order[i];
      const account = targets[j + 1] ? chain.accounts[engine] ?? undefined : requested;
      // Overload fallback checks only accounts in the original order and never consumes credits.
      if (!available(engine, account, model)) continue;
      return { target: { engine, model, account } };
    }
  } finally {
    plan.busy = false;
  }
  return { end: settings.order.length ? 'order-end' : 'order-empty' };
}
