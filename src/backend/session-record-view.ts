// Select and format delegation and compaction records for conversation state using only required values.
// Select from original arrays before cloning or stripping bodies. Preserve stored records and order.
import type { Compaction, Delegation, Session, Turn } from '../shared/contracts';
import { RECORD_VIEW_RECENT_RESULTS, RESULT_AREA_MODES, type RecordScopeRequest } from '../shared/turn-diff';
import { TASK_PREVIEW_CHARS, type DelegationViewLookups } from './delegation-texts';
import { writeApplyWaiting } from './delegation-write';
import { redactProviderKeys } from './provider-accounts';
import { bodylessParts } from './session-view';

/** Selected entries retain object identity. counts reports original totals. */
export interface RecordPick { delegations: Delegation[]; compactions: Compaction[]; counts: { delegations: number; compactions: number; anchor?: [string, string] } }

/** External lookups for delegation display live in delegation-texts, shared with detail snapshots to avoid circular imports. */
export type { DelegationViewLookups } from './delegation-texts';

const timeOf = (at: string | undefined): number => { const value = at ? Date.parse(at) : NaN; return Number.isNaN(value) ? -Infinity : value; };

/**
 * For recordScope 'view', include delegations matching any of these conditions.
 * Include delegations for visible turns, direct or unfinished delegations, and those referenced by queues, visible deliveries or steering.
 * Also include possible parent deliveries (broader than UI awaitingParent) and recent results automatically read by the results area.
 */
function pickDelegations(all: readonly Delegation[], shown: readonly Turn[], queue: Session['queue'], hasPendingApproval: (id: string) => boolean): Delegation[] {
  const visible = new Set(shown.map(turn => turn.id));
  // Delegation IDs referenced by queue entries or visible turns' delivery and steers.
  const pointed = new Set<string>();
  for (const entry of queue ?? []) for (const id of entry.delivery ?? []) pointed.add(id);
  for (const turn of shown) {
    for (const id of turn.delivery?.delegationIds ?? []) pointed.add(id);
    for (const steer of turn.steers ?? []) for (const id of steer.delivery ?? []) pointed.add(id);
  }
  // Match UI hasResultArea by selecting the most recently completed research, generation and verification delegations with results.
  const modes: readonly string[] = RESULT_AREA_MODES;
  const latest: Delegation[] = [];
  const times: number[] = [];
  for (const item of all) {
    if (item.status !== 'completed' || !modes.includes(item.mode) || !item.completedAt || (item.result === undefined && !item.archived?.result)) continue;
    const time = timeOf(item.completedAt);
    let index = times.length;
    // Preserve original order on ties, including pairs of invalid times.
    while (index > 0 && times[index - 1] < time) index--;
    if (index >= RECORD_VIEW_RECENT_RESULTS) continue;
    latest.splice(index, 0, item);
    times.splice(index, 0, time);
    if (latest.length > RECORD_VIEW_RECENT_RESULTS) {
      latest.pop();
      times.pop();
    }
  }
  const recent = new Set(latest.map(item => item.id));
  return all.filter(item => {
    if (visible.has(item.turnId) || item.origin === 'direct' || item.status === 'running' || pointed.has(item.id) || recent.has(item.id)) return true;
    // Include undelivered completions or corrections, scheduled main application and pending command approvals.
    return !item.deliveredTurnId || (Boolean(item.correctedAt) && !item.correctionDeliveredTurnId)
      || item.mainApply?.state === 'scheduled' || hasPendingApproval(item.id);
  });
}

/**
 * For recordScope 'view', include compactions matching any of these conditions.
 * Include records after visible turns, active records, missing or unlinked turns (shown last), the last entry and latest completion.
 * Include all completed fresh starts at the latest position and reusable summaries covering the last turn.
 * The status bar's post-measurement compaction check uses only records within visible turns, requiring no extras.
 */
function pickCompactions(all: readonly Compaction[], shown: readonly Turn[], allTurns: readonly Turn[]): Compaction[] {
  const visible = new Set(shown.map(turn => turn.id));
  const position = new Map(allTurns.map((turn, index) => [turn.id, index]));
  const lastTurnId = allTurns.at(-1)?.id;
  let restartAt = -1;
  for (const item of all) {
    const at = item.restart && item.status === 'completed' && item.afterTurnId ? position.get(item.afterTurnId) ?? -1 : -1;
    if (at > restartAt) restartAt = at;
  }
  let latest: Compaction | undefined;
  for (const item of all) if (item.completedAt && (!latest || timeOf(item.completedAt) > timeOf(latest.completedAt))) latest = item;
  const last = all.at(-1);
  return all.filter(item => {
    if (item === last || item === latest || item.status === 'running') return true;
    if (!item.afterTurnId || !position.has(item.afterTurnId) || visible.has(item.afterTurnId)) return true;
    if (restartAt >= 0 && item.restart && item.status === 'completed' && position.get(item.afterTurnId) === restartAt) return true;
    return item.kind === 'summary' && item.status === 'completed' && lastTurnId !== undefined && (item.coversTurnId === lastTurnId || item.afterTurnId === lastTurnId);
  });
}

