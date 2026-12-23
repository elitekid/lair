// Detect Git branch and repository from small files in .git without running git.
// Only check .git directly under the folder. Omit fields on failure at any stage without throwing.
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { WorkScanRepo } from '../../shared/requests/migrate';

/** Size limit for small file reads. */
const SMALL_FILE_MAX = 4096;
/** Minimum hex length for a commit ID (detached HEAD). */
const COMMIT_MIN = 40;
const COMMIT_SHORT = 7;

export interface GitInfo { branch?: string; repo?: WorkScanRepo }

/** Return the first line only for regular files up to 4 KB, otherwise undefined. */
async function firstLine(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > SMALL_FILE_MAX) return undefined;
    return (await readFile(path, 'utf8')).split(/\r?\n/, 1)[0].trim();
  } catch { return undefined; }
}

/** For a .git file, follow gitdir: <path>, resolving relative paths against folder. */
async function linkedGitDir(folder: string, dotGit: string): Promise<string | undefined> {
  const line = await firstLine(dotGit);
  const match = line === undefined ? null : /^gitdir:\s*(.+)$/.exec(line);
  return match ? resolve(folder, match[1].trim()) : undefined;
}

/** Branch name or first 7 characters of a detached HEAD from gitdir/HEAD. */
async function branchOf(gitdir: string): Promise<string | undefined> {
  const head = await firstLine(join(gitdir, 'HEAD'));
  if (!head) return undefined;
  if (head.startsWith('ref:')) {
    const ref = head.slice('ref:'.length).trim();
    const name = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    return name || undefined;
  }
  return head.length >= COMMIT_MIN && /^[0-9a-f]+$/i.test(head) ? head.slice(0, COMMIT_SHORT) : undefined;
}

/** Repository grouping key, root and name from the shared Git directory common. On win32 lowercase only the key to group C:\Repo with c:/repo. */
function repoOf(common: string): WorkScanRepo {
  const path = resolve(common);
  const root = basename(path) === '.git' ? dirname(path) : path;
  return { key: process.platform === 'win32' ? path.toLowerCase() : path, root, name: basename(root).replace(/\.git$/, '') };
}

/** Inspect the immediate .git for branch and repository. Group worktrees by their shared directory. */
export async function readGitInfo(folder: string): Promise<GitInfo> {
  try {
    const dotGit = join(folder, '.git');
    const info = await lstat(dotGit).catch(() => undefined);
    if (!info) return {};
    let gitdir: string;
    let common: string;
    if (info.isDirectory()) {
      gitdir = dotGit;
      common = dotGit;
    } else if (info.isFile()) {
      const linked = await linkedGitDir(folder, dotGit);
      if (!linked) return {};
      gitdir = linked;
      const commondir = await firstLine(join(gitdir, 'commondir'));
      common = commondir ? resolve(gitdir, commondir) : gitdir;
    } else return {};
    const branch = await branchOf(gitdir);
    return { ...(branch ? { branch } : {}), repo: repoOf(common) };
  } catch { return {}; }
}
