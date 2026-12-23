import type { WireText } from './i18n/wire';

/** Lair shared memory scopes include global, one registered project or one saved chat ('session'). */
export type CommonMemoryScope = 'global' | 'project' | 'session';
/** manual is user-written, candidate is a user-saved suggestion, auto is automatically saved and imported comes from another tool or app with provenance in the migration ledger. */
export type CommonMemoryHow = 'manual' | 'candidate' | 'auto' | 'imported';
/** Imported memory provenance from the migration ledger. tool identifies the source tool, app the pasted source app, display the visible path and at the import time. Excludes text. */
export interface CommonMemoryOrigin { tool?: string; app?: string; display?: string; at: string }
export interface CommonMemorySource { sessionId: string; turnId?: string }
export interface CommonMemory { id: string; scope: CommonMemoryScope; projectId?: string; /** Owning chat ID for 'session' scope only, separate from source. */ sessionId?: string; text: string; rev: number; createdAt: string; updatedAt: string; how: CommonMemoryHow; source?: CommonMemorySource;
  /** Expiration time in ISO format (UTC). Stored memories that never expire omit this field. */
  expiresAt?: string | null;
  /** Computed by the backend for lists and mutation results when expiry has passed. Ignored on input. */
  expired?: boolean }
/** Save log entry preserving revision history. Deleted memories have empty text. */
export interface CommonMemoryLogEntry { seq: number; memoryId: string; rev: number; action: 'add' | 'edit' | 'move' | 'delete'; how: CommonMemoryHow; scope: CommonMemoryScope; projectId?: string; sessionId?: string; text?: string; source?: CommonMemorySource; /** Revision expiry (UTC ISO). Expiration and extension use action 'edit'. */ expiresAt?: string; /** Storage sets this when comparison with the previous revision shows expiry was removed. */ cleared?: true; at: string }
/** Immutable memory candidate in request results. projectId identifies the registered project at request time. Session candidates belong to the originating chat. */
export interface MemoryCandidate { key: string; text: string; scope: CommonMemoryScope; projectId?: string; sensitive?: string; /** A rule prefix makes project rules the card's default destination. */ rule?: true;
  /** Optional UTC ISO expiry. Expired candidates remain visible via MemoryCandidateView.expired. Rule candidates omit this field. */ expiresAt?: string }
/** Shared memory sent to the engine for a request. */
export interface TurnMemoryDelivery { reused?: true; state: 'sent' | 'withdrawn' | 'off'; reason?: 'temporary' | 'session-off' | 'empty'; version?: string; items?: Array<{ id: string; rev: number; scope: CommonMemoryScope }>; chars?: number }
/** Current candidate display state computed by the runner. */
export interface MemoryCandidateView { turnId: string; key: string; state: 'pending' | 'saved' | 'dismissed' | 'duplicate'; memoryId?: string; rev?: number; how?: 'candidate' | 'auto' | 'rules'; undoable?: boolean; blocked?: 'unsaved-result' | 'temporary' | 'session-off'; autoSkipped?: 'sensitive' | 'limit' | 'scope'; /** Pending candidate expired. Reject manual saves and skip automatic saves. */ expired?: true;/** Previously saved memory has since been deleted. */ removed?: true; /** Current card text only when different from the original suggestion. */ shownText?: string; /** Edited during save or later in memory. */ edited?: 'at-save' | 'later';
  /** Owning chat ID for saved session memories. Phones use it to omit memory IDs and text for hidden chats. */
  ownerSessionId?: string;
  /** Next automatic state transition (UTC ISO) when a pending candidate, saved memory or duplicate expires. Refresh the card then. */
  changesAt?: string;
  /** Possible topic match for a pending candidate with truncated text. Saving remains available. */
  similar?: { id: string; scope: CommonMemoryScope; text: string; ownerSessionId?: string } }
