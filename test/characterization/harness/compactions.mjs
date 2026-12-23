// Context compaction table helpers accept a handle such as node:sqlite DatabaseSync. The caller closes it.

export const hasCompactionTable = (db) => db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='session_compactions'").get() !== undefined;
