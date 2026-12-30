import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { linkNew } from '../backend/link-new';

/** A package ID must be a single UUID, never a path. */
export function transferPackageId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw Object.assign(new Error('invalid-args'), { code: 'invalid-args' });
  }
  return value;
}

/** Use only the designated location under app data. Reject symlinks even in intermediate directories. */
export async function transferFolder(dataDirectory: string, side: 'in' | 'out'): Promise<string> {
  const root = await realpath(dataDirectory);
  let folder = root;
  for (const part of ['transfer', side]) {
    folder = join(folder, part);
    await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid-args');
  }
  return folder;
}

export async function transferFileSource(dataDirectory: string, packageId: unknown) {
  const id = transferPackageId(packageId);
  const path = join(await transferFolder(dataDirectory, 'out'), id);
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('invalid-args');
  return { path, size: Number(info.size), modified: String(info.mtimeNs), file: `${info.dev}:${info.ino}`, media: 'application/octet-stream' };
}

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Repeated confirmation succeeds only for the same file, or the same bytes where the volume has no hard links. Never overwrite an existing package. */
export async function commitTransferFile(dataDirectory: string, packageId: unknown, source: string, beforeCommit: () => void): Promise<void> {
  const id = transferPackageId(packageId);
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('invalid-args');
  const destination = join(await transferFolder(dataDirectory, 'in'), id);
  beforeCommit();
  try { await linkNew(source, destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = await lstat(destination);
    if (!existing.isFile()) throw error;
    // A copied package is another file than its source, so compare what is in it.
    if ((existing.ino !== info.ino || existing.dev !== info.dev) && (existing.size !== info.size || await digest(destination) !== await digest(source))) throw error;
  }
}
