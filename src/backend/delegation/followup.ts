// Follow-up decisions receive dependencies through FollowupDeps without importing services or storage.
// Model text lives in texts.ts. Compute refusal codes, lineage and new record values here.
import type { Session } from '../../shared/contracts';
import type { EngineId } from '../../shared/core-types';
import { FIRST_ATTEMPT, FOLLOWUP_LIMIT, type Delegation, type DelegationAttempt, type WorkerReport } from '../../shared/delegation-types';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import { wire, WireError, type WireText } from '../../shared/i18n/wire';
import { applicableCandidate, attemptAccount } from '../delegation-write';
import { DEFAULT_ACCOUNT } from '../role-policy-resolve';
import { DELEGATION_TEXT } from './texts';

export type FollowupRefusal = 'followup-not-found' | 'followup-fixed' | 'followup-mode' | 'followup-superseded' | 'followup-busy' | 'write-pending' | 'chain-limit';

/** Fixed fields incompatible with continue. */
const FIXED_FIELDS = ['role', 'mode', 'target', 'folder', 'directory', 'command'] as const;
/** ID prefix length for lookup. */
const SHORT_ID_CHARS = 8;

/** Resolve continue by full ID or eight-character prefix within this conversation. Treat ambiguous prefixes as missing. */
export function resolveFollowup(session: Pick<Session, 'delegations'>, ref: string): { item: Delegation } | { code: 'followup-not-found' } {
  if (typeof ref !== 'string') return { code: 'followup-not-found' };
  const wanted = ref.trim();
  if (!wanted) return { code: 'followup-not-found' };
  const list = session.delegations ?? [];
  const exact = list.find(item => item.id === wanted);
  if (exact) return { item: exact };
  if (wanted.length !== SHORT_ID_CHARS) return { code: 'followup-not-found' };
  const matched = list.filter(item => item.id.startsWith(wanted));
  return matched.length === 1 ? { item: matched[0] } : { code: 'followup-not-found' };
}

/** True if continue tries to set role, mode, target, folder, directory or command. Repeating the earlier role or mode changes nothing. */
function fixedFieldsGiven(args: Record<string, unknown>, prev: Pick<Delegation, 'role' | 'mode'>): boolean {
  return FIXED_FIELDS.some(key => {
    const value = args[key];
    if (value === undefined || value === null || ((key === 'role' || key === 'mode') && value === prev[key])) return false;
    return typeof value === 'string' ? value.trim() !== '' : true;
  });
}

/** Retry lineage starts at retryOf or the record's own ID. */
const originOf = (item: Pick<Delegation, 'id' | 'retryOf'>): string => item.retryOf ?? item.id;

/** Return the original ID and one more than the highest attempt number in its lineage. */
export function nextAttempt(list: readonly Delegation[], prior: Delegation): { attempt: number; retryOf: string } {
  const origin = originOf(prior);
  const largest = list.filter(entry => originOf(entry) === origin).reduce((top, entry) => Math.max(top, entry.attempt ?? FIRST_ATTEMPT), FIRST_ATTEMPT);
  return { attempt: Math.max(largest, prior.attempt ?? FIRST_ATTEMPT) + 1, retryOf: origin };
}

/**
 * Initialize retries with the original ID and attempt number. Carry forward follow-up lineage without incrementing or resetting it.
 * Compute the number synchronously at creation after awaits using current records and the previous ID to avoid duplicates. Return undefined if missing.
 */
export interface RetryLineage { attempt: number; retryOf: string; followupOf?: string; followupCount?: number }
export function retryLineage(list: readonly Delegation[], earlierId: string | undefined): RetryLineage | undefined {
  const earlier = earlierId === undefined ? undefined : list.find(entry => entry.id === earlierId);
  if (!earlier) return undefined;
  return { ...nextAttempt(list, earlier), ...(earlier.followupOf !== undefined ? { followupOf: earlier.followupOf } : {}),
    ...(earlier.followupCount !== undefined ? { followupCount: earlier.followupCount } : {}) };
}

/**
 * Find superseded IDs. A successor of X references X via followupOf or has a higher attempt in the same lineage (retryOf ?? id).
 * Scan twice using lineage and attempt because retryOf references the original delegation directly.
 */
export function supersededIds(list: readonly Delegation[]): Set<string> {
  const superseded = new Set<string>();
  const top = new Map<string, number>();
  for (const entry of list) {
    if (entry.followupOf !== undefined) superseded.add(entry.followupOf);
    top.set(originOf(entry), Math.max(top.get(originOf(entry)) ?? 0, entry.attempt ?? FIRST_ATTEMPT));
  }
  for (const entry of list) if ((top.get(originOf(entry)) ?? 0) > (entry.attempt ?? FIRST_ATTEMPT)) superseded.add(entry.id);
  return superseded;
}

