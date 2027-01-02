import type { Delegation, EngineId, Session, SessionUsage, Turn, Usage } from '../../shared/contracts';
import type { DelegationUsageTotal } from '../../shared/delegation-types';
import type { RoleId } from '../../shared/role-policy';
import { copiedTurn } from '../../logic/records';
import { attemptAccount, attemptLive } from '../delegation-write';
import { delegationsOf } from '../live-copies';
import { RUNNING } from '../requests/common';
import { unreadFacts, type EngineTotals } from '../turn-facts';

/** One model execution counted consistently in delegation and conversation totals. */
type UsageExecution = { engine?: EngineId; account?: { id: string; name: string }; usage?: Usage | null; costUsd?: number };
/** Shared token and cost fields for conversation rows and delegation totals. */
type UsageTally = { known: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; cacheWriteTokens?: number; costUsd?: number; costKnown?: number };

/**
 * Visit each model run and return the active count. Skip commands. Include priorUsage before reassignment plus invoked write candidates or completed ordinary runs.
 * Count only write candidates that invoked workers. For legacy records without markers, count completion, usage, cost or actual model as evidence.
 * Candidates ending during copy setup cannot complete or report usage.
 */
function usageExecutions(item: Delegation, visit: (execution: UsageExecution, account?: UsageExecution['account']) => void): number {
  if (item.mode === 'command') return 0;
  if (item.mode !== 'write') {
    for (const prior of item.priorUsage ?? []) visit(prior, prior.account);
    if (item.status === 'running') return 1;
    visit(item, item.account);
    return 0;
  }
  let running = 0;
  for (const attempt of item.write?.attempts ?? []) {
    for (const prior of attempt.priorUsage ?? []) visit(prior, prior.account);
    if (attemptLive(attempt)) {
      if (attempt.workerStarted) running++;
    } else if (attempt.workerStarted || attempt.usage || attempt.costUsd !== undefined || attempt.engineModels?.length || attempt.status === 'completed') {
      visit(attempt, attemptAccount(item, attempt));
    }
  }
  return running;
}

/** Add known tokens and costs rounded to six decimal places for cost. Include reported cache writes only with withCacheWrite, absent from conversation rows. */
function addUsage(row: UsageTally, execution: { usage?: Usage | null; costUsd?: number }, withCacheWrite = false): void {
  if (execution.usage) {
    row.known++;
    row.inputTokens += execution.usage.inputTokens;
    row.cachedInputTokens += execution.usage.cachedInputTokens ?? 0;
    row.outputTokens += execution.usage.outputTokens;
    if (withCacheWrite && execution.usage.cacheWriteTokens !== undefined) row.cacheWriteTokens = (row.cacheWriteTokens ?? 0) + execution.usage.cacheWriteTokens;
  }
  if (execution.costUsd !== undefined) {
    row.costUsd = Math.round(((row.costUsd ?? 0) + execution.costUsd) * 1e6) / 1e6;
    row.costKnown = (row.costKnown ?? 0) + 1;
  }
}

