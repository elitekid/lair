import { requireAssets } from '../assets-native';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, parse, resolve, sep } from 'node:path';

const COPY_CHUNK = 1024 * 1024;

export type CheckedDirectories = Array<{ path: string; info: BigIntStats }>;
const identify = (path: string) => lstat(path, { bigint: true });

export async function checkDirectories(path: string, create = false): Promise<CheckedDirectories> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  const checked: CheckedDirectories = [];
  for (const part of ['', ...absolute.slice(current.length).split(sep).filter(Boolean)]) {
    current = join(current, part);
    let info: BigIntStats;
    try {
      info = await identify(current);
    } catch (error) {
      if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await recheckDirectories(checked);
      await mkdir(current, { mode: 0o700 }).catch((race: NodeJS.ErrnoException) => {
        if (race.code !== 'EEXIST') throw race;
      });
      info = await identify(current);
    }
    if (!info.isDirectory()) throw new Error('unsafe-directory');
    checked.push({ path: current, info });
  }
  await recheckDirectories(checked);
  return checked;
}

interface OpenedFile { path: string; expected: BigIntStats; opened: BigIntStats }

export async function recheckDirectories(checked: CheckedDirectories, file?: OpenedFile, ancestor: CheckedDirectories = []): Promise<void> {
  const api = requireAssets();
  const invalid = /[\0\uD800-\uDFFF]/u;
  if (invalid.test(file?.path ?? '')) throw new Error('changed-file');
  const directories = checked.concat(ancestor);
  if (directories.some(item => invalid.test(item.path))) throw new Error('changed-directory');
  if (!directories.length && !file) return;
  const ids: number[] = [];
  const append = ({ dev, ino }: BigIntStats): void => {
    ids.push(Number(BigInt.asUintN(32, dev >> 32n)), Number(BigInt.asUintN(32, dev)),
      Number(BigInt.asUintN(32, ino >> 32n)), Number(BigInt.asUintN(32, ino)));
  };
  const paths = directories.map(({ path, info }) => { append(info); return path; });
  if (file) { append(file.expected); append(file.opened); }
  const result = await api.pathRecheck(paths, ids, checked.length, file?.path ?? '', file?.opened.isFile() ?? false);
  if (result === 3) throw new Error('changed-file');
  if (result !== 0) throw new Error('changed-directory');
}

export async function openPackageFile(path: string, ancestor?: CheckedDirectories): Promise<{ handle: FileHandle; size: number }> {
  const parents = await checkDirectories(dirname(path));
  const expected = await identify(path);
  if (!expected.isFile()) throw new Error('unsafe-file');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    // Reuse a common ancestor lookup only when both file identifiers match.
    await recheckDirectories(parents, { path, expected, opened }, ancestor);
    return { handle, size: Number(opened.size) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function copyPackageFile(source: FileHandle, destination: string): Promise<void> {
  const parents = await checkDirectories(dirname(destination), true);
  const out = await open(destination, 'wx', 0o600);
  try {
    await recheckDirectories(parents);
    // Plain chunk reads/writes: a stream made from a FileHandle with autoClose:false keeps a reference that makes handle.close() wait forever.
    const chunk = Buffer.allocUnsafe(COPY_CHUNK);
    for (let position = 0; ;) {
      const { bytesRead } = await source.read(chunk, 0, COPY_CHUNK, position);
      if (bytesRead === 0) break;
      for (let written = 0; written < bytesRead;) written += (await out.write(chunk, written, bytesRead - written)).bytesWritten;
      position += bytesRead;
    }
  } finally {
    await out.close();
  }
}

export async function removePackageDirectory(checked: CheckedDirectories): Promise<void> {
  try {
    await recheckDirectories(checked);
    await rm(checked[checked.length - 1].path, { recursive: true, force: true });
  } catch { /* The directory may already be gone or have changed identity. */ }
}
