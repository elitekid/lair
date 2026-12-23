// Pure functions for conversation execution and attachment permissions without a service object.
import { ATTACHMENTS_PER_REQUEST, type SessionRun, type SessionRunBlock } from '../shared/session-run';
import { wire, type WireText } from '../shared/i18n/wire';

export type { SessionRunBlock } from '../shared/session-run';
export { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';

/** Rejection shared by refuseEnding and conversation state during temporary conversation shutdown. */
export const ENDING_TEXT = '임시 대화를 끝내는 중이야.';
/** Shared rejection for service attachment paths exceeding the per-request limit. */
export const ATTACH_LIMIT_TEXT = `한 요청에 ${ATTACHMENTS_PER_REQUEST}개까지 첨부할 수 있어.`;
export const ENDING_WIRE: WireText = wire('wireExtra.session.ending');
export const ATTACH_LIMIT_WIRE: WireText = wire('wireExtra.session.attachLimit', { limit: ATTACHMENTS_PER_REQUEST });

export function sessionRunOf(input: { locked?: SessionRunBlock; ending: boolean; storageError: string; steerFiles: boolean; pending: number }): SessionRun {
  const block = input.locked
    ?? (input.ending ? { code: 'ending' as const, text: ENDING_TEXT, i18n: ENDING_WIRE } : undefined)
    ?? (input.storageError ? { code: 'storage' as const, text: input.storageError } : undefined);
  return { ...(block ? { block } : {}), steerFiles: input.steerFiles, attachSlots: Math.max(0, ATTACHMENTS_PER_REQUEST - input.pending) };
}
