// Types for committing a save dialog selection.
// Only the local main process creates replace from a save dialog result. src/backend/save-commit.ts validates and commits it.

/** Decimal bigint lstat values at selection. Replace only if all still match immediately before commit. */
export interface SaveExpected {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

export type SaveTarget = { mode: 'create' } | { mode: 'replace'; expected: SaveExpected };
