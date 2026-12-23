import type { Approval } from './approval';
import type { WireText } from './i18n/wire';

/**
 * Attention item derived from chat history without separate storage.
 * Approvals and questions remain until handled, held items until resumed or cleared. Other items disappear when read.
 */
export interface AttentionItem {
  /** Stable item key. */
  key: string;
  /** browser-wait awaits a user returning a browser tab. The request has ended, so no separate OS notification is needed. */
  kind: 'approval' | 'question' | 'failed' | 'unknown' | 'held' | 'result' | 'delegation' | 'checks' | 'schedule' | 'budget' | 'browser-wait';
  /** Schedule items (kind 'schedule') have no chat and use an empty string. Navigate via scheduleId. */
  sessionId: string;
  sessionTitle: string;
  /** Target request. Stopped queues link to the pending message bubble. */
  turnId?: string;
  queueItemId?: string;
  /** First request line identifying the task. */
  request?: string;
  /** Key and arguments for default request labels only (delegation results, attachments only or delegation). Otherwise display request verbatim. */
  requestI18n?: WireText;
  /** Action awaiting approval, failure or stop reason, or first reply line. */
  detail: string;
  /** Key and arguments for app-generated detail. Otherwise display detail verbatim. */
  detailI18n?: WireText;
  /** Creation time. */
  at: string;
  /** Number of held requests. */
  count?: number;
  /** Approval answerable from the list. Omitted when the requested action was truncated. */
  approval?: { id: string; attemptId: string; kind: Approval['kind']; command?: string; commandI18n?: Approval['commandI18n']; cwd: string; reason?: string; reasonI18n?: Approval['reasonI18n']; origin?: string; url?: string; tabId?: string;
    /** Same ongoing chat approval flag as on command approval cards. */
    repeat?: Approval['repeat'];
    /** mcp-tool approval data with the same redacted JSON input as the chat card (4 KB). */
    mcp?: { label: string; tool: string; title?: string; readOnly?: boolean; destructive?: true; changed?: true; writeConfirm?: true; input?: string };
    /** Same app-action approval data as the chat card. */
    appAction?: Approval['appAction'];
    /** Same browser-action approval data as the chat card. */
    browserAction?: Approval['browserAction'] };
  /** Question card to open on click. */
  approvalId?: string;
  /** Delegation awaiting command approval and its card. */
  delegationId?: string;
  /** Completed checks link to the PR section of the folder's changed files panel. */
  checks?: AttentionChecks;
  /** Failed schedule run (kind 'schedule'). Click to expand it in the schedules panel. */
  scheduleId?: string;
}

/** PR data for completed check notifications and attention items. */
export interface AttentionChecks { number: number; title: string; outcome: 'pass' | 'fail'; folder: string; url: string }

export interface SessionUnreadOutcome {
  /** Latest unread completion, failure or unknown outcome timestamp. Used as through when marking items read. */
  unreadOutcome?: { at: string; answerOnly: boolean };
}

/** Navigation target for OS notification clicks and list selections. */
export interface AttentionTarget {
  sessionId: string;
  kind: AttentionItem['kind'];
  turnId?: string;
  queueItemId?: string;
  approvalId?: string;
  delegationId?: string;
  checks?: AttentionChecks;
  scheduleId?: string;
}

/** New attention item announced by the main process via OS or in-window notifications. */
export interface AttentionEvent extends Omit<AttentionTarget, 'kind'> {
  /** Notification type. browser-wait only updates the list and badge because the request completion already triggered a notification. */
  kind: Exclude<AttentionItem['kind'], 'browser-wait'>;
  /** Original chat title used verbatim in phone notifications. */
  title: string;
  /** Local notification title key and arguments including status. Fall back to title. */
  titleI18n?: WireText;
  /** Body key and arguments without status, always paired with titleI18n. Older connections use bodyI18n. */
  detailI18n?: WireText;
  /** Temporary chat event excluded from remote and OS notifications. */
  temporary?: true;
  /** Results requiring no user action from automated turns (AI instructions, result delivery or schedules). Phones notify only with prefs.autoTurns enabled. Local clients update only the list and badge. */
  auto?: true;
  body: string;
  /** Key and arguments for app-generated body text. Otherwise display body verbatim. */
  bodyI18n?: WireText;
}