/** Change counters for snapshots and phone settings headers, inherited by Snapshot in contracts.ts. */
export interface ChangeStampFields {
  /** Increments on each shared memory change. The UI refreshes candidate states and the memory panel when it changes. */
  commonMemoryStamp?: number;
  /** Automatic expirations included in commonMemoryStamp. Expiry-aware clients use commonMemoryStamp minus commonMemoryEdges as the write counter. Defaults to zero. */
  commonMemoryEdges?: number;
  /** Increments when the app changes shared rules, instructions or memory files. Reload only visible rules panels. */
  rulesStamp?: number;
}
/** Shared memory requests. Edit, move, delete and undo check the previously read revision (rev). */
export type CommonMemoryAction =
  /** List shared memories. Pass nextOffset back as offset to continue if present. */
  | { kind: 'list'; sessionId?: string;
      /** Item position. Use nextOffset from the result as is. */
      offset?: number; forAi?: true }
  /** List shared memory changes within the latest limit entries. Pass nextOffset back as offset to continue if present. */
  | { kind: 'list-log'; limit?: number;
      /** Item position. Use nextOffset from the result as is. */
      offset?: number; forAi?: true }
  | { kind: 'read-revisions'; items: Array<{ id: string; rev: number }> }
  /** With turnIds, include candidates only for those turns (the UI queries only mounted panels). Otherwise include all turns with candidates in the chat. */
  | { kind: 'list-candidates'; sessionId: string; turnIds?: string[] }
  | { kind: 'add'; scope: CommonMemoryScope; projectId?: string; /** Target chat for session scope. AI app actions default to the calling chat. */ sessionId?: string; text: string; confirmSensitive?: boolean;
      /** Expiration time in ISO format (UTC). Reject past times. Omit or pass null for no expiration. */
      expiresAt?: string | null }
  /** Omit expiresAt to keep it, pass null to clear it or a string to replace it. Reject past times and check the limit when reviving expired memories. */
  | { kind: 'edit'; id: string; rev: number; text: string; confirmSensitive?: boolean; expiresAt?: string | null;
      /** Set only by the remote endpoint for legacy clients unaware of expiry. Return not-found for expired memories. Excluded from AI app arguments. */ liveOnly?: true }
  | { kind: 'move'; id: string; rev: number; scope: CommonMemoryScope; projectId?: string; /** Target chat for session scope. AI app actions default to the calling chat. */ sessionId?: string;
      /** Same as liveOnly for edit. */ liveOnly?: true }
  | { kind: 'delete'; id: string; rev: number;
      /** Same as liveOnly for edit. */ liveOnly?: true }
  /** Expire now and increment the revision without deleting the memory. */
  | { kind: 'expire'; id: string; rev: number }
  /** Change expiration to extend or revive a memory. Pass null to clear it. Reject past times and check the limit on revival (code 'limit' if exceeded). */
  | { kind: 'extend'; id: string; rev: number; expiresAt: string | null }
  | { kind: 'set-auto-save'; on: boolean }
  | { kind: 'candidate-save'; sessionId: string; turnId: string; key: string; scope: CommonMemoryScope; text?: string; confirmSensitive?: boolean;
      /** Omit to inherit the candidate's expiration, pass null to clear it or a string to replace it. Reject past times and expiration with rules. */
      expiresAt?: string | null;
      /** If true, append one line to AGENTS.md or, if absent, CLAUDE.md in the chat working directory. If neither exists, save as project memory without creating a file (requires a registered project chat). Git is irrelevant. */ rules?: true }
  | { kind: 'candidate-dismiss'; sessionId: string; turnId: string; key: string }
  | { kind: 'candidate-undo'; sessionId: string; turnId: string; key: string };
export type CommonMemoryResult =
  | { ok: true; kind: 'list'; memories: CommonMemory[]; projects: Array<{ id: string; name: string; registered: boolean }>; usage: { global: number; projects: Record<string, number> }; /** Chat usage only when list specifies a sessionId for a saved regular chat. */ session?: { id: string; usage: number }; limits: { item: number; scope: number }; autoSave: boolean; currentProjectId?: string; /** Host time at evaluation (ms). The UI compensates for clock differences using relative delays. */ now?: number;
      /** For imported memories only, map IDs to migration ledger sources and omit unresolved entries. */
      origins?: Record<string, CommonMemoryOrigin> }
  | { ok: true; kind: 'list-log'; entries: CommonMemoryLogEntry[] }
  | { ok: true; kind: 'read-revisions'; items: Array<{ id: string; rev: number; scope?: CommonMemoryScope; /** Owning chat for session scope. */ sessionId?: string; text?: string; /** Revision expiry (UTC ISO). */ expiresAt?: string; deleted?: true; /** This is the current revision. */ latest?: true }> }
  | { ok: true; kind: 'list-candidates'; items: MemoryCandidateView[]; /** Host time in milliseconds. */ now?: number }
  | { ok: true; kind: 'changed'; memory?: CommonMemory; removedId?: string }
  | { ok: false; code: 'stale' | 'limit' | 'sensitive' | 'invalid' | 'not-found' | 'blocked'; error: string; errorI18n?: WireText; current?: CommonMemory; usage?: number; sensitive?: string };
