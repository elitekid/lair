// Description, argument schema and limits for the fresh start and continue tool, moved unchanged from service.ts.
import type { Compaction, QueuedRequest, Session, Steer, Turn } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { threadSlot } from '../logic/records';
import { personSent } from '../logic/send-cancel';
import { setRestartAskState } from './turn-state';

/**
 * Restrict the tool description to ongoing work assigned by the user.
 * Explain that delegation is prohibited after invocation and a user message cancels the schedule.
 */
export const restartDescription = (language: InstructionLanguage): string => engineText(ENGINE_TEXT.restartTool, language).description;
// Only batch allows missing next, so leave it optional in the schema and validate via restartNextOk.
export const restartSchema = (language: InstructionLanguage) => ({ type: 'object', additionalProperties: false, properties: {
  next: { type: 'string', description: engineText(ENGINE_TEXT.restartTool, language).next },
  documents: { type: 'array', maxItems: 20, items: { type: 'string' }, description: engineText(ENGINE_TEXT.restartTool, language).documents },
  reason: { type: 'string', description: engineText(ENGINE_TEXT.restartTool, language).reason },
  kind: { type: 'string', enum: ['batch', 'new_work', 'user_asked'], description: engineText(ENGINE_TEXT.restartTool, language).kind },
} });
export const RESTART_ASK_DOCUMENT_LIMIT = 20;
export const RESTART_NEXT_LIMIT = 8000;
export const RESTART_NEXT_INVALID = {
  ko: `next는 1~${RESTART_NEXT_LIMIT.toLocaleString('en-US')}자여야 합니다(kind가 batch일 때만 비울 수 있습니다). 원문과 제약 조건이 이 길이에 들어가지 않으면 인계하지 말고 이 대화에서 작업하세요.`,
  en: `next must be 1-${RESTART_NEXT_LIMIT.toLocaleString('en-US')} characters (it may be empty only for kind batch). If the original text and constraints do not fit, do not hand off; do the work in this conversation.`,
};
/** Validate trimmed next. Allow empty for batch closure, which prepares a fresh engine thread without submitting a first request. */
export const restartNextOk = (kind: 'batch' | 'new_work' | 'user_asked', next: string): boolean =>
  next.length <= RESTART_NEXT_LIMIT && (next.length > 0 || kind === 'batch');
/** List files outside the working folder at the end of next when they fit. note tells the model what happened to them. */
export function nameOutsideFiles(next: string, outside: string[], text: (typeof ENGINE_TEXT.restartResults)['ko']): { next: string; note: string } {
  if (!outside.length) return { next, note: '' };
  const paths = outside.join(', ');
  const listed = `${next}${text.outsideFiles(paths)}`;
  return next && listed.length <= RESTART_NEXT_LIMIT ? { next: listed, note: text.outsideNamed(paths) } : { next, note: text.outsideLeft(paths) };
}
/** Limit consecutive automatic fresh starts without a user message. */
export const RESTART_CHAIN_LIMIT = 8;
/** Conversation length threshold for new_work. Use measured context tokens or fall back to the user request count. */
export const RESTART_NEW_WORK_TOKENS = 100_000;
export const RESTART_NEW_WORK_REQUESTS = 20;

/** Only direct human messages take precedence over a scheduled restart. Check receipt time for follow-ups and current author for editable queue entries. */
export function restartUserInput(item: Steer | QueuedRequest, after?: string): boolean {
  if (item.delivery || ('state' in item ? item.continuation || item.aiWritten : item.cancelled)) return false;
  if (!personSent(item.sentFrom)) return false;
  return after === undefined || Date.parse(item.createdAt) > Date.parse(after);
}

/** Cancel the schedule in the same save when the engine accepts a follow-up. */
export function cancelAskForSteer(turn: Turn, steer: Steer): void {
  const ask = turn.restartAsk;
  if (ask?.state !== 'pending' || !restartUserInput(steer, ask.askedAt)) return;
  setRestartAskState(ask, 'cancelled', '부른 뒤 사용자 글이 와서 취소했어');
}

/** Measure this request's thread length. slotOf gives its engine thread slot and isUserTurn identifies user requests. */
export function restartLengthOf(session: Session, turn: Turn, slotOf: (turn: Turn) => string, isUserTurn: (turn: Turn) => boolean): { tokens?: number; requests: number } {
  const slot = slotOf(turn);
  let boundary = -1;
  let boundaryRecord: Compaction | undefined;
  const positions = new Map(session.turns.map((item, index) => [item.id, index]));
  // Records are chronological. If compaction and restart follow the same request, use the later boundary.
  for (const record of session.compactions ?? []) {
    if (record.status !== 'completed' || !record.afterTurnId) continue;
    const restart = record.kind === 'summary' && record.restart !== undefined;
    const compact = record.kind === undefined && threadSlot(record.engine, record.account) === slot;
    if (!restart && !compact) continue;
    const index = positions.get(record.afterTurnId);
    if (index !== undefined && index >= boundary) { boundary = index; boundaryRecord = record; }
  }
  const after = session.turns.slice(boundary + 1).filter(item => item.execution && slotOf(item) === slot);
  let tokens: number | undefined;
  for (let index = after.length - 1; index >= 0; index -= 1) {
    const value = after[index].context?.tokens;
    if (typeof value === 'number') { tokens = value; break; }
  }
  if (tokens === undefined && boundaryRecord?.kind === undefined && typeof boundaryRecord?.postTokens === 'number') tokens = boundaryRecord.postTokens;
  return { ...(tokens !== undefined ? { tokens } : {}), requests: after.filter(item => isUserTurn(item)).length };
}
