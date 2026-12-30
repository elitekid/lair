// Shared write tool path validation. The app checks that engine worker writes target ordinary paths
// within the working copy (root). Reject links, junctions, paths under .git and Windows spellings that cannot be verified.
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, parse, relative, sep } from 'node:path';
import { snapshotValidNative } from './checkpoint-native';
import { insideKey, withinKey, withinPath } from './path-compare';

export type WriteCheck = { ok: true; real: string } | { ok: false; reason: string };

const REASON = {
  unknown: '확인할 수 없는 경로야. 작업 폴더 안의 일반 경로를 써 줘.',
  outside: '작업 폴더 밖 경로야. 작업 폴더 안에만 쓸 수 있어.',
  link: '링크를 거치는 경로야. 작업 폴더 안의 일반 파일만 고쳐 줘.',
  git: '.git 아래 경로야. .git 은 고치지 마.',
};
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/**
 * Match .git case-insensitively after ignoring trailing dots and spaces on both macOS and Windows. The proven path judge adds the
 * other spellings that open .git (git~1, characters HFS+ ignores). A backslash left in a part is a plain name character on macOS.
 */
function isGitPart(part: string): boolean {
  return part.replace(/[. ]+$/, '').toLowerCase() === '.git' || !snapshotValidNative(part.replaceAll('\\', '-'));
}

/**
 * Is any of these paths a .git, or under one, below one of the roots? For approvals that name their target before the write.
 * "Below" is judged as the workspace auto-approval judges it, so another Unicode or \\?\ spelling of a root is not outside here.
 */
export function intoGit(roots: string[], paths: string[]): boolean {
  return paths.some(path => roots.some(root => {
    const base = insideKey(root), key = insideKey(path);
    return base !== null && key !== null && withinKey(base, key, false) && key.slice(base.length).split(sep).filter(Boolean).some(isGitPart);
  }));
}

/** Windows spellings the app cannot verify as equivalent paths. */
function windowsUnknown(raw: string): boolean {
  if (/^[\\/]{2}[?.][\\/]/.test(raw)) return true;
  if (/^[a-z]:(?![\\/])/i.test(raw)) return true;
  const rest = raw.replace(/^[a-z]:/i, '');
  if (rest.includes(':')) return true;
  return rest.split(/[\\/]+/).some(part => DEVICE.test(part.replace(/[. ]+$/, '')));
}

/**
 * Resolve target from cwd and check write eligibility inside root (the working copy). Walk original components in order and lstat existing ones.
 * Reject links and junctions. Apply `..` only from real directories because collapsing `lnk/..` lexically first would bypass link checks.
 * On success append remaining names to the resolved existing prefix to get the actual write destination. Refusals are brief Korean messages for the engine.
 */
export async function checkWritePath(root: string, cwd: string, target: string): Promise<WriteCheck> {
  const no = (reason: string): WriteCheck => ({ ok: false, reason });
  if (typeof target !== 'string' || !target || target.includes('\0') || target.startsWith('~') || /[$%]/.test(target)) return no(REASON.unknown);
  if (process.platform === 'win32' && windowsUnknown(target)) return no(REASON.unknown);
  let realRoot: string, realCwd: string;
  try { realRoot = await realpath(root); realCwd = await realpath(cwd); } catch { return no(REASON.unknown); }
  // Walk absolute paths from the filesystem root and relative paths from resolved cwd. Windows accepts both slash and backslash separators.
  // Engines build absolute paths using the supplied working directory, which may include links such as /tmp → /private/tmp on macOS. For absolute paths starting with the literal root or cwd,
  // substitute its resolved prefix and walk only descendants. Links in the user-selected working directory prefix are allowed.
  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  let base: string | undefined;
  let tail = target;
  // Compare prefixes literally. Collapsing `..` first as path.relative does would reintroduce the link traversal bypass.
  const win = process.platform === 'win32';
  const norm = (value: string) => { const text = win ? value.replace(/\//g, '\\').toLowerCase() : value; return text.replace(/[\\/]+$/, ''); };
  for (const [given, real] of [[cwd, realCwd], [root, realRoot]] as const) {
    const head = norm(given);
    const full = win ? target.replace(/\//g, '\\').toLowerCase() : target;
    if (head && (full === head || full.startsWith(head + (win ? '\\' : '/')))) { base = real; tail = target.slice(head.length); break; }
  }
  const start = base ? '' : parse(target).root;
  const names = (start ? target.slice(start.length) : tail).split(sepRe).filter(Boolean);
  let cur = base ?? (start ? start : realCwd);
  const nowInside = () => withinPath(realRoot, cur);
  let missing = false; // Traversing beneath a missing name.
  const rest: string[] = [];
  for (const [index, name] of names.entries()) {
    if (name === '.') continue;
    if (name === '..') {
      // The actual destination of `..` after a missing name is unknown.
      if (missing) return no(REASON.unknown);
      cur = dirname(cur);
    } else {
      if (nowInside() && isGitPart(name)) return no(REASON.git);
      if (missing) { rest.push(name); continue; }
      const next = join(cur, name);
      let info;
      try { info = await lstat(next); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return no(REASON.unknown);
        missing = true; rest.push(name); continue;
      }
      if (info.isSymbolicLink()) return no(REASON.link);
      cur = next;
      // Cannot verify descent through a non-directory. The final component may be a file.
      if (!info.isDirectory() && index !== names.length - 1) return no(REASON.unknown);
    }
    // Treat paths leaving root after entering it or straying from root's ancestors on approach as outside.
    if (!nowInside() && !withinPath(cur, realRoot)) return no(REASON.outside);
  }
  if (missing) cur = join(cur, ...rest);
  if (!withinPath(realRoot, cur)) return no(REASON.outside);
  const below = (process.platform === 'win32' ? relative(realRoot, cur) : cur.slice(realRoot.length)).split(sep).filter(Boolean);
  if (below.some(isGitPart)) return no(REASON.git);
  return { ok: true, real: cur };
}
