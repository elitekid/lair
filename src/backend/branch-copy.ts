// Build one request copy for a branch.
import { randomUUID } from 'node:crypto';
import type { Attachment, Compaction, Turn } from '../shared/contracts';
import { RUNNING } from './requests/common';

/**
 * Create a read-only request copy retaining results, usage, output files and progress history.
 * Strip attempt and engine request IDs, checkpoints, restart suggestions and save errors. Mark running requests interrupted.
 * Mark unknown outcomes reviewed because copies cannot verify them. Copies of copies reference the original.
 */
export function copiedTurnOf(turn: Turn, sourceId: string, ids: Map<string, string>, attachments: Array<Attachment | undefined> | undefined, now: string,
  attachmentIds: Map<string, string>): Turn {
  // Leave execution data and memory candidates on the original. Deep-copy the remaining fields once per turn.
  const {
    attemptId, engineTurnId, checkpoint, restartAsk, continuation, persistenceError,
    autoCompactions, memoryCandidates, memoryAuto, ...kept
  } = turn;
  const copy: Turn = structuredClone(kept);
  copy.id = ids.get(turn.id)!;
  copy.copiedFrom ??= { sessionId: sourceId, turnId: turn.id };
  if (RUNNING.has(copy.status)) copy.status = 'interrupted';
  if (copy.status === 'unknown' && !copy.unknownResolvedAt) copy.unknownResolvedAt = now;
  if (copy.attachments) copy.attachments = copy.attachments.map((file, index) => {
    const next = attachments?.[index] ?? file;
    if (next.id !== file.id) attachmentIds.set(file.id, next.id);
    return next;
  });
  // Remap evidence attachment IDs and citation references to earlier requests. Drop citations targeting absent requests.
  if (copy.evidence) {
    for (const source of copy.evidence.sources) if (source.attachmentId && attachmentIds.has(source.attachmentId)) source.attachmentId = attachmentIds.get(source.attachmentId)!;
    copy.evidence.cited = copy.evidence.cited.filter(cite => cite.turnId === undefined || ids.has(cite.turnId));
    for (const cite of copy.evidence.cited) if (cite.turnId !== undefined) cite.turnId = ids.get(cite.turnId)!;
    // Remap earlier request IDs in web citations too. Clear out-of-range references and mark them unverified.
    if (copy.evidence.web) {
      copy.evidence.web.cited = copy.evidence.web.cited.map(cite => {
        if (cite.ref?.turnId === undefined) return cite;
        const mapped = ids.get(cite.ref.turnId);
        return mapped ? { ...cite, ref: { turnId: mapped, n: cite.ref.n } } : { url: cite.url, state: 'unknown' as const };
      });
    }
  }
  if (copy.merged) copy.merged = copy.merged.map(item => ({ ...item, id: randomUUID() }));
  if (copy.steers) copy.steers = copy.steers.map(item => ({ ...item, id: randomUUID() }));
  return copy;
}

/**
 * Reject branching from a copied request ('copied') unless copying the whole chat (whole).
 * Whole copies include the branch point, so reject active requests ('running'). Otherwise return undefined.
 */
export function branchStartRefusal(whole: boolean, atStatus: Turn['status'], atIsCopied: boolean): 'copied' | 'running' | undefined {
  if (!whole) return atIsCopied ? 'copied' : undefined;
  return RUNNING.has(atStatus) ? 'running' : undefined;
}

/** Exclusive copy boundary. Include the branch point only for whole chat copies. */
export function branchCopyEnd(whole: boolean, at: number): number {
  return whole ? at + 1 : at;
}

/**
 * Leave the draft empty when sending the first request or copying the whole chat. Otherwise use supplied text and attachments,
 * falling back to the branch point's corresponding inputs for rewind branches.
 */
export function branchFill(whole: boolean, sending: boolean, kind: string, input: { text?: string; attachments?: boolean } | undefined, atPrompt: string | undefined): { text: string | undefined; attachments: boolean } {
  if (sending || whole) return { text: undefined, attachments: false };
  return { text: input?.text ?? (kind === 'rewind' ? atPrompt : undefined), attachments: input?.attachments ?? kind === 'rewind' };
}

/**
 * Remap only completed restart summaries attached after copied requests. Strip engine execution traces.
 * ids maps original to copied request IDs. covered contains copied request IDs.
 */
export function copiedCompactions(compactions: readonly Compaction[] | undefined, ids: Map<string, string>, covered: Set<string>): Compaction[] {
  return (compactions ?? []).filter(item => item.kind === 'summary' && item.restart && item.status === 'completed' && item.summary?.trim()
    && item.afterTurnId && ids.has(item.afterTurnId)).map(item => {
    const { threadId: _thread, usage: _usage, costUsd: _cost, ...rest } = structuredClone(item);
    const { askId: _ask, next: _next, ...restart } = rest.restart!;
    return { ...rest, id: randomUUID(), restart, afterTurnId: ids.get(item.afterTurnId!)!,
      ...(item.coversTurnId && covered.has(ids.get(item.coversTurnId) ?? '') ? { coversTurnId: ids.get(item.coversTurnId)! } : {}) } as Compaction;
  });
}
