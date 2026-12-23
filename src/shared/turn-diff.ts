/**
 * Shared renderer and backend types and constants for transferring session state by turn differences.
 * See src/backend/turn-diff.ts and src/renderer/state.ts for the respective decision logic.
 */

/** Shared backend and renderer limit on fingerprints sent in the third sessionState argument. */
export const TURN_DIFF_KNOWN_MAX = 1000;
/** Maximum character lengths for known keys (turn IDs) and values (fingerprints). */
export const TURN_DIFF_TEXT_MAX = 128;
/** Turn fingerprint length in characters (prefix of base64url SHA-1). */
export const TURN_DIFF_SIG_LENGTH = 22;

/** Turn IDs mapped to fingerprints already held by the renderer. */
export type TurnDiffKnown = Record<string, string>;

/** Maximum delegation or compaction fingerprints per array sent by the renderer. TURN_DIFF_TEXT_MAX limits each fingerprint. */
export const RECORD_DIFF_KNOWN_MAX = 5000;

// Pack older turn IDs only for renderers sending this marker. Older renderers and phones receive arrays.
interface OlderTurnRead { packOlderIds?: true }
export const OLDER_ID_SEPARATOR = '|';

/** Known delegation and compaction fingerprints by record ID. Diff only supplied arrays. */
export interface RecordDiffKnown extends OlderTurnRead {
  delegations?: Record<string, string>;
  compactions?: Record<string, string>;
}

/**
 * Optional delegation and compaction scope for sessionState and snapshot. 'view' covers the latest window.
 * { anchor: [first turn ID, last turn ID] } combines a viewed historical window with the latest one. Other values select all records.
 */
export type RecordScopeRequest = 'view' | { anchor: [string, string] };
/** Recent result delegations included outside visible turns in 'view'. Matches the UI automatic result read count. */
export const RECORD_VIEW_RECENT_RESULTS = 3;
/** Delegation modes returning text for automatic reading in the results area. */
export const RESULT_AREA_MODES = ['research', 'generate', 'check'] as const;

/** Large top-level fields eligible for snapshot diffs. Always send other fields in full. */
export const SNAPSHOT_DIFF_FIELDS = ['engines', 'engine', 'worktrees'] as const;
export type SnapshotDiffField = typeof SNAPSHOT_DIFF_FIELDS[number];
/** Shared renderer and backend fingerprint count limit for snapshot known.sessions. */
export const SNAPSHOT_KNOWN_SESSIONS_MAX = 50_000;
/** Maximum characters per known session entry, order or field fingerprint. */
export const SNAPSHOT_KNOWN_TEXT_MAX = 64;

/** Optional fingerprints of existing renderer data in snapshot requests. Diff only supplied fields. */
export interface SnapshotKnown extends OlderTurnRead {
  /** Turn fingerprints for the pane's chat. Send only when it matches the requested chat. */
  turns?: TurnDiffKnown;
  /** Delegation and compaction record fingerprints for the pane's chat. Send under the same conditions as turns. */
  records?: RecordDiffKnown;
  /** Chat list entry fingerprints. Send fingerprints alone because entry JSON already includes IDs. */
  sessions?: string[];
  /** Fingerprint of chat ID order. */
  sessionOrder?: string;
  /** Fingerprints for fields in SNAPSHOT_DIFF_FIELDS. */
  fields?: Partial<Record<SnapshotDiffField, string>>;
}

/**
 * Optional Snapshot fields returned only when the snapshot request includes known.
 * Reuse previous values only for items and fields listed under this marker. Without it the response is complete (older host or no known).
 */
export interface SnapshotDiffFields {
  /** Only backend runtime.ts marks sessions as complete for this computer and connection. Otherwise missing sessions do not imply deletion. */
  sessionsComplete?: true;
  snapshotDiff?: {
    /** Fields omitted for matching fingerprints. Restore their request-time values. */
    omitted: SnapshotDiffField[];
    /** Full session ID order only when changed. Otherwise retain request-time order. */
    sessionOrder?: string[];
    /** Fingerprint of chat ID order. */
    sessionOrderSig: string;
    /** Fingerprints by session ID for transmitted entries only. Recover omitted entries by ID from request-time data. */
    sessionSigs: Record<string, string>;
    /** Field fingerprints including omitted fields. */
    fieldSigs: Partial<Record<SnapshotDiffField, string>>;
  };
}

/**
 * Optional SessionState fields returned only when known was sent.
 * Without this marker session.turns is complete (older host or request without known).
 */
export interface TurnDiffFields {
  /** Split this string in place of olderTurns.ids only when present. */
  packedOlderIds?: string;
  /** Full turn ID order. When present, session.turns contains only turns with changed fingerprints. */
  turnOrder?: string[];
  /** Fingerprints by turn ID for transmitted session.turns only. */
  turnSigs?: Record<string, string>;
  /**
   * Diff marker for delegation and compaction arrays supplied in records. Each marked session.delegations or session.compactions array
   * includes only changed entries. order gives the complete order and sigs maps only transmitted IDs to fingerprints.
   * Arrays without known data are complete and have no order or sigs.
   * Older hosts ignore records and return everything without recordDiff.
   */
  recordDiff?: {
    delegationOrder?: string[];
    delegationSigs?: Record<string, string>;
    compactionOrder?: string[];
    compactionSigs?: Record<string, string>;
  };
  /**
   * Scope marker returned only for recordScope requests. When present, session.delegations and session.compactions
   * contain records relevant to visible turns and counts give original totals. Otherwise both arrays are complete (older renderer or host).
   * anchor echoes the historical range selected by the host (first and last turn IDs), omitted if unresolved.
   * recordDiff applies to this subset and preserves the scope marker.
   */
  recordScope?: { delegations: number; compactions: number; anchor?: [string, string] };
}

export const SESSION_TURNS_MAX = 1000;

/** New hosts return turns and related delegations and compactions for sessionTurns withRecords. Otherwise return the turn array alone. Generic item types avoid circular dependencies. */
export interface SessionTurnsWithRecords<T, D, C> { turns: T[]; delegations: D[]; compactions: C[] }

/**
 * Single-session read methods inherited by LairBridge in contracts.ts.
 * Generic session state, turn, delegation and compaction types avoid circular dependencies.
 */
export interface SessionReadBridge<State, T, D, C> {
  /** Panes receiving reply fragments request just one session's view state. recordScope 'view' limits delegations and compactions to visible turns on supported hosts. */
  sessionState(sessionId: string, turnLimit: number, known?: Record<string, string>, records?: RecordDiffKnown, recordScope?: RecordScopeRequest, localKnown?: LocalKnown): Promise<State>;
  /** Fetch a subset of turns from one chat in conversation order. Render only nearby turns when navigating to an older turn. */
  sessionTurns(sessionId: string, turnIds: string[]): Promise<T[]>;
  /** withRecords includes related delegations and compactions. Older hosts return only the array. */
  sessionTurns(sessionId: string, turnIds: string[], withRecords: true): Promise<T[] | SessionTurnsWithRecords<T, D, C>>;
}

/** Multiple reads may complete at one change sequence, so require a matching response ID for reuse. */
export type LocalBase = import('./change-stamp').ChangeStamp & { revision: number };
export interface LocalKnown extends OlderTurnRead { windowId: string; turns?: LocalBase; sessions?: LocalBase }
export interface LocalDelta<T, S> {
  revision: number;
  turns?: [number, T | string][];
  sessions?: [number, S][];
}
