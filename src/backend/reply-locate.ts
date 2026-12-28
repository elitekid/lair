// Finds the file a written reply path means without blocking the backend.
// Checking a link and clicking it run this same search, so a drawn link opens.
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { FilePreview } from '../shared/contracts';
import { wire, WireError, wireKo } from '../shared/i18n/wire';
import { pathState, samePath, withinPath } from './path-compare';
import { followOutputLink, NETWORK_PATH, type ReplyPathGate } from './reply-paths';
import { sensitivePath, SENSITIVE_MESSAGE } from './sensitive-paths';

const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.cache']);
/** Entries one name search may cover across its folders. A larger tree leaves uniqueness unknown. */
const SEARCH_LIMIT = 20_000;
const SEARCH_DEPTH = 6;
/** Folders taken from the conversation's text in one tier. */
const KNOWN_LIMIT = 150;

interface Tree { names: Map<string, string[]>; size: number }
/** Disk answers shared by the paths of one request. Never kept across requests. */
export interface LocateCache { real: Map<string, Promise<string>>; exists: Map<string, Promise<boolean>>; files: Map<string, Promise<boolean>>; trees: Map<string, Promise<Tree>>; folders: Map<string, string[]> }
export const locateCache = (): LocateCache => ({ real: new Map(), exists: new Map(), files: new Map(), trees: new Map(), folders: new Map() });

function memo<T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  let value = map.get(key);
  if (!value) map.set(key, value = make());
  return value;
}
export const pathExists = (cache: LocateCache, path: string): Promise<boolean> =>
  memo(cache.exists, path, () => stat(path).then(() => true, () => false));
/** A regular file reached without a link or a differently spelled folder. */
const plainFile = (cache: LocateCache, path: string): Promise<boolean> => memo(cache.files, path, async () => {
  try { return (await lstat(path)).isFile() && await pathState(path) === 'ok'; } catch { return false; }
});

/**
 * A reply path under a linked folder, such as one moved to another disk, at its real location, so opening, sensitive location and
 * outside checks all judge what is really there. A file that is itself a link stays as written and is refused when opening.
 */
export async function throughFolderLinks(path: string, dataDir: string): Promise<string> {
  if (NETWORK_PATH.test(path)) return path;
  try {
    // Checking links calls this for many folders. Opening checks the real location again.
    if (await pathState(path) !== 'link' || sensitivePath(path, { dataDir, reuse: true })) return path;
    const real = (await stat(path)).isDirectory() ? await realpath(path) : join(await realpath(dirname(path)), basename(path));
    return NETWORK_PATH.test(real) ? path : real;
  } catch { return path; }
}

async function readTree(root: string): Promise<Tree> {
  const tree: Tree = { names: new Map(), size: 0 };
  if (await pathState(root).catch(() => undefined) !== 'ok') return tree;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > SEARCH_DEPTH || tree.size > SEARCH_LIMIT) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++tree.size > SEARCH_LIMIT) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && entry.name.toLowerCase() !== 'lair outputs') await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const same = tree.names.get(entry.name);
        if (same) same.push(full); else tree.names.set(entry.name, [full]);
      }
    }
  };
  await walk(root, 0);
  return tree;
}

/** The files under some folders whose trailing parts match best. file is null when several match equally or it cannot be told. */
interface NameMatch { file: string | null; score: number }

/** Undefined when nothing matches. Folders too large to search give no file, so nothing farther away is guessed instead. Paths with folders must match at least the file and its folder. */
async function byName(cache: LocateCache, roots: readonly string[], parts: string[]): Promise<NameMatch | undefined> {
  let best: string | undefined;
  let score = 0;
  let tie = false;
  let size = 0;
  for (const root of roots) {
    const tree = await memo(cache.trees, root, () => readTree(root));
    size += tree.size;
    if (size > SEARCH_LIMIT) return { file: null, score: parts.length };
    for (const full of tree.names.get(parts[parts.length - 1]) ?? []) {
      const have = full.split(/[\\/]/);
      let same = 0;
      while (same < parts.length && have[have.length - 1 - same] === parts[parts.length - 1 - same]) same += 1;
      if (same > score) { best = full; score = same; tie = false; }
      else if (same === score && best !== undefined && full !== best) tie = true;
    }
  }
  if (best === undefined || (parts.length > 1 && score < 2)) return undefined;
  return { file: tie ? null : best, score };
}

/** Same rule as trimFolder on the screen: a Korean folder name after a separator stays, only a lone particle there is cut. */
const PARTICLE_TAIL = /(?<=[\x21-\x2e\x30-\x5b\x5d-\x7e])[^\x00-\x7f]+$|(?<=[\\/])(?:에|에서|의|로|으로|는|은|를|을|에는|에도|안에|아래)$/;
/** Folders of the full paths a text mentions, each with up to four parents. The home and drive roots are too wide to count.
 * One level gives only the written paths themselves, including those directly below a root. */
