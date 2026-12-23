// Files of the trash: packs and the attachments of packed conversations. Never follows links, never leaves the data folder.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { syncDirectory } from './save-commit';

/** An attachment of a packed conversation. `path` is `<attachment id>/<name>`. */
export interface PackedFile { path: string; sha256: string; bytes: number }

const SHA = /^[0-9a-f]{64}$/;
const PACK = /^([0-9a-f-]{36})\.(\d+)\.pack$/i;

/** Lies in `packs` after a backup was restored, until the trash has moved its deletion times. */
export const RESTORED_MARK = '.restored';

export const packsFolder = (directory: string): string => join(directory, 'packs');
export const chatPacks = (directory: string): string => join(directory, 'packs', 'chats');
const storedFile = (directory: string, sha: string): string => join(directory, 'packs', 'files', sha.slice(0, 2), sha);
const originals = (directory: string, id: string): string => join(directory, 'attachments', id);

export async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  for await (const chunk of file.createReadStream()) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** The regular file at this path, or undefined when it is missing. A link or another kind of entry throws. */
async function regular(path: string) {
  const info = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
  if (info && !info.isFile()) throw new Error(`not a regular file: ${path}`);
  return info;
}

/** Create the folders below the data folder and refuse a link in their place. */
async function folders(directory: string, ...parts: string[]): Promise<string> {
  let path = directory;
  for (const part of parts) {
    const parent = path;
    path = join(path, part);
    const made = await mkdir(path, { mode: 0o700 }).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; });
    if (!(await lstat(path)).isDirectory()) throw new Error(`not a folder: ${path}`);
    if (made) await syncDirectory(parent);
  }
  return path;
}

export async function syncFile(path: string): Promise<void> {
  const file = await open(path, 'r+');
  try { await file.sync(); } finally { await file.close(); }
}

/** Copy through a temporary file and put it in place only when its content was read back as `sha`. */
async function place(source: string, target: string, sha: string): Promise<void> {
  const part = join(dirname(target), `.${randomUUID()}.part`);
  try {
    await copyFile(source, part, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(part, 0o600);
    await syncFile(part);
    if (await hashOf(part) !== sha) throw new Error(`copy differs: ${target}`);
    await rename(part, target);
    await syncDirectory(dirname(target));
  } finally { await rm(part, { force: true }); }
}

function attachmentParts(path: string): [string, string] {
  const parts = path.split('/');
  if (parts.length !== 2 || parts.some(part => !part || part === '.' || part === '..' || (process.platform === 'win32' && /[\\:]/.test(part)))) throw new Error(`invalid attachment path: ${path}`);
  return parts as [string, string];
}

export async function preparePacks(directory: string): Promise<string> { return folders(directory, 'packs', 'chats'); }

/** Copy every attachment into the shared store and return the list. Links and unexpected entries stay where they are. */
export async function packAttachments(directory: string, id: string, signal: AbortSignal): Promise<PackedFile[]> {
  const root = originals(directory, id);
  const info = await lstat(root).catch(() => undefined);
  if (!info?.isDirectory()) return [];
  const files: PackedFile[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const item of await readdir(join(root, entry.name), { withFileTypes: true })) {
      signal.throwIfAborted();
      if (!item.isFile()) continue;
      const source = join(root, entry.name, item.name);
      const sha256 = await hashOf(source);
      const target = storedFile(directory, sha256);
      if (!await regular(target) || await hashOf(target) !== sha256) {
        await folders(directory, 'packs', 'files', sha256.slice(0, 2));
        await place(source, target, sha256);
      }
      files.push({ path: `${entry.name}/${item.name}`, sha256, bytes: (await lstat(target)).size });
    }
  }
  return files;
}

/** The original of a packed attachment, when it is still there with the same content. */
export async function originalOf(directory: string, id: string, file: PackedFile): Promise<string | undefined> {
  const [folder, name] = attachmentParts(file.path);
  if (!(await lstat(join(originals(directory, id), folder)).catch(() => undefined))?.isDirectory()) return undefined;
  const path = join(originals(directory, id), folder, name);
  return await regular(path) && await hashOf(path) === file.sha256 ? path : undefined;
}

/** Delete originals whose content equals a stored copy that was just read back. Anything else stays. */
export async function removeOriginals(directory: string, id: string, files: readonly PackedFile[]): Promise<void> {
  const root = originals(directory, id);
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  for (const file of files) {
    const [folder, name] = attachmentParts(file.path);
    const path = join(root, folder, name);
    if (!(await lstat(join(root, folder)).catch(() => undefined))?.isDirectory()) continue;
    if (!await regular(path) || await hashOf(path) !== file.sha256) continue;
    await unlink(path);
    await rmdir(join(root, folder)).catch(() => undefined); // Only removes empty folders.
  }
  await rmdir(root).catch(() => undefined);
}

/** Put the attachments back. An original that is already there with the same content is left alone. */
export async function restoreAttachments(directory: string, id: string, files: readonly PackedFile[]): Promise<void> {
  for (const file of files) {
    const [folder, name] = attachmentParts(file.path);
    const path = join(originals(directory, id), folder, name);
    if (await regular(path) && await hashOf(path) === file.sha256) continue;
    await folders(directory, 'attachments', id, folder);
    await place(storedFile(directory, file.sha256), path, file.sha256);
  }
}

/** Replace a damaged file with a good copy that was found elsewhere. */
export async function repair(directory: string, location: string, source: string, sha: string): Promise<void> {
  const parts = location.split('/');
  await folders(directory, 'packs', ...parts.slice(0, -1));
  await place(source, join(packsFolder(directory), ...parts), sha);
}

export async function wasRestored(directory: string): Promise<boolean> { return !!await regular(join(packsFolder(directory), RESTORED_MARK)); }
export async function clearRestored(directory: string): Promise<void> { await rm(join(packsFolder(directory), RESTORED_MARK), { force: true }); }

export const fileLocation = (sha: string): string => `files/${sha.slice(0, 2)}/${sha}`;

export async function removeStored(directory: string, shas: Iterable<string>): Promise<void> {
  for (const sha of shas) if (SHA.test(sha)) await rm(storedFile(directory, sha), { force: true });
}

/** Delete every attachment of a conversation that is gone for good. */
export async function removeAttachments(directory: string, id: string): Promise<void> {
  if ((await lstat(originals(directory, id)).catch(() => undefined))?.isDirectory()) await rm(originals(directory, id), { recursive: true, force: true });
}

/**
 * Delete leftovers of interrupted work. `keepPack` decides about each pack, `usedFile` about each stored attachment.
 * Unknown names stay.
 */
export async function sweepPacks(directory: string, keepPack: (id: string, name: string) => boolean, usedFile: (sha: string) => boolean): Promise<void> {
  const entries = async (path: string) => {
    if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return [];
    return readdir(path, { withFileTypes: true });
  };
  const chats = chatPacks(directory);
  for (const entry of await entries(chats)) {
    if (!entry.isFile()) continue;
    const id = PACK.exec(entry.name)?.[1];
    if (/\.part(-journal|-wal|-shm)?$/.test(entry.name) || (id && !keepPack(id.toLowerCase(), entry.name))) await rm(join(chats, entry.name), { force: true });
  }
  const files = join(packsFolder(directory), 'files');
  for (const folder of await entries(files)) {
    if (!folder.isDirectory()) continue;
    for (const entry of await entries(join(files, folder.name))) {
      if (entry.isFile() && (entry.name.endsWith('.part') || (SHA.test(entry.name) && !usedFile(entry.name)))) await rm(join(files, folder.name, entry.name), { force: true });
    }
  }
}
