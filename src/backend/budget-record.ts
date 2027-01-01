// Named writes to one owner's budget. The owner may be a private copy awaiting turn acceptance.
// Treat every read as frozen. Replace only the changed branches and leave saves and timers to the caller.
import { BUDGET_COUNT_KEYS } from '../shared/request-budget';
import type { BudgetCounter, BudgetEnd, BudgetLimits, BudgetOrigin, BudgetRef, BudgetSize, BudgetUnit, RequestBudget, WorkCard } from '../shared/request-budget';
import { budgetOf } from './live-copies';

export type BudgetSession = { id: string; budget?: RequestBudget };
export type ChargeWhat = { delegations?: number; commands?: number; reviews?: number; checks?: number; retries?: number };
const LIMIT_KEYS: readonly (keyof BudgetLimits)[] = ['timeMinutes', ...BUDGET_COUNT_KEYS];

export function current(owner: BudgetSession | undefined, ref: BudgetRef): RequestBudget | undefined {
  const budget = budgetOf(owner);
  return owner?.id === ref.sessionId && budget?.id === ref.budgetId ? budget : undefined;
}

export function open(owner: BudgetSession, ref: BudgetRef, origin: BudgetOrigin, openedAt: string, unit: BudgetUnit, size?: BudgetSize, follows?: string): void {
  if (owner.id !== ref.sessionId) return;
  const chosen = size ?? (unit.defaultUnlimited ? 'unlimited' : 1);
  const times = chosen === 'unlimited' ? 1 : chosen;
  owner.budget = {
    id: ref.budgetId, openedAt, origin, state: 'open',
    limits: { timeMinutes: unit.timeMinutes * times, delegations: unit.delegations * times, commands: unit.commands * times, reviews: unit.reviews * times, checks: unit.checks * times },
    ...(chosen === 'unlimited' ? { unlimited: true as const } : {}),
    used: { activeMs: 0, delegations: 0, commands: 0, reviews: 0, checks: 0, tools: 0, failures: 0, retries: 0 },
    ...(follows ? { follows } : {}),
  };
}

export function reopen(owner: BudgetSession, ref: BudgetRef): boolean {
  const budget = current(owner, ref);
  if (budget?.state !== 'closed' || budget.ended?.how !== 'quiet') return false;
  const { ended, ...rest } = budget;
  owner.budget = { ...rest, state: 'open' };
  return true;
}

export function close(owner: BudgetSession, ref: BudgetRef, how: BudgetEnd, at: string): void {
  const budget = current(owner, ref);
  if (budget) owner.budget = { ...budget, state: 'closed', ended: { how, at } };
}

/** Missing and closed budgets do not block. Reject the whole charge if any counter would exceed its limit. */
export function charge(owner: BudgetSession, ref: BudgetRef, what: ChargeWhat): BudgetCounter | undefined {
  const budget = current(owner, ref);
  if (!budget || budget.state === 'closed') return;
  if (budget.state === 'halted') return budget.halt?.reason ?? 'delegations';
  const used = { ...budget.used };
  for (const key of BUDGET_COUNT_KEYS) {
    const amount = what[key] ?? 0;
    used[key] += amount;
    if (!budget.unlimited && amount > 0 && used[key] > budget.limits[key]) return key;
  }
  used.retries += what.retries ?? 0;
  owner.budget = { ...budget, used };
}

export function note(owner: BudgetSession, ref: BudgetRef, key: 'tools' | 'failures'): void {
  const budget = current(owner, ref);
  if (budget) owner.budget = { ...budget, used: { ...budget.used, [key]: budget.used[key] + 1 } };
}

export function begin(owner: BudgetSession, ref: BudgetRef, since: number): void {
  const budget = current(owner, ref);
  if (budget) owner.budget = { ...budget, activeSince: new Date(since).toISOString() };
}

