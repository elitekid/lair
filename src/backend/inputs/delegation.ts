// Validate seven delegation requests. Schemas check shape via fits and readers build results.
import * as v from 'valibot';
import type { WorkerMode } from '../../shared/contracts';
import { ROLE_IDS, type RoleId } from '../../shared/role-policy';
import { WireError } from '../../shared/i18n/wire';
import { parseDelegateTarget } from '../role-policy-resolve';
import { filePathOrEmptySchema, fits, idSchema, rejectInput, type InputReaders } from './common';

type DelegationInputKind = 'stop-delegation' | 'delegation-approval' | 'delegation-retry' | 'delegation-release' | 'delegate-direct' | 'delegation-view'
  | 'delegation-change' | 'delegation-steer-text';

const delegationRefSchema = v.object({ sessionId: idSchema, delegationId: idSchema });
const delegationApprovalSchema = v.object({
  sessionId: idSchema,
  delegationId: idSchema,
  approvalId: idSchema,
  decision: v.picklist(['accept', 'decline']),
});
// Check shape only. As for delegation tools, startDelegation validates target, role, mode, folder and timeout.
const delegateDirectSchema = v.object({
  sessionId: idSchema,
  clientRequestId: idSchema,
  task: v.pipe(v.string(), v.maxLength(20_000)),
  role: v.optional(v.picklist(ROLE_IDS)),
  mode: v.optional(v.string()),
  folder: v.optional(filePathOrEmptySchema),
  continue: v.optional(v.string()),
  timeoutMinutes: v.optional(v.number()),
});
const delegationViewSchema = v.object({
  action: v.literal('apply'),
  sessionId: idSchema,
  delegationId: idSchema,
  attemptId: idSchema,
  skipConflicts: v.optional(v.boolean()),
});
const changeApplySchema = v.object({
  attemptId: idSchema,
  version: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  skipConflicts: v.optional(v.boolean()),
});
const attemptSchema = v.object({ attemptId: idSchema });
const steerTextSchema = v.object({ sessionId: idSchema, turnId: idSchema, steerId: idSchema });

export const DELEGATION_INPUTS = {
  'stop-delegation': r => {
    if (!fits(delegationRefSchema, r)) return undefined;
    return { kind: 'stop-delegation', sessionId: r.sessionId as string, delegationId: r.delegationId as string };
  },
  'delegation-approval': r => {
    if (!fits(delegationApprovalSchema, r)) return undefined;
    return { kind: 'delegation-approval', sessionId: r.sessionId as string, delegationId: r.delegationId as string, approvalId: r.approvalId as string, decision: r.decision as 'accept' | 'decline' };
  },
  'delegation-retry': r => {
    if (!fits(delegationRefSchema, r)) return undefined;
    return { kind: 'delegation-retry', sessionId: r.sessionId as string, delegationId: r.delegationId as string };
  },
  'delegation-release': r => {
    if (!fits(delegationRefSchema, r)) return undefined;
    return { kind: 'delegation-release', sessionId: r.sessionId as string, delegationId: r.delegationId as string };
  },
  // Skip conversation language lookup for malformed direct requests.
  'delegate-direct': (r, input) => {
    const parsed = v.safeParse(delegateDirectSchema, r);
    if (!parsed.success) rejectInput(r, parsed.issues[0]);
    const target = parseDelegateTarget(r.target, input.textLanguageOf(r.sessionId as string), input.engineEnabled());
    if (target.error) throw target.errorI18n ? new WireError(target.errorI18n, target.error, target.errorCode) : new Error(target.error);
    return { kind: 'delegate-direct', sessionId: r.sessionId as string, clientRequestId: r.clientRequestId as string, task: r.task as string,
      ...(target.target ? { target: target.target } : {}), ...(r.role !== undefined ? { role: r.role as RoleId } : {}), ...(r.mode !== undefined ? { mode: r.mode as WorkerMode } : {}),
      ...(r.folder !== undefined ? { folder: r.folder as string } : {}), ...(r.continue !== undefined ? { continue: r.continue as string } : {}), ...(r.timeoutMinutes !== undefined ? { timeoutMinutes: r.timeoutMinutes as number } : {}) };
  },
  // Preview, apply, undo or discard all write candidates.
  'delegation-view': r => {
    if (!fits(delegationViewSchema, r)) return undefined;
    return { kind: 'delegation-view', action: 'apply', sessionId: r.sessionId as string, delegationId: r.delegationId as string, attemptId: r.attemptId as string,
      ...(r.skipConflicts === true ? { skipConflicts: true } : {}) };
  },
  'delegation-change': r => {
    if (!fits(delegationRefSchema, r)) return undefined;
    if (r.action === 'apply' && fits(changeApplySchema, r)) {
      return { kind: 'delegation-change', action: 'apply', sessionId: r.sessionId as string, delegationId: r.delegationId as string, attemptId: r.attemptId as string, version: r.version as string,
        ...(r.skipConflicts === true ? { skipConflicts: true } : {}) };
    }
    if (r.action === 'undo') return { kind: 'delegation-change', action: r.action, sessionId: r.sessionId as string, delegationId: r.delegationId as string };
    if (r.action === 'discard' || r.action === 'cancel-schedule') return { kind: 'delegation-change', action: r.action, sessionId: r.sessionId as string, delegationId: r.delegationId as string };
    if (r.action === 'schedule-apply' && fits(attemptSchema, r)) return { kind: 'delegation-change', action: 'schedule-apply', sessionId: r.sessionId as string, delegationId: r.delegationId as string, attemptId: r.attemptId as string };
    return undefined;
  },
  // Read the actual delegation result sent in one steering message for the delivery viewer.
  'delegation-steer-text': r => {
    if (!fits(steerTextSchema, r)) return undefined;
    return { kind: 'delegation-steer-text', sessionId: r.sessionId as string, turnId: r.turnId as string, steerId: r.steerId as string };
  },
} satisfies InputReaders<DelegationInputKind>;
