// New conversation defaults for snapshots and save requests, re-exported by contracts.ts.
import type { ApprovalMode, EngineId } from './core-types';
import type { ModelTier } from './role-policy';

export interface ScheduleDefault { engine?: EngineId; any?: ModelTier }
export interface ScheduleDefaultFields { scheduleDefault?: ScheduleDefault }

/** Snapshot['newChatDefault']. First run uses saved to detect an explicit default engine selection. Account defaults alone do not set it. */
export interface NewChatDefaultSnapshot extends ScheduleDefaultFields {
  engine: EngineId;
  model: string;
  models: Record<EngineId, string>;
  saved: boolean;
  /** Default additional account per engine. Omission selects engine login and null clears the default. */
  accounts: Partial<Record<EngineId, string | null>>;
  /** Track explicit engine login selections in Settings separately so first run can distinguish them from an unset account. */
  loginPicked?: EngineId[];
  /** Host approval mode defaults to full. */
  approval: ApprovalMode;
  /** Reasoning effort for new conversations by engine. Omission uses the engine default. */
  efforts?: Partial<Record<EngineId, string>>;
  /** Speed tier ID by engine. Save only values listed for the default account's models. Omission uses the engine default. */
  speeds?: Partial<Record<EngineId, string>>;
}

/** Set account to null to use the engine's default account for new chats or omit to keep the current setting. */
export interface SetNewChatDefaultRequest {
  kind: 'set-new-chat-default';
  engine: EngineId;
  model: string;
  account?: string | null;
  effort?: string | null;
  /** Default speed tier ID for new chats. null uses the engine default and omission preserves the setting. Accept only speeds reported by the engine's default account and model. Clear unsupported values on model or account changes. */
  speed?: string | null;
  /** Phone requests only, as in create-session. */
  effortStrict?: true;
  /** Supply this field to change only schedule defaults. null follows new chat defaults. */
  scheduleDefault?: ScheduleDefault | null;
}

/**
 * Read current new chat defaults without changes, including engine, model, per-engine models, default account, approval mode, effort and speed.
 * Returns NewChatDefaultSnapshot as is. Use set-new-chat-default for engine, model, effort and speed, and set-default-account for the default account.
 */
export interface NewChatDefaultReadRequest {
  kind: 'new-chat-default-read';
}
