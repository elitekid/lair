/** Cases where deletion could let ongoing work resurrect records or lose results. */
import type { Session } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';
import { hasOpenTurn, unreadFacts } from './turn-facts';
import { delegationsOf, queueOf } from './live-copies';

export function deleteBlocker(session: Session, state: { importing: boolean; preparing: boolean; active: boolean; delegationRunning: () => boolean; pendingResult: () => boolean }): WireError | undefined {
  if (state.importing) return new WireError(wire('wireRequests.deleteBlock.importing'), '이전 Lair 기록을 가져오는 중이야. 끝난 뒤 다시 지워 줘.');
  if (state.preparing) return new WireError(wire('wireRequests.deleteBlock.preparing'), '첨부나 전송을 준비하고 있어. 끝난 뒤 다시 지워 줘.');
  const running = session.compactions?.find(item => item.status === 'running');
  if (running) {
    if (running.restart) return new WireError(wire('wireRequests.deleteBlock.restartSummary'), '새로 시작할 요약을 만드는 중이야. 끝난 뒤 다시 지워 줘.');
    if (running.kind === 'summary') return new WireError(wire('wireRequests.deleteBlock.handoffSummary'), '넘길 요약을 만드는 중이야. 끝난 뒤 다시 지워 줘.');
    return new WireError(wire('wireRequests.deleteBlock.compacting'), 'Context를 줄이는 중이야. 끝난 뒤 다시 지워 줘.');
  }
  if (state.active || hasOpenTurn(session)) return new WireError(wire('wireRequests.deleteBlock.running'), '진행 중인 요청을 멈춘 뒤 지울 수 있어.');
  if ((delegationsOf(session) ?? []).some(item => item.status === 'running')
    || state.delegationRunning()) return new WireError(wire('wireRequests.deleteBlock.delegation'), '뒤에서 도는 위임을 멈춘 뒤 지울 수 있어.');
  if (state.pendingResult()) return new WireError(wire('wireRequests.deleteBlock.pendingResult'), '저장하지 못한 결과가 있어. 저장을 다시 시도한 뒤 지워 줘.');
  return undefined;
}

const scheduledTurnChecks = new WeakMap<Session['turns'], { length: number; onlyScheduled: boolean }>();

function onlyScheduledTurns(session: Session): boolean {
  const facts = unreadFacts(session);
  if (facts) return facts.scheduled === facts.count;
  const { turns } = session;
  const checked = scheduledTurnChecks.get(turns);
  // Sending or answering approvals leaves existing turn origins unchanged. New turns replace the array or append to it.
  if (checked?.length === turns.length) return checked.onlyScheduled;
  const onlyScheduled = turns.every(turn => turn.sentFrom?.via === 'local' && turn.sentFrom.scheduled === true);
  scheduledTurnChecks.set(turns, { length: turns.length, onlyScheduled });
  return onlyScheduled;
}

export function onlyScheduledRequests(session: Session): boolean {
  return onlyScheduledTurns(session)
    && !queueOf(session)?.some(item => !(item.sentFrom?.via === 'local' && item.sentFrom.scheduled === true));
}
