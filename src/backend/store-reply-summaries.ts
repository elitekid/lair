import type { SessionDb } from './store-native';
import { calls } from './store-native-settings-calls';
import { REPLY_SUMMARY_LIMITS, type ReplySummaryItem, type ReplySummaryScope } from '../shared/requests/reply-summary';

/**
 * Store quick reply summaries one per row (schema 58). Reuse a conversation, turn and scope row without rewriting if target text sha256 (target_hash) matches.
 * Store per-engine summary models as JSON in the single-row reply_summary_settings table. Keep this module independent of external feature code.
 */
/** Maximum selection summaries per turn. Evict oldest first above the limit. */
export const REPLY_SUMMARY_SELECTION_LIMIT = REPLY_SUMMARY_LIMITS.selectionPerTurn;

export interface ReplySummaryRow {
  id: string; session_id: string; turn_id: string; scope: string; quote: string | null; text: string; engine: string; model: string; created_at: string;
}

/** Archived storage row including target text hash. */
export type ReplySummaryStoredRow = ReplySummaryRow & { target_hash: string };

export function createReplySummaryTables(db: SessionDb) {
  return {
    turns(sessionId: string): { turnId: string; count: number }[] {
      return calls.replyTurns<{ turnId: string; count: number }[]>(db, { sessionId });
    },
    items(sessionId: string, turnId: string): ReplySummaryItem[] {
      return calls.replyItems<ReplySummaryItem[]>(db, { sessionId, turnId });
    },
    find(sessionId: string, turnId: string, scope: ReplySummaryScope, targetHash: string): ReplySummaryItem | undefined {
      return calls.replyFind<ReplySummaryItem | null>(db, { sessionId, turnId, scope, targetHash }) ?? undefined;
    },
    save(item: ReplySummaryItem, targetHash: string): ReplySummaryItem {
      return calls.replySave<ReplySummaryItem>(db, { ...item, item, targetHash, limit: REPLY_SUMMARY_SELECTION_LIMIT });
    },
    remove(sessionId: string, turnId: string, id: string): boolean {
      return calls.replyRemove<boolean>(db, { sessionId, turnId, id });
    },
    removeSession(sessionId: string): void {
      calls.replyRemoveSession<void>(db, { sessionId });
    },
    rowsOf(sessionId: string): ReplySummaryStoredRow[] {
      return calls.replyRowsOf<ReplySummaryStoredRow[]>(db, { sessionId });
    },
    restoreRows(rows: readonly ReplySummaryStoredRow[]): void {
      calls.replyRestoreRows<void>(db, { rows });
    },
    models(): Record<string, string> {
      return calls.replyModels<Record<string, string>>(db, {});
    },
    setModels(models: Record<string, string>): void {
      calls.replySetModels<void>(db, { models });
    },
  };
}

export type ReplySummaryTables = ReturnType<typeof createReplySummaryTables>;
