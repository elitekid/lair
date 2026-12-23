// Schedule list logic shared by the desktop panel (renderer/schedule-list.ts) and mobile projection (remote/phone-shapes.ts).
// Pure functions import only shared and logic modules and return raw data without UI text.
import type { ScheduleEventInfo, ScheduleView } from '../shared/schedules';

/** Recurrence and monitoring state used to select an event for an immediate run. */
export type ScheduleRunEventSource = Pick<ScheduleView, 'repeat' | 'github'>;

/** Prefer the first pending event, then the latest event, then null. Return null for non-event schedules or missing monitoring state. */
export function scheduleRunEvent(schedule: ScheduleRunEventSource): { event: ScheduleEventInfo; pending: boolean } | null {
  if (schedule.repeat.kind !== 'github' || !schedule.github) return null;
  const first = schedule.github.pending[0];
  if (first) return { event: first, pending: true };
  return schedule.github.latest ? { event: schedule.github.latest, pending: false } : null;
}

/** Failure filter inputs. Local and script tasks use only the last result listed in localState. */
export type ScheduleFailureSource = Pick<ScheduleView, 'local' | 'script' | 'localState' | 'failSeq' | 'seenFailSeq'>;

/** Match regular schedules with an unseen failure sequence number and local or script tasks whose last run failed or timed out. */
export function scheduleFailureUnseen(schedule: ScheduleFailureSource): boolean {
  if (schedule.local || schedule.script) {
    const result = schedule.localState?.lastResult;
    return result === 'fail' || result === 'timeout';
  }
  return (schedule.failSeq ?? 0) > (schedule.seenFailSeq ?? 0);
}
