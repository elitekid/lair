import { randomUUID } from 'node:crypto';
import type { Activity, ChatRefRecord, Turn } from '../shared/contracts';
import { wire, type WireText } from '../shared/i18n/wire';
import { ACTIVITY_LIMIT } from './engine-contract';
import { activityList, countDroppedActivity, pushActivity } from './turn-state';

// Allow 3 chat references per request, 4,000 characters per reference and 8,000 characters total.
export const CHAT_REF_LIMIT = 3;
export const CHAT_REF_EACH = 4_000;
export const CHAT_REF_BUDGET = 8_000;
export const CHAT_REF_INTRO = (text: { intro: string }): string => text.intro;

/** Remove excerpt bodies in place, retaining only character counts. */
export function slimChatRefs(refs: ChatRefRecord[] | undefined): void {
  for (const ref of refs ?? []) {
    if (ref.excerpt !== undefined) { if (ref.chars === undefined) ref.chars = ref.excerpt.length; delete ref.excerpt; }
  }
}

/** Log progress notices for loaded and skipped references. */
export function noteChatRefs(turn: Turn, records: ChatRefRecord[]): void {
  if (!records.length) return;
  const readAt = records[0]!.readAt;
  const list = activityList(turn);
  const notice = (title: string, detail?: string, titleI18n?: WireText) => {
    const line: Activity = { id: `chatref:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'completed', title, ...(titleI18n ? { titleI18n } : {}), ...(detail ? { detail: detail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') } : {}), startedAt: readAt, completedAt: readAt };
    if (list.length < ACTIVITY_LIMIT) pushActivity(list, line); else countDroppedActivity(turn);
  };
  const loaded = records.filter(ref => !ref.missing);
  if (loaded.length) notice(`참조한 대화 ${loaded.length}개를 실었습니다`, loaded.map(ref => ref.title).join('\n'), wire('wireWork.chatRef.loaded', { n: loaded.length }));
  if (records.some(ref => ref.trimmed)) notice('참조한 대화 일부만 실었습니다', undefined, wire('wireWork.chatRef.partial'));
  for (const ref of records) {
    if (ref.missing === 'over-limit') notice(`참조는 한 요청에 ${CHAT_REF_LIMIT}개까지 싣습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.overLimit', { limit: CHAT_REF_LIMIT, title: ref.title }));
    else if (ref.missing === 'self') notice('이 대화 자신은 참조로 싣지 않았습니다', undefined, wire('wireWork.chatRef.self'));
    else if (ref.missing === 'no-room') notice(`Context 여유가 없어 참조한 대화를 싣지 못했습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.noRoom', { title: ref.title }));
    else if (ref.missing) notice(`참조한 대화를 찾지 못했습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.notFound', { title: ref.title }));
  }
}
