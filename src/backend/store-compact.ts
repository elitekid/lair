// Replace the original with the VACUUM INTO candidate after format migration.
// Import only node:fs and node:path.
// Order matters because pairing SQLite journals with a different database corrupts records and close() does not report WAL deletion failures.
// After close check directly for old WAL, journal and shm files. Never replace if any remain.
import { closeSync, existsSync, fsyncSync, openSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const DATABASE_FILE = 'lair.sqlite';

export function compactCandidatePath(directory: string): string {
  return join(directory, 'lair.sqlite.compact');
}

/** Delete the candidate and its journals. Return true only if all four are absent. Leave original journals untouched. */
export function discardCompactCandidate(directory: string): boolean {
  const candidate = compactCandidatePath(directory);
  let clean = true;
  for (const path of [candidate, `${candidate}-journal`, `${candidate}-wal`, `${candidate}-shm`]) {
    try { unlinkSync(path); } catch { /* Ignore missing files */ }
    if (existsSync(path)) clean = false;
  }
  return clean;
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Call only after closing every history database connection. Return true on replacement or remove the candidate and return false on failure. */
export function swapCompactCandidate(directory: string): boolean {
  const original = join(directory, DATABASE_FILE);
  try { unlinkSync(`${original}-shm`); } catch { /* The check below handles absence or deletion failure */ }
  if (['-wal', '-journal', '-shm'].some(suffix => existsSync(`${original}${suffix}`))) {
    discardCompactCandidate(directory);
    return false;
  }
  const posix = process.platform !== 'win32';
  if (posix) {
    try { syncDirectory(directory); } catch { discardCompactCandidate(directory); return false; }
  }
  try { renameSync(compactCandidatePath(directory), original); } catch { discardCompactCandidate(directory); return false; }
  if (posix) {
    try { syncDirectory(directory); } catch (error) {
      console.warn(`Lair store compaction: directory sync after rename failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return true;
}
