// Files of the trash and the archive: packs and the attachments of packed conversations. Never follows links, never leaves the data folder
// and the root of the pack.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { folders, packsFolder, regular, type PackRoot } from './pack-root';
import { checkpoints, writeIoError, type PackedFile, type TrashFileReply } from './checkpoint-native';

/** An attachment of a packed conversation. `path` is `<attachment id>/<name>`. */
export type { PackedFile };

const SHA = /^[0-9a-f]{64}$/;
const PACK = /^([0-9a-f-]{36})\.(\d+)\.pack$/i;

/** Lies in `packs` after a backup was restored, until the trash has moved its deletion times. */
export const RESTORED_MARK = '.restored';

export const chatPacks = (root: PackRoot): string => join(root.path, 'chats');
const storedFile = (root: PackRoot, sha: string): string => join(root.path, 'files', sha.slice(0, 2), sha);
const originals = (directory: string, id: string): string => join(directory, 'attachments', id);

export async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  for await (const chunk of file.createReadStream()) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function syncFile(path: string): Promise<void> {
  const file = await open(path, 'r+');
  try { await file.sync(); } finally { await file.close(); }
}

function checked(reply: TrashFileReply, signal?: AbortSignal): TrashFileReply {
  const { code, why, dest } = reply;
  if (!code) return reply;
  if (code === -1) signal?.throwIfAborted();
  if (code === -2) throw new Error(`${why.call}: ${why.at}`);
  const error = writeIoError(code, why.call, why.at);
  if (dest) Object.assign(error, { dest, message: `${error.message} -> '${dest}'` });
  throw error;
}

export async function preparePacks(root: PackRoot): Promise<string> { return folders(root.base, ...root.parts, 'chats'); }

/** Copy every attachment into the shared store of this root and return the list. Links and unexpected entries stay where they are. */
export async function packAttachments(directory: string, root: PackRoot, id: string, signal: AbortSignal): Promise<PackedFile[]> {
  return checked(await checkpoints().trashPack(signal, directory, root, id), signal).files;
}

/** The original of a packed attachment, when it is still there with the same content. */
export async function originalOf(directory: string, id: string, file: PackedFile): Promise<string | undefined> {
  return checked(await checkpoints().trashOriginal(directory, id, file)).original || undefined;
}

/** Delete originals whose content equals a stored copy that was just read back. Anything else stays. */
export async function removeOriginals(directory: string, id: string, files: readonly PackedFile[]): Promise<void> {
  checked(await checkpoints().trashRemoveOriginals(directory, id, files));
}

/** Put the attachments back. An original that is already there with the same content is left alone. */
export async function restoreAttachments(directory: string, root: PackRoot, id: string, files: readonly PackedFile[]): Promise<void> {
  checked(await checkpoints().trashRestore(directory, root, id, files));
}

/** Replace a damaged file with a good copy that was found elsewhere. */
export async function repair(root: PackRoot, location: string, source: string, sha: string): Promise<void> {
  checked(await checkpoints().trashRepair(root, location, source, sha));
}

export async function wasRestored(directory: string): Promise<boolean> { return !!await regular(join(packsFolder(directory), RESTORED_MARK)); }
export async function clearRestored(directory: string): Promise<void> { await rm(join(packsFolder(directory), RESTORED_MARK), { force: true }); }

export const fileLocation = (sha: string): string => `files/${sha.slice(0, 2)}/${sha}`;

export async function removeStored(root: PackRoot, shas: Iterable<string>): Promise<void> {
  for (const sha of shas) if (SHA.test(sha)) await rm(storedFile(root, sha), { force: true });
}

/** Delete every attachment of a conversation that is gone for good. */
export async function removeAttachments(directory: string, id: string): Promise<void> {
  if ((await lstat(originals(directory, id)).catch(() => undefined))?.isDirectory()) await rm(originals(directory, id), { recursive: true, force: true });
}

/**
 * Delete leftovers of interrupted work. `keepPack` decides about each pack, `usedFile` about each stored attachment.
 * Unknown names stay.
 */
export async function sweepPacks(root: PackRoot, keepPack: (id: string, name: string) => boolean, usedFile: (sha: string) => boolean): Promise<void> {
  const entries = async (path: string) => {
    if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return [];
    return readdir(path, { withFileTypes: true });
  };
  const chats = chatPacks(root);
  for (const entry of await entries(chats)) {
    if (!entry.isFile()) continue;
    const id = PACK.exec(entry.name)?.[1];
    if (/\.part(-journal|-wal|-shm)?$/.test(entry.name) || (id && !keepPack(id.toLowerCase(), entry.name))) await rm(join(chats, entry.name), { force: true });
  }
  const files = join(root.path, 'files');
  for (const folder of await entries(files)) {
    if (!folder.isDirectory()) continue;
    for (const entry of await entries(join(files, folder.name))) {
      if (entry.isFile() && (entry.name.endsWith('.part') || (SHA.test(entry.name) && !usedFile(entry.name)))) await rm(join(files, folder.name, entry.name), { force: true });
    }
  }
}
