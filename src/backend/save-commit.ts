// Centralize file commits to destinations selected in the save dialog.
// Node only, without Electron imports. Backend files.ts and desktop file-output, main capture, remote-guest and guest-mode share this logic and pass only required values.
// Fully write and sync a same-directory temp file first. For create, only add a name (link-new.ts). For replace, rename only over a regular file whose identity
// still matches selection immediately before commit. A race remains between final lstat and rename because conditional atomic replacement is unavailable.
// Conflict detection offers no absolute guarantee. Inherit only mode & 0o777, excluding ACLs, ownership and extended attributes.
import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';
import type { SaveExpected, SaveTarget } from '../shared/save-target';
import { linkNew } from './link-new';
import { isPlainPath } from './path-compare';

/** Classify errors by machine-readable code independently of message text. */
export const SAVE_CONFLICT = 'save-conflict';
export const SAVE_TARGET_CHANGED = 'save-target-changed';
export const SAVE_NOT_FILE = 'save-not-file';
export const SAVE_BUSY = 'save-busy';
export const SAVE_UNCONFIRMED = 'save-unconfirmed';
export const SAVE_SAME_SOURCE = 'save-same-source';
export const SAVE_VERIFY_FAILED = 'save-verify-failed';
/** Rejected before writing (missing conversation, lock, destination reselection, missing save folder, etc.). */
export const SAVE_REFUSED = 'save-refused';
/** Known outcomes include rejection before writing or failed verification after commit. Show directly without wrapping as uncertain completion. */
export const SAVE_SETTLED_CODES: ReadonlySet<string> = new Set([SAVE_CONFLICT, SAVE_TARGET_CHANGED, SAVE_NOT_FILE, SAVE_BUSY, SAVE_UNCONFIRMED, SAVE_SAME_SOURCE, SAVE_VERIFY_FAILED, SAVE_REFUSED]);

/** Classify target resolution and source opening failures as pre-write rejections. Preserve reasons and put unkeyed or raw OS messages in sourceFailed. Never use after temp file creation. */
export function refusedBeforeWrite(error: unknown): never {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && SAVE_SETTLED_CODES.has(code)) throw error;
  if (error instanceof WireError) throw new WireError(error.i18n, error.message, SAVE_REFUSED);
  throw new WireError(wire('wireWork.save.sourceFailed', { detail: error instanceof Error ? error.message : String(error) }), undefined, SAVE_REFUSED);
}

const conflict = () => new WireError(wire('wireWork.save.conflict'), undefined, SAVE_CONFLICT);
const changed = () => new WireError(wire('wireWork.save.changed'), undefined, SAVE_TARGET_CHANGED);
const notFile = () => new WireError(wire('wireWork.save.notFile'), undefined, SAVE_NOT_FILE);
const busy = () => new WireError(wire('wireWork.save.busy'), undefined, SAVE_BUSY);
const verifyFailed = () => new WireError(wire('wireWork.save.verifyFailed'), undefined, SAVE_VERIFY_FAILED);
// Keep nested WireError Korean text out of detail to preserve UI localization. Include only raw OS errors verbatim.
const unconfirmed = (path: string, error: unknown) => new WireError(wire('wireWork.save.unconfirmed', { path, detail: error instanceof WireError ? '' : error instanceof Error ? error.message : String(error) }), undefined, SAVE_UNCONFIRMED);

/** Map permission or in-use errors (EPERM, EACCES, EBUSY) to busy. Preserve others. */
function mapped(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' ? busy() : error;
}

export function sameFile(a: BigIntStats, b: BigIntStats): boolean { return a.dev === b.dev && a.ino === b.ino; }

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { await handle.sync(); } finally { await handle.close(); }
}

const DECIMAL = /^\d{1,40}$/;
const EXPECTED_KEYS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;

/** Parse the requested save mode. Default to create when absent and reject malformed values. */
export function parseSaveTarget(value: unknown): SaveTarget {
  if (value === undefined || value === null) return { mode: 'create' };
  const item = value as { mode?: unknown; expected?: Record<string, unknown> | null };
  if (item.mode === 'create') return { mode: 'create' };
  const given = item.expected;
  if (item.mode === 'replace' && given && typeof given === 'object' && EXPECTED_KEYS.every(key => typeof given[key] === 'string' && DECIMAL.test(given[key] as string))) {
    return { mode: 'replace', expected: { dev: given.dev as string, ino: given.ino as string, size: given.size as string, mtimeNs: given.mtimeNs as string, ctimeNs: given.ctimeNs as string } };
  }
  throw changed();
}

/** File identity at selection with bigint lstat values as decimal strings. */
export function expectedOf(info: BigIntStats): SaveExpected {
  return { dev: String(info.dev), ino: String(info.ino), size: String(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs) };
}

const matches = (info: BigIntStats, expected: SaveExpected): boolean => EXPECTED_KEYS.every(key => String(info[key]) === expected[key]);

/** Reject replacing the open source itself, including hard links and case aliases, by comparing source dev and ino. */
export function assertNotSource(target: SaveTarget, source: BigIntStats): void {
  if (target.mode === 'replace' && target.expected.dev === String(source.dev) && target.expected.ino === String(source.ino)) {
    throw new WireError(wire('wireWork.save.sameSource'), undefined, SAVE_SAME_SOURCE);
  }
}

async function checkedFolder(path: string): Promise<BigIntStats> {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || !await isPlainPath(path)) throw verifyFailed();
  return info;
}

