import type { SessionDb } from './store-native';
import { calls } from './store-native-settings-calls';

/**
 * SQL for migration ledgers migrate_runs and migrate_items. store.ts supplies only the database handle.
 * Keep storage migrations independent of feature code and src/shared types. Define required shapes locally.
 */

/** Four outcome counts and unfinished count. failed includes failed and skipped outcomes. */
export interface MigrateLedgerCounts { imported: number; importedProjects: number; already: number; needsAction: number; failed: number; planned: number; undone: number; undoable: number }
/** Run row with totals. */
export interface MigrateRunRow {
  id: string;
  kind: string;
  startedAt: string;
  endedAt?: string;
  state: string;
  folders: number;
  counts: MigrateLedgerCounts;
}
/** Item row. Parse detail as an object with an empty fallback. Use undefined for missing or invalid undo. */
export interface MigrateItemRow {
  seq: number;
  kind: string;
  sourceRef: string;
  targetRef?: string;
  state: string;
  outcome?: string;
  code?: string;
  detail: Record<string, unknown>;
  undo?: unknown;
}
export interface MigrateRunInsert { id: string; kind: string; startedAt: string; folders: number }
export interface MigrateItemInsert { seq: number; kind: string; sourceRef: string; detail: Record<string, unknown> }
export interface MigrateItemCompletion { outcome: string; code?: string; targetRef?: string; detail?: Record<string, unknown>; undo?: unknown }

export interface MigrateLedger {
  insertRun(run: MigrateRunInsert): void;
  finishRun(id: string, state: string, endedAt: string): void;
  insertItem(runId: string, item: MigrateItemInsert): void;
  completeItem(runId: string, seq: number, result: MigrateItemCompletion): void;
  readRun(id: string): MigrateRunRow | undefined;
  readItems(runId: string, offset: number, limit: number): MigrateItemRow[];
  listRuns(offset: number, limit: number): MigrateRunRow[];
  /** Distinct targets of completed work imports, excluding reverted items, newest first. */
  movedSessionIds(): string[];
  runningRuns(): string[];
  plannedItems(runId: string): MigrateItemRow[];
  /** Items with undo results in undo_json ordered by seq */
  undoItems(runId: string): MigrateItemRow[];
  /** Replace the entire undo_json field */
  setItemUndo(runId: string, seq: number, undo: unknown): void;
  /** Change only run status, preserving end time */
  setRunState(id: string, state: string): void;
  /** Count of existing projects left unchanged */
  alreadyProjects(runId: string): number;
}

export interface MemoryOriginRow { tool?: string; app?: string; display?: string; at: string }

export function readMemoryOrigins(db: SessionDb, ids: ReadonlySet<string>): Map<string, MemoryOriginRow> {
  return new Map(calls.readMemoryOrigins<Array<[string, MemoryOriginRow]>>(db, { ids: [...ids] }));
}

export function createMigrateLedger(db: SessionDb): MigrateLedger {
  return {
    insertRun(run) {
      calls.insertRun<void>(db, run);
    },
    finishRun(id, state, endedAt) {
      calls.finishRun<void>(db, { id, state, endedAt });
    },
    insertItem(runId, item) {
      calls.insertItem<void>(db, { runId, ...item });
    },
    completeItem(runId, seq, result) {
      calls.completeItem<void>(db, { runId, seq, ...result });
    },
    readRun(id) {
      return calls.readRun<MigrateRunRow | null>(db, { id }) ?? undefined;
    },
    readItems(runId, offset, limit) {
      return calls.readItems<MigrateItemRow[]>(db, { runId, offset, limit });
    },
    listRuns(offset, limit) {
      return calls.listRuns<MigrateRunRow[]>(db, { offset, limit });
    },
    movedSessionIds() {
      return calls.movedSessionIds<string[]>(db, {});
    },
    runningRuns() {
      return calls.runningRuns<string[]>(db, {});
    },
    plannedItems(runId) {
      return calls.plannedItems<MigrateItemRow[]>(db, { runId });
    },
    undoItems(runId) {
      return calls.undoItems<MigrateItemRow[]>(db, { runId });
    },
    setItemUndo(runId, seq, undo) {
      calls.setItemUndo<void>(db, { runId, seq, undo });
    },
    setRunState(id, state) {
      calls.setRunState<void>(db, { id, state });
    },
    alreadyProjects(runId) {
      return calls.alreadyProjects<number>(db, { runId });
    },
  };
}
