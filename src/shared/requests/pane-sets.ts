// Store pane sets in pane_sets on the conversation host's Lair backend for local windows, connected windows and web.
// Input validation checks record shape and the handler performs further checks. The UI interprets layout content.

/** The backend checks only that layout is an object. src/renderer/pane-sets.ts interprets layout, auto and copy. */
export interface PaneSetRecord { id: string; name: string; layout: object; manual?: boolean; auto?: number; copy?: { base: number | string; depth: number } }

/**
 * Return { sets, revision, overflow: [] } with ordered sets and a revision incremented on every change.
 * AI uses screen.pane-set-* commands. Keep these three underlying storage requests outside the AI catalog.
 */
export type PaneSetsReadRequest = { kind: 'pane-sets-read' };

/**
 * Save changes only. upsert updates individual sets without overwriting other windows' unrelated edits. removed lists IDs to delete. order lists all IDs, leaving omitted sets at the end.
 * Return new sets beyond 9 and records exceeding 256KB in overflow without rejecting the request.
 * If the sender's optional last revision differs after another window, web or phone edit, write nothing and return the current list with conflict: true.
 * Without revision, restore any running engine terminal panes missing from an upsert and return the saved layout in sets.
 */
export type PaneSetsSaveRequest = { kind: 'pane-sets-save'; upsert?: PaneSetRecord[]; removed?: string[]; order?: string[]; revision?: number };

/**
 * Merge legacy data in one server transaction. Skip existing IDs, append missing sets up to 9 and return extras in overflow.
 */
export type PaneSetsImportRequest = { kind: 'pane-sets-import'; sets: PaneSetRecord[] };

/** Combine all three pane set requests into one AppRequest member. */
export type PaneSetRequest = PaneSetsReadRequest | PaneSetsSaveRequest | PaneSetsImportRequest;

/**
 * All responses include unsaved sets in overflow (empty on reads). A revision conflict skips writes and returns current sets and revision.
 * Optional pruned lists deleted conversation IDs whose panes were filtered during save. Older clients ignore it.
 */
export type PaneSetResult = {
  sets: PaneSetRecord[]; revision: number; overflow: PaneSetRecord[]; conflict?: true; pruned?: string[];
  /**
   * true indicates retained rows omitted from sets due to malformed JSON or mismatched record and row IDs.
   * Only explicit false guarantees a complete list because older hosts omit this field.
   */
  partial?: boolean;
};