/** Immediately before replacement verify a writable regular file without links and unchanged identity since selection. */
async function verifyReplace(destination: string, expected: SaveExpected): Promise<BigIntStats> {
  const current = await lstat(destination, { bigint: true }).catch((error: NodeJS.ErrnoException) => { throw error.code === 'ENOENT' ? changed() : mapped(error); });
  if (current.isSymbolicLink() || !current.isFile()) throw notFile();
  if (!matches(current, expected)) throw changed();
  // Windows access(W_OK) ignores ACLs. Open for writing without altering contents to check read-only attributes, ACLs and locks together.
  const probe = await open(destination, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => { throw busy(); });
  await probe.close();
  return current;
}

/** Temp file created here. Set renamed immediately after successful rename and never remove the temp path afterward. */
export interface PendingSave {
  readonly temporary: string;
  readonly destination: string;
  readonly handle: FileHandle;
  /** FAT and exFAT renumber a file once it holds data, so this is read again from handle after writing. */
  identity: BigIntStats;
  readonly parent: BigIntStats;
  closed: boolean;
  renamed: boolean;
}

/** Create a same-directory temp file with O_EXCL|O_NOFOLLOW. Reject existing create targets or changed replace targets before creating it. */
export async function openPending(destination: string, target: SaveTarget, mode = 0o600): Promise<PendingSave> {
  const folder = dirname(destination);
  // Reject before writing if the selected folder is missing and prompt for another location.
  const parent = await checkedFolder(folder).catch((error: NodeJS.ErrnoException) => { throw error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? new WireError(wire('wireWork.save.folderMissing'), undefined, SAVE_REFUSED) : error; });
  if (target.mode === 'create') {
    const existing = await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; });
    if (existing) throw conflict();
  } else await verifyReplace(destination, target.expected);
  const temporary = join(folder, `.lair-export-${randomUUID()}.pending`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode).catch(error => { throw mapped(error); });
  try {
    const identity = await handle.stat({ bigint: true });
    if (!identity.isFile()) throw verifyFailed();
    return { temporary, destination, handle, identity, parent, closed: false, renamed: false };
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Commit the completed temp file of size size to its destination. Throw on failure and leave cleanup to abandonPending.
 * If post-commit verification or directory sync fails, report SAVE_UNCONFIRMED without deleting or retrying.
 */
export async function commitPending(pending: PendingSave, size: number, target: SaveTarget): Promise<void> {
  const { temporary, destination, handle } = pending;
  const folder = dirname(destination);
  await handle.sync();
  let written = await handle.stat({ bigint: true });
  if (!written.isFile() || written.size !== BigInt(size)) throw verifyFailed();
  pending.identity = written;
  if (target.mode === 'replace') {
    const current = await verifyReplace(destination, target.expected);
    await handle.chmod(Number(current.mode) & 0o777);
    written = await handle.stat({ bigint: true });
  }
  // FAT and exFAT renumber an empty file when it is renamed, so an empty replacement keeps its handle until after that.
  if (size || target.mode === 'create') { await handle.close(); pending.closed = true; }
  const left = await lstat(temporary, { bigint: true });
  // Skip timestamps after close because NTFS may update mtime when closing a write handle. Check only identity, size, regular path and parent directory. Same-size edits after close remain undetectable.
  if (!left.isFile() || left.isSymbolicLink() || !sameFile(left, written) || left.size !== written.size
    || !await isPlainPath(temporary) || !sameFile(await checkedFolder(folder), pending.parent)) throw verifyFailed();
  let copied = false;
  if (target.mode === 'create') {
    // Add only a new name within the same directory. Never substitute an overwriting rename.
    try { copied = await linkNew(temporary, destination); }
    catch (error) { throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? conflict() : mapped(error); }
  } else {
    await verifyReplace(destination, target.expected);
    try { await rename(temporary, destination); }
    catch (error) { throw mapped(error); }
    pending.renamed = true;
  }
  try {
    if (!pending.closed) {
      written = await handle.stat({ bigint: true });
      await handle.close();
      pending.closed = true;
    }
    // A copy is a new file that nothing has flushed yet.
    if (copied) {
      const made = await open(destination, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
      try { await made.sync(); } finally { await made.close(); }
    }
    const saved = await lstat(destination, { bigint: true });
    if (!saved.isFile() || saved.isSymbolicLink() || (!copied && !sameFile(saved, written)) || saved.size !== BigInt(size)) throw verifyFailed();
    if (target.mode === 'create') await unlink(temporary);
    await syncDirectory(folder);
  } catch (error) { throw unconfirmed(destination, error); }
}

/** Idempotently close and remove only our own matching temp file. Never remove after rename. */
export async function abandonPending(pending: PendingSave): Promise<void> {
  let mine = pending.identity;
  if (!pending.closed) {
    pending.closed = true;
    mine = await pending.handle.stat({ bigint: true }).catch(() => mine);
    await pending.handle.close().catch(() => undefined);
  }
  if (pending.renamed) return;
  const left = await lstat(pending.temporary, { bigint: true }).catch(() => undefined);
  if (left?.isFile() && sameFile(left, mine)) await unlink(pending.temporary).catch(() => undefined);
}

/** Write bytes to a temp file and commit. Remove only the temp file on failure. */
export async function saveBytes(destination: string, bytes: Uint8Array, target: SaveTarget, mode = 0o600): Promise<void> {
  const pending = await openPending(destination, target, mode);
  try {
    await pending.handle.writeFile(bytes);
    await commitPending(pending, bytes.byteLength, target);
  } finally { await abandonPending(pending); }
}