/** Find the latest record across follow-ups and retries. Track visited IDs to terminate on cycles in stored data. */
export function latestInLineage(session: Pick<Session, 'delegations'>, item: Delegation, superseded?: ReadonlySet<string>): Delegation {
  const list = session.delegations ?? [];
  const done = superseded ?? supersededIds(list);
  const seen = new Set<string>([item.id]);
  let latest = item;
  while (done.has(latest.id)) {
    const from = latest;
    const next = list.find(other => !seen.has(other.id) && (other.followupOf === from.id || (originOf(other) === originOf(from) && (other.attempt ?? FIRST_ATTEMPT) > (from.attempt ?? FIRST_ATTEMPT))));
    if (!next) return latest;
    seen.add(next.id);
    latest = next;
  }
  return latest;
}

/** Check for an applicable candidate with changes using settleWriteRecord's applicableCandidate criteria. */
const hasChangedCandidate = (item: Pick<Delegation, 'write'>): boolean => (item.write?.attempts ?? []).some(applicableCandidate);

/**
 * Return the first follow-up refusal reason or undefined.
 * live adds runtime facts. applying tracks main application and unknownCleared indicates verified process absence or human confirmation.
 * Pass a shared supersededIds set when checking multiple records in a conversation view. Otherwise compute it here.
 */
export function followupRefusal(session: Pick<Session, 'delegations'>, item: Delegation, live: { applying: boolean; unknownCleared: boolean; superseded?: ReadonlySet<string> }): { code: FollowupRefusal; latest?: string } | undefined {
  if (item.mode === 'command') return { code: 'followup-mode' };
  const superseded = live.superseded ?? supersededIds(session.delegations ?? []);
  if (superseded.has(item.id)) return { code: 'followup-superseded', latest: latestInLineage(session, item, superseded).id };
  if (item.status === 'running' || live.applying) return { code: 'followup-busy' };
  if (item.status === 'unknown' && !live.unknownCleared) return { code: 'followup-busy' };
  // Like retryReapRefusal, block if a failed cleanup left a copy even after another candidate was applied.
  if (item.mode === 'write' && ((hasChangedCandidate(item) && !item.write?.outcome) || keptReapFailed(item))) return { code: 'write-pending' };
  if ((item.followupCount ?? 0) >= FOLLOWUP_LIMIT) return { code: 'chain-limit' };
  return undefined;
}

/** Lineage fields for a new follow-up. */
export function followupFields(prev: Delegation): { followupOf: string; followupCount: number } {
  return { followupOf: prev.id, followupCount: (prev.followupCount ?? 0) + 1 };
}

/** Format a model-facing refusal preserving its leading code. */
export function followupRefusalText(refusal: { code: FollowupRefusal; latest?: string }, language: InstructionLanguage): string {
  const text = engineText(DELEGATION_TEXT.refuse, language);
  switch (refusal.code) {
    case 'followup-fixed': return text.followupFixed;
    case 'followup-mode': return text.followupMode;
    case 'followup-superseded': return text.followupSuperseded((refusal.latest ?? '').slice(0, SHORT_ID_CHARS));
    case 'followup-busy': return text.followupBusy;
    case 'write-pending': return text.writePending;
    case 'chain-limit': return text.chainLimit(FOLLOWUP_LIMIT);
    case 'followup-not-found': return text.followupNotFound;
  }
}

/** Localize direct follow-up refusals via wireWork.followup.<code> in src/shared/i18n/wire-work.ts. */
export function followupRefusalWire(refusal: { code: FollowupRefusal; latest?: string }): WireText {
  switch (refusal.code) {
    case 'followup-fixed': return wire('wireWork.followup.followup-fixed');
    case 'followup-mode': return wire('wireWork.followup.followup-mode');
    case 'followup-superseded': return wire('wireWork.followup.followup-superseded', { id: (refusal.latest ?? '').slice(0, SHORT_ID_CHARS) });
    case 'followup-busy': return wire('wireWork.followup.followup-busy');
    case 'write-pending': return wire('wireWork.followup.write-pending');
    case 'chain-limit': return wire('wireWork.followup.chain-limit', { limit: FOLLOWUP_LIMIT });
    case 'followup-not-found': return wire('wireWork.followup.followup-not-found');
  }
}

/** Previous report input for carryReport in contract.ts. */
export interface FollowupCarryInput { body: string; reportState: 'structured' | 'unstructured' | 'empty'; report?: WorkerReport }

