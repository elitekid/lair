// Per-engine thread types for a conversation, re-exported by contracts.ts.
import type { Usage } from './delegation-types';
import type { EngineRewind } from './send-cancel-types';

/** One engine's thread in a conversation. */
export interface EngineThread {
  /** Engine thread ID (Codex thread or Claude session). */
  threadId?: string;
  /** This Codex thread started with browser tools (dynamicTools). Codex accepts app tools only at startup. */
  browserTools?: true;
  /** Version 2 includes scripts, dragging and downloads. Missing for Codex threads with the earlier tool set. */
  browserToolsVersion?: 2;
  /** Last turn sent to this thread. Incremental handoffs include changes since that turn. */
  lastTurnId?: string;
  /** Last cumulative cost reported for this thread, used as the baseline for the next turn. */
  costTotalUsd?: number;
  /** Last cumulative usage reported for this thread, including subagents. Used as the baseline for the next turn. */
  usageTotal?: Usage;
  /** Last reasoning effort sent to this thread. Null if none was sent and absent in older records. */
  lastEffort?: string | null;
  /** Awaiting the first turn of a fork from an external thread. Clear when the engine reports a new ID. */
  fork?: true;
  /** Rewind target before the next run. Clear once the engine confirms the rewind. */
  rewind?: EngineRewind;
  /** Fingerprints of app context blocks delivered to this thread. Skip unchanged blocks on the next turn. */
  sentContext?: { memory?: string; rules?: string; output?: string };
}
