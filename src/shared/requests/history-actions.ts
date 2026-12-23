// Keep history.<kind> AI argument types and effects outside remote fingerprint files such as contracts.ts and ipc-channels.ts. Notes use ./note-actions.ts.
// src/host/request-gate.ts and src/backend/app-action-catalog.ts share the effect table.

/** This table explicitly assigns view (read) or change (write) to history channels independently of prefixes. */
export const HISTORY_CHANNELS = {
  'lair:read-handoff': 'view',
  'lair:read-compaction': 'view',
  'lair:read-delegation': 'view',
  'lair:read-delivery': 'view',
  'lair:read-turn': 'view',
  'lair:find-in-session': 'view',
  'lair:session-state': 'view',
  'lair:list-projects': 'view',
  'lair:list-tags': 'view',
  'lair:list-project-groups': 'view',
  'lair:list-attention': 'view',
  'lair:list-schedules': 'view',
  'lair:read-schedule': 'view',
  'lair:list-worktrees': 'view',
  'lair:list-chat-folders': 'view',
  'lair:list-delegations': 'view',
  'lair:list-children': 'view',
  'lair:list-account-models': 'view',
  'lair:list-session-files': 'view',
  'lair:list-file-sessions': 'view',
  'lair:list-computers': 'view',
  'lair:list-effects': 'view',
  'lair:save-draft': 'change',
  'lair:remove-unused-files': 'change',
} as const satisfies Record<string, 'view' | 'change'>;

/** Read recorded effects newest first. Pass nextOffset as offset to continue. */
export interface ListEffectsRequest {
  kind: 'list-effects';
  /** Only effects of this task. */
  scheduleId?: string;
  /** Only this actor type (person, ai or task). */
  actorKind?: 'person' | 'ai' | 'task';
  /** Only this exact action name, such as local-command or schedule-save. */
  action?: string;
  /** Only entries at or after this ISO timestamp. */
  from?: string;
  /** Only entries at or before this ISO timestamp. */
  to?: string;
  /** Item offset. Pass nextOffset from the result. */
  offset?: number;
}
export type EffectActor =
  | { kind: 'person'; via: 'window' | 'remote'; device?: string }
  | { kind: 'ai'; sessionId: string; engine?: string; turnId?: string }
  | { kind: 'task'; scheduleId: string; runId?: string };

export interface EffectRow {
  id: string; at: string; actor: EffectActor; action: string; target: string;
  detail: unknown; result: 'done' | 'failed' | 'unknown'; effectKey?: string;
}

export interface ListEffectsResult {
  items: EffectRow[];
  offset: number;
  nextOffset?: number;
}

/**
 * AI history.<kind> argument types. Remove 'lair:' from the IPC channel to obtain kind.
 * Main adds forAi outside model input.
 */
