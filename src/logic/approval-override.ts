// The desktop confirmation dialog and mobile settings share this check for conversations affected by granting full access globally.
import type { ApprovalMode } from '../shared/contracts';

/** Count conversations with stricter overrides. Exclude the setup assistant because its mode is fixed. */
export function stricterApprovalCount(sessions: Iterable<{ approvalOverride?: ApprovalMode; settingsAssistant?: unknown }>): number {
  let count = 0;
  for (const item of sessions) if (item.approvalOverride && item.approvalOverride !== 'full' && !item.settingsAssistant) count += 1;
  return count;
}
