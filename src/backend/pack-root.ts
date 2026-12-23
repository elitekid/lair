// Folders that hold packs: `packs` in the data folder, or a folder the user chose for archived conversations.
// A chosen folder counts as present only with our marker file inside, so an empty mount point is "missing". It is never created again by itself.
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { wire, WireError } from '../shared/i18n/wire';
import { withinPath } from './path-compare';
import { syncDirectory } from './save-commit';

/** `base` exists already. Only `parts` and what lies below may be created. */
export interface PackRoot { readonly path: string; readonly base: string; readonly parts: readonly string[] }

const FOLDER = 'Lair Archive';
const MARKER = '.lair-archive';
/** Random part of the id of this data folder. Backups skip names with a dot, so a restored copy gets its own. */
const INSTALL = '.archive-id';

export const packsFolder = (directory: string): string => join(directory, 'packs');
export const packRoot = (directory: string, root?: string | null): PackRoot => root
  ? { path: root, base: root, parts: [] } : { path: packsFolder(directory), base: directory, parts: ['packs'] };

/** The regular file at this path, or undefined when it is missing. A link or another kind of entry throws. */
export async function regular(path: string) {
  const info = await lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
  if (info && !info.isFile()) throw new Error(`not a regular file: ${path}`);
  return info;
}

/** Create the folders below an existing one and refuse a link in their place. */
export async function folders(base: string, ...parts: string[]): Promise<string> {
  let path = base;
  for (const part of parts) {
    const parent = path;
    path = join(path, part);
    const made = await mkdir(path, { mode: 0o700 }).then(() => true, error => { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; });
    if (!(await lstat(path)).isDirectory()) throw new Error(`not a folder: ${path}`);
    if (made) await syncDirectory(parent);
  }
  return path;
}

/** Whether a chosen folder can be reached now. */
export function rootAvailable(root: string): boolean {
  try { return lstatSync(root).isDirectory() && lstatSync(join(root, MARKER)).isFile(); }
  catch { return false; }
}

/** The same without holding up the app: a sleeping disk can take seconds to answer. */
export async function rootAnswers(root: string): Promise<boolean> {
  try { return (await lstat(root)).isDirectory() && (await lstat(join(root, MARKER))).isFile(); }
  catch { return false; }
}

async function writeNew(path: string, text: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
}

/** Stable for this data folder. Another data folder, or a copy of this one at another place or on another computer, has a different one. */
async function installId(directory: string, create: boolean): Promise<string | undefined> {
  const path = join(packsFolder(directory), INSTALL);
  let seed = await regular(path) ? (await readFile(path, 'utf8')).trim() : '';
  if (!seed) {
    if (!create) return undefined;
    await folders(directory, 'packs');
    seed = randomUUID();
    await writeNew(path, `${seed}\n`);
    await syncDirectory(packsFolder(directory));
  }
  return createHash('sha256').update(`${seed}\n${await realpath(directory)}`).digest('hex').slice(0, 32);
}

/** Whether files in this root belong to this data folder. Packs of another one are read, never deleted. */
export async function ownsRoot(directory: string, root: PackRoot): Promise<boolean> {
  if (root.base === directory) return true;
  const id = await installId(directory, false).catch(() => undefined);
  const marked = await regular(join(root.path, MARKER)).then(info => info && readFile(join(root.path, MARKER), 'utf8')).catch(() => undefined);
  return id !== undefined && marked?.trim() === id;
}

const refused = (key: 'missing' | 'readOnly' | 'inside' | 'link', folder: string): WireError => {
  switch (key) {
    case 'missing': return new WireError(wire('wireWork.archive.rootMissing', { folder }), undefined, 'archive-root-missing');
    case 'readOnly': return new WireError(wire('wireWork.archive.rootReadOnly', { folder }), undefined, 'archive-root-read-only');
    case 'inside': return new WireError(wire('wireWork.archive.rootInside', { folder }), undefined, 'archive-root-inside');
    case 'link': return new WireError(wire('wireWork.archive.rootLink', { folder }), undefined, 'archive-root-link');
  }
};

/** Where our folder inside a chosen one belongs. Creates nothing. Undefined when this data folder never opened one. */
export async function chosenRoot(directory: string, folder: string): Promise<string | undefined> {
  const id = await installId(directory, false);
  return id === undefined ? undefined : join(folder, FOLDER, id);
}

/** Create or find our folder inside the one the user chose. Call only when the user chooses it. */
export async function openRoot(directory: string, folder: string): Promise<string> {
  if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0')) throw refused('missing', String(folder));
  if (!(await stat(folder).catch(() => undefined))?.isDirectory()) throw refused('missing', folder);
  if (withinPath(await realpath(directory), await realpath(folder))) throw refused('inside', folder);
  const id = (await installId(directory, true))!;
  for (const path of [join(folder, FOLDER), join(folder, FOLDER, id), join(folder, FOLDER, id, MARKER)]) {
    if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) throw refused('link', path);
  }
  try {
    await access(folder, constants.W_OK);
    const root = await folders(folder, FOLDER, id);
    const marker = join(root, MARKER);
    if (!await regular(marker) || (await readFile(marker, 'utf8')).trim() !== id) {
      await writeNew(marker, `${id}\n`);
      await syncDirectory(root);
    }
    return root;
  } catch (error) { throw Object.assign(refused('readOnly', folder), { cause: error }); }
}
