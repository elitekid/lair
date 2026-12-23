import type { ApprovalMode, SentFrom } from '../shared/contracts';
import { narrowerApproval } from './app-actions';

/** Look up the sending request's approval mode. Return undefined without a live request. */
export type SenderApprovalLookup = (sessionId: string, turnId: string) => ApprovalMode | undefined;

/**
 * For AI instructions prefer the live sending request's execution.approval, then senderApproval captured on receipt.
 * If neither exists, use the most restrictive mode, ask, to prevent privilege escalation.
 * Human or missing origins have no sender, so use the receiving conversation's own mode. Otherwise use the stricter of own and sender modes.
 */
export function approvalWithSender(own: ApprovalMode, sentFrom: SentFrom | undefined, lookup: SenderApprovalLookup): ApprovalMode {
  if (sentFrom?.via !== 'ai') return own;
  return narrowerApproval(own, lookup(sentFrom.sessionId, sentFrom.turnId) ?? sentFrom.senderApproval ?? 'ask');
}

/**
 * Capture on receipt. For via ai, return a new object with senderApproval from the live sending request.
 * Preserve existing senderApproval if the request cannot be found. Return the original object if unchanged.
 */
export function stampSenderApproval(sentFrom: SentFrom | undefined, lookup: SenderApprovalLookup): SentFrom | undefined {
  if (sentFrom?.via !== 'ai') return sentFrom;
  const live = lookup(sentFrom.sessionId, sentFrom.turnId);
  if (!live || live === sentFrom.senderApproval) return sentFrom;
  return { ...sentFrom, senderApproval: live };
}
