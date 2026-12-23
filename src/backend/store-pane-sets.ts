import { pendingSaveRows } from './store-native-save';
import type { SessionDb } from './store-native';
import { paneRows, paneWrite } from './store-native-notes';

/**
 * Split pane set table (format 59). Each row stores one set as JSON in record (id, name, layout, auto, copy). position is zero-based list order.
 * Keep sets outside the app settings JSON row to avoid rewriting everything and triggering sync on every settings save. Import no external feature code here.
 */
/** Return stored rows in order. The handler parses record as set JSON. Stored position values may have gaps after deletion. */
export interface PaneSetRow { id: string; position: number; record: string }

/** Apply changes in one transaction. A put without record changes only position. With record, insert or replace and set updated_at to now. */
export interface PaneSetWrite { put: Array<{ id: string; position: number; record?: string }>; remove: string[]; now: number }

export function createPaneSetTables(db: SessionDb) {
  return {
    rows(): PaneSetRow[] { return paneRows(db); },
    write(change: PaneSetWrite, insideSession = false): void {
      const pending = insideSession && pendingSaveRows(db);
      if (pending) pending.paneSets(change);
      else paneWrite(db, change);
    },
  };
}

export type PaneSetTables = ReturnType<typeof createPaneSetTables>;