/** Omit elapsed time on startup to discard an unconfirmed interval. */
export function settle(owner: BudgetSession, ref: BudgetRef, elapsed?: number): void {
  const budget = current(owner, ref);
  if (!budget || (elapsed === undefined && budget.activeSince === undefined)) return;
  const { activeSince, ...next } = budget;
  if (elapsed !== undefined) next.used = { ...budget.used, activeMs: budget.used.activeMs + elapsed };
  owner.budget = next;
}

export function halt(owner: BudgetSession, ref: BudgetRef, reason: BudgetCounter, at: string, stopped: string[]): boolean {
  const budget = current(owner, ref);
  if (budget?.state !== 'open') return false;
  owner.budget = { ...budget, state: 'halted', halt: { reason, at, stoppedDelegationIds: [...stopped] } };
  return true;
}

export function extend(owner: BudgetSession, ref: BudgetRef, size: BudgetSize, unit: BudgetUnit): BudgetCounter | undefined {
  const budget = current(owner, ref);
  if (budget?.state !== 'halted') return;
  const { halt, ...next } = budget;
  if (size === 'unlimited') next.unlimited = true;
  else {
    next.limits = { ...budget.limits };
    for (const key of LIMIT_KEYS) next.limits[key] += size * unit[key];
  }
  owner.budget = { ...next, state: 'open' };
  return halt?.reason;
}

/** Unlike an extension, the send-time size only raises each limit to a minimum. */
export function raise(owner: BudgetSession, ref: BudgetRef, size: BudgetSize, unit: BudgetUnit): 'unlimited' | 'time' | 'counts' | undefined {
  const budget = current(owner, ref);
  if (!budget || budget.state === 'closed' || size === 1) return;
  if (size === 'unlimited') {
    if (budget.unlimited) return;
    owner.budget = { ...budget, unlimited: true };
    return 'unlimited';
  }
  const limits = { ...budget.limits };
  for (const key of LIMIT_KEYS) limits[key] = Math.max(limits[key], size * unit[key]);
  if (LIMIT_KEYS.every(key => limits[key] === budget.limits[key])) return;
  const reset = !budget.unlimited && limits.timeMinutes !== budget.limits.timeMinutes;
  owner.budget = { ...budget, limits };
  return reset ? 'time' : 'counts';
}

export function card(owner: BudgetSession, ref: BudgetRef, value: WorkCard, onlyIfEmpty = false): boolean {
  const budget = current(owner, ref);
  if (!budget || budget.state === 'closed' || (onlyIfEmpty && (budget.state !== 'open' || budget.card))) return false;
  owner.budget = { ...budget, card: value };
  return true;
}

export function startHumanRequest(owner: BudgetSession, ref: BudgetRef, clearCard: boolean): void {
  const budget = current(owner, ref);
  if (!budget || (!budget.autoContinue && !(clearCard && budget.card))) return;
  const { autoContinue, ...next } = budget;
  if (clearCard) delete next.card;
  owner.budget = next;
}

export function recordAutoContinue(owner: BudgetSession, ref: BudgetRef, value: RequestBudget['autoContinue']): boolean {
  const budget = current(owner, ref);
  if (!budget) return false;
  const { autoContinue, ...next } = budget;
  owner.budget = value ? { ...next, autoContinue: value } : next;
  return true;
}

export function stopAutoContinue(owner: BudgetSession, ref: BudgetRef, sessionId: string): boolean {
  const budget = current(owner, ref);
  if (budget?.state !== 'open') return false;
  const record = budget.autoContinue;
  if (record?.sessionId === sessionId) {
    if (record.stopped) return false;
    owner.budget = { ...budget, autoContinue: { ...record, stopped: true } };
  } else if (!record && budget.card?.state === 'working' && budget.card.by?.sessionId === sessionId) {
    owner.budget = { ...budget, autoContinue: { sessionId, userTurnId: '', count: 0, stopped: true } };
  } else return false;
  return true;
}
