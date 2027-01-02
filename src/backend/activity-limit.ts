import type { Activity, Turn } from '../shared/contracts';
import { TURN_ACTIVITY_DETAIL_LIMIT } from '../shared/session-run';
import { truncateActivity } from './turn-state';

/** Trim the live result once, before its first persistence copy is made. */
export function limitTurnActivity(turn: Turn): void {
  const entries = turn.activity?.filter((item): item is Activity & { detail: string } =>
    item.kind !== 'file-change' && !!item.detail);
  if (!entries || entries.reduce((sum, item) => sum + item.detail.length, 0) <= TURN_ACTIVITY_DETAIL_LIMIT) return;

  // Lower the longest details together. Reserve shorter texts first without reordering the turn.
  entries.sort((a, b) => a.detail.length - b.detail.length);
  let remaining = TURN_ACTIVITY_DETAIL_LIMIT;
  for (const [index, item] of entries.entries()) {
    const keep = Math.floor(remaining / (entries.length - index));
    if (item.detail.length > keep) {
      truncateActivity(item, item.kind === 'command'
        ? item.detail.slice(item.detail.length - keep).replace(/^[\uDC00-\uDFFF]/, '')
        : item.detail.slice(0, keep).replace(/[\uD800-\uDBFF]$/, ''));
    }
    remaining -= item.detail.length;
  }
}
