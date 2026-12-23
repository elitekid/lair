// Schedule request types. See src/backend/requests/schedules.ts for handlers.
import type { EngineId } from '../core-types';
import type { ScheduleInput } from '../schedules';
import type { ListEffectsRequest } from './history-actions';
import type { TaskActionRequest } from './task-actions';
export type { ListEffectsResult } from './history-actions';
export type { TaskActionRequestResult } from './task-actions';

/** Schedule requests. */
export type ScheduleRequest =
  /** Create a schedule without id or edit one by id. Apply each requestId only once. Creation requires name, prompt, repeat and projectPath. Edits preserve all omitted fields. */
  | { kind: 'schedule-save'; requestId: string; id?: string; schedule: Partial<Omit<ScheduleInput, 'engine' | 'model'>> & {
        /** AI schedules send engine even with engineAny for backward compatibility. Local and script tasks may omit it. */
        engine?: EngineId;
        /** Omit for the engine's default model. engineAny runs use a model of the selected size. */
        model?: string };
      /** Save a single command line with script tasks only. Omit to keep the saved command. Preserve other action settings and stop any running script if the command changes. */
      command?: string;
      /** Marks saves from a current task UI that supports task fields. Preserve saved AI instructions on edits and bypass the rejection for older remote UIs. */
      taskForm?: true }
  /** Change only the schedule link. same resumes that chat, none archives without automatic runs and new creates a chat per run. Apply from the next unaccepted run. Returns Snapshot. */
  | { kind: 'schedule-link'; id: string; chat: NonNullable<ScheduleInput['chat']> }
  /** Control a schedule by full id or unique prefix (such as eight characters). run executes once now independently of the schedule, deduplicated by requestId. seen marks failures as read. */
  /** For run, eventKey selects an event to consume if pending or replay if last. Run without an event if none is selected. */
  /** For delete, chats='delete' also removes chats created by this schedule containing only scheduled requests, except running or protected chats. Omit to delete only the schedule. */
  | { kind: 'schedule-action'; id: string; action: 'pause' | 'resume' | 'run' | 'delete' | 'seen'; requestId?: string; eventKey?: string; chats?: 'delete' }
  /** List schedules for AI app actions. Return ScheduleListResult with five recent runs and only a preflight presence flag. Supply a full id for one schedule. */
  | { kind: 'schedule-list'; id?: string }
  /** Let AI in a scheduled chat end the schedule when its end condition is met. Accept only app actions from that schedule's latest run. note gives a one-line reason up to 200 characters. */
  | { kind: 'schedule-finish'; id: string; note?: string }
  /** Read local task runs and gaps newest first. Returns ScheduleLocalLog. Use the previous nextOffset as offset. */
  | { kind: 'schedule-local-log'; id: string; offset?: number }
  | ListEffectsRequest
  | TaskActionRequest;
