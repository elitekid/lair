// Shallow conversation copies for slot state without large bodies. Independent of the service object and leaves stored records untouched.
import type { ChildResult, ChildResultView, Compaction, Delegation, PendingRecovery, Session } from '../shared/contracts';
import type { RequestBudget } from '../shared/request-budget';
import type { QueuedRequest } from '../shared/queued-request';
import { budgetOf, childResultsOf, delegationsOf, queueOf, recoveryOf } from './live-copies';
import { redactProviderKeys, redactProviderKeysDeep } from './provider-accounts';
import { baseCandidate, followupRefusal, followupTarget, supersededIds, unknownCleared } from './delegation/followup';
import { delegationUsageTotal } from './delegation/usage';

/** Omit full delegation results, compaction summaries and child result text. Fetch via readDelegation and readCompaction on demand. Include only child character counts and short previews. */
export function bodylessParts(chosen: Session, pick?: { delegations: readonly Delegation[]; compactions: readonly Compaction[] }): { delegations?: Delegation[]; compactions?: Compaction[]; childResults?: ChildResultView[]; queue?: QueuedRequest[]; recovery?: PendingRecovery; budget?: RequestBudget } {
  const childResults = childResultsOf(chosen), queue = queueOf(chosen), recovery = recoveryOf(chosen), budget = budgetOf(chosen);
  // Build the set of IDs with successors once per conversation for linear delegation processing. Always evaluate lineage against the full source regardless of pick.
  const all = delegationsOf(chosen);
  const superseded = supersededIds(all ?? []);
  // When supplied, pick limits output to selected original objects from session-record-view.ts.
  return {
    ...(all ? { delegations: (pick?.delegations ?? all).map(source => {
      // Redact provider keys in displayed delegated commands. Preserve stored commands for execution.
      // Also redact card descriptions (task and description).
      let item = source;
      if (source.mode === 'command' && source.command) {
        const command = redactProviderKeys(source.command);
        const task = redactProviderKeys(source.task);
        const description = source.description ? redactProviderKeys(source.description) : source.description;
        if (command !== source.command || task !== source.task || description !== source.description) item = { ...source, command, task, ...(description !== undefined ? { description } : {}) };
      }
      // Redact the display directory and existing error fields for mobile conversion. Keep the original directory intact for execution and validation.
      if (source.mode === 'command') {
        const picked = { directory: item.directory, error: item.error, errorI18n: item.errorI18n, unknownReason: item.unknownReason, outputFileError: item.outputFileError, outputFileErrorI18n: item.outputFileErrorI18n, resultFileError: item.resultFileError };
        const clean = redactProviderKeysDeep(picked);
        const changed = Object.entries(clean).filter(([name, value]) => value !== picked[name as keyof typeof picked]);
        if (changed.length) item = { ...item, ...Object.fromEntries(changed) };
      }
      // Compute display-only usage totals and continuation eligibility before removing runs. Never persist them.
      // Only scheduled main application is visible here. Exclude running delegations anyway. Prefilter superseded entries to avoid repeated lineage scans.
      const total = delegationUsageTotal(item);
      const followable = !superseded.has(item.id) && item.status !== 'running'
        && !followupRefusal(chosen, item, { applying: item.mainApply?.state === 'scheduled', unknownCleared: unknownCleared(item), superseded });
      // Resolve display targets just as for continuation, including baseline candidate selection. Skip candidate replies to avoid restoring archived candidates.
      const target = followable ? followupTarget(item, baseCandidate(item, item.write?.attempts ?? []).chosen) : undefined;
      const shown: Pick<Delegation, 'usageTotal' | 'followupAllowed' | 'followupTarget'> = { ...(total && total.runs > 0 ? { usageTotal: total } : {}), ...(followable ? { followupAllowed: true as const } : {}),
        ...(target ? { followupTarget: target } : {}) };
      const hasResult = item.result !== undefined || Boolean(item.archived?.result);
      if (!hasResult && !item.activity && !item.runs) return Object.keys(shown).length ? { ...item, ...shown } : item;
      // Strip up to 300 activity details before cloning. Fetch via readDelegation on demand. Omit runs from UI and remote state but keep outcome.
      const { result: _result, activity: _activity, runs: _runs, ...rest } = item;
      // Omit runs but display separately recorded short completion criteria in the description in place of raw instructions.
      const contract = _runs?.at(-1)?.contract;
      const goal = contract?.doneSource === 'input' && contract.done[0]?.trim();
      if (item.mode !== 'command' && !item.description && goal) {
        rest.description = redactProviderKeys(goal).split('\n', 1)[0].slice(0, 32);
      }
      return { ...rest, ...(hasResult ? { hasResult: true } : {}), ...shown };
    }) } : {}),
    ...(chosen.compactions ? { compactions: (pick?.compactions ?? chosen.compactions).map(item => {
      if (item.summary === undefined) return item;
      const { summary, ...rest } = item;
      return { ...rest, summaryChars: summary.length, hasSummary: true };
    }) } : {}),
    // Put ChildResultView (chars and preview) in SessionView.childResults for slot state. The UI never reads text.
    ...(childResults ? { childResults: childResults.map(childView) } : {}),
    // Carried explicitly so the view does not depend on the caller spreading the stored conversation.
    ...(queue ? { queue } : {}),
    ...(recovery ? { recovery } : {}),
    ...(budget ? { budget } : {}),
  };
}

/** Convert a child result to display length and preview. */
function childView({ text, ...rest }: ChildResult): ChildResultView {
  return { ...rest, chars: text.length, preview: text.slice(0, 360) };
}
