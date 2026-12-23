// Schedule-to-chat mappings shared by the desktop sidebar (renderer/schedule-marks.ts) and mobile rows (backend/remote-rows.ts).
// Pure functions import only shared and logic modules and return raw data without UI text.
import type { EngineId } from '../shared/core-types';
import type { ScheduleView } from '../shared/schedules';

/** Clock indicator data. same continues a linked chat and new marks the latest chat created by the schedule. Copy nextAt and paused directly from the schedule. */
export interface ScheduleMark {
  id: string;
  name: string;
  kind: 'same' | 'new';
  nextAt?: string;
  paused?: true;
}

/** Raw data for a schedule submenu item on a chat row. */
export interface ScheduleMenuEntry {
  id: string;
  name: string;
  engine: EngineId;
  projectPath: string;
  done: boolean;
}

export interface ScheduleMarkData {
  /** Chat ID → schedules represented by that chat, in input order. */
  marks: Map<string, ScheduleMark[]>;
  /** All schedules in input order. */
  entries: ScheduleMenuEntry[];
  /** Chat ID → IDs of schedules linked via chat {kind:'same', sessionId}. */
  linked: Map<string, Set<string>>;
}

/** Schedule fields used to compute indicators. */
export type ScheduleMarkSource = Pick<ScheduleView, 'id' | 'name' | 'engine' | 'projectPath' | 'done' | 'chat' | 'lastSessionId' | 'runs' | 'local' | 'script' | 'nextAt' | 'paused'>;

/**
 * Choose one representative chat for each existing unfinished schedule, including paused schedules.
 * Take the first live chat among chat.sessionId for 'same', lastSessionId and runs in newest-first order.
 * Skip schedules with chat.kind 'none'. Determine liveness across all chats before search or project filtering.
 */
export function buildScheduleMarks(schedules: readonly ScheduleMarkSource[], alive: (id: string) => boolean): ScheduleMarkData {
  const marks = new Map<string, ScheduleMark[]>();
  const linked = new Map<string, Set<string>>();
  const entries: ScheduleMenuEntry[] = [];
  for (const schedule of schedules) {
    // Local and script tasks have no chat links and reject link requests.
    if (schedule.local || schedule.script) continue;
    entries.push({ id: schedule.id, name: schedule.name, engine: schedule.engine, projectPath: schedule.projectPath, done: Boolean(schedule.done) });
    const sameId = schedule.chat?.kind === 'same' ? schedule.chat.sessionId : undefined;
    if (sameId) {
      const set = linked.get(sameId);
      if (set) set.add(schedule.id); else linked.set(sameId, new Set([schedule.id]));
    }
    if (schedule.done || schedule.chat?.kind === 'none') continue;
    const id = sameId && alive(sameId) ? sameId
      : schedule.lastSessionId && alive(schedule.lastSessionId) ? schedule.lastSessionId : schedule.runs.find(run => run.sessionId && alive(run.sessionId))?.sessionId;
    if (!id) continue;
    const mark: ScheduleMark = { id: schedule.id, name: schedule.name, kind: sameId && id === sameId ? 'same' : 'new',
      ...(schedule.nextAt !== undefined ? { nextAt: schedule.nextAt } : {}), ...(schedule.paused ? { paused: true as const } : {}) };
    const list = marks.get(id);
    if (list) list.push(mark); else marks.set(id, [mark]);
  }
  return { marks, entries, linked };
}