export function mentionedFolders(texts: readonly string[], levels = 5): string[] {
  const folders = new Set<string>();
  const home = homedir();
  const add = (written: string) => {
    let path = written.replace(/[.,:!?]+$/, '').replace(/(?::\d+(?:-\d+)?){1,2}$/, '');
    if (/^~[\\/]/.test(path)) path = join(home, path.slice(2));
    if (NETWORK_PATH.test(path) || path.length > 4096 || path.includes('\0')) return;
    // Prose attaches particles to a path, such as /a/notes에, so the form without them is tried too.
    for (const form of new Set([path, path.replace(PARTICLE_TAIL, '')])) {
      let folder = resolve(form);
      for (let up = 0; up < levels && folders.size < KNOWN_LIMIT; up += 1) {
        const parent = dirname(folder);
        if (parent === folder || (levels > 1 && (dirname(parent) === parent || samePath(folder, home)))) break;
        folders.add(folder);
        folder = parent;
      }
    }
  };
  for (const text of texts) {
    if (folders.size >= KNOWN_LIMIT) break;
    if (!text) continue;
    // Code spans keep folder names with spaces.
    for (const match of text.matchAll(/`((?:~(?=[\\/])|[A-Za-z]:(?=[\\/]))?[\\/][^`\n]{1,400})`/g)) add(match[1]);
    for (const match of text.matchAll(/(?<![^\s(\[{<"'`“‘:=*])(?:~(?=[\\/])|[A-Za-z]:(?=[\\/]))?[\\/](?![\\/])[^\s"'`<>|*?,;()\[\]{}“”‘’]+/g)) add(match[0]);
  }
  return [...folders];
}

export interface LocateSources {
  project: string;
  /** The reply the path is written in. A folder it names is where a bare file name beside it belongs. */
  answer: { key: string; texts(): readonly string[] };
  /** A folder behind a link, at its real location. */
  real(folder: string): Promise<string>;
  /** Texts naming places this conversation worked in, newest work first. Read once per key, and only when the path is found nowhere closer. */
  mentioned: ReadonlyArray<{ key: string; texts(): readonly string[] }>;
}

