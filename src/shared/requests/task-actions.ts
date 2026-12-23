// Task script request types.
import type { DryRunState, TaskActionSettings, TaskActionSettingsPatch, TaskExportBundle, TaskImportResult, TaskStateDetail, TaskStateView, TaskWebhookInfo } from '../task-actions';

export type TaskActionRequest =
  /** Read script task settings (command and limits). id identifies the schedule. */
  | { kind: 'task-action-get'; id: string }
  /** Change script task settings. Omitted fields keep saved values or defaults. Require command if previously unset. Set deliver or chain to null to clear just that setting. Null settings remove the command, close events awaiting human action or execution and stop active runs. Scripts exchange one JSON object per line over standard I/O, calling {type:'call',id,op,args} and finishing with {type:'result',result,note}. Task tab operations are read, click, fill, press, goto, screenshot, evaluate, fetch and wait. Local operations are windows{titleIncludes}, clipboard{includes} and hotkey{accelerator}. */
  | { kind: 'task-action-set'; id: string; settings: TaskActionSettingsPatch | null }
  /** Read the last event summary, execution and human wait states, today's AI call count and progress. Omit event notes. */
  | { kind: 'task-state-get'; id: string }
  /** Read the last event including notes and the progress note. */
  | { kind: 'task-state-detail-get'; id: string }
  /** Run the task shell script locally in the background for a dry run. Return runId and status accepted immediately. Perform reads, goto and GET fetch but suppress changes such as click, fill, press, evaluate and POST fetch. Read results with task-dry-run-get. */
  | { kind: 'task-dry-run'; id: string }
  /** Read dry run progress, results, steps and failures. Long reports arrive as text chunks. Pass nextOffset as offset to continue. The app retains only a few recent runs per task and returns status unknown for unrecognized runId values. */
  | {
    kind: 'task-dry-run-get'; id: string;
    /** runId from task-dry-run. */
    runId: string;
    // The handler ignores this field. The AI app action layer (app-actions.ts) masks the same result before slicing from this position.
    /** Supply the previous nextOffset to continue reading dry run text. Omit to start at the beginning. */
    offset?: number;
  }
  /** Rerun the specified event now and return its eventId. Default to the first unfinished event or, if none, the last event. */
  | {
    kind: 'task-run-retry'; id: string;
    /** Task event ID to rerun. Use the ID from the AI decision request unchanged. */
    eventId?: string;
  }
  /** End the wait for human input and rerun the script for the same event. */
  | { kind: 'task-resume'; id: string }
  /** Show the task tab awaiting human input on this computer. */
  | { kind: 'task-handoff-show'; id: string }
  /** Read one run trace image as a data URL. name is the image filename in TaskRunTrace. Deleted images return an empty result. */
  | { kind: 'task-shot-get'; id: string; name: string }

  /** Supply script-requested fields (values maps names to text) for eventId awaiting human input and rerun that event once. Reject events that are not waiting. */
  | { kind: 'task-wait-answer'; id: string; eventId: string; values: Record<string, string> }
  /** Export script tasks (ids) as a bundle for another computer. Omit login details, webhook secrets, chat IDs and local paths. Include connection and action command text verbatim. */
  | { kind: 'task-export'; ids: string[] }
  /** Import a task-export bundle as paused tasks. Remap task references within the bundle to new IDs and report cleared fields in needs. */
  | { kind: 'task-import'; bundle: TaskExportBundle }
  /** Read the webhook endpoint (127.0.0.1, including the secret) and deduplication key header name for a webhook-triggered script task. */
  | {
    kind: 'task-webhook-info';
    /** Task ID. If only the name is known, look it up with query in history.list-schedules. */
    id: string;
  };

export type TaskActionRequestResult =
  | { settings?: TaskActionSettings }
  | TaskStateView
  | TaskStateDetail
  | DryRunState
  | { dataUrl?: string }
  | TaskExportBundle
  | TaskImportResult
  | TaskWebhookInfo
  | { id: string; eventId?: string };
