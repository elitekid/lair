import { appendColdRows, swRead, swNative, commitSaveRows, SaveRows, type CompactionMemory } from './store-delegations';
import type { SessionDb } from './store-native';

/** Per-conversation compaction cache of last stored raw fingerprints by ID, IDs in seq order and maximum seq (-1 if empty). Reflect DB state independently of object references. */
export type { CompactionMemory } from './store-delegations';
export type CompactionItem = { id: string };


/** Scan once for per-conversation raw arrays in seq order and cache data regardless of header presence. */
export function readCompactionRows(db: SessionDb, ..._legacy: unknown[]): Map<string, { texts: string[]; memory: CompactionMemory }> {
  const out = new Map<string, { texts: string[]; memory: CompactionMemory }>();
  const result = swNative().swCompactions(db);
  let index = 0;
  for (const row of swRead<{ session_id: string; id: string; seq: number; record: string }>(result)) {
    const entry = out.get(row.session_id) ?? { texts: [], memory: { prints: new Map<string, string>(), order: [], maxSeq: -1 } };
    const text = String(row.record);
    entry.texts.push(text);
    entry.memory.prints.set(row.id, result.prints[index++]);
    entry.memory.order.push(row.id);
    entry.memory.maxSeq = row.seq;
    out.set(row.session_id, entry);
  }
  return out;
}

export function planCompactionRows(list: readonly { id: string }[] | undefined, ..._legacy: unknown[]): CompactionItem[] {
  return Array.from(list ?? []);
}

// Apply returned sequences and fingerprints to the cache only after the save transaction commits.
export function writeCompactionRows(db: SessionDb, sessionId: string, items: readonly CompactionItem[], memory: CompactionMemory | undefined, batch?: SaveRows): CompactionMemory {
  const rows = batch ?? new SaveRows();
  const next: CompactionMemory = { prints: memory?.prints ?? new Map(), order: memory?.order ?? [], maxSeq: memory?.maxSeq ?? -1 };
  rows.coldMemory.set('Compact' + sessionId, next);
  appendColdRows(rows.coldCompact, sessionId, items, memory, false);
  if (!batch) commitSaveRows(rows, swNative().swWriteCompactions(db, rows.coldCompact));
  return next;
}

/** Delete all compaction rows for one conversation. */
export function removeCompactionRows(db: SessionDb, sessionId: string): void {
  swRead(swNative().swRemoveSessionCompactions(db, [sessionId]));
}

/** During startup, delete compactions for conversations missing headers inside a savepoint. Return affected conversation IDs. */
export function pruneOrphanCompactionRows(db: SessionDb): string[] {
  return swRead<[string]>(swNative().swOrphans(db)).map(([id]) => id);
}
