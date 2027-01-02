// Append progress entries to turn.activity using only the turn and supplied values without a service object.
import type { Activity, Turn } from '../shared/contracts';
import { ACTIVITY_LIMIT } from './engine-contract';
import { activityList, countDroppedActivity, deleteActivity, pushActivity, replaceActivity } from './turn-state';

/** Replace engine progress by matching ID or append it. For unstorable entries without activity, only remove empty lists. */
export function upsertTurnActivity(turn: Turn, activity: Activity | undefined): void {
  const list = activityList(turn);
  if (!activity) { if (!list.length) deleteActivity(turn); return; }
  const index = list.findIndex(entry => entry.id === activity.id);
  if (index >= 0) replaceActivity(list, index, activity);
  else if (list.length < ACTIVITY_LIMIT) pushActivity(list, activity);
  else countDroppedActivity(turn);
}
