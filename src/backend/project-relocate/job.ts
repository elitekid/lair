// Persistent project relocation journal in relocate-job.json.
// Store directly under the data folder. Without a shared atomic writer, follow the existing per-file temporary write and rename pattern.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { samePath } from '../path-compare';

export const RELOCATE_JOB_FILE = 'relocate-job.json';

/** Only rename jobs use 'renamed' after disk rename and 'linking' immediately before repair. */
export type RelocateJobStage = 'started' | 'renamed' | 'archive' | 'linking' | 'links' | 'db';
const JOB_STAGES: readonly string[] = ['started', 'renamed', 'archive', 'linking', 'links', 'db'];

/** Move record for one checkpoint archive folder. done means rename completed and was recorded. */
export interface RelocateArchiveMove { from: string; to: string; done: boolean }

export interface RelocateJob {
  version: 1;
  projectId: string;
  from: string;
  to: string;
  planId: string;
  stage: RelocateJobStage;
  archives: RelocateArchiveMove[];
  at: number;
  /** True for rename jobs that rename the folder on disk. Absent for relocation. */
  rename?: true;
}

const jobPath = (dataDir: string): string => join(dataDir, RELOCATE_JOB_FILE);

function syncDirectory(directory: string): void {
  // Windows lacks directory handle fsync support, as in store.ts.
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Atomically write a temporary file, fsync and rename. Clean up the temporary file and throw on failure. */
export function writeJob(dataDir: string, job: RelocateJob): void {
  const target = jobPath(dataDir);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const fd = openSync(temporary, 'w', 0o600);
    try { writeSync(fd, JSON.stringify(job)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Best-effort temporary file cleanup. */ }
    throw error;
  }
  try { syncDirectory(dataDir); } catch { /* Rename completed. Directory sync failure leaves the record intact. */ }
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value !== '';

function readShape(value: unknown): RelocateJob | undefined {
  if (!object(value) || value.version !== 1 || !text(value.projectId) || !text(value.from) || !text(value.to) || !text(value.planId)) return undefined;
  if (typeof value.stage !== 'string' || !JOB_STAGES.includes(value.stage)) return undefined;
  if (typeof value.at !== 'number' || !Number.isFinite(value.at) || !Array.isArray(value.archives)) return undefined;
  const archives: RelocateArchiveMove[] = [];
  for (const item of value.archives) {
    if (!object(item) || !text(item.from) || !text(item.to) || typeof item.done !== 'boolean') return undefined;
    archives.push({ from: item.from, to: item.to, done: item.done });
  }
  return { version: 1, projectId: value.projectId, from: value.from, to: value.to, planId: value.planId, stage: value.stage as RelocateJobStage, archives, at: value.at, ...(value.rename === true ? { rename: true as const } : {}) };
}

/** Read the journal or return undefined if absent. On read, JSON or shape errors rename it to relocate-job.json.broken and return undefined. */
export function readJob(dataDir: string): RelocateJob | undefined {
  const path = jobPath(dataDir);
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let job: RelocateJob | undefined;
  try { job = readShape(JSON.parse(raw)); } catch { job = undefined; }
  if (job) return job;
  try { renameSync(path, `${path}.broken`); } catch { /* Treat as absent even if rename fails. */ }
  return undefined;
}

/** Remove the journal and leftover temporary file. Ignore missing files. */
export function removeJob(dataDir: string): void {
  const path = jobPath(dataDir);
  rmSync(path, { force: true });
  rmSync(`${path}.${process.pid}.tmp`, { force: true });
  try { syncDirectory(dataDir); } catch { /* Deletion completed. */ }
}

/** Return finished if the database project path matches the journal destination, otherwise rollback. */
export function recoveryAction(job: RelocateJob, dbProjectPath: string | undefined): 'finished' | 'rollback' {
  return dbProjectPath !== undefined && samePath(dbProjectPath, job.to) ? 'finished' : 'rollback';
}

/**
 * Rename recovery returns finished when the database holds the new path. Otherwise use the stage.
 * At 'linking' or 'links', repair has started. Choose locate to clear the journal and prompt location lookup without reversing rename.
 * For started, renamed or archive, choose rollback-rename for the new path alone (reverse rename then restore archives) or rollback for the old path alone (archives only).
 * If both or neither exist, choose keep to preserve the journal and notify without overwriting.
 */
export function renameRecoveryAction(job: RelocateJob, dbProjectPath: string | undefined, disk: { fromExists: boolean; toExists: boolean }): 'finished' | 'rollback' | 'rollback-rename' | 'locate' | 'keep' {
  if (dbProjectPath !== undefined && samePath(dbProjectPath, job.to)) return 'finished';
  if (job.stage === 'linking' || job.stage === 'links' || job.stage === 'db') return 'locate';
  if (disk.toExists && !disk.fromExists) return 'rollback-rename';
  if (disk.fromExists && !disk.toExists) return 'rollback';
  return 'keep';
}

/**
 * Reverse archive moves in reverse order. Include moves interrupted before recording done when only the new location exists.
 * Continue after failures and return their descriptions. An empty list means rollback succeeded or nothing required rollback.
 */
export function rollbackArchives(job: RelocateJob): string[] {
  const failures: string[] = [];
  for (const move of [...job.archives].reverse()) {
    try {
      if (!existsSync(move.to)) continue;
      if (existsSync(move.from)) { failures.push(/* i18n-keep: Path diagnostic passed only through items. */ `${move.to} → ${move.from}: 옛 자리에 이미 있습니다`); continue; }
      renameSync(move.to, move.from);
    } catch (error) {
      failures.push(`${move.to} → ${move.from}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}
