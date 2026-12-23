// Interrupted request recovery types re-exported by src/shared/contracts.ts.
import type { EngineId } from './core-types';

/**
 * App-generated continuation types after interruption.
 * resume follows a disconnect. limit-wait waits for the same account's reset. fallback changes the conversation selection in user-defined order.
 * overload substitutes a model for this request alone. account uses another account chosen on the card.
 */
export type RecoveryKind = 'resume' | 'limit-wait' | 'fallback' | 'overload' | 'account';
/** Continuation target. Omit account for the engine's default login. */
export interface RecoveryTarget {
  engine: EngineId;
  model: string;
  account?: string;
  /** Credit-based target after a limit, possibly on the same account. */
  credit?: true;
}
/** One of up to 3 fallback order entries in settings. */
export interface RecoveryStep { engine: EngineId; model: string; account?: string }
/**
 * Recovery chain through this request, including counts and the first interrupted request (origin).
 * visited tracks engine/model/account keys. accounts records each engine's latest account (null for default login).
 */
export interface TurnRecovery {
  kind: RecoveryKind;
  origin: string;
  resumes: number;
  waits: number;
  hops: number;
  overload: number;
  visited: string[];
  accounts: Partial<Record<EngineId, string | null>>;
  /** Stay in the threadSlot that received any delegation result in this chain because handoff omits the result body. */
  deliverySlot?: string;
  from?: RecoveryTarget;
  to?: RecoveryTarget;
}
/**
 * One-line card reason for skipping configured recovery.
 * resume-cap exhausts 3 automatic retries. wait-used exhausts the limit wait. reset-unknown and reset-far indicate unknown reset time or over 6 hours.
 * order-empty and order-end indicate missing or exhausted order. not-ready means unavailable engine/account. thread-lost means missing engine thread.
 * delivery prevents switching engines with delegation results. no-thread prevents same-thread continuation. cancelled covers user cancellation or settings changes.
 */
export type RecoveryEnd = 'resume-cap' | 'wait-used' | 'reset-unknown' | 'reset-far' | 'order-empty' | 'order-end' | 'not-ready'
  | 'thread-lost' | 'delivery' | 'no-thread' | 'cancelled';
/** Scheduled recovery with interrupted turnId, next chain record and fallback target. */
export interface PendingRecovery {
  id: string;
  turnId: string;
  kind: RecoveryKind;
  dueAt: string;
  at: string;
  next: TurnRecovery;
  target?: RecoveryTarget;
}
/** Conversation recovery settings stay local because account IDs vary across devices. */
export interface RecoverySettings {
  /** Use fallback models when all starting accounts hit limits. Default off. Preserve when omitted on save. */
  startFallback?: boolean;
  /** Automatically switch accounts within the engine at chat or delegation limits. Default off. Older hosts omit this field. */
  chatAccountSwitch?: boolean;
  /** Resume automatically after server disconnects by default. */
  autoResume: boolean;
  /** At usage limits, stop by default, wait for reset or follow fallback order. */
  onLimit: 'stop' | 'wait' | 'fallback';
  /** On overload use the first available model in order for this request only. Default off. */
  overloadFallback: boolean;
  order: RecoveryStep[];
  /** Backend diagnostic for insufficient startup fallback options. Include only in UI snapshots and omit from saves. */
  startFallbackNote?: StartFallbackNote;
}
/** Startup fallback warnings. no-target means empty order. single-engine permits fallback only from conversations on other engines. */
export type StartFallbackNote = 'no-target' | 'single-engine';
/** Maximum fallback entries. */
export const RECOVERY_ORDER_MAX = 3;
/**
 * set-recovery updates supplied fields only. order replaces the list and orderAdd appends.
 * orderRemove deletes the first engine/model match despite reordering and cannot accompany order. Limit the list to 3 entries.
 */
export interface RecoveryPatch {
  /** Start on another engine in the fallback order when all starting accounts reach their limits. Requires another engine in the order when enabled. */
  startFallback?: boolean;
  /** Automatically switch accounts on the same engine when chats or delegations reach usage limits (default off, excludes Antigravity). */
  chatAccountSwitch?: boolean;
  /** Toggle automatic continuation after server disconnection. */
  autoResume?: boolean;
  /** At the usage limit, stop halts, wait resumes when the limit resets and fallback follows the configured order. */
  onLimit?: 'stop' | 'wait' | 'fallback';
  /** On overload, switch only this request to the first available model in the order. */
  overloadFallback?: boolean;
  /** Replace the entire fallback order (up to three entries). Use orderAdd and orderRemove when account IDs are unknown. */
  order?: RecoveryStep[];
  /** Append fallback entries up to three total, keeping existing entries and accounts. */
  orderAdd?: RecoveryStep[];
  /** Remove the first matching engine and model pair. Cannot be combined with order. */
  orderRemove?: Array<{ engine: RecoveryStep['engine']; model: string }>;
}
/** recovery-read exposes only accountSet for fallback accounts, withholding IDs. */
export interface RecoveryReadResult {
  autoResume: boolean;
  onLimit: 'stop' | 'wait' | 'fallback';
  overloadFallback: boolean;
  startFallback: boolean;
  chatAccountSwitch: boolean;
  order: Array<{ index: number; engine: RecoveryStep['engine']; model: string; accountSet: boolean }>;
  orderMax: number;
  startFallbackNote?: StartFallbackNote;
}
/** set-recovery adds a startup fallback diagnostic to the snapshot. Omission indicates normal operation. */
export type RecoverySaveResult = { startFallbackNote?: StartFallbackNote };


export type RecoveryRequest =
  /**
   * Save recovery settings. Update only supplied fields, even just startFallback or chatAccountSwitch, and cancel scheduled continuations that depended on the setting.
   * A returned startFallbackNote means startup fallback is enabled but the order lacks enough destinations.
   */
  | { kind: 'set-recovery'; recovery: RecoveryPatch }
  /** Read recovery settings without changes. Use engine and model from an order entry for orderRemove in set-recovery. Account IDs are omitted. */
  | { kind: 'recovery-read' };
