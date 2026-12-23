// Derived UI data linking schedules and conversations.
// The sidebar clock and conversation schedule submenu share raw data without labels. Rebuild only when app.snapshot schedules or sessions array references change.
// logic/schedule-marks.ts centralizes computation shared with mobile rows in backend/remote-rows.ts.
import type { SessionSummary } from '../shared/contracts.js';
import type { ScheduleView } from '../shared/schedules.js';
import { buildScheduleMarks, type ScheduleMark, type ScheduleMarkData, type ScheduleMenuEntry } from '../logic/schedule-marks.js';
import { app } from './state.js';
import { summaryIndex } from './sub-sessions.js';

export type { ScheduleMark, ScheduleMenuEntry } from '../logic/schedule-marks.js';

const EMPTY_MARKS = new Map<string, ScheduleMark[]>();
const NO_IDS: ReadonlySet<string> = new Set();

let memo: { schedules: ScheduleView[]; sessions: SessionSummary[]; data: ScheduleMarkData } | null = null;

/** Choose representative conversations from all app.snapshot.sessions before search or project filtering. */
function data(): ScheduleMarkData | null {
  const schedules = app.snapshot?.schedules;
  const sessions = app.snapshot?.sessions;
  if (!schedules || !sessions) return null;
  if (memo?.schedules === schedules && memo.sessions === sessions) return memo.data;
  const alive = summaryIndex(sessions);
  memo = { schedules, sessions, data: buildScheduleMarks(schedules, id => alive.has(id)) };
  return memo.data;
}

/** Map conversation IDs to schedules they represent for both row clocks and cache keys. */
export function scheduleMarks(): Map<string, ScheduleMark[]> {
  return data()?.marks ?? EMPTY_MARKS;
}

/** Schedules represented by this conversation in snapshot order, or an empty list. */
export function scheduleMarksOf(sessionId: string): ScheduleMark[] {
  return scheduleMarks().get(sessionId) ?? [];
}

/** Raw schedule menu entries in snapshot order. */
export function scheduleMenuEntries(): ScheduleMenuEntry[] {
  return data()?.entries ?? [];
}

/** Schedule IDs linked here via chat {kind:'same', sessionId}. */
export function scheduleLinkedIds(sessionId: string): ReadonlySet<string> {
  return data()?.linked.get(sessionId) ?? NO_IDS;
}
