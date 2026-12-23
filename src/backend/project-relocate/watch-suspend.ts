// Close watchers under a folder immediately before rename and restart afterward. Windows watcher handles can block rename with EPERM or EBUSY.
// Git status watchers in the service and file browser and tab watchers in the runtime each register a suspend function without passing the service.
import type { PathMap } from './map';

/** Resume using remapped absolute scope and target paths. Supply the old-to-new mapping on success and omit it after rollback or early exit. */
export type WatchResume = (map?: PathMap) => void;

/** Close watchers under these paths without throwing. Return a resume function unless watchers restart automatically. */
export type WatchSuspend = (paths: string[]) => WatchResume | void;

/** Copy watcher scopes and targets, mapping absolute projectPath, folder, file and path fields. map preserves relative paths and paths outside the old folder. Leave originals intact. */
const PATH_KEYS: ReadonlySet<string> = new Set(['projectPath', 'folder', 'file', 'path']);
export function mapWatchPaths(value: unknown, map: PathMap | undefined, depth = 0): unknown {
  if (!map || depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => mapWatchPaths(item, map, depth + 1));
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) next[key] = typeof item === 'string' ? (PATH_KEYS.has(key) ? map(item) : item) : mapWatchPaths(item, map, depth + 1);
  return next;
}

export function createWatchSuspends() {
  const parts: WatchSuspend[] = [];
  return {
    /** Register a suspension function for watchers held outside the service. */
    add(part: WatchSuspend): void { parts.push(part); },
    /** Suspend all watchers and return a combined resume function even after individual failures. Continue without blocking rename. */
    suspend(paths: string[], ...extra: WatchSuspend[]): WatchResume {
      const resumes: WatchResume[] = [];
      for (const part of [...extra, ...parts]) {
        try { const resume = part(paths); if (resume) resumes.push(resume); } catch { /* Rename reports errors from watchers left open. */ }
      }
      return map => { for (const resume of resumes) { try { resume(map); } catch { /* Continue resuming other watchers on failure. */ } } };
    },
  };
}
