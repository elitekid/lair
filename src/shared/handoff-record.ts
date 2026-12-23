// Handoff and context compaction record types re-exported by contracts.ts.
import type { EngineId } from './core-types';
import type { Usage } from './delegation-types';
import type { WireText } from './i18n/wire';
import type { Attachment } from './session-run';

/** Maximum confirmed targets for an imported history summary. Drop oldest first. Shared by storage validation and confirmation. */
export const IMPORT_SUMMARY_CONFIRMED_LIMIT = 20;

/**
 * Engine context compaction requested through /compact in the composer. Original app messages and attachments remain unchanged.
 * UI state carries only hasSummary. Load the full summary through readCompaction on demand.
 */
export interface Compaction {
  /** ID of the turn that requested compaction. */
  id: string;
  engine: EngineId;
  /** Additional account whose thread was compacted or summarized. Omit for the default account. */
  account?: string;
  /** Compacted thread or original thread forked for a handoff summary. Absent for summaries built from app records. */
  threadId?: string;
  model: string;
  /** Last turn at request time. Display this record immediately after it. */
  afterTurnId?: string;
  /**
   * Summary replacing early turns omitted to fit an engine switch. Absence indicates context compaction.
   * Handoff summaries leave the thread intact, so exclude them from compaction decisions and counts.
   */
  kind?: 'summary';
  /** Handoff summary source, either a fork of the original thread (thread) or stored app history (record). */
  source?: 'thread' | 'record';
  /** Last turn covered by the handoff summary. Use this for coverage instead of afterTurnId, the last turn when requested. */
  coversTurnId?: string;
  /** Turns included in an app history summary and middle turns omitted to fit the length limit. */
  inputTurns?: number;
  skippedTurns?: number;
  /** The original thread was missing at fork time, so the receiving engine summarized app records. */
  fellBack?: boolean;
  /** Usage and list-price estimate for this handoff summary, if reported by the engine. Actual charges may differ. */
  usage?: Usage;
  costUsd?: number;
  /**
   * Restart here using this summary. Clear all engine thread bindings on completion.
   * Later handoffs include only turns after afterTurnId plus the summary and selected documents in the restart section. reusedId identifies a summary reused without a model call.
   */
  restart?: { documents: RestartDocument[]; reusedId?: string;
    /** Suggested restart ID, whether an AI tool started it automatically, reason and follow-up instructions to send on completion. */
    askId?: string; auto?: boolean; reason?: string; next?: string;
    /** A new task uses a fixed line from the app in place of a prior work summary, saving a model call. */
    newWork?: true };
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
  /** Automatic compaction triggered by a configured threshold and the values used. Absent for manual /compact. */
  trigger?: 'auto';
  /** percent is context window usage at the time (threshold in older records). limit is the token threshold, absent in older records. */
  threshold?: { tokens: number; max: number; percent: number; limit?: number };
  createdAt: string;
  completedAt?: string;
  /** Engine-reported context tokens before and after compaction and elapsed time. Claude does not report compaction usage separately. */
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  /** Continuation summary replacing compacted thread history or the handoff summary, up to 60,000 characters. */
  summary?: string;
  /**
   * For app-added truncation notices, store the suffix length and localizable text. The last chars characters of the original summary form the notice.
   * Read only if the suffix fits within the stored summary.
   */
  summaryTail?: { chars: number; i18n: WireText };
  hasSummary?: boolean;
  /** Summary length for UI state, including the character count on handoff summary rows. Never persisted. */
  summaryChars?: number;
  error?: string;
  /** Localization key for error. Show the original error for older records or unknown keys. */
  errorI18n?: WireText;
  /** Manually requested summary of imported terminal history. Only send to targets in confirmed and exclude from automatic handoffs. */
  importedSummary?: { confirmed: Array<{ engine: EngineId; account?: string; at: string }>; discardedAt?: string };
}

/** Document selected for restart. The engine reads it by path when needed, so omit the contents. */
export interface RestartDocument {
  name: string;
  path: string;
  /** project denotes a repository document inside the conversation workspace. */
  source: 'attachment' | 'result' | 'project';
  mode?: Attachment['mode'];
}

/**
 * Summary and full text of prior history prepended to the request. Load full text separately on demand to keep UI state small.
 * Defined here to keep contracts.ts within its line limit and re-exported there.
 */
export interface Handoff {
  /** full selects from all prior history for a new thread. delta selects only history since the last turn this thread received. */
  mode: 'full' | 'delta';
  /** Engines that handled the transferred turns. Ignore turns that never reached an engine. */
  from: string[];
  /** Counts of turns included verbatim and earlier turns omitted due to limits. */
  turns: number;
  omitted: number;
  /** A single turn exceeded the limit and lost its middle section. */
  clipped?: boolean;
  /** Counts of decision and constraint lines and attachments in the preserved section. */
  decisions: number;
  attachments: number;
  chars: number;
  /** The engine could not find the thread to resume, so a new thread received the full history. */
  recovered?: boolean;
  /**
   * Compaction summary replacing earlier turns omitted to fit the limit. Includes the compaction record ID, summarizing engine,
   * number of omitted turns covered and summary section length in characters. Handoff summaries include kind.
   * skipped counts middle turns omitted from an app history summary due to length.
   */
  summary?: { compactionId: string; engine: string; covers: number; chars: number; kind?: 'summary'; skipped?: number };
  /** Restart section with record ID, summarizing engine, collapsed turn count, selected document count and character count. */
  restart?: { compactionId: string; engine: string; turns: number; documents: number; chars: number };
  /** Imported terminal turns omitted from the handoff. Used for UI guidance and absent when there are no imported turns. */
  importedSkipped?: number;
  /** Imported history summary included here, with compaction record ID, summarizing engine and section length in characters. */
  importedSummary?: { compactionId: string; engine: string; chars: number };
  text?: string;
}
