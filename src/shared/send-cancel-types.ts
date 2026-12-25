// Types for cancelling sent messages.
import type { SessionUsage } from './delegation-types';
import type { TurnCheckpoint } from './session-run';

/** Engine rewind point for the next run. Claude uses a message ID and Codex removes turns back to just before this one. */
export type EngineRewind = { messageId: string } | { beforeTurnId: string };

/** Undo data for one cancelled message, used by the file restore button and notification. */
export interface LastCanceled {
  id: string;
  at: string;
  title: string;
  files: number;
  checkpoint?: TurnCheckpoint;
  freshThread?: true;
  steer?: true;
}

/** Retain usage from cancelled turns so session totals never decrease on removal. */
export type CanceledUsageRow = SessionUsage['engines'][number];

/** Additional Turn fields. */
export interface TurnCancelFields {
  /** Main chain message ID reported by Claude at request completion. Persist on the next save. */
  engineEndId?: string;
  /** When a person or the request budget asked this request to stop. Messages that came later start on their own. */
  stopRequestedAt?: string;
  /** Topic ID if an AI settings topic chip started this request. */
  settingsTopic?: string;
}

/** Additional Session fields. */
export interface SessionCancelFields {
  /** Usage entries for turns removed by cancellation. */
  canceledUsage?: CanceledUsageRow[];
  /** Undo data for the last cancelled message. */
  lastCanceled?: LastCanceled;
}
