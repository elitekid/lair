// Shared types and constants for hidden task tabs and their close notifications.
// The runner sends task-frame-release to the main process.

/** Hidden task tab viewport in CSS pixels. */
export const TASK_FRAME_VIEW_WIDTH = 1280;
export const TASK_FRAME_VIEW_HEIGHT = 720;
/** Maximum simultaneous hidden task tabs. */
export const TASK_FRAME_VIEW_MAX = 4;
/** Character limit for page reads. */
export const TASK_FRAME_TEXT_MAX = 20_000;

/** Reason a task tab failed to open. */
export type TaskFrameError = 'closing' | 'load-failed' | 'capture-failed' | 'limit' | 'timeout';

/** Close hidden tabs when a task is disabled or deleted. Close all if scheduleId is absent. */
export interface TaskFrameRelease { kind: 'task-frame-release'; scheduleId?: string }
