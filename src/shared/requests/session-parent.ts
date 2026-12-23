// Sub-session relationship requests. See src/backend/sub-sessions.ts for rules and src/backend/requests/session-parent.ts for handlers.

import type { EngineId } from '../core-types';

/** Sub-session relationship requests. */
export type SessionParentRequest =
  /** Attach or reparent an existing chat (sessionId) under parentSessionId only when idle (no running requests, pending work or active delegations). Reject cycles. Move the chat and descendants to the parent's organizational folder. Preserve results delivered to the former parent. Returns Snapshot. */
  | { kind: 'session-set-parent'; sessionId: string; parentSessionId: string }
  /** Detach a child chat from its parent. Preserve child results already recorded in the parent. Returns Snapshot. */
  | { kind: 'session-detach-parent'; sessionId: string }
  /** List direct child chats (read only). Return SubSessionChild[] with ID, title, state (running, waiting, idle or failed) and last report time. */
  | { kind: 'session-children'; sessionId: string }
  /** Mark the calling turn's reply for delivery to the parent too. Requests sent directly from a child UI do not automatically report back, so AI calls this when the user requests it. Reject without a parent. Returns ReportToParentResult. */
  | { kind: 'report-to-parent'; sessionId: string }
  /** Draft a revised request for a new local chat after turnId exceeded local model input context. Reuse the failed turn's local account and model. Prepend only prior user decisions and prohibitions that fit the context budget. Send and change nothing. Returns LocalHandoffDraft. */
  | { kind: 'local-handoff-draft'; sessionId: string; turnId: string };

/** 'local-handoff-draft' returns the new chat draft in text and the count of retained lines dropped for budget in dropped on success, otherwise a reason code. A missing local target never triggers cloud fallback. */
export type LocalHandoffDraft =
  | { ok: true; text: string; dropped: number; engine: EngineId; accountId: string; model: string }
  | { ok: false; reason: 'turn-missing' | 'not-local-input' | 'target-missing' };

/** 'report-to-parent' response. If reported is true, the parent receives the result when this reply ends. message is a single line for the model. */
export interface ReportToParentResult { reported: boolean; message: string }
