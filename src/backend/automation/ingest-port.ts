// Connect pushed delegation completions and webhooks to execution.
// Allow delegation storage and backend HTTP to call directly without extra service.ts wiring.
import type { TaskIngest } from './action-types';

let port: TaskIngest | undefined;

/** action-setup.ts attaches the runner on creation and clears it with undefined on cleanup. */
export function setTaskIngest(next: TaskIngest | undefined): void { port = next; }

/** Attached runner, or undefined before attachment when events are discarded. */
export function taskIngest(): TaskIngest | undefined { return port; }
