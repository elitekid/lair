/** Theme storage writes through temporary files (0600) followed by rename and creates directories with mode 0700. */
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, lstat } from 'node:fs/promises';
import { requireAssets } from '../assets-native';
import { dirname, join } from 'node:path';
import { StoredFileUnreadableError } from '../../backend/stored-file';

/**
 * Call proceed, if supplied, after writing and syncing the temporary file, just before rename. If it returns false,
 * delete the temporary file and return false, leaving the destination untouched on timeout. Return true on commit.
 */
export async function writeBytes(path: string, bytes: Uint8Array | string, proceed?: () => boolean): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  const handle = await open(temp, 'w', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  if (proceed && !proceed()) { await unlink(temp).catch(() => undefined); return false; }
  try { await rename(temp, path); } catch (error) { await unlink(temp).catch(() => undefined); throw error; }
  return true;
}
export const writeJson = (path: string, data: unknown, proceed?: () => boolean): Promise<boolean> => writeBytes(path, `${JSON.stringify(data, null, 2)}\n`, proceed);

export type JsonRead = { status: 'missing' } | { status: 'failed' } | { status: 'ok'; raw: unknown };
export async function readJson(path: string): Promise<JsonRead> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { status: 'missing' } : { status: 'failed' }; }
  try { return { status: 'ok', raw: JSON.parse(text) }; } catch { return { status: 'failed' }; }
}

/** Tell the user once per path that a saved file cannot be read in full. Creating the error sends the notice. */
export const reportUnreadable = (path: string): void => { void new StoredFileUnreadableError(path); };

export async function listNames(dir: string): Promise<string[]> { try { return await readdir(dir); } catch { return []; } }

/** Total regular file size under a directory, without following links. */
export async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of await listNames(dir)) {
    const info = await lstat(join(dir, name)).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    total += info.isDirectory() ? await dirBytes(join(dir, name)) : info.size;
  }
  return total;
}
/** Size of one path, summing directory contents and counting links as zero. */
export async function pathBytes(path: string): Promise<number> {
  const info = await lstat(path).catch(() => null);
  if (!info || info.isSymbolicLink()) return 0;
  return info.isDirectory() ? dirBytes(path) : info.size;
}
export const fileBytes = async(path: string): Promise<number> => (await stat(path).catch(() => null))?.size ?? 0;
export const removeQuiet = (path: string): Promise<void> => rm(path, { recursive: true, force: true }).catch(() => undefined);

/** History revisions in descending order. A missing directory yields an empty list. Other read failures return null so callers stop before deleting recovery files. */
export async function historyList(dir: string): Promise<number[] | null> {
  let names: string[];
  try { names = await readdir(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    reportUnreadable(dir);
    return null;
  }
  return requireAssets().historyNumbers(names);
}
export async function historyRevisions(dir: string): Promise<number[]> { return (await historyList(dir)) ?? []; }

/** Return file bytes or null if missing. Propagate other read errors to prevent accidental overwrites. */
export async function readBytesIfExists(path: string): Promise<Uint8Array | null> {
  try { return new Uint8Array(await readFile(path)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/**
 * Check whether the image directory fits the limit after saving the previous revision, discarding oldest entries first.
 * now references the new images, prev the previous revision's images, and refsOf the images in one history entry.
 */
export async function fitHistory(o: { historyDir: string; imagesDir: string; keep: number; limit: number; now: Set<string>; prev: Set<string>; refsOf: (revision: number) => Promise<Set<string>> })
  : Promise<{ drop: number[]; fits: boolean }> {
  const revisions = await historyRevisions(o.historyDir);
  const kept = revisions.slice(0, Math.max(0, o.keep - 1));
  const drop = revisions.slice(Math.max(0, o.keep - 1));
  const refs = new Map<number, Set<string>>();
  for (const revision of kept) refs.set(revision, await o.refsOf(revision));
  // Charge only the newest reference so dropping older revisions leaves earlier totals unchanged.
  const seen = new Set<string>();
  const charge = async (names: Iterable<string>): Promise<number> => {
    let bytes = 0;
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      bytes += await fileBytes(join(o.imagesDir, name));
    }
    return bytes;
  };
  const charges = [await charge(o.now) + await charge(o.prev)];
  for (const revision of kept) charges.push(await charge(refs.get(revision) ?? []));
  const count = requireAssets().historyFit(charges, o.limit);
  for (let i = kept.length - 1; i >= Math.max(0, count); i--) drop.push(kept[i]);
  return { drop, fits: count >= 0 };
}

/** Delete unreferenced image files. */
export async function removeUnused(imagesDir: string, used: Set<string>): Promise<void> {
  for (const name of await listNames(imagesDir)) if (!used.has(name)) await removeQuiet(join(imagesDir, name));
}