export type HistoryAppAction =
  /** Read the full handoff text prepended to a request. For long text, pass nextOffset as offset to continue. */
  | { kind: 'read-handoff'; sessionId: string;
      /** ID of the turn carrying the handoff. */
      turnId: string;
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read the full summary the engine uses to resume after context compaction. For long text, pass nextOffset as offset to continue. */
  | { kind: 'read-compaction'; sessionId: string;
      /** Compaction record ID. */
      compactionId: string;
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read delegation instructions or output (default). For long text, pass nextOffset as offset to continue. */
  | { kind: 'read-delegation'; sessionId: string;
      /** Delegation ID. */
      delegationId: string;
      /** Use task for instructions, result for output (default), partial for interim output or activity for engine-reported worker tool calls (one or two lines each). */
      part?: 'task' | 'result' | 'partial' | 'activity';
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read the full delegation result prepended to a request. For long text, pass nextOffset as offset to continue. */
  | { kind: 'read-delivery'; sessionId: string;
      /** ID of the turn carrying the result. */
      turnId: string;
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read a past turn verbatim, either user input (prompt, including mid-turn instructions) or the final AI reply (answer, default). Verify details missing from summaries after a restart or engine switch. Get turnId from find-in-session or the handoff. For long text, pass nextOffset as offset to continue. */
  | { kind: 'read-turn'; sessionId: string;
      /** Turn ID to read. */
      turnId: string;
      /** Use prompt for user input or answer for the final AI reply (default). */
      part?: 'prompt' | 'answer';
      /** UTF-16 offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Find matching turns (items) in chat prompts, replies, attachments, delegation instructions and prepended child chat or delegation results (delivery). Each item includes turnId, matching fields (where) and any delivered delegation or child chat names (delivery). Use turnId with read-delivery for full results or read-turn for original prompts and replies. An empty query lists all and only turns carrying results. Pass nextOffset as offset to continue. */
  | { kind: 'find-in-session'; sessionId: string;
      /** Search text up to 200 characters. Leave empty for turns carrying results. */
      query?: string;
      /** Turn ID list position. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Summarize another chat's title, engine, model, next account (accountId and accountName, plus accountDefault:true for engine default), working directory, running and lock states, turn count and latest ID, direct delegations (list-delegations for pending ones), main engine usage excluding delegations, pending handoff and draft. handoff.state is none, not-now (running, checking attachments or locked, so calculation is deferred) or planned. Read turn bodies with bridge.sessionTurns. Always include projectId and queue counts (pending, held, waiting). Include folderId and parentSessionId when present. For mid-turn auto-compaction, autoCompactions includes the total count and pre-compaction tokens per recent turn (null if unavailable). The engine omits usage for compaction calls. */
  | { kind: 'session-state'; sessionId: string;
      /** Use queue for pending items (ID, state, instruction prefix, hold reason and dependency). Omit for draft text. */
      part?: 'queue';
      /** Pass nextOffset as offset. Use UTF-16 draft positions when part is omitted and item positions for queue. */
      offset?: number;
      /** With part set to queue, read this single item's full instructions from textOffset instead of the list. */
      itemId?: string;
      /** Previous textVersion when continuing by itemId. Return from the start with changed if the text has changed. */
      textVersion?: string;
      /** UTF-16 body offset. Use nextOffset unchanged. */
      textOffset?: number; forAi?: true }
  /** List registered project IDs, names and paths to find projectId for request.set-session-project. query matches part of a name or path. Pass nextOffset as offset to continue. */
  | { kind: 'list-projects';
      /** Case-insensitive substring of a name or path. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List app-wide chat tags with ID, color, custom name and display name (default English color name if unnamed) to find tagId for request.update-tag, delete-tag and set-session-tag. Supply sessionId to include the chat's tagId. */
  | { kind: 'list-tags';
      /** Include this chat's tagId. Fail if the chat is missing. */
      sessionId?: string; forAi?: true }
  /** List project groups (ID, name, order, member project IDs and names) and saved project filters (ID, name and criteria) for request.update-project-group, delete-project-group, set-project-group, update-project-filter and delete-project-filter. Only count ungrouped projects. Pass nextOffset as offset to continue. Large groups span rows marked continued after the first. */
  | { kind: 'list-project-groups';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read items needing attention across chats (approvals, questions, failures, holds, results, pending delegations, plans, checks, schedules and budgets). Filter by kind and sessionId. Pending approvals include approvalId and attemptId for request.respond-approval without full commands. Pass nextOffset as offset to continue. */
  | { kind: 'list-attention';
      /** Filter by approval, question, failed, unknown, held, result, delegation (pending delegation command approvals only), plan, checks, schedule or budget. Use attentionKind to avoid colliding with the action name field kind. */
      attentionKind?: 'approval' | 'question' | 'failed' | 'unknown' | 'held' | 'result' | 'delegation' | 'plan' | 'checks' | 'schedule' | 'budget' | 'browser-wait';
      /** Only items from this chat. */
      sessionId?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Summarize schedules by name, recurrence type, engine, model, folder, next time, last run, unread failures and prompt prefix. query matches part of a name or prompt. Use read-schedule for full details. */
  | { kind: 'list-schedules';
      /** Case-insensitive substring of a name or prompt. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** Read one schedule. part selects the full prompt (prompt, default), run history (runs) or JSON text including recurrence, GitHub and end conditions (trigger). Pass nextOffset as offset to continue. */
  | { kind: 'read-schedule'; scheduleId: string;
      /** Use prompt for the prompt (default), runs for run history or trigger for recurrence, GitHub status, chat link, end conditions, isolation, budget and preflight check presence. */
      part?: 'prompt' | 'runs' | 'trigger';
      /** Pass nextOffset as offset. Use UTF-16 positions for prompt and trigger or item positions for runs. */
      offset?: number; forAi?: true }
  /** List worktrees and isolated copies with type, setup stage, branch, folder, source, linked chat, setup commands, failure reason and PR. Read setup output via request.worktree-prep-view with action 'output'. Match worktreeId exactly or query by folder or branch substring. */
  | { kind: 'list-worktrees';
      /** Only this ID. */
      worktreeId?: string;
      /** Case-insensitive substring of a folder path or branch. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List chat organization folder IDs, names and paths to find folderId for request.move-session-folder. query matches part of a name or path. Results include the default location folderRoot. */
  | { kind: 'list-chat-folders';
      /** Case-insensitive substring of a name or path. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List delegations newest first with status, mode, account, instruction prefix, pending approval, pending application (one candidate), pending selection (multiple), scheduled application, per-candidate attemptId, token usage, durationMs and removed for delegations of deleted direct children. Read results via read-delegation with the row's sessionId and id. Omit sessionId for pending delegations across chats or supply it for all delegations in one chat. */
  | { kind: 'list-delegations';
      /** Only this chat's delegations. Fail if the chat is missing. */
      sessionId?: string;
      /** Only this delegation in the chat identified by sessionId. Omit waiting to include any state. */
      delegationId?: string;
      /** Set true for pending delegations only. Without sessionId, always return only pending delegations. */
      waiting?: boolean;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List a parent's direct child chats with state (running, waiting, held, failed or idle), hold count and reasons, and last error. The parent must be the calling chat or its direct child. */
  | { kind: 'list-children'; sessionId: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List model IDs for a linked custom or local provider account with one GET to its saved model list URL. Save nothing and omit keys from results. Reject API-key-only accounts. query matches substrings. */
  | { kind: 'list-account-models'; accountId: string;
      /** Case-insensitive substring of a model ID. */
      query?: string;
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List chat attachments and outputs newest first. Page the filtered set with items, total, offset, nextOffset, matched and broken. total and matched count all matches and broken counts unreadable files. Pass nextOffset as offset to continue. */
  | { kind: 'list-session-files'; sessionId?: string;
      /** Filter by filename (query), source, kind such as image, hideBroken to exclude broken files or unused for copies unused by any chat. */
      filter?: { query?: string; source?: Exclude<import('../workspace-files-types').SessionFileSource, ''>; kind?: string; hideBroken?: boolean; unused?: boolean };
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List chats with files in order of most recent file. Pass nextOffset as offset to continue. */
  | { kind: 'list-file-sessions';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  /** List local and registered computers with computer value, name, connection status and attention count (waiting). Include currently accepted transferKinds and settingsCompare support per remote computer. Pass computer to bridge.searchSessions and request.send for remote chats. Pass nextOffset as offset to continue. */
  | { kind: 'list-computers';
      /** Item offset. Pass nextOffset from the result. */
      offset?: number; forAi?: true }
  | ListEffectsRequest
  /** Save the chat composer draft without sending. Supply the revision read as expectedRevision. A mismatch raises a conflict. */
  | { kind: 'save-draft'; sessionId: string;
      /** Full draft text, up to 50,000 characters. */
      text: string;
      /** Draft revision read via session-state. A mismatch raises a conflict containing the current revision. */
      expectedRevision: number }
  /** Irreversibly delete file copies unused by any chat. */
  | { kind: 'remove-unused-files';
      /** Up to 500 copies to delete. Use sessionId, attachmentId and name unchanged from list-session-files results filtered with {unused:true}. */
      targets: Array<{ sessionId: string; attachmentId: string; name: string }> };

// tsc requires the channel table and union to match exactly.
type HistoryChannelOfAction = `lair:${HistoryAppAction['kind']}`;
export type HistoryActionMissing = Exclude<keyof typeof HISTORY_CHANNELS, HistoryChannelOfAction>;
export type HistoryActionExtra = Exclude<HistoryChannelOfAction, keyof typeof HISTORY_CHANNELS>;
export type HistoryActionChecked = [HistoryActionMissing, HistoryActionExtra] extends [never, never] ? true : { missing: HistoryActionMissing; extra: HistoryActionExtra };
type HistoryActionMustBeTrue<T extends true> = T;
export type HistoryActionAssert = HistoryActionMustBeTrue<HistoryActionChecked>;