/** Service dependencies for follow-ups. */
export interface FollowupDeps {
  language: InstructionLanguage;
  /** Direct human requests throw localized WireError refusals. AI tools receive model-facing text. */
  direct?: boolean;
  /** Look up the current conversation on each call to avoid stale references after awaits. */
  session(): Session | undefined;
  /** Check service progress for active execution or application to the main workspace. */
  applying(item: Delegation): boolean;
  /** Repeat the retry process check for an unknown outcome. */
  recheckUnknown(): Promise<void>;
  /** Read delegation results from the table when archived. */
  readBody(item: Delegation): string;
  /** Delegation with archived candidate answers restored. */
  view(item: Delegation): Delegation;
  /** Inject carryReport because contract.ts imports this module. */
  carry(prev: FollowupCarryInput, language: InstructionLanguage): string;
}

/** Approved follow-up args inherit mode, folder, role and target. Recheck gate synchronously just before creation for refusal text or undefined. */
export interface FollowupPlan { prev: Delegation; args: Record<string, unknown>; carry: string; baseline?: string; ignoredNotice?: string; gate(): string | undefined }

/**
 * Resolve the conversation and previous delegation anew via deps.session on each eligibility check.
 * Check missing, command mode, superseded, running/applying/unverified, unresolved write and count limit in order (followupRefusal).
 */
export function checkFollowup(deps: FollowupDeps, ref: unknown): { refuse: string } | { prev: Delegation; session: Session } {
  const session = deps.session();
  const found = session ? resolveFollowup(session, ref as string) : undefined;
  if (!session || !found || 'code' in found) return refused(deps, { code: 'followup-not-found' });
  const prev = found.item;
  const refusal = followupRefusal(session, prev, { applying: deps.applying(prev), unknownCleared: unknownCleared(prev) });
  return refusal ? refused(deps, refusal) : { prev, session };
}

/**
 * As with retries, unknown outcomes require confirmed process absence or human confirmation (unknownReleasedAt). Writes skip this check.
 * Use stored values only. Execution awaits recheckUnknown first while conversation views skip rechecking.
 */
export function unknownCleared(item: Pick<Delegation, 'mode' | 'unknownReleasedAt' | 'unknownProcess'>): boolean {
  return item.mode === 'write' || Boolean(item.unknownReleasedAt) || item.unknownProcess === 'gone';
}

/** Throw a localized WireError with error.code for direct requests or return model-facing text for AI tools. */
function refused(deps: Pick<FollowupDeps, 'direct' | 'language'>, refusal: { code: FollowupRefusal; latest?: string }): { refuse: string } {
  if (deps.direct) throw new WireError(followupRefusalWire(refusal), undefined, refusal.code);
  return { refuse: followupRefusalText(refusal, deps.language) };
}

/**
 * Use the applied write candidate or candidate 1 if discarded or unapplied. applied indicates selection of the applied candidate.
 * Read delegations have no baseline candidate.
 */
export function baseCandidate(prev: Pick<Delegation, 'mode' | 'write'>, attempts: readonly DelegationAttempt[]): { chosen?: DelegationAttempt; applied: boolean } {
  if (prev.mode !== 'write') return { applied: false };
  const outcome = prev.write?.outcome;
  const applied = outcome?.kind === 'applied' ? attempts.find(attempt => attempt.id === outcome.attemptId) : undefined;
  return { chosen: applied ?? attempts[0], applied: applied !== undefined };
}

/**
 * Use the last run's target after any reassignment. For writes use baseCandidate's target and effort, falling back to delegation effort.
 * Explicitly mark default accounts because omission inherits the main account when engines match.
 * prepareFollowup and the followupTarget view share this logic. Callers select the baseline with baseCandidate.
 */
export function followupTarget(prev: Delegation, candidate: DelegationAttempt | undefined): { engine: EngineId; model: string; effort?: string; speed?: string; account: string } | undefined {
  const last = prev.runs?.at(-1);
  const from = candidate ?? last ?? prev;
  const engine = from.engine, model = from.model;
  if (!engine || !model) return undefined;
  const effort = candidate ? candidate.effort ?? prev.effort : (last ?? prev).effort;
  // Preserve candidate speed even when absent. Only without a candidate use last-run or delegation speed.
  const speed = candidate ? candidate.speed : (last ?? prev).speed;
  const account = candidate ? attemptAccount(prev, candidate) : (last ?? prev).account;
  return { engine, model, ...(effort ? { effort } : {}), ...(speed ? { speed } : {}), account: account?.id ?? DEFAULT_ACCOUNT };
}

/**
 * Resolve new delegation inputs. Reject fixed fields and await process rechecks for unknown outcomes.
 * After the last await, refresh the conversation and previous delegation and evaluate synchronously to avoid interleaving.
 * Call plan.gate() again immediately before creation because folder validation awaits in between.
 */