/** The resolved path, abs unchanged when nothing matches, or null when a bare file name may mean different files. */
export async function locateReplyPath(abs: string, gate: ReplyPathGate, sources: LocateSources, cache: LocateCache): Promise<string | null> {
  let near: string | undefined;
  for (const path of gate.first) if (await pathExists(cache, path)) { near = path; break; }
  if (near !== undefined && !gate.bare) return near;
  const search = gate.search?.();
  if (!search) return near ?? abs;
  const real = (folder: string) => memo(cache.real, folder, () => sources.real(folder));
  const foldersOf = (key: string, texts: () => readonly string[], levels?: number): string[] => {
    let folders = cache.folders.get(key);
    if (!folders) cache.folders.set(key, folders = mentionedFolders(texts(), levels));
    return folders.filter(folder => search.allowed(folder));
  };
  const { rel, relativeSource, allowed, output, list, exact } = search;
  /** The only file among these folders, null when there are several. */
  const only = async (roots: readonly string[]): Promise<string | null | undefined> => {
    let found: string | undefined;
    for (const written of roots) {
      const root = await real(written);
      const listed = resolve(root, rel);
      if (!withinPath(root, listed, false) || !allowed(listed)) continue;
      const file = followOutputLink(listed, folder => output !== undefined && samePath(folder, output));
      if (!await plainFile(cache, file)) continue;
      if (!relativeSource) return file;
      if (found && !samePath(found, file)) return null;
      found = file;
    }
    return found;
  };
  const parts = rel.split(sep).filter(Boolean);
  if (gate.bare) {
    const beside = await only(foldersOf(`answer ${sources.answer.key}`, sources.answer.texts, 1));
    if (beside === null) return null;
    // A name both in the working folder and in a folder the reply names is not guessed.
    if (near !== undefined) return beside === undefined || samePath(join(await real(dirname(near)), basename(near)), beside) ? near : null;
    if (beside !== undefined) return beside;
  }
  const written = await only(exact);
  if (written !== undefined) return written ?? abs;
  if (!parts.length) return abs;
  const inMentioned = async (): Promise<string | null | undefined> => {
    if (!relativeSource) return undefined;
    for (const { key, texts } of sources.mentioned) {
      const found = await only(foldersOf(key, texts));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  // Closest first. The whole written path under the working folder, then exactly under a mentioned folder, then whole under
  // delegation and sub-conversation folders, and only then a match of the last parts. Copies there never make the working folder's files ambiguous.
  const own = await byName(cache, [sources.project], parts);
  if (own?.score === parts.length) return own.file ?? abs;
  // A bare file name is more likely somewhere under these folders than directly in a mentioned one.
  const exactly = parts.length > 1 ? await inMentioned() : undefined;
  if (exactly !== undefined) return exactly ?? abs;
  const others = await byName(cache, list.filter(root => root !== sources.project), parts);
  if (others?.score === parts.length) return others.file ?? abs;
  // More matching parts win. On a tie the working folder does.
  const partial = others && (!own || others.score > own.score) ? others : own;
  if (partial) return partial.file ?? abs;
  return (parts.length > 1 ? undefined : await inMentioned()) ?? abs;
}

/** Names listed in a folder. */
const FOLDER_ENTRIES = 200;

/** A folder a link may show: a real folder reached without a link and not a sensitive place. */
export async function openableFolder(path: string, dataDir: string): Promise<boolean> {
  if (!path || NETWORK_PATH.test(path)) return false;
  try {
    if (!(await lstat(path)).isDirectory() || await pathState(path) !== 'ok') return false;
    return !sensitivePath(path, { dataDir }) && !sensitivePath(await realpath(path), { dataDir });
  } catch { return false; }
}

/** Levels a folder listing may be walked down from the written folder. */
const ENTRY_DEPTH = 32;

/**
 * The file or folder picked by walking down folder listings. Every level must be a folder a link may show,
 * every name must be listed there, and a sensitive place is refused.
 */
export async function folderEntry(folder: string, entries: unknown, dataDir: string): Promise<string> {
  const gone = () => new WireError(wire('wireExtra.files.replyPathEntryMissing'), '폴더 목록에서 연 항목을 열 수 없어.');
  if (!Array.isArray(entries) || entries.length > ENTRY_DEPTH) throw gone();
  let path = folder;
  for (const name of entries) {
    if (typeof name !== 'string' || !await openableFolder(path, dataDir) || !(await readdir(path).catch((): string[] => [])).includes(name)) throw gone();
    path = join(path, name);
  }
  if (sensitivePath(path, { dataDir })) throw new WireError(wire('wireWork.fileNote.sensitiveOpen'), SENSITIVE_MESSAGE);
  return path;
}

/** Folders first, sensitive names left out. total counts every entry read before the cut. */
async function folderNames(folder: string, dataDir: string): Promise<{ names: string[]; total: number; real: string }> {
  const hidden = (target: string) => sensitivePath(target, { dataDir, reuse: true });
  const real = await realpath(folder).catch(() => folder);
  const entries = sensitivePath(folder, { dataDir }) || sensitivePath(real, { dataDir }) ? [] : await readdir(folder, { withFileTypes: true }).catch(() => []);
  // Cut before the location checks, which cost disk work per name.
  const names = entries.map(entry => ({ name: entry.name, shown: entry.isDirectory() ? `${entry.name}/` : entry.name }))
    .sort((a, b) => Number(b.shown.endsWith('/')) - Number(a.shown.endsWith('/')) || a.name.localeCompare(b.name)).slice(0, FOLDER_ENTRIES)
    .filter(entry => !hidden(join(real, entry.name))).map(entry => entry.shown);
  return { names, total: entries.length, real };
}

/** What a link to a folder opens: the names in it. */
export async function folderPreview(path: string, dataDir: string, outside: (folder: string) => boolean): Promise<FilePreview> {
  const { names, total, real } = await folderNames(path, dataDir);
  const notice = total > FOLDER_ENTRIES ? wire('wireWork.preview.replyFolderCut', { shown: FOLDER_ENTRIES, total })
    : total === 0 ? wire('wireWork.preview.replyFolderEmpty') : undefined;
  return { name: basename(path) || path, path, size: 0, kind: 'unsupported', folderEntries: names, folderOpens: true,
    ...(notice ? { notice: wireKo(notice), noticeI18n: notice } : {}), ...(outside(real) ? { outside: true as const } : {}) };
}

/**
 * What a link to a removed file opens: a notice naming the nearest folder that still exists, and the names in it.
 * path stays the removed file, so its tab keeps its identity and reads it again if it returns.
 */
export async function missingFilePreview(path: string, dataDir: string, outside: (folder: string) => boolean): Promise<FilePreview | undefined> {
  if (!path || NETWORK_PATH.test(path)) return undefined;
  let folder = dirname(path);
  while (!(await stat(folder).then(info => info.isDirectory(), () => false))) {
    const up = dirname(folder);
    if (up === folder) return undefined;
    folder = up;
  }
  const { names, real } = await folderNames(folder, dataDir);
  const name = basename(path);
  const notice = wire('wireWork.preview.replyFileGone', { name, folder });
  return { name, path, size: 0, kind: 'unsupported', notice: wireKo(notice), noticeI18n: notice, folderEntries: names, ...(outside(real) ? { outside: true as const } : {}) };
}
