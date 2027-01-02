// Thread binding and cumulative cost helpers depend only on slot strings, independent of the full service.
import type { EngineThread, Session, Turn, Usage } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import type { EngineRewind } from '../shared/send-cancel-types';
import { setCostUsd, setUsage } from './turn-state';

/**
 * Bind the reported thread ID to this request's engine. For a new or changed ID, mark receipt through this request
 * only if it has already been sent. Return true if the binding changed.
 */
export function bindThread(session: Session, turn: Turn, slot: string, threadId: string): boolean {
  // Never bind temporary thread IDs, even in memory, so every request gets a full handoff.
  if (session.temporary) return false;
  const engine = slot;
  const before = session.engineThreads?.[engine];
  if (before?.threadId === threadId) return false;
  // Replace a pending fork binding with the new ID and clear fork. If unsent, retain the previous last received request.
  const lastTurnId = before?.fork && turn.dispatch !== 'sent' ? before.lastTurnId : turn.dispatch === 'sent' ? turn.id : undefined;
  session.engineThreads = { ...session.engineThreads, [engine]: { threadId, ...(lastTurnId ? { lastTurnId } : {}), lastEffort: turn.execution?.effort ?? null } };
  if (before?.fork && session.externalThread) {
    const forks = [...(session.externalThread.forks ?? []).filter(item => item !== threadId), threadId];
    session.externalThread = { ...session.externalThread, forks: forks.slice(-EXTERNAL_FORKS_LIMIT) };
  }
  return true;
}

/** Maximum confirmed fork IDs retained in provenance. Evict oldest first. */
const EXTERNAL_FORKS_LIMIT = 20;

/** Thread fields for resumption. Include forkThread for pending forks and rewind for pending rewinds. */
export function threadInput(binding: EngineThread | undefined): { threadId: string | undefined; forkThread?: true; rewind?: EngineRewind } {
  return { threadId: binding?.threadId, ...(binding?.fork ? { forkThread: true as const } : {}), ...(binding?.rewind ? { rewind: binding.rewind } : {}) };
}

/**
 * Thread ID to compact. Reject pending forks because the ID still points to the original external thread and compaction would modify it
 * (claude-compact.ts runs without --fork-session). Return undefined if unbound.
 */
export function assertNotForkPending(binding: EngineThread | undefined): string | undefined {
  if (binding?.fork) throw new WireError(wire('wireWork.engineImport.compactForkPending'), '터미널에서 가져온 대화는 첫 요청을 보내 분기가 생긴 뒤에 줄일 수 있어.');
  // Likewise reject pending message undo to avoid compacting the thread before rewind.
  if (binding?.rewind) throw new WireError(wire('wireWork.engineImport.compactRewindPending'), '취소한 글 뒤 첫 요청을 보낸 뒤에 줄일 수 있습니다.');
  return binding?.threadId;
}

/**
 * Compute this request's share from engine-reported cumulative cost and usage and update the binding with the totals.
 * before is the pre-run binding.
 * New threads start at zero. For resumed threads omit the request share if the previous total is unknown,
 * the ID changed or the total decreased. When usageTotal (including subagents) is known and comparable,
 * replace turn.usage with the difference including subagents. Otherwise leave turn.usage unchanged.
 */
/**
 * Strip cumulative usage from the binding on cost-only updates such as compaction. Current usage is unknown, so prevent subtraction from a stale baseline next time.
 * App-initiated compaction may shorten previous app blocks. Clear sentContext too so the next request resends them.
 */
export function withoutUsageTotal(binding: EngineThread | undefined): EngineThread {
  const { usageTotal: _stale, sentContext: _sent, ...rest } = binding ?? {};
  return rest;
}

export function recordCost(session: Session, turn: Turn, slot: string, threadId: string, total: number | undefined, before: EngineThread | undefined, usageTotal?: Usage): void {
  const engine = slot;
  const base = !before?.threadId ? 0 : before.threadId === threadId ? before.costTotalUsd : undefined;
  if (total !== undefined && base !== undefined && total >= base) setCostUsd(turn, Math.round((total - base) * 1e6) / 1e6);
  if (usageTotal) {
    const usageBase: Usage | undefined = !before?.threadId ? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cacheWriteTokens: 0 } : before.threadId === threadId ? before.usageTotal : undefined;
    const cached = usageTotal.cachedInputTokens ?? 0;
    const write = usageTotal.cacheWriteTokens ?? 0;
    if (usageBase && usageTotal.inputTokens >= usageBase.inputTokens && cached >= (usageBase.cachedInputTokens ?? 0)
      && usageTotal.outputTokens >= usageBase.outputTokens && write >= (usageBase.cacheWriteTokens ?? 0)) {
      setUsage(turn, { inputTokens: usageTotal.inputTokens - usageBase.inputTokens, cachedInputTokens: cached - (usageBase.cachedInputTokens ?? 0),
        outputTokens: usageTotal.outputTokens - usageBase.outputTokens, cacheWriteTokens: write - (usageBase.cacheWriteTokens ?? 0) });
    }
  }
  const binding = session.engineThreads?.[engine];
  if (binding?.threadId === threadId) session.engineThreads = { ...session.engineThreads, [engine]: { ...binding, ...(total !== undefined ? { costTotalUsd: total } : {}), ...(usageTotal ? { usageTotal } : {}) } };
}
