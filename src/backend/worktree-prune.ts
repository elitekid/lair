// Prune finished worktree records. Removed and irrecoverable (broken) records accumulated indefinitely and every list and snapshot copied them all.
// Delete only records without a folder or conversation reference. Leave branches and copy backup folders untouched.
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Session, WorktreeRecord } from '../shared/contracts';
import { logLine } from './app-log';
import { locationDetached, type Worktrees } from './worktrees';

const DAY_MS = 24 * 60 * 60_000;
/** Prune finished records unused longer than this interval. */
export const WORKTREE_RECORD_KEEP_MS = 30 * DAY_MS;
/** Even before expiry keep only this many recent finished records, always retaining all records from the past day. */
export const WORKTREE_RECORD_KEEP = 100;

export interface PruneDeps {
  directory(): string;
  closing(): boolean;
  worktrees: Pick<Worktrees, 'allRecords' | 'forget'>;
  /** Return current live conversations on every call, including recoverable deleted conversations. */
  sessions(): Iterable<Session>;
}

function referenced(sessions: Iterable<Session>): Set<string> {
  const out = new Set<string>();
  for (const session of sessions) {
    if (session.worktreeId) out.add(session.worktreeId);
    if (session.branch?.compare?.worktreeId) out.add(session.branch.compare.worktreeId);
  }
  return out;
}

/** Return true only for confirmed absence. Treat permission and device errors as present. */
const gone = (path: string): Promise<boolean> => lstat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

async function disposable(record: WorktreeRecord): Promise<boolean> {
  if (!await gone(record.dir)) return false;
  // Broken records on disconnected external drives may recover on reconnection.
  if (record.stage === 'broken' && await locationDetached(record)) return false;
  // Preserve the record locating any remaining backups of overwritten originals for a copy.
  return record.kind !== 'copy' || await gone(`${record.dir}-backup`);
}

/** Return the number of records removed. */
export async function pruneWorktreeRecords(deps: PruneDeps, now = Date.now()): Promise<number> {
  const used = referenced(deps.sessions());
  const ended = deps.worktrees.allRecords()
    .filter(record => (record.stage === 'removed' || record.stage === 'broken') && !used.has(record.id))
    .sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt));
  const due: WorktreeRecord[] = [];
  for (const [index, record] of ended.entries()) {
    const age = now - Date.parse(record.lastUsedAt);
    if (age < WORKTREE_RECORD_KEEP_MS && !(index >= WORKTREE_RECORD_KEEP && age >= DAY_MS)) continue;
    if (deps.closing()) return 0;
    if (await disposable(record)) due.push(record);
  }
  // Keep records whose state changed or which gained a conversation reference during checks.
  const fresh = referenced(deps.sessions());
  if (deps.closing()) return 0;
  const removed = deps.worktrees.forget(due.filter(record => !fresh.has(record.id) && (record.stage === 'removed' || record.stage === 'broken')));
  for (const record of removed) {
    if (record.kind !== 'copy') continue;
    try { await rm(join(deps.directory(), 'worktree-copy', `${record.id}.json`), { force: true }); }
    catch (error) { logLine('backend', `prune worktree copy manifest failed: ${error}`); }
  }
  return removed.length;
}
