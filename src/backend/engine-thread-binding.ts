import type { EngineThread } from '../shared/contracts';
import { WireError, wire } from '../shared/i18n/wire';
import type { EngineRewind } from '../shared/send-cancel-types';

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
