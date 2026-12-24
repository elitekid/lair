import type { WireText } from './i18n/wire';
import type { EngineId } from './core-types';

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
  expired?: boolean;
  /** Engines that receive it. Absent means every engine. */
  engines?: EngineId[];
  /** false when turned off. */
  enabled?: false;
  title?: string;
  /** Present on rules, which also go to delegated workers. 'workspace' applies inside the work root only. */
  place?: 'user' | 'workspace' }
/** Save log entry preserving revision history. Deleted memories have empty text. */
export interface CommonMemoryLogEntry { seq: number; memoryId: string; rev: number; action: 'add' | 'edit' | 'move' | 'delete'; how: CommonMemoryHow; scope: CommonMemoryScope; projectId?: string; sessionId?: string; text?: string; /** Engines of that revision when limited. */ engines?: EngineId[]; source?: CommonMemorySource; /** Revision expiry (UTC ISO). Expiration and extension use action 'edit'. */ expiresAt?: string; /** Storage sets this when comparison with the previous revision shows expiry was removed. */ cleared?: true; at: string }
/** Memory suggestion kept in older request results. New results never have one. projectId identifies the registered project at request time. Session candidates belong to the originating chat. */
export interface MemoryCandidate { key: string; text: string; scope: CommonMemoryScope; projectId?: string; sensitive?: string; /** A rule prefix makes project rules the card's default destination. */ rule?: true;
  /** Optional UTC ISO expiry. Rule candidates omit this field. */ expiresAt?: string }
/** Shared memory sent to the engine for a request. */
export interface TurnMemoryDelivery { reused?: true; state: 'sent' | 'withdrawn' | 'off'; reason?: 'temporary' | 'session-off' | 'empty'; version?: string; items?: Array<{ id: string; rev: number; scope: CommonMemoryScope }>; chars?: number }
/** Change counters for snapshots and phone settings headers, inherited by Snapshot in contracts.ts. */
export interface ChangeStampFields {
  /** Increments on each shared memory change. The UI refreshes saved lines and the memory panel when it changes. */
  commonMemoryStamp?: number;
  /** Automatic expirations included in commonMemoryStamp. Expiry-aware clients use commonMemoryStamp minus commonMemoryEdges as the write counter. Defaults to zero. */
  commonMemoryEdges?: number;
  /** Increments when the app changes shared rules, instructions or memory files. Reload only visible rules panels. */
  rulesStamp?: number;
}
/** Shared memory requests. Edit, move and delete check the previously read revision (rev). */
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
  | { kind: 'add'; scope: CommonMemoryScope; /** Target project for project scope. AI app actions default to the calling chat's project. */ projectId?: string; /** Target chat for session scope. AI app actions default to the calling chat. */ sessionId?: string; text: string;
      /** Engines that receive it. Omit when adding for every engine and when editing to keep them. null means every engine. */ engines?: EngineId[] | null;
      /** false turns it off without deleting it. */ enabled?: boolean;
      /** Short name shown in the list. It is not sent to the engine. */ title?: string;
      /** @gatewayOnly A person confirmed sensitive text. */ confirmSensitive?: boolean;
      /** Expiration time in ISO format (UTC). Reject past times. Omit or pass null for no expiration. */
      expiresAt?: string | null }
  /** Omit expiresAt to keep it, pass null to clear it or a string to replace it. Reject past times and check the limit when reviving expired memories. */
  | { kind: 'edit'; id: string; rev: number; /** Omit to keep the text. */ text?: string; expiresAt?: string | null;
      /** Engines that receive it. Omit when adding for every engine and when editing to keep them. null means every engine. */ engines?: EngineId[] | null;
      /** false turns it off without deleting it. */ enabled?: boolean;
      /** Short name shown in the list. It is not sent to the engine. */ title?: string;
      /** @gatewayOnly A person confirmed sensitive text. */ confirmSensitive?: boolean;
      /** Set only by the remote endpoint for legacy clients unaware of expiry. Return not-found for expired memories. Excluded from AI app arguments. */ liveOnly?: true }
  | { kind: 'move'; id: string; rev: number; scope: CommonMemoryScope; /** Target project for project scope. AI app actions default to the calling chat's project. */ projectId?: string; /** Target chat for session scope. AI app actions default to the calling chat. */ sessionId?: string;
      /** Same as liveOnly for edit. */ liveOnly?: true }
  | { kind: 'delete'; id: string; rev: number;
      /** Same as liveOnly for edit. */ liveOnly?: true }
  /** Expire now and increment the revision without deleting the memory. */
  | { kind: 'expire'; id: string; rev: number }
  /** Change expiration to extend or revive a memory. Pass null to clear it. Reject past times and check the limit on revival (code 'limit' if exceeded). */
  | { kind: 'extend'; id: string; rev: number; expiresAt: string | null };
export type CommonMemoryResult =
  | { ok: true; kind: 'list'; memories: CommonMemory[]; projects: Array<{ id: string; name: string; registered: boolean }>; usage: { global: number; projects: Record<string, number> }; /** Chat usage only when list specifies a sessionId for a saved regular chat. */ session?: { id: string; usage: number }; limits: { item: number; scope: number }; currentProjectId?: string; /** Host time at evaluation (ms). The UI compensates for clock differences using relative delays. */ now?: number;
      /** For imported memories only, map IDs to migration ledger sources and omit unresolved entries. */
      origins?: Record<string, CommonMemoryOrigin> }
  | { ok: true; kind: 'list-log'; entries: CommonMemoryLogEntry[] }
  | { ok: true; kind: 'read-revisions'; items: Array<{ id: string; rev: number; scope?: CommonMemoryScope; /** Owning chat for session scope. */ sessionId?: string; text?: string; /** Revision expiry (UTC ISO). */ expiresAt?: string; engines?: EngineId[]; enabled?: false; title?: string; deleted?: true; /** This is the current revision. */ latest?: true }> }
  | { ok: true; kind: 'changed'; memory?: CommonMemory; removedId?: string }
  | { ok: false; code: 'stale' | 'limit' | 'sensitive' | 'invalid' | 'not-found' | 'blocked'; error: string; errorI18n?: WireText; current?: CommonMemory; usage?: number; sensitive?: string };
