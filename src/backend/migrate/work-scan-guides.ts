// For Kiro check only for existing history to guide users without creating conversation rows.
// Run once at scan start. Omit engines on any failure or uncertainty.
// work-scan-engines.ts counts importable Antigravity conversations. Here use its recent workspace cache only for folder suggestions.
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { WorkScanGuideEngine } from '../../shared/requests/migrate';
import { isBroadRoot } from '../broad-scope';

/** Maximum history files to inspect with lstat. */
const FILES_MAX = 200;

/** Search the first 200 entries of dir for a nonempty file ending in ext. Stop at the first match. */
async function hasRecord(dir: string, ext: string, signal: AbortSignal): Promise<boolean> {
  const names = (await readdir(dir)).filter(name => name.endsWith(ext)).slice(0, FILES_MAX);
  for (const name of names) {
    signal.throwIfAborted();
    const info = await lstat(join(dir, name)).catch(() => undefined);
    if (info?.isFile() && info.size > 0) return true;
  }
  return false;
}

/** Skip Antigravity CLI cache files above this size. */
const CACHE_BYTES_MAX = 256 * 1024;
/** Maximum cache keys (folder paths) to use. */
const SUGGEST_KEYS_MAX = 50;

/**
 * Extract only path keys from Antigravity CLI last_conversations.json, which maps absolute workspace paths to recent conversation IDs.
 * Ignore conversation IDs. Return an empty list for oversize, invalid format or other failures. Propagate only cancellation (AbortError).
 * Require absolute paths outside broad roots (isBroadRoot) and real directories verified by lstat, excluding symlinks.
 */
async function suggestFolders(home: string, signal: AbortSignal): Promise<string[]> {
  try {
    const file = join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > CACHE_BYTES_MAX) return [];
    signal.throwIfAborted();
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const key of Object.keys(parsed).slice(0, SUGGEST_KEYS_MAX)) {
      signal.throwIfAborted();
      // Use the main row check (inspect in work-scan.ts) to exclude home, system and sensitive folders.
      if (!isAbsolute(key) || isBroadRoot(key)) continue;
      const dir = await lstat(key).catch(() => undefined);
      if (dir?.isDirectory() && !dir.isSymbolicLink()) out.push(key);
    }
    return out;
  } catch (error) {
    if ((error as Error | undefined)?.name === 'AbortError') throw error;
    return [];
  }
}

/** Guidance computed once at scan start, covering engines to mention and folders to suggest as projects. */
export interface WorkScanGuides {
  engines: WorkScanGuideEngine[];
  folders: string[];
}

/** Return engines and suggested folders. Propagate only AbortError and omit affected engines or folders on other failures. */
export async function scanGuides(env: NodeJS.ProcessEnv, home: string, signal: AbortSignal): Promise<WorkScanGuides> {
  const out: WorkScanGuideEngine[] = [];
  const check = async (engine: WorkScanGuideEngine, dir: string, ext: string): Promise<void> => {
    try {
      if (await hasRecord(dir, ext, signal)) out.push(engine);
    } catch (error) {
      if ((error as Error | undefined)?.name === 'AbortError') throw error;
    }
  };
  await check('kiro', join(env.KIRO_HOME?.trim() || join(home, '.kiro'), 'sessions', 'cli'), '.jsonl');
  return { engines: out, folders: await suggestFolders(home, signal) };
}
