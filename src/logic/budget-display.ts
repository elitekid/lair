// Desktop (src/renderer/budget-bar.ts) and mobile (src/remote/phone-chat-more.ts) share budget bar layout and next-request defaults.
// Return part kinds in display order. Callers supply localized labels and keys.
import type { BudgetPartKind, BudgetSize, BudgetUnit, RequestBudget } from '../shared/request-budget';

/** Omit limit for unlimited budgets and uncapped parts (tools, failures, retries). Time used and limit are in minutes. */
export interface BudgetPart {
  kind: BudgetPartKind;
  used: number;
  limit?: number;
}

export interface BudgetDisplay {
  /** Parts shown side by side in bar order. */
  parts: BudgetPart[];
  /** Tooltip-only parts in compact mode (tools and any retries). Empty in full mode. */
  hints: BudgetPart[];
}

/** Display minutes include accumulated runtime plus the interval from activeSince to now (a millisecond timestamp). */
export function budgetShownMinutes(budget: RequestBudget, now: number): number {
  const running = budget.activeSince ? Math.max(0, now - Date.parse(budget.activeSince)) : 0;
  return Math.floor((budget.used.activeMs + (Number.isFinite(running) ? running : 0)) / 60000);
}

/**
 * In full mode (stopped), append tool calls, failures and retries. Omit zero retries in both modes.
 * Otherwise append only failures and return tool calls and retries as hints.
 * Hide stored limits for unlimited budgets.
 */
export function budgetDisplayParts(budget: RequestBudget, full: boolean, now: number): BudgetDisplay {
  const { used, limits } = budget;
  const unlimited = budget.unlimited === true;
  const tools: BudgetPart = { kind: 'tools', used: used.tools };
  const failures: BudgetPart = { kind: 'failures', used: used.failures };
  const retries: BudgetPart = { kind: 'retries', used: used.retries };
  const extra: BudgetPart[] = [];
  if (full) extra.push(tools);
  if (used.failures > 0) extra.push(failures);
  if (full && used.retries > 0) extra.push(retries);
  const parts: BudgetPart[] = [
    { kind: 'time', used: budgetShownMinutes(budget, now), ...(unlimited ? {} : { limit: limits.timeMinutes }) },
    { kind: 'delegations', used: used.delegations, ...(unlimited ? {} : { limit: limits.delegations }) },
    { kind: 'commands', used: used.commands, ...(unlimited ? {} : { limit: limits.commands }) },
    { kind: 'reviews', used: used.reviews, ...(unlimited ? {} : { limit: limits.reviews }) },
    { kind: 'checks', used: used.checks, ...(unlimited ? {} : { limit: limits.checks }) },
    ...extra,
  ];
  if (full) return { parts, hints: [] };
  return { parts, hints: used.retries > 0 ? [tools, retries] : [tools] };
}

/** Default the next request to one unit, including before the first snapshot, unless settings specify 'unlimited'. */
export function budgetDefaultSize(unit: Pick<BudgetUnit, 'defaultUnlimited'> | undefined): BudgetSize {
  return unit?.defaultUnlimited ? 'unlimited' : 1;
}