export async function prepareFollowup(deps: FollowupDeps, args: Record<string, unknown>): Promise<{ refuse: string } | { plan: FollowupPlan }> {
  const early = deps.session();
  const first = early ? resolveFollowup(early, args.continue as string) : undefined;
  if (first && 'item' in first && first.item.status === 'unknown' && first.item.mode !== 'write' && !first.item.unknownReleasedAt) await deps.recheckUnknown();
  const checked = checkFollowup(deps, args.continue);
  if ('refuse' in checked) return checked;
  const { prev } = checked;
  if (fixedFieldsGiven(args, prev)) return refused(deps, { code: 'followup-fixed' });

  const text = engineText(DELEGATION_TEXT.followup, deps.language);
  const outcome = prev.write?.outcome;
  let carryInput: FollowupCarryInput;
  let baseline: string | undefined;
  let chosen: DelegationAttempt | undefined;
  if (prev.mode === 'write') {
    // Use the applied candidate or candidate 1 after discard or no application. Carry its final or partial answer as unstructured for writes.
    const base = baseCandidate(prev, deps.view(prev).write?.attempts ?? []);
    chosen = base.chosen;
    carryInput = { body: chosen?.reply ?? chosen?.partialReply ?? '', reportState: 'unstructured' };
    if (chosen && outcome) baseline = text.baseline(chosen.index, base.applied);
  } else {
    const run = prev.runs?.at(-1);
    carryInput = { body: deps.readBody(prev), reportState: run?.reportState === 'structured' && run.report ? 'structured' : run?.reportState === 'empty' ? 'empty' : 'unstructured',
      ...(run?.report ? { report: run.report } : {}) };
  }
  const target = followupTarget(prev, chosen);
  // Inherit mode, folder, role and target. Standard delegation reports current policy or readiness failures without substituting another target.
  const planned: Record<string, unknown> = { task: args.task, mode: prev.mode, folder: prev.directory, ...(prev.role ? { role: prev.role } : {}), ...(target ? { target } : {}) };
  const carriedFields = ['done', 'returns', 'timeoutMinutes', 'attempts'];
  for (const key of carriedFields) if (args[key] !== undefined) planned[key] = args[key];
  const ignored = Object.keys(args).filter(key => key !== 'continue' && key !== 'task' && !carriedFields.includes(key) && !(FIXED_FIELDS as readonly string[]).includes(key));
  const ignoredNotice = ignored.length ? engineText({
    ko: /* i18n-keep: Sentence returned as an AI tool result */ `continue에서는 task, done, returns, timeoutMinutes, attempts만 사용합니다. 무시한 필드: ${ignored.join(', ')}.`,
    en: `With continue, only task, done, returns, timeoutMinutes and attempts are used. Ignored: ${ignored.join(', ')}.`,
  }, deps.language) : undefined;
  return { plan: { prev, args: planned, carry: deps.carry(carryInput, deps.language), ...(baseline ? { baseline } : {}), ignoredNotice,
    gate: () => { const again = checkFollowup(deps, prev.id); return 'refuse' in again ? again.refuse : undefined; } } };
}

/** Reject retries for live or unverified processes. Return undefined after confirmed absence or human clearance (unknownCleared). */
export function retryUnknownRefusal(item: Pick<Delegation, 'mode' | 'unknownReleasedAt' | 'unknownProcess'>): WireText | undefined {
  if (unknownCleared(item)) return undefined;
  const alive = item.unknownProcess === 'alive';
  return wire(item.mode === 'command' ? (alive ? 'wireWork.retry.unknownAlive' : 'wireWork.retry.unknownUnchecked')
    : (alive ? 'wireWork.retry.unknownWorkerAlive' : 'wireWork.retry.unknownWorkerUnchecked'));
}

/** Check for a remaining reapFailed write copy where surviving processes could still run. */
function keptReapFailed(item: Pick<Delegation, 'write'>): boolean {
  return Boolean(item.write?.attempts.some(attempt => attempt.reapFailed && attempt.place));
}

/** Reject retries while a failed cleanup leaves a write copy. Return undefined after discard removes it. */
export function retryReapRefusal(item: Pick<Delegation, 'mode' | 'write'>): WireText | undefined {
  return item.mode === 'write' && keptReapFailed(item) ? wire('wireWork.retry.reapFailed') : undefined;
}

/** Remaining follow-ups. Command mode allows zero. */
export function remainingFollowups(item: Pick<Delegation, 'followupCount' | 'mode'>): number {
  if (item.mode === 'command') return 0;
  return Math.max(0, FOLLOWUP_LIMIT - (item.followupCount ?? 0));
}
