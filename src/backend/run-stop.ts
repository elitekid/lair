// Handle delegation approval cancellation, delegation stops, send preparation cancellation and approval expiry without a service object.
import type { Delegation, Session, Turn } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import type { ChangeDelivery } from './store-settlement';
import { orphanResult } from './delegation-restore';
import { delegationOf } from './live-copies';
import type { ApprovalDecision } from './engine-contract';
import { resolveApproval } from './turn-state';

export type DelegationApprovalEntry = { sessionId: string; waiting: number; queue: Promise<unknown>; cancelled?: true;
  pending?: { id: string; command: string; cwd: string; reason: string; at: string; settle: (decision: ApprovalDecision) => void } };

export type SendMark = { cancelled: boolean };

/** Cancel pending approvals for one delegation or all if unspecified. Queued approvals cancel immediately because the delegation has ended. */
export function cancelDelegationApprovals(approvals: Map<string, DelegationApprovalEntry>, id?: string): void {
  for (const [key, entry] of approvals) {
    if (id !== undefined && key !== id) continue;
    entry.cancelled = true;
    entry.pending?.settle('cancel');
  }
}

/** Cancel pending approvals and queued requests for every delegation tied to a deleted conversation. */
export function cancelSessionDelegationApprovals(approvals: Map<string, DelegationApprovalEntry>, sessionId: string): void {
  for (const [key, entry] of approvals) if (entry.sessionId === sessionId) cancelDelegationApprovals(approvals, key);
}

/**
 * Use startup recovery (delegation-restore.ts) to close running research, generation, verification or command delegations without an owned run or approval.
 * Use command result files when available. Otherwise commands and workers have unknown outcomes. Never assume completion or rerun. Return the closed delegation or undefined. The caller saves.
 */
export function recoverOrphanRunning(changeDelivery: ChangeDelivery, session: Session | undefined, delegationId: string, now: string): Delegation | undefined {
  const item = delegationOf(session, delegationId);
  if (!item || item.status !== 'running' || item.mode === 'write') return undefined;
  orphanResult(changeDelivery, session!, item, now);
  return item;
}

/** Stop only this card's delegation and deliver a stopped result. Recover orphaned running entries without execution or approval and notify onRecovered to save. */
export function stopDelegationRun(changeDelivery: ChangeDelivery, runs: ReadonlyMap<string, { sessionId: string; controller: AbortController }>, approvals: Map<string, DelegationApprovalEntry>,
  sessions: ReadonlyMap<string, Session>, onRecovered: (session: Session) => void, sessionId: string, delegationId: string): void {
  const run = runs.get(delegationId);
  if (!run || run.sessionId !== sessionId) {
    // Cancel the sole pending approval before execution when delegating a command again.
    const waiting = approvals.get(delegationId);
    if (!run && !waiting) {
      const session = sessions.get(sessionId);
      if (recoverOrphanRunning(changeDelivery, session, delegationId, new Date().toISOString())) { onRecovered(session!); return; }
    }
    if (!waiting || waiting.sessionId !== sessionId) throw new WireError(wire('wireWork.stop.delegationGone'), '이미 끝났거나 찾을 수 없는 위임이야.');
    cancelDelegationApprovals(approvals, delegationId);
    return;
  }
  run.controller.abort();
  cancelDelegationApprovals(approvals, delegationId);
}

/** Reject canceled preparation without sending, both after engine checks and after attachment and intake checks. */
export function sendCancelledError(): WireError {
  return new WireError(wire('wireWork.stop.sendCancelled'), '보내기 전에 취소했어. 보내지 않았어.', 'send-cancelled');
}

/** Before execution and turn creation, only set the cancellation flag. Return true if newly set so the caller can notify the UI. */
export function cancelPreparingSend(marks: Map<string, SendMark>, sessionId: string): boolean {
  const mark = marks.get(sessionId);
  if (mark && !mark.cancelled) { mark.cancelled = true; return true; }
  return false;
}

/** Mark all waiting turn approvals expired and release individually on stop, request completion or conversation deletion. */
export function expirePendingApprovals(turn: Turn, release: (id: string) => void): void {
  for (const approval of turn.approvals ?? []) {
    if (approval.status !== 'pending') continue;
    resolveApproval(approval, 'expired');
    release(approval.id);
  }
}

