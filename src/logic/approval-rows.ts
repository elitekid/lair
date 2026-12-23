// Identify automatic approvals without a progress log row.
// Shared by the grouping logic in src/renderer/activity.ts and AutoApprovalItem.rowless on mobile.
// Index tool row IDs and the last approval per ID once per request to avoid rescanning all activities for each approval.
import type { Activity, Approval, Turn } from '../shared/contracts';

/** Activity types rendered as tool rows in the progress log. */
export const TOOL_KINDS = new Set<Activity['kind']>(['command', 'file-change', 'tool', 'web-search', 'image', 'agent']);

/** Activity IDs with tool rows and the last approval per activity ID for one request. */
export interface ApprovalRowIndex {
  toolIds: ReadonlySet<string>;
  lastByItem: ReadonlyMap<string, Approval>;
}

/** Build the index once per request with one pass each over activities and approvals. */
export function approvalRowIndex(activity: readonly Activity[] | undefined, approvals: readonly Approval[] | undefined): ApprovalRowIndex {
  const toolIds = new Set<string>();
  for (const entry of activity ?? []) if (TOOL_KINDS.has(entry.kind)) toolIds.add(entry.id);
  const lastByItem = new Map<string, Approval>();
  for (const approval of approvals ?? []) if (approval.itemId) lastByItem.set(approval.itemId, approval);
  return { toolIds, lastByItem };
}

/** Match toolRow's automatic approval display only when a tool row with the same ID shows this specific approval. */
export function approvalShownInRow(index: ApprovalRowIndex, approval: Approval): boolean {
  if (!approval.itemId) return false;
  if (!index.toolIds.has(approval.itemId)) return false;
  return index.lastByItem.get(approval.itemId) === approval;
}

/** Automatic approvals without a log row must be both auto and accepted. Exclude those expired after a failed save. */
export function unlistedAutoApprovals(turn: Pick<Turn, 'activity' | 'approvals'>): Approval[] {
  const approvals = turn.approvals ?? [];
  const candidates = approvals.filter(approval => approval.auto && approval.status === 'accepted');
  // Skip indexing when there are no candidates. Most requests have no automatic approvals.
  if (!candidates.length) return candidates;
  const index = approvalRowIndex(turn.activity, approvals);
  return candidates.filter(approval => !approvalShownInRow(index, approval));
}
