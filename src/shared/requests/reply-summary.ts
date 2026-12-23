// Quick conversation and reply summaries. Store only reply and selection summaries. The backend validates input.

/** Authoritative reply summary character limits shared by backend checks, storage and UI guidance. */
export const REPLY_SUMMARY_LIMITS = { replyMin: 400, replyMax: 40000, selectionMin: 80, selectionMax: 20000, selectionPerTurn: 20 } as const;

/** reply targets the entire final answer. selection targets user-selected reply text. */
export type ReplySummaryScope = 'reply' | 'selection';

/**
 * Stored reply summary. quote contains the first 80 selected characters for selection only. text is a Markdown list. engine and model identify the generator.
 */
export interface ReplySummaryItem {
  id: string;
  sessionId: string;
  turnId: string;
  scope: ReplySummaryScope;
  quote?: string;
  text: string;
  engine: string;
  model: string;
  createdAt: string;
}

/** The UI handles reply summary failures by request error code independently of message text. */
export type ReplySummaryErrorCode = 'reply-growing' | 'too-short' | 'too-long' | 'unsupported-engine' | 'no-reply' | 'failed';

/**
 * List turns with saved summaries as { turns: { turnId, count }[] }. count includes reply and selection summaries. Skip model calls.
 */
export type ReplySummaryListRequest = { kind: 'reply-summary-list'; sessionId: string };

/**
 * Read { items: ReplySummaryItem[] } for one turn, reply first then selections newest first. Skip model calls.
 */
export type ReplySummaryGetRequest = { kind: 'reply-summary-get'; sessionId: string; turnId: string };

/**
 * A paid model call summarizes scope reply by default. Use final text without progress or tool traces, reject under 400 characters as too-short and truncate to 40000. selection requires trimmed text of 80–20000 characters.
 * Send only that text to the lightest model on the conversation engine and account (configurable per engine). Exclude context, tools, MCP, app instructions and shared memory. Retry once if the result is no shorter. Reuse shorter saved results for identical text without calling the model (cached true) unless refresh requests replacement.
 * Reject unfinished turns with reply-growing. Return { item, cached, saved }. Keep 20 selection summaries per turn, evicting oldest first.
 * Without turnId, use the latest completed turn with final text, skipping active turns. Reject with no-reply if none qualifies.
 * On save failure return the summary with saved false without another model call. Unsaved items stay out of lists and reads.
 * For the latest answer use scope reply without turnId. Omit sessionId for this conversation. Paid calls use a change confirmation card according to approval mode.
 */
export type ReplySummaryRunRequest = { kind: 'reply-summary-run'; sessionId: string; turnId?: string; scope?: ReplySummaryScope; text?: string; refresh?: boolean };

/**
 * Delete a saved summary by ReplySummaryItem.id and return { ok: true }.
 */
export type ReplySummaryDeleteRequest = { kind: 'reply-summary-delete'; sessionId: string; turnId: string; id: string };

/**
 * Read { models } mapping engine IDs to summary model IDs. Missing engines automatically select the lightest model.
 */
export type ReplySummarySettingsRequest = { kind: 'reply-summary-settings' };

/**
 * Replace the entire engine ID to summary model ID mapping. Omitted engines use automatic selection. Return saved { models }.
 */
export type ReplySummarySettingsSetRequest = { kind: 'reply-summary-settings-set'; models: Partial<Record<string, string>> };

/** Check summary eligibility from the conversation list without opening content. */
export interface ConversationSummaryAvailability { canSummarizeConversation?: true }

/** Generate a short conversation summary from recent exchanges and existing compaction summaries. The paid model call returns { text }. */
export type ConversationSummaryRequest = { kind: 'conversation-summary-run'; sessionId: string };

/** Combine the seven conversation and reply summary request variants into one AppRequest member. */
export type ReplySummaryRequest =
  | ConversationSummaryRequest
  | ReplySummaryListRequest
  | ReplySummaryGetRequest
  | ReplySummaryRunRequest
  | ReplySummaryDeleteRequest
  | ReplySummarySettingsRequest
  | ReplySummarySettingsSetRequest;

/** Combine the response type for each reply summary request into one AppRequestResult member. */
export type ReplySummaryResult =
  | { text: string }
  | { turns: { turnId: string; count: number }[] }
  | { items: ReplySummaryItem[] }
  | { item: ReplySummaryItem; cached: boolean; saved: boolean }
  | { ok: true }
  | { models: Partial<Record<string, string>> };
