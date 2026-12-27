// The lock holder writes instance.json and removes it on clean exit.
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { appExecutable } from './app-executable';

/** Running instance record for handoff to a newer build, valid while the lock holder runs. */
const instancePath = (dataDirectory: string): string => join(dataDirectory, 'instance.json');
export const canonicalPath = (value: string): string => { try { return realpathSync.native(value); } catch { return value; } };

/** Compare only UTC timestamps from the three package formats. Treat arbitrary suffixes and normalized invalid dates as unknown builds. */
export function newerBuild(candidate: unknown, current: string): boolean {
  function utc(build: unknown): number {
    const match = typeof build === 'string' && /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{10}$/.exec(build);
    if (!match) return NaN;
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
    const time = Date.parse(iso);
    return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : NaN;
  }
  return utc(candidate) > utc(current);
}

export function instanceProcessAlive(pid: unknown): pid is number {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function writeInstanceRecord(dataDirectory: string, build: string): void {
  try {
    writeFileSync(instancePath(dataDirectory), JSON.stringify({
      version: 1, execPath: canonicalPath(appExecutable()), build, packaged: app.isPackaged, pid: process.pid,
      startedAt: new Date().toISOString(), waitsForReady: true,
    }), { mode: 0o600 });
  } catch { /* Skip handoff if the record is unreadable. */ }
}
/** packaged indicates a packaged instance. Older records omit it, leaving the value unknown. */
export function readInstanceRecord(dataDirectory: string): { execPath: string; build: string; packaged?: boolean; waitsForReady: boolean } | null {
  try {
    const saved = JSON.parse(readFileSync(instancePath(dataDirectory), 'utf8')) as {
      version?: unknown; execPath?: unknown; build?: unknown; packaged?: unknown; pid?: unknown; waitsForReady?: unknown;
    };
    // Treat the path as unknown if the recorded process is gone after an abnormal exit.
    if (!instanceProcessAlive(saved.pid)) return null;
    if (saved.version !== 1 || typeof saved.execPath !== 'string' || !saved.execPath) return null;
    return {
      execPath: saved.execPath, build: typeof saved.build === 'string' ? saved.build : 'unknown',
      ...(typeof saved.packaged === 'boolean' ? { packaged: saved.packaged } : {}),
      waitsForReady: saved.waitsForReady === true,
    };
  } catch { return null; }
}
export function removeOwnInstanceRecord(dataDirectory: string): void {
  try {
    // Remove only our record. A successor may already have replaced it.
    const saved = JSON.parse(readFileSync(instancePath(dataDirectory), 'utf8')) as { pid?: unknown };
    if (saved.pid === process.pid) rmSync(instancePath(dataDirectory), { force: true });
  } catch { /* Let the next launch handle missing or undeletable records. */ }
}
