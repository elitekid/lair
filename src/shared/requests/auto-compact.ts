// Global, project and conversation compaction threshold types. src/backend/context-cap.ts resolves precedence and src/backend/requests/auto-compact.ts handles requests.
// request-policy.ts assigns view to auto-compact-read and change to set-auto-compact-override.
import type { AutoCompactTokens, SetAutoCompactBody } from '../context-limits';

/** Project or conversation threshold. Zero explicitly selects the engine default and omission follows the next layer (chat, project, global). */
export interface StoredAutoCompactField {
  autoCompactTokens?: AutoCompactTokens | 0;
}

/** Add the effective read-only threshold for the chat's current model (null for the engine default) to stored fields only on conversation display copies. */
export interface SessionAutoCompactFields extends StoredAutoCompactField {
  effectiveAutoCompactTokens?: AutoCompactTokens | null;
  /** The current model does not take the chosen threshold, so the engine default applies there. The stored value stays. */
  autoCompactOver?: AutoCompactOver;
}

/** Chosen threshold and the highest one the model accepts. max is absent when the engine needs the model's window size and it is unknown. */
export interface AutoCompactOver { tokens: AutoCompactTokens; max?: number }

/**
 * create-session accepts a conversation threshold (null uses the engine default, omission follows the project or global setting) because later set-auto-compact-override changes cannot affect the running first request's engine environment.
 */
export interface CreateSessionAutoCompact {
  /** Chat auto-compaction threshold. Use a whole number of tokens from 50000 to 2000000, null for the engine default or omit to follow the project or global setting. A parent chat's threshold is not inherited. Above the model's limit the engine default applies. */
  autoCompactTokens?: AutoCompactTokens | null;
}

export type AutoCompactRequest =
  /** Global threshold in tokens (whole number from 50000 to 2000000), or null for the engine default. Older peers send percent (50 or 70). Use set-auto-compact-override for projects and conversations. */
  | ({ kind: 'set-auto-compact' } & SetAutoCompactBody)
  /**
   * Read auto-compaction thresholds by scope without changes. project requires projectId and session requires sessionId. stored is the saved setting (inherit, off for the engine default, or numeric).
   * effective is the applied threshold after inheritance (project and global for chats). null means the engine default. For chats over is present when the chosen threshold exceeds the current model's limit, or without max when that limit is needed but unknown.
   */
  | { kind: 'auto-compact-read'; scope: 'global' | 'project' | 'session'; projectId?: string; sessionId?: string }
  /**
   * Override auto-compaction for one project or chat. Supply exactly one of projectId and sessionId. Use set-auto-compact globally. Reject temporary chats.
   * Set tokens to a whole number from 50000 to 2000000 for this scope, null for the engine default or {inherit:true} to clear and inherit. Save immediately and check even running requests against the new threshold at completion.
   */
  | { kind: 'set-auto-compact-override'; projectId?: string; sessionId?: string; tokens: AutoCompactTokens | null | { inherit: true } };

/** auto-compact-read returns the project or session id, or null for global settings. */
export interface AutoCompactReadResult {
  scope: 'global' | 'project' | 'session';
  id: string | null;
  stored: 'inherit' | 'off' | AutoCompactTokens;
  effective: AutoCompactTokens | null;
  over?: AutoCompactOver;
}
