// Request types for preparing, looking up and retrying submissions.

import type { BudgetSize } from '../request-budget';
import type { SnapshotKnown } from '../turn-diff';

/** Persistent submission ledger status. absent, content-mismatch and persist-pending are lookup results only. */
export type RequestReceiptState = 'prepared' | 'accepted' | 'queued' | 'dispatching' | 'running' | 'completed' | 'held' | 'persist-pending' | 'unknown' | 'absent' | 'content-mismatch' | 'discarded';

/**
 * Per-item result for discard-prepared and dismiss-prepared. If done is false, nothing changed and state shows the current status
 * (a post-submission state instead of 'prepared' if another device just sent it, or 'absent' if missing).
 */
export interface PreparedChangeItem { requestId: string; done: boolean; state: RequestReceiptState }
export interface PreparedChangeResult { results: PreparedChangeItem[] }

/** Prepare, look up or retry a submission. */
export type SessionRunRequest =
  | { kind: 'queue-edit'; sessionId: string; itemId: string; text: string }
  | { kind: 'queue-cancel'; sessionId: string; itemId: string }
  | { kind: 'queue-send'; sessionId: string; itemId: string }
  | { kind: 'queue-resume'; sessionId: string }
  | { kind: 'queue-clear'; sessionId: string }
  /** Prepare before acceptance. Persist only the prepared receipt without running a model. Reject unbound hostId. */
  | { kind: 'prepare-send'; sessionId: string; requestId: string; text: string; attachmentIds?: string[]; draftRevision?: number }
  /** Look up an authenticated session's receipt using only a server-trusted hostId. expectedContentHash can yield content-mismatch. */
  | { kind: 'request-receipt'; sessionId: string; requestId: string; expectedContentHash?: string }
  /** List prepared receipts for the authenticated session. */
  | { kind: 'list-prepared'; sessionId: string }
  /** Read all undismissed prepared receipts for this host across chats, including chat titles. */
  | { kind: 'list-prepared-all' }
  /** Discard a prepared receipt awaiting acceptance (display state waiting). Discarded IDs cannot run again. */
  | { kind: 'discard-prepared'; sessionId: string; requestIds: string[] }
  /** Dismiss from the list by setting only dismissedAt, leaving execution status unchanged. Skip entries displayed as waiting. */
  | { kind: 'dismiss-prepared'; sessionId: string; requestIds: string[] }
  /**
   * Repeat a completed turn by sending the text and attachments of turnId under a new requestId.
   * Preserve the draft and append to the queue if a request is running.
   */
  | { kind: 'repeat-turn'; sessionId: string; turnId: string; requestId: string }
  /** Undo the last user message. Stop any active run, remove the message and subsequent reply from this chat, rewind engine context and restore text and attachments to the composer. */
  | { kind: 'send-cancel'; sessionId: string; turnId: string; steerId?: string }
  /** Start the settings assistant from a topic chip without changing the composer or draft. Block this AI app action because AI can use send for the same flow. */
  | { kind: 'settings-topic-start'; sessionId: string; requestId: string; topic: string; text: string }
  /** Finish setup by closing the final group. This UI action is unavailable to AI app actions. */
  | { kind: 'settings-topics-close'; sessionId: string };

/**
 * With preparedRequestId, send runs only the content prepared under that ID (web reconnect).
 * Local and app clients continue to omit preparedRequestId.
 */
export type SendRequest = { kind: 'send'; sessionId: string; requestId: string; text: string; attachmentIds?: string[]; draftRevision?: number; preparedRequestId?: string;
    /** One-line card title for a message sent by AI from another chat. */
    requestTitle?: string;
    /** Budget for this request from the user composer. Stripped from AI app actions. */
    budgetSize?: BudgetSize;
    /** User confirmation to send without missing extra project folders for this request. Only the user composer supplies this. */
    omitMissingFolders?: true;
    /** Said in voice chat. The reply is asked to be short and spoken. Only the voice chat screen supplies this. @gatewayOnly */
    spoken?: true;
    /** Full-state fingerprints held by a local window. The reply then carries only changed list rows. Ignored for remote and AI callers. @gatewayOnly */
    known?: SnapshotKnown };
