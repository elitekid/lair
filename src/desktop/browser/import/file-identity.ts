import { constants, type Stats } from 'node:fs';
import { realpath, stat, lstat, open, unlink } from 'node:fs/promises';

export type FileIdentity = Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs'> & { path: string; realPath: string; entry: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs'>; symbolicLink: boolean };

export async function identifyFile(path: string): Promise<FileIdentity | null> {
  const entry = await lstat(path);
  const realPath = await realpath(path);
  const info = await stat(realPath);
  if (!info.isFile()) return null;
  const { dev, ino, size, mtimeMs } = info;
  return { path, realPath, dev, ino, size, mtimeMs, entry: { dev: entry.dev, ino: entry.ino, size: entry.size, mtimeMs: entry.mtimeMs }, symbolicLink: entry.isSymbolicLink() };
}

export function matchesFile(expected: FileIdentity, info: Stats): boolean {
  return info.isFile() && expected.dev === info.dev && expected.ino === info.ino
    && expected.size === info.size && expected.mtimeMs === info.mtimeMs;
}


/** Delete only the selected link itself. For regular files, compare the open handle and path one last time. */
export async function deleteIdentifiedFile(file: FileIdentity, current: () => boolean): Promise<boolean> {
  const sameEntry = (info: Stats): boolean => info.isSymbolicLink() === file.symbolicLink
    && info.dev === file.entry.dev && info.ino === file.entry.ino
    && info.size === file.entry.size && info.mtimeMs === file.entry.mtimeMs;
  if (!sameEntry(await lstat(file.path))) return false;
  if (file.symbolicLink) {
    if (!current() || !sameEntry(await lstat(file.path))) return false;
    await unlink(file.path);
    return true;
  }
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!matchesFile(file, await handle.stat())) return false;
    if (!current() || !sameEntry(await lstat(file.path))) return false;
    await unlink(file.path);
    return true;
  } finally {
    await handle.close();
  }
}
