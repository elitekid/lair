// Whether an AI may write memory now. Memory, rules and memory moved from other tools share this answer.
import type { SentFrom, Session, Turn } from '../shared/contracts';
import type { RequestSource } from '../shared/request-source';
import { wire, type WireText } from '../shared/i18n/wire';

/** Whether a person wrote this text, as opposed to a schedule, a parent conversation or another AI. */
function fromPerson(item: { requestSource?: { message?: RequestSource }; sentFrom?: SentFrom }): boolean {
  const from = item.sentFrom;
  if (item.requestSource?.message) return false;
  return !from || (from.via === 'local' ? !from.scheduled : from.via === 'remote' && !from.ai);
}

function hasUserWords(turn: Turn): boolean {
  // The app or an AI wrote the prompt of a continued request, so only a follow-up sent during it counts.
  const written = turn.continuation || turn.recovery || turn.autoContinue ? [] : turn.merged?.length ? turn.merged : [{ text: turn.prompt, requestSource: turn.requestSource }];
  return written.some(part => part.text.trim() && fromPerson({ requestSource: part.requestSource, sentFrom: turn.sentFrom }))
    || Boolean(turn.steers?.some(steer => !steer.delivery?.length && steer.text.trim() && fromPerson(steer)));
}

/** A regenerated or compared request resends an earlier prompt, so that earlier request must hold a person's words too. */
function spokenByUser(session: Session, turn: Turn, find: (id: string) => Session | undefined): boolean {
  if (!hasUserWords(turn)) return false;
  const branch = session.branch;
  if (branch?.first?.id !== turn.id || (branch.kind !== 'regenerate' && branch.kind !== 'compare')) return true;
  const source = find(branch.fromSessionId);
  const original = source?.turns.find(item => item.id === branch.atTurnId);
  return Boolean(source && original && spokenByUser(source, original, find));
}

/** The reason an AI may not write memory, or undefined while a person is speaking in a conversation that uses memory. */
export function memoryWriteStop(session: Session | undefined, turn: Turn | undefined, find: (id: string) => Session | undefined): { error: string; errorI18n: WireText } | undefined {
  if (session?.temporary) return { error: /* i18n-keep: Fallback for older clients without errorI18n */ '임시 대화는 기억을 쓰지 않아.', errorI18n: wire('wireWork.memory.sessionTemporary') };
  if (session?.memoryOff) return { error: /* i18n-keep: Fallback for older clients without errorI18n */ '이 대화는 기억을 꺼 뒀어.', errorI18n: wire('wireWork.memory.sessionOff') };
  return session && turn && spokenByUser(session, turn, find) ? undefined : { error: /* i18n-keep: Fallback for older clients without errorI18n */ '사용자가 직접 보낸 요청에서만 기억에 저장할 수 있어.', errorI18n: wire('wireWork.memory.userOnly') };
}
