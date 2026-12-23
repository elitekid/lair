// What one chat may draw on besides its own messages.

/** Chat web search policy. off disables engine web tools. sites scopes searches to lowercase hostnames and their subdomains. */
export interface SessionWebPolicy { off?: true; sites?: string[] }

export type SessionContextRequest =
  /** Exclude project sources from this chat (off=true) or include them again from the next request onward. Returns Snapshot. */
  | { kind: 'set-session-sources'; sessionId: string; off: boolean }
  /** Change this chat's web search policy from the next request onward. null restores the default (enabled, unrestricted scope). Returns Snapshot. */
  | { kind: 'set-session-web'; sessionId: string; web: SessionWebPolicy | null }
  /** Toggle shared memory for this chat from the next request onward. Returns Snapshot. */
  | { kind: 'set-session-memory'; sessionId: string; off: boolean };