/** Accept 'view' as is. Copy { anchor: [a, b] } only for two nonempty strings of at most 200 characters each. Otherwise default to full scope. */
export function readRecordScope(value: unknown): RecordScopeRequest | undefined {
  if (value === 'view') return 'view';
  if (typeof value !== 'object' || value === null) return undefined;
  const anchor = (value as { anchor?: unknown }).anchor;
  if (!Array.isArray(anchor) || anchor.length !== 2) return undefined;
  const [a, b] = anchor as unknown[];
  const ok = (item: unknown): item is string => typeof item === 'string' && item.length > 0 && item.length <= 200;
  return ok(a) && ok(b) ? { anchor: [a, b] } : undefined;
}

/**
 * Select delegations and compactions by recordScope. shown is this response's turn window and allTurns covers the conversation.
 * For an earlier range, locate its inclusive endpoints in allTurns and combine it with shown. If missing, use 'view' behavior and omit counts.anchor.
 */
export function pickRecords(session: Pick<Session, 'delegations' | 'compactions' | 'queue'>, shown: readonly Turn[], allTurns: readonly Turn[], hasPendingApproval: (id: string) => boolean, scope: RecordScopeRequest = 'view'): RecordPick {
  const delegations = session.delegations ?? [], compactions = session.compactions ?? [];
  let visible = shown;
  let anchor: [string, string] | undefined;
  if (typeof scope === 'object') {
    const [a, b] = scope.anchor;
    const from = allTurns.findIndex(turn => turn.id === a), to = allTurns.findIndex(turn => turn.id === b);
    if (from >= 0 && to >= 0 && from <= to) { visible = [...shown, ...allTurns.slice(from, to + 1)]; anchor = [a, b]; }
  }
  return { delegations: pickDelegations(delegations, visible, session.queue, hasPendingApproval), compactions: pickCompactions(compactions, visible, allTurns),
    counts: { delegations: delegations.length, compactions: compactions.length, ...(anchor ? { anchor } : {}) } };
}

/** Format clones only. Replace full results with hasResult, include progress and pending approvals, and limit instructions to 300 characters and candidate replies to 1000. */
export function slimDelegations(items: Delegation[], lookups: DelegationViewLookups): void {
  for (const item of items) {
    if (item.result !== undefined || item.archived?.result) item.hasResult = true;
    delete item.result;
    const live = item.status === 'running' ? lookups.progress(item.id) : undefined;
    if (live) item.progress = live;
    const waiting = lookups.pendingApproval(item.id);
    if (waiting) item.pendingApproval = { id: waiting.id, command: redactProviderKeys(waiting.command), cwd: redactProviderKeys(waiting.cwd), reason: redactProviderKeys(waiting.reason), at: waiting.at };
    if (writeApplyWaiting(item)) item.applyWaiting = true;
    if (item.task.length > TASK_PREVIEW_CHARS) item.task = item.task.slice(0, TASK_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    // Include only the start of write delegation worker replies. Stored replies are already capped at 10,000 characters.
    for (const attempt of item.write?.attempts ?? []) if (attempt.reply && attempt.reply.length > 1000) attempt.reply = attempt.reply.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
  }
}

/** Format cloned compactions only. Replace full summaries with character counts and hasSummary. */
export function slimCompactions(items: Compaction[]): void {
  for (const item of items) {
    if (item.summary === undefined) continue;
    item.summaryChars = item.summary.length;
    delete item.summary;
    item.hasSummary = true;
  }
}

/**
 * Return delegations (turnId) and compactions (afterTurnId) for the requested IDs using the conversation state sequence of stripping bodies, cloning and formatting. Preserve originals.
 */
export function recordsOfTurns(owner: Session, wanted: ReadonlySet<string>, lookups: DelegationViewLookups): { delegations: Delegation[]; compactions: Compaction[] } {
  const picked = { delegations: (owner.delegations ?? []).filter(item => wanted.has(item.turnId)), compactions: (owner.compactions ?? []).filter(item => item.afterTurnId !== undefined && wanted.has(item.afterTurnId)) };
  const bodyless = bodylessParts(owner, picked);
  const { delegations, compactions } = structuredClone({ delegations: bodyless.delegations ?? [], compactions: bodyless.compactions ?? [] });
  slimDelegations(delegations, lookups);
  slimCompactions(compactions);
  return { delegations, compactions };
}
