// Guidance computed once at scan start: engines to mention without creating rows, and folders to suggest as projects.
import type { WorkScanGuideEngine } from '../../shared/requests/migrate';
import { isBroadRoot } from '../broad-scope';
import { readScanGuides } from '../engine-import';
import { warmSensitiveFolders } from '../sensitive-paths';

export interface WorkScanGuides {
  engines: WorkScanGuideEngine[];
  folders: string[];
}

/**
 * Kiro is mentioned when it has history. Antigravity's recent workspace cache only suggests folders.
 * The native read omits whatever fails. Exclude home, system and sensitive folders here, as main rows do.
 */
export async function scanGuides(env: NodeJS.ProcessEnv, home: string, signal: AbortSignal): Promise<WorkScanGuides> {
  signal.throwIfAborted();
  const found = await readScanGuides(home, env.KIRO_HOME ?? '');
  if (found.folders.length) await warmSensitiveFolders();
  signal.throwIfAborted();
  return { engines: found.kiro ? ['kiro'] : [], folders: found.folders.filter(folder => !isBroadRoot(folder)) };
}
