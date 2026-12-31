/**
 * Map six phone actions to the existing delegation-view and delegation-change requests on the PC.
 * The PC checks permissions, locks, conflicts, limits, stale versions and session ownership by looking up delegations by sessionId.
 * Inject only the required request functions to avoid a circular import with phone.ts.
 */
import type { DelegationApplyPreview, DelegationChangeResult, DelegationSteerText, Snapshot } from '../shared/contracts';
import { answerBytes } from './phone-shapes';

type Json = Record<string, unknown>;

/** view calls delegation-view for reads. change calls delegation-change and rejects read-only devices. */
export interface DelegationApplyHost {
  view(fields: Json): Promise<unknown>;
  change(fields: Json): Promise<unknown>;
}

export interface DelegationApplyArgs {
  sessionId: string;
  delegationId: string;
  attemptId?: string;
  version?: string;
  skipConflicts?: boolean;
}

/** delegation.applyPreview → PC delegation-view(action apply). */
export async function delegationApplyPreview(args: DelegationApplyArgs, host: Pick<DelegationApplyHost, 'view'>): Promise<Uint8Array> {
  const preview = await host.view({ kind: 'delegation-view', action: 'apply', sessionId: args.sessionId, delegationId: args.delegationId, attemptId: args.attemptId,
    ...(args.skipConflicts === true ? { skipConflicts: true } : {}) }) as DelegationApplyPreview;
  return answerBytes('delegationPreviewOf', preview);
}

/** Map mutation names to delegation-change actions on the PC. */
export const DELEGATION_CHANGE_ACTIONS = {
  'delegation.apply': 'apply',
  'delegation.scheduleApply': 'schedule-apply',
  'delegation.cancelSchedule': 'cancel-schedule',
  'delegation.discard': 'discard',
  'delegation.undo': 'undo',
} as const;
export type DelegationChangeAction = keyof typeof DELEGATION_CHANGE_ACTIONS;

/** apply, scheduleApply, cancelSchedule, discard and undo use delegation-change. The PC checks the unchanged applyPreview version on apply. */
export async function delegationChange(name: DelegationChangeAction, args: DelegationApplyArgs, host: Pick<DelegationApplyHost, 'change'>): Promise<Uint8Array> {
  const action = DELEGATION_CHANGE_ACTIONS[name];
  const base = { kind: 'delegation-change', action, sessionId: args.sessionId, delegationId: args.delegationId };
  const fields: Json = action === 'apply'
    ? { ...base, attemptId: args.attemptId, version: args.version, ...(args.skipConflicts === true ? { skipConflicts: true } : {}) }
    : action === 'schedule-apply' ? { ...base, attemptId: args.attemptId } : base;
  const result = await host.change(fields) as DelegationChangeResult;
  return answerBytes('delegationChangeOf', result);
}

/** Page size in UTF-16 code units for the full handoff text. The contract defines no text page size. */
export const DELEGATION_STEER_PAGE_CHARS = 32 * 1024;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * record.delegationSteer pages the text returned by delegation-steer-text. The PC handles lookup, assembly and the missing and estimated flags.
 * Move a UTF-16 offset back one unit if it splits a surrogate pair. Return the actual offset and, unless at the end, nextOffset.
 * Include delegation results verbatim, with paths visible as in record.delegation and record.delivery.
 */
export async function delegationSteerText(args: { sessionId: string; turnId: string; steerId: string; offset?: number }, host: Pick<DelegationApplyHost, 'view'>): Promise<Json> {
  const result = await host.view({ kind: 'delegation-steer-text', sessionId: args.sessionId, turnId: args.turnId, steerId: args.steerId }) as DelegationSteerText;
  const full = result.text;
  let start = Math.min(args.offset ?? 0, full.length);
  if (start > 0 && start < full.length && isLowSurrogate(full.charCodeAt(start)) && isHighSurrogate(full.charCodeAt(start - 1))) start -= 1;
  let end = Math.min(start + DELEGATION_STEER_PAGE_CHARS, full.length);
  if (end < full.length && isHighSurrogate(full.charCodeAt(end - 1)) && isLowSurrogate(full.charCodeAt(end))) end -= 1;
  const out: Json = { text: full.slice(start, end), blocks: result.blocks, offset: start };
  if (end < full.length) out.nextOffset = end;
  if (result.missing) out.missing = true;
  if (result.estimated) out.estimated = true;
  return out;
}

