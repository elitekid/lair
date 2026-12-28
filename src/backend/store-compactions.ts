import { swRead, swNative } from './store-delegations';
import type { SessionDb } from './store-native';

export type CompactionItem = { id: string };

/** Delete all compaction rows for one conversation. */
export function removeCompactionRows(db: SessionDb, sessionId: string): void {
  swRead(swNative().swRemoveSessionCompactions(db, [sessionId]));
}

/** During startup, delete compactions for conversations missing headers inside a savepoint. Return affected conversation IDs. */
export function pruneOrphanCompactionRows(db: SessionDb): string[] {
  return swRead<[string]>(swNative().swOrphans(db)).map(([id]) => id);
}
