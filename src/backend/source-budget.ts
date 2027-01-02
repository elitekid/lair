// Character budget for request sources, moved unchanged from service.ts.
import type { Session, Turn } from '../shared/contracts';
import { wire, type WireText } from '../shared/i18n/wire';
import { threadSlot } from '../logic/records';
import { threadsOf } from './live-copies';

/** Maximum character budget, fallback for unknown context limits and project source allocation. */
const SOURCE_BUDGET_MAX = 80_000;
const SOURCE_BUDGET_UNKNOWN = 40_000;

/** Budget by available context using the last request's context size on the same engine thread or a conservative fallback. slot is this request's thread binding key. */
export function sourceBudget(session: Session, slot: string, prior: Turn[]): { chars: number; known: boolean; note: string; noteI18n: WireText } {
  let context: Turn['context'];
  if (!session.temporary && threadsOf(session)?.[slot]?.threadId) {
    for (let i = prior.length - 1; i >= 0; i--) {
      const item = prior[i];
      if (item.context && item.execution && threadSlot(item.execution.engine, item.execution.account?.id) === slot) {
        context = item.context;
        break;
      }
    }
  }
  if (!context || !(context.max > 0) || !(context.tokens >= 0)) {
    return { chars: SOURCE_BUDGET_UNKNOWN, known: false, note: 'Context 한도를 확인하지 못해 보수적으로 넣었어', noteI18n: wire('wireDocs.evidence.budgetUnknown') };
  }
  const room = Math.floor(context.max - context.tokens - context.max * 0.25);
  const chars = Math.max(0, Math.min(SOURCE_BUDGET_MAX, room));
  return { chars, known: true, note: `Context 여유 ${Math.max(0, room).toLocaleString('en-US')}토큰 안에서 최대 ${chars.toLocaleString('en-US')}자까지 넣었어`,
    noteI18n: wire('wireDocs.evidence.budgetKnown', { room: Math.max(0, room), chars }) };
}