/** Host requests and errors for direct delegation, retry and command approval. change rejects read-only devices. phone.ts builds refusals. */
export interface DelegationDirectHost {
  /** PC requests delegate-direct, delegation-retry and delegation-approval. The first two return a Snapshot. */
  change(kind: string, fields: Json): Promise<unknown>;
  /** Read current session delegation IDs via remote-open in phone.ts before retrying to identify new records. */
  delegationIds(sessionId: string): Promise<string[]>;
  /** Negotiated version for projecting delegations. */
  contract: number;
  /** The PC accepted the request but the session snapshot lacks a new delegation. Reject instead of guessing its ID. */
  lost(): Error;
  /** Retry awaits command approval, so no new record exists yet. Answer on the original delegation's approval card (sourceDelegationId). */
  waiting(): Error;
}

export interface DelegationDirectArgs {
  sessionId: string;
  clientRequestId: string;
  task: string;
  target?: Json;
  role?: string;
  mode?: string;
  folder?: string;
  timeoutMinutes?: number;
  continue?: string;
}

/** delegation.direct calls delegate-direct. Match direct.clientRequestId in the session snapshot. Reusing the ID returns the same delegation. */
export async function delegationDirect(args: DelegationDirectArgs, host: DelegationDirectHost): Promise<Uint8Array> {
  const snapshot = await host.change('delegate-direct', { sessionId: args.sessionId, clientRequestId: args.clientRequestId, task: args.task,
    ...(args.target !== undefined ? { target: args.target } : {}), ...(args.role !== undefined ? { role: args.role } : {}), ...(args.mode !== undefined ? { mode: args.mode } : {}),
    ...(args.folder !== undefined ? { folder: args.folder } : {}), ...(args.timeoutMinutes !== undefined ? { timeoutMinutes: args.timeoutMinutes } : {}),
    ...(args.continue !== undefined ? { continue: args.continue } : {}) }) as Snapshot;
  const session = snapshot?.session;
  const found = session && session.id === args.sessionId ? (session.delegations ?? []).find(item => item.direct?.clientRequestId === args.clientRequestId) : undefined;
  if (!found) throw host.lost();
  return answerBytes('delegation-started', { head: { sessionId: args.sessionId, clientRequestId: args.clientRequestId }, contract: host.contract, item: found });
}

/** Serialize phone retries by (sessionId, delegationId). Remove each queue entry on completion. */
const retryTails = new Map<string, Promise<unknown>>();

/**
 * delegation.retry calls delegation-retry, which returns only a Snapshot without identifying the new ID.
 * Compare the session's delegation IDs from before retry with the returned delegations. Require exactly one new record in the original lineage (retryOf ?? id).
 * Call lost() for zero or multiple matches, including concurrent retries. Serialize phone retries of the same delegation here.
 * Pending approval on the original delegation means the command restart is waiting and no new record exists yet.
 */
export async function delegationRetry(args: { sessionId: string; delegationId: string }, host: DelegationDirectHost): Promise<Uint8Array> {
  const key = JSON.stringify([args.sessionId, args.delegationId]);
  const run = async (): Promise<Uint8Array> => {
    const before = new Set(await host.delegationIds(args.sessionId));
    const snapshot = await host.change('delegation-retry', { sessionId: args.sessionId, delegationId: args.delegationId }) as Snapshot;
    const session = snapshot?.session;
    const list = session && session.id === args.sessionId ? session.delegations ?? [] : [];
    const source = list.find(item => item.id === args.delegationId);
    if (!source) throw host.lost();
    if (source.pendingApproval) throw host.waiting();
    const origin = source.retryOf ?? source.id;
    const fresh = list.filter(item => !before.has(item.id) && (item.retryOf ?? item.id) === origin);
    if (fresh.length !== 1) throw host.lost();
    const created = fresh[0];
    return answerBytes('delegation-started', { head: { sessionId: args.sessionId, sourceDelegationId: args.delegationId }, contract: host.contract, item: created });
  };
  const previous = retryTails.get(key);
  const turn = (previous ?? Promise.resolve()).catch(() => undefined).then(run);
  retryTails.set(key, turn);
  try { return await turn; }
  finally { if (retryTails.get(key) === turn) retryTails.delete(key); }
}

/** delegation.approval calls delegation-approval. The PC throws for resolved or mismatched approvals. Success confirms only that the answer was applied. */
export async function delegationApproval(args: { sessionId: string; delegationId: string; approvalId: string; decision: 'accept' | 'decline' }, host: Pick<DelegationDirectHost, 'change'>): Promise<Json> {
  await host.change('delegation-approval', { sessionId: args.sessionId, delegationId: args.delegationId, approvalId: args.approvalId, decision: args.decision });
  return { sessionId: args.sessionId, delegationId: args.delegationId, approvalId: args.approvalId, decision: args.decision, status: 'applied' };
}
