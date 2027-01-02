import { threadSlot, summarizesThread } from '../logic/records';
import { ENGINE_LABELS, type EngineId, type Handoff, type HandoffPlan, type Session, type Turn } from '../shared/contracts';
import { withJosa } from '../shared/i18n/core';
import { wire, type WireText } from '../shared/i18n/wire';
import { originLabel } from './engine-names';
import { hasImportedRecord } from './handoff';
import { threadsOf } from './live-copies';

/** Narrow service dependencies for summaryPlanOf. */
export interface SummaryPlanDeps {
  handoffFor: (session: Session, prior: Turn[], engine: EngineId, recovered: boolean, account?: string) => Handoff | undefined;
  handedFor: (session: Session, prior: Turn[], engine: EngineId, recovered: boolean, account?: string) => { handed: Turn[]; mode: 'full' | 'delta' };
  canSummarize: (engine: EngineId, account?: string) => boolean;
}

/**
 * Choose a summary engine and method when the next handoff to the destination engine omits earlier requests due to length
 * and no summary covers them all. Use the engine of the last request actually sent among those being handed off.
 * Summarize a branch of that engine conversation. If unavailable, have the recipient summarize app history. Return reason if unnecessary or no engine is available.
 * Throw the same exception as handoff generation if the protected section alone exceeds the limit.
 */
export function summaryPlanOf(deps: SummaryPlanDeps, session: Session, to: EngineId, toAccount?: string): { plan?: HandoffPlan & { handed: Turn[]; mode: 'full' | 'delta'; threadId?: string;
  model: string; account?: string }; reason?: string; reasonI18n?: WireText } {
  const handoff = deps.handoffFor(session, session.turns, to, false, toAccount);
  if (!handoff) return { reason: `다음 요청은 ${withJosa(ENGINE_LABELS[to], '으로/로')} 하던 대화를 그대로 이어 써서 넘길 기록이 없어.`, reasonI18n: wire('wireRequests.summary.sameThread', { to: withJosa(ENGINE_LABELS[to], '으로/로'), ...{ toEn: ENGINE_LABELS[to] } }) };
  if (!handoff.omitted) return { reason: '넘길 기록이 인계 한도 안이라 요약 없이 원문으로 넘겨.', reasonI18n: wire('wireRequests.summary.withinLimit') };
  const covered = Math.min(handoff.summary?.covers ?? 0, handoff.omitted);
  if (covered >= handoff.omitted) return { reason: '빠지는 앞부분은 이미 만든 요약으로 넘겨.', reasonI18n: wire('wireRequests.summary.alreadySummarized') };
  const { handed, mode } = deps.handedFor(session, session.turns, to, false, toAccount);
  const base = { to, omitted: handoff.omitted, covered, handed, mode };
  const last = [...handed].reverse().find(turn => turn.execution && turn.dispatch !== 'pending' && turn.interruption !== 'app-exit');
  // Summarize under the same account because the original conversation belongs to the engine and account that received the request.
  const from = last?.execution?.engine;
  const fromAccount = last?.execution?.account?.id;
  const thread = from ? threadsOf(session)?.[threadSlot(from, fromAccount)]?.threadId : undefined;
  if (from && thread && last?.execution && summarizesThread(from) && !hasImportedRecord(session) && deps.canSummarize(from, fromAccount)) {
    return { plan: { ...base, by: from, source: 'thread', threadId: thread, model: last.execution.model, ...(fromAccount ? { account: fromAccount } : {}) } };
  }
  if (deps.canSummarize(to, toAccount)) return { plan: { ...base, by: to, source: 'record', model: session.model, ...(toAccount ? { account: toAccount } : {}) } };
  const engines = [...new Set([from, to].filter((engine): engine is EngineId => Boolean(engine)))];
  const names = engines.map(engine => originLabel(engine, 'ko')).join('와 ');
  const left = handoff.omitted - covered;
  return { reason: `${names} 모두 지금 넘길 요약을 만들 수 없어. 요약 없이 보내면 앞 요청 ${left}개가 인계에서 빠져. 엔진 상태를 확인하거나 그대로 보내 줘.`,
    reasonI18n: wire('wireRequests.summary.unavailable', { names, left, ...{ namesEn: engines.map(engine => originLabel(engine, 'en')).join(' and ') } }) };
}
