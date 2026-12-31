// The lock holder writes instance.json and removes it on clean exit. The file work is in native/processes/desktop_life.pruv.
import { app } from 'electron';
import { processes } from '../backend/process-native';
import type { LifeNative } from '../backend/process-native-life';
import { appExecutable } from './app-executable';

const life = (): LifeNative => processes() as unknown as LifeNative;

export const canonicalPath = (value: string): string => life().lifeCanonicalPath(value);

/** Compare only UTC timestamps from the three package formats. Treat arbitrary suffixes and normalized invalid dates as unknown builds. */
export function newerBuild(candidate: unknown, current: string): boolean {
  return typeof candidate === 'string' && life().lifeNewerBuild(candidate, current);
}

export function instanceProcessAlive(pid: unknown): pid is number {
  return typeof pid === 'number' && life().lifeProcessAlive(pid);
}

/** Running instance record for handoff to a newer build, valid while the lock holder runs. */
export function writeInstanceRecord(dataDirectory: string, build: string): void {
  try {
    life().lifeWriteInstanceRecord(dataDirectory, appExecutable(), build, app.isPackaged, process.pid, new Date().toISOString());
  } catch { /* Skip handoff if the record is unreadable. */ }
}
/** packaged indicates a packaged instance. Older records omit it, leaving the value unknown. */
export function readInstanceRecord(dataDirectory: string): { execPath: string; build: string; packaged?: boolean; waitsForReady: boolean } | null {
  try {
    const saved = life().lifeReadInstanceRecord(dataDirectory);
    if (!saved.found) return null;
    return { execPath: saved.execPath, build: saved.build, ...(saved.hasPackaged ? { packaged: saved.packaged } : {}), waitsForReady: saved.waitsForReady };
  } catch { return null; }
}
export function removeOwnInstanceRecord(dataDirectory: string): void {
  try {
    // Remove only our record. A successor may already have replaced it.
    life().lifeRemoveInstanceRecord(dataDirectory, process.pid);
  } catch { /* Let the next launch handle missing or undeletable records. */ }
}
