// Types shared by task script storage and execution.
import type { TaskOp, TaskOpResult } from '../../shared/automation-ops';
import type { DryRunState, TaskActionSettings, TaskEvent, TaskProgress } from '../../shared/task-actions';
import type { EffectActor, EffectRow } from '../store-automation';

/** Synchronous SQLite implementation in action-store.ts. */
export interface ActionStore {
  settings(scheduleId: string): TaskActionSettings | undefined;
  setSettings(scheduleId: string, settings: TaskActionSettings | null): void;
  /** Atomically delete action settings and close the task's unfinished events (waiting and pending). */
  removeAction(scheduleId: string): void;
  /** Most recent event. */
  lastEvent(scheduleId: string): TaskEvent | undefined;
  /** Oldest unfinished event (pending or waiting). */
  openEvent(scheduleId: string): TaskEvent | undefined;
  insertEvent(event: TaskEvent): boolean;
  updateEvent(event: TaskEvent): void;
  /** Close events in this state with a note and return the count. */
  closeEvents(scheduleId: string, states: readonly ('pending' | 'waiting')[], note: string): number;
  /** On pause, subsequent success or newer judgment, set judgeVoid on closed judge events except exceptEventId to prevent recovery on restart. */
  voidJudges(scheduleId: string, exceptEventId?: string): void;
  /**
   * On judge acceptance, atomically record the event and increment the daily count (YYYY-MM-DD at acceptance) only on first insertion, returning true.
   * Propagate failures to callers.
   */
  aiAccept(scheduleId: string, eventId: string, day: string): boolean;
  /** Check for prior judge acceptance to avoid repeat AI calls after restart. */
  aiAccepted(eventId: string): boolean;
  aiUsed(scheduleId: string, day: string): number;
  /** Delete the task. */
  removeSchedule(scheduleId: string): void;
  /**
   * Delivery idempotency key. First acquisition returns fresh true and state pending. Otherwise return existing state. Retain until task deletion.
   */
  claim(key: string, scheduleId: string, action: string): { fresh: boolean; state: 'pending' | 'done' | 'failed' | 'unknown' };
  settleClaim(key: string, state: 'done' | 'failed' | 'unknown'): void;
  /** Release an unsent key to retry with the same request ID. */
  releaseClaim(key: string): void;
  /**
   * Atomically save human responses and reset the waiting event for a fresh run (pending, attempt 0).
   * Return the saved event or undefined without changes unless it belongs to this task and awaits input.
   */
  answer(scheduleId: string, eventId: string, values: Record<string, string>, resumed?: TaskEvent['resumed']): TaskEvent | undefined;
}

/**
 * Connect pushed delegation completions and webhooks via ingest-port.ts. Implemented in event-ingest.ts. Methods never throw.
 * Delegation persistence calls watchingDelegations to check for watchers in memory only.
 */
export interface TaskIngest {
  watchingDelegations(): boolean;
  delegationSettled(info: { sessionId: string; delegationId: string; state: 'completed' | 'failed'; title?: string; excerpt: string; requestId?: string }): void;
  webhook(scheduleId: string, secret: string, eventKey: string | undefined, body: string, contentType?: string): 'accepted' | 'duplicate' | 'not-found';
  /** Get or create and save the webhook secret. Return undefined for other tasks. */
  webhookSecret(scheduleId: string): string | undefined;
}

/** Record mutation effects as unknown before dispatch and update on completion. */
export interface EffectIntent { (effect: { actor: EffectActor; action: string; target: string; args?: unknown }): (result: EffectRow['result'], label?: string) => void }

/** Serialize tab operations per task. Request handlers share the runner's implementation. */
export interface TaskBrowser {
  op(scheduleId: string, op: TaskOp, signal?: AbortSignal): Promise<TaskOpResult>;
}

/** Runner interface exposed by action-runner.ts to request handlers. */
export interface ActionEngine {
  state(scheduleId: string): { running: boolean; waiting: boolean; progress?: TaskProgress };
  /** On configuration change, pause or deletion, stop the script and suppress remaining calls. */
  stop(scheduleId: string): void;
  /** After removeAction, invalidate the run generation, clear timers and in-memory human waits, then return the tab. */
  detach(scheduleId: string): void;
  /** Reserve a run slot and return accepted immediately. Run once in the background. */
  dryRun(scheduleId: string): DryRunState;
  /** Recent dry runs per task in backend memory. Unrecognized runs have status unknown. */
  dryRunGet(scheduleId: string, runId: string): DryRunState;
  /** The handler determines actor independently of request arguments. */
  /** Return the rerun event ID. Throw before running if expected is supplied and differs. */
  retry(scheduleId: string, actor: EffectActor, expected?: string): string;
  resume(scheduleId: string, actor: EffectActor): void;
  show(scheduleId: string, actor: EffectActor): Promise<void>;
  /** Fill in a waiting event and rerun it once. Throw unless awaiting human input. */
  answer(scheduleId: string, eventId: string, values: Record<string, string>, actor: EffectActor): void;
}
