import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import type { DelegationWrite } from '../../shared/contracts';
import { gitRunBytes } from '../git-changes';

/** Read baseline snapshot paths once per submission and share them between starting directory and path checks. */
export type BaseTreeLister = (signal: AbortSignal, deadline?: number) => Promise<Map<string, unknown>>;
/** Maximum instruction path fragments to check on disk regardless of instruction length. */
const TASK_PATH_MAX = 40;
/** Maximum paths listed in refusal text. */
const REPORT_MAX = 5;
/** Unquoted paths contain Unicode letters or digits and at least one slash after the start, whitespace or an opening bracket. */
const BARE_PATH = /(?:^|[\s(\[<])((?:\.{1,2}[\\/])?[\p{L}\p{N}\p{M}_@.+-]+(?:[\\/][\p{L}\p{N}\p{M}_@.+-]*)+)/gu;
/** Match paired backticks or matching single or double quotes. For single quotes, exclude adjacent letters or digits outside the pair to avoid matching contractions. */
const QUOTED = /`([^`\n]+)`|"([^"\n]+)"|(?<![\p{L}\p{N}])'([^'\n]+)'(?![\p{L}\p{N}])/gu;

/** Actual disk spelling of root-relative paths differing in case or normalization. Case-sensitive volumes require exact matches. */
async function diskSpelling(root: string, rel: string): Promise<string> {
  const parts: string[] = [];
  let dir = root;
  for (const part of rel.split('/')) {
    const names = await readdir(dir).catch(() => undefined);
    const key = part.normalize('NFC').toLowerCase();
    const name = names?.includes(part) ? part : names?.find(entry => entry.normalize('NFC').toLowerCase() === key);
    if (!name) return rel;
    parts.push(name);
    dir = join(dir, name);
  }
  return parts.join('/');
}

/**
 * Find relative paths in write instructions that exist in the original folder but are hidden, Git-ignored or excluded from the worker snapshot.
 * Workers see only their copy and could finish empty-handed. Resolve against the worker's starting directory first, then the root.
 * Skip absolute, outside-root and absent paths because they may be readable or intended for creation. Return an empty list on read failure.
 * Check only slash-containing Unicode alphanumeric fragments on disk. Read baseline ls-tree once only if such a path exists.
 */
export async function unreachableTaskPaths(listTree: BaseTreeLister, write: Pick<DelegationWrite, 'root' | 'git' | 'scopeRel' | 'startRel'>,
  task: string, signal: AbortSignal, deadline?: number): Promise<string[]> {
  signal.throwIfAborted();
  const startParts = [write.scopeRel, write.startRel].flatMap(part => part ? part.split('/') : []);
  /** Track candidates occurring independently of quoted path prefixes. Ignore prefix-only hits that might belong to new filenames containing spaces. */
  const tokens = new Map<string, boolean>();
  const add = (raw: string, front: boolean): void => {
    // Normalize Windows backslashes to slashes. Skip drive and UNC absolute paths.
    const token = raw.trim().replace(/[.,;:)\]>]+$/, '').replace(/\\/g, '/');
    if (!token.includes('/') || isAbsolute(token) || win32.isAbsolute(raw.trim())) return;
    if (tokens.has(token)) { if (!front) tokens.set(token, true); return; }
    if (tokens.size < TASK_PATH_MAX) tokens.set(token, !front);
  };
  // Consider entire quoted paths including spaces first to avoid missing paths or rejecting partial matches. Count duplicates once.
  const quoted = new Set<string>();
  const outside = task.replace(QUOTED, (_all: string, tick?: string, double?: string, single?: string) => {
    const inner = (tick ?? double ?? single ?? '').trim();
    if (/[\\/]/.test(inner)) quoted.add(inner.replace(/\\/g, '/'));
    return ' ';
  });
  for (const match of outside.matchAll(BARE_PATH)) add(match[1], false);
  if (!tokens.size && !quoted.size) return [];
  const present: Array<{ token: string; rel: string }> = [];
  const starts = [join(write.root, ...startParts), write.root];
  /** Resolve from the starting directory then root. Return existing root-relative paths within the root only. */
  const locate = async (token: string): Promise<string | undefined> => {
    for (const from of starts) {
      const abs = join(from, token);
      const rel = relative(write.root, abs);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      if (await lstat(abs).then(() => true, () => false)) return rel.split(sep).join('/').replace(/\/$/, '');
    }
    return undefined;
  };
  try {
    for (const whole of [...quoted].slice(0, TASK_PATH_MAX)) {
      const found = isAbsolute(whole) || win32.isAbsolute(whole) ? undefined : await locate(whole);
      if (found) { present.push({ token: whole, rel: found }); continue; }
      // Keep punctuation on single tokens because the whole token may name a new file.
      if (!/\s/.test(whole)) continue;
      // For absent paths containing spaces, search inside quoted sentences. A leading fragment followed by whitespace may be a path prefix.
      for (const match of whole.matchAll(BARE_PATH)) add(match[1], match.index === 0 && whole.startsWith(`${match[1]} `));
    }
    for (const [token, independent] of tokens) {
      if (!independent) continue;
      const found = await locate(token);
      if (found) present.push({ token, rel: found });
    }
    signal.throwIfAborted();
    if (!present.length) return [];
    const files = new Set((await listTree(signal, deadline)).keys());
    const folders = new Set<string>();
    for (const path of files) for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) folders.add(path.slice(0, at));
    // Skip .git because the worktree creates its own metadata.
    const inCopy = (rel: string): boolean => files.has(rel) || folders.has(rel) || rel === '.git' || rel.startsWith('.git/');
    let missing: Array<{ token: string; rel: string }> = [];
    for (const item of present) {
      if (inCopy(item.rel)) continue;
      // On case-insensitive volumes, recheck using the actual disk spelling.
      const rel = await diskSpelling(write.root, item.rel);
      if (rel === item.rel || !inCopy(rel)) missing.push({ token: item.token, rel });
    }
    // Git worktrees include HEAD-tracked files even if omitted from snapshots for size or other reasons. Check remaining paths with one ls-tree.
    if (missing.length && write.git) {
      const listed = await gitRunBytes(write.root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...missing.map(item => item.rel)], { timeoutMs: deadline === undefined ? 8000 : Math.max(1000, Math.min(8000, deadline - Date.now())), limit: 1024 * 1024, signal });
      if (listed.timedOut || listed.overflow || listed.code !== 0) return [];
      const tracked = new Set<string>();
      for (const path of listed.stdout.toString('utf8').split('\0')) {
        if (!path) continue;
        tracked.add(path);
        for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) tracked.add(path.slice(0, at));
      }
      missing = missing.filter(({ rel }) => !tracked.has(rel));
    }
    return [...new Set(missing.map(item => item.token))].slice(0, REPORT_MAX);
  } catch (error) {
    if (signal.aborted) throw error;
    return [];
  }
}
