// Central check for whether an approval card can offer full access for this conversation alone.
// Shared by src/renderer/approval-raise.ts and Approval.canRaise in src/remote/phone-chat-more.ts.
// Callers check whether the input is open and the host has advertised support.
import type { Approval } from '../shared/approval';
import type { ApprovalMode } from '../shared/core-types';

/**
 * Allow command or file change approvals outside full mode, excluding setup assistant conversations and participant runs.
 * Callers pass turn.execution?.approval ?? 'ask' as the request's execution approval mode.
 */
export function raiseToFullAllowed(kind: Approval['kind'], session: { settingsAssistant?: unknown }, executionApproval: ApprovalMode): boolean {
  return (kind === 'command' || kind === 'file-change') && executionApproval !== 'full' && !session.settingsAssistant;
}
