// Protect evidence during browser calls and schedule cleanup using only the data directory.
import { evidenceFolder, pruneEvidence } from './browser-tools';

export function createBrowserEvidenceLive(directory: () => string) {
  /** Map absolute request evidence paths to active call counts so cleanup skips them. */
  const liveFolders = new Map<string, number>();
  let pruneQueued = false;
  let pruning: Promise<void> = Promise.resolve();

  /** Protect the request's evidence directory for this call's lifetime. */
  async function whileLive<T>(sessionId: string, turnId: string, call: () => Promise<T>): Promise<T> {
    let liveFolder: string | undefined;
    try { liveFolder = evidenceFolder(directory(), sessionId, turnId); } catch { /* Invalid IDs have no folder. */ }
    if (liveFolder) liveFolders.set(liveFolder, (liveFolders.get(liveFolder) ?? 0) + 1);
    try { return await call(); }
    finally {
      if (liveFolder) {
        const left = (liveFolders.get(liveFolder) ?? 1) - 1;
        if (left > 0) liveFolders.set(liveFolder, left); else liveFolders.delete(liveFolder);
      }
    }
  }

  /** Serialize cleanup, coalesce pending requests and preserve directories with active browser calls. */
  function pruneSoon(): void {
    if (pruneQueued) return;
    pruneQueued = true;
    pruning = pruning.then(() => {
      pruneQueued = false;
      return pruneEvidence(directory(), path => liveFolders.has(path));
    }).catch(() => undefined);
  }

  return { whileLive, pruneSoon };
}
