// Run startup notice. Accept only values and functions, independent of the service object.
import { wire, type WireText } from '../shared/i18n/wire';
import { holdAbove } from './run-record';

/**
 * Report other conversations already writing in overlapping scopes, or undefined if none.
 * peers lists overlapping claims (key and session ID) at startup, ownKey identifies this request's claim and titleOf looks up titles by session ID.
 */
export function concurrentNoticeOf(peers: Iterable<{ key: string; sessionId: string }>, ownKey: string | undefined, titleOf: (sessionId: string) => string | undefined): { title: string; sessionId: string; i18n: WireText } | undefined {
  const sessionIds = [...new Set([...peers].filter(item => !(ownKey !== undefined && (holdAbove(item.key, ownKey) || holdAbove(ownKey, item.key)))).map(item => item.sessionId))];
  if (!sessionIds.length) return undefined;
  const own = titleOf(sessionIds[0])?.trim();
  const title = (own || '제목 없는 대화').slice(0, 40).replace(/[\uD800-\uDBFF]$/, '');
  const more = sessionIds.length - 1;
  const i18n = own ? (more > 0 ? wire('wireWork.concurrent.many', { title, more }) : wire('wireWork.concurrent.one', { title }))
    : (more > 0 ? wire('wireWork.concurrent.manyUntitled', { more }) : wire('wireWork.concurrent.oneUntitled'));
  return { title: `같은 폴더에서 다른 대화(${title}${sessionIds.length > 1 ? ` 외 ${sessionIds.length - 1}개` : ''})도 작업 중이야. 끝나면 함께 바뀐 파일을 알려 줄게.`, sessionId: sessionIds[0], i18n };
}