/** Total delegation usage. Commands return undefined. Include cache writes only when reported. */
export function delegationUsageTotal(item: Delegation): DelegationUsageTotal | undefined {
  if (item.mode === 'command') return undefined;
  const total: DelegationUsageTotal = { runs: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  usageExecutions(item, execution => {
    total.runs++;
    addUsage(total, execution, true);
  });
  return total;
}

/**
 * Usage for list-delegations. Return null without reports and avoid estimates. runs counts model runs and known counts usage reports.
 * Return null for a cache read or write field missing from any usage report. Input includes cache reads and writes.
 */
export function delegationRowUsage(item: Delegation): { inputTokens: number; cachedInputTokens: number | null; cacheWriteTokens: number | null; outputTokens: number; runs: number; known: number } | null {
  let runs = 0, known = 0;
  let inputTokens: number | null = 0, outputTokens: number | null = 0;
  let cachedInputTokens: number | null = 0, cacheWriteTokens: number | null = 0;
  const running = usageExecutions(item, ({ usage }) => {
    runs++;
    if (!usage) return;
    known++;
    inputTokens = inputTokens === null || usage.inputTokens == null ? null : inputTokens + usage.inputTokens;
    outputTokens = outputTokens === null || usage.outputTokens == null ? null : outputTokens + usage.outputTokens;
    cachedInputTokens = cachedInputTokens === null || usage.cachedInputTokens == null ? null : cachedInputTokens + usage.cachedInputTokens;
    cacheWriteTokens = cacheWriteTokens === null || usage.cacheWriteTokens == null ? null : cacheWriteTokens + usage.cacheWriteTokens;
  });
  return known ? { inputTokens: inputTokens ?? 0, cachedInputTokens, cacheWriteTokens, outputTokens: outputTokens ?? 0, runs: runs + running, known } : null;
}

/**
 * Count one request and optionally update its engine row. Return undefined for requests excluded by usageOf.
 * Branched copies already count toward the original conversation.
 * Also use this function to add removed requests to canceledUsage when cancelling sends.
 */
export function usageRowOf(turn: Turn, rows?: Map<EngineId, SessionUsage['engines'][number]>): SessionUsage['engines'][number] | undefined {
  const engine = turn.execution?.engine;
  if (copiedTurn(turn)) return undefined;
  if (!engine || turn.dispatch === 'pending' || turn.interruption === 'app-exit' || RUNNING.has(turn.status)) return undefined;
  let row = rows?.get(engine);
  if (!row) {
    row = { engine, requests: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    rows?.set(engine, row);
  }
  row.requests++;
  if (turn.usage) {
    row.known++;
    row.inputTokens += turn.usage.inputTokens;
    row.cachedInputTokens += turn.usage.cachedInputTokens ?? 0;
    row.outputTokens += turn.usage.outputTokens;
  }
  if (turn.costUsd !== undefined) {
    // Round per request before rounding engine totals.
    const cost = Math.round(turn.costUsd * 1e6) / 1e6;
    row.costUsd = row.costUsd === undefined ? cost : Math.round((row.costUsd + cost) * 1e6) / 1e6;
    row.costKnown = (row.costKnown ?? 0) + 1;
  }
  return row;
}

/** Merge or create an engine row, rounding costs to six decimal places. */
export function addUsageRow(rows: Map<EngineId, SessionUsage['engines'][number]>, line: SessionUsage['engines'][number]): void {
  const row = rows.get(line.engine);
  if (!row) { rows.set(line.engine, { ...line }); return; }
  row.requests += line.requests;
  row.known += line.known;
  row.inputTokens += line.inputTokens;
  row.cachedInputTokens += line.cachedInputTokens;
  row.outputTokens += line.outputTokens;
  if (line.costUsd !== undefined) row.costUsd = Math.round(((row.costUsd ?? 0) + line.costUsd) * 1e6) / 1e6;
  if (line.costKnown !== undefined) row.costKnown = (row.costKnown ?? 0) + line.costKnown;
}

/**
 * Count completed requests sent to engines by conversation and engine. Track missing reports separately
 * from token totals without substituting zero. Include only costs attributed to individual requests.
 */
export function directUsageOf(session: Session): Pick<SessionUsage, 'engines'> {
  // Start with cancelled and deleted request usage to preserve totals after cancellation.
  const rows = new Map<EngineId, SessionUsage['engines'][number]>();
  for (const saved of session.canceledUsage ?? []) rows.set(saved.engine, { ...saved });
  const facts = unreadFacts(session);
  if (!facts) for (const turn of session.turns) usageRowOf(turn, rows);
  else for (const [engine, total] of Object.entries(facts.usage) as [EngineId, EngineTotals][]) {
    addUsageRow(rows, { engine, requests: total.requests, known: total.known, inputTokens: total.input, cachedInputTokens: total.cached, outputTokens: total.output,
      ...(total.costKnown ? { costUsd: total.costMicros / 1e6, costKnown: total.costKnown } : {}) });
  }
  return { engines: [...rows.values()] };
}

export function usageOf(session: Session): SessionUsage {
  const { engines } = directUsageOf(session);
  // Track delegation worker usage separately
  // by worker engine outside main engine totals.
  // Count retained model runs, using only candidates for writes and excluding commands.
  const byEngine = new Map<EngineId, NonNullable<SessionUsage['delegations']>[number]>();
  const byRole = new Map<RoleId | 'none', NonNullable<SessionUsage['delegationRoles']>[number]>();
  const byAccount = new Map<string, NonNullable<SessionUsage['delegationAccounts']>[number]>();
  for (const item of delegationsOf(session) ?? []) {
    // Share usageExecutions with delegationUsageTotal and group here by engine, role and account.
    usageExecutions(item, (execution, account) => {
      if (!execution.engine) return;
      const role = item.role ?? 'none';
      const engineRow = byEngine.get(execution.engine) ?? { engine: execution.engine, count: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      const roleRow = byRole.get(role) ?? { role, runs: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      const accountKey = `${execution.engine}\n${account?.id ?? ''}`;
      const accountRow = byAccount.get(accountKey) ?? { engine: execution.engine, ...(account ? { account: account.id, name: account.name } : {}),
        runs: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      engineRow.count++; roleRow.runs++; accountRow.runs++;
      for (const row of [engineRow, roleRow, accountRow]) addUsage(row, execution);
      byEngine.set(execution.engine, engineRow); byRole.set(role, roleRow); byAccount.set(accountKey, accountRow);
    });
  }
  const delegations = byEngine.size ? [...byEngine.values()] : undefined;
  const delegationRoles = byRole.size ? [...byRole.values()] : undefined;
  const delegationAccounts = byAccount.size ? [...byAccount.values()] : undefined;
  // Count handoff summary usage separately from engine totals.
  const made = (session.compactions ?? []).filter(item => item.kind === 'summary' && item.status === 'completed' && !item.restart?.reusedId && !item.restart?.newWork);
  let summaries: SessionUsage['summaries'];
  if (made.length) {
    summaries = { count: made.length, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    for (const item of made) {
      if (item.usage) {
        summaries.known++;
        summaries.inputTokens += item.usage.inputTokens;
        summaries.cachedInputTokens += item.usage.cachedInputTokens ?? 0;
        summaries.outputTokens += item.usage.outputTokens;
      }
      if (item.costUsd !== undefined) {
        summaries.costUsd = Math.round(((summaries.costUsd ?? 0) + item.costUsd) * 1e6) / 1e6;
        summaries.costKnown = (summaries.costKnown ?? 0) + 1;
      }
    }
  }
  return { engines, compactions: (session.compactions ?? []).filter(item => item.status === 'completed' && item.kind !== 'summary').length,
    ...(delegations ? { delegations } : {}), ...(delegationRoles ? { delegationRoles } : {}), ...(delegationAccounts ? { delegationAccounts } : {}), ...(summaries ? { summaries } : {}) };
}
