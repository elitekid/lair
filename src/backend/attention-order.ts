// Pure attention sorting requires no service state.
import type { AttentionItem } from '../shared/contracts';

/** Order approvals and questions first, then failures and unknown outcomes, stalled queues, pending delegation command approvals and new results. */
const ATTENTION_RANK: Record<AttentionItem['kind'], number> = { approval: 0, question: 0, failed: 1, unknown: 1, held: 2, delegation: 2.5, result: 3, checks: 1, schedule: 1, budget: 1, 'browser-wait': 0 };

/** Oldest first for approvals and questions, newest first for everything else. */
export function sortAttention(items: AttentionItem[], extra: AttentionItem[] = []): AttentionItem[] {
  items = extra.length ? [...items, ...extra] : items;
  return items.sort((a, b) => ATTENTION_RANK[a.kind] - ATTENTION_RANK[b.kind]
    || (ATTENTION_RANK[a.kind] === 0 || a.kind === 'delegation' ? Date.parse(a.at) - Date.parse(b.at) : Date.parse(b.at) - Date.parse(a.at)));
}
