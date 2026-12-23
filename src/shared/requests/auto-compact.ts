// Global, project and conversation compaction threshold types. src/backend/context-cap.ts resolves precedence and src/backend/requests/auto-compact.ts handles requests.
// request-policy.ts assigns view to auto-compact-read and change to set-auto-compact-override.
import type { AutoCompactTokens, SetAutoCompactBody } from '../context-limits';

/** Project or conversation threshold. Zero explicitly disables compaction and omission inherits the parent setting. */
export interface StoredAutoCompactField {
  autoCompactTokens?: AutoCompactTokens | 0;
}

/** Add the effective read-only threshold (null when disabled) to stored fields only on conversation display copies. */
export interface SessionAutoCompactFields extends StoredAutoCompactField {
  effectiveAutoCompactTokens?: AutoCompactTokens | null;
}

/**
 * create-session accepts a conversation threshold (null disables, omission inherits) because later set-auto-compact-override changes cannot affect the running first request's engine environment.
 */
export interface CreateSessionAutoCompact {
  /** Chat auto-compaction threshold. Use 150000, 200000 or 250000, null to disable for this chat or omit to inherit from parent chat, project or global settings. */
  autoCompactTokens?: AutoCompactTokens | null;
}

export type AutoCompactRequest =
  /** Global threshold of 150000, 200000 or 250000 tokens, or null to disable. Older peers send percent (50 or 70). Use set-auto-compact-override for projects and conversations. */
  | ({ kind: 'set-auto-compact' } & SetAutoCompactBody)
  /**
   * Read auto-compaction thresholds by scope without changes. project requires projectId and session requires sessionId. stored is the saved setting (inherit, off or numeric).
   * effective is the applied threshold after inheritance (parent, project and global for chats). null disables compaction.
   */
  | { kind: 'auto-compact-read'; scope: 'global' | 'project' | 'session'; projectId?: string; sessionId?: string }
  /**
   * Override auto-compaction for one project or chat. Supply exactly one of projectId and sessionId. Use set-auto-compact globally. Reject temporary chats.
   * Set tokens to 150000, 200000 or 250000 for this scope, null to disable or {inherit:true} to clear and inherit. Save immediately and check even running requests against the new threshold at completion.
   */
  | { kind: 'set-auto-compact-override'; projectId?: string; sessionId?: string; tokens: AutoCompactTokens | null | { inherit: true } };

/** auto-compact-read returns the project or session id, or null for global settings. */
export interface AutoCompactReadResult {
  scope: 'global' | 'project' | 'session';
  id: string | null;
  stored: 'inherit' | 'off' | AutoCompactTokens;
  effective: AutoCompactTokens | null;
}
