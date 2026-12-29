// Handle delegation approval cancellation, delegation stops, send preparation cancellation, approval expiry and pre-send withdrawal plans without a service object.
import { markRestartNotice } from './delegation-state';
import type { Attachment, Delegation, Session, Turn } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { endRunOnly } from './delegation/runs';
import { markWorkerUnknown, restoreCommandEnd } from './delegation-restore';
import type { ApprovalDecision } from './engine-contract';
import { copySession } from './turn-detail';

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
export function recoverOrphanRunning(session: Session | undefined, delegationId: string, now: string): Delegation | undefined {
  const item = session?.delegations?.find(entry => entry.id === delegationId);
  if (!item || item.status !== 'running' || item.mode === 'write') return undefined;
  if (item.mode === 'command') restoreCommandEnd(item, now); else markWorkerUnknown(item, now);
  // Reread state narrowed to running above because both recovery paths can change it.
  const status = item.status as Delegation['status'];
  const lastRun = item.runs?.[item.runs.length - 1];
  if (lastRun && !lastRun.end && (status === 'unknown' || status === 'interrupted')) endRunOnly(lastRun, status, now);
  if (status === 'unknown' || status === 'interrupted') markRestartNotice(item);
  return item;
}

/** Stop only this card's delegation and deliver a stopped result. Recover orphaned running entries without execution or approval and notify onRecovered to save. */
export function stopDelegationRun(runs: ReadonlyMap<string, { sessionId: string; controller: AbortController }>, approvals: Map<string, DelegationApprovalEntry>,
  sessions: ReadonlyMap<string, Session>, onRecovered: (session: Session) => void, sessionId: string, delegationId: string): void {
  const run = runs.get(delegationId);
  if (!run || run.sessionId !== sessionId) {
    // Cancel the sole pending approval before execution when delegating a command again.
    const waiting = approvals.get(delegationId);
    if (!run && !waiting) {
      const session = sessions.get(sessionId);
      if (recoverOrphanRunning(session, delegationId, new Date().toISOString())) { onRecovered(session!); return; }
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
    approval.status = 'expired';
    approval.resolvedAt = new Date().toISOString();
    release(approval.id);
  }
}

/** Draft character limit shared by pre-send withdrawal and sent message cancellation. */
export const DRAFT_TEXT_MAX = 50_000;

/**
 * Join returned texts with blank lines before the existing draft. Append returned attachments after existing composer attachments.
 * Return undefined beyond 50,000 characters or ATTACHMENTS_PER_REQUEST. Skip empty texts.
 */
export function mergeIntoDraft(prompts: readonly string[], attachments: readonly Attachment[], pending: readonly Attachment[], draftText: string): { text: string; pending: Attachment[] } | undefined {
  const body = prompts.filter(item => item.length > 0).join('\n\n');
  const length = body && draftText ? body.length + 2 + draftText.length : body.length + draftText.length;
  if (length > DRAFT_TEXT_MAX || pending.length + attachments.length > ATTACHMENTS_PER_REQUEST) return undefined;
  return { text: body && draftText ? `${body}\n\n${draftText}` : body || draftText, pending: [...structuredClone([...pending]), ...structuredClone([...attachments])] };
}

/**
 * Plan to restore text and attachments for requests stopped before sending. Return undefined beyond 50,000 draft characters or 16 attachments.
 * When more is provided for sent message cancellation, append follow-up text and attachments in order after the body. Otherwise preserve existing behavior.
 */
export function planWithdraw(live: Session, turn: Turn, draftText: string, more?: { prompts: readonly string[]; attachments: readonly Attachment[] }): { next: Session; text: string; cleared: NonNullable<Session['relocations']> | undefined } | undefined {
  if (more) {
    const merged = mergeIntoDraft([turn.prompt, ...more.prompts], [...(turn.attachments ?? []), ...more.attachments], live.pendingAttachments ?? [], draftText);
    if (!merged) return undefined;
    const wide = copySession(live);
    wide.turns = wide.turns.filter(item => item.id !== turn.id);
    if (merged.pending.length !== (live.pendingAttachments ?? []).length) wide.pendingAttachments = merged.pending;
    const cleared = wide.relocations?.filter(item => item.deliveredTurnId === turn.id);
    for (const item of cleared ?? []) delete item.deliveredTurnId;
    return { next: wide, text: merged.text, cleared };
  }
  const attachments = turn.attachments ?? [];
  const pending = live.pendingAttachments ?? [];
  const merged = draftText ? turn.prompt.length + 2 + draftText.length : turn.prompt.length;
  if (merged > DRAFT_TEXT_MAX || pending.length + attachments.length > ATTACHMENTS_PER_REQUEST) return undefined;
  const next = copySession(live);
  next.turns = next.turns.filter(item => item.id !== turn.id);
  if (attachments.length) next.pendingAttachments = [...pending, ...structuredClone(attachments)];
  const text = draftText ? `${turn.prompt}\n\n${draftText}` : turn.prompt;
  const cleared = next.relocations?.filter(item => item.deliveredTurnId === turn.id);
  for (const item of cleared ?? []) delete item.deliveredTurnId;
  return { next, text, cleared };
}
