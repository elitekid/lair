// Append progress entries to turn.activity using only the turn and supplied values without a service object.
import { randomUUID } from 'node:crypto';
import { wire } from '../shared/i18n/wire';
import type { Activity, Turn } from '../shared/contracts';
import { ACTIVITY_LIMIT } from './engine-contract';

/** Replace engine progress by matching ID or append it. For unstorable entries without activity, only remove empty lists. */
export function upsertTurnActivity(turn: Turn, activity: Activity | undefined): void {
  const list = turn.activity ??= [];
  if (!activity) { if (!list.length) delete turn.activity; return; }
  const index = list.findIndex(entry => entry.id === activity.id);
  if (index >= 0) list[index] = activity;
  else if (list.length < ACTIVITY_LIMIT) list.push(activity);
  else turn.activityDropped = (turn.activityDropped ?? 0) + 1;
}

/**
 * Record app termination of a stalled command for stalled-commands.ts. Mask the full first command line before truncating to 120 characters.
 * If full, evict the oldest entry and increment the dropped count to retain the termination notice.
 */
export function addStallNotice(turn: Turn, minutes: number, command: string, redact: (text: string) => string): void {
  const shown = redact(command).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
  const at = new Date().toISOString();
  const list = turn.activity ??= [];
  if (list.length >= ACTIVITY_LIMIT) {
    list.shift();
    turn.activityDropped = (turn.activityDropped ?? 0) + 1;
  }
  list.push({ id: `stall:${list.length}:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'declined',
    title: /* i18n-keep: legacy Korean field paired with a localization key */ `명령이 ${minutes}분 동안 진행이 없어 앱이 멈췄습니다: ${shown}`,
    titleI18n: wire('wireExtra.stall.stopped', { minutes: String(minutes), command: shown }), startedAt: at, completedAt: at });
}
